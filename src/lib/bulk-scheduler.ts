import "server-only";
import { principalAccount } from "@/lib/social-accounts";
import type { Platform } from "@/generated/prisma/client";
import { formatInTimeZone } from "date-fns-tz";
import { db } from "@/lib/db";
import { schedulePost, type TargetTimes } from "@/lib/scheduler";
import {
  getInstagramQuotaSnapshot,
  getTikTokDraftEventTimes,
  TIKTOK_MAX_PENDING_DRAFTS_24H,
} from "@/lib/quota";
import { maxCountInSlidingWindow, TIKTOK_WINDOW_MS } from "@/lib/tiktok-window";
import {
  checkInstagramCarouselCompatibility,
  checkTikTokPhotoCompatibility,
} from "@/lib/media-validation";
import {
  computeInstagramContentType,
  computeTikTokContentType,
  computeYouTubeContentType,
  type InstagramContentType,
  type TikTokContentType,
  type YouTubeContentType,
} from "@/lib/content-type";

/**
 * LOT L4 — Création + programmation EN MASSE (côté serveur, sans UI).
 *
 * `scheduleManyPosts` crée puis programme plusieurs posts d'un coup. Deux garde-fous du reste du
 * projet sont respectés à la lettre :
 *   - PRÉ-CHECK FENÊTRÉ de capacité TikTok AVANT toute écriture (P1-4) : on mesure les fenêtres
 *     glissantes de 24 h autour des horaires TikTok effectifs du lot (existants + nouveaux) et on
 *     bloque UNIQUEMENT si une fenêtre dépasse le plafond (décision produit §2 : blocage EXPLICITE,
 *     pas d'étalement automatique). Un lot étalé sur plusieurs jours n'est donc PLUS bloqué à tort.
 *   - UNE transaction PAR item (jamais de transaction géante inter-posts — règle d'ingénierie n°2 +
 *     pooler Supabase). Un échec sur un item n'annule NI n'empêche les autres.
 *
 * La logique métier de validation (comptes présents, compatibilité média par plateforme, type de
 * contenu) est identique à celle de `savePostDraft` : elle est factorisée dans
 * `buildValidatedTargetsForItem` ci-dessous, réutilisé par les deux chemins n'est pas possible sans
 * toucher au composer — on reprend donc la MÊME logique, alignée volontairement.
 */

// -----------------------------------------------------------------------------
// Calcul PUR des horaires effectifs par plateforme (testé unitairement)
// -----------------------------------------------------------------------------

export const DEFAULT_OFFSET_SECONDS = 300;

export type BulkTiming =
  | { mode: "offset"; offsetSeconds?: number }
  | { mode: "simultaneous" }
  | { mode: "custom"; customTimes?: { tiktok?: Date; instagram?: Date; youtube?: Date } };

// `youtube` est optionnel (défaut = non ciblé) pour rester rétrocompatible avec les appelants qui
// ne construisent encore que { tiktok, instagram } (Server Action bulk + UI, hors périmètre de ce lot).
export type SelectedPlatforms = { tiktok: boolean; instagram: boolean; youtube?: boolean };

export type ComputeTargetTimesResult = { targetTimes: TargetTimes } | { error: string };

/**
 * Calcule l'horaire effectif de chaque plateforme cochée, à partir de l'horaire de base et du mode
 * de timing choisi. Fonction PURE (aucune I/O) — c'est le cœur testable du décalage horaire.
 *
 *  - `offset` : décalage EN CASCADE dans l'ordre canonique TikTok → Instagram → YouTube. Chaque
 *     plateforme cochée part à `baseTime + (rang parmi les cochées) × offsetSeconds` (défaut 300 s).
 *     La PREMIÈRE plateforme cochée ancre donc toujours l'horaire de base (une plateforme seule =
 *     pas d'offset). Les trois cochées → TikTok à H, Instagram à H+5 min, YouTube à H+10 min
 *     (décision produit §25). L'ordre TikTok-d'abord est une décision produit §2.
 *  - `simultaneous` : toutes les plateformes cochées à `baseTime`.
 *  - `custom` : chaque plateforme cochée DOIT avoir un horaire fourni dans `customTimes` — sinon
 *     erreur (on n'invente pas d'horaire par défaut en mode custom).
 *
 * Ne renvoie une entrée dans `targetTimes` que pour les plateformes réellement cochées ; les autres
 * sont absentes (le scheduler retombe alors sur l'horaire de base, mais aucune cible n'existera pour
 * une plateforme non cochée de toute façon).
 */
