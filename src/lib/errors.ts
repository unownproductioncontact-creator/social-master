import { platformName } from "@/lib/social-accounts";

export type ErrorClass = "transient" | "content_rejected" | "account_issue";

// Sous-ensemble des codes "account_issue" qui signifient spécifiquement que le token/la connexion
// est invalide (par opposition à un quota, qui se résout tout seul sans reconnexion).
export const REAUTH_CODES: ReadonlySet<string> = new Set([
  "ig_token_invalid",
  "ig_restricted",
  "ig_permission",
  "tt_token_invalid",
  "tt_banned",
  "yt_token_invalid",
  "yt_no_channel",
  "fb_token_invalid",
  "fb_permission",
  "fb_app_blocked",
]);

export function needsReauth(code: string): boolean {
  return REAUTH_CODES.has(code);
}

export type ClassifiedError = {
  errorClass: ErrorClass;
  code: string;
  message: string; // message FR affiché à l'utilisateur
};

// ---------------------------------------------------------------------------
// Règles communes à toutes les plateformes : ne jamais publier deux fois, ne jamais publier trop tard.
// ---------------------------------------------------------------------------

/** L'envoi est peut-être en ligne : seule une demande explicite de l'utilisateur le fait repartir. */
export const CHECK_BEFORE_RETRY = "check_before_retry";
/** Heure prévue dépassée de trop longtemps (arrêt du service) : rien n'a été envoyé. */
export const LATE_NOT_PUBLISHED = "late_not_published";
export const MAX_LATENESS_MS = 3 * 60 * 60 * 1000;

export function isTooLate(plannedAt: Date, now = new Date()): boolean {
  return now.getTime() - plannedAt.getTime() > MAX_LATENESS_MS;
}

export function checkBeforeRetryMessage(platform: string): string {
  const name = platformName(platform);
  return `Envoi interrompu vers ${name} : la publication est peut-être déjà en ligne. Vérifiez sur ${name} avant de republier.`;
}

/**
 * Demande de publication partie sans réponse claire : elle a pu aboutir. `verifiable` = la plateforme sait
 * dire plus tard ce qu'il en est (conteneur Instagram, session YouTube) → on revérifie ; sinon on s'arrête
 * tout de suite et l'utilisateur vérifie.
 */
export class UnverifiedPublishError extends Error {
  readonly verifiable: boolean;
  constructor(detail: string, verifiable: boolean) {
    super(`publication à vérifier : ${detail}`);
    this.name = "UnverifiedPublishError";
    this.verifiable = verifiable;
  }
}

export class LateNotPublishedError extends Error {
  constructor() {
    super("Heure prévue dépassée de plus de 3 h : pas publié. Vérifiez, puis publiez-le quand même ou choisissez une nouvelle date.");
    this.name = "LateNotPublishedError";
  }
}

/** Quota Instagram lu AVANT l'envoi : aucun code Meta à reconnaître, d'où une erreur typée. */
export class InstagramQuotaError extends Error {
  constructor(used: number, total: number) {
    super(`Quota de publication Instagram atteint (${used}/${total} sur 24 h).`);
    this.name = "InstagramQuotaError";
  }
}

const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * La demande de publication n'a certainement PAS abouti : refus net de l'API (4xx, format
 * « … (400): … » des fournisseurs) ou connexion jamais établie. Tout le reste (5xx, coupure, délai
 * dépassé, réponse illisible) laisse un doute.
 */
