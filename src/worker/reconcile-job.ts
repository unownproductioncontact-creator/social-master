import "server-only";
import { db } from "@/lib/db";
import { getBoss, dbFromPrismaTx, PUBLISH_QUEUE } from "@/worker/boss";
import { notifyTelegram } from "@/lib/telegram";
import { recomputePostStatus } from "@/lib/post-status";
import {
  CHECK_BEFORE_RETRY,
  checkBeforeRetryMessage,
  classifyTikTokError,
  isTooLate,
  LATE_NOT_PUBLISHED,
  LateNotPublishedError,
  MAX_LATENESS_MS,
  TikTokPublishFailedError,
} from "@/lib/errors";
import { fetchTikTokPublishStatus, type TikTokPublishStatus } from "@/lib/providers/tiktok";
import { decideTikTokPendingDraft, tiktokReception } from "@/lib/tiktok-draft";
import { freshTikTokAccessToken } from "@/lib/tiktok-token";
import { afterTargetDelivered, composeCaption, markFailure } from "@/worker/publish-job";
import { runYouTubePublicationCheck } from "@/worker/youtube-publication-job";

/**
 * Suivi d'un brouillon TikTok transmis (publish_id connu) mais pas encore confirmé : on interroge TikTok
 * sur CE publish_id — jamais de renvoi du média. Livré → SENT_TO_INBOX ; FAILED → échec classé ; toujours
 * en traitement → on repasse au prochain cycle (aucune écriture, pour rester éligible) ; au-delà de 2 h
 * → échec « non confirmé » avec vérification manuelle. Retourne true si la cible a été résolue.
 */
async function followUpTikTokDraft(postTargetId: string): Promise<boolean> {
  const target = await db.postTarget.findUnique({
    where: { id: postTargetId },
    include: { post: { include: { postMedia: { include: { mediaAsset: true } } } }, socialAccount: true },
  });
  if (!target || target.status !== "PROCESSING" || !target.tiktokPublishId) return false;

  let status: TikTokPublishStatus | null = null;
  let failReason: string | undefined;
  let uploadedBytes: number | undefined;
  try {
    ({ status, failReason, uploadedBytes } = await fetchTikTokPublishStatus(
      await freshTikTokAccessToken(target.socialAccount),
      target.tiktokPublishId
    ));
  } catch (err) {
    console.error(`[reconcile] statut TikTok illisible (target ${target.id})`, err);
  }

  const decision = decideTikTokPendingDraft({
    status,
    uploadedAt: target.tiktokUploadedAt ?? target.updatedAt,
    now: new Date(),
  });
  if (decision === "wait") return false;

  const job = await db.publishJob.findFirst({ where: { postTargetId: target.id }, orderBy: { createdAt: "desc" } });

  if (decision === "delivered") {
    // Écriture conditionnelle : le job a pu constater la livraison au même moment.
    const updated = await db.postTarget.updateMany({
      where: { id: target.id, status: "PROCESSING" },
      data: { status: "SENT_TO_INBOX", publishedAt: new Date(), errorCode: null, errorMessage: null },
    });
    if (updated.count === 0) return true;
    if (job) await db.publishJob.update({ where: { id: job.id }, data: { state: "COMPLETED" } });
    const video =
      target.contentType === "TIKTOK_VIDEO"
        ? target.post.postMedia.slice().sort((a, b) => a.position - b.position)[0]?.mediaAsset
        : undefined;
    await afterTargetDelivered(
      target,
      composeCaption(target),
      video ? { tiktokReception: tiktokReception(uploadedBytes, video.sizeBytes) } : {}
    );
    return true;
  }

  if (decision === "failed") {
    const failure = new TikTokPublishFailedError(failReason ?? "raison inconnue");
    const classified = classifyTikTokError(failure);
    await db.postTarget.update({ where: { id: target.id }, data: { tiktokPublishId: null, tiktokUploadedAt: null } });
    await markFailure(target.id, job?.idempotencyKey ?? "", true, classified.code, classified.message, failure.message);
    return true;
  }

  // "expired"
  await markFailure(
    target.id,
    job?.idempotencyKey ?? "",
    true,
    "tt_unconfirmed",
    "TikTok n'a pas confirmé le brouillon en 2 h — vérifiez vos notifications TikTok avant de reprogrammer.",
    `publish_id ${target.tiktokPublishId} toujours non livré (dernier statut : ${status ?? "illisible"})`
  );
  return true;
}

const STUCK_WAITING_MINUTES = 10;
/** Brouillon TikTok non confirmé : simple lecture de son statut, sans risque. */
const TIKTOK_FOLLOW_UP_MINUTES = 15;
/**
 * Au-delà de la durée maximale d'un job (PUBLISH_QUEUE_OPTIONS, 20 min) et de l'attente avant relance : en
 * deçà, pg-boss peut encore reprendre l'envoi lui-même, sans risque de doublon (voir publish-trace.ts).
 */
const STUCK_PROCESSING_MINUTES = 30;
/** Vidéo programmée chez YouTube toujours pas constatée publiée longtemps après l'heure (§38) : au-delà
 * de la fenêtre de vérification normale (~1 h), la réconciliation fait une dernière lecture. */
const STUCK_PLATFORM_SCHEDULED_MINUTES = 75;

