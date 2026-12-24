import "server-only";
import * as z from "zod";
import { fromZonedTime } from "date-fns-tz";
import type { Platform, PostTargetStatus } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { schedulePost, unschedulePost, reschedulePost } from "@/lib/scheduler";
import { checkInstagramCarouselCompatibility, checkTikTokPhotoCompatibility } from "@/lib/media-validation";
import {
  collaboratorsFromOptions,
  normalizeInstagramCollaborators,
  validateInstagramCollaborators,
} from "@/lib/instagram-collaborators";
import { coverTimeFromOptions } from "@/lib/instagram-cover";
import {
  INSTAGRAM_TRIAL_COLLABORATORS_ERROR,
  INSTAGRAM_TRIAL_REEL_ONLY_ERROR,
  INSTAGRAM_TRIAL_STRATEGIES,
  trialFromOptions,
  type InstagramTrialStrategy,
} from "@/lib/instagram-trial";
import {
  computeFacebookContentType,
  computeInstagramContentType,
  computeTikTokContentType,
  computeYouTubeContentType,
  FACEBOOK_PHOTOS_MAX,
} from "@/lib/content-type";
import { SHORTS_THUMBNAIL_DISABLED_MESSAGE, thumbnailApiAllowed } from "@/lib/youtube-thumbnail";
import { buildTikTokOptions, TIKTOK_DRAFT_TIMINGS, tiktokDraftTimingFromOptions, type TikTokDraftTiming } from "@/lib/tiktok-options";
import { ACCOUNT_PLATFORMS, platformName, resolveAccount, type AccountPlatform } from "@/lib/social-accounts";
import {
  buildYouTubeOptions,
  YOUTUBE_PRIVACY_STATUSES,
  youtubePrivacyFromOptions,
  youtubeTitleFromOptions,
  type YouTubePrivacyStatus,
} from "@/lib/youtube-options";

/**
 * Logique métier des posts, SCOPÉE PAR userId (règle d'ingénierie n°10) — partagée par les server
 * actions du composer (src/lib/actions/posts.ts, userId = session) et le connecteur Claude/MCP
 * (src/lib/mcp/, userId = jeton OAuth). Volontairement HORS fichier « use server » : une fonction
 * exportée d'un fichier « use server » devient appelable depuis le navigateur avec n'importe quel
 * userId. Ne fait aucun revalidatePath (à la charge de l'appelant web).
 */

/** Déjà en ligne, ou déposé chez TikTok : terminé, à garder pour l'historique. */
const SERVED_STATUSES: PostTargetStatus[] = ["PUBLISHED", "SENT_TO_INBOX"];
/** Cibles qu'un enregistrement de brouillon ne supprime ni ne recrée : terminées, en cours d'envoi, ou déjà
 * chez YouTube avec une date (la vidéo sortira quoi qu'il arrive en base). */
export const LOCKED_STATUSES: PostTargetStatus[] = [...SERVED_STATUSES, "PROCESSING", "PLATFORM_SCHEDULED"];

export function sendingInProgressMessage(platform: string): string {
  return `Envoi en cours vers ${platformName(platform)} : réessayez dans quelques minutes.`;
}

/** Un média pas prêt a encore un type provisoire : le post serait classé « photo » et raté à l'heure dite. */
function mediaNotReadyError(media: ReadonlyArray<{ status: string; importError: string | null }>): string | null {
  const blocked = media.find((m) => m.status !== "READY");
  if (!blocked) return null;
  return blocked.status === "FAILED"
    ? `Média inutilisable, import en échec : ${(blocked.importError ?? "raison inconnue").replace(/\.$/, "")}. Importez-le à nouveau.`
    : "Média pas encore prêt, import en cours : réessayez quand il est terminé.";
}

/**
 * Plus rien à publier sur ce post : il redevient une publication terminée, au lieu de rester un brouillon
 * que rien ne peut plus faire partir. L'horaire, vidé par l'annulation, est repris des cibles : le calendrier
 * range les posts par `Post.scheduledAt`. Retourne false (et n'écrit rien) s'il reste une cible à traiter.
 */