export function computeTargetTimes(
  baseTime: Date,
  platforms: SelectedPlatforms,
  timing: BulkTiming
): ComputeTargetTimesResult {
  if (!platforms.tiktok && !platforms.instagram && !platforms.youtube) {
    return { error: "Choisissez au moins une plateforme." };
  }
  if (Number.isNaN(baseTime.getTime())) {
    return { error: "Date de base invalide." };
  }

  const targetTimes: TargetTimes = {};

  switch (timing.mode) {
    case "simultaneous": {
      if (platforms.tiktok) targetTimes.TIKTOK = baseTime;
      if (platforms.instagram) targetTimes.INSTAGRAM = baseTime;
      if (platforms.youtube) targetTimes.YOUTUBE = baseTime;
      return { targetTimes };
    }

    case "offset": {
      const offsetSeconds = timing.offsetSeconds ?? DEFAULT_OFFSET_SECONDS;
      if (!Number.isFinite(offsetSeconds) || offsetSeconds < 0) {
        return { error: "Décalage horaire invalide." };
      }
      // Décalage en cascade : rang de la plateforme PARMI LES COCHÉES (ordre canonique TikTok,
      // Instagram, YouTube). rang 0 → horaire de base, rang 1 → +offset, rang 2 → +2×offset. Une
      // plateforme seule reste ancrée à `baseTime` (rang 0), rétrocompatible avec le comportement 2
      // plateformes (TikTok à H, Instagram à H+offset).
      const offsetMs = offsetSeconds * 1000;
      let rank = 0;
      if (platforms.tiktok) targetTimes.TIKTOK = new Date(baseTime.getTime() + rank++ * offsetMs);
      if (platforms.instagram)
        targetTimes.INSTAGRAM = new Date(baseTime.getTime() + rank++ * offsetMs);
      if (platforms.youtube) targetTimes.YOUTUBE = new Date(baseTime.getTime() + rank++ * offsetMs);
      return { targetTimes };
    }

    case "custom": {
      const custom = timing.customTimes ?? {};
      if (platforms.tiktok) {
        if (!custom.tiktok || Number.isNaN(custom.tiktok.getTime())) {
          return { error: "Horaire TikTok manquant ou invalide (mode personnalisé)." };
        }
        targetTimes.TIKTOK = custom.tiktok;
      }
      if (platforms.instagram) {
        if (!custom.instagram || Number.isNaN(custom.instagram.getTime())) {
          return { error: "Horaire Instagram manquant ou invalide (mode personnalisé)." };
        }
        targetTimes.INSTAGRAM = custom.instagram;
      }
      if (platforms.youtube) {
        if (!custom.youtube || Number.isNaN(custom.youtube.getTime())) {
          return { error: "Horaire YouTube manquant ou invalide (mode personnalisé)." };
        }
        targetTimes.YOUTUBE = custom.youtube;
      }
      return { targetTimes };
    }
  }
}

// -----------------------------------------------------------------------------
// Programmation en masse
// -----------------------------------------------------------------------------

export type BulkItem = {
  mediaAssetIds: string[];
  caption: string;
  hashtags?: string[];
  platforms: SelectedPlatforms;
  baseTime: Date;
  timing: BulkTiming;
  /** Identifiant de la carte côté navigateur, le même à chaque nouvel essai (Post.bulkKey). */
  bulkKey?: string;
};

export type BulkItemResult = {
  index: number;
  ok: boolean;
  postId?: string;
  /** Post créé par un envoi précédent de la même carte : rien de nouveau n'a été programmé. */
  alreadyScheduled?: boolean;
  error?: string;
};

