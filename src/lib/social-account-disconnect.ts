import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { recomputePostStatus } from "@/lib/post-status";
import { unschedulePost } from "@/lib/scheduler";
import { platformName } from "@/lib/social-accounts";
import { cancelScheduledYouTubeVideos } from "@/lib/youtube-scheduled-video";
import { getBoss, PUBLISH_QUEUE } from "@/worker/boss";

/**
 * Déconnexion d'un compte. La base supprime en cascade toutes ses cibles : sans précaution, les publications
 * à venir disparaissent en silence et les vidéos déjà programmées chez YouTube sortent quand même. On annule
 * donc d'abord, on ne supprime qu'ensuite.
 */

/** Publications encore à partir : programmées ici, ou déjà déposées chez YouTube avec leur date. */
const UPCOMING = {
  OR: [{ status: "PLATFORM_SCHEDULED" }, { status: "PENDING", post: { status: { not: "DRAFT" } } }],
} satisfies Prisma.PostTargetWhereInput;

export type DisconnectImpact = { upcoming: number; onYouTube: number; drafts: number; published: number };

/** Ce que la déconnexion de chaque compte ferait disparaître (page Connexions). */
export async function disconnectImpacts(userId: string): Promise<Map<string, DisconnectImpact>> {
  const impacts = new Map<string, DisconnectImpact>();
  const of = (accountId: string) => {
    const impact = impacts.get(accountId) ?? { upcoming: 0, onYouTube: 0, drafts: 0, published: 0 };
    impacts.set(accountId, impact);
    return impact;
  };
  const count = (where: Prisma.PostTargetWhereInput) =>
    db.postTarget.groupBy({
      by: ["socialAccountId", "status"],
      where: { ...where, socialAccount: { userId } },
      _count: { _all: true },
    });

  for (const row of await count(UPCOMING)) {
    of(row.socialAccountId).upcoming += row._count._all;
    if (row.status === "PLATFORM_SCHEDULED") of(row.socialAccountId).onYouTube += row._count._all;
  }
  for (const row of await count({ status: { in: ["PENDING", "FAILED"] }, post: { status: "DRAFT" } })) {
    of(row.socialAccountId).drafts += row._count._all;
  }
  for (const row of await count({ status: { in: ["PUBLISHED", "SENT_TO_INBOX"] } })) {
    of(row.socialAccountId).published += row._count._all;
  }
  return impacts;
}

const many = (n: number, one: string, several: string) => `${n} ${n > 1 ? several : one}`;

/** Texte de la confirmation, une phrase par ligne. `nextPrincipal` : compte qui deviendrait le principal. */
export function disconnectNotice(platform: string, impact: DisconnectImpact, nextPrincipal?: string): string[] {
  const { upcoming, onYouTube, drafts, published } = impact;
  const lines = [
    upcoming > 0
      ? `${many(upcoming, "publication programmée sera annulée", "publications programmées seront annulées")}` +
        (onYouTube > 0
          ? `, dont ${many(onYouTube, "vidéo déjà déposée chez YouTube (elle ne sortira pas)", "vidéos déjà déposées chez YouTube (elles ne sortiront pas)")}.`
          : ".")
      : "Aucune publication n'est programmée sur ce compte.",
  ];
  if (drafts > 0) {
    lines.push(`${many(drafts, "brouillon restera, mais sans ce compte", "brouillons resteront, mais sans ce compte")}.`);
  }
  lines.push(
    published > 0
      ? `L'historique de ce compte dans Social Master sera effacé définitivement : ${many(published, "publication déjà partie (date et lien)", "publications déjà parties (dates et liens)")}, ses échecs et ses statistiques. Ce qui est en ligne sur ${platformName(platform)} y reste.`
      : "L'historique et les statistiques de ce compte dans Social Master seront effacés définitivement."
  );
  if (nextPrincipal) {
    lines.push(`C'est votre compte principal : ${nextPrincipal} prendra sa place, y compris pour la publication en masse.`);
  }
  lines.push("Pour réparer une connexion, utilisez plutôt « Reconnecter » : rien n'est perdu.");
  return lines;
}

class DisconnectRefused extends Error {}

