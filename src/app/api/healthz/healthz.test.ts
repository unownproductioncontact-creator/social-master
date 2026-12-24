// État du moteur dans /api/healthz : le site reste « 200 » pour Render, seule la sonde stricte passe en 503.
import { afterEach, describe, expect, it, vi } from "vitest";

const query = vi.fn(async () => [{ ok: 1 }]);
vi.mock("@/lib/db", () => ({ db: { $queryRaw: query } }));

const { GET } = await import("@/app/api/healthz/route");
const { markWorkerPass, workerState, WORKER_STALE_MS } = await import("@/lib/worker-heartbeat");

const get = async (search = "") => {
  const res = await GET(new Request(`https://app.test/api/healthz${search}`));
  return { code: res.status, body: await res.json() };
};

afterEach(() => {
  globalThis.workerLastPassAt = undefined;
});

describe("/api/healthz", () => {
  it("moteur vivant : 200 partout, avec l'heure du dernier passage", async () => {
    markWorkerPass();
    expect(await get("?strict=1")).toMatchObject({ code: 200, body: { status: "ok", worker: { state: "ok", lastPassAt: expect.any(String) } } });
  });

  it("moteur muet depuis plus de 15 min : 200 pour Render, 503 pour la sonde stricte", async () => {
    markWorkerPass(Date.now() - WORKER_STALE_MS - 1000);
    expect(await get()).toMatchObject({ code: 200, body: { status: "ok", worker: { state: "stopped" } } });
    expect(await get("?strict=1")).toMatchObject({ code: 503, body: { status: "worker_stopped" } });
  });

  it("base injoignable : 503 dans tous les cas", async () => {
    query.mockRejectedValueOnce(new Error("down"));
    expect((await get()).code).toBe(503);
  });

  it("démarrage : le même délai est laissé avant de déclarer le moteur arrêté", () => {
    const now = Date.now();
    expect(workerState(now, now - 60_000)).toEqual({ state: "starting", lastPassAt: null });
    expect(workerState(now, now - WORKER_STALE_MS - 1000).state).toBe("stopped");
  });
});
