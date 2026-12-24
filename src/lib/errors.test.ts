import { describe, it, expect } from "vitest";
import {
  classifyInstagramError,
  classifyTikTokError,
  classifyYouTubeError,
  needsReauth,
  TikTokPublishFailedError,
  TikTokStillProcessingError,
  classifyFacebookError,
  FacebookPublishFailedError,
  FacebookStillProcessingError,
  isClearRefusal,
} from "@/lib/errors";

describe("classifyInstagramError", () => {
  // Reproduit le vrai message levé par graphFetch : "... (${status}): ${corps JSON brut Meta}".
  const igError = (code: number, subcode?: number, fbtrace = "A1b2C3d4") =>
    new Error(
      `Graph API Instagram échouée (400): {"error":{"message":"boom","code":${code}` +
        (subcode != null ? `,"error_subcode":${subcode}` : "") +
        `,"fbtrace_id":"${fbtrace}"}}`
    );

  it("média pas prêt (9007/2207027) → transitoire", () => {
    const r = classifyInstagramError(igError(9007, 2207027));
    expect(r.errorClass).toBe("transient");
    expect(r.code).toBe("ig_not_ready");
  });

  it("quota (9/2207042) → account_issue", () => {
    const r = classifyInstagramError(igError(9, 2207042));
    expect(r.errorClass).toBe("account_issue");
    expect(r.code).toBe("ig_quota");
  });

  it("token invalide (190) → account_issue + reconnexion", () => {
    const r = classifyInstagramError(igError(190, 463));
    expect(r.errorClass).toBe("account_issue");
    expect(r.code).toBe("ig_token_invalid");
    expect(needsReauth(r.code)).toBe(true);
  });

  it("média non conforme (36000/2207004) → content_rejected", () => {
    const r = classifyInstagramError(igError(36000, 2207004));
    expect(r.errorClass).toBe("content_rejected");
    expect(r.code).toBe("ig_media_invalid");
  });

  it("spam (4/2207051) → content_rejected (pas un rate-limit pour Instagram)", () => {
    const r = classifyInstagramError(igError(4, 2207051));
    expect(r.errorClass).toBe("content_rejected");
    expect(r.code).toBe("ig_spam_flag");
  });

  it("réel d'essai refusé (message Meta mentionnant trial) → content_rejected, jamais retenté", () => {
    const r = classifyInstagramError(
      new Error(
        `Graph API Instagram échouée (400): {"error":{"message":"(#100) Trial reels are not available for this account","type":"OAuthException","code":100,"fbtrace_id":"AbC"}}`
      )
    );
    expect(r.errorClass).toBe("content_rejected");
    expect(r.code).toBe("ig_trial_refused");
  });

  it("« trial » hors du champ message (fbtrace_id) → pas de faux réel d'essai", () => {
    const r = classifyInstagramError(igError(1, undefined, "xTrialx"));
    expect(r.code).not.toBe("ig_trial_refused");
  });

  it("rate-limit app-level (17) → transitoire", () => {
    const r = classifyInstagramError(igError(17));
    expect(r.errorClass).toBe("transient");
    expect(r.code).toBe("ig_rate_limited");
  });

  // RÉGRESSION du bug audité le 09/07 : des chiffres présents dans le fbtrace_id (chaîne opaque) ne
  // doivent JAMAIS déclencher une classification. Ici code=-1 (transitoire) mais fbtrace contient 190/458.
  it("chiffres 190/458 dans le fbtrace_id → NE déclenche PAS ig_token_invalid", () => {
    const r = classifyInstagramError(igError(-1, undefined, "A190x458Z"));
    expect(r.code).toBe("ig_unknown");
    expect(r.errorClass).toBe("transient");
  });

  it("2207008 (temporaire) → nouvel essai, pas un refus du média", () => {
    const err = new Error('Graph API Instagram échouée (400): {"error":{"code":24,"error_subcode":2207008}}');
    expect(classifyInstagramError(err).errorClass).toBe("transient");
  });

  it("média refusé (36001-36004, 352, 9004) → jamais retenté", () => {
    for (const code of [36001, 36002, 36003, 36004, 352, 9004]) {
      const r = classifyInstagramError(new Error(`Graph API Instagram échouée (400): {"error":{"code":${code}}}`));
      expect(r).toMatchObject({ errorClass: "content_rejected", code: "ig_media_invalid" });
    }
  });

  it("droit manquant (10, 200-299) → reconnexion", () => {
    for (const code of [10, 200, 299]) {
      const r = classifyInstagramError(new Error(`Graph API Instagram échouée (403): {"error":{"code":${code}}}`));
      expect(r).toMatchObject({ errorClass: "account_issue", code: "ig_permission" });
      expect(needsReauth(r.code)).toBe(true);
    }
  });

  it("marqueur interne container ERROR → content_rejected (pas de retry)", () => {
    const r = classifyInstagramError(new Error("ig_container_error: le conteneur a échoué"));
    expect(r.errorClass).toBe("content_rejected");
    expect(r.code).toBe("ig_media_invalid");
  });

  it("marqueurs internes container EXPIRED / timeout → transitoire", () => {
    expect(classifyInstagramError(new Error("ig_container_expired: >24h")).errorClass).toBe("transient");
    expect(classifyInstagramError(new Error("ig_container_timeout: délai dépassé")).errorClass).toBe("transient");
  });

  it("erreur non reconnue → transient/ig_unknown", () => {
    const r = classifyInstagramError(new Error("something completely unexpected"));
    expect(r.errorClass).toBe("transient");
    expect(r.code).toBe("ig_unknown");
  });

  it("chaîne sans corps d'erreur structuré → ig_unknown (plus de faux-match sur un 190 nu)", () => {
    const r = classifyInstagramError("just a string with 190 in it");
    expect(r.code).toBe("ig_unknown");
  });
});