export async function closeFullyPublishedPost(postId: string): Promise<boolean> {
  const targets = await db.postTarget.findMany({
    where: { postId },
    select: { status: true, scheduledAt: true, publishedAt: true },
  });
  if (targets.length === 0 || targets.some((t) => !SERVED_STATUSES.includes(t.status))) return false;
  const times = targets.flatMap((t) => t.scheduledAt ?? t.publishedAt ?? []).map((d) => d.getTime());
  await db.post.update({
    where: { id: postId },
    data: { status: "PUBLISHED", ...(times.length > 0 ? { scheduledAt: new Date(Math.min(...times)) } : {}) },
  });
  return true;
}

const SavePostSchema = z.object({
  postId: z.string().nullish(),
  caption: z.string().max(2200, { error: "2200 caractères maximum." }),
  hashtags: z.array(z.string()).default([]),
  mediaAssetIds: z.array(z.string()).min(1, { error: "Sélectionnez au moins un média." }),
  targetInstagram: z.boolean().default(false),
  targetInstagramStory: z.boolean().default(false),
  targetTiktok: z.boolean().default(false),
  targetYoutube: z.boolean().default(false),
  // Page Facebook (§40) : Reel, vidéo, photo ou plusieurs photos selon les médias.
  // Facultatif (absent = non) : les appelants d'avant Facebook n'ont pas à le connaître.
  targetFacebook: z.boolean().optional(),
  // Titre YouTube saisi (contrat partagé { title?: string }). Trimé, ≤ 100 car. ; vide/absent →
  // le worker reconstruit le repli (1re ligne de légende), jamais stocké ici.
  youtubeTitle: z
    .string()
    .trim()
    .max(100, { error: "Le titre YouTube ne peut pas dépasser 100 caractères." })
    .nullish(),
  // Reel Instagram : frame de couverture en ms (thumb_offset). Ignoré hors REEL.
  instagramCoverTimeMs: z.number().int().min(0).nullish(),
  // Pseudos Instagram invités en collaboration (≤ 3, validés plus bas). Ignoré pour une Story (§28).
  instagramCollaborators: z.array(z.string().max(64)).max(10).nullish(),
  // Réel d'essai Instagram (§34) : stratégie Meta, Reel uniquement et sans collaborateurs (validé plus bas).
  instagramTrial: z.enum(INSTAGRAM_TRIAL_STRATEGIES).nullish(),
  // Miniature YouTube et couverture de Reel (§37) : une IMAGE de la médiathèque. Trois états :
  // absent (undefined) = on garde celle déjà choisie sur ce brouillon (le composer web ne connaît pas
  // ces champs : une réédition ne doit pas l'effacer) ; null = on la retire ; un id = on la pose.
  youtubeThumbnailMediaId: z.string().min(1).nullish(),
  instagramCoverMediaId: z.string().min(1).nullish(),
  // Visibilité YouTube (§37) : même règle des trois états ; défaut public.
  youtubePrivacy: z.enum(YOUTUBE_PRIVACY_STATUSES).nullish(),
  // Dépôt du brouillon TikTok (§41) : « scheduled » = à l'heure prévue (défaut), « now » = dès la
  // programmation. Mêmes trois états : absent = on garde le choix du brouillon, null = défaut.
  tiktokDraftTiming: z.enum(TIKTOK_DRAFT_TIMINGS).nullish(),
  // Plusieurs comptes par réseau (§44). Compte de chaque cible, par identifiant (composer) ; trois états
  // par réseau : absent = garder celui du brouillon (sinon le principal), null = le principal, un id = celui-là.
  accountIds: z
    .object({
      INSTAGRAM: z.string().min(1).nullish(),
      TIKTOK: z.string().min(1).nullish(),
      YOUTUBE: z.string().min(1).nullish(),
      FACEBOOK: z.string().min(1).nullish(),
    })
    .partial()
    .nullish(),
  // Même choix par NOM pour tous les réseaux cochés (connecteur : « clips », « @pseudo ») ; null = principal.
  accountRef: z.string().trim().min(1).max(80).nullish(),
});

export type SavePostInput = z.infer<typeof SavePostSchema>;