export function isClearRefusal(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (/^[^(]*\(4(?!08)\d\d\)/.test(err.message)) return true;
  const code = (err.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && NEVER_CONNECTED.has(code);
}

/** Classe n'importe quelle erreur du job de publication. */
export function classifyPublishError(platform: string | undefined, err: unknown, isLastAttempt: boolean): ClassifiedError {
  if (err instanceof LateNotPublishedError) {
    return { errorClass: "content_rejected", code: LATE_NOT_PUBLISHED, message: err.message };
  }
  if (err instanceof UnverifiedPublishError) {
    return err.verifiable && !isLastAttempt
      ? { errorClass: "transient", code: "publish_unverified", message: "Envoi pas encore confirmé : nouvelle vérification en cours, sans republier." }
      : { errorClass: "content_rejected", code: CHECK_BEFORE_RETRY, message: checkBeforeRetryMessage(platform ?? "") };
  }
  // Vidéo acceptée par Facebook, plus aucune vérification à venir : elle va sortir, ce n'est pas un échec ordinaire.
  if (err instanceof FacebookStillProcessingError && isLastAttempt) {
    return { errorClass: "content_rejected", code: CHECK_BEFORE_RETRY, message: checkBeforeRetryMessage("FACEBOOK") };
  }
  if (platform === "TIKTOK") return classifyTikTokError(err);
  if (platform === "YOUTUBE") return classifyYouTubeError(err);
  if (platform === "FACEBOOK") return classifyFacebookError(err);
  return classifyInstagramError(err);
}

/**
 * Extrait `error.code` et `error.error_subcode` (ENTIERS) du corps JSON Meta injecté dans le message
 * d'erreur (graphFetch fait `throw new Error(... : ${await res.text()})`). On matche sur ces champs
 * précis et JAMAIS sur le blob entier : sinon un chiffre présent dans le `fbtrace_id` (chaîne opaque
 * alphanumérique, ex. "A190x458Z") ferait basculer à tort vers ig_token_invalid → NEEDS_REAUTH sur un
 * compte parfaitement valide (bug identifié à l'audit du 09/07).
 */
function extractMetaError(message: string): { code: number | null; subcode: number | null } {
  const jsonStart = message.indexOf('{"error"');
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(message.slice(jsonStart)) as {
        error?: { code?: number; error_subcode?: number };
      };
      const e = parsed.error ?? {};
      return {
        code: typeof e.code === "number" ? e.code : null,
        subcode: typeof e.error_subcode === "number" ? e.error_subcode : null,
      };
    } catch {
      // Corps tronqué/malformé : repli sur l'extraction ciblée des champs numériques.
    }
  }
  const codeM = message.match(/"code"\s*:\s*(-?\d+)/);
  const subM = message.match(/"error_subcode"\s*:\s*(-?\d+)/);
  return {
    code: codeM ? Number(codeM[1]) : null,
    subcode: subM ? Number(subM[1]) : null,
  };
}

// 2207008 n'y figure pas : c'est une erreur TEMPORAIRE de Meta, pas un refus du média.
const IG_MEDIA_SUBCODES = new Set([2207004, 2207028, 2207035, 2207036, 2207037, 2207038, 2207039, 2207040]);
// Série 36000 (poids, ratio, dimensions, format), 352 (format vidéo), 9004 (fichier illisible à son adresse).
const IG_MEDIA_CODES = new Set([36000, 36001, 36002, 36003, 36004, 352, 9004]);
const IG_REAUTH_SUBCODES = new Set([458, 459, 460, 463, 464, 467]);

/**
 * Classifie une erreur de publication Instagram selon les codes documentés (voir CLAUDE.md §2 et §4).
 * Ne retente JAMAIS un rejet de contenu ; un problème de compte doit mettre le compte en NEEDS_REAUTH
 * (géré par l'appelant). Reconnaît aussi les MARQUEURS INTERNES levés par le provider pour distinguer
 * un conteneur en ERROR (contenu invalide, permanent) d'un simple délai (transitoire).
 */
