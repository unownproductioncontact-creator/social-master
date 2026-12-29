import "server-only";
import type { JobWithMetadata } from "pg-boss";
import { db } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import { getPublicMediaUrl, mediaWorkerEnabled, mediaWorkerPushConfig } from "@/lib/storage";
import { mediaUrlDelivery, tiktokVideoDelivery, youtubeDelivery, type DeliveryPath } from "@/lib/delivery-path";
import { ensureJpegVersion } from "@/lib/image-convert";
import {
  classifyPublishError,
  FacebookPublishFailedError,
  FacebookStillProcessingError,
  InstagramQuotaError,
  isClearRefusal,
  isTooLate,
  LateNotPublishedError,
  needsReauth,
  UnverifiedPublishError,
} from "@/lib/errors";
import { Prisma, type PostTargetStatus } from "@/generated/prisma/client";
import { readPublishTrace, savePublishTrace } from "@/lib/publish-trace";
import { deliverInstagram, pickPublishedMedia, type InstagramPost } from "@/lib/instagram-publish";
import { captionExcerpt } from "@/lib/instagram-stats";
import { accountDisplayName, platformName } from "@/lib/social-accounts";
import {
  facebookReelPublishRequested,
  fetchFacebookPermalink,
  finishFacebookReel,
  publishFacebookPhoto,
  publishFacebookPhotos,
  publishFacebookVideoFromUrl,
  startFacebookReel,
  uploadFacebookReelFromUrl,
  waitForFacebookVideo,
} from "@/lib/providers/facebook";
import { deliverFacebookVideo, readFacebookProgress, withFacebookProgress } from "@/lib/facebook-publish";
import { recomputePostStatus } from "@/lib/post-status";
import { purgeMediaForPublishedPost } from "@/lib/media-delete";
import {
  fetchMediaPermalink,
  getContainerStatus,
  getContentPublishingLimit,
  listInstagramMediaPage,
  prepareInstagramCarousel,
  prepareInstagramMedia,
  publishContainer,
} from "@/lib/providers/instagram";
import {
  startTikTokDraftVideo,
  startTikTokDraftVideoFromUrl,
  startTikTokDraftPhoto,
  waitForTikTokInbox,
} from "@/lib/providers/tiktok";
import { deliverTikTokDraft, tiktokReception, type TikTokReception } from "@/lib/tiktok-draft";
import { freshTikTokAccessToken } from "@/lib/tiktok-token";
import { collaboratorsFromOptions } from "@/lib/instagram-collaborators";
import { trialFromOptions } from "@/lib/instagram-trial";
import { deleteYouTubeVideo, publishYouTubeShort, refreshYouTubeAccessToken } from "@/lib/providers/youtube";
import { resolveYouTubeTitle } from "@/lib/content-type";
import { youtubePrivacyFromOptions } from "@/lib/youtube-options";
import { CONFIRM_DELAY_MS, uploadAsScheduled } from "@/lib/youtube-scheduling";
import { enqueueYouTubeConfirmation } from "@/lib/youtube-scheduled-video";
import { scheduleThumbnailAfterUpload } from "@/lib/youtube-thumbnail-service";
import { coverPlan, type CoverResult } from "@/lib/instagram-cover";
import { notifyTelegram } from "@/lib/telegram";
import { appUrl } from "@/lib/app-url";

type PublishJobData = { postTargetId: string; idempotencyKey: string };
type JobResult = { id: string; status: "completed" | "failed" | "deadletter" };

/** Cible servie : plus d'erreur affichée, plus de trace d'envoi (celle de YouTube contient un secret). */
const NOTHING_PENDING = { errorCode: null, errorMessage: null, publishTrace: Prisma.DbNull };

/** Légende finale d'une cible : override éventuel sinon légende du post, puis la ligne de hashtags. */
export function composeCaption(target: {
  captionOverride: string | null;
  post: { caption: string; hashtags: string[] };
}): string {
  const hashtagLine = target.post.hashtags.map((h) => `#${h}`).join(" ");
  return [target.captionOverride ?? target.post.caption, hashtagLine].filter(Boolean).join("\n\n");
}

/** Une suite de livraison ratée (base coupée, Telegram muet) ne remet jamais en cause ce qui est en ligne. */
async function bestEffort<T>(what: string, task: () => Promise<T>): Promise<T | undefined> {
  try {
    return await task();
  } catch (err) {
    console.error(`[publish-job] ${what}`, err);
    return undefined;
  }
}

/**
 * Note qu'une publication est en ligne. Base coupée à cet instant : la publication est faite, donc surtout
 * pas un échec ordinaire (« réessayez ») — la nouvelle tentative la retrouvera grâce à la trace.
 */
