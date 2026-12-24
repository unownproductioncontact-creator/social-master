// Aucune publication en double, aucune perdue en silence : vrai handler et vrais fournisseurs Instagram /
// YouTube / Facebook / TikTok contre la base de dev locale ; seul `fetch` est simulé (plateformes), avec
// pg-boss, R2, Telegram et le chiffrement. Chaque cas coupe l'envoi à un endroit précis.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import type { JobWithMetadata } from "pg-boss";

const boss = { send: vi.fn(async () => "job-id"), cancel: vi.fn(async () => {}) };
vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  getBoss: () => boss,
  dbFromPrismaTx: vi.fn(),
}));
vi.mock("@/lib/crypto", () => ({
  encryptToken: (v: string) => `enc:${Buffer.from(v).toString("base64")}`,
  decryptToken: (v: string) => (v.startsWith("enc:") ? Buffer.from(v.slice(4), "base64").toString() : v),
}));
vi.mock("@/lib/storage", () => ({
  getPublicMediaUrl: (key: string) => `https://worker.test/m/${key}`,
  mediaWorkerEnabled: () => true,
  mediaWorkerPushConfig: () => ({ url: "https://worker.test", secret: "s" }),
  deleteObject: vi.fn(async () => {}),
}));
vi.mock("@/lib/image-convert", () => ({
  ensureJpegVersion: vi.fn(async (key: string, mime: string) => (mime === "image/jpeg" ? key : `${key}.converted.jpg`)),
}));
vi.mock("@/lib/telegram", () => ({ notifyTelegram: vi.fn(async () => {}) }));
// Attentes réelles (30 s entre deux lectures) ramenées à 1 ms ; tout le reste est le vrai code.
vi.mock("@/lib/providers/instagram", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/instagram")>();
  return {
    ...actual,
    prepareInstagramMedia: (p: Parameters<typeof actual.prepareInstagramMedia>[0]) => actual.prepareInstagramMedia(p, 1, 5000),
  };
});
vi.mock("@/lib/providers/tiktok", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers/tiktok")>();
  return { ...actual, waitForTikTokInbox: (token: string, id: string) => actual.waitForTikTokInbox(token, id, 1, 5000) };
});

const { db } = await import("@/lib/db");
const { handlePublishBatch, markFailure } = await import("@/worker/publish-job");
const { notifyTelegram } = await import("@/lib/telegram");
const { classifyPublishError, FacebookStillProcessingError } = await import("@/lib/errors");

const TEST_EMAIL = "vitest-publish-safety@test.local";
const HOUR = 3_600_000;
const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=secret-session";

type Platform = "INSTAGRAM" | "YOUTUBE" | "FACEBOOK" | "TIKTOK";
type ContentType =
  | "REEL"
  | "STORY"
  | "YOUTUBE_SHORT"
  | "FACEBOOK_PHOTO"
  | "FACEBOOK_PHOTOS"
  | "FACEBOOK_VIDEO"
  | "FACEBOOK_REEL"
  | "TIKTOK_PHOTO";

let userId: string;
const accounts = {} as Record<Platform, string>;
let video: string;
let png: string;
let png2: string;

let calls: { url: string; method: string; body: URLSearchParams | string | undefined }[] = [];
type Answer = { status?: number; json?: unknown; headers?: Record<string, string> } | "lost";
/** Réponse d'une plateforme ; « lost » = demande reçue mais réponse jamais arrivée. */
function platforms(answer: (url: string, method: string, body: string) => Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body instanceof URLSearchParams ? init.body : typeof init?.body === "string" ? init.body : undefined;
      calls.push({ url, method, body });
      const a = answer(url, method, String(body ?? ""));
      if (a === "lost") throw new TypeError("terminated");
      return new Response(a.json === undefined ? null : JSON.stringify(a.json), { status: a.status ?? 200, headers: a.headers });
    })
  );
}
const sent = (part: string, method = "POST") => calls.filter((c) => c.method === method && c.url.includes(part));