export function classifyInstagramError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err);

  if (err instanceof InstagramQuotaError) {
    return { errorClass: "account_issue", code: "ig_quota", message: "Quota de publication Instagram atteint pour aujourd'hui." };
  }

  // Marqueurs internes (waitForContainerReady) — pas des codes Meta, matchés en clair sans risque.
  // Conteneur en échec alors qu'une image de couverture était fournie (§37) : le worker a noté de ne
  // plus l'envoyer → nouvel essai SANS elle (testé avant ig_container_error, contenu dans le message).
  if (message.includes("ig_cover_retry")) {
    return {
      errorClass: "transient",
      code: "ig_cover_retry",
      message: "Instagram a refusé le Reel avec la couverture choisie — nouvel essai avec une image de la vidéo.",
    };
  }
  if (message.includes("ig_container_error")) {
    return { errorClass: "content_rejected", code: "ig_media_invalid", message: "Instagram a refusé ce média (le traitement du conteneur a échoué)." };
  }
  if (message.includes("ig_container_expired") || message.includes("ig_container_timeout")) {
    return { errorClass: "transient", code: "ig_not_ready", message: "Le média n'était pas encore prêt, nouvelle tentative en cours." };
  }

  const { code, subcode } = extractMetaError(message);

  // Média pas encore prêt (publication trop tôt) → re-poll / transitoire.
  if (code === 9007 || subcode === 2207027) {
    return { errorClass: "transient", code: "ig_not_ready", message: "Le média n'était pas encore prêt, nouvelle tentative en cours." };
  }
  // Quota de publication atteint (fenêtre glissante 24 h).
  if (code === 9 || subcode === 2207042) {
    return { errorClass: "account_issue", code: "ig_quota", message: "Quota de publication Instagram atteint pour aujourd'hui." };
  }
  // Spam (rejet de contenu) — 4/2207051 confirmé « spam » pour la variante Instagram, PAS un rate-limit.
  if (code === 4 || subcode === 2207051) {
    return { errorClass: "content_rejected", code: "ig_spam_flag", message: "Instagram a signalé ce contenu comme spam potentiel." };
  }
  // Compte restreint → action dans l'app Instagram.
  if (code === 25 || subcode === 2207050) {
    return { errorClass: "account_issue", code: "ig_restricted", message: "Compte Instagram restreint — connectez-vous dans l'app Instagram pour lever la restriction." };
  }
  // Token invalide/expiré → reconnexion (190 + sous-codes 458–467).
  if (code === 190 || (subcode !== null && IG_REAUTH_SUBCODES.has(subcode))) {
    return { errorClass: "account_issue", code: "ig_token_invalid", message: "Connexion Instagram expirée — reconnectez votre compte." };
  }
  // Réel d'essai refusé (compte pas éligible, option indisponible…) : permanent, jamais retenté (§34).
  // Repéré dans le champ "message" de l'erreur Meta, pas dans tout le texte brut (cf. fbtrace_id).
  if (/"message"\s*:\s*"[^"]*trial/i.test(message)) {
    return {
      errorClass: "content_rejected",
      code: "ig_trial_refused",
      message: "Instagram a refusé le réel d'essai (compte pas encore éligible ?). Republiez-le en Reel classique.",
    };
  }
  // Média non conforme (specs format/ratio/durée).
  if ((code !== null && IG_MEDIA_CODES.has(code)) || (subcode !== null && IG_MEDIA_SUBCODES.has(subcode))) {
    return { errorClass: "content_rejected", code: "ig_media_invalid", message: "Instagram a refusé ce média (format, poids, ratio ou légende invalide)." };
  }
  // Droit manquant (10, 200-299) : seule une reconnexion acceptant toutes les autorisations répare.
  if (code === 10 || (code !== null && code >= 200 && code <= 299)) {
    return {
      errorClass: "account_issue",
      code: "ig_permission",
      message: "La connexion Instagram n'a pas le droit de publier — reconnectez votre compte en acceptant toutes les autorisations.",
    };
  }
  // Rate-limit générique app-level → transitoire.
  if (code === 80002 || code === 429 || code === 17) {
    return { errorClass: "transient", code: "ig_rate_limited", message: "Limite de requêtes Instagram atteinte, nouvelle tentative en cours." };
  }
  return { errorClass: "transient", code: "ig_unknown", message: "Erreur Instagram inattendue, nouvelle tentative en cours." };
}

/**
 * Le média est chez TikTok (publish_id connu) mais son traitement n'est pas terminé dans le délai
 * d'attente. Ce n'est PAS un échec : TikTok peut encore livrer le brouillon — on ne renvoie donc jamais
 * le fichier, on reprend seulement la vérification du même publish_id.
 */
export class TikTokStillProcessingError extends Error {
  readonly publishId: string;
  constructor(publishId: string) {
    super(`Délai de traitement TikTok dépassé (publish_id ${publishId}).`);
    this.name = "TikTokStillProcessingError";
    this.publishId = publishId;
  }
}

/** TikTok a explicitement abandonné l'envoi (statut FAILED) : aucun brouillon ne sera livré. */
export class TikTokPublishFailedError extends Error {
  readonly failReason: string;
  constructor(failReason: string) {
    super(`Publication TikTok en échec : ${failReason}`);
    this.name = "TikTokPublishFailedError";
    this.failReason = failReason;
  }
}