async function recordDelivery(postTargetId: string, data: Prisma.PostTargetUpdateManyMutationInput): Promise<boolean> {
  try {
    const { count } = await db.postTarget.updateMany({ where: { id: postTargetId }, data: { ...data, ...NOTHING_PENDING } });
    return count > 0;
  } catch (err) {
    throw new UnverifiedPublishError(`en ligne, mais pas enregistré (${err instanceof Error ? err.message : String(err)})`, true);
  }
}

/**
 * Appel fait alors qu'une demande de publication est déjà partie : son échec laisse un doute (on revérifie,
 * l'utilisateur vérifie en dernier recours), sauf si l'erreur est `conclusive`.
 */
async function whileInDoubt<T>(call: () => Promise<T>, conclusive: (err: unknown) => boolean = () => false): Promise<T> {
  try {
    return await call();
  } catch (err) {
    throw conclusive(err) ? err : new UnverifiedPublishError(err instanceof Error ? err.message : String(err), true);
  }
}

type NamedAccount = { platform: string; username: string; label: string | null };

/** « Instagram — @compte », pour savoir quel compte est concerné quand il y en a plusieurs par réseau. */
function accountLine(platform: string, account: NamedAccount): string {
  return `${platformName(platform)} — ${accountDisplayName(account)}`;
}

/**
 * Suites communes d'une livraison réussie (publication, ou brouillon TikTok — y compris confirmé en
 * différé par la réconciliation) : notif Telegram, journal, statut du post, purge éventuelle des médias.
 * Toutes au mieux : la publication est faite, un accroc ici ne doit pas relancer le job.
 */
export async function afterTargetDelivered(
  target: { id: string; platform: string; postId: string; socialAccountId: string; socialAccount: NamedAccount; post: { userId: string } },
  caption: string,
  extraDetail: {
    tiktokReception?: TikTokReception;
    delivery?: DeliveryPath;
    /** Reel : couverture réellement utilisée (§37). */
    cover?: CoverResult;
    /** YouTube : issue de la miniature au moment de la publication (§37). */
    thumbnail?: string;
  } = {}
): Promise<void> {
  // P1-7a : à chaque dépôt en brouillon TikTok (inbox), on notifie Telegram avec la LÉGENDE prête à
  // copier — l'API TikTok ne transmet pas la caption, et Telegram est déjà sur le téléphone du user
  // (copie en un appui long, zéro navigation) là où TikTok notifie le brouillon. La légende réutilise
  // EXACTEMENT le `caption` composé plus haut (même format que le bouton « Copier la légende »).
  if (target.platform === "TIKTOK") {
    await bestEffort("notification du brouillon TikTok impossible", () =>
      notifyTelegram(
        `📥 Brouillon déposé (${accountLine(target.platform, target.socialAccount)}) — ouvre tes notifications TikTok pour finaliser.\n\n` +
          `Légende à copier :\n${caption}\n\n${appUrl()}/composer/${target.postId}`,
        { userId: target.post.userId }
      )
    );
  }

  await bestEffort(`journal impossible (target ${target.id})`, () =>
    db.activityLog.create({
      data: {
        userId: target.post.userId,
        entityType: "PostTarget",
        entityId: target.id,
        action: `${target.platform.toLowerCase()}_published`,
        detail: { postId: target.postId, ...extraDetail },
      },
    })
  );
  // Le compte vient de publier : son badge « reconnexion requise » est périmé, et l'excluait du
  // renouvellement de jeton et des statistiques.
  await bestEffort(`état du compte non remis à jour (target ${target.id})`, () =>
    db.socialAccount.updateMany({ where: { id: target.socialAccountId, status: "NEEDS_REAUTH" }, data: { status: "ACTIVE" } })
  );
  // Raté ici, le statut du post est recalculé par la réconciliation.
  const resolvedStatus = await bestEffort(`statut du post ${target.postId} non recalculé`, () => recomputePostStatus(target.postId));
  // Purge immédiate des médias devenus inutiles si le post est entièrement publié ET que le
  // propriétaire a choisi la rétention « Dès la publication » (no-op sinon).
  if (resolvedStatus === "PUBLISHED") {
    await bestEffort(`purge immédiate échouée (post ${target.postId})`, () => purgeMediaForPublishedPost(target.postId));
  }
}

/**
 * Prend la cible en charge, seulement si CE job correspond encore à la programmation en cours : post
 * programmé, PublishJob toujours là, cible pas encore résolue. Un job resté en file après une annulation,
 * une reprogrammation ou une conclusion de la réconciliation ne publie donc rien (règle d'ingénierie n°1).
 * PLATFORM_SCHEDULED : YouTube détient déjà la vidéo et la publiera lui-même (§38) — jamais de renvoi.
 */