async function seed(
  platform: Platform,
  contentType: ContentType,
  opts: { media?: string[]; scheduledAt?: Date; trace?: object; postId?: string; postStatus?: "DRAFT" | "SCHEDULED"; caption?: string } = {}
) {
  const scheduledAt = opts.scheduledAt ?? new Date();
  const postId =
    opts.postId ??
    (await db.post.create({ data: { userId, caption: opts.caption ?? "Ils ont tout raflé", status: opts.postStatus ?? "SCHEDULED", scheduledAt } })).id;
  if (!opts.postId) {
    await db.postMedia.createMany({ data: (opts.media ?? [video]).map((mediaAssetId, position) => ({ postId, mediaAssetId, position })) });
  }
  const target = await db.postTarget.create({
    data: {
      postId,
      socialAccountId: accounts[platform],
      platform,
      contentType,
      publishMode: platform === "TIKTOK" ? "TIKTOK_DRAFT" : "AUTO",
      status: opts.trace ? "PROCESSING" : "PENDING",
      scheduledAt,
      publishTrace: opts.trace,
    },
  });
  const key = `vitest-safe-${target.id}`;
  await db.publishJob.create({ data: { postTargetId: target.id, runAt: scheduledAt, idempotencyKey: key, state: "WAITING" } });
  return { postId, targetId: target.id, key };
}

const run = (t: { targetId: string; key: string }, retryCount = 0) =>
  handlePublishBatch([
    { id: "job-1", data: { postTargetId: t.targetId, idempotencyKey: t.key }, retryCount, retryLimit: 3 },
  ] as unknown as JobWithMetadata<{ postTargetId: string; idempotencyKey: string }>[]).then((r) => r[0].status);
const read = (id: string) => db.postTarget.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  process.env.GOOGLE_CLIENT_ID = "gci";
  process.env.GOOGLE_CLIENT_SECRET = "gcs";
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
  userId = (await db.user.create({ data: { email: TEST_EMAIL, passwordHash: "x" } })).id;
  for (const platform of ["INSTAGRAM", "YOUTUBE", "FACEBOOK", "TIKTOK"] as const) {
    accounts[platform] = (
      await db.socialAccount.create({
        data: { userId, platform, platformAccountId: `acc_${platform}`, username: `compte_${platform.toLowerCase()}`, accessTokenEnc: "tok", refreshTokenEnc: "refresh" },
      })
    ).id;
  }
  const media = async (storageKey: string, mimeType: string) =>
    (await db.mediaAsset.create({ data: { userId, storageKey, mimeType, sizeBytes: 1000, status: "READY" } })).id;
  video = await media("media/vitest-safe/v.mp4", "video/mp4");
  png = await media("media/vitest-safe/slide.png", "image/png");
  png2 = await media("media/vitest-safe/slide2.png", "image/png");
});

