import { requestCredentialRecovery } from "./commerce-recovery-request.js";
import type { Store } from "./store.js";

/** One bounded pass over the durable acknowledgement outbox.
 * Only a locally committed recovery operation can be acknowledged.
 * Never reissue a grant or rotate a credential from this worker.
 * Schedule passes serially; the transport is idempotent across processes.
 */
export async function flushRecoveryAcknowledgements(input: {
  store: Store; origin: string; serviceId: string; secret: Uint8Array;
  issuer: string; limit?: number; accountId?: string; transport?: typeof requestCredentialRecovery;
}): Promise<{ attempted: number; confirmed: number; deferred: number }> {
  const tasks = input.store.pendingRecoveryAcknowledgements(input.limit ?? 20, input.accountId);
  const transport = input.transport ?? requestCredentialRecovery;
  let confirmed = 0;
  for (const task of tasks) {
    try {
      const result = await transport({
        action: "complete", origin: input.origin, serviceId: input.serviceId,
        secret: input.secret, issuer: input.issuer,
        accountId: task.accountId, operationId: task.operationId,
      });
      if (result === "completed") {
        input.store.confirmRecoveryAcknowledgement(task.operationId, task.accountId);
        confirmed++;
      }
    } catch {
      // Keep the durable row. Do not log raw transport exceptions.
    }
  }
  return { attempted: tasks.length, confirmed, deferred: tasks.length - confirmed };
}

/** Start an opt-in serial retry loop. Stop waits for the current pass before
 * the database may be closed. A failed pass backs off, capped at five minutes.
 * No secrets or operation payloads are written to logs. */
export function startRecoveryAcknowledgementWorker(
  input: Parameters<typeof flushRecoveryAcknowledgements>[0] & { intervalMs?: number },
): { stop: () => Promise<void> } {
  const interval = input.intervalMs ?? 30000;
  if (!Number.isSafeInteger(interval) || interval < 100 || interval > 300000)
    throw new Error("RECOVERY_ACK_INTERVAL");
  let stopped = false;
  let delay = interval;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  function schedule(wait: number): void {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      active = (async () => {
        try {
          const result = await flushRecoveryAcknowledgements(input);
          delay = result.deferred ? Math.min(delay * 2, 300000) : interval;
        } catch {
          delay = Math.min(delay * 2, 300000);
        }
      })().finally(() => {
        active = undefined;
        schedule(delay);
      });
    }, wait);
    timer.unref();
  }
  schedule(0);
  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await active;
    },
  };
}
