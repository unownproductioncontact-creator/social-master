// Garde-fous du service des posts (vraies requêtes Prisma, pg-boss simulé) : ce qui est publié ou en cours
// d'envoi n'est ni effacé ni renvoyé, la reconnaissance se fait par compte, un média pas prêt est refusé, et
// supprimer un média garde l'historique des publications.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostStatus, PostTargetStatus } from "@/generated/prisma/client";

const boss = { send: vi.fn(async () => "job-id"), cancel: vi.fn(async () => {}) };
vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  MEDIA_IMPORT_QUEUE: "media-import",
  getBoss: () => boss,
  dbFromPrismaTx: vi.fn(),
}));
const getObjectBuffer = vi.fn();
vi.mock("@/lib/storage", () => ({
  getObjectBuffer,
  putObjectBuffer: vi.fn(),
  objectExists: vi.fn(async () => false),
  deleteObject: vi.fn(async () => {}),
}));

const { db } = await import("@/lib/db");
const service = await import("@/lib/post-service");
const { deleteMediaAssetForUser } = await import("@/lib/media-delete");
const { ensureJpegVersion } = await import("@/lib/image-convert");
const { formatInTimeZone } = await import("date-fns-tz");

const EMAIL = "vitest-post-service@test.local";
const TZ = "Europe/Paris";
const HOUR = 3_600_000;
const PUBLISHED_AT = new Date(Math.floor((Date.now() - 48 * HOUR) / 60_000) * 60_000);
const SENDING = /^Envoi en cours vers (Instagram|YouTube) : réessayez dans quelques minutes\.$/;
const ids: Record<string, string> = {};
let userId: string;

const inHours = (h: number) => formatInTimeZone(new Date(Date.now() + h * HOUR), TZ, "yyyy-MM-dd'T'HH:mm");
const targets = (postId: string) => db.postTarget.findMany({ where: { postId }, orderBy: [{ platform: "asc" }, { createdAt: "asc" }] });
const post = (id: string) => db.post.findUniqueOrThrow({ where: { id }, include: { postMedia: true } });
const video = async (data: Record<string, unknown> = {}) =>
  (
    await db.mediaAsset.create({
      data: { userId, storageKey: "media/x/clip.mp4", mimeType: "video/mp4", sizeBytes: 1000, status: "READY", width: 1080, height: 1920, durationSec: 30, ...data },
    })
  ).id;

type Seed = { platform: "INSTAGRAM" | "YOUTUBE" | "FACEBOOK"; status: PostTargetStatus; account?: string };
async function seed(status: PostStatus, list: Seed[], mediaId = ids.video) {
  const created = await db.post.create({ data: { userId, caption: "Légende d'origine", hashtags: ["a"], status, scheduledAt: status === "DRAFT" ? null : PUBLISHED_AT } });
  await db.postMedia.create({ data: { postId: created.id, mediaAssetId: mediaId, position: 0 } });
  for (const t of list) {
    const online = t.status === "PUBLISHED" || t.status === "PLATFORM_SCHEDULED";
    await db.postTarget.create({
      data: {
        postId: created.id,
        platform: t.platform,
        contentType: t.platform === "INSTAGRAM" ? "REEL" : t.platform === "YOUTUBE" ? "YOUTUBE_SHORT" : "FACEBOOK_REEL",
        socialAccountId: ids[t.account ?? t.platform],
        status: t.status,
        ...(online ? { platformPostId: `en-ligne-${t.platform}`, platformPostUrl: "https://exemple.test/x", publishedAt: PUBLISHED_AT, scheduledAt: PUBLISHED_AT } : {}),
      },
    });
  }
  return created.id;
}

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
  userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x", name: "Vitest" } })).id;
  const account = async (key: string, platform: Seed["platform"], username: string, label: string | null, day: number) => {
    ids[key] = (
      await db.socialAccount.create({
        data: { userId, platform, platformAccountId: `${key}_${userId}`, username, label, accessTokenEnc: "x", createdAt: new Date(Date.UTC(2026, 6, day)) },
      })
    ).id;
  };
  await account("INSTAGRAM", "INSTAGRAM", "chaine", null, 1);
  await account("YOUTUBE", "YOUTUBE", "Chaîne", null, 1);
  await account("CLIPS", "YOUTUBE", "Chaîne Clips", "Clips", 2);
  await account("FACEBOOK", "FACEBOOK", "Page", null, 1);
  ids.video = await video();
});
afterAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
});
beforeEach(async () => {
  await db.post.deleteMany({ where: { userId } });
});

