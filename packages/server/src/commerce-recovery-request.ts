import crypto from "node:crypto";
import { signRecoveryRequest } from "./commerce-proof-request.js";

type Action = "redeem" | "reconcile" | "complete";
export type RecoveryReply = "pending" | "completed" | "not-admitted" | "unavailable";

/** Server-only transport. Configuration and account mapping must come from
 * trusted application state, not browser fields. No credential is returned
 * by Commerce. Unavailable is ambiguous, never proof of rejection. */
export async function requestCredentialRecovery(input: {
  origin: string; serviceId: string; secret: Uint8Array; issuer: string;
  accountId: string; operationId: string; fetcher?: typeof fetch;
} & ({ action: "redeem" | "reconcile"; token: string } |
     { action: "complete"; token?: never })): Promise<RecoveryReply> {
  try {
    const action: Action = input.action;
    if (!["redeem", "reconcile", "complete"].includes(action)) return "unavailable";
    if (!/^op_[a-f0-9]{64}$/.test(input.operationId)) return "unavailable";
    if (action !== "complete" && !/^rec_[a-f0-9]{64}$/.test(input.token ?? "")) return "unavailable";
    const origin = new URL(input.origin);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
    if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
        origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) return "unavailable";
    const endpoint = new URL("/v1/recovery/" + action, origin);
    const body = Buffer.from(JSON.stringify({
      product_id: "publy", account_id: input.accountId, operation_id: input.operationId,
      ...(action === "complete" ? {} : { token: input.token }),
    }));
    const timestamp = Math.floor(Date.now() / 1000);
    const nonce = crypto.randomBytes(24).toString("base64url");
    const mac = signRecoveryRequest(action, { ...input, timestamp, nonce, body });
    const response = await (input.fetcher ?? fetch)(endpoint, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000), body,
      headers: { "content-type": "application/json", "x-commerce-service-id": input.serviceId,
        "x-commerce-timestamp": String(timestamp), "x-commerce-nonce": nonce, "x-commerce-mac": mac },
    });
    if (!response.body || ![200, 409].includes(response.status)) {
      await response.body?.cancel(); return "unavailable";
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 4096) { await reader.cancel(); return "unavailable"; }
      chunks.push(part.value);
    }
    const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1) return "unavailable";
    if (response.status === 409 && value.error === "recovery-not-admitted") return "not-admitted";
    if (response.status !== 200) return "unavailable";
    if (value.status === "pending" && action !== "complete") return "pending";
    if (value.status === "completed" && action !== "redeem") return "completed";
    return "unavailable";
  } catch {
    // Never propagate credential-bearing request or response data.
    return "unavailable";
  }
}
