import { db } from "@/lib/db";
import type { Prisma } from "@/generated/prisma/client";
import { WAITING_TARGET_STATUSES, isTargetLate, isTikTokFinalized, isWaiting, retryKind } from "@/lib/post-attention";

/** Lectures du tableau de bord et de l'historique, isolées des pages pour être testées sur une vraie base. */

const DAY_MS = 24 * 3600 * 1000;
/** Au-delà, un échec ou un brouillon TikTok n'est plus à traiter : il reste dans l'historique. */
export const ATTENTION_WINDOW_MS = 7 * DAY_MS;

/**
 * Cibles « à venir » : pas encore parties, SANS condition d'heure. Un post en retard doit rester visible,
 * c'est justement celui qu'il faut voir. (Un brouillon a aussi des cibles PENDING : exclu.)
 */
export function upcomingTargetsWhere(userId: string): Prisma.PostTargetWhereInput {
  return { post: { userId, status: { not: "DRAFT" } }, status: { in: [...WAITING_TARGET_STATUSES] } };
}

/** Brouillons TikTok à finir dans l'app : 7 derniers jours. « C'est fait » se retire ensuite (isTikTokFinalized). */
export function tiktokToFinishWhere(userId: string, now: Date): Prisma.PostTargetWhereInput {
  return {
    post: { userId },
    platform: "TIKTOK",
    status: "SENT_TO_INBOX",
    updatedAt: { gte: new Date(now.getTime() - ATTENTION_WINDOW_MS) },
  };
}

const targetSelect = {
  id: true,
  platform: true,
  status: true,
  scheduledAt: true,
  errorCode: true,
  errorMessage: true,
  updatedAt: true,
  socialAccount: { select: { platform: true, username: true, label: true } },
} as const;

/** Posts qui ont encore une cible à envoyer, du plus ancien horaire au plus lointain (retards en tête). */
export async function getUpcomingPosts(userId: string, now: Date) {
  const posts = await db.post.findMany({
    where: { userId, status: { not: "DRAFT" }, postTargets: { some: { status: { in: [...WAITING_TARGET_STATUSES] } } } },
    select: {
      id: true,
      caption: true,
      status: true,
      scheduledAt: true,
      postMedia: {
        orderBy: { position: "asc" },
        take: 1,
        select: { mediaAsset: { select: { storageKey: true, mimeType: true, thumbnailKey: true } } },
      },
      postTargets: { select: targetSelect },
    },
    orderBy: { scheduledAt: "asc" },
    take: 60,
  });
  return posts
    .flatMap((post) => {
      const targets = post.postTargets.map((t) => ({ ...t, scheduledAt: t.scheduledAt ?? post.scheduledAt }));
      const times = targets.flatMap((t) => (isWaiting(t.status) && t.scheduledAt ? [t.scheduledAt.getTime()] : []));
      if (times.length === 0) return [];
      return [{ ...post, postTargets: targets, at: new Date(Math.min(...times)), late: targets.some((t) => isTargetLate(t, now)) }];
    })
    .sort((a, b) => a.at.getTime() - b.at.getTime());
}

/**
 * « À vérifier » : posts en retard ou bloqués, et échecs des 7 derniers jours. `problems` = les cibles
 * concernées ; `retry` = relance possible d'un clic (retryKind).
 */
export async function getPostsToCheck(userId: string, now: Date) {
  const since = new Date(now.getTime() - ATTENTION_WINDOW_MS);
  const posts = await db.post.findMany({
    where: {
      userId,
      status: { not: "DRAFT" },
      postTargets: {
        some: {
          OR: [
            { status: "FAILED", updatedAt: { gte: since } },
            {
              status: { in: [...WAITING_TARGET_STATUSES] },
              OR: [{ scheduledAt: { lt: now } }, { scheduledAt: null, post: { scheduledAt: { lt: now } } }],
            },
          ],
        },
      },
    },
    select: { id: true, caption: true, scheduledAt: true, postTargets: { select: targetSelect } },
    orderBy: { scheduledAt: "desc" },
  });
  return posts.flatMap((post) => {
    const targets = post.postTargets.map((t) => ({ ...t, scheduledAt: t.scheduledAt ?? post.scheduledAt }));
    const problems = targets
      .map((t) => ({ ...t, late: isTargetLate(t, now) }))
      .filter((t) => t.late || t.status === "FAILED");
    if (!problems.some((t) => t.late || t.updatedAt >= since)) return []; // heure à peine passée
    return [{ id: post.id, caption: post.caption, problems, retry: retryKind(targets) }];
  });
}

/** Brouillons TikTok que l'utilisateur doit encore publier depuis l'app TikTok. */
export async function getTikTokDraftsToFinish(userId: string, now: Date) {
  const targets = await db.postTarget.findMany({
    where: tiktokToFinishWhere(userId, now),
    select: {
      id: true,
      postId: true,
      captionOverride: true,
      platformOptions: true,
      post: { select: { caption: true, hashtags: true } },
    },
    orderBy: { updatedAt: "desc" },
  });
  return targets.filter((t) => !isTikTokFinalized(t.platformOptions));
}
