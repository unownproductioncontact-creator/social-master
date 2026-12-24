import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma, type Platform } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { CHECK_BEFORE_RETRY } from "@/lib/errors";
import { platformName } from "@/lib/social-accounts";
import { checkTikTokDraftCapacityAt } from "@/lib/quota";
import { youtubePrivacyFromOptions } from "@/lib/youtube-options";
import { schedulesOnYouTube } from "@/lib/youtube-scheduling";
import { cancelScheduledYouTubeVideos } from "@/lib/youtube-scheduled-video";
import { tiktokDraftTimingFromOptions } from "@/lib/tiktok-options";
import { moveScheduledYouTubeVideo } from "@/lib/youtube-video-edit-service";
import { getBoss, dbFromPrismaTx, PUBLISH_QUEUE } from "@/worker/boss";

type SchedulePostResult = { error?: string };

/**
 * Horaires effectifs PAR PLATEFORME (UTC). Décision produit : par défaut TikTok publie à H et
 * Instagram à H+5min, mais l'offset est désactivable (horaires identiques) ou remplaçable par des
 * horaires custom. La map est indexée par plateforme parce qu'un post a au plus une cible par
 * plateforme et que la décision produit est formulée par plateforme (pas par compte). Toute
 * plateforme absente de la map retombe sur `scheduledAt` (l'horaire de base du post).
 */
export type TargetTimes = Partial<Record<Platform, Date>>;

type TargetState = { status: string; errorCode: string | null; platform: Platform };

const isServed = (t: TargetState) => t.status === "PUBLISHED" || t.status === "SENT_TO_INBOX";
/**
 * Envoi interrompu, peut-être déjà en ligne : ne repart qu'après « Corriger (repasser en brouillon) »,
 * geste explicite de l'utilisateur — jamais entraîné par la programmation du reste du post.
 */
const mustBeCheckedFirst = (t: TargetState) => t.status === "FAILED" && t.errorCode === CHECK_BEFORE_RETRY;

/** Statuts qu'on peut programmer. Un post SCHEDULED a déjà ses jobs : en ajouter laisserait partir l'ancien. */
const SCHEDULABLE_STATUSES = ["DRAFT", "FAILED", "PARTIALLY_PUBLISHED"] as const;

/** Refus à montrer tel quel (par opposition à une panne technique). */
class ScheduleRefusal extends Error {}

const alreadyScheduled = () =>
  new ScheduleRefusal("Ce post est déjà programmé : utilisez « Modifier l’horaire » (reschedule_post) pour changer sa date.");
const sendingInProgress = (platform: Platform) =>
  new ScheduleRefusal(`Envoi en cours vers ${platformName(platform)} : réessayez dans quelques minutes.`);

/**
 * Programme un post : post.status → SCHEDULED + un PublishJob + un job pg-boss PAR plateforme
 * ciblée, le tout dans UNE seule transaction Prisma (règle d'ingénierie n°2). Si la moindre étape
 * échoue, tout est annulé — jamais de post "programmé" sans job réel derrière.
 *
 * `scheduledAt` reste l'horaire de base (enregistré tel quel sur Post.scheduledAt). `targetTimes`
 * permet de décaler l'heure effective d'une ou plusieurs plateformes : chaque cible utilise
 * `targetTimes[cible.platform] ?? scheduledAt` pour son PostTarget.scheduledAt ainsi que pour le
 * runAt du PublishJob ET le startAfter du job pg-boss. Sans `targetTimes`, le comportement est
 * strictement identique à l'ancienne signature (toutes les cibles à `scheduledAt`).
 */