export type ScheduleManyOptions = {
  /** Fenêtre glissante du décompte de capacité TikTok (24 h par défaut, aligné sur quota.ts). */
  windowHours?: number;
};

export type ScheduleManyResult =
  | { blocked: true; message: string }
  | {
      blocked: false;
      results: BulkItemResult[];
      scheduled: number;
      failed: number;
      igQuotaWarning?: string;
    };

/**
 * Horaires TikTok effectifs (ms) que CE lot va créer : pour chaque item ciblant TikTok, l'heure
 * effective de sa cible TikTok, calculée avec la MÊME logique `computeTargetTimes` que la
 * programmation réelle. Un item au timing invalide est ignoré ici (il échouera de toute façon item par
 * item à la programmation) — le pré-check ne doit jamais jeter.
 */
function newTikTokTimesMs(items: BulkItem[]): number[] {
  // ⏰ Brouillon TikTok déposé À L'HEURE PRÉVUE (§41, défaut des cibles créées par le lot) : le pré-check
  // mesure chaque brouillon à l'horaire TikTok effectif de son item — un lot étalé sur plusieurs jours
  // ne bloque donc plus à tort au plafond 5/24 h.
  return items.flatMap((item) => {
    if (!item.platforms.tiktok) return [];
    const computed = computeTargetTimes(item.baseTime, item.platforms, item.timing);
    if ("error" in computed) return [];
    return [(computed.targetTimes.TIKTOK ?? item.baseTime).getTime()];
  });
}

/**
 * Trouve la fenêtre glissante de `windowMs` la plus chargée (ancrée sur un horaire du lot fusionné)
 * qui dépasse `cap`, pour composer un message d'erreur précis (quel jour, combien en trop). Renvoie
 * null si aucune fenêtre ne dépasse. Même algorithme deux-pointeurs que `maxCountInSlidingWindow`.
 */
function busiestOverflowWindow(
  timesMs: number[],
  windowMs: number,
  cap: number
): { anchorMs: number; count: number } | null {
  if (timesMs.length === 0) return null;
  const sorted = [...timesMs].sort((a, b) => a - b);
  let right = 0;
  let worst: { anchorMs: number; count: number } | null = null;
  for (let left = 0; left < sorted.length; left++) {
    if (right < left) right = left;
    while (right < sorted.length && sorted[right] - sorted[left] < windowMs) right++;
    const count = right - left;
    if (count > cap && (!worst || count > worst.count)) {
      worst = { anchorMs: sorted[left], count };
    }
  }
  return worst;
}

/**
 * PRÉ-CHECK FENÊTRÉ TikTok (P1-4). Au lieu de comparer le NOMBRE TOTAL de cibles TikTok du lot au
 * plafond (ce qui bloquait à tort un lot étalé sur plusieurs jours : 7 vidéos sur 7 jours > 5), on
 * résout l'horaire TikTok effectif de chaque item, on charge les brouillons TikTok EXISTANTS dans
 * [min(nouveaux) − 24 h ; max(nouveaux) + 24 h] (mêmes filtres que `countTikTokDraftsInWindow` via
 * `getTikTokDraftEventTimes`), on fusionne existants + nouveaux, et on ne BLOQUE que si une fenêtre
 * glissante de 24 h dépasse le plafond. Renvoie le message de blocage, ou null si le lot passe.
 */