describe("saveDraft : cibles déjà parties", () => {
  it.each(["PUBLISHED", "SENT_TO_INBOX", "PROCESSING", "PLATFORM_SCHEDULED"] as const)("%s : ni supprimée ni recréée", async (status) => {
    const postId = await seed("DRAFT", [{ platform: "YOUTUBE", status }, { platform: "INSTAGRAM", status: "PENDING" }]);
    const before = (await targets(postId)).find((t) => t.platform === "YOUTUBE")!;
    expect((await service.saveDraftPatchForUser(userId, { postId, caption: "Corrigée", youtube: true })).error).toBeUndefined();
    const youtube = (await targets(postId)).filter((t) => t.platform === "YOUTUBE");
    expect(youtube.map((t) => [t.id, t.status])).toEqual([[before.id, status]]);
  });

  it("par COMPTE : publié sur la chaîne de clips, sans précision on n'ajoute rien ; l'autre chaîne reste possible", async () => {
    const postId = await seed("DRAFT", [{ platform: "YOUTUBE", status: "PUBLISHED", account: "CLIPS" }, { platform: "INSTAGRAM", status: "PENDING" }]);
    await service.saveDraftPatchForUser(userId, { postId, youtube: true });
    expect((await targets(postId)).filter((t) => t.platform === "YOUTUBE").map((t) => t.socialAccountId)).toEqual([ids.CLIPS]);

    await service.saveDraftForUser(userId, {
      postId,
      caption: "x",
      hashtags: [],
      mediaAssetIds: [ids.video],
      targetInstagram: false,
      targetInstagramStory: false,
      targetTiktok: false,
      targetYoutube: true,
      accountIds: { YOUTUBE: ids.YOUTUBE },
    });
    expect((await targets(postId)).map((t) => [t.socialAccountId, t.status])).toEqual([
      [ids.CLIPS, "PUBLISHED"],
      [ids.YOUTUBE, "PENDING"],
    ]);
  });

  it("plus rien à publier : le post redevient publié, à sa date, sans réécrire la légende en ligne", async () => {
    const postId = await seed("DRAFT", [
      { platform: "INSTAGRAM", status: "PUBLISHED" },
      { platform: "YOUTUBE", status: "PUBLISHED" },
      { platform: "FACEBOOK", status: "PENDING" },
    ]);
    expect(await service.saveDraftPatchForUser(userId, { postId, facebook: false, caption: "Autre légende" })).toEqual({ postId });
    const saved = await post(postId);
    expect(saved).toMatchObject({ status: "PUBLISHED", caption: "Légende d'origine", scheduledAt: PUBLISHED_AT });
    expect((await targets(postId)).map((t) => t.platform).sort()).toEqual(["INSTAGRAM", "YOUTUBE"]);
  });
});