export async function schedulePost(
  postId: string,
  scheduledAt: Date,
  scheduledTz: string,
  targetTimes?: TargetTimes,
  options?: { immediate?: boolean }
): Promise<SchedulePostResult> {
  // La queue est créée une fois pour toutes au démarrage du worker (voir worker/index.ts).
  const boss = getBoss();

  const post = await db.post.findUnique({
    where: { id: postId },
    include: { postTargets: true, postMedia: true },
  });
  if (!post) return { error: "Post introuvable." };
  if (post.status === "SCHEDULED") return { error: alreadyScheduled().message };
  if (post.postTargets.length === 0) return { error: "Choisissez au moins une plateforme avant de programmer." };
  if (post.postMedia.length === 0) return { error: "Ajoutez un média avant de programmer." };

  // DÉFENSE EN PROFONDEUR (P1-2 / 1d) : on ne (re)programme QUE les cibles pas-encore-résolues. Une
  // cible déjà PUBLISHED ou SENT_TO_INBOX ne doit JAMAIS recevoir un nouveau PublishJob ni repasser en
  // PENDING (sinon double publication) — cas atteignable en reprogrammant un post partiellement publié.
  // Le worker skippe déjà ces cibles (publish-job.ts:27), mais on ne s'appuie pas dessus.
  const schedulableTargets = post.postTargets.filter(
    (t) => (t.status === "PENDING" || t.status === "FAILED") && !mustBeCheckedFirst(t)
  );
  const toCheck = post.postTargets.find(mustBeCheckedFirst);
  if (schedulableTargets.length === 0 && toCheck) {
    const name = platformName(toCheck.platform);
    return {
      error: `La publication est peut-être déjà en ligne sur ${name}. Vérifiez sur ${name}, puis repassez le post en brouillon (« Corriger ») avant de le programmer de nouveau.`,
    };
  }
  if (schedulableTargets.length === 0) {
    return { error: "Toutes les cibles de ce post sont déjà publiées — rien à programmer." };
  }

  type SchedulableTarget = (typeof schedulableTargets)[number];

  // Horaire effectif de chaque cible.
  // ⏰ BROUILLON TIKTOK (§41, 23/10/2026) : déposé dans la boîte de réception TikTok À L'HEURE PRÉVUE de
  // la cible (défaut, demande du user : le brouillon arrive quand il faut le publier), ou TOUT DE SUITE
  // si la cible le demande (`platformOptions.draftTiming = "now"`, ancien comportement du 08/07).
  // `options.immediate` (« Publier maintenant ») force EN PLUS toutes les cibles à maintenant.
  const now = new Date();
  const isImmediateTarget = (t: SchedulableTarget): boolean =>
    options?.immediate === true ||
    (t.platform === "TIKTOK" && t.publishMode === "TIKTOK_DRAFT" && tiktokDraftTimingFromOptions(t.platformOptions) === "now");
  const effectiveTimeFor = (t: SchedulableTarget): Date =>
    isImmediateTarget(t) ? now : targetTimes?.[t.platform] ?? scheduledAt;
  // 📅 YOUTUBE = PROGRAMMATION NATIVE (§38) : une vidéo publique programmée au moins 15 min à l'avance
  // part TOUT DE SUITE chez YouTube (job immédiat), privée avec publishAt = son horaire, que garde
  // PostTarget.scheduledAt. YouTube la publie lui-même ; sa miniature est posée avant.
  const jobTimeFor = (t: SchedulableTarget): Date =>
    t.platform === "YOUTUBE" &&
    schedulesOnYouTube({
      privacy: youtubePrivacyFromOptions(t.platformOptions),
      publishAt: effectiveTimeFor(t),
      now,
      immediate: isImmediateTarget(t),
    })
      ? now
      : effectiveTimeFor(t);

  // La validation « ≥ 60s dans le futur » ne concerne QUE les cibles réellement PROGRAMMÉES (pas les
  // dépôts immédiats) : mesurée sur la cible programmée la plus tôt. Si toutes les cibles sont
  // immédiates (brouillon TikTok déposé tout de suite, ou « Publier maintenant »), aucune contrainte de futur.
  const scheduledTargets = schedulableTargets.filter((t) => !isImmediateTarget(t));
  if (scheduledTargets.length > 0) {
    const earliestScheduled = scheduledTargets.reduce(
      (min, t) => Math.min(min, effectiveTimeFor(t).getTime()),
      Number.POSITIVE_INFINITY
    );
    if (earliestScheduled < Date.now() + 60_000) {
      return { error: "La date de programmation doit être au moins 1 minute dans le futur." };
    }
  }

  // Garde-fou quota TikTok MESURÉ AUTOUR de l'horaire visé (P1-4) : un brouillon TikTok programmé à T
  // ne doit pas porter à plus de 5 le nombre de brouillons dans une fenêtre glissante de 24 h autour
  // de T (le décompte ancré sur « maintenant » était biaisé). Le post lui-même est naturellement
  // exclu : à la programmation initiale il n'a pas encore de PublishJob ; à la reprogrammation,
  // unschedulePost a supprimé son job AVANT d'arriver ici.
  const tiktokTarget = schedulableTargets.find(
    (t) => t.platform === "TIKTOK" && t.publishMode === "TIKTOK_DRAFT"
  );
  if (tiktokTarget) {
    const capacity = await checkTikTokDraftCapacityAt(
      { socialAccountId: tiktokTarget.socialAccountId },
      effectiveTimeFor(tiktokTarget) // heure du dépôt : prévue, ou maintenant si dépôt immédiat
    );
    if (!capacity.allowed) {
      return { error: capacity.message ?? "Plafond de brouillons TikTok atteint pour cet horaire." };
    }
  }

  try {
    await db.$transaction(async (tx) => {
      // Conditionnel : de deux demandes simultanées, une seule crée ses jobs.
      const claimed = await tx.post.updateMany({
        where: { id: postId, status: { in: [...SCHEDULABLE_STATUSES] } },
        data: { status: "SCHEDULED", scheduledAt, scheduledTz },
      });
      if (claimed.count === 0) throw alreadyScheduled();
      // Un job resté en file d'une programmation précédente ne retrouve plus son PublishJob : il ne publie rien.
      await tx.publishJob.deleteMany({ where: { postTargetId: { in: schedulableTargets.map((t) => t.id) } } });

      for (const target of schedulableTargets) {
        const idempotencyKey = randomUUID();
        // Horaire de PUBLICATION de la cible (affiché, envoyé à YouTube en publishAt) ≠ heure d'exécution
        // du job : identiques, sauf programmation native YouTube (job tout de suite, §38).
        const targetTime = effectiveTimeFor(target);
        const runAt = jobTimeFor(target);

        await tx.publishJob.create({
          data: {
            postTargetId: target.id,
            runAt,
            idempotencyKey,
            state: "WAITING",
          },
        });

        await tx.postTarget.update({
          where: { id: target.id },
          // Nouvel envoi = nouveau publish_id TikTok : on oublie celui d'une tentative précédente
          // (sinon le worker reprendrait l'attente d'un envoi mort au lieu de renvoyer, §27). Idem pour
          // une ancienne vidéo YouTube en échec (§38) et l'état de sa miniature, à reposer sur la nouvelle.
          data: {
            status: "PENDING",
            scheduledAt: targetTime,
            errorCode: null,
            errorMessage: null,
            publishTrace: Prisma.DbNull,
            tiktokPublishId: null,
            tiktokUploadedAt: null,
            platformPostId: null,
            platformPostUrl: null,
            ...(target.platform === "YOUTUBE" && target.coverMediaAssetId
              ? { thumbnailStatus: "PENDING" as const, thumbnailError: null, thumbnailSetAt: null }
              : {}),
          },
        });

        await boss.send(
          PUBLISH_QUEUE,
          { postTargetId: target.id, idempotencyKey },
          {
            id: idempotencyKey,
            startAfter: runAt,
            singletonKey: idempotencyKey,
            db: dbFromPrismaTx(tx),
          }
        );
      }
    });
  } catch (err) {
    if (err instanceof ScheduleRefusal) return { error: err.message };
    const message = err instanceof Error ? err.message : "Erreur inconnue";
    return { error: `Échec de la programmation : ${message}` };
  }

  return {};
}

