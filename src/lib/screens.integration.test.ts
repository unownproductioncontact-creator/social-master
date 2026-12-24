// Test d'intégration des écrans : vraies requêtes Prisma contre la base de dev locale, pg-boss et session
// simulés. On vérifie : une annulation ou une suppression refusée le DIT (et ne change rien), la relance d'un
// post en échec, « C'est fait » sur un brouillon TikTok, les listes « à venir » / « À vérifier », et le renvoi
// d'une même carte de la publication en masse, qui ne doit jamais programmer deux fois la même vidéo.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const boss = { send: vi.fn(async () => "job-id"), cancel: vi.fn(async () => {}) };
vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  MEDIA_IMPORT_QUEUE: "media-import",
  getBoss: () => boss,
  dbFromPrismaTx: vi.fn(),
}));

let userId = "";
vi.mock("@/lib/dal", () => ({ verifySession: async () => ({ userId }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));

// Annulation refusée par le planificateur (« Envoi en cours… », vidéo YouTube impossible à annuler).
const refusal = vi.hoisted(() => ({ message: null as string | null }));
vi.mock("@/lib/scheduler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduler")>();
  return {
    ...actual,
    unschedulePost: async (...args: Parameters<typeof actual.unschedulePost>) => {
      if (refusal.message) throw new Error(refusal.message);
      return actual.unschedulePost(...args);
    },
  };
});

const { db } = await import("@/lib/db");
const { deletePost, markTikTokFinalizedAction, retryPostAction, unschedulePostAction } = await import("@/lib/actions/posts");
const { getScheduledBulkCards } = await import("@/lib/actions/bulk-info");
const { scheduleManyPosts } = await import("@/lib/bulk-scheduler");
const { getPostsToCheck, getTikTokDraftsToFinish, getUpcomingPosts, upcomingTargetsWhere } = await import("@/lib/dashboard-data");

const TEST_EMAIL = "vitest-screens@test.local";
const BUSY = "Envoi en cours vers Instagram : réessayez dans quelques minutes.";
const TZ = "Europe/Paris";
const HOUR = 3_600_000;
const inHours = (h: number) => new Date(Date.now() + h * HOUR);

const accountIds = {} as Record<"INSTAGRAM" | "TIKTOK", string>;
let videoId: string;

type TargetInput = {
  platform: "INSTAGRAM" | "TIKTOK";
  status: "PENDING" | "PROCESSING" | "PUBLISHED" | "FAILED" | "SENT_TO_INBOX";
  scheduledAt?: Date;
  errorCode?: string;
  platformOptions?: Record<string, string>;
};

async function createPost(status: "DRAFT" | "SCHEDULED" | "FAILED" | "PARTIALLY_PUBLISHED" | "PUBLISHED", targets: TargetInput[]) {
  return db.post.create({
    data: {
      userId,
      caption: "Post de test",
      status,
      scheduledAt: targets[0].scheduledAt ?? null,
      postMedia: { create: { mediaAssetId: videoId, position: 0 } },
      postTargets: {
        create: targets.map((t) => ({
          ...t,
          socialAccountId: accountIds[t.platform],
          contentType: t.platform === "TIKTOK" ? ("TIKTOK_VIDEO" as const) : ("REEL" as const),
          publishMode: t.platform === "TIKTOK" ? ("TIKTOK_DRAFT" as const) : ("AUTO" as const),
        })),
      },
    },
    include: { postTargets: true },
  });
}

const reload = (id: string) => db.post.findUnique({ where: { id }, include: { postTargets: true } });

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
  userId = (await db.user.create({ data: { email: TEST_EMAIL, passwordHash: "x" } })).id;
  for (const platform of ["INSTAGRAM", "TIKTOK"] as const) {
    accountIds[platform] = (
      await db.socialAccount.create({
        data: { userId, platform, platformAccountId: `${platform}_${userId}`, username: "chaine", accessTokenEnc: "x" },
      })
    ).id;
  }
  videoId = (
    await db.mediaAsset.create({
      data: { userId, storageKey: "media/vitest-screens/v.mp4", mimeType: "video/mp4", sizeBytes: 1000, status: "READY", width: 1080, height: 1920, durationSec: 30 },
    })
  ).id;
});

beforeEach(async () => {
  refusal.message = null;
  await db.post.deleteMany({ where: { userId } });
});

afterAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
});

