import { requestCredentialRecovery } from "./commerce-recovery-request.js";
import type { Store } from "./store.js";

/** One bounded pass over the durable acknowledgement outbox.
 * Only a locally committed recovery operation can be acknowledged.
 * Never reissue a grant or rotate a credential from this worker.
 * Schedule passes serially; the transport is idempotent across processes.
 */
export async function flushRecoveryAcknowledgements(input: {
  store: Store; origin: string; serviceId: string; secret: Uint8Array;
  issuer: string; limit?: number; transport?: typeof requestCredentialRecovery;
}): Promise<{ attempted: number; confirmed: number; deferred: number }> {
  const tasks = input.store.pendingRecoveryAcknowledgements(input.limit ?? 20);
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