/**
 * Filet de sécurité (règle d'ingénierie n°3), exécuté toutes les 5 min via boss.schedule().
 *
 * 1. Cibles jamais parties : plus de 3 h après l'heure prévue → échec expliqué (l'arriéré d'un long arrêt
 *    ne sort pas d'un coup) ; sinon, PublishJob en WAITING dépassé de 10+ min (pg-boss ne l'a jamais pris
 *    en charge, ex. redémarrage pendant la fenêtre d'enfilement) → ré-enfilé, sans risque de
 *    double-publication puisqu'il n'a jamais été traité.
 * 2. PostTarget bloqués en PROCESSING depuis 30+ min : le traitement a été interrompu en plein vol
 *    et pg-boss a renoncé. On NE réessaie JAMAIS automatiquement ici — risque de double-publication réelle
 *    si la plateforme avait déjà accepté le contenu — on marque en échec pour vérification manuelle, et on
 *    annule le job pg-boss pour que rien ne parte pendant cette vérification.
 *    Exception : un brouillon TikTok dont le publish_id est connu (média déjà chez TikTok) n'est pas
 *    « interrompu » — on interroge TikTok sur ce publish_id (followUpTikTokDraft, CLAUDE.md §27).
 */
export async function runReconciliation(): Promise<void> {
  const boss = getBoss();
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);
  /** Conclut une cible en échec, puis retire son job : une relance de pg-boss ne doit plus la toucher. */
  const giveUp = async (target: { id: string; publishJobs: { idempotencyKey: string }[] }, code: string, message: string, raw: string) => {
    const key = target.publishJobs[0]?.idempotencyKey;
    if (await markFailure(target.id, key ?? "", true, code, message, raw)) {
      if (key) await boss.cancel(PUBLISH_QUEUE, key).catch(() => {}); // sans effet si le job est déjà terminé
    }
  };
  const latestJob = { publishJobs: { orderBy: { createdAt: "desc" as const }, take: 1 } };

  // Cibles plutôt que jobs : couvre aussi un job perdu ou abandonné par pg-boss avant d'avoir commencé.
  const late = await db.postTarget.findMany({
    where: { status: "PENDING", post: { status: "SCHEDULED" }, scheduledAt: { lt: new Date(Date.now() - MAX_LATENESS_MS) } },
    include: latestJob,
  });
  for (const target of late) {
    await giveUp(target, LATE_NOT_PUBLISHED, new LateNotPublishedError().message, `heure prévue ${target.scheduledAt!.toISOString()}`);
  }

  const stuckWaiting = await db.publishJob.findMany({
    where: { state: "WAITING", runAt: { lt: minutesAgo(STUCK_WAITING_MINUTES) }, postTarget: { status: "PENDING", post: { status: "SCHEDULED" } } },
    include: { postTarget: { select: { scheduledAt: true } } },
  });

  let requeued = 0;
  for (const job of stuckWaiting) {
    if (isTooLate(job.postTarget.scheduledAt ?? job.runAt)) continue;
    const sent = await db.$transaction((tx) =>
      boss.send(
        PUBLISH_QUEUE,
        { postTargetId: job.postTargetId, idempotencyKey: job.idempotencyKey },
        { id: job.idempotencyKey, singletonKey: job.idempotencyKey, db: dbFromPrismaTx(tx) }
      )
    );
    // null = le job est déjà en file et attend son tour (envois l'un après l'autre) : rien à signaler.
    if (sent) requeued++;
  }
  if (requeued > 0) {
    await notifyTelegram(`🔁 Réconciliation : ${requeued} job(s) en attente ré-enfilé(s) (jamais démarrés).`);
  }

  const stuckProcessing = await db.postTarget.findMany({
    where: {
      status: "PROCESSING",
      OR: [
        { updatedAt: { lt: minutesAgo(STUCK_PROCESSING_MINUTES) } },
        { tiktokPublishId: { not: null }, updatedAt: { lt: minutesAgo(TIKTOK_FOLLOW_UP_MINUTES) } },
      ],
    },
    include: latestJob,
  });

  for (const target of stuckProcessing) {
    // Brouillon TikTok déjà transmis : on suit son statut au lieu de le déclarer interrompu.
    if (target.platform === "TIKTOK" && target.tiktokPublishId) {
      await followUpTikTokDraft(target.id).catch((err) =>
        console.error(`[reconcile] suivi du brouillon TikTok échoué (target ${target.id})`, err)
      );
      continue;
    }
    await giveUp(target, CHECK_BEFORE_RETRY, checkBeforeRetryMessage(target.platform), "envoi interrompu, sans relance de pg-boss");
  }

  // Toutes les cibles sont résolues mais le post est resté « programmé » (base coupée juste après la
  // dernière livraison) : on recalcule son statut.
  const unresolvedPosts = await db.post.findMany({
    where: { status: "SCHEDULED", postTargets: { some: {}, none: { status: { in: ["PENDING", "PROCESSING", "PLATFORM_SCHEDULED"] } } } },
    select: { id: true },
  });
  for (const post of unresolvedPosts) await recomputePostStatus(post.id);

  // 3. Vidéos programmées chez YouTube dont la vérification n'a pas conclu (job perdu, service endormi) :
  //    une dernière lecture — publique → PUBLISHED ; supprimée ou toujours privée → échec expliqué ;
  //    date déplacée dans Studio → l'heure en base suit (et sort de cette sélection).
  const scheduledOnYouTube = await db.postTarget.findMany({
    where: {
      status: "PLATFORM_SCHEDULED",
      scheduledAt: { lt: new Date(Date.now() - STUCK_PLATFORM_SCHEDULED_MINUTES * 60 * 1000) },
      platformPostId: { not: null },
    },
    select: { id: true, platformPostId: true },
  });
  for (const target of scheduledOnYouTube) {
    await runYouTubePublicationCheck({ postTargetId: target.id, videoId: target.platformPostId!, check: 1 }, { final: true }).catch((err) =>
      console.error(`[reconcile] vérification de la vidéo programmée YouTube échouée (target ${target.id})`, err)
    );
  }
}