export function classifyTikTokError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err);

  if (err instanceof TikTokStillProcessingError) {
    return {
      errorClass: "transient",
      code: "tt_processing",
      message: "TikTok traite encore la vidéo — nouvelle vérification en cours, sans renvoi.",
    };
  }
  if (/spam_risk_too_many_posts|spam_risk_too_many_pending_share/.test(message)) {
    return { errorClass: "account_issue", code: "tt_quota", message: "Quota de publication TikTok atteint pour aujourd'hui." };
  }
  if (/spam_risk_user_banned_from_posting/.test(message)) {
    return { errorClass: "account_issue", code: "tt_banned", message: "TikTok a temporairement bloqué la publication sur ce compte." };
  }
  // invalid_grant = refresh token TikTok refusé (expiré/révoqué) : seule une reconnexion répare.
  if (/access_token_invalid|scope_not_authorized|auth_removed|invalid_grant/.test(message)) {
    return { errorClass: "account_issue", code: "tt_token_invalid", message: "Connexion TikTok expirée — reconnectez votre compte." };
  }
  // fail_reason du statut FAILED (doc « Get Post Status », vérifiée le 30/09/2026).
  if (/file_format_check_failed|duration_check_failed|frame_rate_check_failed|picture_size_check_failed/.test(message)) {
    return {
      errorClass: "content_rejected",
      code: "tt_media_rejected",
      message: "TikTok a refusé le fichier (format, durée, cadence d'images ou dimensions non supportés).",
    };
  }
  if (/spam_risk/.test(message) && !/spam_risk_(too_many|user_banned)/.test(message)) {
    return { errorClass: "content_rejected", code: "tt_spam_risk", message: "TikTok a jugé cette publication à risque (texte ou envoi)." };
  }
  if (/publish_cancelled/.test(message)) {
    return { errorClass: "content_rejected", code: "tt_cancelled", message: "Envoi annulé côté TikTok." };
  }
  if (/rate_limit_exceeded/.test(message)) {
    return { errorClass: "transient", code: "tt_rate_limited", message: "Limite de requêtes TikTok atteinte, nouvelle tentative en cours." };
  }
  if (/url_ownership_unverified/.test(message)) {
    return { errorClass: "content_rejected", code: "tt_url_unverified", message: "Domaine média non vérifié auprès de TikTok." };
  }
  if (/privacy_level_option_mismatch|invalid_param/.test(message)) {
    return { errorClass: "content_rejected", code: "tt_invalid_param", message: "TikTok a refusé les paramètres de cette publication." };
  }
  return { errorClass: "transient", code: "tt_unknown", message: "Erreur TikTok inattendue, nouvelle tentative en cours." };
}

// ---------------------------------------------------------------------------
// YouTube (Google) — deux formats d'erreur coexistent (CLAUDE.md §25) :
//   • API googleapis : { "error": { "code": 403, "message": "...",
//         "errors": [{ "reason": "quotaExceeded", "domain": "youtube.quota", "message": "..." }],
//         "status": "PERMISSION_DENIED" } }   → error est un OBJET, la raison porte l'info clé.
//   • OAuth (oauth2.googleapis.com/token) : { "error": "invalid_grant",
//         "error_description": "Token has been expired or revoked." }  → error est une CHAÎNE.
// Le provider injecte le corps brut dans le message d'erreur (throw new Error("... : ${text}")).
// ---------------------------------------------------------------------------

export type GoogleErrorFields = {
  code: number | null;
  reason: string | null;
  oauthError: string | null;
  status: string | null;
  /** Message lisible de Google (`error.message` ou `error_description`), quand il existe. */
  message?: string | null;
};

export function extractGoogleError(message: string): GoogleErrorFields {
  const jsonStart = message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(message.slice(jsonStart)) as {
        error?: unknown;
      };
      const err = parsed.error;
      // Format OAuth : `error` est une chaîne (ex. "invalid_grant").
      if (typeof err === "string") {
        const description = (parsed as { error_description?: unknown }).error_description;
        return { code: null, reason: null, oauthError: err, status: null, message: typeof description === "string" ? description : null };
      }
      // Format API : `error` est un objet { code, status, errors: [{ reason }] }.
      if (err && typeof err === "object") {
        const e = err as { code?: number; status?: string; message?: string; errors?: Array<{ reason?: string; message?: string }> };
        const reason = Array.isArray(e.errors) && e.errors[0]?.reason ? String(e.errors[0].reason) : null;
        const text = typeof e.message === "string" ? e.message : Array.isArray(e.errors) ? e.errors[0]?.message : undefined;
        return {
          code: typeof e.code === "number" ? e.code : null,
          reason,
          oauthError: null,
          status: typeof e.status === "string" ? e.status : null,
          message: typeof text === "string" ? text : null,
        };
      }
    } catch {
      // Corps tronqué/malformé : on retombe sur l'analyse par regex du message (plus bas).
    }
  }
  return { code: null, reason: null, oauthError: null, status: null };
}

