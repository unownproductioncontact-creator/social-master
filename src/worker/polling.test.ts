// Rythme d'interrogation de la base par le worker (CLAUDE.md §42) : chaque file écoutée a son propre
// délai, jamais le défaut de 2 s de pg-boss — 9 files à 2 s coûtaient ~15 Go/mois de bande passante
// Render, jour et nuit, pour des files presque toujours vides.
import { describe, it, expect, vi } from "vitest";

const boss = {
  start: vi.fn(async () => {}),
  createQueue: vi.fn(async () => {}),
  updateQueue: vi.fn(async () => {}),
  schedule: vi.fn<(name: string, cron: string) => Promise<void>>(async () => {}),
  work: vi.fn<(name: string, options: object, handler: unknown) => Promise<string>>(async () => "worker-id"),
};
vi.mock("@/worker/boss", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/worker/boss")>()),
  getBoss: () => boss,
}));

const runTokenRefresh = vi.fn(async () => {
  throw new Error("base pas encore prête");
});
vi.mock("@/worker/token-refresh-job", () => ({ runTokenRefresh: () => runTokenRefresh() }));

const { startWorker } = await import("@/worker");
const { POLLING_INTERVAL_SECONDS, PUBLISH_QUEUE_OPTIONS } = await import("@/worker/boss");

describe("rythme d'interrogation des files", () => {
  it("chaque file écoutée a son délai, d'au moins 5 s", async () => {
    await startWorker();
    const polled = Object.fromEntries(
      boss.work.mock.calls.map(([name, options]) => [
        name,
        (options as { pollingIntervalSeconds?: number }).pollingIntervalSeconds,
      ])
    );
    expect(polled).toStrictEqual(POLLING_INTERVAL_SECONDS);
    for (const seconds of Object.values(polled)) expect(seconds).toBeGreaterThanOrEqual(5);
  });

  it("file de publication : réglages appliqués aussi à une file déjà créée, durée au-delà d'un carrousel de vidéos", () => {
    expect(boss.updateQueue).toHaveBeenCalledWith("publish", PUBLISH_QUEUE_OPTIONS);
    // 10 min d'attente du carrousel + ~8 min d'appels au délai maximal ; et sous les 30 min de la réconciliation.
    expect(PUBLISH_QUEUE_OPTIONS.expireInSeconds).toBeGreaterThanOrEqual(18 * 60);
    expect(PUBLISH_QUEUE_OPTIONS.expireInSeconds).toBeLessThan(30 * 60);
  });

  it("crons quotidiens en journée ; jetons renouvelés aussi au démarrage, sans le bloquer en cas d'échec", () => {
    const crons = Object.fromEntries(boss.schedule.mock.calls.map(([name, cron]) => [name, cron]));
    expect(crons).toMatchObject({ "token-refresh": "0 8 * * *", "storage-check": "0 9 * * *", "media-cleanup": "0 10 * * *" });
    expect(runTokenRefresh).toHaveBeenCalledTimes(1);
  });
});