async function claimTarget(postTargetId: string, idempotencyKey: string) {
  const claimed = await db.postTarget.updateMany({
    where: {
      id: postTargetId,
      status: { in: ["PENDING", "PROCESSING"] },
      post: { status: "SCHEDULED" },
      publishJobs: { some: { idempotencyKey } },
    },
    data: { status: "PROCESSING" },
  });
  if (claimed.count === 0) return null;

  const target = await db.postTarget.findUnique({
    where: { id: postTargetId },
    include: {
      post: { include: { postMedia: { include: { mediaAsset: true } } } },
      socialAccount: true,
      coverMedia: true,
      publishJobs: { where: { idempotencyKey } },
    },
  });
  if (!target) return null;
  // Annulé pile pendant la prise en charge : relu après coup, donc jamais manqué. On rend la cible.
  if (target.post.status !== "SCHEDULED" || target.publishJobs.length === 0) {
    await db.postTarget.updateMany({ where: { id: postTargetId, status: "PROCESSING" }, data: { status: "PENDING" } });
    return null;
  }
  return { ...target, job: target.publishJobs[0] };
}

async function processTarget(postTargetId: string, idempotencyKey: string): Promise<void> {
  const target = await claimTarget(postTargetId, idempotencyKey);
  if (!target) return;

  // Ce qu'une tentative précédente a pu envoyer : on vérifie ou on reprend, on ne republie jamais. Sans
  // trace, rien n'est parti (elle est toujours écrite avant l'appel qui publie).
  const trace = readPublishTrace(target.publishTrace);
  const fbProgress = readFacebookProgress(target.platformOptions);
  if (trace?.kind === "unknown") throw new UnverifiedPublishError("trace d'envoi illisible", false);

  // Après un long arrêt du service, l'arriéré ne sort pas d'un coup. Vérifié ici, puis avant chaque étape
  // qui publie : une reprise peut encore constater un envoi déjà fait.
  const plannedAt = target.scheduledAt ?? target.job.runAt;
  const refuseIfLate = () => {
    if (isTooLate(plannedAt)) throw new LateNotPublishedError();
  };
  if (!trace && !fbProgress && !target.tiktokPublishId) refuseIfLate();

  const orderedMedia = target.post.postMedia
    .slice()
    .sort((a, b) => a.position - b.position)
    .map((pm) => pm.mediaAsset);
  if (orderedMedia.length === 0) throw new Error("Aucun média associé à ce post.");

  // TikTok : jeton de 24 h, rafraîchi juste avant usage s'il expire bientôt (CLAUDE.md §32).
  const accessToken =
    target.platform === "TIKTOK"
      ? await freshTikTokAccessToken(target.socialAccount)
      : decryptToken(target.socialAccount.accessTokenEnc);
  const caption = composeCaption(target);
  /** Par où est passé le fichier — journalisé avec la livraison, relu par get_post (§36). */
  let delivery: DeliveryPath | undefined;
  /** Couverture du Reel et miniature YouTube réellement appliquées — journalisées, relues par get_post (§37). */
  let cover: CoverResult | undefined;
  let thumbnail: string | undefined;

  if (target.platform === "INSTAGRAM") {
    const igUserId = target.socialAccount.platformAccountId;
    // Collaborateurs invités (CLAUDE.md §28) : jamais sur une Story (non supporté par l'API).
    const collaborators = target.contentType === "STORY" ? [] : collaboratorsFromOptions(target.platformOptions);
    const known = trace?.kind === "instagram" ? trace : null;
    cover = known?.cover;

    const prepareCarousel = async () =>
      prepareInstagramCarousel(
        igUserId,
        accessToken,
        caption,
        await Promise.all(
          orderedMedia.map(async (media) => {
            const isVideo = media.mimeType.startsWith("video/");
            const key = isVideo ? media.storageKey : await ensureJpegVersion(media.storageKey, media.mimeType);
            return { mediaUrl: getPublicMediaUrl(key), isVideo };
          })
        ),
        undefined, // intervalle de poll par défaut
        undefined, // délai max par défaut
        collaborators
      );

    const prepareSingle = async () => {
      const media = orderedMedia[0];
      const isImage = target.contentType === "IMAGE" || (target.contentType === "STORY" && !media.mimeType.startsWith("video/"));
      const key = isImage ? await ensureJpegVersion(media.storageKey, media.mimeType) : media.storageKey;
      // Couverture du Reel (§37) : image de la médiathèque (cover_url, servie par le Worker) si
      // choisie et pas déjà refusée par Instagram, sinon la frame choisie (thumb_offset).
      const plan = coverPlan(target.contentType, target.platformOptions, target.coverMedia);
      let coverUrl: string | undefined;
      let coverPrepError: string | undefined;
      if (plan.coverMedia) {
        // Copie JPEG si besoin (PNG/WebP) : son échec ne doit pas empêcher le Reel de partir.
        try {
          coverUrl = getPublicMediaUrl(await ensureJpegVersion(plan.coverMedia.storageKey, plan.coverMedia.mimeType));
        } catch (err) {
          coverPrepError = `Couverture illisible : ${err instanceof Error ? err.message : String(err)}`;
          console.error(`[publish-job] couverture ignorée (target ${postTargetId}) : ${coverPrepError}`);
        }
      }
      try {
        const prepared = await prepareInstagramMedia({
          igUserId,
          accessToken,
          caption,
          mediaType: target.contentType === "REEL" ? "REELS" : target.contentType === "STORY" ? "STORIES" : "IMAGE",
          mediaUrl: getPublicMediaUrl(key),
          isVideo: media.mimeType.startsWith("video/"),
          thumbOffsetMs: plan.thumbOffsetMs,
          coverUrl,
          collaborators,
          // Réel d'essai (§34) : Reel uniquement.
          trialStrategy: target.contentType === "REEL" ? trialFromOptions(target.platformOptions) : null,
        });
        const coverError = prepared.coverIgnored ?? coverPrepError;
        cover = coverError
          ? { applied: "frame", reason: "cover_refused", thumbOffsetMs: plan.thumbOffsetMs, error: coverError.slice(0, 500) }
          : plan.result;
        return prepared.containerId;
      } catch (err) {
        // Conteneur en échec alors qu'une couverture était fournie : impossible de savoir si c'est
        // elle ou la vidéo. On note de ne plus l'envoyer et on relance (erreur passagère) — au pire
        // le Reel part avec une frame de la vidéo, jamais pas du tout à cause de la couverture.
        if (coverUrl && err instanceof Error && err.message.includes("ig_container_error")) {
          await db.postTarget.update({
            where: { id: postTargetId },
            data: { platformOptions: { ...((target.platformOptions as object | null) ?? {}), coverRefused: "container_error" } },
          });
          throw new Error(`ig_cover_retry: conteneur en échec avec la couverture, nouvel essai sans elle (${err.message})`);
        }
        throw err;
      }
    };

    let startedAt = known?.startedAt ?? new Date().toISOString();
    const result = await deliverInstagram({
      existing: known?.containerId ?? null,
      prepare: async () => {
        startedAt = new Date().toISOString();
        const quota = await getContentPublishingLimit(igUserId, accessToken);
        if (quota.quotaUsage >= quota.quotaTotal) throw new InstagramQuotaError(quota.quotaUsage, quota.quotaTotal);
        return target.contentType === "CAROUSEL" ? prepareCarousel() : prepareSingle();
      },
      save: async (containerId) => {
        await savePublishTrace(postTargetId, containerId ? { kind: "instagram", containerId, startedAt, ...(cover ? { cover } : {}) } : null);
      },
      status: (containerId) => getContainerStatus(containerId, accessToken),
      beforePublish: refuseIfLate,
      publish: async (containerId): Promise<InstagramPost> => {
        const id = await publishContainer(igUserId, containerId, accessToken);
        return { id, permalink: await fetchMediaPermalink(id, accessToken) };
      },
      findPublished: async () => {
        // L'API ne liste pas les Stories : publiée, mais sans lien.
        if (target.contentType === "STORY") return null;
        const { items } = await listInstagramMediaPage(igUserId, accessToken, { fields: "id,caption,timestamp,permalink", limit: 25 });
        const others = await db.postTarget.findMany({
          where: { platform: "INSTAGRAM", platformPostId: { in: items.map((m) => m.id) }, id: { not: postTargetId } },
          select: { platformPostId: true },
        });
        const media = pickPublishedMedia(items, {
          caption,
          startedAt: new Date(startedAt),
          knownIds: new Set(others.map((t) => t.platformPostId!)),
        });
        return media ? { id: media.id, permalink: media.permalink ?? null } : null;
      },
    });

    await recordDelivery(postTargetId, {
      status: "PUBLISHED",
      platformPostId: result?.id ?? null,
      platformPostUrl: result?.permalink ?? null,
      publishedAt: new Date(),
    });
    // Meta a téléchargé le fichier à l'URL de `getPublicMediaUrl` : Worker si configuré, sinon /api/m/.
    delivery = mediaUrlDelivery(mediaWorkerEnabled());
  } else if (target.platform === "YOUTUBE") {
    // Refresh du token AVANT chaque publication : l'access token Google dure ~1h et le cron quotidien
    // ne touche PAS aux comptes YouTube (V1, CLAUDE.md §25). Google ne fait pas tourner le refresh token,
    // mais s'il en renvoie un néanmoins on le restocke par prudence.
    if (!target.socialAccount.refreshTokenEnc) {
      throw new Error("invalid_grant: aucun jeton de rafraîchissement YouTube stocké (reconnexion requise).");
    }
    const refreshToken = decryptToken(target.socialAccount.refreshTokenEnc);
    // Avec une trace, la vidéo est peut-être déjà chez YouTube : ce n'est pas qu'un problème de connexion.
    const refreshed = await whileInDoubt(() => refreshYouTubeAccessToken(refreshToken), () => !trace);
    const now = Date.now();
    await db.socialAccount.update({
      where: { id: target.socialAccountId },
      data: {
        accessTokenEnc: encryptToken(refreshed.access_token),
        ...(refreshed.refresh_token ? { refreshTokenEnc: encryptToken(refreshed.refresh_token) } : {}),
        tokenExpiresAt: new Date(now + refreshed.expires_in * 1000),
        lastCheckedAt: new Date(),
      },
    });

    // Titre : override du composer (platformOptions.title) sinon 1re ligne de la légende — même helper
    // PUR partagé avec le lot UI (CLAUDE.md §25). `caption` (légende + hashtags, déjà composé plus haut,
    // format identique au bouton « Copier la légende ») sert de description ; le provider tronque
    // défensivement titre (≤100) et description (≤5000).
    const media = orderedMedia[0];
    const titleOverride = (target.platformOptions as { title?: string } | null)?.title;
    const title = resolveYouTubeTitle(titleOverride, caption);
    // Même prédicat que `publishYouTubeShort` (push par le Worker si MEDIA_PUSH_SECRET est posé).
    delivery = youtubeDelivery(mediaWorkerPushConfig() !== null);
    // Programmation NATIVE (§38) : envoi anticipé (job lancé à la programmation) d'une vidéo publique →
    // privée avec publishAt = heure prévue, c'est YouTube qui la publiera. Job « à l'heure » (ancien
    // chemin, post à moins de 15 min) ou envoi anticipé arrivé trop tard → publication directe.
    const privacy = youtubePrivacyFromOptions(target.platformOptions);
    const plannedOnYouTube = uploadAsScheduled(privacy, target.scheduledAt, new Date()) ? target.scheduledAt : null;
    const known = trace?.kind === "youtube" ? trace : null;
    // Date réellement donnée à YouTube : celle de la session reprise, sinon celle d'aujourd'hui.
    let scheduledOnYouTube = known ? (known.publishAt ? new Date(known.publishAt) : null) : plannedOnYouTube;
    const result = await publishYouTubeShort({
      accessToken: refreshed.access_token,
      storageKey: media.storageKey,
      videoSizeBytes: media.sizeBytes,
      title,
      description: caption,
      audioLanguage: target.socialAccount.videoLanguage,
      contentType: media.mimeType,
      privacyStatus: privacy,
      publishAt: plannedOnYouTube ?? undefined,
      session: {
        existing: known?.session ?? null,
        save: async (session) => {
          scheduledOnYouTube = plannedOnYouTube;
          await savePublishTrace(postTargetId, {
            kind: "youtube",
            session,
            startedAt: new Date().toISOString(),
            publishAt: plannedOnYouTube?.toISOString() ?? null,
          });
        },
        beforeSend: refuseIfLate,
      },
    });

    if (scheduledOnYouTube) {
      const publishAt: Date = scheduledOnYouTube;
      const kept = await recordDelivery(postTargetId, {
        status: "PLATFORM_SCHEDULED",
        platformPostId: result.platformPostId,
        platformPostUrl: result.platformPostUrl,
      });
      if (!kept) {
        // Post supprimé pendant l'envoi : sans cible, plus personne ne pourrait annuler cette vidéo, et
        // YouTube la rendrait publique à l'heure prévue.
        await bestEffort(`vidéo YouTube ${result.platformPostId} orpheline, à supprimer dans YouTube Studio`, () =>
          deleteYouTubeVideo(refreshed.access_token, result.platformPostId)
        );
        return;
      }
      await bestEffort(`journal impossible (target ${postTargetId})`, () =>
        db.activityLog.create({
          data: {
            userId: target.post.userId,
            entityType: "PostTarget",
            entityId: postTargetId,
            action: "youtube_scheduled",
            detail: { postId: target.postId, videoId: result.platformPostId, publishAt: publishAt.toISOString(), delivery },
          },
        })
      );
      // Vérification de la publication 1 min après l'heure prévue (la réconciliation sert de filet).
      await enqueueYouTubeConfirmation(postTargetId, result.platformPostId, new Date(publishAt.getTime() + CONFIRM_DELAY_MS)).catch(
        (err) => console.error(`[publish-job] vérification de la publication YouTube non programmée (target ${postTargetId})`, err)
      );
      // Miniature : posée dès que YouTube a traité la vidéo, donc bien avant sa publication.
      if (target.coverMediaAssetId || target.thumbnailStatus === "PENDING") {
        await scheduleThumbnailAfterUpload(postTargetId);
      }
      return; // la publication et ses suites seront constatées à l'heure prévue
    }

    await recordDelivery(postTargetId, {
      status: "PUBLISHED",
      platformPostId: result.platformPostId,
      platformPostUrl: result.platformPostUrl,
      publishedAt: new Date(),
    });

    // Miniature personnalisée (§37) : posée dès que YouTube a fini de traiter la vidéo (avant, il la
    // refuse en 403), APRÈS avoir marqué la vidéo publiée. Ne lève jamais : un échec ne touche ni la
    // vidéo ni ce job.
    if (target.coverMediaAssetId || target.thumbnailStatus === "PENDING") {
      thumbnail = (await scheduleThumbnailAfterUpload(postTargetId)).status;
    }
  } else if (target.platform === "FACEBOOK") {
    // Page Facebook (§40) : jeton de Page (sans expiration), fichiers téléchargés par Facebook à leur URL
    // publique (Worker Cloudflare). Vidéos : avancement noté à chaque étape, jamais de republication.
    const pageId = target.socialAccount.platformAccountId;
    delivery = mediaUrlDelivery(mediaWorkerEnabled());
    // Photos et vidéo classique sont publiées en UN appel, que Facebook ne permet pas de vérifier après
    // coup : trace avant, effacée sur un refus net. Sans réponse claire, l'utilisateur vérifie.
    if (trace && !fbProgress) throw new UnverifiedPublishError("publication Facebook interrompue avant sa réponse", false);
    let sending = false;
    const markSending = async () => {
      refuseIfLate();
      await savePublishTrace(postTargetId, { kind: "facebook", startedAt: new Date().toISOString() });
      sending = true;
    };
    const publishOnce = async <T,>(call: () => Promise<T>): Promise<T> => {
      try {
        return await call();
      } catch (err) {
        if (!sending) throw err;
        if (!isClearRefusal(err)) throw new UnverifiedPublishError(err instanceof Error ? err.message : String(err), false);
        await savePublishTrace(postTargetId, null);
        throw err;
      }
    };
    let objectId: string;
    if (target.contentType === "FACEBOOK_REEL" || target.contentType === "FACEBOOK_VIDEO") {
      const isReel = target.contentType === "FACEBOOK_REEL";
      const fileUrl = getPublicMediaUrl(orderedMedia[0].storageKey);
      objectId = await deliverFacebookVideo({
        existing: readFacebookProgress(target.platformOptions),
        start: () => {
          refuseIfLate();
          if (isReel) return startFacebookReel(pageId, accessToken);
          return publishOnce(async () => {
            await markSending();
            return publishFacebookVideoFromUrl(pageId, accessToken, fileUrl, caption);
          });
        },
        ...(isReel
          ? {
              upload: (videoId: string) => uploadFacebookReelFromUrl(videoId, accessToken, fileUrl),
              finish: (videoId: string) => {
                refuseIfLate();
                return whileInDoubt(() => finishFacebookReel(pageId, accessToken, videoId, caption), isClearRefusal);
              },
              alreadyPublishing: (videoId: string) => whileInDoubt(() => facebookReelPublishRequested(videoId, accessToken)),
            }
          : {}),
        save: async (progress) => {
          try {
            await db.postTarget.update({
              where: { id: postTargetId },
              // L'identifiant de la vidéo prend le relais de la trace.
              data: { platformOptions: withFacebookProgress(target.platformOptions, progress) as Prisma.InputJsonObject, publishTrace: Prisma.DbNull },
            });
          } catch (err) {
            // Vidéo classique déjà acceptée par Facebook mais identifiant perdu : plus rien à suivre.
            if (sending) throw new UnverifiedPublishError(err instanceof Error ? err.message : String(err), false);
            throw err;
          }
        },
        // Publication demandée : seul le refus de la vidéo par Facebook est un échec sûr.
        waitUntilPublished: (videoId) =>
          whileInDoubt(
            () => waitForFacebookVideo(videoId, accessToken, isReel ? "reel" : "video"),
            (err) => err instanceof FacebookPublishFailedError || err instanceof FacebookStillProcessingError
          ),
      });
    } else {
      const imageUrls = await Promise.all(
        orderedMedia.map(async (m) => getPublicMediaUrl(await ensureJpegVersion(m.storageKey, m.mimeType)))
      );
      if (target.contentType === "FACEBOOK_PHOTO") {
        const photo = await publishOnce(async () => {
          await markSending();
          return publishFacebookPhoto(pageId, accessToken, imageUrls[0], caption);
        });
        objectId = photo.postId ?? photo.photoId;
      } else {
        objectId = await publishOnce(() => publishFacebookPhotos(pageId, accessToken, imageUrls, caption, markSending));
      }
    }
    // Lien public : demandé à Facebook ; à défaut, adresse construite (la publication est faite, un lien
    // illisible ne doit jamais la faire passer pour un échec).
    const permalink = await fetchFacebookPermalink(objectId, accessToken).catch(() => null);
    await recordDelivery(postTargetId, {
      status: "PUBLISHED",
      platformPostId: objectId,
      platformPostUrl:
        permalink ??
        (target.contentType === "FACEBOOK_REEL" ? `https://www.facebook.com/reel/${objectId}` : `https://www.facebook.com/${objectId}`),
      publishedAt: new Date(),
    });
  } else {
    // TikTok (vidéo ou photo) : seul le mode brouillon (inbox) est supporté tant que l'app n'est pas
    // auditée. Un retry ne renvoie JAMAIS un média que TikTok détient déjà (publish_id persisté) : il
    // reprend seulement l'attente de livraison (CLAUDE.md §27, doublons du 30/09/2026).
    const isVideo = target.contentType !== "TIKTOK_PHOTO";
    delivery = isVideo ? tiktokVideoDelivery(mediaWorkerEnabled()) : mediaUrlDelivery(mediaWorkerEnabled());
    let receivedBytes: number | undefined;
    await deliverTikTokDraft({
      existingPublishId: target.tiktokPublishId,
      start: async () => {
        refuseIfLate();
        if (isVideo) {
          // Worker Cloudflare actif : TikTok vient chercher la vidéo (§36), sinon envoi par morceaux depuis Render.
          return mediaWorkerEnabled()
            ? startTikTokDraftVideoFromUrl(accessToken, getPublicMediaUrl(orderedMedia[0].storageKey))
            : startTikTokDraftVideo(accessToken, orderedMedia[0].storageKey, orderedMedia[0].sizeBytes, orderedMedia[0].mimeType);
        }
        // TikTok refuse le PNG : copie JPEG, comme pour Instagram. Une image à la fois (jusqu'à 35, 512 Mo de RAM).
        const urls: string[] = [];
        for (const m of orderedMedia) urls.push(getPublicMediaUrl(await ensureJpegVersion(m.storageKey, m.mimeType)));
        return startTikTokDraftPhoto(accessToken, urls);
      },
      savePublishId: async (publishId) => {
        try {
          await db.postTarget.update({
            where: { id: postTargetId },
            data: { tiktokPublishId: publishId, tiktokUploadedAt: publishId ? new Date() : null },
          });
        } catch (err) {
          // Brouillon chez TikTok mais identifiant perdu : plus rien à suivre, et surtout pas de second envoi.
          if (publishId) throw new UnverifiedPublishError(err instanceof Error ? err.message : String(err), false);
          throw err;
        }
      },
      waitForInbox: async (publishId) => {
        ({ uploadedBytes: receivedBytes } = await waitForTikTokInbox(accessToken, publishId));
      },
    });

    await db.postTarget.update({
      where: { id: postTargetId },
      data: { status: "SENT_TO_INBOX", publishedAt: new Date(), ...NOTHING_PENDING },
    });
    if (isVideo) {
      const reception = tiktokReception(receivedBytes, orderedMedia[0].sizeBytes);
      if (reception.complete === false) {
        console.error(`[publish-job] TikTok n'a reçu que ${receivedBytes}/${orderedMedia[0].sizeBytes} octets (target ${postTargetId})`);
      }
      await afterTargetDelivered(target, caption, { tiktokReception: reception, delivery });
      return;
    }
  }

  await afterTargetDelivered(target, caption, {
    delivery,
    ...(cover ? { cover } : {}),
    ...(thumbnail ? { thumbnail } : {}),
  });
}

