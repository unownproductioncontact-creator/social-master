// Retour de connexion Instagram, TikTok et YouTube : droit de publier exigé tout de suite, mauvais compte
// Instagram signalé. Base locale réelle ; plateformes, session et cookies simulés.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name) } : undefined),
    set: (name: string, value: string) => void jar.set(name, value),
    delete: (name: string) => void jar.delete(name),
  }),
}));
const session = { userId: "" };
vi.mock("@/lib/dal", () => ({ verifySession: async () => ({ isAuth: true, userId: session.userId }) }));
vi.mock("@/lib/crypto", () => ({ decryptToken: (v: string) => v, encryptToken: (v: string) => v }));
vi.mock("@/lib/instagram-stats-queue", () => ({ requestInstagramStats: vi.fn(async () => true) }));
vi.mock("@/lib/providers/instagram", async (original) => ({
  ...(await original<typeof import("@/lib/providers/instagram")>()),
  exchangeCodeForShortLivedToken: vi.fn(),
  exchangeForLongLivedToken: vi.fn(async () => ({ access_token: "long", token_type: "bearer", expires_in: 5_184_000 })),
  fetchInstagramProfile: vi.fn(),
}));
vi.mock("@/lib/providers/tiktok", () => ({ exchangeTikTokCode: vi.fn(), fetchTikTokUserInfo: vi.fn(), fetchTikTokCreatorInfo: vi.fn() }));
vi.mock("@/lib/providers/youtube", () => ({ exchangeYouTubeCode: vi.fn(), fetchYouTubeChannel: vi.fn() }));

const { db } = await import("@/lib/db");
const ig = await import("@/lib/providers/instagram");
const tt = await import("@/lib/providers/tiktok");
const yt = await import("@/lib/providers/youtube");
const start = (await import("@/app/api/oauth/instagram/start/route")).GET;
const callbacks = {
  instagram: (await import("@/app/api/oauth/instagram/callback/route")).GET,
  tiktok: (await import("@/app/api/oauth/tiktok/callback/route")).GET,
  youtube: (await import("@/app/api/oauth/youtube/callback/route")).GET,
};

const EMAIL = "vitest-oauth-connect@test.local";
const ALL = ["instagram_business_basic", "instagram_business_content_publish"];

async function finish(provider: keyof typeof callbacks) {
  jar.set(`oauth_state_${provider}`, "s");
  const res = await callbacks[provider](new NextRequest(`https://app.test/cb?code=c&state=s`));
  const params = new URL(res.headers.get("location")!).searchParams;
  return { status: params.get(provider), detail: params.get("detail") ?? "" };
}
const begin = async (query = "") =>
  new URL((await start(new NextRequest(`https://app.test/start${query}`))).headers.get("location")!).searchParams;
const openInBrowser = (id: string, username: string, permissions = ALL) => {
  vi.mocked(ig.exchangeCodeForShortLivedToken).mockResolvedValue({ access_token: "short", user_id: id, permissions });
  vi.mocked(ig.fetchInstagramProfile).mockResolvedValue({ user_id: `${id}_${session.userId}`, username });
};

beforeEach(async () => {
  jar.clear();
  process.env.APP_URL = "https://app.test";
  process.env.META_APP_ID = "id";
  process.env.META_APP_SECRET = "secret";
  await db.user.deleteMany({ where: { email: EMAIL } });
  session.userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x" } })).id;
});
afterAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
});

describe("droit de publier refusé sur l'écran d'autorisation", () => {
  it("aucun compte enregistré, et on le dit tout de suite", async () => {
    openInBrowser("a", "compte_a", ["instagram_business_basic"]);
    expect(await finish("instagram")).toMatchObject({ status: "error", detail: expect.stringMatching(/publier non accordée/) });

    vi.mocked(tt.exchangeTikTokCode).mockResolvedValue({ access_token: "t", refresh_token: "r", scope: "user.info.basic" } as never);
    expect(await finish("tiktok")).toMatchObject({ status: "error", detail: expect.stringMatching(/non accordée/) });

    vi.mocked(yt.exchangeYouTubeCode).mockResolvedValue({
      access_token: "t",
      refresh_token: "r",
      expires_in: 3600,
      scope: "https://www.googleapis.com/auth/youtube.readonly",
    } as never);
    expect(await finish("youtube")).toMatchObject({ status: "error", detail: expect.stringMatching(/non accordée/) });
    expect(await db.socialAccount.count({ where: { userId: session.userId } })).toBe(0);
  });

  it("droit accordé : compte connecté", async () => {
    openInBrowser("a", "compte_a");
    expect((await finish("instagram")).status).toBe("connected");
    vi.mocked(yt.exchangeYouTubeCode).mockResolvedValue({
      access_token: "t",
      refresh_token: "r",
      expires_in: 3600,
      scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
    } as never);
    vi.mocked(yt.fetchYouTubeChannel).mockResolvedValue({ id: `yt_${session.userId}`, title: "Chaîne" });
    expect((await finish("youtube")).status).toBe("connected");
  });
});

describe("mauvais compte ouvert chez Instagram", () => {
  it("ajouter ou reconnecter un compte précis force le choix ; première connexion inchangée", async () => {
    expect((await begin()).has("force_reauth")).toBe(false);
    expect((await begin("?another=1")).get("force_reauth")).toBe("true");
    expect((await begin("?account=abc")).get("force_reauth")).toBe("true");
  });

  it("« Ajouter un autre compte » qui revient sur un compte déjà connecté : expliqué", async () => {
    openInBrowser("a", "compte_a");
    await finish("instagram");
    await begin("?another=1");
    expect(await finish("instagram")).toMatchObject({ status: "other_account", detail: expect.stringMatching(/@compte_a, déjà connecté/) });
    // Un vrai autre compte passe normalement.
    await begin("?another=1");
    openInBrowser("b", "compte_b");
    expect((await finish("instagram")).status).toBe("connected");
  });

  it("« Reconnecter » le compte B alors que A est ouvert : on dit que B reste à reconnecter", async () => {
    openInBrowser("a", "compte_a");
    await finish("instagram");
    openInBrowser("b", "compte_b");
    await finish("instagram");
    const b = await db.socialAccount.findFirstOrThrow({ where: { userId: session.userId, username: "compte_b" } });
    await begin(`?account=${b.id}`);
    openInBrowser("a", "compte_a");
    expect(await finish("instagram")).toMatchObject({ status: "other_account", detail: expect.stringMatching(/pas @compte_b/) });
    await begin(`?account=${b.id}`);
    openInBrowser("b", "compte_b");
    expect((await finish("instagram")).status).toBe("connected");
  });
});