// Le quota videos.insert (100/j) ET les limites de débit se réinitialisent seuls — décision produit
// §25 : on les classe en "account_issue" NON-reauth (pas de retry en boucle, message d'attente).
const YT_QUOTA_REASONS = /quotaExceeded|dailyLimitExceeded|rateLimitExceeded|userRateLimitExceeded|uploadLimitExceeded/;
// Métadonnées/média invalides ou traitement échoué → refus PERMANENT, jamais retenté.
const YT_CONTENT_REASONS = /invalidTitle|invalidDescription|invalidTags|invalidVideoMetadata|invalidCategoryId|invalidFilename|invalidRecordingDetails|mediaBodyRequired|failedPrecondition|processingFailure|uploadRejected/;
// Auth/permission → reconnexion (le user doit re-consentir, y compris réaccorder youtube.upload s'il
// l'a refusé → insufficientPermissions). `forbidden` seul reste ambigu → traité en contenu (voir plus bas).
const YT_REAUTH_REASONS = /authError|insufficientPermissions|unauthorized|invalidCredentials/;

/**
 * Classifie une erreur de publication/OAuth YouTube (CLAUDE.md §25). Ordre : marqueur « pas de chaîne »
 * → OAuth invalid_grant → quota → contenu invalide → auth/permission (401 ou raison) → 403 nu (contenu,
 * prudent) → 5xx/backend (transitoire) → défaut transitoire. Ne retente JAMAIS un rejet de contenu ; un
 * problème de token met le compte en NEEDS_REAUTH (géré par l'appelant via needsReauth()).
 */
export function classifyYouTubeError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err);
  const { code, reason, oauthError, status } = extractGoogleError(message);

  // Aucune chaîne YouTube sur le compte Google (marqueur interne provider ou raison API) → reconnexion
  // après création d'une chaîne.
  if (reason === "youtubeSignupRequired" || /youtubeSignupRequired/.test(message)) {
    return {
      errorClass: "account_issue",
      code: "yt_no_channel",
      message: "Aucune chaîne YouTube sur ce compte Google — créez une chaîne puis reconnectez le compte.",
    };
  }

  // OAuth : échange/refresh refusé (token expiré ou révoqué) → reconnexion. Détecté via le champ `error`
  // (chaîne) OU en clair dans le message (couvre aussi un throw interne "invalid_grant: ...").
  if (
    (oauthError && /invalid_grant|invalid_client|unauthorized_client|invalid_scope/.test(oauthError)) ||
    /\binvalid_grant\b/.test(message)
  ) {
    return {
      errorClass: "account_issue",
      code: "yt_token_invalid",
      message: "Connexion YouTube expirée ou révoquée — reconnectez votre compte.",
    };
  }

  // Quota videos.insert / limites de débit → réessayer plus tard (pas de retry automatique).
  if ((reason && YT_QUOTA_REASONS.test(reason)) || (reason == null && YT_QUOTA_REASONS.test(message))) {
    return {
      errorClass: "account_issue",
      code: "yt_quota",
      message: "Quota YouTube atteint — réessayez demain (le quota se réinitialise à minuit heure du Pacifique).",
    };
  }

  // Contenu refusé (titre/description/média invalides, traitement échoué) → jamais retenté.
  if ((reason && YT_CONTENT_REASONS.test(reason)) || /yt_processing_failed/.test(message)) {
    return {
      errorClass: "content_rejected",
      code: "yt_content_rejected",
      message: "YouTube a refusé cette vidéo (titre, description ou fichier invalide).",
    };
  }

  // Auth/permission insuffisante (401, ou raison d'authentification) → reconnexion. Couvre le cas où
  // l'utilisateur n'a pas accordé youtube.upload (insufficientPermissions).
  if (code === 401 || (reason && YT_REAUTH_REASONS.test(reason))) {
    return {
      errorClass: "account_issue",
      code: "yt_token_invalid",
      message: "Connexion YouTube expirée ou autorisation insuffisante — reconnectez votre compte.",
    };
  }

  // 403 sans raison reconnue : ni quota, ni auth identifiée. On le traite en refus de contenu (pas de
  // retry) PLUTÔT qu'en reconnexion, pour ne pas mettre à tort tout le compte en pause sur un rejet
  // ponctuel (règle §6.4 : ne jamais retenter un rejet, mais ne pauser le compte que sur un vrai souci
  // de token, qui remonterait en 401/authError déjà traités au-dessus).
  if (code === 403) {
    return {
      errorClass: "content_rejected",
      code: "yt_forbidden",
      message: "YouTube a refusé cette publication (accès interdit pour cette vidéo).",
    };
  }

  // 5xx / indisponibilité / erreur backend Google → transitoire (retry backoff existant).
  if (
    (code !== null && code >= 500) ||
    (status !== null && /UNAVAILABLE|INTERNAL/.test(status)) ||
    /backendError|internalError/.test(message)
  ) {
    return {
      errorClass: "transient",
      code: "yt_server_error",
      message: "Erreur serveur YouTube, nouvelle tentative en cours.",
    };
  }

  return { errorClass: "transient", code: "yt_unknown", message: "Erreur YouTube inattendue, nouvelle tentative en cours." };
}