/**
 * Note l'échec d'une cible. Renvoie false, sans rien écrire, si elle n'est plus en cours : déjà en ligne
 * (l'erreur est arrivée après la publication), déjà conclue ou supprimée — la remettre en cours la ferait
 * republier. `from` : la vérification des vidéos programmées chez YouTube part de PLATFORM_SCHEDULED.
 */
export async function markFailure(
  postTargetId: string,
  idempotencyKey: string,
  isTerminal: boolean,
  code: string,
  message: string,
  rawError: string,
  from: PostTargetStatus[] = ["PENDING", "PROCESSING"]
): Promise<boolean> {
  const updated = await db.postTarget.updateMany({
    where: { id: postTargetId, status: { in: from } },
    data: { status: isTerminal ? "FAILED" : "PROCESSING", errorCode: code, errorMessage: message },
  });
  if (updated.count === 0) {
    console.error(`[publish-job] erreur sans effet sur la cible ${postTargetId}, déjà résolue (${code}) : ${rawError}`);
    return false;
  }
  await db.publishJob.update({
    where: { idempotencyKey },
    data: { attempt: { increment: 1 }, lastError: message, state: isTerminal ? "FAILED" : "ACTIVE" },
  }).catch(() => {}); // le PublishJob peut avoir été supprimé entre-temps (annulation) — sans conséquence.

  if (isTerminal) {
    const target = await db.postTarget.findUnique({ where: { id: postTargetId }, include: { post: true, socialAccount: true } });
    if (!target) return true;
    await bestEffort(`statut du post ${target.postId} non recalculé`, () => recomputePostStatus(target.postId));
    // Règle d'ingénierie n°4 : un problème de token/bannissement met le compte en pause
    // jusqu'à reconnexion manuelle — jamais de retry silencieux sur un compte cassé.
    if (needsReauth(code)) {
      await bestEffort(`compte non marqué à reconnecter (target ${postTargetId})`, () =>
        db.socialAccount.update({ where: { id: target.socialAccountId }, data: { status: "NEEDS_REAUTH" } })
      );
    }
    await bestEffort(`journal impossible (target ${postTargetId})`, () =>
      db.activityLog.create({
        data: {
          userId: target.post.userId,
          entityType: "PostTarget",
          entityId: postTargetId,
          action: `${target.platform.toLowerCase()}_publish_failed`,
          // Règle d'ingénierie §6.9 : on journalise l'erreur API BRUTE (code/subcode/fbtrace Meta),
          // indispensable pour diagnostiquer un 1er run réel ; l'UI n'affiche que `message` (FR).
          detail: { code, message, rawError, postId: target.postId },
        },
      })
    );
    // P3-6a : lien direct vers le post pour corriger depuis la notif.
    const excerpt = captionExcerpt(target.captionOverride ?? target.post.caption, 60);
    await bestEffort("notification d'échec impossible", () =>
      notifyTelegram(
        `⚠️ Publication échouée (${accountLine(target.platform, target.socialAccount)})\n` +
          `${excerpt ? `« ${excerpt} »\n` : ""}${message}\n\n${appUrl()}/composer/${target.postId}`,
        { userId: target.post.userId }
      )
    );
  } else {
    // Échec transitoire (retry en cours) : pas d'ActivityLog utilisateur, mais on trace côté serveur
    // pour ne pas perdre la cause des tentatives intermédiaires.
    console.error(`[publish-job] échec transitoire ${code} sur target ${postTargetId} : ${rawError}`);
  }
  return true;
}