describe("classifyInstagramError — couverture refusée (§37)", () => {
  it("ig_cover_retry est passager (nouvel essai sans couverture), même si le message contient ig_container_error", () => {
    const err = new Error("ig_cover_retry: conteneur en échec avec la couverture, nouvel essai sans elle (ig_container_error: …)");
    expect(classifyInstagramError(err)).toMatchObject({ errorClass: "transient", code: "ig_cover_retry" });
  });
});

describe("classifyTikTokError", () => {
  it("classe spam_risk_too_many_posts comme quota (account_issue)", () => {
    const result = classifyTikTokError(new Error("spam_risk_too_many_posts"));
    expect(result.errorClass).toBe("account_issue");
    expect(result.code).toBe("tt_quota");
    expect(needsReauth(result.code)).toBe(false);
  });

  it("classe spam_risk_user_banned_from_posting comme nécessitant une reconnexion", () => {
    const result = classifyTikTokError(new Error("spam_risk_user_banned_from_posting"));
    expect(result.code).toBe("tt_banned");
    expect(needsReauth(result.code)).toBe(true);
  });

  it("classe access_token_invalid comme nécessitant une reconnexion", () => {
    const result = classifyTikTokError(new Error("access_token_invalid"));
    expect(result.code).toBe("tt_token_invalid");
    expect(needsReauth(result.code)).toBe(true);
  });

  it("classe url_ownership_unverified comme content_rejected (jamais retenté)", () => {
    const result = classifyTikTokError(new Error("url_ownership_unverified"));
    expect(result.errorClass).toBe("content_rejected");
  });

  it("retombe sur transient/tt_unknown pour une erreur non reconnue", () => {
    const result = classifyTikTokError(new Error("mystery failure"));
    expect(result.errorClass).toBe("transient");
    expect(result.code).toBe("tt_unknown");
  });

  it("traitement TikTok trop long → transitoire tt_processing (reprise sans renvoi)", () => {
    const result = classifyTikTokError(new TikTokStillProcessingError("pub_123"));
    expect(result.errorClass).toBe("transient");
    expect(result.code).toBe("tt_processing");
  });

  it("fail_reason de statut FAILED : fichier refusé → content_rejected (jamais retenté)", () => {
    for (const reason of ["file_format_check_failed", "duration_check_failed", "frame_rate_check_failed", "picture_size_check_failed"]) {
      const result = classifyTikTokError(new TikTokPublishFailedError(reason));
      expect(result.errorClass).toBe("content_rejected");
      expect(result.code).toBe("tt_media_rejected");
    }
  });

  it("fail_reason auth_removed → reconnexion ; spam_risk_too_many_posts → quota ; internal → transitoire", () => {
    const auth = classifyTikTokError(new TikTokPublishFailedError("auth_removed"));
    expect(auth.code).toBe("tt_token_invalid");
    expect(needsReauth(auth.code)).toBe(true);
    expect(classifyTikTokError(new TikTokPublishFailedError("spam_risk_too_many_posts")).code).toBe("tt_quota");
    expect(classifyTikTokError(new TikTokPublishFailedError("spam_risk_text")).code).toBe("tt_spam_risk");
    expect(classifyTikTokError(new TikTokPublishFailedError("internal")).errorClass).toBe("transient");
  });

  it("refresh token refusé (invalid_grant) → reconnexion requise, pas de retry inutile", () => {
    const result = classifyTikTokError(new Error("Refresh token TikTok refusé : invalid_grant — Refresh token is invalid"));
    expect(result.code).toBe("tt_token_invalid");
    expect(needsReauth(result.code)).toBe(true);
  });
});

