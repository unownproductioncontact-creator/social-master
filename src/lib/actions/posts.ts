"use server";

import * as z from "zod";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { fromZonedTime } from "date-fns-tz";
import { verifySession } from "@/lib/dal";
import { db } from "@/lib/db";
import { unschedulePost } from "@/lib/scheduler";
import { isWaiting, withTikTokFinalized } from "@/lib/post-attention";
import {
  saveDraftForUser,
  schedulePostForUser,
  publishPostNowForUser,
  unschedulePostForUser,
  reschedulePostForUser,
  type SavePostInput,
  type SavePostResult,
} from "@/lib/post-service";

export type { SavePostInput, SavePostResult } from "@/lib/post-service";

export async function savePostDraft(input: SavePostInput): Promise<SavePostResult> {
  const session = await verifySession();
  const result = await saveDraftForUser(session.userId, input);
  if (result.postId) {
    revalidatePath("/composer");
    revalidatePath("/calendar");
  }
  return result;
}

/** Message d'une étape refusée, affiché tel quel (« Envoi en cours vers… », annulation YouTube impossible). */
function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export async function deletePost(postId: string): Promise<ScheduleResult> {
  const session = await verifySession();
  const post = await db.post.findUnique({ where: { id: postId }, include: { postTargets: { select: { status: true } } } });
  if (!post || post.userId !== session.userId) return { error: "Post introuvable (déjà supprimé ?)." };

  // Un brouillon peut encore avoir une vidéo programmée chez YouTube (annulation refusée là-bas).
  if (post.status !== "DRAFT" || post.postTargets.some((t) => t.status === "PLATFORM_SCHEDULED")) {
    try {
      await unschedulePost(postId);
    } catch (err) {
      // Rien n'est supprimé : sans le post, plus rien ne dirait que la vidéo sortira quand même.
      return { error: messageOf(err, "Suppression impossible.") };
    }
  }
  await db.post.deleteMany({ where: { id: postId, userId: session.userId } });
  revalidatePath("/composer");
  revalidatePath("/calendar");
  revalidatePath("/dashboard");
  redirect("/composer");
}

const ScheduleSchema = z.object({
  postId: z.string().min(1),
  scheduledAtLocal: z.string().min(1, { error: "Choisissez une date et une heure." }),
  timezone: z.string().default("Europe/Paris"),
});

export type ScheduleResult = { error?: string };

export async function scheduleExistingPost(input: z.infer<typeof ScheduleSchema>): Promise<ScheduleResult> {
  const session = await verifySession();
  const parsed = ScheduleSchema.safeParse(input);
  if (!parsed.success) {
    return { error: z.flattenError(parsed.error).fieldErrors.scheduledAtLocal?.[0] ?? "Formulaire invalide." };
  }
  const { postId, scheduledAtLocal, timezone } = parsed.data;

  // Heure murale interprétée dans le fuseau de l'utilisateur (jamais celui du serveur) : post-service.
  const result = await schedulePostForUser(session.userId, postId, scheduledAtLocal, timezone);
  if (result.error) return result;

  revalidatePath(`/composer/${postId}`);
  revalidatePath("/calendar");
  return {};
}

const PublishNowSchema = z.object({
  postId: z.string().min(1),
  timezone: z.string().default("Europe/Paris"),
});

/**
 * « Publier maintenant » (P — demande du user) : programme le post pour MAINTENANT, toutes cibles à
 * `now` (sans offset TikTok/IG/YT), via `schedulePost(..., { immediate: true })` qui saute la
 * contrainte « ≥ 60 s dans le futur ». Le worker pg-boss prend les jobs dans la foulée. Réservé aux
 * brouillons (un post déjà programmé/publié ne se re-publie pas ainsi — même garde que la
 * programmation). Les validations média/plateforme/quota TikTok de `schedulePost` s'appliquent.
 */
export async function publishPostNowAction(input: z.infer<typeof PublishNowSchema>): Promise<ScheduleResult> {
  const session = await verifySession();
  const parsed = PublishNowSchema.safeParse(input);
  if (!parsed.success) return { error: "Requête invalide." };
  const { postId, timezone } = parsed.data;

  const result = await publishPostNowForUser(session.userId, postId, timezone);
  if (result.error) return result;

  revalidatePath(`/composer/${postId}`);
  revalidatePath("/calendar");
  revalidatePath("/dashboard");
  return {};
}

export async function unschedulePostAction(postId: string): Promise<ScheduleResult> {
  const session = await verifySession();
  // GARDE SERVEUR (P1-2) dans unschedulePostForUser : un post entièrement PUBLIÉ n'est jamais
  // « repassable en brouillon » (double publication) — défense en profondeur, le bouton est déjà masqué.
  const result = await unschedulePostForUser(session.userId, postId);
  if (result.error) return result;
  revalidatePath(`/composer/${postId}`);
  revalidatePath("/calendar");
  revalidatePath("/dashboard");
  return {};
}