describe("annuler et supprimer", () => {
  it("annulation refusée : le message revient, le post reste programmé", async () => {
    const post = await createPost("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING", scheduledAt: inHours(2) }]);
    refusal.message = BUSY;
    expect(await unschedulePostAction(post.id)).toEqual({ error: BUSY });
    expect((await reload(post.id))?.status).toBe("SCHEDULED");
  });

  it("annulation réussie : aucune erreur, le post redevient un brouillon", async () => {
    const post = await createPost("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING", scheduledAt: inHours(2) }]);
    expect(await unschedulePostAction(post.id)).toEqual({});
    expect((await reload(post.id))?.status).toBe("DRAFT");
  });

  it("suppression refusée : le message revient et le post existe toujours", async () => {
    const post = await createPost("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING", scheduledAt: inHours(2) }]);
    refusal.message = BUSY;
    expect(await deletePost(post.id)).toEqual({ error: BUSY });
    expect(await reload(post.id)).not.toBeNull();
  });

  it("suppression réussie : redirection ; post introuvable : une erreur, pas un faux succès", async () => {
    const post = await createPost("DRAFT", [{ platform: "INSTAGRAM", status: "PENDING" }]);
    await expect(deletePost(post.id)).rejects.toThrow("REDIRECT /composer");
    expect(await reload(post.id)).toBeNull();
    expect((await deletePost(post.id)).error).toBeTruthy();
  });
});

describe("relancer un post en échec", () => {
  it("« Publier quand même » : repart sans republier le réseau déjà servi", async () => {
    const post = await createPost("PARTIALLY_PUBLISHED", [
      { platform: "INSTAGRAM", status: "FAILED", errorCode: "late_not_published", scheduledAt: inHours(-5) },
      { platform: "TIKTOK", status: "SENT_TO_INBOX", scheduledAt: inHours(-5) },
    ]);
    expect(await retryPostAction({ postId: post.id, timezone: TZ })).toEqual({});
    const after = await reload(post.id);
    expect(after?.status).toBe("SCHEDULED");
    expect(after?.postTargets.find((t) => t.platform === "INSTAGRAM")).toMatchObject({ status: "PENDING", errorCode: null });
    expect(after?.postTargets.find((t) => t.platform === "TIKTOK")?.status).toBe("SENT_TO_INBOX");
  });

  it("« Choisir une date » : programmé à cette date ; une date passée ne change rien", async () => {
    const post = await createPost("FAILED", [
      { platform: "INSTAGRAM", status: "FAILED", errorCode: "check_before_retry", scheduledAt: inHours(-5) },
    ]);
    expect((await retryPostAction({ postId: post.id, timezone: TZ, scheduledAtLocal: "2020-01-01T10:00" })).error).toBeTruthy();
    expect((await reload(post.id))?.status).toBe("FAILED");
    expect(await retryPostAction({ postId: post.id, timezone: TZ, scheduledAtLocal: "2099-06-01T10:00" })).toEqual({});
    const after = await reload(post.id);
    expect(after?.status).toBe("SCHEDULED");
    expect(after?.scheduledAt?.toISOString()).toBe("2099-06-01T08:00:00.000Z");
  });

  it("refusé tant qu'un autre réseau attend son heure : il partirait trop tôt", async () => {
    const post = await createPost("SCHEDULED", [
      { platform: "INSTAGRAM", status: "FAILED", errorCode: "late_not_published", scheduledAt: inHours(-5) },
      { platform: "TIKTOK", status: "PENDING", scheduledAt: inHours(5) },
    ]);
    expect((await retryPostAction({ postId: post.id, timezone: TZ })).error).toBeTruthy();
    expect((await reload(post.id))?.postTargets.find((t) => t.platform === "INSTAGRAM")?.status).toBe("FAILED");
  });
});

