import "server-only";

/**
 * Signal de vie du moteur de publication : le site peut répondre alors que le moteur est arrêté. L'heure de
 * la dernière réconciliation (toutes les 5 min) est gardée en mémoire — aucune requête à chaque sonde. Sur
 * `globalThis` : le moteur et les routes web sont compilés à part mais tournent dans le même processus.
 */
declare global {
  var workerLastPassAt: number | undefined;
}

/** Trois réconciliations manquées : le moteur est considéré comme arrêté. */
export const WORKER_STALE_MS = 15 * 60_000;

/** À appeler après chaque réconciliation réussie. */
export function markWorkerPass(now = Date.now()): void {
  globalThis.workerLastPassAt = now;
}

export type WorkerState = { state: "ok" | "starting" | "stopped"; lastPassAt: string | null };

/** `startedAt` : démarrage du processus. Avant la première réconciliation, on lui laisse le même délai. */
export function workerState(now = Date.now(), startedAt = now - process.uptime() * 1000): WorkerState {
  const last = globalThis.workerLastPassAt;
  const stale = now - (last ?? startedAt) > WORKER_STALE_MS;
  return {
    state: stale ? "stopped" : last === undefined ? "starting" : "ok",
    lastPassAt: last === undefined ? null : new Date(last).toISOString(),
  };
}
