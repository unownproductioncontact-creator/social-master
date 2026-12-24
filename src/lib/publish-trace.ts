import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { decryptToken, encryptToken } from "@/lib/crypto";
import type { CoverResult } from "@/lib/instagram-cover";

/**
 * Trace d'un envoi public en cours (`PostTarget.publishTrace`), écrite AVANT l'appel qui publie. Une
 * réponse perdue ou un redémarrage à ce moment-là laisse un doute : sans trace, une nouvelle tentative
 * republierait. Règle du worker : pas de trace = rien n'a pu partir ; une trace = vérifier d'abord.
 *
 * Même rôle que `tiktokPublishId` (TikTok) et `platformOptions.fbVideo` (vidéos Facebook).
 */
export type PublishTrace =
  /** Conteneur prêt : son statut dit s'il a été publié. */
  | { kind: "instagram"; containerId: string; startedAt: string; cover?: CoverResult }
  /**
   * Session d'envoi : l'interroger dit si la vidéo est arrivée. Son adresse suffit pour envoyer une vidéo
   * sur la chaîne : chiffrée en base, jamais journalisée ni renvoyée. `publishAt` = date donnée à YouTube.
   */
  | { kind: "youtube"; session: string; startedAt: string; publishAt: string | null }
  /** Photo ou vidéo classique : Facebook ne permet pas de vérifier après coup. */
  | { kind: "facebook"; startedAt: string }
  /** Trace illisible : quelque chose a pu partir, on n'en sait pas plus. */
  | { kind: "unknown" };

export function readPublishTrace(raw: unknown): PublishTrace | null {
  if (raw === null || raw === undefined) return null;
  const t = (typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const startedAt = typeof t.startedAt === "string" ? t.startedAt : null;
  if (startedAt && t.kind === "instagram" && typeof t.containerId === "string") {
    return { kind: "instagram", containerId: t.containerId, startedAt, ...(t.cover ? { cover: t.cover as CoverResult } : {}) };
  }
  if (startedAt && t.kind === "youtube" && typeof t.session === "string") {
    try {
      return { kind: "youtube", session: decryptToken(t.session), startedAt, publishAt: typeof t.publishAt === "string" ? t.publishAt : null };
    } catch {
      return { kind: "unknown" };
    }
  }
  if (startedAt && t.kind === "facebook") return { kind: "facebook", startedAt };
  return { kind: "unknown" };
}

/**
 * Écrit (ou efface, avec null) la trace d'une cible en cours d'envoi. Lève si la cible n'est plus en cours
 * (supprimée, conclue entre-temps) : comme l'appel précède la publication, rien ne part.
 */
export async function savePublishTrace(postTargetId: string, trace: Exclude<PublishTrace, { kind: "unknown" }> | null): Promise<void> {
  const value = trace?.kind === "youtube" ? { ...trace, session: encryptToken(trace.session) } : trace;
  const { count } = await db.postTarget.updateMany({
    where: { id: postTargetId, status: "PROCESSING" },
    data: { publishTrace: value ? (value as Prisma.InputJsonObject) : Prisma.DbNull },
  });
  if (count === 0) throw new Error("Cible retirée pendant l'envoi : rien n'est publié.");
}
