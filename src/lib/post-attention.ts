/** Règles PURES « à vérifier » partagées par le tableau de bord, l'historique et le détail d'un post. */

/** Cible pas encore partie. PLATFORM_SCHEDULED : la vidéo est chez YouTube, qui la publiera (CLAUDE.md §38). */
export const WAITING_TARGET_STATUSES = ["PENDING", "PROCESSING", "PLATFORM_SCHEDULED"] as const;

export function isWaiting(status: string): boolean {
  return (WAITING_TARGET_STATUSES as readonly string[]).includes(status);
}

const LATE_AFTER_MS = 10 * 60_000;
/** La mise en ligne par YouTube est vérifiée pendant plus d'une heure après l'horaire (§38). */
const YOUTUBE_LATE_AFTER_MS = 90 * 60_000;

/** Heure prévue dépassée et toujours rien : en retard ou bloqué. */
export function isTargetLate(target: { status: string; scheduledAt: Date | null }, now: Date): boolean {
  if (!isWaiting(target.status) || !target.scheduledAt) return false;
  const margin = target.status === "PLATFORM_SCHEDULED" ? YOUTUBE_LATE_AFTER_MS : LATE_AFTER_MS;
  return now.getTime() - target.scheduledAt.getTime() > margin;
}

const LATE_CODE = "late_not_published";
/** « stuck_processing » : même situation, sous l'ancien nom encore présent en base. */
export const CHECK_FIRST_CODES: readonly string[] = ["check_before_retry", "stuck_processing"];

/** Un réseau a été interrompu en route : peut-être déjà en ligne, à vérifier avant tout nouvel envoi. */
export function mustCheckOnline(targets: readonly { status: string; errorCode: string | null }[]): boolean {
  return targets.some((t) => t.status === "FAILED" && CHECK_FIRST_CODES.includes(t.errorCode ?? ""));
}

/**
 * Relance proposée d'un clic sur un post en échec : « late » = jamais parti, sans risque ; « check » =
 * interrompu en route, donc peut-être déjà en ligne (confirmation demandée). null = pas de relance : autre
 * échec à corriger, ou un réseau du même post attend encore son heure (relancer l'enverrait aussi).
 */
export function retryKind(targets: readonly { status: string; errorCode: string | null }[]): "late" | "check" | null {
  if (targets.some((t) => isWaiting(t.status))) return null;
  if (mustCheckOnline(targets)) return "check";
  return targets.some((t) => t.status === "FAILED" && t.errorCode === LATE_CODE) ? "late" : null;
}

// Brouillon TikTok terminé : TikTok ne prévient pas quand l'utilisateur publie depuis l'app, c'est lui qui
// le dit (« C'est fait »). Date gardée dans platformOptions.finalized, à côté des autres options.

export function isTikTokFinalized(options: unknown): boolean {
  return typeof options === "object" && options !== null && Boolean((options as { finalized?: unknown }).finalized);
}

export function withTikTokFinalized(options: unknown, at: Date): Record<string, string> {
  const current = typeof options === "object" && options !== null && !Array.isArray(options) ? options : {};
  return { ...current, finalized: at.toISOString() };
}
