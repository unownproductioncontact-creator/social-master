// Arrêt demandé par l'hébergeur : l'envoi en cours finit avant que Next ne quitte le process.
import { describe, it, expect, afterEach, vi } from "vitest";

const order: string[] = [];
let finish: () => void = () => {};
const boss = {
  stop: vi.fn(() => {
    order.push("pg-boss s'arrête");
    return new Promise<void>((resolve) => (finish = resolve));
  }),
};
vi.mock("@/worker/boss", () => ({ getBoss: () => boss }));
const { finishCurrentJobOnSigterm } = await import("@/worker/shutdown");

const before = process.listeners("SIGTERM");
afterEach(() => {
  process.removeAllListeners("SIGTERM");
  for (const l of before) process.on("SIGTERM", l);
});

describe("finishCurrentJobOnSigterm", () => {
  it("arrête pg-boss d'abord, rend la main à Next ensuite, une seule fois", async () => {
    process.removeAllListeners("SIGTERM");
    process.on("SIGTERM", (signal) => void order.push(`next ${signal}`));
    finishCurrentJobOnSigterm();

    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");
    expect(order).toEqual(["pg-boss s'arrête"]);
    // Assez court pour les 30 s de Render ; base laissée ouverte aux pages encore servies.
    expect(boss.stop).toHaveBeenCalledWith({ graceful: true, timeout: 20_000, close: false });

    finish();
    await vi.waitFor(() => expect(order).toEqual(["pg-boss s'arrête", "next SIGTERM"]));
  });
});