describe("tableau de bord et historique", () => {
  it("un post en retard reste « à venir » et apparaît dans « À vérifier »", async () => {
    const late = await createPost("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING", scheduledAt: inHours(-2) }]);
    const next = await createPost("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING", scheduledAt: inHours(2) }]);
    await createPost("DRAFT", [{ platform: "INSTAGRAM", status: "PENDING" }]);
    const now = new Date();
    expect((await getUpcomingPosts(userId, now)).map((p) => [p.id, p.late])).toEqual([[late.id, true], [next.id, false]]);
    expect(await db.postTarget.count({ where: upcomingTargetsWhere(userId) })).toBe(2);
    const toCheck = await getPostsToCheck(userId, now);
    expect(toCheck.map((p) => p.id)).toEqual([late.id]);
    expect(toCheck[0].problems[0].late).toBe(true);
  });

  it("un post dont le premier réseau est parti reste « à venir » pour le suivant", async () => {
    const post = await createPost("SCHEDULED", [
      { platform: "TIKTOK", status: "SENT_TO_INBOX", scheduledAt: inHours(-0.05) },
      { platform: "INSTAGRAM", status: "PENDING", scheduledAt: inHours(0.05) },
    ]);
    const upcoming = await getUpcomingPosts(userId, new Date());
    expect(upcoming.map((p) => p.id)).toEqual([post.id]);
    expect(upcoming[0].at.getTime()).toBeGreaterThan(Date.now());
    expect(await getPostsToCheck(userId, new Date())).toEqual([]);
  });

  it("échecs : 7 derniers jours seulement, avec la relance possible", async () => {
    const post = await createPost("FAILED", [
      { platform: "INSTAGRAM", status: "FAILED", errorCode: "late_not_published", scheduledAt: inHours(-5) },
    ]);
    expect(await getPostsToCheck(userId, new Date())).toMatchObject([{ id: post.id, retry: "late" }]);
    expect(await getPostsToCheck(userId, inHours(8 * 24))).toEqual([]);
  });

  it("« C'est fait » vide la liste TikTok en gardant les autres options ; après 7 jours elle se vide seule", async () => {
    const post = await createPost("PUBLISHED", [
      { platform: "TIKTOK", status: "SENT_TO_INBOX", platformOptions: { draftTiming: "now" } },
    ]);
    const targetId = post.postTargets[0].id;
    expect((await getTikTokDraftsToFinish(userId, new Date())).map((t) => t.id)).toEqual([targetId]);
    expect(await getTikTokDraftsToFinish(userId, inHours(8 * 24))).toEqual([]);

    expect(await markTikTokFinalizedAction(targetId)).toEqual({});
    expect(await getTikTokDraftsToFinish(userId, new Date())).toEqual([]);
    const target = await db.postTarget.findUniqueOrThrow({ where: { id: targetId } });
    expect(target).toMatchObject({ status: "SENT_TO_INBOX", platformOptions: { draftTiming: "now", finalized: expect.any(String) } });
  });

  it("« C'est fait » refusé sur le brouillon d'un autre utilisateur", async () => {
    const post = await createPost("PUBLISHED", [{ platform: "TIKTOK", status: "SENT_TO_INBOX" }]);
    const owner = userId;
    userId = "autre-utilisateur";
    try {
      expect((await markTikTokFinalizedAction(post.postTargets[0].id)).error).toBeTruthy();
    } finally {
      userId = owner;
    }
  });
});

describe("publication en masse : renvoi de la même carte", () => {
  const item = (bulkKey: string, extra: Record<string, unknown> = {}) => ({
    mediaAssetIds: [videoId],
    caption: "Carte",
    hashtags: [],
    platforms: { tiktok: true, instagram: true },
    baseTime: inHours(24),
    timing: { mode: "offset" as const },
    bulkKey,
    ...extra,
  });

  it("deuxième envoi : le post existant est renvoyé, rien n'est créé", async () => {
    const first = await scheduleManyPosts(userId, [item("carte-0001")]);
    if (first.blocked) throw new Error(first.message);
    const postId = first.results[0].postId;
    expect(first.results[0]).toEqual({ index: 0, ok: true, postId });

    const second = await scheduleManyPosts(userId, [item("carte-0001", { caption: "Modifiée" }), item("carte-0002")]);
    if (second.blocked) throw new Error(second.message);
    expect(second.results[0]).toEqual({ index: 0, ok: true, postId, alreadyScheduled: true });
    expect(second.results[1].ok).toBe(true);
    expect(await db.post.count({ where: { userId } })).toBe(2);
    expect((await reload(postId!))?.caption).toBe("Carte");
    expect(await getScheduledBulkCards(["carte-0001", "carte-inconnue"])).toEqual({ "carte-0001": postId });
  });

  it("lot plein côté TikTok : le renvoyer n'est pas bloqué par ses propres posts", async () => {
    const lot = Array.from({ length: 5 }, (_, i) => item(`carte-tt-${i}`));
    const first = await scheduleManyPosts(userId, lot);
    expect(first).toMatchObject({ blocked: false, scheduled: 5 });
    expect(await scheduleManyPosts(userId, lot)).toMatchObject({ blocked: false, scheduled: 5, failed: 0 });
    expect(await db.post.count({ where: { userId } })).toBe(5);
  });

  it("envoi précédent encore en cours : refusé ; interrompu : terminé sans second post", async () => {
    const draft = await createPost("DRAFT", [{ platform: "INSTAGRAM", status: "PENDING" }]);
    await db.post.update({ where: { id: draft.id }, data: { bulkKey: "carte-0003" } });
    const busy = await scheduleManyPosts(userId, [item("carte-0003")]);
    expect(busy).toMatchObject({ blocked: false, failed: 1 });

    await db.post.update({ where: { id: draft.id }, data: { updatedAt: inHours(-1) } });
    const resumed = await scheduleManyPosts(userId, [item("carte-0003")]);
    expect(resumed).toMatchObject({ blocked: false, scheduled: 1, results: [{ ok: true, postId: draft.id }] });
    expect(await db.post.count({ where: { userId } })).toBe(1);
    expect((await reload(draft.id))?.status).toBe("SCHEDULED");
  });
});
