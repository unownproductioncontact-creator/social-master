// Entretien quotidien des connexions et « Vérifier » : un compte ne passe « à reconnecter » que sur un vrai
// refus de sa plateforme, et se répare seul. Base locale réelle ; plateformes et Telegram simulés.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/crypto", () => ({ decryptToken: (v: string) => v, encryptToken: (v: string) => v }));
vi.mock("@/lib/telegram", () => ({ notifyTelegram: vi.fn(async () => ({ sent: true })) }));
vi.mock("@/lib/providers/instagram", () => ({ refreshLongLivedToken: vi.fn(), fetchInstagramProfile: vi.fn() }));
vi.mock("@/lib/providers/tiktok", () => ({ refreshTikTokToken: vi.fn(), fetchTikTokUserInfo: vi.fn() }));
vi.mock("@/lib/providers/youtube", () => ({ refreshYouTubeAccessToken: vi.fn(), fetchYouTubeChannel: vi.fn() }));
vi.mock("@/lib/providers/facebook", () => ({ fetchFacebookPage: vi.fn() }));

const { db } = await import("@/lib/db");
const { runTokenRefresh } = await import("@/worker/token-refresh-job");
const { checkSocialAccountHealth } = await import("@/lib/social-account-health");
const { notifyTelegram } = await import("@/lib/telegram");
const ig = await import("@/lib/providers/instagram");
const tt = await import("@/lib/providers/tiktok");
const yt = await import("@/lib/providers/youtube");
const fb = await import("@/lib/providers/facebook");

const EMAIL = "vitest-token-refresh@test.local";
const DAY = 86_400_000;
let userId: string;

const META_503 = new Error("Refresh token Instagram échoué (503): Service Unavailable");
const META_190 = new Error('Refresh token Instagram échoué (400): {"error":{"message":"expired","type":"OAuthException","code":190}}');
const DEV_BLOCKED = new Error(
  'Facebook 1 a échoué (403): {"error":{"message":"(#200) Cannot call API for app 1 on behalf of user 2","type":"OAuthException","code":200}}'
);

async function account(
  platform: "INSTAGRAM" | "TIKTOK" | "YOUTUBE" | "FACEBOOK",
  data: { status?: "ACTIVE" | "NEEDS_REAUTH"; expiresIn?: number; refreshExpiresIn?: number } = {}
) {
  const { id } = await db.socialAccount.create({
    data: {
      userId,
      platform,
      platformAccountId: `${platform}_${userId}`,
      username: "compte_test",
      accessTokenEnc: "ancien",
      refreshTokenEnc: platform === "TIKTOK" || platform === "YOUTUBE" ? "refresh" : null,
      tokenExpiresAt: data.expiresIn === undefined ? null : new Date(Date.now() + data.expiresIn),
      refreshExpiresAt: data.refreshExpiresIn === undefined ? null : new Date(Date.now() + data.refreshExpiresIn),
      status: data.status ?? "ACTIVE",
    },
  });
  return id;
}
const read = (id: string) => db.socialAccount.findUniqueOrThrow({ where: { id } });

beforeEach(async () => {
  for (const fn of [...Object.values(ig), ...Object.values(tt), ...Object.values(yt), ...Object.values(fb)]) {
    if (vi.isMockFunction(fn)) fn.mockReset();
  }
  vi.mocked(notifyTelegram).mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await db.user.deleteMany({ where: { email: EMAIL } });
  userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x" } })).id;
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db.user.deleteMany({ where: { email: EMAIL } });
});