/**
 * Annule les jobs pg-boss d'un post et repasse ses cibles PAS-ENCORE-PUBLIÉES en DRAFT (règle n°2 :
 * jamais de mutation, on annule + recrée).
 *
 * ⚠️ ANTI-DOUBLE-PUBLICATION (P1-2) : les cibles déjà `PUBLISHED` ou `SENT_TO_INBOX` sont PRÉSERVÉES
 * telles quelles — statut, `platformPostId`, `platformPostUrl`, `publishedAt` intacts. Sans ce filtre,
 * « repasser en brouillon pour corriger » un post partiellement publié effacerait l'historique de la
 * cible réussie ET la ferait republier à la reprogrammation (le pire bug possible, règle n°1). Seules
 * les cibles PENDING/FAILED sont réinitialisées.
 *
 * Lève (rien n'est modifié) si une cible est en cours d'envoi : l'annuler laisserait partir une
 * publication que le post ne connaît plus.
 */
export async function unschedulePost(postId: string, options?: { keepTargetIds?: readonly string[] }): Promise<void> {
  const boss = getBoss();
  // Cibles à laisser telles quelles : vidéo programmée chez YouTube que la reprogrammation vient de
  // déplacer sur place (§39) — elle garde son statut, sa vidéo, son job et sa miniature.
  const keep = [...(options?.keepTargetIds ?? [])];
  const notKept = keep.length > 0 ? { id: { notIn: keep } } : {};
  await refuseIfSending(db, postId);

  // Vidéo déjà programmée CHEZ YOUTUBE (§38) : annulée là-bas d'abord (supprimée — elle n'a jamais été
  // publique). Si c'est impossible, l'erreur remonte AVANT toute écriture : la programmation reste
  // intacte plutôt qu'un post « en brouillon » dont la vidéo partirait quand même à l'heure prévue.
  await cancelScheduledYouTubeVideos(postId, keep);

  const jobs = await db.publishJob.findMany({
    where: { postTarget: { postId, ...notKept } },
    include: { postTarget: true },
  });

  await db.$transaction(async (tx) => {
    await tx.publishJob.deleteMany({ where: { postTarget: { postId, ...notKept } } });
    // On ne réinitialise QUE les cibles pas-encore-résolues (≠ PUBLISHED/SENT_TO_INBOX). On remet aussi
    // leur PostTarget.scheduledAt à null : l'horaire effectif n'a de sens que tant que le post est
    // programmé (symétrique de l'écriture dans schedulePost). Les cibles publiées gardent tout.
    await tx.postTarget.updateMany({
      where: { postId, status: { notIn: ["PUBLISHED", "SENT_TO_INBOX", "PROCESSING"] }, ...notKept },
      data: {
        status: "PENDING",
        scheduledAt: null,
        errorCode: null,
        errorMessage: null,
        publishTrace: Prisma.DbNull,
        tiktokPublishId: null,
        tiktokUploadedAt: null,
        // Vidéo YouTube annulée ci-dessus (ou en échec) : plus de référence (§38).
        platformPostId: null,
        platformPostUrl: null,
      },
    });
    // Miniature à reposer sur la prochaine vidéo envoyée (§37/§38).
    await tx.postTarget.updateMany({
      where: {
        postId,
        platform: "YOUTUBE",
        status: { notIn: ["PUBLISHED", "SENT_TO_INBOX"] },
        coverMediaAssetId: { not: null },
        ...notKept,
      },
      data: { thumbnailStatus: "PENDING", thumbnailError: null, thumbnailSetAt: null },
    });
    await tx.post.update({ where: { id: postId }, data: { status: "DRAFT", scheduledAt: null } });
    // Relu à la fin : un envoi démarré depuis le premier contrôle annule toute l'opération.
    await refuseIfSending(tx, postId);
  });

  // Après la transaction : un refus ci-dessus ne doit pas laisser un post programmé sans job.
  for (const job of jobs) {
    if (job.state === "WAITING" || job.state === "ACTIVE") {
      // Le job pg-boss a été créé avec `id: idempotencyKey` — c'est cette valeur qu'il faut annuler,
      // pas job.id (l'id Prisma interne).
      await boss.cancel(PUBLISH_QUEUE, job.idempotencyKey).catch(() => {});
    }
  }
}

