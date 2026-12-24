// Outils du connecteur Claude, appelés par le vrai protocole MCP (client et serveur en mémoire) sur la base de
// dev locale, pg-boss simulé. On vérifie ce que Claude voit et ce qui est vraiment écrit : corriger un brouillon
// ne perd rien, un paramètre inconnu est refusé, un post déjà programmé ne part pas deux fois, les retards et
// les échecs récents sont visibles, une liste coupée le dit.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const boss = { send: vi.fn(async () => "job-id"), cancel: vi.fn(async () => {}) };
vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  MEDIA_IMPORT_QUEUE: "media-import",
  getBoss: () => boss,
  dbFromPrismaTx: vi.fn(),
}));

const { db } = await import("@/lib/db");
const { buildMcpServer } = await import("@/lib/mcp/server");
const { formatInTimeZone } = await import("date-fns-tz");

const EMAIL = "vitest-mcp-server@test.local";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ids: Record<string, string> = {};
let userId: string;

type ToolText = { content: Array<{ text: string }>; isError?: boolean };

async function connect() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await (await buildMcpServer(userId)).connect(serverSide);
  const client = new Client({ name: "vitest", version: "1.0.0" });
  await client.connect(clientSide);
  return client;
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = (await (await connect()).callTool({ name, arguments: args })) as ToolText;
  const text = result.content[0].text;
  return { error: result.isError ? text : undefined, data: result.isError ? undefined : JSON.parse(text) };
}
const local = (ms: number) => formatInTimeZone(new Date(Date.now() + ms), "Europe/Paris", "yyyy-MM-dd'T'HH:mm");
const targets = (postId: string) => db.postTarget.findMany({ where: { postId }, orderBy: { platform: "asc" } });

async function account(key: string, platform: "INSTAGRAM" | "YOUTUBE" | "TIKTOK" | "FACEBOOK", username: string, label: string | null, day: number) {
  ids[key] = (
    await db.socialAccount.create({
      data: { userId, platform, platformAccountId: `${key}_${userId}`, username, label, accessTokenEnc: "x", createdAt: new Date(Date.UTC(2026, 6, day)) },
    })
  ).id;
}
const media = async (data: Record<string, unknown> = {}) =>
  (
    await db.mediaAsset.create({
      data: { userId, storageKey: "media/x/clip.mp4", mimeType: "video/mp4", sizeBytes: 1000, status: "READY", width: 1080, height: 1920, durationSec: 30, ...data },
    })
  ).id;

/** Post posé directement en base, avec une cible par entrée. */
async function seed(status: "DRAFT" | "SCHEDULED" | "FAILED" | "PARTIALLY_PUBLISHED", list: Array<Record<string, unknown>>, post: Record<string, unknown> = {}) {
  const created = await db.post.create({ data: { userId, caption: "Légende en ligne", status, ...post } });
  await db.postMedia.create({ data: { postId: created.id, mediaAssetId: ids.video, position: 0 } });
  for (const target of list) {
    const platform = target.platform as "INSTAGRAM";
    const contentType = { INSTAGRAM: "REEL", YOUTUBE: "YOUTUBE_SHORT", TIKTOK: "TIKTOK_VIDEO", FACEBOOK: "FACEBOOK_REEL" }[platform as string] as "REEL";
    await db.postTarget.create({ data: { postId: created.id, contentType, socialAccountId: ids[platform], ...target, platform } });
  }
  return created.id;
}

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
  userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x", name: "Vitest" } })).id;
  await account("INSTAGRAM", "INSTAGRAM", "chaine", null, 1);
  await account("YOUTUBE", "YOUTUBE", "Chaîne", null, 1);
  await account("CLIPS", "YOUTUBE", "Chaîne Clips", "Clips", 2);
  await account("TIKTOK", "TIKTOK", "chaine", null, 1);
  await account("FACEBOOK", "FACEBOOK", "Page", null, 1);
  ids.video = await media();
  ids.image = await media({ storageKey: "media/x/couverture.jpg", mimeType: "image/jpeg" });
});
afterAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
});
beforeEach(async () => {
  vi.stubEnv("TELEGRAM_BOT_TOKEN", "");
  vi.stubEnv("TELEGRAM_CHAT_ID", "");
  await db.post.deleteMany({ where: { userId } });
});