async function precheckTikTokWindow(
  userId: string,
  items: BulkItem[],
  windowMs: number
): Promise<string | null> {
  const newTimes = newTikTokTimesMs(items);
  if (newTimes.length === 0) return null;

  const minNew = Math.min(...newTimes);
  const maxNew = Math.max(...newTimes);
  // Le plafond de 5 brouillons / 24 h est PAR compte TikTok : on compte celui que vise le lot, le principal (§44).
  const tiktokAccount = principalAccount(await db.socialAccount.findMany({ where: { userId } }), "TIKTOK");
  const existing = await getTikTokDraftEventTimes(
    tiktokAccount ? { socialAccountId: tiktokAccount.id } : { userId },
    new Date(minNew - windowMs),
    new Date(maxNew + windowMs)
  );

  const all = [...existing, ...newTimes];
  if (maxCountInSlidingWindow(all, windowMs) <= TIKTOK_MAX_PENDING_DRAFTS_24H) return null;

  const overflow = busiestOverflowWindow(all, windowMs, TIKTOK_MAX_PENDING_DRAFTS_24H);
  const excess = overflow ? overflow.count - TIKTOK_MAX_PENDING_DRAFTS_24H : 1;
  const windowLabel = overflow
    ? `La fenêtre de 24 h démarrant le ${formatInTimeZone(new Date(overflow.anchorMs), "Europe/Paris", "dd/MM 'à' HH'h'mm")} contiendrait ${overflow.count} brouillon(s) TikTok`
    : "Une fenêtre de 24 h dépasserait le plafond";

  return (
    `TikTok limite à ${TIKTOK_MAX_PENDING_DRAFTS_24H} brouillons en attente par 24 h. ` +
    `${windowLabel} — retirez-en ${excess} ou étalez ce lot sur plus de jours.`
  );
}

/**
 * Valide un item et renvoie de quoi créer ses cibles (types de contenu + comptes résolus), OU une
 * erreur FR. Réplique EXACTEMENT la logique de validation de `savePostDraft` (même messages) pour
 * rester cohérent — sans y toucher (le composer existant ne doit pas changer de comportement).
 */
type ValidatedItem = {
  orderedMediaIds: string[];
  igContentType: InstagramContentType | null;
  tiktokContentType: TikTokContentType | null;
  youtubeContentType: YouTubeContentType | null;
  instagramAccountId: string | null;
  tiktokAccountId: string | null;
  youtubeAccountId: string | null;
};

async function validateItem(
  userId: string,
  item: BulkItem
): Promise<{ ok: true; value: ValidatedItem } | { ok: false; error: string }> {
  if (item.mediaAssetIds.length === 0) {
    return { ok: false, error: "Sélectionnez au moins un média." };
  }
  if (item.caption.length > 2200) {
    return { ok: false, error: "2200 caractères maximum." };
  }
  if (!item.platforms.tiktok && !item.platforms.instagram && !item.platforms.youtube) {
    return { ok: false, error: "Choisissez au moins une plateforme." };
  }

  const mediaAssets = await db.mediaAsset.findMany({ where: { id: { in: item.mediaAssetIds } } });
  if (
    mediaAssets.length !== item.mediaAssetIds.length ||
    mediaAssets.some((m) => m.userId !== userId)
  ) {
    return { ok: false, error: "Média introuvable." };
  }
  // Conserve l'ordre choisi (findMany ne garantit pas l'ordre de la clause `in`).
  const orderedMedia = item.mediaAssetIds.map((id) => mediaAssets.find((m) => m.id === id)!);
  const mediaMeta = orderedMedia.map((m) => ({ isVideo: m.mimeType.startsWith("video/") }));

  // Le mode masse ne gère pas les Stories (pas de champ dédié dans un item) → wantsStory = false,
  // cohérent avec computeInstagramContentType (Reel/Image/Carrousel uniquement).
  const igContentType = item.platforms.instagram
    ? computeInstagramContentType(orderedMedia.length, mediaMeta[0].isVideo, false)
    : null;
  if (igContentType === "CAROUSEL") {
    const issues = checkInstagramCarouselCompatibility(orderedMedia.length);
    if (issues.length > 0) return { ok: false, error: issues[0].message };
  }

  const tiktokContentType = item.platforms.tiktok ? computeTikTokContentType(mediaMeta) : null;
  if (item.platforms.tiktok && tiktokContentType === null) {
    return {
      ok: false,
      error:
        "TikTok ne supporte pas cette combinaison de médias (une vidéo seule, ou une/plusieurs photos).",
    };
  }
  if (tiktokContentType === "TIKTOK_PHOTO") {
    const issues = checkTikTokPhotoCompatibility(orderedMedia.length);
    if (issues.length > 0) return { ok: false, error: issues[0].message };
  }

  // YouTube (V1) : exactement une vidéo (pas de photo/carrousel), même message que savePostDraft.
  const youtubeContentType = item.platforms.youtube ? computeYouTubeContentType(mediaMeta) : null;
  if (item.platforms.youtube && youtubeContentType === null) {
    return { ok: false, error: "YouTube Shorts : sélectionnez une seule vidéo." };
  }

  // Publication en masse = comptes PRINCIPAUX de chaque réseau (§44) ; un autre compte
  // (chaîne de clips…) se choisit post par post dans le composer ou avec Claude.
  const accounts = await db.socialAccount.findMany({ where: { userId } });
  const instagramAccount = principalAccount(accounts, "INSTAGRAM");
  const tiktokAccount = principalAccount(accounts, "TIKTOK");
  const youtubeAccount = principalAccount(accounts, "YOUTUBE");
  if (item.platforms.instagram && !instagramAccount) {
    return { ok: false, error: "Connectez d'abord votre compte Instagram." };
  }
  if (item.platforms.tiktok && !tiktokAccount) {
    return { ok: false, error: "Connectez d'abord votre compte TikTok." };
  }
  if (item.platforms.youtube && !youtubeAccount) {
    return { ok: false, error: "Connectez d'abord votre compte YouTube." };
  }

  return {
    ok: true,
    value: {
      orderedMediaIds: orderedMedia.map((m) => m.id),
      igContentType,
      tiktokContentType,
      youtubeContentType,
      instagramAccountId: instagramAccount?.id ?? null,
      tiktokAccountId: tiktokAccount?.id ?? null,
      youtubeAccountId: youtubeAccount?.id ?? null,
    },
  };
}