async function refuseIfSending(client: Pick<Prisma.TransactionClient, "postTarget">, postId: string): Promise<void> {
  const sending = await client.postTarget.findFirst({ where: { postId, status: "PROCESSING" }, select: { platform: true } });
  if (sending) throw sendingInProgress(sending.platform);
}

/**
 * Modifie l'horaire d'un post DÉJÀ programmé en UNE action (P2-4), sans re-saisie destructive, en
 * préservant les DÉCALAGES relatifs entre cibles (ex. TikTok à H, Instagram à H+5 min restent espacés
 * de 5 min autour du nouvel horaire de base).
 *
 * Garde-fous :
 *  - refuse si le post n'est pas `SCHEDULED` ;
 *  - VALIDE la nouvelle date (future, non NaN) et la place chez TikTok AVANT toute écriture : si elle est
 *    refusée, on ne touche à rien et la programmation actuelle reste intacte (pas de unschedule
 *    destructif suivi d'un échec) ;
 *  - sous le capot : `unschedulePost` puis `schedulePost` avec les nouveaux horaires (même chemin
 *    transactionnel que le reste — jamais de mutation en place, règle n°2).
 */
export async function reschedulePost(
  postId: string,
  newBase: Date,
  scheduledTz: string
): Promise<SchedulePostResult> {
  if (Number.isNaN(newBase.getTime())) return { error: "Date invalide." };

  const post = await db.post.findUnique({
    where: { id: postId },
    include: { postTargets: { include: { socialAccount: true } } },
  });
  if (!post) return { error: "Post introuvable." };
  if (post.status !== "SCHEDULED") {
    return { error: "Seul un post programmé peut voir son horaire modifié." };
  }
  const sending = post.postTargets.find((t) => t.status === "PROCESSING");
  if (sending) return { error: sendingInProgress(sending.platform).message };

  // Décalage de chaque cible pas-encore-publiée par rapport à l'horaire de base ACTUEL (0 si la cible
  // n'a pas d'horaire propre), reporté tel quel autour du nouvel horaire de base → écarts conservés.
  const currentBaseMs = post.scheduledAt?.getTime() ?? newBase.getTime();
  const newBaseMs = newBase.getTime();
  const targetTimes: TargetTimes = {};
  let earliest = Number.POSITIVE_INFINITY;
  for (const target of post.postTargets) {
    if (isServed(target) || mustBeCheckedFirst(target)) continue;
    const delta = (target.scheduledAt?.getTime() ?? currentBaseMs) - currentBaseMs;
    const newTimeMs = newBaseMs + delta;
    targetTimes[target.platform] = new Date(newTimeMs);
    if (newTimeMs < earliest) earliest = newTimeMs;
  }

  // Validation AVANT tout unschedule : si elle échoue, la programmation existante reste intacte.
  if (earliest === Number.POSITIVE_INFINITY) {
    return { error: "Toutes les cibles de ce post sont déjà publiées — rien à reprogrammer." };
  }
  if (earliest < Date.now() + 60_000) {
    return { error: "La date de programmation doit être au moins 1 minute dans le futur." };
  }

  // Un brouillon déjà déposé sur un autre compte ne compte pas : c'est le plafond du compte à venir qu'on mesure.
  const tiktok = post.postTargets.find((t) => t.platform === "TIKTOK" && t.publishMode === "TIKTOK_DRAFT" && !isServed(t));
  if (tiktok && targetTimes.TIKTOK) {
    const depositAt = tiktokDraftTimingFromOptions(tiktok.platformOptions) === "now" ? new Date() : targetTimes.TIKTOK;
    const capacity = await checkTikTokDraftCapacityAt({ socialAccountId: tiktok.socialAccountId }, depositAt, undefined, postId);
    if (!capacity.allowed) return { error: capacity.message ?? "Plafond de brouillons TikTok atteint pour cet horaire." };
  }

  // §39 : une vidéo déjà programmée chez YouTube est déplacée SUR PLACE (même vidéo, miniature posée dans
  // Studio conservée) quand la connexion a le droit de modification ; sinon, ou si YouTube refuse, ancien
  // chemin (§38) : supprimée chez YouTube puis renvoyée pour le nouvel horaire.
  const movedIds: string[] = [];
  for (const target of post.postTargets) {
    const newTime = targetTimes[target.platform];
    if (
      target.platform === "YOUTUBE" &&
      target.status === "PLATFORM_SCHEDULED" &&
      newTime &&
      (await moveScheduledYouTubeVideo({ ...target, post: { userId: post.userId } }, newTime))
    ) {
      movedIds.push(target.id);
    }
  }
  const remaining = post.postTargets.filter((t) => !movedIds.includes(t.id) && !isServed(t) && !mustBeCheckedFirst(t));
  if (remaining.length === 0) {
    await db.post.update({ where: { id: postId }, data: { scheduledAt: newBase, scheduledTz } });
    return {};
  }

  const toCheckIds = post.postTargets.filter(mustBeCheckedFirst).map((t) => t.id);
  try {
    await unschedulePost(postId, { keepTargetIds: [...movedIds, ...toCheckIds] });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Reprogrammation impossible.";
    return { error: movedIds.length > 0 ? `${message} (la vidéo YouTube, elle, est déjà au nouvel horaire)` : message };
  }
  const result = await schedulePost(postId, newBase, scheduledTz, targetTimes);
  if (!result.error) return result;
  if (movedIds.length > 0) {
    // Le post vient de repasser en brouillon : la vidéo déplacée ne doit pas partir seule à la nouvelle heure.
    try {
      await unschedulePost(postId, { keepTargetIds: toCheckIds });
    } catch {
      return {
        error: `${result.error} — le post est repassé en brouillon, mais attention : la vidéo reste programmée chez YouTube ; annulez-la (« Annuler la programmation ») ou supprimez-la dans YouTube Studio.`,
      };
    }
  }
  return { error: `${result.error} — le post est repassé en brouillon : il ne partira pas tant que vous ne l’aurez pas programmé de nouveau.` };
}
