import { accountFullName, platformName } from "@/lib/social-accounts";

/**
 * Phrase à montrer quand on programme sur un compte qui ne marchera sans doute pas (connexion à refaire),
 * null si le compte est actif. On avertit, on ne bloque jamais : le compte peut être reconnecté d'ici là.
 */
export function accountWarning(account: { status: string; platform: string; username: string; label?: string | null }): string | null {
  if (account.status === "ACTIVE") return null;
  const network = platformName(account.platform);
  const name = accountFullName({ platform: account.platform, username: account.username, label: account.label ?? null });
  return `Le compte ${network} ${name} doit être reconnecté (Connexions → ${network} → « Reconnecter ») : sans cela, la publication risque d'échouer.`;
}