export type SavePostResult = { error?: string; postId?: string };

export async function saveDraftForUser(userId: string, input: SavePostInput): Promise<SavePostResult> {

  const parsed = SavePostSchema.safeParse(input);
  if (!parsed.success) {
    return { error: z.flattenError(parsed.error).fieldErrors.caption?.[0] ?? "Formulaire invalide." };
  }
  const data = parsed.data;

  const existingPost = data.postId
    ? await db.post.findUnique({ where: { id: data.postId }, include: { postTargets: true } })
    : null;
  if (data.postId && (!existingPost || existingPost.userId !== userId)) {
    return { error: "Post introuvable." };
  }
  if (existingPost?.status === "PUBLISHED") {
    return { error: "Ce post est déjà publié : il ne se modifie plus. Créez un nouveau post." };
  }
  if (existingPost && existingPost.status !== "DRAFT") {
    return { error: "Annulez d'abord la programmation avant de modifier ce post." };
  }
  // Ce que le brouillon avait déjà (cibles recréées plus bas) sert quand un champ est absent (§37, §44).
  const lockedTargets = existingPost?.postTargets.filter((t) => LOCKED_STATUSES.includes(t.status)) ?? [];
  const previousTargets = existingPost?.postTargets.filter((t) => !LOCKED_STATUSES.includes(t.status)) ?? [];
  const previous = (platform: Platform) => previousTargets.find((t) => t.platform === platform);

  // Rien de coché est accepté s'il y a déjà une publication : c'est « retirer ce qui reste à publier ».
  if (!data.targetInstagram && !data.targetTiktok && !data.targetYoutube && !data.targetFacebook && lockedTargets.length === 0) {
    return { error: "Choisissez au moins une plateforme." };
  }

  const mediaAssets = await db.mediaAsset.findMany({ where: { id: { in: data.mediaAssetIds } } });
  if (mediaAssets.length !== data.mediaAssetIds.length || mediaAssets.some((m) => m.userId !== userId)) {
    return { error: "Média introuvable." };
  }
  const notReady = mediaNotReadyError(mediaAssets);
  if (notReady) return { error: notReady };
  // Conserve l'ordre choisi par l'utilisateur (findMany ne garantit pas l'ordre de la clause `in`).
  const orderedMedia = data.mediaAssetIds.map((id) => mediaAssets.find((m) => m.id === id)!);
  const mediaMeta = orderedMedia.map((m) => ({ isVideo: m.mimeType.startsWith("video/") }));

  const igContentType = data.targetInstagram
    ? computeInstagramContentType(orderedMedia.length, mediaMeta[0].isVideo, data.targetInstagramStory)
    : null;
  if (igContentType === "CAROUSEL") {
    const issues = checkInstagramCarouselCompatibility(orderedMedia.length);
    if (issues.length > 0) return { error: issues[0].message };
  }
  if (igContentType === "STORY" && orderedMedia.length > 1) {
    return { error: "Une Story ne peut contenir qu'un seul média." };
  }

  const tiktokContentType = data.targetTiktok ? computeTikTokContentType(mediaMeta) : null;
  if (data.targetTiktok && tiktokContentType === null) {
    return { error: "TikTok ne supporte pas cette combinaison de médias (une vidéo seule, ou une/plusieurs photos)." };
  }
  if (tiktokContentType === "TIKTOK_PHOTO") {
    const issues = checkTikTokPhotoCompatibility(orderedMedia.length);
    if (issues.length > 0) return { error: issues[0].message };
  }

  const youtubeContentType = data.targetYoutube ? computeYouTubeContentType(mediaMeta) : null;
  if (data.targetYoutube && youtubeContentType === null) {
    return { error: "YouTube Shorts : sélectionnez une seule vidéo." };
  }

  const facebookContentType = data.targetFacebook
    ? computeFacebookContentType(
        orderedMedia.map((m) => ({
          isVideo: m.mimeType.startsWith("video/"),
          width: m.width,
          height: m.height,
          durationSec: m.durationSec,
        }))
      )
    : null;
  if (data.targetFacebook && facebookContentType === null) {
    return { error: `Facebook : une vidéo seule, ou de 1 à ${FACEBOOK_PHOTOS_MAX} photos (pas de mélange vidéo + photos).` };
  }

  // Compte de chaque réseau coché (§44) : plusieurs comptes possibles par réseau, le principal par défaut.
  const accounts = await db.socialAccount.findMany({ where: { userId: userId } });
  const pickAccount = (platform: AccountPlatform) => {
    const resolved = resolveAccount(accounts, platform, {
      accountId: data.accountIds?.[platform],
      accountRef: data.accountRef,
      // Déjà publié sur un compte : sans précision c'est de CELUI-LÀ qu'on parle, pas du principal (sinon
      // une simple retouche ferait partir le post sur une autre chaîne).
      previousAccountId: (previous(platform) ?? lockedTargets.find((t) => t.platform === platform))?.socialAccountId,
    });
    return "error" in resolved ? { error: resolved.error } : { account: resolved.account };
  };
  const picks = {
    INSTAGRAM: data.targetInstagram ? pickAccount("INSTAGRAM") : null,
    TIKTOK: data.targetTiktok ? pickAccount("TIKTOK") : null,
    YOUTUBE: data.targetYoutube ? pickAccount("YOUTUBE") : null,
    FACEBOOK: data.targetFacebook ? pickAccount("FACEBOOK") : null,
  };
  for (const pick of Object.values(picks)) {
    if (pick && "error" in pick) return { error: pick.error };
  }
  const accountOf = (platform: AccountPlatform) => {
    const pick = picks[platform];
    return pick && "account" in pick ? pick.account : undefined;
  };
  const instagramAccount = accountOf("INSTAGRAM");
  const tiktokAccount = accountOf("TIKTOK");
  const youtubeAccount = accountOf("YOUTUBE");
  const facebookAccount = accountOf("FACEBOOK");

  // Collaborateurs Instagram (§28) : uniquement Post/Reel/Carrousel — une Story n'en accepte pas.
  const igCollaborators =
    igContentType && igContentType !== "STORY"
      ? normalizeInstagramCollaborators(data.instagramCollaborators ?? [])
      : [];
  const collaboratorsError = validateInstagramCollaborators(igCollaborators, instagramAccount?.username);
  if (collaboratorsError) return { error: collaboratorsError };

  // Réel d'essai (§34) : uniquement un Reel, et jamais avec des collaborateurs (règle Instagram).
  const igTrial = data.instagramTrial ?? null;
  if (igTrial && igContentType !== "REEL") return { error: INSTAGRAM_TRIAL_REEL_ONLY_ERROR };
  if (igTrial && igCollaborators.length > 0) return { error: INSTAGRAM_TRIAL_COLLABORATORS_ERROR };

  if (data.youtubeThumbnailMediaId && !data.targetYoutube) {
    return { error: "Une miniature YouTube demande de cocher YouTube." };
  }
  // Shorts : miniature par l'API coupée (§37, 14/10/2026) — refus explicite, et une ancienne demande
  // gardée sur le brouillon est oubliée (elle ne serait jamais affichée).
  const youtubeThumbnailsUsable = !youtubeContentType || thumbnailApiAllowed(youtubeContentType);
  if (data.youtubeThumbnailMediaId && !youtubeThumbnailsUsable) {
    return { error: SHORTS_THUMBNAIL_DISABLED_MESSAGE };
  }
  const youtubeThumbnailId = !youtubeThumbnailsUsable
    ? null
    : data.youtubeThumbnailMediaId === undefined
      ? (previous("YOUTUBE")?.coverMediaAssetId ?? null)
      : data.youtubeThumbnailMediaId;
  const tiktokDraftTiming: TikTokDraftTiming =
    data.tiktokDraftTiming === undefined
      ? tiktokDraftTimingFromOptions(previous("TIKTOK")?.platformOptions)
      : (data.tiktokDraftTiming ?? "scheduled");
  const youtubePrivacy: YouTubePrivacyStatus =
    data.youtubePrivacy === undefined
      ? youtubePrivacyFromOptions(previous("YOUTUBE")?.platformOptions)
      : (data.youtubePrivacy ?? "public");
  // Une couverture n'a de sens que pour un Reel : on l'ignore (sans erreur) si le post n'en est plus un,
  // sauf demande explicite qu'on refuse pour ne pas laisser croire qu'elle sera utilisée.
  if (data.instagramCoverMediaId && igContentType !== "REEL") {
    return { error: "La couverture Instagram ne s'applique qu'à un Reel (une seule vidéo, hors Story)." };
  }
  const instagramCoverId =
    igContentType !== "REEL"
      ? null
      : data.instagramCoverMediaId === undefined
        ? (previous("INSTAGRAM")?.coverMediaAssetId ?? null)
        : data.instagramCoverMediaId;
  const imageIds = [...new Set([youtubeThumbnailId, instagramCoverId].filter((id): id is string => Boolean(id)))];
  if (imageIds.length > 0) {
    const images = await db.mediaAsset.findMany({ where: { id: { in: imageIds }, userId } });
    for (const id of imageIds) {
      const image = images.find((m) => m.id === id);
      if (!image) return { error: "Image de miniature ou de couverture introuvable dans la médiathèque." };
      if (image.status !== "READY") return { error: "L'image de miniature ou de couverture n'est pas encore prête." };
      if (!image.mimeType.startsWith("image/")) return { error: "La miniature ou la couverture doit être une image (JPEG de préférence)." };
    }
  }

  // ANTI-DOUBLE-PUBLICATION (P1-2) : un COMPTE qui a déjà une cible verrouillée sur ce post est « déjà
  // servi » : cette cible n'est ni supprimée (historique) ni recréée (republication), même si la case est
  // encore cochée. Par compte et non par réseau : publié sur la chaîne principale, le post peut encore
  // partir sur la chaîne de clips. Cas atteignable : un post partiellement publié repassé en brouillon.
  const isServed = (platform: AccountPlatform) =>
    lockedTargets.some((t) => t.platform === platform && t.socialAccountId === accountOf(platform)?.id);
  if (data.youtubeThumbnailMediaId && isServed("YOUTUBE")) {
    return { error: "La vidéo YouTube de ce post est déjà chez YouTube : utilisez set_youtube_thumbnail pour changer sa miniature." };
  }

  const checked = ACCOUNT_PLATFORMS.filter((platform) => picks[platform]);
  if (existingPost && lockedTargets.length > 0 && checked.every(isServed)) {
    // Plus rien à publier : on retire ce qui restait en attente, sans réécrire la légende ni les médias, qui
    // sont ceux du contenu déjà en ligne.
    await db.postTarget.deleteMany({ where: { postId: existingPost.id, status: { notIn: LOCKED_STATUSES } } });
    await closeFullyPublishedPost(existingPost.id);
    return { postId: existingPost.id };
  }

  const post = await db.$transaction(async (tx) => {
    const savedPost = existingPost
      ? await tx.post.update({
          where: { id: existingPost.id },
          data: { caption: data.caption, hashtags: data.hashtags },
        })
      : await tx.post.create({
          data: {
            userId: userId,
            caption: data.caption,
            hashtags: data.hashtags,
            status: "DRAFT",
          },
        });

    await tx.postMedia.deleteMany({ where: { postId: savedPost.id } });
    await tx.postMedia.createMany({
      data: orderedMedia.map((m, position) => ({ postId: savedPost.id, mediaAssetId: m.id, position })),
    });

    // Les cibles verrouillées sont conservées telles quelles (historique + anti-republication, cf. isServed).
    await tx.postTarget.deleteMany({ where: { postId: savedPost.id, status: { notIn: LOCKED_STATUSES } } });
    if (data.targetInstagram && instagramAccount && igContentType && !isServed("INSTAGRAM")) {
      await tx.postTarget.create({
        data: {
          postId: savedPost.id,
          socialAccountId: instagramAccount.id,
          platform: "INSTAGRAM",
          contentType: igContentType,
          publishMode: "AUTO",
          status: "PENDING",
          // Frame de couverture uniquement pertinente pour un Reel vidéo ; collaborateurs hors Story ;
          // réel d'essai sur un Reel seulement (validé plus haut).
          platformOptions: {
            ...(igContentType === "REEL" && data.instagramCoverTimeMs != null
              ? { coverTimeMs: Math.round(data.instagramCoverTimeMs) }
              : {}),
            ...(igCollaborators.length > 0 ? { collaborators: igCollaborators } : {}),
            ...(igTrial ? { trial: igTrial } : {}),
          },
          // Image de couverture du Reel (§37), envoyée en cover_url à la publication.
          coverMediaAssetId: instagramCoverId,
        },
      });
    }
    if (data.targetTiktok && tiktokAccount && tiktokContentType && !isServed("TIKTOK")) {
      await tx.postTarget.create({
        data: {
          postId: savedPost.id,
          socialAccountId: tiktokAccount.id,
          platform: "TIKTOK",
          contentType: tiktokContentType,
          publishMode: "TIKTOK_DRAFT",
          status: "PENDING",
          // Moment du dépôt dans la boîte de réception TikTok (§41) — écrit seulement s'il est immédiat.
          platformOptions: buildTikTokOptions(tiktokDraftTiming),
        },
      });
    }
    if (data.targetYoutube && youtubeAccount && youtubeContentType && !isServed("YOUTUBE")) {
      await tx.postTarget.create({
        data: {
          postId: savedPost.id,
          socialAccountId: youtubeAccount.id,
          platform: "YOUTUBE",
          contentType: youtubeContentType,
          // YouTube = publication DIRECTE (pas d'inbox), comme Instagram (CLAUDE.md §25).
          publishMode: "AUTO",
          status: "PENDING",
          // Titre explicite UNIQUEMENT s'il a été saisi (contrat partagé { title?: string }). Absent →
          // le worker reconstruit le repli (1re ligne de légende via youtubeTitleFallback) ; jamais
          // stocké ici. data.youtubeTitle est déjà trimé par zod (chaîne vide = falsy → pas de titre).
          // Visibilité écrite seulement si elle n'est pas « public » (§37).
          platformOptions: buildYouTubeOptions(data.youtubeTitle, youtubePrivacy),
          // Miniature personnalisée (§37) : posée juste après la mise en ligne de la vidéo.
          coverMediaAssetId: youtubeThumbnailId,
          thumbnailStatus: youtubeThumbnailId ? "PENDING" : null,
        },
      });
    }
    if (data.targetFacebook && facebookAccount && facebookContentType && !isServed("FACEBOOK")) {
      await tx.postTarget.create({
        data: {
          postId: savedPost.id,
          socialAccountId: facebookAccount.id,
          platform: "FACEBOOK",
          contentType: facebookContentType,
          // Publication DIRECTE et publique sur la Page, à l'heure prévue (§40).
          publishMode: "AUTO",
          status: "PENDING",
        },
      });
    }

    return savedPost;
  });

  return { postId: post.id };
}