describe("paramètres des outils", () => {
  it("inconnu ou mal écrit : refusé en nommant le paramètre et les bons ; le schéma publié le dit aussi", async () => {
    const typo = await call("save_draft", { caption: "x", media_ids: [ids.video], youtube: true, acount: "Clips" });
    expect(typo.error).toMatch(/Paramètre inconnu : acount/);
    expect(typo.error).toMatch(/Paramètres acceptés : .*account/);
    expect(await db.post.count({ where: { userId } })).toBe(0);
    expect((await call("schedule_post", { post_id: "x", datetime: "2027-01-01T10:00", account: "Clips" })).error).toMatch(/inconnu : account/);
    expect((await call("get_overview", { jours: 3 })).error).toMatch(/inconnu : jours.*aucun paramètre/);

    const { tools } = await (await connect()).listTools();
    expect(tools.length).toBeGreaterThan(15);
    for (const tool of tools) expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
    const schema = tools.find((t) => t.name === "save_draft")!.inputSchema;
    expect(schema.required ?? []).toEqual([]);
    expect(Object.keys(schema.properties ?? {})).toContain("account");
  });

  it("tableau démesuré : refusé", async () => {
    const result = await call("save_draft", { caption: "x", media_ids: Array.from({ length: 36 }, (_, i) => `m${i}`), tiktok: true });
    expect(result.error).toMatch(/media_ids/);
  });
});

