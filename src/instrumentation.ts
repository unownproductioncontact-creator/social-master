export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startWorker } = await import("@/worker");
    await startWorker();
    const { finishCurrentJobOnSigterm } = await import("@/worker/shutdown");
    finishCurrentJobOnSigterm();
  }
}