/** Posts déjà sortis de l'état brouillon pour ces identifiants de carte (identifiant → post). */
export async function scheduledPostsByBulkKey(userId: string, bulkKeys: string[]): Promise<Map<string, string>> {
  if (bulkKeys.length === 0) return new Map();
  const posts = await db.post.findMany({
    where: { userId, bulkKey: { in: bulkKeys }, status: { not: "DRAFT" } },
    select: { id: true, bulkKey: true },
  });
  return new Map(posts.map((p) => [p.bulkKey!, p.id]));
}

/** En deçà, un brouillon de la même carte est encore en cours de programmation par l'envoi précédent. */
const BULK_IN_PROGRESS_MS = 2 * 60 * 1000;

/**
 * Crée et programme UN item dans SA PROPRE transaction (Post + PostMedia + PostTarget), puis appelle
 * `schedulePost` avec les horaires calculés. Ne jette jamais : renvoie `{ postId }` ou `{ error }`.
 *
 * `schedulePost` ouvre lui-même sa propre transaction (post → SCHEDULED + PublishJob + job pg-boss).
 * On ne l'imbrique donc PAS dans la transaction de création : on crée d'abord le brouillon, puis on
 * programme. Si la programmation échoue, on supprime le brouillon orphelin pour ne pas laisser de
 * DRAFT à moitié créé (comportement propre : soit l'item est programmé, soit rien ne subsiste).
 *
 * Avec un `bulkKey`, la transaction cherche d'abord le post d'un envoi précédent de la même carte
 * (réponse perdue) : déjà programmé → renvoyé tel quel ; brouillon récent → l'autre envoi travaille
 * encore ; brouillon ancien → envoi interrompu, on termine sa programmation sans créer de second post.
 */
