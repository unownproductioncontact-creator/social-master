// Fusion de deux lignes du même compte TikTok (CLAUDE.md §45) : vraies requêtes contre la base de dev locale.
// On vérifie surtout qu'AUCUNE publication n'est perdue (supprimer un compte supprime ses publications en cascade).
import { describe, it, expect, beforeEach, afterAll } from "vitest";

const { db } = await import("@/lib/db");
const { mergeReplacedTikTokAccount } = await import("@/lib/social-account-merge");
const { principalAccount } = await import("@/lib/social-accounts");

const TEST_EMAIL = "vitest-merge@test.local";
const OTHER_EMAIL = "vitest-merge-other@test.local";
let userId: string;

async function account(key: string, username: string, status: "ACTIVE" | "NEEDS_REAUTH", createdAt: string, label: string | null = null) {
  return db.socialAccount.create({
    data: {
      userId,
      platform: "TIKTOK",
      platformAccountId: `${key}_${userId}`,
      username,
      label,
      status,
      accessTokenEnc: `access-${key}`,
      refreshTokenEnc: `refresh-${key}`,
      tokenExpiresAt: new Date("2026-12-20T10:00:00Z"),
      grantedScopes: ["user.info.basic", "video.upload"],
      createdAt: new Date(createdAt),
    },
  });
}

async function target(socialAccountId: string, status: "SENT_TO_INBOX" | "PENDING" | "PROCESSING") {
  const post = await db.post.create({ data: { userId, caption: `post ${status}` } });
  const t = await db.postTarget.create({
    data: { postId: post.id, socialAccountId, platform: "TIKTOK", contentType: "TIKTOK_VIDEO", publishMode: "TIKTOK_DRAFT", status },
  });
  await db.publishJob.create({ data: { postTargetId: t.id, runAt: new Date(), idempotencyKey: `merge-${t.id}` } });
  return t.id;
}

const cleanup = () => db.user.deleteMany({ where: { email: { in: [TEST_EMAIL, OTHER_EMAIL] } } });

beforeEach(async () => {
  await cleanup();
  userId = (await db.user.create({ data: { email: TEST_EMAIL, passwordHash: "x", name: "Vitest" } })).id;
});
afterAll(cleanup);

describe("mergeReplacedTikTokAccount", () => {
  it("garde l'ancienne ligne (principal), avec la nouvelle connexion et les publications des deux", async () => {
    const old = await account("old", "Pokemoha", "NEEDS_REAUTH", "2026-07-08T10:00:00Z");
    const current = await account("new", "Pokemoha", "ACTIVE", "2026-12-19T11:40:00Z", "Pokemoha");
    const story = await account("story", "Pokemon Story", "ACTIVE", "2026-12-19T11:45:00Z");
    const past = await target(old.id, "SENT_TO_INBOX");
    const planned = await target(current.id, "PENDING");
    // La nouvelle ligne avait été choisie comme principale : le choix ne doit pas disparaître avec elle.
    await db.socialAccount.update({ where: { id: current.id }, data: { isPrincipal: true } });
    const other = await target(story.id, "PENDING");

    expect(await mergeReplacedTikTokAccount(userId, old.id)).toEqual({ movedTargets: 1 });

    const accounts = await db.socialAccount.findMany({ where: { userId } });
    expect(accounts.map((a) => a.id).sort()).toEqual([old.id, story.id].sort());
    const kept = accounts.find((a) => a.id === old.id)!;
    expect(kept).toMatchObject({
      platformAccountId: `new_${userId}`,
      status: "ACTIVE",
      label: "Pokemoha",
      accessTokenEnc: "access-new",
      refreshTokenEnc: "refresh-new",
      isPrincipal: true,
    });
    expect(principalAccount(accounts, "TIKTOK")?.id).toBe(old.id);

    const targets = await db.postTarget.findMany({ where: { post: { userId } }, include: { publishJobs: true } });
    expect(Object.fromEntries(targets.map((t) => [t.id, t.socialAccountId]))).toEqual({ [past]: old.id, [planned]: old.id, [other]: story.id });
    expect(targets.find((t) => t.id === planned)).toMatchObject({ status: "PENDING", publishJobs: [{ idempotencyKey: `merge-${planned}` }] });
    expect(await db.activityLog.count({ where: { userId, action: "tiktok_accounts_merged" } })).toBe(1);
  });

  it("envoi en cours → refus, et rien n'a bougé (transaction annulée)", async () => {
    const old = await account("old", "Pokemoha", "NEEDS_REAUTH", "2026-07-08T10:00:00Z");
    const current = await account("new", "Pokemoha", "ACTIVE", "2026-12-19T11:40:00Z");
    await target(current.id, "PROCESSING");
    expect((await mergeReplacedTikTokAccount(userId, old.id)).error).toMatch(/envoi TikTok est en cours/);
    expect(await db.socialAccount.findUnique({ where: { id: current.id } })).toMatchObject({ platformAccountId: `new_${userId}`, status: "ACTIVE" });
    expect(await db.postTarget.count({ where: { socialAccountId: current.id } })).toBe(1);
  });

  it("rien à fusionner, ou compte d'un autre utilisateur → refus", async () => {
    const old = await account("old", "Pokemoha", "NEEDS_REAUTH", "2026-07-08T10:00:00Z");
    expect((await mergeReplacedTikTokAccount(userId, old.id)).error).toMatch(/rien à fusionner/);
    await account("new", "Pokemoha", "ACTIVE", "2026-12-19T11:40:00Z");
    const stranger = await db.user.create({ data: { email: OTHER_EMAIL, passwordHash: "x", name: "Autre" } });
    expect((await mergeReplacedTikTokAccount(stranger.id, old.id)).error).toMatch(/rien à fusionner/);
    expect(await db.socialAccount.count({ where: { userId } })).toBe(2);
  });
});
