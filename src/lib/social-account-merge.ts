import "server-only";
import { db } from "@/lib/db";
import { tiktokReplacementOf } from "@/lib/social-accounts";

class MergeRefused extends Error {}

/**
 * Fusionne un compte TikTok déconnecté avec la connexion qui l'a remplacé (§45). La ligne ANCIENNE est
 * gardée (donc sa place de compte principal, son nom et tout son historique) : elle reçoit l'identifiant et
 * les jetons de la nouvelle, ainsi que ses publications ; la nouvelle ligne est ensuite supprimée.
 *
 * Supprimer un compte supprime ses publications en cascade : tout tient dans UNE transaction, et changer
 * d'abord `platformAccountId` (colonne unique) verrouille la ligne à supprimer contre toute nouvelle
 * publication ou rotation de jeton concurrente jusqu'à la fin.
 */
export async function mergeReplacedTikTokAccount(
  userId: string,
  oldAccountId: string
): Promise<{ error?: string; movedTargets?: number }> {
  try {
    return await db.$transaction(
      async (tx) => {
        const accounts = await tx.socialAccount.findMany({ where: { userId, platform: "TIKTOK" } });
        const old = accounts.find((a) => a.id === oldAccountId);
        const current = tiktokReplacementOf(accounts, oldAccountId);
        if (!old || !current) {
          throw new MergeRefused("Aucun compte TikTok connecté ne remplace celui-ci : rien à fusionner.");
        }

        const locked = await tx.socialAccount.updateMany({
          where: { id: current.id, userId, status: "ACTIVE", platformAccountId: current.platformAccountId },
          data: { platformAccountId: `merging:${current.id}` },
        });
        if (locked.count !== 1) throw new MergeRefused("Ce compte vient de changer : rechargez la page et réessayez.");

        const sending = await tx.postTarget.count({
          where: { socialAccountId: { in: [old.id, current.id] }, status: "PROCESSING" },
        });
        if (sending > 0) throw new MergeRefused("Un envoi TikTok est en cours : réessayez dans quelques minutes.");

        // Relu APRÈS le verrou : les jetons TikTok changent à chaque rafraîchissement.
        const fresh = await tx.socialAccount.findUniqueOrThrow({ where: { id: current.id } });
        const moved = await tx.postTarget.updateMany({
          where: { socialAccountId: current.id },
          data: { socialAccountId: old.id },
        });
        await tx.socialAccount.delete({ where: { id: current.id } });
        await tx.socialAccount.update({
          where: { id: old.id },
          data: {
            platformAccountId: current.platformAccountId,
            username: fresh.username,
            displayName: fresh.displayName,
            label: old.label ?? fresh.label,
            // La ligne supprimée était peut-être le compte principal choisi : le choix suit le compte.
            isPrincipal: old.isPrincipal || fresh.isPrincipal,
            avatarUrl: fresh.avatarUrl,
            accountType: fresh.accountType,
            accessTokenEnc: fresh.accessTokenEnc,
            refreshTokenEnc: fresh.refreshTokenEnc,
            tokenExpiresAt: fresh.tokenExpiresAt,
            refreshExpiresAt: fresh.refreshExpiresAt,
            grantedScopes: fresh.grantedScopes,
            metadata: fresh.metadata ?? {},
            status: fresh.status,
            lastCheckedAt: fresh.lastCheckedAt,
          },
        });
        await tx.activityLog.create({
          data: {
            userId,
            entityType: "SocialAccount",
            entityId: old.id,
            action: "tiktok_accounts_merged",
            detail: { username: fresh.username, removedAccountId: current.id, movedTargets: moved.count },
          },
        });
        return { movedTargets: moved.count };
      },
      { timeout: 15_000 }
    );
  } catch (err) {
    if (err instanceof MergeRefused) return { error: err.message };
    throw err;
  }
}