describe("classifyYouTubeError", () => {
  // Corps d'erreur RÉELS de Google injectés dans le message par le provider (throw new Error("... : ${body}")).
  // Format OAuth : `error` = chaîne. Format API googleapis : `error` = objet { code, status, errors:[{reason}] }.
  const oauthErr = (error: string, status = 400) =>
    new Error(
      `Refresh token YouTube échoué (${status}): {"error":"${error}","error_description":"Token has been expired or revoked."}`
    );
  const apiErr = (code: number, reason: string, status: string) =>
    new Error(
      `Initialisation upload YouTube échouée (${code}): ` +
        JSON.stringify({
          error: { code, message: "boom", errors: [{ message: "boom", domain: "global", reason }], status },
        })
    );

  it("OAuth invalid_grant (refresh/échange refusé) → reconnexion", () => {
    const r = classifyYouTubeError(oauthErr("invalid_grant"));
    expect(r.errorClass).toBe("account_issue");
    expect(r.code).toBe("yt_token_invalid");
    expect(needsReauth(r.code)).toBe(true);
  });

  it("quotaExceeded (403) → quota, message FR exact, PAS de reconnexion", () => {
    const r = classifyYouTubeError(apiErr(403, "quotaExceeded", "PERMISSION_DENIED"));
    expect(r.errorClass).toBe("account_issue");
    expect(r.code).toBe("yt_quota");
    expect(needsReauth(r.code)).toBe(false);
    expect(r.message).toBe(
      "Quota YouTube atteint — réessayez demain (le quota se réinitialise à minuit heure du Pacifique)."
    );
  });

  it("uploadLimitExceeded / rateLimitExceeded / dailyLimitExceeded → quota", () => {
    expect(classifyYouTubeError(apiErr(403, "uploadLimitExceeded", "RESOURCE_EXHAUSTED")).code).toBe("yt_quota");
    expect(classifyYouTubeError(apiErr(429, "rateLimitExceeded", "RESOURCE_EXHAUSTED")).code).toBe("yt_quota");
    expect(classifyYouTubeError(apiErr(403, "dailyLimitExceeded", "RESOURCE_EXHAUSTED")).code).toBe("yt_quota");
  });

  it("503 backend (UNAVAILABLE) → transitoire (retry backoff)", () => {
    const r = classifyYouTubeError(apiErr(503, "backendError", "UNAVAILABLE"));
    expect(r.errorClass).toBe("transient");
    expect(r.code).toBe("yt_server_error");
  });

  it("401 / autorisation insuffisante → reconnexion", () => {
    expect(classifyYouTubeError(apiErr(401, "authError", "UNAUTHENTICATED")).code).toBe("yt_token_invalid");
    expect(classifyYouTubeError(apiErr(403, "insufficientPermissions", "PERMISSION_DENIED")).code).toBe(
      "yt_token_invalid"
    );
  });

  it("aucune chaîne (youtubeSignupRequired) → yt_no_channel + reconnexion", () => {
    const r = classifyYouTubeError(
      new Error("youtubeSignupRequired: aucune chaîne YouTube associée à ce compte Google.")
    );
    expect(r.code).toBe("yt_no_channel");
    expect(needsReauth(r.code)).toBe(true);
  });

  it("contenu invalide (invalidTitle) → content_rejected (jamais retenté)", () => {
    const r = classifyYouTubeError(apiErr(400, "invalidTitle", "INVALID_ARGUMENT"));
    expect(r.errorClass).toBe("content_rejected");
    expect(r.code).toBe("yt_content_rejected");
  });

  it("403 nu sans raison connue → content_rejected (ne met PAS le compte en pause)", () => {
    const r = classifyYouTubeError(apiErr(403, "forbidden", "PERMISSION_DENIED"));
    expect(r.errorClass).toBe("content_rejected");
    expect(r.code).toBe("yt_forbidden");
    expect(needsReauth(r.code)).toBe(false);
  });

  it("erreur non reconnue → transient/yt_unknown", () => {
    const r = classifyYouTubeError(new Error("something completely unexpected"));
    expect(r.errorClass).toBe("transient");
    expect(r.code).toBe("yt_unknown");
  });
});