async function createAndScheduleItem(
  userId: string,
  item: BulkItem,
  validated: ValidatedItem
): Promise<{ postId: string; alreadyScheduled?: boolean } | { error: string }> {
  const timesResult = computeTargetTimes(item.baseTime, item.platforms, item.timing);
  if ("error" in timesResult) return { error: timesResult.error };

  let postId: string;
  let previous = false;
  try {
    const outcome = await db.$transaction(async (tx) => {
      if (item.bulkKey) {
        // Pas de contrainte d'unicité en base : ce verrou, tenu jusqu'à la fin de la transaction, empêche
        // deux envois simultanés de la même carte de ne rien trouver tous les deux.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${item.bulkKey}::text))`;
        const existing = await tx.post.findFirst({
          where: { userId, bulkKey: item.bulkKey },
          orderBy: { createdAt: "asc" },
          select: { id: true, status: true, updatedAt: true },
        });
        if (existing) {
          const inProgress =
            existing.status === "DRAFT" && Date.now() - existing.updatedAt.getTime() < BULK_IN_PROGRESS_MS;
          // Reprise : `updatedAt` avance, un envoi simultané voit alors « en cours » et ne le reprend pas aussi.
          if (existing.status === "DRAFT" && !inProgress) {
            await tx.post.update({ where: { id: existing.id }, data: { bulkKey: item.bulkKey } });
          }
          return { existing, inProgress };
        }
      }

      const created = await tx.post.create({
        data: {
          userId,
          bulkKey: item.bulkKey ?? null,
          caption: item.caption,
          hashtags: item.hashtags ?? [],
          status: "DRAFT",
        },
      });

      await tx.postMedia.createMany({
        data: validated.orderedMediaIds.map((mediaAssetId, position) => ({
          postId: created.id,
          mediaAssetId,
          position,
        })),
      });

      if (item.platforms.instagram && validated.instagramAccountId && validated.igContentType) {
        await tx.postTarget.create({
          data: {
            postId: created.id,
            socialAccountId: validated.instagramAccountId,
            platform: "INSTAGRAM",
            contentType: validated.igContentType,
            publishMode: "AUTO",
            status: "PENDING",
          },
        });
      }
      if (item.platforms.tiktok && validated.tiktokAccountId && validated.tiktokContentType) {
        await tx.postTarget.create({
          data: {
            postId: created.id,
            socialAccountId: validated.tiktokAccountId,
            platform: "TIKTOK",
            contentType: validated.tiktokContentType,
            publishMode: "TIKTOK_DRAFT",
            status: "PENDING",
          },
        });
      }
      if (item.platforms.youtube && validated.youtubeAccountId && validated.youtubeContentType) {
        await tx.postTarget.create({
          data: {
            postId: created.id,
            socialAccountId: validated.youtubeAccountId,
            platform: "YOUTUBE",
            contentType: validated.youtubeContentType,
            // Publication directe (§25). PAS de platformOptions.title en masse V1 : le worker
            // reconstruit le titre (1re ligne de légende) — aucun champ titre par carte en bulk.
            publishMode: "AUTO",
            status: "PENDING",
          },
        });
      }

      return { created };
    });
    if (outcome.existing) {
      if (outcome.inProgress) {
        return { error: "Cette vidéo est déjà en cours de programmation : réessayez dans 2 minutes." };
      }
      if (outcome.existing.status !== "DRAFT") return { postId: outcome.existing.id, alreadyScheduled: true };
      previous = true;
      postId = outcome.existing.id;
    } else {
      postId = outcome.created.id;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Erreur inconnue";
    return { error: `Échec de la création : ${message}` };
  }

  // Programmation dans sa propre transaction (schedulePost). Le fuseau de base n'a pas d'incidence
  // sur les horaires effectifs (déjà en UTC via targetTimes) — on passe Europe/Paris comme le reste
  // du projet pour l'affichage.
  const scheduleResult = await schedulePost(
    postId,
    item.baseTime,
    "Europe/Paris",
    timesResult.targetTimes
  );
  if (scheduleResult.error) {
    // Nettoie le brouillon orphelin : pas de DRAFT à moitié créé si la programmation a échoué. Celui d'un
    // envoi précédent est gardé : il a pu être modifié à la main depuis.
    if (!previous) await db.post.delete({ where: { id: postId } }).catch(() => {});
    return { error: scheduleResult.error };
  }

  return previous ? { postId, alreadyScheduled: true } : { postId };
}

/**
 * Programme plusieurs posts d'un coup.
 *
 * 1. PRÉ-CHECK FENÊTRÉ (P1-4) : `precheckTikTokWindow` mesure les fenêtres glissantes de 24 h autour
 *    des horaires TikTok effectifs du lot (existants + nouveaux). Si une fenêtre dépasse le plafond →
 *    retour immédiat `{ blocked: true, message }` SANS RIEN créer (décision produit : blocage explicite).
 * 2. `getInstagramQuotaSnapshot` en AVERTISSEMENT non bloquant (remonté dans `igQuotaWarning`).
 * 3. Pour CHAQUE item : sa propre transaction (création) puis `schedulePost`. Un échec isolé
 *    n'affecte pas les autres items.
 *
 * @param userId identifiant de l'utilisateur (scoping systématique — règle d'ingénierie n°10).
 * @param items  liste des posts à créer+programmer.
 */
export async function scheduleManyPosts(
  userId: string,
  items: BulkItem[],
  options: ScheduleManyOptions = {}
): Promise<ScheduleManyResult> {
  if (items.length === 0) {
    return { blocked: false, results: [], scheduled: 0, failed: 0 };
  }

  // Cartes déjà programmées par un envoi précédent : hors des contrôles de capacité, sinon leurs propres
  // posts bloqueraient le renvoi du lot.
  const alreadyScheduled = await scheduledPostsByBulkKey(userId, items.flatMap((i) => i.bulkKey ?? []));
  const newItems = items.filter((i) => !i.bulkKey || !alreadyScheduled.has(i.bulkKey));

  // 1. Pré-check FENÊTRÉ de capacité TikTok — AVANT toute écriture (P1-4). On mesure les fenêtres
  //    glissantes de 24 h autour des horaires TikTok EFFECTIFS du lot (existants + nouveaux), au lieu
  //    de comparer le total du lot au plafond (ce qui bloquait à tort un lot étalé sur plusieurs jours).
  const windowMs =
    options.windowHours != null ? options.windowHours * 60 * 60 * 1000 : TIKTOK_WINDOW_MS;
  const tiktokBlockMessage = await precheckTikTokWindow(userId, newItems, windowMs);
  if (tiktokBlockMessage) {
    return { blocked: true, message: tiktokBlockMessage };
  }

  // 2. Snapshot quota Instagram (avertissement NON bloquant). On le lit une seule fois pour le lot,
  //    sur le compte Instagram de l'utilisateur, uniquement si au moins un item cible Instagram.
  let igQuotaWarning: string | undefined;
  const igTargetsInBatch = newItems.filter((i) => i.platforms.instagram).length;
  if (igTargetsInBatch > 0) {
    const igAccount = principalAccount(await db.socialAccount.findMany({ where: { userId } }), "INSTAGRAM"); // §44
    if (igAccount) {
      const snapshot = await getInstagramQuotaSnapshot(igAccount.id);
      if (snapshot) {
        const remaining = snapshot.total - snapshot.used;
        if (igTargetsInBatch > remaining) {
          igQuotaWarning =
            `Ce lot contient ${igTargetsInBatch} publication(s) Instagram, mais il ne reste ` +
            `que ${Math.max(0, remaining)} place(s) sur votre quota Instagram (${snapshot.used}/${snapshot.total} utilisées sur 24 h). ` +
            `Certaines publications pourraient être refusées par Instagram — vérifiez après coup.`;
        }
      }
    }
  }

  // 3. Chaque item dans sa propre transaction — un échec isolé n'annule pas les autres.
  const results: BulkItemResult[] = [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];

    const previousPostId = item.bulkKey ? alreadyScheduled.get(item.bulkKey) : undefined;
    if (previousPostId) {
      results.push({ index, ok: true, postId: previousPostId, alreadyScheduled: true });
      continue;
    }

    const validation = await validateItem(userId, item);
    if (!validation.ok) {
      results.push({ index, ok: false, error: validation.error });
      continue;
    }

    const outcome = await createAndScheduleItem(userId, item, validation.value);
    if ("error" in outcome) {
      results.push({ index, ok: false, error: outcome.error });
    } else {
      results.push({
        index,
        ok: true,
        postId: outcome.postId,
        ...(outcome.alreadyScheduled ? { alreadyScheduled: true } : {}),
      });
    }
  }

  const scheduled = results.filter((r) => r.ok).length;
  const failed = results.length - scheduled;

  return { blocked: false, results, scheduled, failed, igQuotaWarning };
}