/** Cibles en cours dans CE process : pg-boss relance un job trop long alors que le premier tourne encore. */
const running = new Set<string>();

export async function handlePublishBatch(
  jobs: JobWithMetadata<PublishJobData>[]
): Promise<JobResult[]> {
  const job = jobs[0];
  const { postTargetId, idempotencyKey } = job.data;
  const isLastAttempt = job.retryCount >= job.retryLimit;
  if (running.has(postTargetId)) return [{ id: job.id, status: "failed" }];

  running.add(postTargetId);
  try {
    // Un PublishJob déjà conclu en échec (réconciliation) le reste : cette relance ne fera rien.
    const setState = (state: "ACTIVE" | "COMPLETED") =>
      db.publishJob.updateMany({ where: { idempotencyKey, state: { not: "FAILED" } }, data: { state } }).catch(() => {});
    await setState("ACTIVE");
    await processTarget(postTargetId, idempotencyKey);
    await setState("COMPLETED");
    return [{ id: job.id, status: "completed" }];
  } catch (err) {
    const rawError = err instanceof Error ? err.message : String(err);
    const target = await db.postTarget.findUnique({ where: { id: postTargetId } });
    const classified = classifyPublishError(target?.platform, err, isLastAttempt);

    // Brouillon TikTok transmis mais pas encore confirmé à la dernière tentative : ce n'est PAS un échec
    // (TikTok peut encore le livrer) — la cible reste en cours et la réconciliation reprend la
    // vérification du même publish_id toutes les 5 min, jusqu'à 2 h (CLAUDE.md §27).
    if (classified.code === "tt_processing" && isLastAttempt) {
      await db.postTarget.updateMany({
        where: { id: postTargetId, status: "PROCESSING" },
        data: {
          errorCode: "tt_processing",
          errorMessage: "TikTok n'a pas encore confirmé le brouillon — vérification automatique toutes les 5 min (jusqu'à 2 h).",
        },
      });
      await db.publishJob
        .update({ where: { idempotencyKey }, data: { attempt: { increment: 1 }, lastError: rawError } })
        .catch(() => {});
      console.error(`[publish-job] brouillon TikTok non confirmé, relais à la réconciliation (target ${postTargetId}) : ${rawError}`);
      return [{ id: job.id, status: "failed" }];
    }

    const isTerminal = classified.errorClass !== "transient" || isLastAttempt;
    const noted = await markFailure(postTargetId, idempotencyKey, isTerminal, classified.code, classified.message, rawError);
    if (!noted) return [{ id: job.id, status: "completed" }];

    return [{ id: job.id, status: isTerminal ? "deadletter" : "failed" }];
  } finally {
    running.delete(postTargetId);
  }
}
