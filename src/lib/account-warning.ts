import { accountFullName, platformName } from "@/lib/social-accounts";

/**
 * Avertissement à montrer quand on programme sur un compte à reconnecter. On prévient sans jamais bloquer :
 * le compte peut être réparé d'ici l'heure prévue. null = rien à signaler.
 */
export function accountWarning(account: {
  status: string;
  platform: string;
  username: string;
  label?: string | null;
}): string | null {
  if (account.status === "ACTIVE") return null;
  const name = accountFullName({ ...account, label: account.label ?? null });
  return `${platformName(account.platform)} : le compte ${name} est à reconnecter, la publication risque d'échouer. Allez dans Connexions → « Reconnecter ».`;
}
