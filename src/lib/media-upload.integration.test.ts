// Envoi direct vers le stockage (médiathèque web et outil du Mac) contre la base de dev locale ; R2 est
// remplacé par une table en mémoire — aucun appel externe.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";

const stored = new Map<string, { body: Uint8Array; contentType: string }>();
let unreadable = false;

vi.mock("@/lib/storage", () => ({
  buildStorageKey: (userId: string, name: string) => `media/${userId}/${crypto.randomUUID()}-${name}`,
  createPresignedUploadUrl: vi.fn(async (key: string) => `https://stockage.test/${key}`),
  getPublicMediaUrl: (key: string) => `https://app.test/${key}`,
  headObject: vi.fn(async (key: string) => {
    const object = stored.get(key);
    return object ? { outcome: "found", sizeBytes: object.body.length, contentType: object.contentType } : { outcome: "not_found" };
  }),
  readObjectRange: vi.fn(async (key: string, start: number, end: number) => {
    if (unreadable) throw new Error("R2 indisponible");
    return stored.get(key)!.body.slice(start, end + 1);
  }),
  getObjectBuffer: vi.fn(async (key: string) => Buffer.from(stored.get(key)!.body)),
  deleteObject: vi.fn(async (key: string) => void stored.delete(key)),
}));

const { db } = await import("@/lib/db");
const { completeUploadForUser, startUploadForUser } = await import("@/lib/media-upload");
const { _resetRateLimitStoreForTests } = await import("@/lib/rate-limit");

const TEST_EMAIL = "vitest-media-upload@test.local";
let userId: string;
let video: Uint8Array;

beforeAll(async () => {
  video = new Uint8Array(await readFile(path.resolve(__dirname, "../test/fixtures/landscape-faststart.mp4")));
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
  userId = (await db.user.create({ data: { email: TEST_EMAIL, passwordHash: "x", name: "Vitest envoi" } })).id;
});

afterAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
});

beforeEach(() => {
  unreadable = false;
  _resetRateLimitStoreForTests();
});

/** Demande d'envoi puis dépôt du fichier, comme le navigateur ou l'outil du Mac. */
async function upload(body: Uint8Array, mimeType: string, meta: { width?: number; height?: number; durationSec?: number } = {}): Promise<{ id: string; key: string }> {
  const started = await startUploadForUser(userId, { fileName: "fichier", mimeType, sizeBytes: body.length, ...meta });
  if (!started.ok) throw new Error(started.error);
  const { storageKey } = await db.mediaAsset.findUniqueOrThrow({ where: { id: started.mediaAssetId } });
  stored.set(storageKey, { body, contentType: mimeType });
  return { id: started.mediaAssetId, key: storageKey };
}

describe("startUploadForUser", () => {
  it("fichier de 3 Go : refus expliqué, pas une erreur de la base", async () => {
    const result = await startUploadForUser(userId, { fileName: "longue.mp4", mimeType: "video/mp4", sizeBytes: 3_000_000_000 });
    expect(result).toEqual({ ok: false, status: 413, error: "Fichier trop volumineux (2 Go maximum)." });
    expect(await startUploadForUser(userId, { fileName: "limite.mp4", mimeType: "video/mp4", sizeBytes: 2_000_000_000 })).toMatchObject({ ok: true });
    await db.mediaAsset.deleteMany({ where: { userId } });
  });

  it("photo HEIC : refus qui dit quoi faire", async () => {
    const result = await startUploadForUser(userId, { fileName: "IMG_1.HEIC", mimeType: "image/heic", sizeBytes: 1000 });
    expect(result).toMatchObject({ ok: false, status: 415, error: expect.stringMatching(/HEIC.*JPEG/) });
  });
});

describe.each([
  ["navigateur", { describe: false }],
  ["outil du Mac", { describe: true }],
])("completeUploadForUser — %s", (_name, options) => {
  it("vidéo entière → prête, et la dernière étape peut être répétée sans danger", async () => {
    const { id } = await upload(video, "video/mp4");
    const expected = { ok: true, media: { id, mimeType: "video/mp4", width: 128, height: 72, durationSec: 2 } };
    expect(await completeUploadForUser(userId, id, options)).toMatchObject(expected);
    expect(await completeUploadForUser(userId, id, options)).toMatchObject(expected);
  });

  it("vidéo coupée → refusée tout de suite et supprimée du stockage", async () => {
    const { id, key } = await upload(video.slice(0, Math.floor(video.length * 0.6)), "video/mp4", { width: 128, height: 72 });
    expect(await completeUploadForUser(userId, id, options)).toMatchObject({ ok: false, status: 415, error: expect.stringMatching(/incomplète/) });
    expect((await db.mediaAsset.findUniqueOrThrow({ where: { id } })).status).toBe("FAILED");
    expect(stored.has(key)).toBe(false);
  });

  it("photo HEIC renommée en .jpg → refusée avec la marche à suivre", async () => {
    const heic = new TextEncoder().encode(`\u0000\u0000\u0000\u0018ftypheic${"\u0000".repeat(80)}`);
    const { id } = await upload(heic, "image/jpeg");
    expect(await completeUploadForUser(userId, id, options)).toMatchObject({ ok: false, status: 415, error: expect.stringMatching(/HEIC.*JPEG/) });
  });
});

describe("completeUploadForUser — vidéo fragmentée (durée absente de l'en-tête)", () => {
  it("la durée lue par le navigateur est gardée, sinon un Reel Facebook deviendrait une vidéo classique", async () => {
    const fragmented = video.slice();
    new DataView(fragmented.buffer).setUint32(Buffer.from(fragmented).indexOf("mvhd") + 20, 0);
    const { id } = await upload(fragmented, "video/mp4", { width: 128, height: 72, durationSec: 12.5 });
    expect(await completeUploadForUser(userId, id, { describe: false })).toMatchObject({ ok: true, media: { durationSec: 12.5 } });
  });
});

describe("completeUploadForUser — stockage illisible un instant", () => {
  it("navigateur : accepté avec ses propres dimensions ; outil du Mac : erreur, l'envoi peut être terminé ensuite", async () => {
    const web = await upload(video, "video/mp4", { width: 128, height: 72 });
    const mac = await upload(video, "video/mp4");
    unreadable = true;
    expect(await completeUploadForUser(userId, web.id, { describe: false })).toMatchObject({ ok: true, media: { width: 128 } });
    await expect(completeUploadForUser(userId, mac.id, { describe: true })).rejects.toThrow("R2 indisponible");
    unreadable = false;
    expect(await completeUploadForUser(userId, mac.id, { describe: true })).toMatchObject({ ok: true, media: { width: 128 } });
  });
});