describe("Instagram", () => {
  it("panne de Meta une nuit : compte intact, renouvelé la nuit suivante, sans alerte", async () => {
    const id = await account("INSTAGRAM", { expiresIn: 10 * DAY });
    vi.mocked(ig.refreshLongLivedToken).mockRejectedValueOnce(META_503);
    await runTokenRefresh();
    expect((await read(id)).status).toBe("ACTIVE");
    expect(notifyTelegram).not.toHaveBeenCalled();

    vi.mocked(ig.refreshLongLivedToken).mockResolvedValue({ access_token: "neuf", token_type: "bearer", expires_in: 60 * 86400 });
    await runTokenRefresh();
    expect(await read(id)).toMatchObject({ status: "ACTIVE", accessTokenEnc: "neuf" });

    // Relancé dans la foulée (redémarrage) : jeton neuf, donc plus aucun appel.
    await runTokenRefresh();
    expect(ig.refreshLongLivedToken).toHaveBeenCalledTimes(2);
  });

  it("renouvelé dès 25 jours avant la fin, pas avant", async () => {
    const id = await account("INSTAGRAM", { expiresIn: 26 * DAY });
    await runTokenRefresh();
    expect(ig.refreshLongLivedToken).not.toHaveBeenCalled();
    await db.socialAccount.update({ where: { id }, data: { tokenExpiresAt: new Date(Date.now() + 24 * DAY) } });
    vi.mocked(ig.refreshLongLivedToken).mockResolvedValue({ access_token: "neuf", token_type: "bearer", expires_in: 60 * 86400 });
    await runTokenRefresh();
    expect((await read(id)).accessTokenEnc).toBe("neuf");
  });

  it("vrai refus (190) : à reconnecter, une seule alerte qui nomme le compte, au bon utilisateur", async () => {
    const id = await account("INSTAGRAM", { expiresIn: 10 * DAY });
    vi.mocked(ig.refreshLongLivedToken).mockRejectedValue(META_190);
    vi.mocked(ig.fetchInstagramProfile).mockRejectedValue(META_190);
    await runTokenRefresh();
    await runTokenRefresh();
    expect((await read(id)).status).toBe("NEEDS_REAUTH");
    expect(notifyTelegram).toHaveBeenCalledTimes(1);
    expect(notifyTelegram).toHaveBeenCalledWith(expect.stringMatching(/Instagram @compte_test/), { userId });
  });

  it("« à reconnecter » avec un jeton encore bon : se répare seul ; jeton arrivé à sa fin : plus d'appel", async () => {
    const id = await account("INSTAGRAM", { status: "NEEDS_REAUTH", expiresIn: 40 * DAY });
    vi.mocked(ig.fetchInstagramProfile).mockResolvedValue({ user_id: "1", username: "compte_test" });
    await runTokenRefresh();
    expect((await read(id)).status).toBe("ACTIVE");
    expect(notifyTelegram).toHaveBeenCalledWith(expect.stringMatching(/répond de nouveau/), { userId });

    vi.mocked(ig.fetchInstagramProfile).mockClear();
    await db.socialAccount.update({ where: { id }, data: { status: "NEEDS_REAUTH", tokenExpiresAt: new Date(Date.now() - DAY) } });
    await runTokenRefresh();
    expect(ig.fetchInstagramProfile).not.toHaveBeenCalled();
    expect((await read(id)).status).toBe("NEEDS_REAUTH");
  });
});

describe("refus de publier qu'une lecture ne voit pas", () => {
  /** Une publication refusée faute d'autorisation : le compte se lit encore très bien. */
  async function refusedPublication(socialAccountId: string) {
    await db.post.create({
      data: {
        userId,
        status: "FAILED",
        postTargets: { create: { socialAccountId, platform: "INSTAGRAM", contentType: "REEL", status: "FAILED", errorCode: "ig_permission" } },
      },
    });
  }

  it("le compte reste à reconnecter, sans « rien à faire »", async () => {
    const id = await account("INSTAGRAM", { status: "NEEDS_REAUTH", expiresIn: 40 * DAY });
    await refusedPublication(id);
    vi.mocked(ig.fetchInstagramProfile).mockResolvedValue({ user_id: "1", username: "compte_test" });
    await runTokenRefresh();
    expect((await read(id)).status).toBe("NEEDS_REAUTH");
    expect(notifyTelegram).not.toHaveBeenCalled();
  });

  it("reconnecté depuis, puis coupé pour une autre raison : se répare seul comme avant", async () => {
    const id = await account("INSTAGRAM", { status: "NEEDS_REAUTH", expiresIn: 40 * DAY });
    await refusedPublication(id);
    await db.activityLog.create({
      data: { userId, entityType: "SocialAccount", entityId: id, action: "instagram_refresh_failed", createdAt: new Date(Date.now() + 60_000) },
    });
    vi.mocked(ig.fetchInstagramProfile).mockResolvedValue({ user_id: "1", username: "compte_test" });
    await runTokenRefresh();
    expect((await read(id)).status).toBe("ACTIVE");
  });
});