const RetrySchema = z.object({
  postId: z.string().min(1),
  timezone: z.string().default("Europe/Paris"),
  /** Nouvelle date ; absente = publier maintenant. */
  scheduledAtLocal: z.string().min(1).optional(),
});

/**
 * Relance d'un post resté en échec (« Publier quand même » / « Choisir une date ») : repasse en brouillon
 * puis repart, avec les mêmes contrôles que d'habitude. En UNE action serveur : une coupure réseau ne
 * laisse pas le post entre les deux. Les réseaux déjà servis ne sont jamais republiés (unschedulePost).
 */
export async function retryPostAction(input: z.input<typeof RetrySchema>): Promise<ScheduleResult> {
  const session = await verifySession();
  const parsed = RetrySchema.safeParse(input);
  if (!parsed.success) return { error: "Requête invalide." };
  const { postId, timezone, scheduledAtLocal } = parsed.data;

  const post = await db.post.findFirst({
    where: { id: postId, userId: session.userId },
    select: { status: true, postTargets: { select: { status: true } } },
  });
  if (!post) return { error: "Post introuvable." };
  if (post.status === "DRAFT") return { error: "Ce post est déjà repassé en brouillon : ouvrez-le pour le programmer." };
  if (post.postTargets.some((t) => isWaiting(t.status))) {
    // Relancer enverrait aussi le réseau dont l'heure n'est pas encore venue.
    return {
      error: "Un autre réseau de ce post attend encore son heure : attendez son envoi, ou annulez la programmation pour tout relancer.",
    };
  }
  // Date contrôlée AVANT de repasser en brouillon : une date refusée ne change rien au post.
  if (scheduledAtLocal !== undefined && !(fromZonedTime(scheduledAtLocal, timezone).getTime() >= Date.now() + 60_000)) {
    return { error: "La date de programmation doit être au moins 1 minute dans le futur." };
  }

  const reopened = await unschedulePostForUser(session.userId, postId);
  if (reopened.error) return reopened;
  const result =
    scheduledAtLocal !== undefined
      ? await schedulePostForUser(session.userId, postId, scheduledAtLocal, timezone)
      : await publishPostNowForUser(session.userId, postId, timezone);

  revalidatePath(`/composer/${postId}`);
  revalidatePath("/calendar");
  revalidatePath("/dashboard");
  return result.error ? { error: `${result.error} Le post est repassé en brouillon.` } : {};
}

/** « C'est fait » : brouillon TikTok publié depuis l'app TikTok, à retirer de « TikTok à finaliser ». */
export async function markTikTokFinalizedAction(targetId: string): Promise<ScheduleResult> {
  const session = await verifySession();
  const target = await db.postTarget.findFirst({
    where: { id: targetId, platform: "TIKTOK", status: "SENT_TO_INBOX", post: { userId: session.userId } },
    select: { id: true, postId: true, platformOptions: true },
  });
  if (!target) return { error: "Brouillon TikTok introuvable." };
  await db.postTarget.update({
    where: { id: target.id },
    data: { platformOptions: withTikTokFinalized(target.platformOptions, new Date()) },
  });
  revalidatePath("/dashboard");
  revalidatePath("/history");
  revalidatePath(`/composer/${target.postId}`);
  return {};
}

const RescheduleSchema = z.object({
  postId: z.string().min(1),
  scheduledAtLocal: z.string().min(1, { error: "Choisissez une date et une heure." }),
  timezone: z.string().default("Europe/Paris"),
});

/**
 * « Modifier l'horaire » en UNE action (P2-4) : re-programme un post déjà SCHEDULED sans re-saisie
 * destructive. Même pattern zod/fromZonedTime que `scheduleExistingPost` ; toute la logique (refus si
 * pas SCHEDULED, validation avant écriture, préservation des décalages inter-cibles) vit dans
 * `reschedulePost`.
 */
export async function reschedulePostAction(input: z.infer<typeof RescheduleSchema>): Promise<ScheduleResult> {
  const session = await verifySession();
  const parsed = RescheduleSchema.safeParse(input);
  if (!parsed.success) {
    return { error: z.flattenError(parsed.error).fieldErrors.scheduledAtLocal?.[0] ?? "Formulaire invalide." };
  }
  const { postId, scheduledAtLocal, timezone } = parsed.data;

  const result = await reschedulePostForUser(session.userId, postId, scheduledAtLocal, timezone);
  if (result.error) return result;

  revalidatePath(`/composer/${postId}`);
  revalidatePath("/calendar");
  return {};
}
