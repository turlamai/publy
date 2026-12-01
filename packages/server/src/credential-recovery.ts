import { requestCredentialRecovery } from "./commerce-recovery-request.js";
import type { Store } from "./store.js";

type Transport = typeof requestCredentialRecovery;
type Result =
  | { status: "applied"; apiKey: string; acknowledged: boolean }
  | { status: "already-applied"; acknowledged: boolean }
  | { status: "not-admitted" | "unavailable" | "local-failure" };

/** Internal orchestration only. Caller must verify a recent customer session,
 * resolve the local user from trusted state, and durably retain the original
 * operation ID before calling. No browser-supplied user/account mapping.
 * A lost key-delivery response remains a separate authorization problem. */
export async function executeCredentialRecovery(input: {
  store: Store; userId: string; operationId: string; token: string;
  origin: string; serviceId: string; secret: Uint8Array; issuer: string;
  transport?: Transport;
}): Promise<Result> {
  const accountId = input.store.resolveHostedSubject(input.userId);
  if (!accountId || !/^op_[a-f0-9]{64}$/.test(input.operationId) ||
      !/^rec_[a-f0-9]{64}$/.test(input.token)) return { status: "not-admitted" };
  const transport = input.transport ?? requestCredentialRecovery;
  const scope = { origin: input.origin, serviceId: input.serviceId,
    secret: input.secret, issuer: input.issuer, accountId, operationId: input.operationId };
  let admitted: Awaited<ReturnType<Transport>>;
  try {
    admitted = await transport({ ...scope, action: "redeem", token: input.token });
  } catch {
    admitted = "unavailable";
  }
  if (admitted !== "pending" && admitted !== "completed") {
    const ambiguous = admitted === "unavailable";
    try {
      admitted = await transport({ ...scope, action: "reconcile", token: input.token });
    } catch {
      return { status: "unavailable" };
    }
    // A delayed first request could still commit after a negative lookup.
    // Preserve the operation ID and retry rather than declaring rejection.
    if (ambiguous && admitted === "not-admitted") return { status: "unavailable" };
  }
  if (admitted === "not-admitted") return { status: "not-admitted" };
  if (admitted !== "pending" && admitted !== "completed") return { status: "unavailable" };
  try {
    if (input.store.resolveHostedSubject(input.userId) !== accountId) return { status: "local-failure" };
    // A completed remote operation must never initiate a local rotation,
    // even if a stale local backup lost the original operation record.
    if (admitted === "completed") {
      if (!input.store.hasCredentialRecovery(input.userId, input.operationId)) return { status: "local-failure" };
      input.store.confirmRecoveryAcknowledgement(input.operationId, accountId);
      return { status: "already-applied", acknowledged: true };
    }
    const local = input.store.applyCredentialRecovery(input.userId, input.operationId);
    let acknowledged = false;
    try {
      acknowledged = (await transport({ ...scope, action: "complete" })) === "completed";
    } catch { /* local commit is durable; retry acknowledgement separately */ }
    if (acknowledged) {
      try { input.store.confirmRecoveryAcknowledgement(input.operationId, accountId); }
      catch { /* Duplicate acknowledgement is safe; retain the durable queue. */ }
    } else {
      try { input.store.queueRecoveryAcknowledgement(input.userId, input.operationId); }
      catch { /* Newly applied operations already have an atomic outbox entry. */ }
    }
    return { ...local, acknowledged };
  } catch {
    return { status: "local-failure" };
  }
}
