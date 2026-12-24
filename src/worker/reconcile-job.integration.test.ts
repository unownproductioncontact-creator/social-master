// Filet de sécurité (toutes les 5 min) contre la base de dev locale, pg-boss et Telegram simulés : ce qui
// est conclu à la main ne repart pas tout seul, et une alerte ne dit que ce qui s'est vraiment passé.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const boss = { send: vi.fn<() => Promise<string | null>>(async () => "job-id"), cancel: vi.fn(async () => {}) };
vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  getBoss: () => boss,
  dbFromPrismaTx: vi.fn(),
}));
vi.mock("@/lib/telegram", () => ({ notifyTelegram: vi.fn(async () => {}) }));

const { db } = await import("@/lib/db");
const { runReconciliation } = await import("@/worker/reconcile-job");
const { notifyTelegram } = await import("@/lib/telegram");

const TEST_EMAIL = "vitest-reconcile@test.local";
const MINUTE = 60_000;
let userId: string;
let accountId: string;

const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

async function seed(opts: { status: "PENDING" | "PROCESSING" | "PUBLISHED"; planned: number; touched?: number; job?: "WAITING" | "ACTIVE" }) {
  const post = await db.post.create({ data: { userId, caption: "Vidéo du soir", status: "SCHEDULED", scheduledAt: ago(opts.planned) } });
  const target = await db.postTarget.create({
    data: { postId: post.id, socialAccountId: accountId, platform: "INSTAGRAM", contentType: "REEL", status: opts.status, scheduledAt: ago(opts.planned) },
  });
  if (opts.touched) await db.$executeRaw`UPDATE post_targets SET "updatedAt" = ${ago(opts.touched)} WHERE id = ${target.id}`;
  const key = `vitest-rec-${target.id}`;
  await db.publishJob.create({ data: { postTargetId: target.id, runAt: ago(opts.planned), idempotencyKey: key, state: opts.job ?? "WAITING" } });
  return { postId: post.id, targetId: target.id, key };
}
const read = (id: string) => db.postTarget.findUniqueOrThrow({ where: { id } });
const messages = () => vi.mocked(notifyTelegram).mock.calls.map((c) => c[0]);

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
  userId = (await db.user.create({ data: { email: TEST_EMAIL, passwordHash: "x" } })).id;
  accountId = (await db.socialAccount.create({ data: { userId, platform: "INSTAGRAM", platformAccountId: "ig_rec", username: "compte", accessTokenEnc: "x" } })).id;
});
beforeEach(async () => {
  await db.post.deleteMany({ where: { userId } });
  vi.clearAllMocks();
  boss.send.mockResolvedValue("job-id");
});
afterAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
});

describe("réconciliation", () => {
  it("envoi interrompu sans reprise : à vérifier, job pg-boss annulé, alerte au propriétaire", async () => {
    const t = await seed({ status: "PROCESSING", planned: 40, touched: 31, job: "ACTIVE" });
    await runReconciliation();
    expect(await read(t.targetId)).toMatchObject({ status: "FAILED", errorCode: "check_before_retry" });
    expect(boss.cancel).toHaveBeenCalledWith("publish", t.key);
    expect((await db.post.findUniqueOrThrow({ where: { id: t.postId } })).status).toBe("FAILED");
    expect((await db.publishJob.findUniqueOrThrow({ where: { idempotencyKey: t.key } })).state).toBe("FAILED");
    expect(notifyTelegram).toHaveBeenCalledWith(expect.stringMatching(/Instagram — @compte[\s\S]*Vidéo du soir/), { userId });
  });

  it("envoi encore dans la durée permise à un job : laissé tranquille", async () => {
    const t = await seed({ status: "PROCESSING", planned: 25, touched: 20, job: "ACTIVE" });
    await runReconciliation();
    expect((await read(t.targetId)).status).toBe("PROCESSING");
    expect(boss.cancel).not.toHaveBeenCalled();
  });

  it("jamais parti : ré-enfilé sous 3 h, échec expliqué au-delà", async () => {
    const recent = await seed({ status: "PENDING", planned: 30 });
    const late = await seed({ status: "PENDING", planned: 200 });
    // Job abandonné par pg-boss avant d'avoir commencé : couvert aussi.
    const lost = await seed({ status: "PENDING", planned: 200, job: "ACTIVE" });
    await runReconciliation();
    expect(boss.send).toHaveBeenCalledTimes(1);
    expect(boss.send).toHaveBeenCalledWith("publish", { postTargetId: recent.targetId, idempotencyKey: recent.key }, expect.anything());
    expect((await read(recent.targetId)).status).toBe("PENDING");
    for (const t of [late, lost]) {
      expect(await read(t.targetId)).toMatchObject({ status: "FAILED", errorCode: "late_not_published" });
      expect(boss.cancel).toHaveBeenCalledWith("publish", t.key);
    }
    expect(messages().filter((m) => m.includes("1 job(s) en attente ré-enfilé(s)"))).toHaveLength(1);
  });

  it("job déjà en file qui attend son tour : pas de fausse alerte « ré-enfilé »", async () => {
    await seed({ status: "PENDING", planned: 15 });
    boss.send.mockResolvedValue(null);
    await runReconciliation();
    expect(boss.send).toHaveBeenCalledTimes(1);
    expect(notifyTelegram).not.toHaveBeenCalled();
  });

  it("post resté « programmé » alors que tout est publié : statut recalculé", async () => {
    const t = await seed({ status: "PUBLISHED", planned: 60, job: "ACTIVE" });
    await runReconciliation();
    expect((await db.post.findUniqueOrThrow({ where: { id: t.postId } })).status).toBe("PUBLISHED");
  });
});