beforeEach(() => {
  calls = [];
  vi.mocked(notifyTelegram).mockClear();
  boss.send.mockClear();
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => {
  await db.user.deleteMany({ where: { email: TEST_EMAIL } });
});

/** Instagram où `publish` décide du sort de media_publish et `status` du statut du conteneur ensuite. */
function instagram(opts: { publish: () => Answer; status?: () => Answer; list?: unknown[]; quota?: number }) {
  let containers = 0;
  platforms((url, method) => {
    if (url.includes("content_publishing_limit")) return { json: { data: [{ quota_usage: opts.quota ?? 0, config: { quota_total: 50 } }] } };
    if (url.includes("/media_publish")) return opts.publish();
    if (method === "POST" && url.includes("/media")) return { json: { id: `c${++containers}` } };
    if (url.includes("fields=status_code")) return sent("/media_publish").length > 0 && opts.status ? opts.status() : { json: { status_code: "FINISHED" } };
    if (url.includes("/media?")) return { json: { data: opts.list ?? [] } };
    if (url.includes("fields=permalink")) return { json: { permalink: "https://instagram.com/reel/x" } };
    return { status: 500, json: {} };
  });
}

describe("Instagram", () => {
  it("réponse de media_publish perdue, Reel en ligne : retrouvé sur le compte, jamais republié", async () => {
    // Un ancien post identique, déjà connu de l'app : ne doit pas être pris pour le nôtre.
    const old = await seed("INSTAGRAM", "REEL");
    await db.postTarget.update({ where: { id: old.targetId }, data: { status: "PUBLISHED", platformPostId: "m_connu" } });
    const t = await seed("INSTAGRAM", "REEL");
    const now = new Date().toISOString();
    let readable = false;
    instagram({
      publish: () => "lost",
      status: () => (readable ? { json: { status_code: "PUBLISHED" } } : { status: 500, json: {} }),
      list: [
        { id: "m_autre", caption: "Autre légende", timestamp: now, permalink: "https://ig/autre" },
        { id: "m_connu", caption: "Ils ont tout raflé", timestamp: now, permalink: "https://ig/connu" },
        { id: "m_notre", caption: "Ils ont tout raflé", timestamp: now, permalink: "https://ig/notre" },
        { id: "m_vieux", caption: "Ils ont tout raflé", timestamp: "2026-01-01T10:00:00+0000", permalink: "https://ig/vieux" },
      ],
    });

    expect(await run(t)).toBe("failed");
    expect(await read(t.targetId)).toMatchObject({ status: "PROCESSING", errorCode: "publish_unverified", publishTrace: { kind: "instagram", containerId: "c1" } });

    readable = true;
    expect(await run(t, 1)).toBe("completed");
    expect(sent("/media_publish")).toHaveLength(1);
    expect(await read(t.targetId)).toMatchObject({
      status: "PUBLISHED",
      platformPostId: "m_notre",
      platformPostUrl: "https://ig/notre",
      errorCode: null,
      publishTrace: null,
    });
  });

  it("coupure juste avant la publication : le conteneur déjà prêt est publié, pas un second", async () => {
    const t = await seed("INSTAGRAM", "REEL", { trace: { kind: "instagram", containerId: "c_pret", startedAt: new Date().toISOString() } });
    instagram({ publish: () => ({ json: { id: "m1" } }) });
    expect(await run(t, 1)).toBe("completed");
    expect(sent("/media_publish").map((c) => (c.body as URLSearchParams).get("creation_id"))).toEqual(["c_pret"]);
    expect(sent("/acc_INSTAGRAM/media").filter((c) => !c.url.includes("media_publish"))).toHaveLength(0);
    expect((await read(t.targetId)).platformPostId).toBe("m1");
  });

  it("jamais de réponse claire : échec « à vérifier » à la dernière tentative, un seul conteneur", async () => {
    const t = await seed("INSTAGRAM", "STORY");
    instagram({ publish: () => ({ status: 500, json: {} }), status: () => ({ status: 500, json: {} }) });
    expect([await run(t), await run(t, 1), await run(t, 2), await run(t, 3)]).toEqual(["failed", "failed", "failed", "deadletter"]);
    expect(sent("/media_publish")).toHaveLength(1);
    const target = await read(t.targetId);
    expect(target).toMatchObject({ status: "FAILED", errorCode: "check_before_retry" });
    expect(target.errorMessage).toMatch(/peut-être déjà en ligne\. Vérifiez sur Instagram avant de republier/);
  });

  it("Story en ligne malgré la réponse perdue : publiée, sans lien (l'API ne liste pas les Stories)", async () => {
    const t = await seed("INSTAGRAM", "STORY");
    instagram({ publish: () => "lost", status: () => ({ json: { status_code: "PUBLISHED" } }) });
    expect(await run(t)).toBe("completed");
    expect(await read(t.targetId)).toMatchObject({ status: "PUBLISHED", platformPostId: null });
  });

  it("quota atteint : reconnu comme tel, sans nouvel essai", async () => {
    const t = await seed("INSTAGRAM", "REEL");
    instagram({ publish: () => ({ json: { id: "m" } }), quota: 50 });
    expect(await run(t)).toBe("deadletter");
    expect((await read(t.targetId)).errorCode).toBe("ig_quota");
    expect((await db.socialAccount.findUniqueOrThrow({ where: { id: accounts.INSTAGRAM } })).status).toBe("ACTIVE");
  });

  it("accroc de base juste APRÈS la publication : la cible reste publiée et ne repart pas", async () => {
    const t = await seed("INSTAGRAM", "REEL");
    instagram({ publish: () => ({ json: { id: "m1" } }) });
    const journal = vi.spyOn(db.activityLog, "create").mockRejectedValueOnce(new Error("connexion perdue"));
    expect(await run(t)).toBe("completed");
    journal.mockRestore();
    expect(await run(t, 1)).toBe("completed");
    expect(sent("/media_publish")).toHaveLength(1);
    expect((await read(t.targetId)).status).toBe("PUBLISHED");
    expect((await db.post.findUniqueOrThrow({ where: { id: t.postId } })).status).toBe("PUBLISHED");
  });

  it("base coupée au moment de noter la publication : retrouvée ensuite, jamais annoncée comme un simple échec", async () => {
    const t = await seed("INSTAGRAM", "REEL", { caption: "Accroc de base" });
    instagram({
      publish: () => ({ json: { id: "m_base" } }),
      status: () => ({ json: { status_code: "PUBLISHED" } }),
      list: [{ id: "m_base", caption: "Accroc de base", timestamp: new Date().toISOString(), permalink: "https://ig/m1" }],
    });
    const updateMany = db.postTarget.updateMany.bind(db.postTarget);
    const broken = vi.spyOn(db.postTarget, "updateMany").mockImplementation(((args: { data: { status?: string } }) =>
      args.data.status === "PUBLISHED" ? Promise.reject(new Error("connexion perdue")) : updateMany(args as never)) as never);
    expect(await run(t)).toBe("failed");
    expect((await read(t.targetId)).errorCode).toBe("publish_unverified");
    expect(await run(t, 3)).toBe("deadletter");
    expect((await read(t.targetId)).errorCode).toBe("check_before_retry");
    broken.mockRestore();
    await db.postTarget.update({ where: { id: t.targetId }, data: { status: "PROCESSING" } });
    await db.post.update({ where: { id: t.postId }, data: { status: "SCHEDULED" } });
    expect(await run(t, 1)).toBe("completed");
    expect(await read(t.targetId)).toMatchObject({ status: "PUBLISHED", platformPostId: "m_base" });
    expect(sent("/media_publish")).toHaveLength(1);
  });

  it("compte « reconnexion requise » qui publie : redevient actif", async () => {
    await db.socialAccount.update({ where: { id: accounts.INSTAGRAM }, data: { status: "NEEDS_REAUTH" } });
    const t = await seed("INSTAGRAM", "REEL");
    instagram({ publish: () => ({ json: { id: "m1" } }) });
    await run(t);
    expect((await db.socialAccount.findUniqueOrThrow({ where: { id: accounts.INSTAGRAM } })).status).toBe("ACTIVE");
  });
});

describe("début de job", () => {
  it("post repassé en brouillon, ou programmation remplacée : l'ancien job ne publie rien", async () => {
    instagram({ publish: () => ({ json: { id: "m" } }) });
    const draft = await seed("INSTAGRAM", "REEL", { postStatus: "DRAFT" });
    expect(await run(draft)).toBe("completed");
    const replaced = await seed("INSTAGRAM", "REEL");
    expect(await run({ targetId: replaced.targetId, key: "ancienne-cle" })).toBe("completed");
    expect(calls).toHaveLength(0);
    expect([(await read(draft.targetId)).status, (await read(replaced.targetId)).status]).toEqual(["PENDING", "PENDING"]);
  });

  it("annulé pendant la prise en charge : rien ne part, la cible est rendue", async () => {
    instagram({ publish: () => ({ json: { id: "m" } }) });
    const t = await seed("INSTAGRAM", "REEL");
    const updateMany = db.postTarget.updateMany.bind(db.postTarget);
    const spy = vi.spyOn(db.postTarget, "updateMany").mockImplementationOnce((async (args: never) => {
      const claimed = await updateMany(args);
      await db.post.update({ where: { id: t.postId }, data: { status: "DRAFT" } });
      return claimed;
    }) as never);
    expect(await run(t)).toBe("completed");
    spy.mockRestore();
    expect(calls).toHaveLength(0);
    expect((await read(t.targetId)).status).toBe("PENDING");
  });

  it("un échec noté trop tard n'efface jamais une publication faite", async () => {
    for (const status of ["PUBLISHED", "SENT_TO_INBOX", "PLATFORM_SCHEDULED"] as const) {
      const t = await seed("INSTAGRAM", "REEL");
      await db.postTarget.update({ where: { id: t.targetId }, data: { status } });
      expect(await markFailure(t.targetId, t.key, true, "ig_unknown", "raté", "raté")).toBe(false);
      expect(await read(t.targetId)).toMatchObject({ status, errorCode: null });
    }
    expect(notifyTelegram).not.toHaveBeenCalled();
  });

  it("cible conclue en échec : une relance tardive de pg-boss ne publie rien", async () => {
    instagram({ publish: () => ({ json: { id: "m" } }) });
    const t = await seed("INSTAGRAM", "REEL");
    await db.postTarget.update({ where: { id: t.targetId }, data: { status: "FAILED", errorCode: "check_before_retry" } });
    expect(await run(t, 1)).toBe("completed");
    expect(calls).toHaveLength(0);
    expect((await read(t.targetId)).status).toBe("FAILED");
  });

  it("2e cible d'un post dont la 1re est déjà publiée : elle part", async () => {
    instagram({ publish: () => ({ json: { id: "m2" } }) });
    const first = await seed("FACEBOOK", "FACEBOOK_PHOTO");
    const second = await seed("INSTAGRAM", "REEL", { postId: first.postId });
    await db.postTarget.update({ where: { id: first.targetId }, data: { status: "PUBLISHED" } });
    expect(await run(second)).toBe("completed");
    expect((await read(second.targetId)).status).toBe("PUBLISHED");
  });

  it("plus de 3 h de retard : pas publié, expliqué, avec le compte et la légende dans l'alerte ; 2 h : publié", async () => {
    instagram({ publish: () => ({ json: { id: "m" } }) });
    const late = await seed("INSTAGRAM", "REEL", { scheduledAt: new Date(Date.now() - 3.1 * HOUR) });
    expect(await run(late)).toBe("deadletter");
    expect(calls).toHaveLength(0);
    expect(await read(late.targetId)).toMatchObject({
      status: "FAILED",
      errorCode: "late_not_published",
      errorMessage: "Heure prévue dépassée de plus de 3 h : pas publié. Vérifiez puis choisissez « Publier maintenant » ou une nouvelle date.",
    });
    expect(notifyTelegram).toHaveBeenCalledWith(expect.stringMatching(/Instagram — @compte_instagram[\s\S]*Ils ont tout raflé/), { userId });

    expect(await run(await seed("INSTAGRAM", "REEL", { scheduledAt: new Date(Date.now() - 2 * HOUR) }))).toBe("completed");
  });

  it("en retard mais déjà en ligne : constaté, pas compté comme manqué", async () => {
    const t = await seed("INSTAGRAM", "STORY", {
      scheduledAt: new Date(Date.now() - 5 * HOUR),
      trace: { kind: "instagram", containerId: "c", startedAt: new Date(Date.now() - 5 * HOUR).toISOString() },
    });
    platforms(() => ({ json: { status_code: "PUBLISHED" } }));
    expect(await run(t, 1)).toBe("completed");
    expect((await read(t.targetId)).status).toBe("PUBLISHED");
  });
});

describe("YouTube", () => {
  const google = (opts: { push: () => Answer; session: () => Answer }) =>
    platforms((url, method) => {
      if (url.startsWith("https://oauth2.googleapis.com")) return { json: { access_token: "at", expires_in: 3600 } };
      if (url.endsWith("/push")) return opts.push();
      if (url === SESSION) return opts.session();
      if (method === "POST" && url.includes("uploadType=resumable")) return { headers: { location: SESSION }, json: {} };
      if (method === "DELETE") return { status: 204 };
      return { status: 500, json: {} };
    });
  const opened = () => calls.filter((c) => c.method === "POST" && c.url.includes("uploadType=resumable"));

  it("réponse de fin d'envoi perdue : la session dit que la vidéo est là, pas de second envoi", async () => {
    const at = new Date(Date.now() + 5 * HOUR);
    const t = await seed("YOUTUBE", "YOUTUBE_SHORT", { scheduledAt: at });
    let readable = false;
    google({ push: () => "lost", session: () => (readable ? { json: { id: "vid1" } } : "lost") });

    expect(await run(t)).toBe("failed");
    const pending = await read(t.targetId);
    expect(pending.publishTrace).toMatchObject({ kind: "youtube", publishAt: at.toISOString() });
    // L'adresse de session permet d'envoyer une vidéo sur la chaîne : jamais en clair, ni en base ni au journal.
    const job = await db.publishJob.findUniqueOrThrow({ where: { idempotencyKey: t.key } });
    expect(JSON.stringify([pending, job])).not.toContain("secret-session");

    readable = true;
    expect(await run(t, 1)).toBe("completed");
    expect(opened()).toHaveLength(1);
    expect(sent("/push")).toHaveLength(1);
    expect(await read(t.targetId)).toMatchObject({ status: "PLATFORM_SCHEDULED", platformPostId: "vid1", publishTrace: null });
  });

  it("envoi interrompu : reprise à l'octet manquant dans la MÊME session ; session morte : nouvelle session", async () => {
    const trace = { kind: "youtube", session: `enc:${Buffer.from(SESSION).toString("base64")}`, startedAt: new Date().toISOString(), publishAt: null };
    const partial = await seed("YOUTUBE", "YOUTUBE_SHORT", { trace });
    google({
      push: () => ({ json: { status: 200, body: JSON.stringify({ id: "vid2" }), bytes: 600 } }),
      session: () => ({ status: 308, headers: { range: "bytes=0-399" } }),
    });
    expect(await run(partial, 1)).toBe("completed");
    expect(opened()).toHaveLength(0);
    expect(JSON.parse(String(sent("/push")[0].body))).toMatchObject({
      range: { offset: 400, length: 600 },
      headers: { "Content-Range": "bytes 400-999/1000" },
    });
    expect(await read(partial.targetId)).toMatchObject({ status: "PUBLISHED", platformPostId: "vid2" });

    calls = [];
    const dead = await seed("YOUTUBE", "YOUTUBE_SHORT", { trace });
    google({ push: () => ({ json: { status: 200, body: JSON.stringify({ id: "vid3" }), bytes: 1000 } }), session: () => ({ status: 410 }) });
    expect(await run(dead, 1)).toBe("completed");
    expect(opened()).toHaveLength(1);
    expect((await read(dead.targetId)).platformPostId).toBe("vid3");
  });

  it("connexion refusée pendant la vérification d'un envoi : « à vérifier », pas un simple problème de compte", async () => {
    const trace = { kind: "youtube", session: `enc:${Buffer.from(SESSION).toString("base64")}`, startedAt: new Date().toISOString(), publishAt: null };
    const t = await seed("YOUTUBE", "YOUTUBE_SHORT", { trace });
    platforms(() => ({ status: 400, json: { error: "invalid_grant" } }));
    expect(await run(t, 1)).toBe("failed");
    expect(await read(t.targetId)).toMatchObject({ status: "PROCESSING", errorCode: "publish_unverified", publishTrace: trace });
    expect(await run(t, 3)).toBe("deadletter");
    expect(await read(t.targetId)).toMatchObject({ status: "FAILED", errorCode: "check_before_retry" });
  });

  it("post supprimé pendant l'envoi : la vidéo programmée est supprimée chez YouTube, elle ne sortira pas seule", async () => {
    const t = await seed("YOUTUBE", "YOUTUBE_SHORT", { scheduledAt: new Date(Date.now() + 5 * HOUR) });
    let removed: Promise<unknown> | undefined;
    google({ push: () => ({ json: { status: 200, body: JSON.stringify({ id: "vid4" }), bytes: 1000 } }), session: () => ({ status: 410 }) });
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/push")) await (removed = db.post.delete({ where: { id: t.postId } }));
      return answer(url, init);
    });
    expect(await run(t)).toBe("completed");
    expect(removed).toBeDefined();
    expect(calls.filter((c) => c.method === "DELETE").map((c) => new URL(c.url).searchParams.get("id"))).toEqual(["vid4"]);
  });
});

