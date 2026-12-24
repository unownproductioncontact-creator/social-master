import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { workerState } from "@/lib/worker-heartbeat";

// SHA du commit déployé, exposé pour vérifier de façon fiable QUEL build tourne en prod (Render
// renseigne RENDER_GIT_COMMIT automatiquement). Permet `curl …/api/healthz` → comparer au HEAD local
// au lieu de deviner via des empreintes d'assets (les changements de pages authentifiées n'ont aucun
// marqueur public). `null` en local/dev où la variable n'existe pas.
const COMMIT = process.env.RENDER_GIT_COMMIT?.slice(0, 7) ?? null;

/**
 * État du site et du moteur de publication. Moteur arrêté = toujours 200 ici : Render redémarrerait ou
 * bloquerait un déploiement alors que le site marche. `?strict=1` (sonde d'alerte séparée) répond 503.
 */
export async function GET(req: Request) {
  const worker = workerState();
  const strict = new URL(req.url).searchParams.get("strict") === "1";
  try {
    await db.$queryRaw`SELECT 1`;
    const failed = strict && worker.state === "stopped";
    return NextResponse.json(
      { status: failed ? "worker_stopped" : "ok", time: new Date().toISOString(), commit: COMMIT, worker },
      { status: failed ? 503 : 200 }
    );
  } catch {
    return NextResponse.json({ status: "error", commit: COMMIT, worker }, { status: 503 });
  }
}