/** Modification partielle d'un brouillon : absent = inchangé, null (ou false, []) = retirer, valeur = poser. */
export type DraftPatch = {
  /** Absent = nouveau brouillon. */
  postId?: string;
  caption?: string | null;
  hashtags?: string[] | null;
  mediaAssetIds?: string[];
  instagram?: boolean | null;
  instagramStory?: boolean | null;
  tiktok?: boolean | null;
  youtube?: boolean | null;
  facebook?: boolean | null;
  youtubeTitle?: string | null;
  instagramCoverTimeMs?: number | null;
  instagramCollaborators?: string[] | null;
  instagramTrial?: InstagramTrialStrategy | null;
} & Pick<SavePostInput, "youtubeThumbnailMediaId" | "instagramCoverMediaId" | "youtubePrivacy" | "tiktokDraftTiming" | "accountRef">;

/**
 * Enregistrement d'un brouillon par le connecteur, qui ne renvoie que ce qu'il change : le reste est repris du
 * brouillon (sinon corriger une faute effaçait les hashtags, le titre YouTube ou le réel d'essai). L'éditeur
 * web, lui, envoie toujours l'état complet : il appelle saveDraftForUser directement.
 */
export async function saveDraftPatchForUser(userId: string, patch: DraftPatch): Promise<SavePostResult> {
  const post = patch.postId
    ? await db.post.findFirst({
        where: { id: patch.postId, userId },
        include: { postMedia: { orderBy: { position: "asc" } }, postTargets: true },
      })
    : null;
  if (patch.postId && !post) return { error: "Post introuvable." };
  if (!post && patch.caption === undefined) return { error: "Indiquez une légende (vide si vous n'en voulez pas)." };
  const mediaAssetIds = patch.mediaAssetIds ?? post?.postMedia.map((pm) => pm.mediaAssetId) ?? [];
  if (mediaAssetIds.length === 0) return { error: "Sélectionnez au moins un média." };

  const keep = <T>(value: T | undefined, current: T): T => (value === undefined ? current : value);
  const open = (platform: Platform) =>
    post?.postTargets.find((t) => t.platform === platform && !LOCKED_STATUSES.includes(t.status));
  const instagram = open("INSTAGRAM");
  const story = Boolean(keep(patch.instagramStory, instagram?.contentType === "STORY" && keep(patch.instagram, true)));
  const targetInstagram = story || Boolean(keep(patch.instagram, Boolean(instagram)));
  // Réel d'essai repris seulement si le post va encore sur Instagram.
  const keptTrial = targetInstagram ? trialFromOptions(instagram?.platformOptions) : null;

  const result = await saveDraftForUser(userId, {
    postId: post?.id,
    caption: keep(patch.caption, post?.caption ?? "") ?? "",
    hashtags: keep(patch.hashtags, post?.hashtags ?? []) ?? [],
    mediaAssetIds,
    targetInstagram,
    targetInstagramStory: story,
    targetTiktok: Boolean(keep(patch.tiktok, Boolean(open("TIKTOK")))),
    targetYoutube: Boolean(keep(patch.youtube, Boolean(open("YOUTUBE")))),
    targetFacebook: Boolean(keep(patch.facebook, Boolean(open("FACEBOOK")))),
    youtubeTitle: keep(patch.youtubeTitle, youtubeTitleFromOptions(open("YOUTUBE")?.platformOptions)),
    instagramCoverTimeMs: keep(patch.instagramCoverTimeMs, coverTimeFromOptions(instagram?.platformOptions)),
    instagramCollaborators: keep(patch.instagramCollaborators, collaboratorsFromOptions(instagram?.platformOptions)),
    instagramTrial: keep(patch.instagramTrial, keptTrial),
    // Trois états déjà gérés par saveDraftForUser.
    instagramCoverMediaId: patch.instagramCoverMediaId,
    youtubeThumbnailMediaId: patch.youtubeThumbnailMediaId,
    youtubePrivacy: patch.youtubePrivacy,
    tiktokDraftTiming: patch.tiktokDraftTiming,
    accountRef: patch.accountRef,
  });
  // Un réel d'essai ne se perd jamais en silence (il partirait à tous les abonnés) : on refuse et on explique.
  if (result.error === INSTAGRAM_TRIAL_REEL_ONLY_ERROR && patch.instagramTrial === undefined) {
    return { error: `${result.error} Ce brouillon est prévu en réel d'essai : retirez l'essai pour changer de format.` };
  }
  return result;
}