describe("Facebook : photos et vidéo classique, impossibles à vérifier après coup", () => {
  it("réponse perdue : « à vérifier » tout de suite, aucun second envoi", async () => {
    const t = await seed("FACEBOOK", "FACEBOOK_PHOTO", { media: [png] });
    platforms(() => "lost");
    expect(await run(t)).toBe("deadletter");
    expect(sent("/photos")).toHaveLength(1);
    expect(await read(t.targetId)).toMatchObject({ status: "FAILED", errorCode: "check_before_retry" });
  });

  it("process coupé pendant la publication : la relance ne republie pas", async () => {
    platforms(() => ({ json: { id: "p" } }));
    for (const type of ["FACEBOOK_PHOTO", "FACEBOOK_VIDEO"] as const) {
      const t = await seed("FACEBOOK", type, { trace: { kind: "facebook", startedAt: new Date().toISOString() } });
      expect(await run(t, 1)).toBe("deadletter");
      expect((await read(t.targetId)).errorCode).toBe("check_before_retry");
    }
    expect(calls).toHaveLength(0);
  });

  it("refus net (4xx) : classé comme avant, un nouvel essai reste possible", async () => {
    const t = await seed("FACEBOOK", "FACEBOOK_PHOTO", { media: [png] });
    platforms(() => ({ status: 400, json: { error: { message: "limit", code: 4 } } }));
    expect(await run(t)).toBe("failed");
    expect(await read(t.targetId)).toMatchObject({ status: "PROCESSING", errorCode: "fb_rate_limited", publishTrace: null });
    platforms((url) => (url.includes("/photos") ? { json: { id: "ph", post_id: "po" } } : { json: {} }));
    expect(await run(t, 1)).toBe("completed");
    expect((await read(t.targetId)).platformPostId).toBe("po");
  });

  it("plusieurs photos : une panne pendant l'envoi des photos (invisibles) n'empêche pas de réessayer", async () => {
    const t = await seed("FACEBOOK", "FACEBOOK_PHOTOS", { media: [png, png2] });
    platforms(() => "lost");
    expect(await run(t)).toBe("failed");
    expect((await read(t.targetId)).publishTrace).toBeNull();
    // La publication groupée, elle, ne se vérifie pas : réponse perdue = à vérifier à la main.
    platforms((url) => (url.includes("/photos") ? { json: { id: "ph" } } : "lost"));
    expect(await run(t, 1)).toBe("deadletter");
    expect(sent("/feed")).toHaveLength(1);
    expect((await read(t.targetId)).errorCode).toBe("check_before_retry");
  });
});