// ---------------------------------------------------------------------------
// Facebook (Page) — CLAUDE.md §40. Même format d'erreur que l'API Graph d'Instagram :
// { "error": { "message", "type": "OAuthException", "code", "error_subcode", "fbtrace_id" } }, injecté
// dans le message par le provider. On lit code/subcode via extractMetaError (jamais le blob entier).
// ---------------------------------------------------------------------------

/**
 * La vidéo est chez Facebook et publiée (ou en cours de publication) mais pas encore confirmée dans le
 * délai d'attente : ce n'est PAS un échec, et un nouvel essai ne la republie jamais (il reprend
 * seulement la vérification de la même vidéo).
 */
export class FacebookStillProcessingError extends Error {
  readonly videoId: string;
  constructor(videoId: string) {
    super(`fb_processing: Facebook traite encore la vidéo ${videoId}.`);
    this.name = "FacebookStillProcessingError";
    this.videoId = videoId;
  }
}

/** Facebook a abandonné la vidéo (statut « error ») : rien ne sera publié. */
export class FacebookPublishFailedError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`fb_video_error: ${reason}`);
    this.name = "FacebookPublishFailedError";
    this.reason = reason;
  }
}

const FB_REAUTH_SUBCODES = new Set([458, 459, 460, 463, 464, 467]);
const FB_RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80001]);

export function classifyFacebookError(err: unknown): ClassifiedError {
  const message = err instanceof Error ? err.message : String(err);

  if (err instanceof FacebookStillProcessingError || message.startsWith("fb_processing")) {
    return {
      errorClass: "transient",
      code: "fb_processing",
      message: "Facebook traite encore la vidéo — nouvelle vérification en cours, sans republication.",
    };
  }
  if (err instanceof FacebookPublishFailedError || message.startsWith("fb_video_error")) {
    return {
      errorClass: "content_rejected",
      code: "fb_media_invalid",
      message: "Facebook a refusé la vidéo (format, durée ou ratio non acceptés).",
    };
  }

  const { code, subcode } = extractMetaError(message);
  if (code === 190 || (subcode !== null && FB_REAUTH_SUBCODES.has(subcode))) {
    return { errorClass: "account_issue", code: "fb_token_invalid", message: "Connexion Facebook expirée — reconnectez votre Page." };
  }
  // Compte développeur bloqué par Meta : même code 200 qu'un droit manquant, mais reconnecter ne sert à rien.
  if (/Cannot call API for app/i.test(message)) {
    return {
      errorClass: "account_issue",
      code: "fb_app_blocked",
      message:
        "Meta a bloqué votre compte développeur : faites-le vérifier sur developers.facebook.com (e-mail et téléphone), puis cliquez sur « Vérifier » dans Connexions.",
    };
  }
  if (code === 10 || (code !== null && code >= 200 && code <= 299)) {
    return {
      errorClass: "account_issue",
      code: "fb_permission",
      message: "La connexion Facebook n'a pas le droit de publier sur la Page — reconnectez Facebook en acceptant toutes les autorisations.",
    };
  }
  if (code === 368) {
    return {
      errorClass: "account_issue",
      code: "fb_blocked",
      message: "Facebook a temporairement bloqué la publication sur cette Page (règles de la communauté).",
    };
  }
  if (code === 506) {
    return { errorClass: "content_rejected", code: "fb_duplicate", message: "Facebook a refusé une publication identique à une précédente." };
  }
  if (code !== null && FB_RATE_LIMIT_CODES.has(code)) {
    return { errorClass: "transient", code: "fb_rate_limited", message: "Limite de requêtes Facebook atteinte, nouvelle tentative en cours." };
  }
  if (code === 100 || (code !== null && code >= 6000 && code <= 6999)) {
    return { errorClass: "content_rejected", code: "fb_media_invalid", message: "Facebook a refusé ce média ou cette légende (format, durée ou paramètre invalide)." };
  }
  return { errorClass: "transient", code: "fb_unknown", message: "Erreur Facebook inattendue, nouvelle tentative en cours." };
}
