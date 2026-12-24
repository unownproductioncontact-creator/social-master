import "server-only";
import { db } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import { refreshTikTokToken } from "@/lib/providers/tiktok";

/** Marge par défaut : couvre un envoi complet (upload + jusqu'à 5 min d'attente de livraison). */
const DEFAULT_MIN_VALIDITY_MS = 15 * 60 * 1000;

export type TikTokAccountTokens = {
  id: string;
  accessTokenEnc: string;
  refreshTokenEnc: string | null;
  tokenExpiresAt: Date | null;
};

// Renouvellements en cours, par compte. Sur `globalThis` : le worker et les pages sont compilés à part mais
// tournent dans le même processus, ils doivent partager la même liste.
declare global {
  var tiktokTokenRefreshes: Map<string, Promise<string>> | undefined;
}
const refreshes = (globalThis.tiktokTokenRefreshes ??= new Map<string, Promise<string>>());

function stillValid(account: TikTokAccountTokens, minValidityMs: number): boolean {
  const expiresAt = account.tokenExpiresAt?.getTime();
  return !account.refreshTokenEnc || expiresAt === undefined || expiresAt - Date.now() > minValidityMs;
}

/**
 * Jeton d'accès TikTok utilisable tout de suite. Il ne vit que 24 h et le cron de rafraîchissement
 * (4h UTC) tombe pendant la veille nocturne du service (CLAUDE.md §21) : sans ceci, un envoi l'après-midi
 * partait avec un jeton expiré (constaté le 01/10/2026). On rafraîchit donc juste avant usage quand il
 * expire dans moins de `minValidityMs`, en stockant le refresh_token renvoyé (rotation TikTok).
 *
 * Un seul renouvellement à la fois par compte : le jeton de renouvellement change à chaque usage, deux
 * demandes simultanées (publication + lecture d'un post) enverraient le même et l'une serait refusée.
 */
export async function freshTikTokAccessToken(
  account: TikTokAccountTokens,
  minValidityMs = DEFAULT_MIN_VALIDITY_MS
): Promise<string> {
  if (stillValid(account, minValidityMs)) return decryptToken(account.accessTokenEnc);

  const running = refreshes.get(account.id);
  if (running) return running;
  const refresh = refreshAccount(account, minValidityMs).finally(() => refreshes.delete(account.id));
  refreshes.set(account.id, refresh);
  return refresh;
}

function readTokens(accountId: string): Promise<TikTokAccountTokens | null> {
  return db.socialAccount.findUnique({
    where: { id: accountId },
    select: { id: true, accessTokenEnc: true, refreshTokenEnc: true, tokenExpiresAt: true },
  });
}

async function refreshAccount(account: TikTokAccountTokens, minValidityMs: number): Promise<string> {
  // L'appelant a pu lire le compte avant un renouvellement déjà terminé : repartir de ce que dit la base.
  const current = (await readTokens(account.id)) ?? account;
  if (!current.refreshTokenEnc || stillValid(current, minValidityMs)) return decryptToken(current.accessTokenEnc);
  const usedRefreshToken = current.refreshTokenEnc;

  let refreshed: Awaited<ReturnType<typeof refreshTikTokToken>>;
  try {
    refreshed = await refreshTikTokToken(decryptToken(usedRefreshToken));
    if (!refreshed.access_token || !refreshed.refresh_token) {
      // TikTok peut répondre 200 avec { error: "invalid_grant", … } : jamais stocker un jeton vide.
      const { error, error_description } = refreshed as { error?: string; error_description?: string };
      throw new Error(`Refresh token TikTok refusé : ${error ?? "réponse sans jeton"} — ${error_description ?? ""}`);
    }
  } catch (err) {
    // Refus : une autre instance (déploiement en cours) ou une reconnexion a peut-être déjà remplacé le jeton.
    const latest = await readTokens(account.id).catch(() => null);
    if (latest?.refreshTokenEnc && latest.refreshTokenEnc !== usedRefreshToken && stillValid(latest, 0)) {
      return decryptToken(latest.accessTokenEnc);
    }
    throw err;
  }

  const now = Date.now();
  // Écrit seulement si le jeton en base est toujours celui qu'on a utilisé : sinon on écraserait le bon.
  await db.socialAccount.updateMany({
    where: { id: account.id, refreshTokenEnc: usedRefreshToken },
    data: {
      accessTokenEnc: encryptToken(refreshed.access_token),
      refreshTokenEnc: encryptToken(refreshed.refresh_token),
      tokenExpiresAt: new Date(now + refreshed.expires_in * 1000),
      refreshExpiresAt: new Date(now + refreshed.refresh_expires_in * 1000),
      lastCheckedAt: new Date(),
    },
  });
  return refreshed.access_token;
}