describe("Facebook : Reel dont la publication a été demandée", () => {
  const reel = (status: () => Answer) =>
    platforms((url, method, body) => {
      if (url.includes("rupload")) return { json: { success: true } };
      if (body.includes("upload_phase=start")) return { json: { video_id: "v1" } };
      if (body.includes("upload_phase=finish")) return "lost";
      return method === "GET" ? status() : { status: 500, json: {} };
    });

  it("réponse perdue puis statut illisible ou connexion refusée : « à vérifier », jamais un échec ordinaire", async () => {
    for (const status of [500, 400]) {
      const t = await seed("FACEBOOK", "FACEBOOK_REEL");
      reel(() => ({ status, json: { error: { message: "x", code: status === 400 ? 190 : 2 } } }));
      expect([await run(t), await run(t, 1), await run(t, 3)]).toEqual(["failed", "failed", "deadletter"]);
      expect(await read(t.targetId)).toMatchObject({ status: "FAILED", errorCode: "check_before_retry" });
    }
    expect(sent("/video_reels").filter((c) => String(c.body).includes("upload_phase=start"))).toHaveLength(2);
  });

  it("toujours en traitement à la dernière tentative : la vidéo va sortir, donc « à vérifier »", () => {
    const err = new FacebookStillProcessingError("v1");
    expect(classifyPublishError("FACEBOOK", err, false).code).toBe("fb_processing");
    expect(classifyPublishError("FACEBOOK", err, true)).toMatchObject({ errorClass: "content_rejected", code: "check_before_retry" });
  });
});

