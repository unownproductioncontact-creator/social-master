import type { AccountPlatform } from "@/lib/social-accounts";
import type { ChannelGroup } from "@/lib/account-view";

/** Règles PURES de l'écran « Créer / modifier un post » (post-composer-form.tsx), testables sans navigateur. */

/** Compte choisi pour chaque réseau coché ; réseau absent = pas de publication dessus. */
export type Destinations = Partial<Record<AccountPlatform, string>>;

/**
 * Cases cochées à l'ouverture. Un post existant ou dupliqué garde ses comptes. Un nouveau post coche tout
 * SEULEMENT si aucun réseau n'a plusieurs comptes : avec deux chaînes, une case cochée d'avance (y compris
 * sur un réseau à compte unique) envoie en public sur la mauvaise chaîne.
 */
export function initialDestinations(channels: readonly ChannelGroup[], saved?: Destinations): Destinations {
  const accounts = channels.flatMap((c) => c.accounts);
  if (saved) {
    return Object.fromEntries(
      Object.entries(saved).filter(([platform, id]) => accounts.some((a) => a.platform === platform && a.id === id))
    );
  }
  const single = new Set(accounts.map((a) => a.platform)).size === accounts.length;
  return single ? Object.fromEntries(accounts.map((a) => [a.platform, a.id])) : {};
}

/**
 * Cibles à montrer dans l'éditeur d'un brouillon, une par réseau. Un réseau peut être déjà publié sur un compte
 * et en attente sur un autre : c'est la publication en attente qu'on modifie, sinon enregistrer la supprimerait.
 * `served` = réseaux où il ne reste rien à publier (case verrouillée).
 */
export function editableTargets<T extends { platform: string; status: string }>(targets: readonly T[]): { targets: T[]; served: string[] } {
  const isServed = (t: T) => t.status === "PUBLISHED" || t.status === "SENT_TO_INBOX";
  const pending = targets.filter((t) => !isServed(t));
  const served = targets.filter((t) => isServed(t) && !pending.some((p) => p.platform === t.platform));
  return { targets: [...pending, ...served], served: [...new Set(served.map((t) => t.platform))] };
}

/** Coche ou décoche un compte. Un post a une seule publication par réseau : cocher un compte remplace l'autre. */
export function toggleDestination(
  current: Destinations,
  account: { id: string; platform: AccountPlatform },
  checked: boolean
): Destinations {
  const next = { ...current };
  if (checked) next[account.platform] = account.id;
  else if (next[account.platform] === account.id) delete next[account.platform];
  return next;
}

/**
 * Clic sur un média : il REMPLACE le média choisi ; en mode « plusieurs médias » il s'ajoute (ou se retire).
 * Ajouter par défaut transformait un post vidéo en carrousel sans que cela se voie.
 */
export function nextMediaSelection(selected: readonly string[], id: string, several: boolean): string[] {
  if (selected.includes(id)) return selected.filter((m) => m !== id);
  return several ? [...selected, id] : [id];
}

export type SaveThenRunResult =
  | { step: "save"; error: string }
  | { step: "run"; postId: string; error: string }
  | { step: "done"; postId: string };

/**
 * Enregistre les modifications de l'écran, PUIS programme ou publie : jamais l'ancienne version à leur place.
 * Un enregistrement refusé arrête tout. `postId` connu et rien de modifié → pas d'enregistrement inutile.
 */
export async function saveThenRun(steps: {
  postId?: string;
  modified: boolean;
  save: () => Promise<{ error?: string; postId?: string }>;
  run?: (postId: string) => Promise<{ error?: string }>;
}): Promise<SaveThenRunResult> {
  let postId = steps.postId;
  if (!postId || steps.modified) {
    const saved = await steps.save();
    if (saved.error || !saved.postId) return { step: "save", error: saved.error ?? "Enregistrement impossible." };
    postId = saved.postId;
  }
  const outcome = await steps.run?.(postId);
  return outcome?.error ? { step: "run", postId, error: outcome.error } : { step: "done", postId };
}
