import { accountFullName, platformName } from "@/lib/social-accounts";

/**
 * Avertissement à afficher à côté d'un compte qui ne peut pas publier (connexion expirée ou révoquée),
 * null si tout va bien. On AVERTIT sans bloquer : le compte peut être reconnecté avant l'heure prévue.
 */
export function accountWarning(account: {
  status: string;
  platform: string;
  username: string;
  label?: string | null;
}): string | null {
  if (account.status === "ACTIVE") return null;
  const name = accountFullName({ ...account, label: account.label ?? null });
  return `${platformName(account.platform)} ${name} : connexion expirée. Reconnectez ce compte dans Connexions, sinon la publication échouera.`;
}