describe("save_draft avec post_id : absent = inchangé, null = retirer", () => {
  const create = () =>
    call("save_draft", {
      caption: "Une fote",
      hashtags: ["#pokemon", "tcg"],
      media_ids: [ids.video],
      instagram: true,
      youtube: true,
      facebook: true,
      youtube_title: "Mon titre",
      youtube_visibility: "unlisted",
      instagram_trial_reel: "manual",
      instagram_thumb_offset_ms: 900,
      instagram_cover_media_id: ids.image,
    });

  it("corriger la légende ne touche à rien d'autre ; null, false et [] retirent", async () => {
    const postId = (await create()).data.post_id;
    const before = await targets(postId);

    const edited = await call("save_draft", { post_id: postId, caption: "Une faute" });
    expect(edited.error).toBeUndefined();
    const post = await db.post.findUniqueOrThrow({ where: { id: postId }, include: { postMedia: true } });
    expect(post.caption).toBe("Une faute");
    expect(post.hashtags).toEqual(["pokemon", "tcg"]);
    expect(post.postMedia.map((m) => m.mediaAssetId)).toEqual([ids.video]);
    const essentials = (list: typeof before) => list.map((t) => [t.platform, t.contentType, t.socialAccountId, t.platformOptions, t.coverMediaAssetId]);
    expect(essentials(await targets(postId))).toEqual(essentials(before));
    expect(before.find((t) => t.platform === "INSTAGRAM")!.platformOptions).toEqual({ coverTimeMs: 900, trial: "MANUAL" });
    expect(before.find((t) => t.platform === "YOUTUBE")!.platformOptions).toEqual({ title: "Mon titre", privacy: "unlisted" });

    await call("save_draft", {
      post_id: postId,
      hashtags: [],
      facebook: false,
      youtube_title: null,
      instagram_trial_reel: null,
      instagram_thumb_offset_ms: null,
      instagram_cover_media_id: null,
    });
    const after = await targets(postId);
    expect((await db.post.findUniqueOrThrow({ where: { id: postId } })).hashtags).toEqual([]);
    expect(after.map((t) => t.platform)).toEqual(["INSTAGRAM", "YOUTUBE"]);
    expect(after[0]).toMatchObject({ platformOptions: {}, coverMediaAssetId: null });
    expect(after[1].platformOptions).toEqual({ privacy: "unlisted" });
  });

  it("collaborateurs et Story gardés ; quitter la Story redonne un Reel", async () => {
    const collab = (await call("save_draft", { caption: "x", media_ids: [ids.video], instagram: true, instagram_collaborators: ["@Ami"] })).data.post_id;
    await call("save_draft", { post_id: collab, caption: "y" });
    expect((await targets(collab))[0].platformOptions).toEqual({ collaborators: ["ami"] });
    await call("save_draft", { post_id: collab, instagram_collaborators: null });
    expect((await targets(collab))[0].platformOptions).toEqual({});

    const story = (await call("save_draft", { caption: "x", media_ids: [ids.video], instagram_story: true })).data.post_id;
    await call("save_draft", { post_id: story, caption: "y" });
    expect((await targets(story))[0].contentType).toBe("STORY");
    await call("save_draft", { post_id: story, instagram_story: false });
    expect((await targets(story))[0].contentType).toBe("REEL");
    await call("save_draft", { post_id: story, instagram: false, tiktok: true });
    expect((await targets(story)).map((t) => t.platform)).toEqual(["TIKTOK"]);
  });

  it("un réel d'essai n'est jamais perdu en silence quand le format change", async () => {
    const postId = (await create()).data.post_id;
    const result = await call("save_draft", { post_id: postId, media_ids: [ids.image], youtube: false, instagram_cover_media_id: null });
    expect(result.error).toMatch(/réel d'essai/);
    expect((await targets(postId)).length).toBe(3);
  });

  it("création : légende, média et plateforme obligatoires ; brouillon d'un autre : introuvable", async () => {
    expect((await call("save_draft", { media_ids: [ids.video], tiktok: true })).error).toMatch(/légende/);
    expect((await call("save_draft", { caption: "x", tiktok: true })).error).toMatch(/média/);
    expect((await call("save_draft", { caption: "x", media_ids: [ids.video] })).error).toMatch(/plateforme/);
    expect((await call("save_draft", { post_id: "inexistant", caption: "x" })).error).toMatch(/introuvable/);
  });
});

describe("schedule_post, reschedule_post, publish_post_now", () => {
  it("destinations avec compte et heure ; 2e programmation refusée vers reschedule_post, un seul envoi en attente", async () => {
    const postId = (await call("save_draft", { caption: "x", media_ids: [ids.video], instagram: true, youtube: true, account: null })).data.post_id;
    const at = local(3 * 60 * MINUTE);
    const scheduled = await call("schedule_post", { post_id: postId, datetime: at });
    expect(scheduled.data).toMatchObject({ status: "SCHEDULED" });
    expect(scheduled.data.warnings).toBeUndefined();
    expect(scheduled.data.destinations).toEqual([
      { platform: "INSTAGRAM", account: "@chaine", status: "PENDING", scheduled_at: at.replace("T", " ") },
      { platform: "YOUTUBE", account: "@Chaîne", status: "PENDING", scheduled_at: at.replace("T", " ") },
    ]);

    const again = await call("schedule_post", { post_id: postId, datetime: local(2 * DAY) });
    expect(again.error).toMatch(/déjà programmé.*reschedule_post/);
    expect((await call("publish_post_now", { post_id: postId })).error).toMatch(/déjà programmé.*unschedule_post/);
    expect(await db.publishJob.count({ where: { postTarget: { postId } } })).toBe(2);

    const moved = local(2 * DAY);
    expect((await call("reschedule_post", { post_id: postId, datetime: moved })).data.destinations[0].scheduled_at).toBe(moved.replace("T", " "));
    expect(await db.publishJob.count({ where: { postTarget: { postId } } })).toBe(2);
  });

  it("compte à reconnecter : averti au brouillon et à la programmation, jamais bloqué", async () => {
    await db.socialAccount.update({ where: { id: ids.FACEBOOK }, data: { status: "NEEDS_REAUTH" } });
    try {
      const draft = await call("save_draft", { caption: "x", media_ids: [ids.video], facebook: true });
      expect(draft.data.warnings).toHaveLength(1);
      const scheduled = await call("schedule_post", { post_id: draft.data.post_id, datetime: local(60 * MINUTE) });
      expect(scheduled.data.status).toBe("SCHEDULED");
      expect(scheduled.data.warnings).toHaveLength(1);
      expect((await call("get_overview")).data.accounts_to_reconnect).toHaveLength(1);
    } finally {
      await db.socialAccount.update({ where: { id: ids.FACEBOOK }, data: { status: "ACTIVE" } });
    }
  });

  it("publier maintenant ce qui a échoué : seule la cible en échec repart", async () => {
    const postId = await seed("PARTIALLY_PUBLISHED", [
      { platform: "INSTAGRAM", status: "PUBLISHED", platformPostId: "ig1" },
      { platform: "FACEBOOK", status: "FAILED", errorCode: "late_not_published" },
    ]);
    const result = await call("publish_post_now", { post_id: postId });
    expect(result.data.destinations.map((d: { status: string }) => d.status).sort()).toEqual(["PENDING", "PUBLISHED"]);
    expect(await db.publishJob.count({ where: { postTarget: { postId } } })).toBe(1);
  });

  it("annotations et descriptions exactes (Facebook, suppression chez YouTube, Telegram seulement si configuré)", async () => {
    const tool = async (name: string) => (await (await connect()).listTools()).tools.find((t) => t.name === name)!;
    expect((await tool("unschedule_post")).annotations).toMatchObject({ destructiveHint: true, openWorldHint: true });
    expect((await tool("update_youtube_video")).annotations).toMatchObject({ destructiveHint: true });
    for (const name of ["schedule_post", "publish_post_now"]) expect((await tool(name)).description).toMatch(/Facebook/);
    expect((await tool("schedule_post")).description).toMatch(/Telegram n'est pas configuré/);
    expect((await connect()).getInstructions()).toMatch(/ne jamais promettre une notification/);
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "t");
    vi.stubEnv("TELEGRAM_CHAT_ID", "c");
    expect((await tool("schedule_post")).description).toMatch(/envoyée sur Telegram/);
    expect((await call("get_overview")).data.telegram_alerts).toBe("configurées");
  });
});

describe("get_instagram_stats par post_id", () => {
  it("post encore en attente sur un compte, publié sur l'autre : lit celui qui est en ligne", async () => {
    const other = await db.socialAccount.create({
      data: { userId, platform: "INSTAGRAM", platformAccountId: `clips_${userId}`, username: "clips", accessTokenEnc: "x" },
    });
    const postId = await seed("PARTIALLY_PUBLISHED", [
      { platform: "INSTAGRAM", status: "FAILED", socialAccountId: other.id },
      { platform: "INSTAGRAM", status: "PUBLISHED", platformPostId: "ig-en-ligne" },
    ]);
    expect((await call("get_instagram_stats", { media: postId })).error ?? "").not.toMatch(/pas encore publié/);
    await db.socialAccount.delete({ where: { id: other.id } });
  });
});

describe("get_overview", () => {
  it("retards et envois bloqués, échecs des 7 derniers jours datés et expliqués, alertes Telegram", async () => {
    const past = (ms: number) => new Date(Date.now() - ms);
    const latePost = await seed("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING", scheduledAt: past(5 * 60 * MINUTE) }], { scheduledAt: past(5 * 60 * MINUTE) });
    const onTime = await seed("SCHEDULED", [{ platform: "INSTAGRAM", status: "PENDING", scheduledAt: past(-60 * MINUTE) }], { scheduledAt: past(-60 * MINUTE) });
    const failed = await seed("FAILED", [{ platform: "FACEBOOK", status: "FAILED", errorMessage: "Page à reconnecter" }]);
    const old = await seed("FAILED", [{ platform: "FACEBOOK", status: "FAILED", errorMessage: "Vieil échec" }]);
    await db.$executeRaw`UPDATE post_targets SET "updatedAt" = ${past(20 * DAY)} WHERE "postId" = ${old}`;

    const { data } = await call("get_overview");
    expect(data.overdue).toHaveLength(1);
    expect(data.overdue[0]).toMatchObject({ post_id: latePost, platform: "INSTAGRAM", account: "@chaine", late_minutes: 300, state: "pas encore parti" });
    expect(data.upcoming.map((p: { post_id: string }) => p.post_id)).toEqual([onTime]);
    expect(data.recent_failures).toHaveLength(1);
    expect(data.recent_failures[0]).toMatchObject({ post_id: failed, platform: "FACEBOOK", account: "Page", reason: "Page à reconnecter" });
    expect(data.recent_failures[0].failed_at).toMatch(/^\d{4}-/);
    expect(data.counts).toMatchObject({ overdue: 1, failed_targets: 1, failed_targets_period: "7 derniers jours" });
    expect(data.telegram_alerts).toMatch(/NON configurées/);
  });
});

describe("list_posts et list_media : la suite est annoncée et accessible", () => {
  it("pages sans trou ni doublon, dernière page sans suite", async () => {
    for (let i = 0; i < 5; i++) await seed("DRAFT", [], { caption: `Post ${i}` });
    const first = (await call("list_posts", { limit: 2 })).data;
    expect(first).toMatchObject({ total: 5, has_more: true, next_offset: 2 });
    const second = (await call("list_posts", { limit: 2, offset: first.next_offset })).data;
    const third = (await call("list_posts", { limit: 2, offset: second.next_offset })).data;
    expect(third).toMatchObject({ total: 5, has_more: false });
    expect(third.next_offset).toBeUndefined();
    const seen = [first, second, third].flatMap((page) => page.posts.map((p: { post_id: string }) => p.post_id));
    expect(new Set(seen).size).toBe(5);

    const page = (await call("list_media", { limit: 1 })).data;
    expect(page).toMatchObject({ total: 2, has_more: true, next_offset: 1 });
    expect((await call("list_media", { limit: 1, offset: 1 })).data.media[0].media_id).not.toBe(page.media[0].media_id);
  });
});
