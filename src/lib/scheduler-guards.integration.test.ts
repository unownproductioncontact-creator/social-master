// Garde-fous de la programmation contre la base de dev locale, pg-boss simulé : un post n'a jamais deux
// programmations, un envoi en cours n'est jamais annulé, et un refus ne casse pas l'horaire existant.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { Prisma } from "@/generated/prisma/client";

const boss = { send: vi.fn(async () => "job-id"), cancel: vi.fn(async () => {}) };
vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  getBoss: () => boss,
  dbFromPrismaTx: vi.fn(),
}));

const { db } = await import("@/lib/db");
const { schedulePost, unschedulePost, reschedulePost } = await import("@/lib/scheduler");

const TEST_EMAIL = "vitest-guards@test.local";
const HOUR = 3_600_000;
const TZ = "Europe/Paris";
const inHours = (h: number) => new Date(Date.now() + h * HOUR);
const SENDING = "Envoi en cours vers Instagram : réessayez dans quelques minutes.";

let userId: string;
let instagramId: string;
let tiktokId: string;
let mediaId: string;

async function draft(platforms: ("INSTAGRAM" | "TIKTOK")[] = ["INSTAGRAM"]) {
  const post = await db.post.create({ data: { userId, caption: "Garde-fous", status: "DRAFT" } });
  await db.postMedia.create({ data: { postId: post.id, mediaAssetId: mediaId, position: 0 } });
  for (const platform of platforms) {
    await db.postTarget.create({
      data: {
        postId: post.id,
        socialAccountId: platform === "TIKTOK" ? tiktokId : instagramId,
        platform,
        contentType: platform === "TIKTOK" ? "TIKTOK_VIDEO" : "REEL",
        publishMode: platform === "TIKTOK" ? "TIKTOK_DRAFT" : "AUTO",
      },
    });
  }
  return post.id;
}
const target = (postId: string, platform: "INSTAGRAM" | "TIKTOK" = "INSTAGRAM") => db.postTarget.findFirstOrThrow({ where: { postId, platform } });
const post = (id: string) => db.post.findUniqueOrThrow({ where: { id } });
const jobs = (postId: string) => db.publishJob.findMany({ where: { postTarget: { postId } } });

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
  userId = (await db.user.create({ data: { email: TEST_EMAIL, passwordHash: "x" } })).id;
  const account = async (platform: "INSTAGRAM" | "TIKTOK") =>
    (await db.socialAccount.create({ data: { userId, platform, platformAccountId: `g_${platform}`, username: "compte", accessTokenEnc: "x" } })).id;
  instagramId = await account("INSTAGRAM");
  tiktokId = await account("TIKTOK");
  mediaId = (await db.mediaAsset.create({ data: { userId, storageKey: "media/vitest-g/v.mp4", mimeType: "video/mp4", sizeBytes: 1, status: "READY" } })).id;
});
beforeEach(async () => {
  await db.post.deleteMany({ where: { userId } });
  vi.clearAllMocks();
  boss.send.mockResolvedValue("job-id");
});
afterAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
});

describe("une seule programmation par post", () => {
  it("post déjà programmé : refusé, l'horaire et le job d'origine restent seuls", async () => {
    const id = await draft();
    const first = inHours(24);
    expect(await schedulePost(id, first, TZ)).toEqual({});
    const result = await schedulePost(id, inHours(48), TZ);
    expect(result.error).toMatch(/déjà programmé.*Modifier l’horaire.*reschedule_post/);
    expect(await jobs(id)).toHaveLength(1);
    expect((await post(id)).scheduledAt?.getTime()).toBe(first.getTime());
  });

  it("nouvelle programmation d'un post en échec : erreur, trace et anciens jobs oubliés", async () => {
    const id = await draft();
    const t = await target(id);
    await db.publishJob.create({ data: { postTargetId: t.id, runAt: new Date(), idempotencyKey: `vieux-${t.id}`, state: "FAILED" } });
    await db.postTarget.update({
      where: { id: t.id },
      data: { status: "FAILED", errorCode: "late_not_published", errorMessage: "x", publishTrace: { kind: "facebook", startedAt: "2026-01-01" } },
    });
    await db.post.update({ where: { id }, data: { status: "FAILED" } });
    expect(await schedulePost(id, new Date(), TZ, undefined, { immediate: true })).toEqual({});
    expect(await target(id)).toMatchObject({ status: "PENDING", errorCode: null, errorMessage: null, publishTrace: null });
    expect((await jobs(id)).map((j) => j.state)).toEqual(["WAITING"]);
  });
});

describe("envoi en cours", () => {
  it("annuler ou déplacer est refusé, rien n'est modifié ni annulé", async () => {
    const id = await draft(["INSTAGRAM", "TIKTOK"]);
    await schedulePost(id, inHours(24), TZ);
    await db.postTarget.update({ where: { id: (await target(id)).id }, data: { status: "PROCESSING" } });
    await expect(unschedulePost(id)).rejects.toThrow(SENDING);
    expect(await reschedulePost(id, inHours(48), TZ)).toEqual({ error: SENDING });
    expect(boss.cancel).not.toHaveBeenCalled();
    expect((await post(id)).status).toBe("SCHEDULED");
    expect((await target(id, "TIKTOK")).scheduledAt).not.toBeNull();
    expect(await jobs(id)).toHaveLength(2);
  });

  it("envoi démarré pendant l'annulation : tout est rétabli, aucun job annulé", async () => {
    const id = await draft(["INSTAGRAM", "TIKTOK"]);
    await schedulePost(id, inHours(24), TZ);
    const t = await target(id);
    // Le worker prend la cible juste après le premier contrôle.
    const spy = vi.spyOn(db.publishJob, "findMany").mockImplementationOnce((async (args: Prisma.PublishJobFindManyArgs) => {
      await db.postTarget.update({ where: { id: t.id }, data: { status: "PROCESSING" } });
      return db.publishJob.findMany(args);
    }) as never);
    await expect(unschedulePost(id)).rejects.toThrow(SENDING);
    spy.mockRestore();
    expect(boss.cancel).not.toHaveBeenCalled();
    expect((await post(id)).status).toBe("SCHEDULED");
    expect(await jobs(id)).toHaveLength(2);
  });
});

