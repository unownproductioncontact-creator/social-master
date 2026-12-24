// Page d'un brouillon déjà publié en partie (vraies requêtes Prisma, rendu serveur, pg-boss simulé). Un réseau
// peut avoir deux comptes sur un même post : l'écran doit parler du compte qui RESTE à publier, sinon
// l'enregistrer retirait cette publication en silence.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostTargetStatus } from "@/generated/prisma/client";

vi.mock("@/worker/boss", () => ({
  PUBLISH_QUEUE: "publish",
  YOUTUBE_THUMBNAIL_QUEUE: "youtube-thumbnail",
  YOUTUBE_PUBLICATION_QUEUE: "youtube-publication",
  MEDIA_IMPORT_QUEUE: "media-import",
  getBoss: () => ({ send: vi.fn(async () => "job-id"), cancel: vi.fn(async () => {}) }),
  dbFromPrismaTx: vi.fn(),
}));
let userId = "";
vi.mock("@/lib/dal", () => ({ verifySession: async () => ({ userId }), getCurrentUser: async () => ({ timezone: "Europe/Paris" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  unstable_rethrow: vi.fn(),
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
const cancelOnYouTube = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/youtube-scheduled-video", () => ({ cancelScheduledYouTubeVideos: cancelOnYouTube }));

const { db } = await import("@/lib/db");
const { default: EditPostPage } = await import("@/app/(app)/composer/[postId]/page");
const { deletePost } = await import("@/lib/actions/posts");

const EMAIL = "vitest-composer-page@test.local";
const ids: Record<string, string> = {};

async function draft(targets: { account: "MAIN" | "CLIPS"; status: PostTargetStatus; title: string }[]) {
  const post = await db.post.create({ data: { userId, caption: "Légende", status: "DRAFT" } });
  await db.postMedia.create({ data: { postId: post.id, mediaAssetId: ids.video, position: 0 } });
  for (const t of targets) {
    await db.postTarget.create({
      data: { postId: post.id, platform: "YOUTUBE", contentType: "YOUTUBE_SHORT", socialAccountId: ids[t.account], status: t.status, platformOptions: { title: t.title } },
    });
  }
  return post.id;
}

const open = async (postId: string) =>
  (await EditPostPage({ params: Promise.resolve({ postId }), searchParams: Promise.resolve({}) })) as ReactElement;

beforeAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
  userId = (await db.user.create({ data: { email: EMAIL, passwordHash: "x" } })).id;
  for (const [key, username, day] of [["MAIN", "chaine", 1], ["CLIPS", "chaine_clips", 2]] as const) {
    ids[key] = (
      await db.socialAccount.create({
        data: { userId, platform: "YOUTUBE", platformAccountId: `${key}_${userId}`, username, accessTokenEnc: "x", createdAt: new Date(Date.UTC(2026, 6, day)) },
      })
    ).id;
  }
  ids.video = (
    await db.mediaAsset.create({
      data: { userId, storageKey: "media/vitest-page/v.mp4", mimeType: "video/mp4", sizeBytes: 1000, status: "READY", width: 1080, height: 1920, durationSec: 30 },
    })
  ).id;
});
afterAll(async () => {
  await db.user.deleteMany({ where: { email: EMAIL } });
});
beforeEach(async () => {
  cancelOnYouTube.mockClear();
  await db.post.deleteMany({ where: { userId } });
});

describe("même réseau, deux comptes : un publié, un en attente", () => {
  const published = { account: "MAIN", status: "PUBLISHED", title: "Titre en ligne" } as const;
  const pending = { account: "CLIPS", status: "PENDING", title: "Titre des clips" } as const;

  it.each([
    ["publié en premier", [published, pending]],
    ["publié en dernier", [pending, published]],
  ])("%s : l'écran annonce le compte en attente, avec son titre", async (_, targets) => {
    const html = renderToStaticMarkup(await open(await draft(targets)));
    expect(html).toContain("YouTube (@chaine_clips)");
    expect(html).toContain("Titre des clips");
    expect(html).not.toContain("Aucun compte coché");
    expect(html).toContain("Déjà publié sur YouTube");
  });
});

describe("vidéo encore programmée chez YouTube alors que le post est repassé en brouillon", () => {
  it("elle est montrée, avec de quoi l'annuler", async () => {
    const html = renderToStaticMarkup(await open(await draft([{ account: "MAIN", status: "PLATFORM_SCHEDULED", title: "x" }])));
    expect(html).toContain("Déjà programmé chez YouTube");
    expect(html).toContain("Annuler la programmation");
  });

  it("supprimer le brouillon l'annule d'abord chez YouTube", async () => {
    const postId = await draft([{ account: "MAIN", status: "PLATFORM_SCHEDULED", title: "x" }]);
    await expect(deletePost(postId)).rejects.toThrow("REDIRECT /composer");
    expect(cancelOnYouTube).toHaveBeenCalledWith(postId, []);
    expect(await db.post.count({ where: { id: postId } })).toBe(0);
  });
});