/** `code` : pour que chaque interface indique son propre chemin (bouton de l'app, outil du connecteur). */
export type ServiceResult = { error?: string; code?: "already_scheduled" };

/** Charge un post s'il appartient à `userId` (sinon null), avec de quoi décider s'il peut partir ou changer. */
async function ownedPost(userId: string, postId: string) {
  return db.post.findFirst({
    where: { id: postId, userId },
    include: {
      postTargets: { select: { platform: true, status: true } },
      postMedia: { select: { mediaAsset: { select: { status: true, importError: true } } } },
    },
  });
}
type OwnedPost = NonNullable<Awaited<ReturnType<typeof ownedPost>>>;

/** Annuler ou déplacer un envoi déjà commencé ne l'arrête pas : le contenu sortirait quand même, puis en double. */
function sendingError(post: OwnedPost): string | null {
  const sending = post.postTargets.find((t) => t.status === "PROCESSING");
  return sending ? sendingInProgressMessage(sending.platform) : null;
}

const departureError = (post: OwnedPost) => sendingError(post) ?? mediaNotReadyError(post.postMedia.map((pm) => pm.mediaAsset));

const ALREADY_PUBLISHED_ERROR = "Ce post est déjà publié. Pour le publier à nouveau, créez un nouveau post.";

/**
 * Programme un brouillon (ou un post en échec) à une heure murale `scheduledAtLocal` (« yyyy-MM-ddTHH:mm »)
 * interprétée dans `timezone` — jamais le fuseau du serveur (UTC en production). Un post déjà programmé est
 * refusé : l'ancien envoi ne serait pas annulé et partirait aussi, à l'ancienne heure.
 */
