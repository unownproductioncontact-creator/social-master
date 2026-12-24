import "server-only";
import { getBoss } from "@/worker/boss";

/** Render coupe 30 s après SIGTERM : il faut garder de quoi laisser Next fermer le serveur. */
const FINISH_CURRENT_JOB_MS = 20_000;

/**
 * Arrêt propre (redéploiement, redémarrage) : pg-boss arrête de prendre des jobs et l'envoi en cours a 20 s
 * pour finir ; au-delà, pg-boss le remet en file et la reprise vérifie ce qui est parti. À appeler après
 * l'installation des écouteurs de Next : le sien quitte le process dès le serveur fermé, sans attendre
 * notre envoi. On passe donc devant, puis on lui rend la main.
 */
export function finishCurrentJobOnSigterm(): void {
  const next = process.listeners("SIGTERM");
  process.removeAllListeners("SIGTERM");
  let stopping = false;
  process.on("SIGTERM", () => {
    if (stopping) return;
    stopping = true;
    console.log("[worker] arrêt demandé : fin de l'envoi en cours, plus aucun nouveau job");
    // close: false — les pages servies pendant ces 20 s peuvent encore programmer un post.
    void getBoss()
      .stop({ graceful: true, timeout: FINISH_CURRENT_JOB_MS, close: false })
      .catch((err) => console.error("[worker] arrêt de pg-boss incomplet", err))
      .finally(() => {
        if (next.length === 0) process.exit(143);
        for (const listener of next) listener.call(process, "SIGTERM");
      });
  });
}