describe("cible à vérifier avant de republier", () => {
  async function withCheck() {
    const id = await draft(["INSTAGRAM", "TIKTOK"]);
    await schedulePost(id, inHours(24), TZ);
    const t = await target(id);
    await db.postTarget.update({ where: { id: t.id }, data: { status: "FAILED", errorCode: "check_before_retry", errorMessage: "à vérifier" } });
    await db.publishJob.updateMany({ where: { postTargetId: t.id }, data: { state: "FAILED" } });
    return { id, targetId: t.id };
  }

  it("déplacer l'horaire du post ne la fait pas repartir", async () => {
    const { id, targetId } = await withCheck();
    expect(await reschedulePost(id, inHours(48), TZ)).toEqual({});
    expect(await db.postTarget.findUniqueOrThrow({ where: { id: targetId } })).toMatchObject({ status: "FAILED", errorCode: "check_before_retry" });
    expect((await jobs(id)).filter((j) => j.state === "WAITING").map((j) => j.postTargetId)).toEqual([(await target(id, "TIKTOK")).id]);
  });

  // « stuck_processing » : posts en échec d'avant la mise à jour, sous l'ancien nom.
  it.each(["check_before_retry", "stuck_processing"])("%s : programmer directement est refusé ; après « Corriger (repasser en brouillon) », c'est permis", async (errorCode) => {
    const id = await draft();
    await db.postTarget.update({ where: { id: (await target(id)).id }, data: { status: "FAILED", errorCode } });
    await db.post.update({ where: { id }, data: { status: "FAILED" } });
    expect((await schedulePost(id, inHours(24), TZ)).error).toMatch(/peut-être déjà en ligne sur Instagram/);
    expect(boss.send).not.toHaveBeenCalled();
    await unschedulePost(id);
    expect(await schedulePost(id, inHours(24), TZ)).toEqual({});
  });
});

describe("déplacer un post avec un brouillon TikTok", () => {
  it("jour déjà plein : refusé AVANT de toucher à la programmation actuelle", async () => {
    const day = inHours(72);
    for (let i = 0; i < 5; i++) await schedulePost(await draft(["TIKTOK"]), new Date(day.getTime() + i * 60_000), TZ);
    const id = await draft(["INSTAGRAM", "TIKTOK"]);
    const current = inHours(24 * 10);
    await schedulePost(id, current, TZ);
    expect((await reschedulePost(id, day, TZ)).error).toMatch(/TikTok limite à 5 brouillons/);
    expect(await post(id)).toMatchObject({ status: "SCHEDULED" });
    expect((await post(id)).scheduledAt?.getTime()).toBe(current.getTime());
    expect(await jobs(id)).toHaveLength(2);
  });

  it("brouillon déjà déposé sur un autre compte : c'est le compte de la cible en attente qui est mesuré", async () => {
    const day = inHours(72);
    for (let i = 0; i < 5; i++) await schedulePost(await draft(["TIKTOK"]), new Date(day.getTime() + i * 60_000), TZ);
    const other = await db.socialAccount.create({
      data: { userId, platform: "TIKTOK", platformAccountId: "g_TIKTOK_2", username: "clips", accessTokenEnc: "x" },
    });
    const id = await draft(["TIKTOK"]);
    await db.postTarget.update({ where: { id: (await target(id, "TIKTOK")).id }, data: { status: "SENT_TO_INBOX" } });
    await db.postTarget.create({
      data: { postId: id, socialAccountId: other.id, platform: "TIKTOK", contentType: "TIKTOK_VIDEO", publishMode: "TIKTOK_DRAFT" },
    });
    expect(await schedulePost(id, inHours(24 * 10), TZ)).toEqual({});
    expect(await reschedulePost(id, day, TZ)).toEqual({});
  });

  it("le post déplacé ne se compte pas lui-même : décaler le 5e brouillon du jour d'une heure est permis", async () => {
    const day = inHours(72);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(await draft(["TIKTOK"]));
      await schedulePost(ids[i], new Date(day.getTime() + i * 60_000), TZ);
    }
    expect(await reschedulePost(ids[4], new Date(day.getTime() + HOUR), TZ)).toEqual({});
  });

  it("panne au moment de reprogrammer : le message dit que le post est repassé en brouillon", async () => {
    const id = await draft();
    await schedulePost(id, inHours(24), TZ);
    boss.send.mockRejectedValueOnce(new Error("file indisponible"));
    const result = await reschedulePost(id, inHours(48), TZ);
    expect(result.error).toMatch(/file indisponible.*repassé en brouillon/);
    expect((await post(id)).status).toBe("DRAFT");
  });
});
