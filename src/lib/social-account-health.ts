import "server-only";
import { db } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import {
  classifyFacebookError,
  classifyInstagramError,
  classifyTikTokError,
  classifyYouTubeError,
  needsReauth,
  type ClassifiedError,
} from "@/lib/errors";
import { fetchInstagramProfile } from "@/lib/providers/instagram";
import { fetchTikTokUserInfo } from "@/lib/providers/tiktok";
import { freshTikTokAccessToken } from "@/lib/tiktok-token";
import { fetchYouTubeChannel, refreshYouTubeAccessToken } from "@/lib/providers/youtube";
import { fetchFacebookPage } from "@/lib/providers/facebook";
import type { SocialAccount } from "@/generated/prisma/client";

/** Erreur d'un appel fait avec le jeton d'un compte, classée avec les règles de son réseau. */
export function classifyAccountError(platform: string, err: unknown): ClassifiedError {
  if (platform === "TIKTOK") return classifyTikTokError(err);
  if (platform === "YOUTUBE") return classifyYouTubeError(err);
  if (platform === "FACEBOOK") return classifyFacebookError(err);
  return classifyInstagramError(err);
}

/** Lecture légère du compte sur son réseau avec le jeton enregistré. Lève l'erreur du réseau si elle échoue. */
export async function probeSocialAccount(account: SocialAccount): Promise<void> {
  if (account.platform === "INSTAGRAM") {
    await fetchInstagramProfile(decryptToken(account.accessTokenEnc));
  } else if (account.platform === "YOUTUBE") {
    // L'access token Google (~1h) est presque toujours périmé au moment du check : on rafraîchit
    // d'abord (et on persiste le token frais), puis on lit la chaîne — sinon 401 systématique.
    if (!account.refreshTokenEnc) {
      throw new Error("invalid_grant: aucun jeton de rafraîchissement YouTube stocké (reconnexion requise).");
    }
    const refreshed = await refreshYouTubeAccessToken(decryptToken(account.refreshTokenEnc));
    await db.socialAccount.update({
      where: { id: account.id },
      data: {
        accessTokenEnc: encryptToken(refreshed.access_token),
        // Google ne fait normalement PAS tourner le refresh token ; on restocke par prudence s'il revient.
        ...(refreshed.refresh_token ? { refreshTokenEnc: encryptToken(refreshed.refresh_token) } : {}),
        tokenExpiresAt: new Date(Date.now() + refreshed.expires_in * 1000),
      },
    });
    await fetchYouTubeChannel(refreshed.access_token);
  } else if (account.platform === "FACEBOOK") {
    // Page Facebook (§40) : lecture de la Page avec son jeton (sans expiration).
    await fetchFacebookPage(account.platformAccountId, decryptToken(account.accessTokenEnc));
  } else {
    // Le jeton TikTok ne vit que 24 h : le lire tel quel déclarait coupé un compte sain le soir.
    await fetchTikTokUserInfo(await freshTikTokAccessToken(account));
  }
}

/** Le réseau refuse vraiment ce compte : à reconnecter, avec la raison brute au journal. */
export async function markNeedsReauth(account: SocialAccount, action: string, message: string): Promise<void> {
  // updateMany : un compte supprimé entre-temps ne doit pas interrompre l'entretien des autres.
  await db.socialAccount.updateMany({ where: { id: account.id }, data: { status: "NEEDS_REAUTH", lastCheckedAt: new Date() } });
  await db.activityLog.create({
    data: {
      userId: account.userId,
      entityType: "SocialAccount",
      entityId: account.id,
      action: `${account.platform.toLowerCase()}_${action}`,
      detail: { message },
    },
  });
}

export type HealthResult = { ok: boolean; message: string };

/**
 * « Vérifier » : le compte répond-il avec le jeton enregistré ? Il ne passe « à reconnecter » que sur un vrai
 * refus du réseau ; une panne ou une limite passagère ne change rien et le dit.
 */
export async function checkSocialAccountHealth(accountId: string): Promise<HealthResult> {
  const account = await db.socialAccount.findUnique({ where: { id: accountId } });
  if (!account) return { ok: false, message: "Compte introuvable." };

  try {
    await probeSocialAccount(account);
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Erreur inconnue";
    const { code, message } = classifyAccountError(account.platform, err);
    if (needsReauth(code)) {
      await markNeedsReauth(account, "health_check_failed", raw);
      return { ok: false, message };
    }
    console.error(`[health] vérification ${account.platform} impossible (${code}) : ${raw}`);
    return { ok: false, message: "Vérification impossible pour l'instant : réessayez dans quelques minutes. Rien n'a été changé." };
  }
  await db.socialAccount.update({ where: { id: accountId }, data: { status: "ACTIVE", lastCheckedAt: new Date() } });
  return { ok: true, message: "Le compte répond : la connexion fonctionne." };
}