describe("Facebook : la Page est lue à chaque passage", () => {
  it("compte développeur bloqué : signalé avant le prochain post, avec la vraie marche à suivre, puis réparé seul", async () => {
    const id = await account("FACEBOOK");
    vi.mocked(fb.fetchFacebookPage).mockRejectedValueOnce(DEV_BLOCKED);
    await runTokenRefresh();
    expect((await read(id)).status).toBe("NEEDS_REAUTH");
    expect(notifyTelegram).toHaveBeenCalledWith(expect.stringMatching(/developers\.facebook\.com/), { userId });

    vi.mocked(fb.fetchFacebookPage).mockResolvedValue({ id: "1", name: "Page" });
    await runTokenRefresh();
    expect((await read(id)).status).toBe("ACTIVE");
  });

  it("panne de Facebook : rien ne change", async () => {
    const id = await account("FACEBOOK");
    vi.mocked(fb.fetchFacebookPage).mockRejectedValueOnce(new TypeError("fetch failed"));
    await runTokenRefresh();
    expect((await read(id)).status).toBe("ACTIVE");
    expect(notifyTelegram).not.toHaveBeenCalled();
  });
});

describe("« Vérifier »", () => {
  it("TikTok, jeton de 24 h expiré : renouvelé d'abord, le compte est sain", async () => {
    const id = await account("TIKTOK", { expiresIn: -DAY / 4, refreshExpiresIn: 200 * DAY });
    vi.mocked(tt.refreshTikTokToken).mockResolvedValue({ access_token: "neuf", refresh_token: "r2", expires_in: 86400, refresh_expires_in: 1e7 } as never);
    expect(await checkSocialAccountHealth(id)).toMatchObject({ ok: true });
    expect(tt.fetchTikTokUserInfo).toHaveBeenCalledWith("neuf");
    expect(await read(id)).toMatchObject({ status: "ACTIVE", refreshTokenEnc: "r2" });
  });

  it("panne : statut intact et message qui le dit ; vrai refus : à reconnecter, avec la raison", async () => {
    const id = await account("TIKTOK", { expiresIn: DAY });
    vi.mocked(tt.fetchTikTokUserInfo).mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await checkSocialAccountHealth(id)).toMatchObject({ ok: false, message: expect.stringMatching(/réessayez/) });
    expect((await read(id)).status).toBe("ACTIVE");

    vi.mocked(tt.fetchTikTokUserInfo).mockRejectedValueOnce(new Error('(401): {"error":{"code":"access_token_invalid"}}'));
    expect(await checkSocialAccountHealth(id)).toMatchObject({ ok: false, message: expect.stringMatching(/reconnectez/) });
    expect((await read(id)).status).toBe("NEEDS_REAUTH");
  });

  it("YouTube sans jeton de renouvellement : vrai refus", async () => {
    const id = await account("YOUTUBE");
    await db.socialAccount.update({ where: { id }, data: { refreshTokenEnc: null } });
    expect((await checkSocialAccountHealth(id)).ok).toBe(false);
    expect((await read(id)).status).toBe("NEEDS_REAUTH");
  });
});