export async function schedulePostForUser(
  userId: string,
  postId: string,
  scheduledAtLocal: string,
  timezone: string
): Promise<ServiceResult> {
  const post = await ownedPost(userId, postId);
  if (!post) return { error: "Post introuvable." };
  if (post.status === "SCHEDULED") {
    return { error: "Ce post est déjà programmé : modifiez son horaire au lieu de le programmer une seconde fois.", code: "already_scheduled" };
  }
  if (post.status === "PUBLISHED") return { error: ALREADY_PUBLISHED_ERROR };
  const blocked = departureError(post);
  if (blocked) return { error: blocked };
  const scheduledAt = fromZonedTime(scheduledAtLocal, timezone);
  if (Number.isNaN(scheduledAt.getTime())) return { error: "Date invalide." };
  return schedulePost(postId, scheduledAt, timezone);
}

/**
 * Publication immédiate d'un brouillon, ou de ce qui a échoué dans un post (cf. publishPostNowAction) : seules
 * les cibles pas encore servies partent. Un post programmé est refusé : son envoi prévu partirait en plus.
 */
export async function publishPostNowForUser(userId: string, postId: string, timezone: string): Promise<ServiceResult> {
  const post = await ownedPost(userId, postId);
  if (!post) return { error: "Post introuvable." };
  if (post.status === "SCHEDULED") {
    return { error: "Ce post est déjà programmé : annulez d'abord sa programmation, puis publiez-le.", code: "already_scheduled" };
  }
  if (post.status === "PUBLISHED") return { error: ALREADY_PUBLISHED_ERROR };
  const blocked = departureError(post);
  if (blocked) return { error: blocked };
  return schedulePost(postId, new Date(), timezone, undefined, { immediate: true });
}

