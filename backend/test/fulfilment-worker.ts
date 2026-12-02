import { parentPort, workerData } from "node:worker_threads";
import { PaymentStore } from "../src/store";

interface WorkerInput {
  databasePath: string;
  fulfilmentId: string;
  workerId: string;
}

async function run(): Promise<void> {
  const port = parentPort;
  if (!port) throw new Error("Fulfilment test worker has no parent port.");
  const input = workerData as WorkerInput;
  const store = new PaymentStore(input.databasePath);
  try {
    const result = store.claimFulfilment(
      input.fulfilmentId,
      input.workerId,
      1_800_000_000_002,
      30_000,
    );
    port.postMessage({
      ok: true,
      workerId: input.workerId,
      attemptId: result.attempt.id,
      token: result.fulfilment.claimToken,
    });
  } catch (cause) {
    port.postMessage({
      ok: false,
      workerId: input.workerId,
      reason: cause instanceof Error ? cause.message : "unknown error",
    });
  } finally {
    store.close();
  }
}

void run();
