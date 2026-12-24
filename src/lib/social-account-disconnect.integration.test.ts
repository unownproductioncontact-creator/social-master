// Déconnexion d'un compte : ses publications à venir sont annulées AVANT la suppression, y compris chez
// YouTube, et jamais celles des autres comptes. Base locale réelle ; YouTube et pg-boss simulés.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const boss = { send: vi.fn(async () => "job"), cancel: vi.fn(async () => {}) };
vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  getBoss: () => boss,
  dbFromPrismaTx: vi.fn(),
}));
vi.mock("@/lib/youtube-token", () => ({ freshYouTubeAccessToken: vi.fn(async () => "yt-token") }));
vi.mock("@/lib/providers/youtube", () => ({
  fetchYouTubeVideoSummary: vi.fn(),
  deleteYouTubeVideo: vi.fn(),
  unscheduleYouTubeVideo: vi.fn(),
  refreshYouTubeAccessToken: vi.fn(),
  fetchYouTubeChannel: vi.fn(),
  setYouTubeThumbnail: vi.fn(),
  fetchYouTubeVideoDetails: vi.fn(),
  listYouTubeChannelVideos: vi.fn(),
  updateYouTubeVideo: vi.fn(),
}));
const session = { userId: "" };
vi.mock("@/lib/dal", () => ({ verifySession: async () => ({ isAuth: true, userId: session.userId }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const { db } = await import("@/lib/db");
const { disconnectAccountForUser, disconnectImpacts, disconnectNotice } = await import("@/lib/social-account-disconnect");
const { setPrincipalAccount } = await import("@/lib/actions/social-accounts");
const { principalAccount } = await import("@/lib/social-accounts");
const { fetchYouTubeVideoSummary, deleteYouTubeVideo, unscheduleYouTubeVideo } = await import("@/lib/providers/youtube");

const EMAIL = "vitest-disconnect@test.local";
const LATER = new Date(Date.now() + 5 * 86_400_000);
let userId: string;
let youtube: string;
let instagram: string;

type Status = "PENDING" | "PROCESSING" | "PLATFORM_SCHEDULED" | "PUBLISHED" | "FAILED";
type PostStatus = "DRAFT" | "SCHEDULED" | "PUBLISHED" | "PARTIALLY_PUBLISHED" | "FAILED";

async function account(platform: "YOUTUBE" | "INSTAGRAM", key: string) {
  return (
    await db.socialAccount.create({
      data: { userId, platform, platformAccountId: `${key}_${userId}`, username: key, accessTokenEnc: "x" },
    })
  ).id;
}

/** Post avec une cible par compte donné, et un job en attente pour celles qui restent à partir. */
async function post(status: PostStatus, targets: Array<[string, Status]>) {
  const created = await db.post.create({ data: { userId, status, scheduledAt: status === "DRAFT" ? null : LATER } });
  for (const [accountId, targetStatus] of targets) {
    const platform = accountId === instagram ? "INSTAGRAM" : "YOUTUBE";
    const target = await db.postTarget.create({
      data: {
        postId: created.id,
        socialAccountId: accountId,
        platform,
        contentType: platform === "INSTAGRAM" ? "REEL" : "YOUTUBE_SHORT",
        status: targetStatus,
        scheduledAt: LATER,
        platformPostId: targetStatus === "PLATFORM_SCHEDULED" || targetStatus === "PUBLISHED" ? `vid_${created.id}` : null,
      },
    });
    await db.publishJob.create({
      data: { postTargetId: target.id, runAt: LATER, idempotencyKey: `dis-${target.id}`, state: targetStatus === "PENDING" ? "WAITING" : "COMPLETED" },
    });
  }
  return created.id;
}
const readPost = (id: string) => db.post.findUniqueOrThrow({ where: { id }, include: { postTargets: true } });

beforeEach(async () => {
  vi.mocked(fetchYouTubeVideoSummary).mockReset().mockResolvedValue({ privacyStatus: "private" } as never);
  vi.mocked(deleteYouTubeVideo).mockReset().mockResolvedValue(undefined);
  vi.mocked(unscheduleYouTubeVideo).mockReset().mockResolvedValue(undefined);
  boss.cancel.mockClear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  await db.user.deleteMany({ where: { email: EMAIL } });
  userId = session.userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x" } })).id;
  youtube = await account("YOUTUBE", "chaine");
  instagram = await account("INSTAGRAM", "insta");
});
afterAll(async () => {
  vi.restoreAllMocks();
  await db.user.deleteMany({ where: { email: EMAIL } });
});

describe("déconnexion", () => {
  it("vidéo déjà chez YouTube : annulée là-bas, post repassé en brouillon, compte supprimé", async () => {
    const id = await post("SCHEDULED", [[youtube, "PLATFORM_SCHEDULED"]]);
    expect(await disconnectAccountForUser(userId, youtube, 1)).toEqual({});
    expect(deleteYouTubeVideo).toHaveBeenCalledWith("yt-token", `vid_${id}`);
    expect(await readPost(id)).toMatchObject({ status: "DRAFT", scheduledAt: null, postTargets: [] });
    expect(await db.socialAccount.count({ where: { id: youtube } })).toBe(0);
  });

  it("post à deux comptes : seule la cible de ce compte part, l'autre reste programmée à la même heure", async () => {
    const id = await post("SCHEDULED", [[youtube, "PLATFORM_SCHEDULED"], [instagram, "PENDING"]]);
    expect(await disconnectAccountForUser(userId, youtube, 1)).toEqual({});
    expect(deleteYouTubeVideo).toHaveBeenCalledTimes(1);
    const after = await readPost(id);
    expect(after).toMatchObject({ status: "SCHEDULED", scheduledAt: LATER });
    expect(after.postTargets).toMatchObject([{ socialAccountId: instagram, status: "PENDING", scheduledAt: LATER }]);
    expect(await db.publishJob.count({ where: { postTarget: { postId: id }, state: "WAITING" } })).toBe(1);
  });

  it("l'inverse : déconnecter Instagram ne touche pas à la vidéo programmée chez YouTube", async () => {
    const id = await post("SCHEDULED", [[youtube, "PLATFORM_SCHEDULED"], [instagram, "PENDING"]]);
    expect(await disconnectAccountForUser(userId, instagram, 1)).toEqual({});
    expect(deleteYouTubeVideo).not.toHaveBeenCalled();
    expect(boss.cancel).toHaveBeenCalledTimes(1);
    expect((await readPost(id)).postTargets).toMatchObject([{ socialAccountId: youtube, status: "PLATFORM_SCHEDULED" }]);
  });

  it("YouTube refuse l'annulation : le compte reste connecté et la vidéo reste suivie", async () => {
    const id = await post("SCHEDULED", [[youtube, "PLATFORM_SCHEDULED"]]);
    vi.mocked(fetchYouTubeVideoSummary).mockRejectedValue(new Error("503"));
    expect((await disconnectAccountForUser(userId, youtube, 1)).error).toMatch(/reste connecté/);
    expect((await readPost(id)).postTargets).toMatchObject([{ status: "PLATFORM_SCHEDULED" }]);
    expect(await db.socialAccount.count({ where: { id: youtube } })).toBe(1);
  });

  it("envoi en cours : refus, rien d'annulé", async () => {
    await post("SCHEDULED", [[youtube, "PROCESSING"]]);
    const waiting = await post("SCHEDULED", [[youtube, "PLATFORM_SCHEDULED"]]);
    expect(await disconnectAccountForUser(userId, youtube, 1)).toEqual({
      error: "Envoi en cours vers YouTube : réessayez dans quelques minutes.",
    });
    expect(deleteYouTubeVideo).not.toHaveBeenCalled();
    expect((await readPost(waiting)).status).toBe("SCHEDULED");
  });

  it("plus de publications programmées qu'annoncé : refus, rien d'annulé", async () => {
    const id = await post("SCHEDULED", [[instagram, "PENDING"]]);
    expect((await disconnectAccountForUser(userId, instagram, 0)).error).toMatch(/1 publication programmée/);
    expect((await readPost(id)).status).toBe("SCHEDULED");
  });

  it("statut des autres posts : publié reste publié, un échec ne reste pas collé au post", async () => {
    const published = await post("PUBLISHED", [[youtube, "PUBLISHED"]]);
    const partial = await post("PARTIALLY_PUBLISHED", [[youtube, "FAILED"], [instagram, "PUBLISHED"]]);
    const failed = await post("FAILED", [[youtube, "FAILED"]]);
    expect(await disconnectAccountForUser(userId, youtube, 0)).toEqual({});
    expect((await readPost(published)).status).toBe("PUBLISHED");
    expect((await readPost(partial)).status).toBe("PUBLISHED");
    expect((await readPost(failed)).status).toBe("DRAFT");
  });

  it("compte d'un autre utilisateur : introuvable", async () => {
    expect((await disconnectAccountForUser("quelqu-un-d-autre", youtube)).error).toMatch(/introuvable/);
  });
});

describe("confirmation", () => {
  it("compte exactement ce qui sera annulé, perdu ou gardé, compte par compte", async () => {
    await post("SCHEDULED", [[youtube, "PLATFORM_SCHEDULED"], [instagram, "PENDING"]]);
    await post("SCHEDULED", [[youtube, "PENDING"]]);
    await post("DRAFT", [[youtube, "PENDING"]]);
    await post("PUBLISHED", [[youtube, "PUBLISHED"]]);
    const impacts = await disconnectImpacts(userId);
    expect(impacts.get(youtube)).toEqual({ upcoming: 2, onYouTube: 1, drafts: 1, published: 1 });
    expect(impacts.get(instagram)).toEqual({ upcoming: 1, onYouTube: 0, drafts: 0, published: 0 });
  });

  it("le dit en clair, compte principal compris", () => {
    const text = disconnectNotice("YOUTUBE", { upcoming: 5, onYouTube: 3, drafts: 0, published: 12 }, "@clips").join("\n");
    expect(text).toMatch(/5 publications programmées seront annulées, dont 3 vidéos déjà déposées chez YouTube/);
    expect(text).toMatch(/12 publications déjà parties/);
    expect(text).toMatch(/@clips prendra sa place/);
    expect(disconnectNotice("TIKTOK", { upcoming: 0, onYouTube: 0, drafts: 0, published: 0 })[0]).toMatch(/Aucune publication/);
  });
});

describe("définir comme principal", () => {
  it("un seul principal par réseau, les autres réseaux ne bougent pas", async () => {
    const second = await account("YOUTUBE", "clips");
    await setPrincipalAccount(instagram);
    await setPrincipalAccount(second);
    let accounts = await db.socialAccount.findMany({ where: { userId } });
    expect(principalAccount(accounts, "YOUTUBE")?.id).toBe(second);
    await setPrincipalAccount(youtube);
    accounts = await db.socialAccount.findMany({ where: { userId } });
    expect(accounts.filter((a) => a.isPrincipal).map((a) => a.id).sort()).toEqual([youtube, instagram].sort());
  });
});