describe("programmation et annulation", () => {
  it("post déjà programmé ou publié : refusé, aucun envoi ajouté", async () => {
    const scheduled = await seed("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING" }]);
    expect(await service.schedulePostForUser(userId, scheduled, inHours(5), TZ)).toMatchObject({ code: "already_scheduled" });
    expect(await service.publishPostNowForUser(userId, scheduled, TZ)).toMatchObject({ code: "already_scheduled" });
    const done = await seed("PUBLISHED", [{ platform: "INSTAGRAM", status: "PUBLISHED" }]);
    expect((await service.schedulePostForUser(userId, done, inHours(5), TZ)).error).toMatch(/déjà publié/);
    expect((await service.publishPostNowForUser(userId, done, TZ)).error).toMatch(/déjà publié/);
    expect((await service.saveDraftPatchForUser(userId, { postId: done, caption: "Autre" })).error).toMatch(/déjà publié/);
    expect(await db.publishJob.count({ where: { postTarget: { post: { userId } } } })).toBe(0);
  });

  it("envoi en cours : annuler, déplacer ou supprimer le média est refusé, rien n'est modifié", async () => {
    const mediaId = await video();
    const postId = await seed("SCHEDULED", [{ platform: "INSTAGRAM", status: "PROCESSING" }, { platform: "YOUTUBE", status: "PENDING" }], mediaId);
    expect((await service.unschedulePostForUser(userId, postId)).error).toMatch(SENDING);
    expect((await service.reschedulePostForUser(userId, postId, inHours(5), TZ)).error).toMatch(SENDING);
    expect((await deleteMediaAssetForUser(userId, mediaId)).error).toMatch(SENDING);
    expect((await post(postId)).status).toBe("SCHEDULED");
    expect((await targets(postId)).map((t) => t.status)).toEqual(["PROCESSING", "PENDING"]);
    expect(await db.mediaAsset.count({ where: { id: mediaId } })).toBe(1);
  });

  it("annulation d'un post dont tout est en fait publié : il ne reste pas en brouillon", async () => {
    const postId = await seed("SCHEDULED", [{ platform: "INSTAGRAM", status: "PUBLISHED" }]);
    expect(await service.unschedulePostForUser(userId, postId)).toEqual({});
    expect(await post(postId)).toMatchObject({ status: "PUBLISHED", scheduledAt: PUBLISHED_AT });
  });
});

describe("média pas prêt", () => {
  it("refusé à l'enregistrement et à la programmation, avec la raison", async () => {
    const importing = await video({ status: "UPLOADING", mimeType: "application/octet-stream" });
    const failed = await video({ status: "FAILED", importError: "Fichier trop volumineux (2 Go maximum)." });
    const save = (id: string) => service.saveDraftPatchForUser(userId, { caption: "x", mediaAssetIds: [id], instagram: true });
    expect((await save(importing)).error).toMatch(/import en cours/);
    expect((await save(failed)).error).toMatch(/import en échec : Fichier trop volumineux \(2 Go maximum\)\. Importez/);

    const postId = await seed("DRAFT", [{ platform: "INSTAGRAM", status: "PENDING" }], importing);
    expect((await service.schedulePostForUser(userId, postId, inHours(5), TZ)).error).toMatch(/import en cours/);
    expect((await service.publishPostNowForUser(userId, postId, TZ)).error).toMatch(/import en cours/);
    expect(await db.publishJob.count({ where: { postTarget: { postId } } })).toBe(0);
  });

  it("une vidéo prise pour une photo n'est jamais chargée en mémoire", async () => {
    await expect(ensureJpegVersion("media/x/clip.mp4", "video/mp4")).rejects.toThrow(/pas une image/);
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });
});

describe("supprimer un média", () => {
  it.each(["DRAFT", "SCHEDULED"] as const)("post %s déjà publié ailleurs : gardé avec liens et dates, seul le reste est retiré", async (status) => {
    const mediaId = await video();
    const postId = await seed(status, [{ platform: "INSTAGRAM", status: "PUBLISHED" }, { platform: "FACEBOOK", status: "PENDING" }], mediaId);
    expect(await deleteMediaAssetForUser(userId, mediaId)).toEqual({});
    const kept = await post(postId);
    expect(kept).toMatchObject({ status: "PUBLISHED", scheduledAt: PUBLISHED_AT, postMedia: [] });
    expect(await targets(postId)).toMatchObject([
      { platform: "INSTAGRAM", status: "PUBLISHED", platformPostUrl: "https://exemple.test/x", publishedAt: PUBLISHED_AT },
    ]);
    expect(await db.mediaAsset.count({ where: { id: mediaId } })).toBe(0);
  });
});