/**
 * Repasse un post en brouillon. GARDE (P1-2) : jamais un post entièrement PUBLIÉ (double publication) ;
 * PARTIALLY_PUBLISHED / FAILED / SCHEDULED autorisés (les cibles déjà servies sont préservées).
 */
export async function unschedulePostForUser(userId: string, postId: string): Promise<ServiceResult> {
  const post = await ownedPost(userId, postId);
  if (!post) return { error: "Post introuvable." };
  if (post.status === "PUBLISHED") return { error: "Un post déjà publié ne peut pas repasser en brouillon." };
  const sending = sendingError(post);
  if (sending) return { error: sending };
  try {
    await unschedulePost(postId);
  } catch (err) {
    // Ex. vidéo programmée chez YouTube impossible à annuler (§38) : rien n'a été modifié.
    return { error: err instanceof Error ? err.message : "Annulation impossible." };
  }
  // Ex. la vidéo programmée chez YouTube était en fait déjà publique : il ne reste rien à corriger.
  await closeFullyPublishedPost(postId);
  return {};
}

/** Change l'horaire d'un post déjà programmé (cf. reschedulePost, décalages inter-cibles préservés). */
export async function reschedulePostForUser(
  userId: string,
  postId: string,
  scheduledAtLocal: string,
  timezone: string
): Promise<ServiceResult> {
  const post = await ownedPost(userId, postId);
  if (!post) return { error: "Post introuvable." };
  const blocked = departureError(post);
  if (blocked) return { error: blocked };
  const newBase = fromZonedTime(scheduledAtLocal, timezone);
  if (Number.isNaN(newBase.getTime())) return { error: "Date invalide." };
  return reschedulePost(postId, newBase, timezone);
}
