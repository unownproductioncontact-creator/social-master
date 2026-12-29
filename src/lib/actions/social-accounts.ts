"use server";

import { revalidatePath } from "next/cache";
import { verifySession } from "@/lib/dal";
import { db } from "@/lib/db";
import { disconnectAccountForUser } from "@/lib/social-account-disconnect";
import { checkSocialAccountHealth, type HealthResult } from "@/lib/social-account-health";
import { cleanAccountLabel, cleanVideoLanguage } from "@/lib/social-accounts";
import { mergeReplacedTikTokAccount } from "@/lib/social-account-merge";

/** « Vérifier » : renvoie le résultat, affiché tout de suite par le bouton. */
export async function verifySocialAccount(accountId: string): Promise<HealthResult> {
  const session = await verifySession();

  const account = await db.socialAccount.findUnique({ where: { id: accountId } });
  if (!account || account.userId !== session.userId) return { ok: false, message: "Compte introuvable." };

  const result = await checkSocialAccountHealth(accountId);
  revalidatePath("/connections");
  return result;
}

/**
 * Compte utilisé quand un post n'en précise pas (publication en masse comprise). Un seul par réseau :
 * l'ancien choix est retiré dans la même transaction.
 */
export async function setPrincipalAccount(accountId: string): Promise<void> {
  const session = await verifySession();
  const account = await db.socialAccount.findUnique({ where: { id: accountId } });
  if (!account || account.userId !== session.userId) return;

  await db.$transaction([
    db.socialAccount.updateMany({
      where: { userId: session.userId, platform: account.platform, id: { not: accountId }, isPrincipal: true },
      data: { isPrincipal: false },
    }),
    db.socialAccount.update({ where: { id: accountId }, data: { isPrincipal: true } }),
  ]);
  revalidatePath("/connections");
  revalidatePath("/composer");
}

/**
 * Déconnecte un compte : annule d'abord ses publications à venir (y compris chez YouTube), puis le supprime.
 * Renvoie `{ error?: string }` — contrat attendu par `ConfirmDeleteButton.onConfirm`. `announced` : nombre de
 * publications programmées annoncé dans la confirmation (la page a pu rester ouverte longtemps).
 */
export async function disconnectSocialAccount(accountId: string, announced: number): Promise<{ error?: string }> {
  const session = await verifySession();
  const result = await disconnectAccountForUser(session.userId, accountId, announced);
  revalidatePath("/connections");
  revalidatePath("/calendar");
  revalidatePath("/composer");
  return result;
}

/**
 * Donne un nom à un compte (« Principal », « Clips »…) quand plusieurs comptes d'un même réseau sont
 * connectés (CLAUDE.md §44). Vide = retirer le nom (on affiche alors @pseudo). Utilisée par un formulaire.
 */
export async function renameSocialAccount(accountId: string, formData: FormData): Promise<void> {
  const session = await verifySession();
  const account = await db.socialAccount.findUnique({ where: { id: accountId } });
  if (!account || account.userId !== session.userId) return;
  await db.socialAccount.update({
    where: { id: accountId },
    data: { label: cleanAccountLabel(String(formData.get("label") ?? "")) },
  });
  revalidatePath("/connections");
  revalidatePath("/composer");
}

/** Langue des vidéos d'une chaîne YouTube, déclarée à chaque envoi (CLAUDE.md §47). */
export async function setVideoLanguage(accountId: string, language: string): Promise<{ error?: string }> {
  const session = await verifySession();
  const { count } = await db.socialAccount.updateMany({
    where: { id: accountId, userId: session.userId, platform: "YOUTUBE" },
    data: { videoLanguage: cleanVideoLanguage(language) },
  });
  if (count === 0) return { error: "Chaîne YouTube introuvable." };
  revalidatePath("/connections");
  return {};
}

/** Fusionne un compte TikTok déconnecté avec la connexion du même nom qui l'a remplacé (CLAUDE.md §45). */
export async function mergeSocialAccount(accountId: string): Promise<{ error?: string }> {
  const session = await verifySession();
  const { error } = await mergeReplacedTikTokAccount(session.userId, accountId);
  if (error) return { error };
  revalidatePath("/connections");
  revalidatePath("/composer");
  return {};
}