describe("TikTok et file d'attente", () => {
  it("brouillon transmis mais identifiant perdu (accroc de base) : pas de second brouillon", async () => {
    const t = await seed("TIKTOK", "TIKTOK_PHOTO", { media: [png] });
    platforms((url) => ({ json: { data: url.includes("status/fetch") ? { status: "SEND_TO_USER_INBOX" } : { publish_id: "pub" }, error: { code: "ok" } } }));
    const update = vi.spyOn(db.postTarget, "update").mockRejectedValueOnce(new Error("connexion perdue"));
    expect(await run(t)).toBe("deadletter");
    update.mockRestore();
    expect(await run(t, 1)).toBe("completed");
    expect(sent("content/init")).toHaveLength(1);
    expect(await read(t.targetId)).toMatchObject({ status: "FAILED", errorCode: "check_before_retry" });
  });

  it("photos PNG : converties en JPEG avant d'être confiées à TikTok", async () => {
    const t = await seed("TIKTOK", "TIKTOK_PHOTO", { media: [png] });
    platforms((url) => ({ json: { data: url.includes("status/fetch") ? { status: "SEND_TO_USER_INBOX" } : { publish_id: "pub" }, error: { code: "ok" } } }));
    expect(await run(t)).toBe("completed");
    expect(JSON.parse(String(sent("content/init")[0].body)).source_info.photo_images).toEqual([
      "https://worker.test/m/media/vitest-safe/slide.png.converted.jpg",
    ]);
    expect(notifyTelegram).toHaveBeenCalledWith(expect.stringContaining("TikTok — @compte_tiktok"), { userId });
  });

  it("job relancé alors que le premier envoi tourne encore dans ce process : il attend son tour", async () => {
    const t = await seed("INSTAGRAM", "STORY");
    instagram({ publish: () => ({ json: { id: "m" } }) });
    const first = run(t);
    expect(await run(t, 1)).toBe("failed");
    expect(await first).toBe("completed");
    expect(sent("/media_publish")).toHaveLength(1);
  });
});
