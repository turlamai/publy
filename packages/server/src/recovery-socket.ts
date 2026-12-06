import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Fastify, { type FastifyError } from "fastify";
import { executeCredentialRecovery } from "./credential-recovery.js";
import { flushRecoveryAcknowledgements } from "./recovery-ack-worker.js";
import type { Store, UserRow } from "./store.js";

export interface HostedRecoveryConfig {
  origin: string;
  serviceId: string;
  secret: Uint8Array;
  issuer: string;
  intervalMs?: number;
  socket?: string;
  portalUrl?: string;
  emailPurchase?: boolean;
}

function hasFields(input: unknown, fields: string): input is Record<string, unknown> {
  return !!input && typeof input === "object" && Object.keys(input).sort().join(",") === fields;
}

function validateSocketDirectory(socket: string): void {
  if (!path.isAbsolute(socket) || !process.getuid) throw new Error("RECOVERY_SOCKET_UNAVAILABLE");
  const directory = fs.statSync(path.dirname(socket));
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o027) !== 0) {
    throw new Error("RECOVERY_SOCKET_DIRECTORY_PERMISSIONS");
  }
}

/** The filesystem ACL is the inbound authorization boundary. Keep the socket
 * separate from the public Fastify listener and grant access only to Commerce. */
export async function openRecoverySocket(config: HostedRecoveryConfig, store: Store, enrollLegacyDirect: boolean,
                                         hostedStatus?: (user: UserRow) => Promise<object | null>) {
  const socket = config.socket;
  if (!socket) throw new Error("RECOVERY_SOCKET_REQUIRED");
  validateSocketDirectory(socket);
  const app = Fastify({ bodyLimit: 4096, requestTimeout: 10000 });
  app.addHook("onRequest", async (_req, reply) => { reply.header("Cache-Control", "no-store"); });
  app.setErrorHandler((error: FastifyError, _req, reply) => {
    const status = error.statusCode === 400 || error.statusCode === 413 || error.statusCode === 415 ? error.statusCode : 503;
    reply.code(status).send({ error: "recovery-unavailable" });
  });
  app.post("/prove", async (req, reply) => {
    if (!hasFields(req.body, "credential") || typeof req.body.credential !== "string") return reply.code(400).send({});
    const account = store.proveLegacyAccountControl(req.body.credential, enrollLegacyDirect);
    return account ? { account } : reply.code(403).send({});
  });
  if (hostedStatus) {
    app.post("/enroll", async (req, reply) => {
      if (!hasFields(req.body, "customer") || typeof req.body.customer !== "string" ||
          !/^cus_[a-f0-9]{64}$/.test(req.body.customer)) return reply.code(400).send({});
      const account = store.enrollHostedCustomer(req.body.customer);
      return account ? { account } : reply.code(403).send({});
    });
    app.post("/hosted-status", async (req, reply) => {
      if (!hasFields(req.body, "account") || typeof req.body.account !== "string" ||
          !/^publy_account_[a-f0-9]{64}$/.test(req.body.account)) return reply.code(400).send({});
      const id = store.findRecoveryUserId(req.body.account);
      const user = id && store.findUserById(id);
      if (!user) return reply.code(403).send({});
      const result = await hostedStatus(user);
      return result ?? reply.code(503).send({});
    });
  }
  app.post("/deliver", async (req, reply) => {
    const body = req.body;
    if (!hasFields(body, "account,grant,operation,recipient") ||
        typeof body.account !== "string" || !/^publy_account_[a-f0-9]{64}$/.test(body.account) ||
        typeof body.grant !== "string" || !/^rec_[a-f0-9]{64}$/.test(body.grant) ||
        typeof body.operation !== "string" || !/^op_[a-f0-9]{64}$/.test(body.operation) ||
        typeof body.recipient !== "string" || !/^[A-Za-z0-9_-]{350,450}$/.test(body.recipient)) {
      return reply.code(400).send({});
    }
    let recipient: crypto.KeyObject;
    try {
      const der = Buffer.from(body.recipient, "base64url");
      recipient = crypto.createPublicKey({ key: der, format: "der", type: "spki" });
      if (recipient.asymmetricKeyType !== "rsa" ||
          recipient.asymmetricKeyDetails?.modulusLength !== 2048 ||
          recipient.asymmetricKeyDetails.publicExponent !== 65537n ||
          !recipient.export({ format: "der", type: "spki" }).equals(der)) return reply.code(400).send({});
    } catch {
      return reply.code(400).send({});
    }
    const userId = store.findRecoveryUserId(body.account);
    if (!userId) return reply.code(403).send({});
    // A previously rotated Key may still need its durable Commerce acknowledgement.
    await flushRecoveryAcknowledgements({ ...config, store, accountId: body.account, limit: 1 });
    const result = await executeCredentialRecovery({
      ...config, store, userId, operationId: body.operation, token: body.grant,
    });
    if (result.status !== "applied") {
      return reply.code(result.status === "not-admitted" || result.status === "already-applied" ? 409 : 503).send({});
    }
    const ciphertext = crypto.publicEncrypt({
      key: recipient, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256",
      oaepLabel: Buffer.from("publy-key-delivery-v1:" + body.account + ":" + body.operation),
    }, Buffer.from(result.apiKey, "utf8"));
    return { ciphertext: ciphertext.toString("base64url") };
  });
  try {
    await app.listen({ path: socket });
    fs.chmodSync(socket, 0o660);
    return app;
  } catch (error) {
    await app.close();
    throw error;
  }
}
