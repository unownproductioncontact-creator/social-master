import "server-only";
import { db } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import { appUrl } from "@/lib/app-url";
import { needsReauth, REAUTH_CODES } from "@/lib/errors";
import { refreshLongLivedToken } from "@/lib/providers/instagram";
import { classifyAccountError, markNeedsReauth, probeSocialAccount } from "@/lib/social-account-health";
import { accountFullName, platformName } from "@/lib/social-accounts";
import { freshTikTokAccessToken } from "@/lib/tiktok-token";
import { notifyTelegram } from "@/lib/telegram";
import type { SocialAccount } from "@/generated/prisma/client";

const DAY_MS = 24 * 3600 * 1000;
// Jeton de 60 jours : 25 jours de marge = 25 nuits pour rattraper une panne d'Instagram ou une app arrêtée.
// Instagram exige un jeton âgé d'au moins 24 h : à 25 jours de la fin, il en a déjà 35.
const IG_REFRESH_THRESHOLD_DAYS = 25;
const TIKTOK_REFRESH_THRESHOLD_HOURS = 6; // access token = 24h, on rafraîchit plusieurs fois par jour
// Refus de PUBLIER qu'une lecture ne voit pas : le compte répond, et la prochaine publication échouerait encore.
const PUBLISH_ONLY_REFUSALS = ["ig_permission", "ig_restricted", "tt_banned", "fb_permission"];

/**
 * Entretien des connexions, chaque jour et à chaque démarrage : renouvelle les jetons qui approchent de leur
 * fin, lit la Page Facebook, et réessaie les comptes « à reconnecter » (une panne passée se répare seule).
 * Relançable sans risque : rien n'est renouvelé deux fois, et on ne prévient qu'au changement d'état.
 */
export async function runTokenRefresh(): Promise<void> {
  const accounts = await db.socialAccount.findMany({ where: { status: { in: ["ACTIVE", "NEEDS_REAUTH"] } } });

  for (const account of accounts) {
    try {
      if (account.status === "NEEDS_REAUTH") {
        await retryBrokenAccount(account);
      } else if (account.platform === "INSTAGRAM") {
        await maybeRefreshInstagram(account);
      } else if (account.platform === "YOUTUBE") {
        // V1 (CLAUDE.md §25) : NO-OP explicite pour YouTube. L'access token Google (~1h) est rafraîchi
        // JUSTE avant chaque publication (worker/publish-job.ts), et Google ne fait pas tourner le
        // refresh token → rien à anticiper ici. Surtout NE PAS router un compte YouTube vers TikTok (il
        // enverrait le refresh token Google à l'endpoint TikTok → échec → NEEDS_REAUTH à tort).
      } else if (account.platform === "FACEBOOK") {
        // Un jeton de Page n'expire pas (§40), mais Meta peut couper l'accès (jeton retiré, compte développeur
        // bloqué) : une lecture par passage, pour l'apprendre avant le prochain post et non après.
        await probeSocialAccount(account);
        await db.socialAccount.update({ where: { id: account.id }, data: { lastCheckedAt: new Date() } });
      } else {
        await freshTikTokAccessToken(account, TIKTOK_REFRESH_THRESHOLD_HOURS * 3600 * 1000);
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : "Erreur inconnue";
      const { code, message } = classifyAccountError(account.platform, err);
      if (!needsReauth(code)) {
        // Panne réseau, 5xx, limite : le jeton est peut-être bon, on réessaiera au prochain passage.
        console.error(`[token-refresh] ${account.platform} ${account.id} : erreur passagère (${code}) : ${raw}`);
        continue;
      }
      if (account.status === "NEEDS_REAUTH") continue; // déjà signalé
      await markNeedsReauth(account, "refresh_failed", raw);
      await notifyTelegram(await brokenMessage(account, message), { userId: account.userId });
    }
  }
}

/** Compte « à reconnecter » : on relit le réseau et, s'il répond, le compte redevient actif tout seul. */
async function retryBrokenAccount(account: SocialAccount): Promise<void> {
  // Jeton arrivé à sa fin : plus rien à essayer, seule une reconnexion répare.
  const deadline = account.platform === "INSTAGRAM" ? account.tokenExpiresAt : account.refreshExpiresAt;
  if (deadline && deadline.getTime() <= Date.now()) return;
  // Publication refusée : seules une reconnexion, « Vérifier » ou une publication réussie lèvent l'alerte.
  if (await publishingWasRefused(account)) return;

  await probeSocialAccount(account);
  await db.socialAccount.update({ where: { id: account.id }, data: { status: "ACTIVE", lastCheckedAt: new Date() } });
  await notifyTelegram(`✅ ${platformName(account.platform)} ${accountFullName(account)} répond de nouveau : rien à faire.`, {
    userId: account.userId,
  });
  if (account.platform === "INSTAGRAM") await maybeRefreshInstagram(account);
}

/** Le compte est-il « à reconnecter » à cause d'une publication refusée, et non d'un jeton refusé depuis ? */
async function publishingWasRefused(account: SocialAccount): Promise<boolean> {
  const refused = await db.postTarget.findFirst({
    where: { socialAccountId: account.id, status: "FAILED", errorCode: { in: [...REAUTH_CODES] } },
    orderBy: { updatedAt: "desc" },
    select: { updatedAt: true, errorCode: true },
  });
  if (!refused?.errorCode || !PUBLISH_ONLY_REFUSALS.includes(refused.errorCode)) return false;
  const prefix = account.platform.toLowerCase();
  const tokenRefusedSince = await db.activityLog.count({
    where: {
      entityType: "SocialAccount",
      entityId: account.id,
      action: { in: [`${prefix}_refresh_failed`, `${prefix}_health_check_failed`] },
      createdAt: { gt: refused.updatedAt },
    },
  });
  return tokenRefusedSince === 0;
}

async function brokenMessage(account: SocialAccount, message: string): Promise<string> {
  const upcoming = await db.postTarget.count({
    where: { socialAccountId: account.id, status: "PENDING", post: { status: "SCHEDULED" } },
  });
  const atRisk = upcoming > 0 ? `\nPublications programmées sur ce compte : ${upcoming}.` : "";
  return `⚠️ ${platformName(account.platform)} ${accountFullName(account)} : ${message}${atRisk}\n\n${appUrl()}/connections`;
}

async function maybeRefreshInstagram(account: SocialAccount): Promise<void> {
  if (!account.tokenExpiresAt) return;
  if (account.tokenExpiresAt.getTime() - Date.now() > IG_REFRESH_THRESHOLD_DAYS * DAY_MS) return;

  const refreshed = await refreshLongLivedToken(decryptToken(account.accessTokenEnc));

  await db.socialAccount.update({
    where: { id: account.id },
    data: {
      accessTokenEnc: encryptToken(refreshed.access_token),
      tokenExpiresAt: new Date(Date.now() + refreshed.expires_in * 1000),
      lastCheckedAt: new Date(),
    },
  });
}