describe("isClearRefusal", () => {
  it("refus 4xx ou connexion jamais établie : rien n'est parti ; tout le reste laisse un doute", () => {
    expect(isClearRefusal(new Error('Facebook 1/photos a échoué (400): {"error":{}}'))).toBe(true);
    expect(isClearRefusal(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBe(true);
    for (const err of [
      new Error("Facebook 1/photos a échoué (500): {}"),
      new Error("Facebook 1/photos a échoué (408): {}"),
      // Un « (400) » dans le corps de la réponse n'est pas le code HTTP.
      new Error('Facebook 1/photos a échoué (500): {"error":{"message":"upstream (400)"}}'),
      new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
      new DOMException("The operation was aborted due to timeout", "TimeoutError"),
    ]) {
      expect(isClearRefusal(err)).toBe(false);
    }
  });
});

describe("needsReauth", () => {
  it("retourne false pour un code inconnu", () => {
    expect(needsReauth("not_a_real_code")).toBe(false);
  });
});

describe("classifyFacebookError (§40)", () => {
  const graph = (code: number, subcode?: number) =>
    new Error(
      `Facebook 123/video_reels a échoué (400): ${JSON.stringify({
        error: { message: "x", type: "OAuthException", code, ...(subcode ? { error_subcode: subcode } : {}), fbtrace_id: "A190x458Z" },
      })}`
    );

  it("jeton invalide ou droits manquants → reconnexion (compte mis en pause)", () => {
    expect(classifyFacebookError(graph(190))).toMatchObject({ code: "fb_token_invalid", errorClass: "account_issue" });
    expect(classifyFacebookError(graph(102, 463)).code).toBe("fb_token_invalid");
    expect(classifyFacebookError(graph(200)).code).toBe("fb_permission");
    expect(classifyFacebookError(graph(10)).code).toBe("fb_permission");
    expect(needsReauth("fb_token_invalid")).toBe(true);
    expect(needsReauth("fb_permission")).toBe(true);
  });

  // Texte réel reçu en décembre 2026 : même code 200 qu'un droit manquant, mais reconnecter ne sert à rien.
  it("compte développeur bloqué par Meta → message dédié, compte signalé", () => {
    const blocked = classifyFacebookError(
      new Error(
        'Facebook 123 a échoué (403): {"error":{"message":"(#200) Cannot call API for app 111 on behalf of user 222","type":"OAuthException","code":200}}'
      )
    );
    expect(blocked).toMatchObject({ code: "fb_app_blocked", errorClass: "account_issue" });
    expect(blocked.message).toMatch(/developers\.facebook\.com/);
    expect(needsReauth("fb_app_blocked")).toBe(true);
  });

  it("blocage, doublon, limite de débit, média refusé, inconnu", () => {
    expect(classifyFacebookError(graph(368))).toMatchObject({ code: "fb_blocked", errorClass: "account_issue" });
    expect(needsReauth("fb_blocked")).toBe(false);
    expect(classifyFacebookError(graph(506))).toMatchObject({ code: "fb_duplicate", errorClass: "content_rejected" });
    expect(classifyFacebookError(graph(32))).toMatchObject({ code: "fb_rate_limited", errorClass: "transient" });
    expect(classifyFacebookError(graph(100))).toMatchObject({ code: "fb_media_invalid", errorClass: "content_rejected" });
    expect(classifyFacebookError(graph(6001)).code).toBe("fb_media_invalid");
    expect(classifyFacebookError(new TypeError("fetch failed"))).toMatchObject({ code: "fb_unknown", errorClass: "transient" });
  });

  it("vidéo encore en traitement (sans republication) / abandonnée par Facebook", () => {
    expect(classifyFacebookError(new FacebookStillProcessingError("v1"))).toMatchObject({ code: "fb_processing", errorClass: "transient" });
    expect(classifyFacebookError(new FacebookPublishFailedError("ratio"))).toMatchObject({
      code: "fb_media_invalid",
      errorClass: "content_rejected",
    });
  });

  it("un chiffre dans le fbtrace_id ne fait jamais passer pour un jeton invalide", () => {
    expect(classifyFacebookError(graph(1)).code).toBe("fb_unknown");
  });
});
