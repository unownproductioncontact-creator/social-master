import { accountWarning } from "@/lib/account-warning";
import {
  ACCOUNT_PLATFORMS,
  accountDisplayName,
  accountsOf,
  principalAccount,
  type AccountLike,
  type AccountPlatform,
} from "@/lib/social-accounts";

/**
 * Comptes tels que les écrans les montrent (CLAUDE.md §44) — module PUR, importable partout. But : ne
 * jamais laisser un doute sur la chaîne qui va publier.
 */

export type ChannelAccount = {
  id: string;
  platform: AccountPlatform;
  /** @pseudo, ou nom de la Page Facebook. */
  name: string;
  /** Connexion à refaire (accountWarning), null si le compte peut publier. */
  warning: string | null;
};

export type ChannelGroup = { title: string; accounts: ChannelAccount[] };

const MAIN_GROUP_TITLE = "Comptes principaux";

/**
 * Comptes regroupés par chaîne : même nom donné = même chaîne ; les comptes principaux sans nom ensemble ;
 * un autre compte sans nom forme son propre groupe (rien ne dit à quelle chaîne il appartient).
 */
export function channelGroups(accounts: readonly (AccountLike & { status: string })[]): ChannelGroup[] {
  const groups = new Map<string, ChannelGroup>();
  for (const platform of ACCOUNT_PLATFORMS) {
    const principalId = principalAccount(accounts, platform)?.id;
    for (const account of accountsOf(accounts, platform)) {
      const handle = accountDisplayName({ ...account, label: null });
      const title = account.label?.trim() || (account.id === principalId ? MAIN_GROUP_TITLE : handle);
      const key = title.toLowerCase();
      const group = groups.get(key) ?? { title, accounts: [] };
      group.accounts.push({ id: account.id, platform, name: handle, warning: accountWarning(account) });
      groups.set(key, group);
    }
  }
  return [...groups.values()];
}

/**
 * Nom à écrire à côté d'un réseau : le nom donné, sinon @pseudo dès que ce réseau a plusieurs comptes.
 * Un seul compte sans nom → null : rien à distinguer.
 */
export function accountTagger(accounts: readonly { platform: string }[]) {
  return (account: { platform: string; username: string; label: string | null }): string | null =>
    account.label?.trim() || accounts.filter((a) => a.platform === account.platform).length > 1
      ? accountDisplayName(account)
      : null;
}