/** Annule ce qui reste à partir pour CE compte dans un post, sans toucher aux autres comptes du post. */
async function cancelAccountTargets(postId: string, accountId: string): Promise<void> {
  const others = await db.postTarget.findMany({ where: { postId, socialAccountId: { not: accountId } }, select: { id: true } });
  if (others.length === 0) {
    await unschedulePost(postId);
  } else {
    // unschedulePost repasserait le post ENTIER en brouillon alors que les autres comptes restent programmés.
    await cancelScheduledYouTubeVideos(postId, others.map((t) => t.id));
    const jobs = await db.publishJob.findMany({
      where: { state: { in: ["WAITING", "ACTIVE"] }, postTarget: { postId, socialAccountId: accountId } },
    });
    for (const job of jobs) await getBoss().cancel(PUBLISH_QUEUE, job.idempotencyKey).catch(() => {});
    // Une vidéo que YouTube avait déjà rendue publique vient de passer PUBLISHED : c'est de l'historique.
    await db.postTarget.deleteMany({
      where: { postId, socialAccountId: accountId, status: { in: ["PENDING", "PLATFORM_SCHEDULED"] } },
    });
  }
  // Tout ce qui reste est parti (ou en échec) : le post n'est plus « programmé ».
  await recomputePostStatus(postId);
}

/**
 * Annule les publications à venir du compte puis le supprime. `announced` : nombre de publications annoncé
 * dans la confirmation ; s'il y en a davantage, on refuse plutôt que d'annuler plus que prévu.
 */
export async function disconnectAccountForUser(
  userId: string,
  accountId: string,
  announced?: number
): Promise<{ error?: string }> {
  const account = await db.socialAccount.findUnique({ where: { id: accountId } });
  if (!account || account.userId !== userId) return { error: "Compte introuvable." };
  const sending = `Envoi en cours vers ${platformName(account.platform)} : réessayez dans quelques minutes.`;
  if ((await db.postTarget.count({ where: { socialAccountId: accountId, status: "PROCESSING" } })) > 0) {
    return { error: sending };
  }

  const upcoming = await db.postTarget.findMany({
    where: { socialAccountId: accountId, ...UPCOMING },
    select: { postId: true },
    orderBy: { scheduledAt: "asc" },
  });
  if (announced !== undefined && upcoming.length > announced) {
    return {
      error: `Ce compte a maintenant ${many(upcoming.length, "publication programmée", "publications programmées")} (${announced} annoncée${announced > 1 ? "s" : ""}). Rien n'a été annulé : relisez la confirmation et recommencez.`,
    };
  }

  // Post par post : si YouTube refuse au milieu, ce qui est déjà annulé l'est aussi en base.
  const postIds = [...new Set(upcoming.map((t) => t.postId))];
  for (const [done, postId] of postIds.entries()) {
    try {
      await cancelAccountTargets(postId, accountId);
    } catch (err) {
      const reason = err instanceof Error ? err.message : "Annulation impossible.";
      const partial = done > 0 ? ` Avant ce refus, ${many(done, "publication avait déjà été annulée", "publications avaient déjà été annulées")}.` : "";
      return { error: `Le compte reste connecté. ${reason}${partial}` };
    }
  }

  // Posts mêlant ce compte et d'autres, déjà résolus : leur statut change quand ses cibles disparaissent.
  const mixed = await db.post.findMany({
    where: {
      userId,
      status: { in: ["FAILED", "PARTIALLY_PUBLISHED"] },
      postTargets: { some: { socialAccountId: accountId } },
      AND: { postTargets: { some: { socialAccountId: { not: accountId } } } },
    },
    select: { id: true },
  });

  try {
    await db.$transaction(async (tx) => {
      // Un envoi a pu démarrer pendant les annulations.
      const busy = await tx.postTarget.count({
        where: { socialAccountId: accountId, status: { in: ["PROCESSING", "PLATFORM_SCHEDULED"] } },
      });
      if (busy > 0) throw new DisconnectRefused(sending);
      await tx.socialAccount.delete({ where: { id: accountId } });
      // Posts restés sans aucun réseau : en brouillon, sinon ils s'afficheraient « programmés » pour toujours.
      await tx.post.updateMany({
        where: { userId, status: { in: ["SCHEDULED", "FAILED"] }, postTargets: { none: {} } },
        data: { status: "DRAFT", scheduledAt: null },
      });
      await tx.activityLog.create({
        data: {
          userId,
          entityType: "SocialAccount",
          entityId: accountId,
          action: `${account.platform.toLowerCase()}_disconnected`,
          detail: { username: account.username, cancelledPosts: postIds.length },
        },
      });
    });
  } catch (err) {
    if (err instanceof DisconnectRefused) return { error: err.message };
    throw err;
  }
  for (const post of mixed) await recomputePostStatus(post.id);
  return {};
}
