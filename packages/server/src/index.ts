// Publy publishing server (protocol v1) + commercial control plane.
//
// Auth model:
//   admin key (server.json apiKey) — full access, no quota
//   user key (publy_…)             — publish to owned accounts, monthly quota
//
// Historical checkout is disabled by default and is not hosted billing.
// issuance; /admin console for the operator. See docs/business.md.

import crypto from "node:crypto";
import { openRecoverySocket, type HostedRecoveryConfig } from "./recovery-socket.js";
import { startRecoveryAcknowledgementWorker } from "./recovery-ack-worker.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import Fastify from "fastify";
import type { FastifyError, FastifyReply } from "fastify";
import type { JobInfo, JobStatus, PublishRequest, PublishResponse, PublishResultInfo } from "@publy/shared";
import { draftIdempotencyKey, draftDelete, publishToWechat, MaterialCache, TokenManager, WechatError, PublishError, checkWechatCredential, listDraftSummaries, type AccountCredential, type WechatDraftSummary } from "@publy/core";
import { Store, PLAN_LIMITS, PRICES, monthKey, type AccountRow, type ImmediateClaimRow, type Plan, type UserRow, type DirectPeriod, type DirectQuotaTicket } from "./store.js";
import { createProvider } from "./payments.js";
import { requestHostedCheckout } from "./commerce-checkout-request.js";
import { purchasePage, hostedPurchasePage, hostedResultPage } from "./pages.js";
import { HOSTED_OFFERS, isHostedOfferId } from "./hosted-offers.js";
import { checkHostedAdmission } from "./hosted-admission-service.js";
import { consultNowpayDirect, type NowpayDirectConfig } from "./nowpay-direct.js";
import QRCode from "qrcode";
import { setupPage } from "./setup-page.js";
import { adminPage } from "./admin-page.js";
import { WORKBENCH_ORIGIN, workbenchCorsMethod, validWorkbenchPreflight } from "./workbench-cors.js";

export interface ServerAccount {
  name: string;
  appId: string;
  appSecret: string;
  webhook?: string;
}

export interface ServerConfig {
  port: number;
  /** Loopback by default; opt into an external bind explicitly. */
  host?: string;
  /** admin key: full access, no quota (the operator) */
  apiKey: string;
  accounts: ServerAccount[];
  dataDir?: string;
  /** public base url used for payment callbacks, e.g. https://publy-api.jrtx.site */
  publicUrl?: string;
  /** operator support contact (email/WeChat id) shown to customers who lost
   *  their API key; key reset stays operator-verified while contacts are
   *  unverified strings */
  supportContact?: string;
  /** this server's egress IP — shown to customers for the WeChat IP whitelist.
   *  When absent it is auto-detected at boot (myip.ipip.net → api.ipify.org). */
  publicIp?: string;
  /** master key (hex) for AppSecret encryption at rest; auto-generated on first boot */
  secretKey?: string;
  /** scheduler poll interval; tests shorten it to exercise the job runner */
  jobPollMs?: number;
  /** In-process sandbox fixture only. loadServerConfig never reads this field. */
  sandboxCheckout?: {
    endpoint: string; serviceId: string; secret: Uint8Array; issuer: string;
    appId: string; merchantPublicKeyPem: string; notifyUrl: string; returnUrl: string;
    fetcher?: typeof fetch;
  };
  /** Production/sandbox Commerce checkout. Read from server.json only when
   *  secretFile exists; the secret is never returned or logged. */
  hostedCheckout?: {
    endpoint: string; serviceId: string; secret: Uint8Array; issuer: string;
    appId: string; merchantPublicKeyPem: string; notifyUrl: string; returnUrl: string;
    environment: "sandbox" | "production";
    fetcher?: typeof fetch;
  };
  /** Current-state Commerce proof + independent Permit admission. Optional;
   *  when set, paid non-admin users must pass it before any draft is sent. */
  hostedAdmission?: {
    endpoint: string; serviceId: string; secret: Uint8Array; issuer: string;
    offerId: string; racketExecutable: string; verifierScript: string; trustStore: string;
    enroll: boolean; fetcher?: typeof fetch;
  };
  /** Opt-in trusted recovery service configuration; separate from billing keys. */
  hostedRecovery?: HostedRecoveryConfig;
  hostedDirect?: NowpayDirectConfig;
  payments?: {
    /** Old checkout is off by default. This opt-in permits only isolated tests. */
    enableLegacyCheckout?: boolean;
    provider?: "alipay" | "xunhupay" | "manual";
    alipay?: { appId?: string; privateKey?: string; alipayPublicKey?: string };
    xunhupay?: { appId?: string; secret?: string };
    /** static personal QR (image url or data url) shown on the purchase page;
     *  orders are completed from the admin console after you confirm payment */
    manual?: { qrUrl?: string };
  };
}

const DEFAULT_CONFIG_PATH = path.join(os.homedir(), ".publy", "server.json");

/** Scrub credential-bearing query strings from any text before it reaches the
 *  audit log, an error response or a webhook: WeChat endpoints and the WS
 *  gateway legitimately carry tokens/secrets in URLs, and undici/fetch error
 *  messages can embed the full URL. Issue #7: AppSecret never enters logs. */
export function redactSecrets(text: string): string {
  return text.replace(/([?&](?:[^&\s"']*?(?:secret|token|key)[^&\s"']*)=)[^&\s"']+/gi, "$1[redacted]");
}

// --- WebSocket short-lived tickets ------------------------------------------
// The events gateway authenticates via ws://host/events?key=…, which puts a
// long-lived API key in URLs (proxy/access logs). Clients should instead take
// a signed ticket from POST /v1/ws-ticket (sent in the x-api-key header, so
// the long-lived key never travels in a URL) and connect with
// ?key=ws1.<exp>.<identity>.<mac>. Tickets expire in 2 minutes; the gateway
// verifies the HMAC against the same secretKey. Issue #8 credential rule.

const WS_TICKET_TTL_MS = 120_000;

/** identity is opaque to the gateway except for the "admin"/"user:" prefix */
export function signWsTicket(secretKey: string, identity: string, now = Date.now()): { ticket: string; expiresAt: number } {
  const expiresAt = now + WS_TICKET_TTL_MS;
  const exp = Math.floor(expiresAt / 1000).toString(36);
  const mac = crypto.createHmac("sha256", secretKey).update(`ws-ticket:${exp}:${identity}`).digest("hex");
  return { ticket: `ws1.${exp}.${identity}.${mac}`, expiresAt };
}

/** returns the identity for a valid, unexpired ticket; null otherwise */
export function verifyWsTicket(secretKey: string, ticket: string): string | null {
  const parts = ticket.split(".");
  if (parts.length !== 4 || parts[0] !== "ws1") return null;
  const [, exp, identity, mac] = parts;
  if (!/^[a-z0-9]+$/.test(exp) || !/^[A-Za-z0-9:-]+$/.test(identity)) return null;
  const expected = crypto.createHmac("sha256", secretKey).update(`ws-ticket:${exp}:${identity}`).digest("hex");
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  if (parseInt(exp, 36) * 1000 < Date.now()) return null;
  return identity;
}

export function loadServerConfig(configPath?: string): ServerConfig {
  const file = configPath ?? process.env.PUBLY_SERVER_CONFIG ?? DEFAULT_CONFIG_PATH;
  const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  // The historical manual checkout returns credentials and does not establish
  // verified payment rights. It is only exercised by in-process test fixtures;
  // no server configuration file may enable it on a listening service.
  if (raw.payments?.enableLegacyCheckout === true) {
    throw new Error("legacy checkout is available only to isolated in-process tests; public billing requires Commerce/Permit");
  }
  if (!raw.apiKey) throw new Error(`server config ${file} is missing "apiKey"`);
  if (raw.host !== undefined && (typeof raw.host !== "string" || !raw.host.trim())) {
    throw new Error("server config host must be a non-empty string");
  }
  if (!Array.isArray(raw.accounts) || raw.accounts.length === 0) {
    throw new Error(`server config ${file} must declare at least one account`);
  }
  for (const a of raw.accounts) {
    if (!a.name || !a.appId || !a.appSecret) {
      throw new Error(`account entries need "name", "appId", "appSecret" (account: ${a.name ?? "?"})`);
    }
  }
  return {
    port: raw.port ?? 8081,
    host: raw.host ?? "127.0.0.1",
    apiKey: raw.apiKey,
    accounts: raw.accounts,
    dataDir: raw.dataDir ?? path.join(path.dirname(file), "server-data"),
    publicUrl: raw.publicUrl,
    supportContact: typeof raw.supportContact === "string" && raw.supportContact.trim() ? raw.supportContact.trim() : undefined,
    publicIp: raw.publicIp,
    secretKey: raw.secretKey,
    payments: raw.payments,
    hostedDirect: loadHostedDirect(raw.hostedDirect),
    hostedCheckout: loadHostedCheckout(raw.hostedCheckout, file),
    hostedAdmission: loadHostedAdmission(raw.hostedAdmission, file),
    hostedRecovery: loadHostedRecovery(raw.hostedRecovery),
  };
}

function loadHostedRecovery(raw: unknown): ServerConfig["hostedRecovery"] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("hostedRecovery must be an object");
  const value = raw as Record<string, unknown>;
  const allowed = new Set(["origin", "serviceId", "issuer", "secretFile", "intervalMs", "socket", "portalUrl", "emailPurchase"]);
  if (Object.keys(value).some(key => !allowed.has(key))) throw new Error("hostedRecovery contains unsupported fields");
  const text = (key: string): string => {
    const v = value[key];
    if (typeof v !== "string" || !v.trim() || v.includes("\0")) throw new Error(`hostedRecovery.${key} is required`);
    return v;
  };
  let origin: URL;
  try { origin = new URL(text("origin")); } catch { throw new Error("hostedRecovery.origin is invalid"); }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((origin.protocol !== "https:" && !(loopback && origin.protocol === "http:")) ||
      origin.pathname !== "/" || origin.search || origin.hash || origin.username || origin.password)
    throw new Error("hostedRecovery.origin must be a root HTTPS origin (HTTP only for loopback)");
  const secretFile = text("secretFile");
  if (!path.isAbsolute(secretFile)) throw new Error("hostedRecovery.secretFile must be absolute");
  let secret: Buffer;
  try { secret = fs.readFileSync(secretFile); } catch { throw new Error("hostedRecovery.secretFile is not readable"); }
  if (secret.length < 32 || secret.length > 128) throw new Error("hostedRecovery secret must be 32-128 raw bytes");
  const intervalMs = value.intervalMs;
  if (intervalMs !== undefined && (typeof intervalMs !== "number" || !Number.isSafeInteger(intervalMs) || intervalMs < 100 || intervalMs > 300000))
    throw new Error("hostedRecovery.intervalMs must be between 100 and 300000");
  const socket = value.socket === undefined ? undefined : text("socket");
  if (socket !== undefined && !path.isAbsolute(socket)) throw new Error("hostedRecovery.socket must be absolute");
  const portalUrl = recoveryPortalUrl(value.portalUrl, socket);
  if (value.emailPurchase !== undefined && typeof value.emailPurchase !== "boolean")
    throw new Error("hostedRecovery.emailPurchase must be a boolean");
  return { origin: origin.origin, serviceId: text("serviceId"), issuer: text("issuer"), secret, intervalMs, socket, portalUrl,
    emailPurchase: value.emailPurchase as boolean | undefined };
}

function recoveryPortalUrl(raw: unknown, socket?: string): string | undefined {
  if (raw === undefined) return undefined;
  if (!socket) throw new Error("hostedRecovery.portalUrl requires hostedRecovery.socket");
  const error = "hostedRecovery.portalUrl must be an HTTPS customer portal ending in /customer";
  if (typeof raw !== "string" || !/^https:\/\/[^/\\\s?#]+\/customer$/.test(raw) || !URL.canParse(raw)) throw new Error(error);
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.pathname !== "/customer" || url.username || url.password)
    throw new Error(error);
  return url.href;
}

function loadHostedDirect(raw: unknown): NowpayDirectConfig | undefined {
  if (raw === undefined) return;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("hostedDirect must be an object");
  const r = raw as Record<string, unknown>;
  const text = (key: string) => {
    const v = r[key];
    if (typeof v !== "string" || !v.trim() || v.includes("\0")) throw new Error(`hostedDirect.${key} is required`);
    return v;
  };
  for (const key of ["socketPath", "racketExecutable", "verifierScript", "trustStore"]) {
    if (!path.isAbsolute(text(key))) throw new Error(`hostedDirect.${key} must be absolute`);
    if (key !== "socketPath" && !fs.existsSync(text(key))) throw new Error(`hostedDirect.${key} does not exist`);
  }
  if (typeof r.purchasingEnabled !== "boolean") throw new Error("hostedDirect.purchasingEnabled must be boolean");
  return { socketPath: text("socketPath"), racketExecutable: text("racketExecutable"), verifierScript: text("verifierScript"),
    trustStore: text("trustStore"), serviceId: text("serviceId"), outProductId: text("outProductId"), issuer: text("issuer"), purchasingEnabled: r.purchasingEnabled };
}

function loadHostedCheckout(raw: unknown, configFile: string): ServerConfig["hostedCheckout"] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`server config ${configFile} hostedCheckout must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const text = (key: string): string => {
    const v = value[key];
    if (typeof v !== "string" || !v.trim()) throw new Error(`hostedCheckout.${key} must be a non-empty string`);
    return v;
  };
  const endpoint = new URL(text("endpoint"));
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(loopback && endpoint.protocol === "http:")) ||
      endpoint.pathname !== "/v1/hosted/alipay-checkout" || endpoint.search || endpoint.username || endpoint.password) {
    throw new Error("hostedCheckout.endpoint must be an absolute /v1/hosted/alipay-checkout URL (https unless loopback)");
  }
  for (const key of ["notifyUrl", "returnUrl"]) {
    const url = new URL(text(key));
    if (url.protocol !== "https:") throw new Error(`hostedCheckout.${key} must be https`);
  }
  const environment = text("environment");
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error("hostedCheckout.environment must be sandbox or production");
  }
  const secretFile = text("secretFile");
  if (!path.isAbsolute(secretFile)) throw new Error("hostedCheckout.secretFile must be an absolute path");
  let secret: Buffer;
  try { secret = fs.readFileSync(secretFile); } catch { throw new Error("hostedCheckout.secretFile is not readable"); }
  if (secret.length < 32 || secret.length > 128) throw new Error("hostedCheckout secret must be 32-128 raw bytes");
  return {
    endpoint: endpoint.toString(), serviceId: text("serviceId"), secret, issuer: text("issuer"),
    appId: text("appId"), merchantPublicKeyPem: text("merchantPublicKeyPem"),
    notifyUrl: text("notifyUrl"), returnUrl: text("returnUrl"), environment,
  };
}

function loadHostedAdmission(raw: unknown, configFile: string): ServerConfig["hostedAdmission"] {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`server config ${configFile} hostedAdmission must be an object`);
  }
  const value = raw as Record<string, unknown>;
  const text = (key: string): string => {
    const v = value[key];
    if (typeof v !== "string" || !v.trim()) throw new Error(`hostedAdmission.${key} must be a non-empty string`);
    return v;
  };
  const endpoint = new URL(text("endpoint"));
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if ((endpoint.protocol !== "https:" && !(loopback && endpoint.protocol === "http:")) ||
      endpoint.pathname !== "/v1/hosted/proof" || endpoint.search || endpoint.username || endpoint.password) {
    throw new Error("hostedAdmission.endpoint must be an absolute /v1/hosted/proof URL (https unless loopback)");
  }
  const secretFile = text("secretFile");
  if (!path.isAbsolute(secretFile)) throw new Error("hostedAdmission.secretFile must be an absolute path");
  let secret: Buffer;
  try { secret = fs.readFileSync(secretFile); } catch { throw new Error("hostedAdmission.secretFile is not readable"); }
  if (secret.length < 32 || secret.length > 128) throw new Error("hostedAdmission secret must be 32-128 raw bytes");
  const enroll = value.enroll;
  if (typeof enroll !== "boolean") throw new Error("hostedAdmission.enroll must be a boolean");
  for (const key of ["racketExecutable", "verifierScript", "trustStore"]) {
    const p = text(key);
    if (!path.isAbsolute(p)) throw new Error(`hostedAdmission.${key} must be an absolute path`);
    if (!fs.existsSync(p)) throw new Error(`hostedAdmission.${key} does not exist`);
  }
  return { endpoint: endpoint.toString(), serviceId: text("serviceId"), secret, issuer: text("issuer"),
    offerId: text("offerId"), racketExecutable: text("racketExecutable"), verifierScript: text("verifierScript"),
    trustStore: text("trustStore"), enroll };
}

/** best-effort egress IP detection for the onboarding guide (domestic first) */
export async function detectEgressIp(): Promise<string | null> {
  try {
    const t = await (await fetch("https://myip.ipip.net", { signal: AbortSignal.timeout(4000) })).text();
    const m = t.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/);
    if (m) return m[1];
  } catch {
    /* fall through */
  }
  try {
    const t = (await (await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(4000) })).text()).trim();
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(t)) return t;
  } catch {
    /* fall through */
  }
  return null;
}

function directQuota<T>(fn: () => T): T {
  try { return fn(); } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (["QUOTA_EXCEEDED", "STORAGE_QUOTA_EXCEEDED"].includes(code))
      throw Object.assign(new PublishError(code, "Monthly hosted allowance is exhausted."), { statusCode: 429 });
    if (["DIRECT_PREVIOUS_OUTCOME_UNRESOLVED", "QUOTA_REQUEST_CONFLICT", "QUOTA_POLICY_CONFLICT", "QUOTA_PERIOD_OVERLAP"].includes(code))
      throw Object.assign(new PublishError("DRAFT_OUTCOME_UNKNOWN", "The prior request or billing period must be reconciled before reuse."), { statusCode: 409 });
    throw error;
  }
}

function attachmentBytes(body: PublishRequest): number {
  return (body.images ?? []).reduce((n, image) => n + Buffer.from(image.data, "base64").length, 0);
}

const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const JOB_MAX_ATTEMPTS = 3;
const JOB_RETRY_DELAY_MS = 5 * 60 * 1000;

interface StoredJob {
  id: string;
  runAt: number;
  body: PublishRequest;
  /** set when scheduled by a user key; quota applies at execution */
  userId: string | null;
  status: JobStatus;
  attempts: number;
  nextAttemptAt: number;
  /** Only pre-publish failures may be retried. Legacy failed jobs without
   * this marker must not be assumed safe: they may be older remote failures. */
  safeToRetry?: boolean;
  /** admission idempotency: same key never enqueues two jobs, and a retry of
   *  an interrupted run reconciles against the same record before re-sending */
  idempotencyKey?: string;
  directQuota?: DirectQuotaTicket;
  result?: PublishResponse;
  error?: string;
}

function jobInfo(j: StoredJob): JobInfo {
  return {
    id: j.id,
    runAt: new Date(j.runAt).toISOString(),
    status: j.status,
    attempts: j.attempts,
    account: j.body.account,
    type: j.body.type,
    title: j.body.title,
    error: j.error,
    mediaId: j.result?.mediaId,
  };
}

/** resolved caller: admin, or a user row */
type Caller = { admin: true } | { admin: false; user: UserRow };

interface IdempotencyRecord {
  mediaId: string;
  at: number;
  account: string;
  title: string;
  type: string;
  /** owning user (null = admin) — records are not visible across callers */
  userId: string | null;
  /** verified request body hash; absent only in pre-v2 persisted records */
  requestFingerprint?: string;
}

/** Reject syntactically valid but damaged entries as well as broken JSON.
 * A null job can crash boot reconciliation; an incomplete job or draft record
 * can silently erase the ability to recover an already-submitted draft. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function isPersistedJob(key: string, value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.body)) return false;
  const body = value.body;
  return typeof value.id === "string" && value.id === key &&
    typeof value.runAt === "number" && Number.isFinite(value.runAt) &&
    typeof value.nextAttemptAt === "number" && Number.isFinite(value.nextAttemptAt) &&
    typeof value.attempts === "number" && Number.isInteger(value.attempts) && value.attempts >= 0 &&
    (value.userId === null || typeof value.userId === "string") &&
    typeof value.status === "string" &&
    ["pending", "running", "done", "failed", "cancelled", "interrupted"].includes(value.status) &&
    typeof body.account === "string" && body.account.length > 0 &&
    typeof body.title === "string" && typeof body.type === "string" &&
    (value.idempotencyKey === undefined || typeof value.idempotencyKey === "string") &&
    (value.directQuota === undefined || (isRecord(value.directQuota) && value.directQuota.subject === value.userId &&
      typeof value.directQuota.requestId === "string" && /^[a-f0-9]{64}$/.test(value.directQuota.requestId))) &&
    (value.error === undefined || typeof value.error === "string") &&
    (value.result === undefined || isRecord(value.result));
}

function isPersistedIdempotency(_key: string, value: unknown): boolean {
  return isRecord(value) &&
    typeof value.mediaId === "string" && value.mediaId.length > 0 &&
    typeof value.at === "number" && Number.isFinite(value.at) &&
    typeof value.account === "string" && value.account.length > 0 &&
    typeof value.title === "string" && typeof value.type === "string" &&
    (value.userId === null || typeof value.userId === "string") &&
    (value.requestFingerprint === undefined || typeof value.requestFingerprint === "string");
}

/** Persistent recovery state must fail closed: missing on first run is fine,
 * but malformed/unreadable existing files are NOT an empty queue/history.
 * Continuing would conceal scheduled jobs or allow repeated WeChat drafts. */
function readPersistedMap<T>(filePath: string, kind: "JOBS" | "IDEMPOTENCY", validEntry: (key: string, value: unknown) => boolean): Record<string, T> {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return Object.create(null) as Record<string, T>;
    // Never echo raw data, filenames or parser excerpts: state may hold credentials.
    throw new Error(`PUBLY_${kind}_STATE_READ_FAILED`);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed) || !Object.entries(parsed).every(([key, entry]) => validEntry(key, entry))) {
      throw new Error("invalid recovery state");
    }
    return Object.assign(Object.create(null) as Record<string, T>, parsed);
  } catch {
    throw new Error(`PUBLY_${kind}_STATE_INVALID`);
  }
}

export function buildApp(config: ServerConfig) {
  // Validate policy before opening SQLite or any other resources. A rejected
  // configuration must not leave a locked database (especially on Windows).
  if (config.hostedDirect && (config.hostedAdmission || config.hostedCheckout || config.sandboxCheckout || config.payments?.enableLegacyCheckout)) {
    throw new Error("hostedDirect requires an exclusive payment and admission configuration");
  }
  if (config.hostedRecovery) {
    const recovery = config.hostedRecovery;
    if (recovery.intervalMs !== undefined && (!Number.isSafeInteger(recovery.intervalMs) || recovery.intervalMs < 100 || recovery.intervalMs > 300000))
      throw new Error("RECOVERY_ACK_INTERVAL");
    for (const billing of [config.hostedAdmission, config.hostedCheckout, config.sandboxCheckout]) {
      if (billing && (billing.serviceId === recovery.serviceId || Buffer.from(billing.secret).equals(Buffer.from(recovery.secret))))
        throw new Error("hostedRecovery requires independent service identity and secret");
    }
  }
  const portalUrl = recoveryPortalUrl(config.hostedRecovery?.portalUrl, config.hostedRecovery?.socket);
  const emailPurchase = config.hostedRecovery?.emailPurchase === true;
  if (emailPurchase && (!portalUrl || !config.hostedDirect || config.payments?.enableLegacyCheckout ||
      !config.publicUrl || !URL.canParse(config.publicUrl) || !/^https:\/\/[^/\\\s?#@]+\/?$/.test(config.publicUrl)))
    throw new Error("Email purchase requires the Direct checkout and customer portal");
  const legacyCheckoutEnabled = config.payments?.enableLegacyCheckout === true;
  // Money must not be taken unless the same deployment can verify and activate
  // the Permit entitlement. Both halves are required for the public flow.
  const hostedPurchaseEnabled = Boolean(config.hostedDirect || (config.hostedCheckout && config.hostedAdmission));
  if (legacyCheckoutEnabled && config.payments?.provider !== "manual") {
    throw new Error("legacy checkout is restricted to manual synthetic testing; online providers require Commerce/Permit");
  }
  const app = Fastify({ bodyLimit: 30 * 1024 * 1024 });
  const dataDir = config.dataDir ?? path.join(os.homedir(), ".publy", "server-data");
  fs.mkdirSync(dataDir, { recursive: true });
  // Inspect both files BEFORE opening SQLite or starting the scheduler. If
  // either state file is corrupt, startup stops without rewriting it.
  const persistedJobs = readPersistedMap<StoredJob>(path.join(dataDir, "jobs.json"), "JOBS", isPersistedJob);
  const persistedIdempotency = readPersistedMap<IdempotencyRecord>(path.join(dataDir, "idempotency.json"), "IDEMPOTENCY", isPersistedIdempotency);

  // every unhandled error leaves this server redacted: fetch/undici messages
  // can embed full URLs with tokens/secrets (#7 — secrets stay out of logs)
  app.setErrorHandler((err: FastifyError, _req, reply) => {
    const status = typeof err.statusCode === "number" && err.statusCode >= 400 ? err.statusCode : 500;
    const code = typeof err.code === "string" && !err.code.startsWith("FST_ERR_") ? err.code : status >= 500 ? "INTERNAL" : "BAD_REQUEST";
    reply.code(status).send({ code, message: redactSecrets(err.message) });
  });

  const store = new Store(dataDir);
  if (config.secretKey) { store.setSecretKey(config.secretKey); store.migrateSecrets(); }
  let recoverySocket: Awaited<ReturnType<typeof openRecoverySocket>> | undefined;
  let recoveryWorker: ReturnType<typeof startRecoveryAcknowledgementWorker> | undefined;
  if (config.hostedRecovery) {
    const recovery = config.hostedRecovery;
    app.addHook("onReady", async () => {
      if (recovery.socket) recoverySocket = await openRecoverySocket(recovery, store, config.hostedDirect !== undefined,
        emailPurchase ? hostedDirectStatus : undefined);
      recoveryWorker = startRecoveryAcknowledgementWorker({ ...recovery, store });
    });
  }
  app.addHook("onClose", async () => {
    await recoverySocket?.close();
    await recoveryWorker?.stop();
    store.close();
  });
  const tokens = new TokenManager(dataDir);
  const materials = new MaterialCache(dataDir);

  const publicUrl = (config.publicUrl ?? `http://localhost:${config.port}`).replace(/\/$/, "");

  // account resolution: admin owns server.json accounts + everything in db;
  // users own only their db accounts
  function resolveAccount(ref: string, caller: Caller): AccountCredential | null {
    if (!caller.admin) {
      const owned = store.findAccount(ref);
      if (owned && owned.ownerUserId === caller.user.id) return owned;
      return null;
    }
    const shared = config.accounts.find((a) => a.name === ref || a.appId === ref);
    if (shared) return { name: shared.name, appId: shared.appId, appSecret: shared.appSecret };
    const row = store.findAccount(ref);
    return row ?? null;
  }

  function planLimit(user: UserRow): number {
    return store.planAllowance(user).monthlyPublishes;
  }

  // webhook: fire-and-forget POST, never blocks the response
  const notifyWebhook = (accountName: string, event: string, extra: Record<string, unknown>) => {
    const hookUrl = config.accounts.find((a) => a.name === accountName)?.webhook;
    if (!hookUrl) return;
    fetch(hookUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event, account: accountName, ts: new Date().toISOString(), ...extra }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      /* best effort */
    });
  };

  // --- audit -----------------------------------------------------------------

  const historyFile = path.join(dataDir, "history.jsonl");
  const audit = (entry: Record<string, unknown>) => {
    // single choke point: error-ish fields are scrubbed before touching disk
    const clean: Record<string, unknown> = { ts: new Date().toISOString() };
    for (const [k, v] of Object.entries(entry)) clean[k] = typeof v === "string" ? redactSecrets(v) : v;
    fs.appendFileSync(historyFile, JSON.stringify(clean) + "\n");
  };
  const readHistory = (limit: number) => {
    try {
      return fs
        .readFileSync(historyFile, "utf-8")
        .trim()
        .split("\n")
        .slice(-limit)
        .map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  };

  // --- scheduled jobs --------------------------------------------------------

  const jobsFile = path.join(dataDir, "jobs.json");
  const jobs: Record<string, StoredJob> = persistedJobs;
  // crash-mid-run reconciliation (#8): a job found "running" at boot has an
  // unknown draft outcome — the process must not silently re-issue a second
  // publish. Surface it as interrupted; retry is an explicit endpoint that
  // re-checks idempotency before sending.
  let reconciled = 0;
  for (const job of Object.values(jobs)) {
    if (job.status === "running") {
      job.status = "interrupted";
      job.error = "interrupted by restart — draft outcome unknown; inspect WeChat drafts before any further action";
      reconciled += 1;
    }
  }
  const saveJobs = () => fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 2), { mode: 0o600 });
  if (reconciled > 0) {
    // Persist the fail-closed recovery decision immediately. Otherwise a
    // second crash leaves jobs.json saying "running" despite the in-memory
    // state being "interrupted", and the state does not survive restart.
    saveJobs();
    audit({ event: "jobs-reconciled", interrupted: reconciled });
  }

  async function runJob(job: StoredJob): Promise<void> {
    job.status = "running";
    saveJobs();
    job.safeToRetry = false;
    // Once the remote publish pipeline starts, an error might mean WeChat
    // accepted the draft but its response was lost. No automatic re-send.
    let publishAttempted = false;
    const body = job.body;
    const caller: Caller = job.userId ? { admin: false, user: store.findUserById(job.userId)! } : { admin: true };
    const cred = resolveAccount(body.account, caller);
    try {
      if (!cred) throw new PublishError("ACCOUNT_NOT_FOUND", `Unknown account "${body.account}"`);
      if (!caller.admin && caller.user.disabledAt) throw new PublishError("USER_DISABLED", "account disabled");
      // idempotency reconciliation before sending: a previous lost run (crash
      // after draft/add, before the status save) may already have delivered
      // this job's draft — a fresh hit means done, never a second draft
      if (job.idempotencyKey) {
        const hit = idempotency[job.idempotencyKey];
        if (hit && Date.now() - hit.at < IDEMPOTENCY_TTL_MS) {
          if (!sameDraftIdentity(hit, body, job.userId)) {
            throw new PublishError("IDEMPOTENCY_CONFLICT", "This request key belongs to a different WeChat draft.");
          }
          job.status = "done";
          job.result = { mediaId: hit.mediaId, deduped: true, account: body.account, title: body.title, requestId: job.idempotencyKey };
          job.error = undefined;
          audit({ event: "scheduled-deduped", account: body.account, title: body.title, jobId: job.id, key: job.idempotencyKey, mediaId: hit.mediaId });
          notifyWebhook(body.account, "publish", { title: body.title, mediaId: hit.mediaId, jobId: job.id, scheduled: true, deduped: true });
          saveJobs();
          return;
        }
      }
      // Admission is checked again at execution: a scheduled job may outlive
      // the entitlement snapshot that admitted it at enqueue time.
      const period = await requireHostedAdmission(caller);
      if (period && !caller.admin) {
        if (!job.idempotencyKey) throw new PublishError("REQUEST_ID_REQUIRED", "Monthly hosted jobs require an idempotency key.");
        job.directQuota = directQuota(() => store.reserveDirect(caller.user.id, job.idempotencyKey!, draftIdempotencyKey(body), period, attachmentBytes(body)));
        saveJobs();
      }
      // Recovering a confirmed draft does not consume a new quota unit.
      if (!caller.admin && !job.directQuota) {
        const limit = planLimit(caller.user);
        if (store.getUsage(caller.user) >= limit) throw new PublishError("QUOTA_EXCEEDED", `monthly limit ${limit} reached`);
      }
      if (!job.directQuota) publishAttempted = true;
      const result = await publishToWechat(body, cred, tokens, materials, () => {
        if (job.directQuota) store.beginDirectSend(job.directQuota);
        publishAttempted = true;
      });
      if (job.directQuota) store.completeDirect(job.directQuota);
      job.status = "done";
      job.result = result;
      job.error = undefined;
      if (job.idempotencyKey) {
        idempotency[job.idempotencyKey] = { mediaId: result.mediaId, at: Date.now(), account: body.account, title: body.title, type: body.type, userId: job.userId, requestFingerprint: draftIdempotencyKey(body) };
        saveIdempotency();
      }
      if (!caller.admin && !job.directQuota) store.incrementUsage(caller.user.id);
      audit({ event: "scheduled-published", account: body.account, type: body.type, title: body.title, mediaId: result.mediaId, jobId: job.id });
      notifyWebhook(body.account, "publish", { title: body.title, mediaId: result.mediaId, jobId: job.id, scheduled: true });
    } catch (err) {
      job.attempts += 1;
      if (job.directQuota && !job.result) {
        store.failDirect(job.directQuota, !publishAttempted || err instanceof WechatError);
        if (err instanceof WechatError) publishAttempted = false;
      }
      if (publishAttempted) {
        // The failure could be after draft/add committed remotely (including a
        // failed local state write). A server-side key cannot query an unknown
        // WeChat draft; automatically retrying could create duplicates.
        job.status = "interrupted";
        job.safeToRetry = false;
        job.error = "draft outcome unknown after publish attempt; inspect WeChat drafts before any further action";
        audit({ event: "scheduled-outcome-unknown", account: body.account, title: body.title, jobId: job.id, attempts: job.attempts });
      } else {
        job.safeToRetry = true;
        job.error = redactSecrets((err as Error).message);
        audit({ event: "scheduled-failed", account: body.account, title: body.title, jobId: job.id, attempts: job.attempts, error: job.error });
        if (job.attempts >= JOB_MAX_ATTEMPTS) {
          job.status = "failed";
          notifyWebhook(body.account, "failed", { title: body.title, jobId: job.id, error: job.error, scheduled: true });
        } else {
          job.status = "pending";
          job.nextAttemptAt = Date.now() + JOB_RETRY_DELAY_MS * job.attempts;
        }
      }
    }
    saveJobs();
  }

  const scheduler = setInterval(
    () => {
      for (const job of Object.values(jobs)) {
        if (job.status === "pending" && job.nextAttemptAt <= Date.now()) void runJob(job);
      }
    },
    config.jobPollMs ?? 30_000,
  );
  scheduler.unref();

  // --- idempotency ------------------------------------------------------------

  const idempotencyFile = path.join(dataDir, "idempotency.json");
  const idempotency: Record<string, IdempotencyRecord> = persistedIdempotency;
  const saveIdempotency = () => fs.writeFileSync(idempotencyFile, JSON.stringify(idempotency), { mode: 0o600 });

  const idempotencyFresh = (key: string): IdempotencyRecord | null => {
    const hit = idempotency[key];
    return hit && Date.now() - hit.at < IDEMPOTENCY_TTL_MS ? hit : null;
  };

  const sameDraftIdentity = (hit: IdempotencyRecord, body: PublishRequest, owner: string | null): boolean =>
    hit.userId === owner &&
    hit.account === body.account &&
    hit.title === body.title &&
    hit.type === body.type &&
    // Prior server files lack this field. Keep legacy same-account/title/type
    // retries readable, while all newly persisted records verify full bytes.
    (!hit.requestFingerprint || hit.requestFingerprint === draftIdempotencyKey(body));

  // test seams: multiuser/readiness tests drive quota and idempotency state
  // directly instead of making real WeChat calls
  app.decorate("store", store);
  app.decorate("idempotency", { records: idempotency, save: saveIdempotency });

  // --- auth ------------------------------------------------------------------

  // Browser return sessions. A return page is display-only; it may trigger a
  // server-side current-proof check, but never grants rights from URL params.
  const hostedSessions = new Map<string, { userId: string; offerId?: string; expiresAt: number }>();
  const HOSTED_SESSION_TTL_MS = 3600_000;
  function issueHostedSession(reply: FastifyReply, userId: string): string {
    const token = crypto.randomBytes(32).toString("base64url");
    hostedSessions.set(token, { userId, expiresAt: Date.now() + HOSTED_SESSION_TTL_MS });
    for (const [key, value] of hostedSessions) if (value.expiresAt <= Date.now()) hostedSessions.delete(key);
    const secure = (config.publicUrl ?? "").startsWith("https:") ? "; Secure" : "";
    reply.header("set-cookie", `publy_hosted_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=3600${secure}`);
    return token;
  }
  function readHostedSession(req: { headers: Record<string, string | string[] | undefined> }): { userId: string; offerId?: string; token: string } | null {
    const raw = req.headers.cookie;
    if (typeof raw !== "string") return null;
    const match = raw.split(";").map((part) => part.trim()).find((part) => part.startsWith("publy_hosted_session="));
    if (!match) return null;
    const token = match.slice("publy_hosted_session=".length);
    const session = hostedSessions.get(token);
    if (!session || session.expiresAt <= Date.now()) { hostedSessions.delete(token); return null; }
    return { userId: session.userId, offerId: session.offerId, token };
  }

  function auth(callerKey: string | undefined): Caller | null {
    if (!callerKey) return null;
    if (config.apiKey && callerKey === config.apiKey) return { admin: true };
    const user = store.findUserByKey(callerKey);
    if (!user || user.disabledAt) return null;
    return { admin: false, user };
  }

  /** Paid hosted users must pass current-state proof + Permit admission.
   * Free users stay on the local free allowance; admins are the operator. */
  async function directDecision(user: UserRow) {
    const result = await consultNowpayDirect(config.hostedDirect!, user.id, store.hostedFence());
    if (result.status === "allowed") store.setDirectPeriod(user.id, Date.parse(result.validFrom), Date.parse(result.validUntil));
    return result;
  }

  async function hostedDirectStatus(user: UserRow) {
    const decision = await directDecision(user);
    if (decision.status === "allowed") return { status: "active", validUntil: decision.validUntil,
      setupUrl: new URL("/setup", config.publicUrl).href };
    if (decision.status === "purchase-required") {
      const uri = decision.qrUrl ?? decision.purchaseUrl;
      return { status: "purchase-required", purchaseUrl: decision.purchaseUrl,
        qrDataUrl: uri ? await QRCode.toDataURL(uri, { width: 256, margin: 2 }) : undefined };
    }
    return null;
  }

  async function requireHostedAdmission(caller: Caller): Promise<DirectPeriod | null> {
    if (caller.admin) return null;
    if (config.hostedDirect) {
      const current = store.findUserById(caller.user.id);
      if (!current || current.disabledAt) throw new PublishError("USER_DISABLED", "Account access is unavailable.");
      if (store.countAccountsOwnedBy(current.id) > 1) throw new PublishError("ACCOUNT_LIMIT", "Personal supports one bound account; remove extra bindings before submission.");
      const decision = await directDecision(current);
      if (decision.status !== "allowed") throw new PublishError("HOSTED_ADMISSION_REQUIRED", "Current monthly entitlement could not be verified.");
      return { validFrom: Date.parse(decision.validFrom), validUntil: Date.parse(decision.validUntil) };
    }
    const admission = config.hostedAdmission;
    if (!admission || caller.user.plan === "free") return null;
    const plan = caller.user.plan as "personal" | "studio";
    const subject = store.resolveHostedSubject(caller.user.id);
    if (!subject) throw new PublishError("HOSTED_IDENTITY_MISSING", "Paid hosted use requires an enrolled hosted identity.");
    const offerId = store.latestHostedOffer(caller.user.id) ?? admission.offerId;
    const decision = await checkHostedAdmission({ endpoint: admission.endpoint, serviceId: admission.serviceId,
      secret: admission.secret, issuer: admission.issuer, offerId, subject, plan,
      racketExecutable: admission.racketExecutable, verifierScript: admission.verifierScript,
      trustStore: admission.trustStore, fence: store.hostedFence(), enroll: admission.enroll,
      fetcher: admission.fetcher });
    if (!decision.allowed) throw new PublishError("HOSTED_ADMISSION_REQUIRED", `Hosted entitlement is not current (${decision.reason ?? "denied"}).`);
    return null;
  }

  app.addHook("onRequest", async (req, reply) => {
    if (req.url.startsWith("/v1/")) reply.header("cache-control", "no-store");
    const workbenchMethod = workbenchCorsMethod(req.url);
    if (workbenchMethod) {
      reply.header("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
      if (req.method === "OPTIONS") {
        if (req.headers.origin !== WORKBENCH_ORIGIN ||
            !validWorkbenchPreflight(workbenchMethod, req.headers["access-control-request-method"], req.headers["access-control-request-headers"])) {
          return reply.code(403).send({ code: "ORIGIN_NOT_ALLOWED" });
        }
        return reply.header("access-control-allow-origin", WORKBENCH_ORIGIN)
          .header("access-control-allow-methods", workbenchMethod)
          .header("access-control-allow-headers", "x-api-key, content-type")
          .code(204).send();
      }
      if (req.method === workbenchMethod && req.headers.origin === WORKBENCH_ORIGIN) {
        reply.header("access-control-allow-origin", WORKBENCH_ORIGIN);
      }
    }
    // the /admin page SHELL is public (it's just html); its data endpoints
    // (/v1/admin/*) still require the admin key
    if (req.url.split("?")[0] === "/setup" || req.url === "/health" || req.url === "/" || req.url === "/admin" || req.url === "/hosted" ||
        req.url === "/v1/signup" || req.url.split("?")[0] === "/v1/account-status" || req.url.startsWith("/hosted") || req.url.startsWith("/purchase") || req.url.startsWith("/order/") || req.url.startsWith("/lookup") || req.url.startsWith("/pay/")) return;
    const caller = auth(req.headers["x-api-key"] as string | undefined);
    if (!caller) {
      await reply.code(401).send({ code: "UNAUTHORIZED", message: "Invalid API key" });
      return;
    }
    (req as unknown as { caller: Caller }).caller = caller;
  });

  // Explicit routes ensure Fastify invokes the preflight hook for these paths.
  for (const route of ["/v1/accounts", "/v1/publish", "/v1/publish-result/:key"]) {
    app.options(route, async (_req, reply) => reply.code(403).send({ code: "ORIGIN_NOT_ALLOWED" }));
  }

  // --- public storefront (no auth) -------------------------------------------

  // naive per-IP rate limit for unauthenticated storefront writes
  const rateMap = new Map<string, number[]>();
  const RATE_WINDOW_MS = 3600_000;
  const RATE_MAX = 20;
  function rateLimited(ip: string): boolean {
    const now = Date.now();
    const hits = (rateMap.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    hits.push(now);
    rateMap.set(ip, hits);
    return hits.length > RATE_MAX;
  }

  app.get("/health", async () => ({ status: "ok", service: "publy-server", protocol: "v1" }));
  // Historical checkout is not Commerce/Permit-authorized public billing.
  const checkoutClosed = (reply: FastifyReply) =>
    reply.code(503).send({ code: "CHECKOUT_NOT_AVAILABLE", message: "Public hosted subscriptions are not open" });
  app.get("/", async (_req, reply) => legacyCheckoutEnabled
    ? reply.type("text/html").send(purchasePage(config.publicIp ?? "（探测中，稍后刷新可见）"))
    : reply.type("text/html").send(hostedResultPage("Publy", "公开托管尚未开放。已有账户可连接公众号，本地预览与自托管仍然免费。Public hosted subscriptions are not open; existing users can connect their account.", false)));
  app.get("/setup", async (_req, reply) => reply.header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer").header("x-content-type-options", "nosniff")
    .type("text/html").send(setupPage(config.publicIp, portalUrl)));
  app.get("/admin", async (_req, reply) => reply.type("text/html").send(adminPage()));
  app.get("/hosted", async (_req, reply) => {
    reply.header("cache-control", "no-store");
    if (emailPurchase) return reply.redirect(portalUrl!, 303);
    return reply.type("text/html").send(hostedPurchasePage(hostedPurchaseEnabled, config.publicUrl, Boolean(config.hostedDirect), config.supportContact, portalUrl));
  });
  app.get("/hosted/return", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const page = (title: string, message: string, ok = false) => reply.type("text/html").send(hostedResultPage(title, message, ok));
    const session = readHostedSession(req as unknown as { headers: Record<string, string | string[] | undefined> });
    if (!session) return page("无法确认购买会话", config.hostedDirect ? "请回到购买页，使用原 API Key 恢复相同账户并刷新权益。" : "请使用购买时的同一浏览器打开此页；支付结果以 Commerce/支付宝回调为准。");
    const user = store.findUserById(session.userId);
    if (!user || user.disabledAt) return page("账号不可用", "该账号已停用，请联系运营者。");
    if (config.hostedDirect) {
      const decision = await directDecision(user);
      return decision.status === "allowed"
        ? page("已开通", `Personal 月包有效期至 ${decision.validUntil}。返回购买页可恢复账户。`, true)
        : page("尚未确认权益", "请回到原浏览器的购买页刷新状态；返回此页面本身不会开通权益。");
    }
    if (!session.offerId) return page("尚未创建订单", "没有找到这次购买的套餐，请重新从购买页发起。");
    const offer = isHostedOfferId(session.offerId) ? HOSTED_OFFERS[session.offerId] : null;
    if (!offer) return page("套餐无效", "该订单的套餐无法识别，请联系运营者。");
    const admission = config.hostedAdmission;
    if (!admission) return page("权益服务未配置", "支付已完成时也不会开通服务；请联系运营者配置 Commerce/Permit 后再试。");
    const subject = store.resolveHostedSubject(user.id);
    if (!subject) return page("账号未绑定托管身份", "请联系运营者重新建立 hosted identity。");
    const decision = await checkHostedAdmission({ endpoint: admission.endpoint, serviceId: admission.serviceId,
      secret: admission.secret, issuer: admission.issuer, offerId: session.offerId, subject, plan: offer.plan,
      racketExecutable: admission.racketExecutable, verifierScript: admission.verifierScript,
      trustStore: admission.trustStore, fence: store.hostedFence(), enroll: admission.enroll, fetcher: admission.fetcher });
    if (!decision.allowed) return page("还在确认支付", "Commerce 尚未给出与这笔订单匹配的当前权益。请稍后刷新；若已扣款但仍无权益，请联系运营者。");
    const paidThrough = Date.parse(decision.useExpiresAt ?? "");
    if (!Number.isSafeInteger(paidThrough) || paidThrough <= Date.now()) return page("权益已过期", "当前 Permit 权益已不在有效期内，请联系运营者。");
    store.setPlanUntil(user.id, offer.plan, paidThrough);
    store.recordHostedPurchase(user.id, session.offerId, "activation");
    audit({ event: "hosted-activated", userId: user.id, plan: offer.plan, entitlementId: decision.entitlementId, revision: decision.revision });
    return page("已开通", `已按 Permit 权益开通 ${offer.label}，有效期至 ${new Date(paidThrough).toISOString().slice(0, 10)}。`, true);
  });

  // The disabled path must never initialize a configured external gateway.
  const payments = createProvider(legacyCheckoutEnabled ? config.payments : { provider: "manual" }, store, (order) => {
    audit({ event: "purchase-paid", contact: order.contact, plan: order.plan, months: order.months, orderId: order.id });
  });
  console.log(`[payments] provider: ${payments.provider.name}`);
  const pollThrottle = new Map<string, number>();

  app.post<{ Body: { contact?: string; plan?: string; months?: number } }>("/purchase", async (req, reply) => {
    if (!legacyCheckoutEnabled) return checkoutClosed(reply);
    const ip = req.ip ?? "unknown";
    if (rateLimited(ip)) {
      return reply.code(429).send({ code: "RATE_LIMITED", message: "too many requests, try later" });
    }
    const { contact, plan, months } = req.body ?? {};
    if (!contact || !/^\S{1,64}$/.test(contact)) return reply.code(400).send({ code: "BAD_REQUEST", message: "contact required" });
    if (plan !== "personal" && plan !== "studio") {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "plan must be personal or studio" });
    }
    const price = PRICES[plan as Exclude<Plan, "free">].find((p) => p.months === Number(months));
    if (!price) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "months must be 1 or 12" });
    }
    const order = store.createOrder(contact, plan as Plan, Number(months), price.fen, payments.provider.name);
    try {
      const payment = await payments.provider.createPayment(
        order,
        `${publicUrl}/pay/xunhupay/notify`,
        `${publicUrl}/order/${order.id}`,
      );
      if (payment) return { orderId: order.id, payUrl: payment.payUrl };
      return { orderId: order.id, manual: true };
    } catch (err) {
      return reply.code(502).send({ code: "PAYMENT_PROVIDER_ERROR", message: (err as Error).message });
    }
  });

  app.get<{ Params: { id: string } }>("/order/:id", async (req, reply) => {
    if (!legacyCheckoutEnabled) return checkoutClosed(reply);
    const order = store.findOrder((req.params as { id: string }).id);
    if (!order) return reply.code(404).send({ code: "NOT_FOUND", message: "no such order" });
    if (order.status !== "paid") {
      // lazy active query: providers with polling (alipay) settle orders here,
      // throttled so page polling doesn't hammer the gateway
      if (payments.provider.pollOrder && !pollThrottle.has(order.id)) {
        pollThrottle.set(order.id, Date.now());
        try {
          if ((await payments.provider.pollOrder(order)) === "paid") payments.completeOrder(order.id);
        } catch {
          /* gateway hiccup — stay pending, next poll retries */
        } finally {
          setTimeout(() => pollThrottle.delete(order.id), 4000);
        }
      }
    }
    const fresh = store.findOrder(order.id)!;
    if (fresh.status !== "paid") return { orderId: fresh.id, status: fresh.status };
    const user = store.findUserByContact(fresh.contact);
    return { orderId: fresh.id, status: "paid", apiKey: user?.apiKey, plan: user?.plan, expiresAt: user?.expiresAt };
  });

  app.get<{ Querystring: { contact?: string } }>("/lookup", async (req, reply) => {
    if (!legacyCheckoutEnabled) return checkoutClosed(reply);
    const contact = (req.query as { contact?: string }).contact ?? "";
    const user = store.findUserByContact(contact);
    if (!user) return { keys: [] };
    return { keys: [user.apiKey.slice(-4)], plan: user.plan, expiresAt: user.expiresAt };
  });

  app.post<{ Body: Record<string, unknown> }>("/pay/xunhupay/notify", async (req, reply) => {
    if (!legacyCheckoutEnabled) return checkoutClosed(reply);
    const orderId = payments.provider.verifyNotify(req.body);
    if (!orderId) return reply.code(400).send({ code: "BAD_SIGNATURE" });
    const done = payments.completeOrder(orderId);
    if (!done || done.status !== "paid") return reply.code(400).send({ code: "FULFILLMENT_FAILED" });
    audit({ event: "purchase-completed", orderId, contact: done.contact });
    return "success";
  });

  // --- user routes -------------------------------------------------------------

  app.get("/verify", async (req) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    return caller.admin
      ? { ok: true, admin: true, accounts: [...config.accounts.map((a) => a.name), ...store.listAccounts().map((a) => a.name)] }
      : { ok: true, accounts: store.listAccounts().filter((a) => a.ownerUserId === caller.user.id).map((a) => a.name) };
  });

  app.get("/v1/quota", async (req) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    if (caller.admin) return { admin: true, unlimited: true };
    const limit = planLimit(caller.user);
    return { plan: caller.user.plan, used: store.getUsage(caller.user), limit, expiresAt: caller.user.expiresAt || undefined };
  });

  // Public, rate-limited account creation for the hosted purchase flow. It
  // only exists when a Commerce checkout is configured; a free key alone never
  // grants paid rights. Duplicate contacts fail closed instead of leaking a key.
  const signupAttempts = new Map<string, number[]>();
  app.post<{ Body: unknown }>("/v1/signup", async (req, reply) => {
    if (emailPurchase) return reply.code(410).send({ code: "USE_CUSTOMER_PORTAL", portalUrl });
    if (!hostedPurchaseEnabled) return reply.code(503).send({ code: "SIGNUP_NOT_AVAILABLE", message: "hosted purchase and admission are not both configured" });
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).sort().join(",") !== "contact") {
      return reply.code(400).send({ code: "BAD_SIGNUP_REQUEST" });
    }
    const contact = (body as Record<string, unknown>).contact;
    if (typeof contact !== "string" || !/^\S{3,120}$/.test(contact)) {
      return reply.code(400).send({ code: "BAD_CONTACT" });
    }
    const now = Date.now();
    const ip = req.ip || "unknown";
    const attempts = (signupAttempts.get(ip) ?? []).filter((t) => now - t < 3600_000);
    if (attempts.length >= 5) return reply.code(429).send({ code: "RATE_LIMITED" });
    attempts.push(now);
    signupAttempts.set(ip, attempts);
    if (store.findUserByContact(contact)) return reply.code(409).send({ code: "CONTACT_TAKEN" });
    const user = store.createUser(contact, "free", 1);
    const subject = config.hostedDirect ? user.id : store.enrollHostedSubject(user.id);
    issueHostedSession(reply, user.id);
    audit({ event: "hosted-signup", userId: user.id });
    reply.header("cache-control", "no-store");
    return { userId: user.id, apiKey: user.apiKey, subject };
  });

  // Self-service account status for lost API keys: masked tail only. Reset
  // stays operator-verified (contacts are unverified strings; self-service
  // rotation would let anyone who knows a contact take over that account).
  const statusAttempts = new Map<string, number[]>();
  app.get("/v1/account-status", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const contact = (req.query as { contact?: string }).contact ?? "";
    if (!/^\S{3,120}$/.test(contact)) return reply.code(400).send({ code: "BAD_CONTACT" });
    const now = Date.now();
    const ip = req.ip || "unknown";
    const attempts = (statusAttempts.get(ip) ?? []).filter((t) => now - t < 3600_000);
    if (attempts.length >= 10) return reply.code(429).send({ code: "RATE_LIMITED" });
    attempts.push(now);
    statusAttempts.set(ip, attempts);
    const user = store.findUserByContact(contact);
    if (!user || user.disabledAt) return { exists: false };
    return {
      exists: true,
      plan: user.plan,
      expiresAt: user.expiresAt,
      keyTail: user.apiKey.slice(-4),
      disabled: Boolean(user.disabledAt),
    };
  });

  app.post("/v1/hosted/session", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    if (!config.hostedDirect) return checkoutClosed(reply);
    if (caller.admin) return reply.code(403).send({ code: "CUSTOMER_ACCOUNT_REQUIRED" });
    issueHostedSession(reply, caller.user.id);
    reply.header("cache-control", "no-store");
    return { userId: caller.user.id };
  });

  app.post("/v1/hosted/status", async (req, reply) => {
    reply.header("cache-control", "no-store");
    const caller = (req as unknown as { caller: Caller }).caller;
    if (!config.hostedDirect) return checkoutClosed(reply);
    if (caller.admin) return reply.code(403).send({ code: "CUSTOMER_ACCOUNT_REQUIRED" });
    const decision = await directDecision(caller.user);
    if (decision.status === "allowed") return { status: "active", plan: "personal", validFrom: decision.validFrom, validUntil: decision.validUntil };
    if (decision.status === "purchase-required") {
      const uri = decision.qrUrl ?? decision.purchaseUrl;
      return { status: "purchase-required", purchaseUrl: decision.purchaseUrl,
        qrDataUrl: uri ? await QRCode.toDataURL(uri, { width: 256, margin: 2 }) : undefined };
    }
    return reply.code(decision.status === "unavailable" ? 503 : 403).send({ code: "HOSTED_ADMISSION_REQUIRED", status: decision.status });
  });

  // Sandbox-only integration seam: no configuration file can enable this
  // route. It prepares a signed order, never confirms payment or grants rights.
  const sandboxCheckoutAttempts = new Map<string, number[]>();
  app.post<{ Body: unknown }>("/v1/hosted/checkout", async (req, reply) => {
    if (config.hostedDirect) return reply.code(409).send({ code: "USE_CURRENT_ENTITLEMENT", message: "Use the authenticated hosted status endpoint for the current monthly offer." });
    const sandbox = config.sandboxCheckout;
    if (!sandbox && !hostedPurchaseEnabled) return reply.code(503).send({ code: "CHECKOUT_NOT_AVAILABLE" });
    const caller = (req as unknown as { caller: Caller }).caller;
    if (caller.admin) return reply.code(403).send({ code: "CUSTOMER_ACCOUNT_REQUIRED" });
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.keys(body).sort().join(",") !== "offer,requestId") return reply.code(400).send({ code: "BAD_CHECKOUT_REQUEST" });
    const value = body as Record<string, unknown>;
    if (!isHostedOfferId(value.offer) ||
        typeof value.requestId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(value.requestId)) {
      return reply.code(400).send({ code: "BAD_CHECKOUT_REQUEST" });
    }
    const subject = store.resolveHostedSubject(caller.user.id);
    if (!subject) return reply.code(403).send({ code: "HOSTED_IDENTITY_NOT_ENROLLED" });
    const session = readHostedSession(req as unknown as { headers: Record<string, string | string[] | undefined> });
    if (session?.userId === caller.user.id) {
      const stored = hostedSessions.get(session.token);
      if (stored) stored.offerId = value.offer;
    } else issueHostedSession(reply, caller.user.id);
    const now = Date.now();
    const attempts = (sandboxCheckoutAttempts.get(caller.user.id) ?? []).filter((t) => now - t < 3600_000);
    if (attempts.length >= 20) return reply.code(429).send({ code: "RATE_LIMITED" });
    attempts.push(now);
    sandboxCheckoutAttempts.set(caller.user.id, attempts);
    // Namespacing prevents one user's request ID from colliding with another's.
    const requestId = crypto.createHash("sha256").update(subject).update("\0").update(value.requestId).digest("hex");
    store.recordHostedPurchase(caller.user.id, value.offer, requestId);
    const checkout = (config.hostedCheckout ?? sandbox)!;
    const result = await requestHostedCheckout({
      ...checkout, environment: config.hostedCheckout ? config.hostedCheckout.environment : "sandbox",
      requestId, amountFen: HOSTED_OFFERS[value.offer].fen,
      scope: { issuer: checkout.issuer, subjectType: "account", subjectId: subject, offerId: value.offer, productId: "publy" },
    });
    reply.header("cache-control", "no-store");
    return result.status === "ready" ? result : reply.code(503).send({ code: "CHECKOUT_OUTCOME_UNKNOWN" });
  });

  // self-serve account binding: the customer validates their own AppID +
  // AppSecret from THIS server (which also surfaces the IP-whitelist step)
  // and binds the account to their user — no operator in the loop.
  const bindAttempts = new Map<string, number[]>();
  app.post<{ Body: { appId?: string; appSecret?: string; accountName?: string } }>("/v1/bind", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    if (caller.admin) return reply.code(400).send({ code: "BAD_REQUEST", message: "use /v1/admin/accounts for admin-owned accounts" });
    const user = caller.user;
    if (user.disabledAt) return reply.code(403).send({ code: "USER_DISABLED", message: "account disabled" });

    const { appId, appSecret, accountName } = req.body ?? {};
    if (!appId || !appSecret) return reply.code(400).send({ code: "BAD_REQUEST", message: "appId / appSecret required" });
    // brute-force guard on bind attempts (per user)
    const now = Date.now();
    const attempts = (bindAttempts.get(user.id) ?? []).filter((t) => now - t < 3600_000);
    if (attempts.length >= 10) {
      return reply.code(429).send({ code: "RATE_LIMITED", message: "too many bind attempts, try later" });
    }
    attempts.push(now);
    bindAttempts.set(user.id, attempts);

    // plan account limit
    const limit = config.hostedDirect ? 1 : store.planAllowance(user).accounts;
    if (store.countAccountsOwnedBy(user.id) >= limit) {
      return reply.code(400).send({ code: "ACCOUNT_LIMIT", message: `account limit is ${limit}; contact your server operator for help` });
    }

    const name = (accountName ?? appId).trim().slice(0, 40) || appId;
    if (config.accounts.some((account) => account.name === name) || store.findAccount(name)) {
      return reply.code(409).send({ code: "ACCOUNT_NAME_TAKEN", message: "This account name is already in use; choose another name." });
    }

    // live validation from this server (surfaces the IP-whitelist step)
    const check = await checkWechatCredential(appId, appSecret);
    audit({ event: "bind-attempt", contact: user.contact, appId, ok: check.ok, errcode: check.errcode, ip: check.ip });
    if (!check.ok) {
      return reply.code(400).send({
        code: check.errcode === 40164 ? "NEEDS_WHITELIST" : "WECHAT_CHECK_FAILED",
        message: check.message,
        ip: check.ip,
      });
    }

    // Recheck authority and allowance after the remote validation. Insert
    // conditionally in SQLite; never overwrite another owner's account.
    const currentUser = store.findUserById(user.id);
    if (!currentUser || currentUser.disabledAt || currentUser.apiKey !== user.apiKey) {
      return reply.code(403).send({ code: "USER_DISABLED", message: "account access changed during validation" });
    }
    const currentLimit = config.hostedDirect ? 1 : store.planAllowance(currentUser).accounts;
    if (!store.insertOwnedAccount({ name, appId, appSecret, ownerUserId: user.id }, currentLimit)) {
      if (store.findAccount(name)) return reply.code(409).send({ code: "ACCOUNT_NAME_TAKEN", message: "This account name is already in use; choose another name." });
      return reply.code(400).send({ code: "ACCOUNT_LIMIT", message: `plan limit is ${currentLimit} account(s)` });
    }
    audit({ event: "bound", contact: user.contact, appId, accountName: name });
    return { ok: true, accountName: name };
  });

  app.post<{ Body: PublishRequest }>("/v1/publish", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const body = req.body;
    if (!body || typeof body !== "object") {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "JSON body required" });
    }
    if (!body.account) return reply.code(400).send({ code: "BAD_REQUEST", message: '"account" is required' });
    if (!body.title) return reply.code(400).send({ code: "BAD_REQUEST", message: '"title" is required' });
    if (body.type !== "article" && body.type !== "image_post") {
      return reply.code(400).send({ code: "BAD_REQUEST", message: '"type" must be "article" or "image_post"' });
    }

    // ownership for user keys
    if (!caller.admin) {
      const owned = store.findAccount(body.account);
      if (!owned || owned.ownerUserId !== caller.user.id) {
        return reply.code(403).send({ code: "ACCOUNT_NOT_OWNED", message: `Account "${body.account}" is not bound to your user` });
      }
    }

    // A confirmed retry must resolve to the already-created draft even if
    // the caller has since reached quota. Check idempotency BEFORE quotas;
    // only genuinely new draft admissions consume quota.
    const quotaLimit = caller.admin ? null : planLimit(caller.user);
    const quotaExceeded = !caller.admin && store.getUsage(caller.user) >= quotaLimit!;
    const quotaReply = () => reply.code(429).send({
      code: "QUOTA_EXCEEDED",
      message: `monthly limit ${quotaLimit} reached; contact your server operator for help`,
    });

    const key = body.idempotencyKey;
    if (key !== undefined && (typeof key !== "string" || key.length < 1 || key.length > 256)) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "idempotencyKey must be a non-empty string up to 256 characters" });
    }
    const owner = caller.admin ? "admin" : `user:${caller.user.id}`;
    const fingerprint = key ? draftIdempotencyKey(body) : "";
    if (key) {
      const hit = idempotencyFresh(key);
      if (hit) {
        if (!sameDraftIdentity(hit, body, caller.admin ? null : caller.user.id)) {
          return reply.code(409).send({
            code: "IDEMPOTENCY_CONFLICT",
            message: "This request key belongs to a different WeChat draft; inspect the previous result and use a new request identity for changed content.",
          });
        }
        // re-delivery of a request whose draft already landed — the response
        // names the original destination so a caller that lost the first
        // response can reconcile instead of sending a second publish (#7)
        const pending = store.getImmediateClaim(key);
        if (pending && pending.state === "pending" && pending.owner === owner && pending.fingerprint === fingerprint && hit.requestFingerprint === fingerprint) {
          store.confirmImmediate(key, owner, fingerprint, hit.mediaId, hit.at);
        }
        audit({ event: "deduped", key, account: body.account, title: body.title });
        return { mediaId: hit.mediaId, deduped: true, account: hit.account || body.account, title: hit.title || body.title, requestId: key };
      }
      const prior = store.getImmediateClaim(key);
      if (prior && (prior.state === "pending" || !prior.mediaId || prior.completedAt === null || ((config.hostedDirect && !caller.admin) || Date.now() - prior.completedAt < IDEMPOTENCY_TTL_MS))) {
        if (prior.owner !== owner || prior.fingerprint !== fingerprint) {
          return reply.code(409).send({ code: "IDEMPOTENCY_CONFLICT", message: "This request key belongs to a different draft." });
        }
        if (prior.state === "confirmed" && prior.mediaId) {
          return { mediaId: prior.mediaId, deduped: true, account: body.account, title: body.title, requestId: key };
        }
        return reply.code(409).send({ code: "DRAFT_OUTCOME_UNKNOWN", message: "The original draft outcome is unknown. Inspect WeChat drafts before another submission.", requestId: key });
      }
    }

    if (config.hostedDirect && !caller.admin && !key) return reply.code(400).send({ code: "REQUEST_ID_REQUIRED", message: "Monthly hosted requests require an idempotency key." });
    let directPeriod: DirectPeriod | null = null;
    try {
      directPeriod = await requireHostedAdmission(caller);
    } catch (error) {
      if (error instanceof PublishError) return reply.code(403).send({ code: error.code, message: error.message });
      throw error;
    }

    if (body.publishAt) {
      const runAt = new Date(body.publishAt).getTime();
      if (Number.isNaN(runAt) || runAt < Date.now() - 60_000) {
        return reply.code(400).send({ code: "BAD_REQUEST", message: `invalid publishAt "${body.publishAt}"` });
      }
      // idempotent job admission: a retry of the same request identity must
      // not enqueue a second job for the same draft (#8)
      if (key) {
        const twin = Object.values(jobs).find(
          (j) => j.idempotencyKey === key && (j.status === "pending" || j.status === "running" || j.status === "interrupted") && (caller.admin ? j.userId === null : j.userId === caller.user.id),
        );
        if (twin) {
          if (draftIdempotencyKey(twin.body) !== draftIdempotencyKey(body)) {
            return reply.code(409).send({
              code: "IDEMPOTENCY_CONFLICT",
              message: "This request key already schedules a different WeChat draft.",
            });
          }
          audit({ event: "deduped", key, account: body.account, title: body.title, jobId: twin.id, admission: true });
          return { jobId: twin.id, runAt: new Date(twin.runAt).toISOString(), scheduled: true, deduped: true };
        }
      }
      if (directPeriod && runAt >= directPeriod.validUntil) return reply.code(400).send({ code: "SCHEDULE_OUTSIDE_ENTITLEMENT" });
      if (!directPeriod && quotaExceeded) return quotaReply();
      let ticket: DirectQuotaTicket | undefined;
      if (directPeriod && !caller.admin) ticket = directQuota(() => store.reserveDirect(caller.user.id, key!, fingerprint, directPeriod!, attachmentBytes(body)));
      const id = crypto.randomUUID();
      jobs[id] = { id, runAt, body, userId: caller.admin ? null : caller.user.id, status: "pending", attempts: 0, nextAttemptAt: runAt, idempotencyKey: key, directQuota: ticket };
      saveJobs();
      audit({ event: "scheduled", account: body.account, type: body.type, title: body.title, runAt: new Date(runAt).toISOString(), jobId: id });
      return { jobId: id, runAt: new Date(runAt).toISOString(), scheduled: true };
    }

    if (!directPeriod && quotaExceeded) return quotaReply();
    if (key && Object.values(jobs).some((j) => j.idempotencyKey === key && ["pending", "running", "interrupted"].includes(j.status))) {
      return reply.code(409).send({ code: "IDEMPOTENCY_CONFLICT", message: "This request key already identifies a scheduled draft." });
    }

    let claimed = false, draftStarted = false, completed = false;
    let directTicket: DirectQuotaTicket | undefined;
    try {
      const cred = resolveAccount(body.account, caller);
      if (!cred) {
        const code = caller.admin ? "ACCOUNT_NOT_FOUND" : "ACCOUNT_NOT_OWNED";
        return reply.code(caller.admin ? 400 : 403).send({ code, message: `Unknown/unowned account "${body.account}"` });
      }
      if (key) {
        const directClaim = directPeriod && !caller.admin
          ? directQuota(() => store.claimDirectImmediate(key, owner, fingerprint, caller.user.id, directPeriod!, attachmentBytes(body), { account: body.account, title: body.title })) : null;
        const outcome = directClaim?.outcome ?? store.claimImmediate(key, owner, fingerprint, Date.now(), IDEMPOTENCY_TTL_MS, { account: body.account, title: body.title });
        directTicket = directClaim?.ticket;
        if (outcome !== "claimed") {
          const prior = store.getImmediateClaim(key);
          if (!prior || prior.owner !== owner || prior.fingerprint !== fingerprint) return reply.code(409).send({ code: "IDEMPOTENCY_CONFLICT", message: "This request key belongs to a different draft." });
          if (prior.state === "confirmed" && prior.mediaId) return { mediaId: prior.mediaId, deduped: true, account: body.account, title: body.title, requestId: key };
          return reply.code(409).send({ code: "DRAFT_OUTCOME_UNKNOWN", message: "The original draft outcome is unknown. Inspect WeChat drafts before another submission.", requestId: key });
        }
        claimed = true;
      }
      const result: PublishResponse = await publishToWechat(body, cred, tokens, materials, () => { if (directTicket) store.beginDirectSend(directTicket); draftStarted = true; });
      if (key) {
        if (directTicket) store.confirmDirectImmediate(directTicket, key, owner, fingerprint, result.mediaId);
        else store.confirmImmediate(key, owner, fingerprint, result.mediaId, Date.now());
        completed = true;
        idempotency[key] = { mediaId: result.mediaId, at: Date.now(), account: body.account, title: body.title, type: body.type, userId: caller.admin ? null : caller.user.id, requestFingerprint: draftIdempotencyKey(body) };
        saveIdempotency();
      }
      if (!caller.admin && !directTicket) store.incrementUsage(caller.user.id);
      audit({ event: "published", account: body.account, type: body.type, title: body.title, mediaId: result.mediaId, key, user: caller.admin ? "admin" : caller.user.contact });
      notifyWebhook(body.account, "publish", { title: body.title, mediaId: result.mediaId });
      // echo the submitted identity: results name their own destination and
      // request so clients cannot attach them to the wrong preview (#7)
      return { ...result, account: body.account, title: body.title, requestId: key };
    } catch (err) {
      if (directTicket && !completed && draftStarted && !(err instanceof WechatError)) store.failDirect(directTicket, false);
      if (claimed && key && !completed && (!draftStarted || err instanceof WechatError)) {
        // Before draft/add, or on an explicit WeChat rejection, no draft was
        // created. Release the claim so the user can correct and retry.
        if (directTicket) store.releaseDirectImmediate(directTicket, key, owner, fingerprint);
        else store.releaseImmediate(key, owner, fingerprint);
        claimed = false;
      }
      if (claimed) {
        audit({ event: "outcome-unknown", account: body.account, type: body.type, title: body.title, key });
        return reply.code(409).send({ code: "DRAFT_OUTCOME_UNKNOWN", message: "The draft outcome cannot be confirmed. Inspect WeChat drafts before another submission.", requestId: key });
      }
      audit({ event: "failed", account: body.account, type: body.type, title: body.title, error: (err as Error).message });
      notifyWebhook(body.account, "failed", { title: body.title, error: (err as Error).message });
      if (err instanceof PublishError) {
        const status = "statusCode" in err && typeof err.statusCode === "number" ? err.statusCode : err.code === "HOSTED_ADMISSION_REQUIRED" || err.code === "HOSTED_IDENTITY_MISSING" ? 403 : 400;
        return reply.code(status).send({ code: err.code, message: err.message });
      }
      if (err instanceof WechatError) {
        return reply.code(502).send({ code: `WECHAT_${err.errcode}`, message: err.message });
      }
      throw err;
    }
  });

  // query a submission by its idempotency key: did my publish land? A caller
  // that lost the response (timeout, dropped connection) reconciles here
  // instead of issuing a second publish. "unknown" is an answer — the key may
  // have expired or never reached this server — not an error (#7).
  app.get<{ Params: { key: string } }>("/v1/publish-result/:key", async (req): Promise<PublishResultInfo> => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const key = (req.params as { key: string }).key;
    const hit = idempotencyFresh(key);
    if (hit && (caller.admin || hit.userId === caller.user.id)) {
      return { status: "confirmed", mediaId: hit.mediaId, account: hit.account, title: hit.title, requestId: key };
    }
    // The SQLite claim survives a lost local JSON write or another process.
    const claim = store.getImmediateClaim(key);
    const owner = caller.admin ? "admin" : `user:${caller.user.id}`;
    if (!claim || (!caller.admin && claim.owner !== owner) || claim.state !== "confirmed" || !claim.mediaId || claim.completedAt === null || (!(config.hostedDirect && claim.owner.startsWith("user:")) && Date.now() - claim.completedAt >= IDEMPOTENCY_TTL_MS)) {
      return { status: "unknown" };
    }
    return { status: "confirmed", mediaId: claim.mediaId, requestId: key };
  });

  // accounts visible to the caller: names only — secrets and appIds never
  // leave the server (used by clients for account pickers). Admin sees
  // config accounts (server.json) plus DB accounts; users see their own.
  app.get("/v1/accounts", async (req) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const configNames = new Set((config.accounts ?? []).map((a) => a.name));
    const all: { name: string; ownerUserId: string | null }[] = [
      ...(config.accounts ?? []).map((a) => ({ name: a.name, ownerUserId: null as string | null })),
      ...store.listAccounts().filter((a) => !configNames.has(a.name)).map((a) => ({ name: a.name, ownerUserId: a.ownerUserId })),
    ];
    const visible = caller.admin ? all : all.filter((a) => a.ownerUserId === caller.user.id);
    return { accounts: visible.map((a) => ({ name: a.name })) };
  });

  // Draft box visibility for the CLI (`publy draft list`): the real WeChat
  // box, read-only. Reconciliation after a lost publish response needs live
  // evidence, not a cached claim (#7). Ownership mirrors /v1/publish: users
  // see only accounts bound to their user; admin sees everything.
  app.get<{ Querystring: { account?: string; limit?: string } }>("/v1/drafts", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const account = (req.query as { account?: string }).account ?? "";
    if (!account) return reply.code(400).send({ code: "BAD_REQUEST", message: '"account" query parameter is required' });
    const limitRaw = parseInt((req.query as { limit?: string }).limit ?? "100", 10);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) ? limitRaw : 100, 1), 200);
    const cred = resolveAccount(account, caller);
    if (!cred) {
      const code = caller.admin ? "ACCOUNT_NOT_FOUND" : "ACCOUNT_NOT_OWNED";
      return reply.code(caller.admin ? 400 : 403).send({ code, message: `Unknown/unowned account "${account}"` });
    }
    try {
      const token = await tokens.get(cred.appId, cred.appSecret);
      const listing = await listDraftSummaries(token, limit);
      return {
        account: cred.name,
        totalCount: listing.totalCount,
        complete: listing.items.length >= listing.totalCount,
        items: listing.items,
      };
    } catch (err) {
      if (err instanceof WechatError) {
        return reply.code(502).send({ code: `WECHAT_${err.errcode}`, message: "Could not read the WeChat draft box." });
      }
      throw err;
    }
  });

  // Delete one draft by media_id (`publy draft delete`). Deletion is
  // irreversible on WeChat's side, so the CLI surfaces the listing first and
  // the operator picks the target; the server only checks ownership, relays
  // WeChat's verdict, and leaves an audit trail naming who removed what.
  app.delete<{ Params: { mediaId: string }; Querystring: { account?: string } }>("/v1/drafts/:mediaId", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const mediaId = (req.params as { mediaId: string }).mediaId ?? "";
    const account = (req.query as { account?: string }).account ?? "";
    if (!mediaId) return reply.code(400).send({ code: "BAD_REQUEST", message: "mediaId path parameter is required" });
    if (!account) return reply.code(400).send({ code: "BAD_REQUEST", message: '"account" query parameter is required' });
    const cred = resolveAccount(account, caller);
    if (!cred) {
      const code = caller.admin ? "ACCOUNT_NOT_FOUND" : "ACCOUNT_NOT_OWNED";
      return reply.code(caller.admin ? 400 : 403).send({ code, message: `Unknown/unowned account "${account}"` });
    }
    try {
      const token = await tokens.get(cred.appId, cred.appSecret);
      await draftDelete(token, mediaId);
      audit({ event: "draft-deleted", account: cred.name, mediaId, user: caller.admin ? "admin" : caller.user.contact });
      return { deleted: true, account: cred.name, mediaId };
    } catch (err) {
      if (err instanceof WechatError) {
        return reply.code(502).send({ code: `WECHAT_${err.errcode}`, message: "WeChat rejected the draft deletion." });
      }
      throw err;
    }
  });

  // tenant isolation: a user key sees only publish-relevant events for its
  // own accounts; the admin key sees the full audit trail
  app.get<{ Querystring: { limit?: string } }>("/v1/history", async (req) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const limit = Math.min(Math.max(parseInt((req.query as { limit?: string }).limit ?? "50", 10) || 50, 1), 500);
    let history = readHistory(limit * 4);
    if (!caller.admin) {
      const owned = new Set(store.listAccounts().filter((a) => a.ownerUserId === caller.user.id).map((a) => a.name));
      const visible = new Set(["published", "failed", "scheduled", "cancelled", "deduped", "draft-deleted"]);
      history = history.filter((e) => visible.has(e.event) && owned.has(e.account));
    }
    return { history: history.slice(-limit) };
  });

  app.get("/v1/jobs", async (req) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    let list = Object.values(jobs).sort((a, b) => a.runAt - b.runAt);
    if (!caller.admin) list = list.filter((j) => j.userId === caller.user.id);
    return { jobs: list.map(jobInfo) };
  });

  app.get<{ Params: { id: string } }>("/v1/jobs/:id", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const job = jobs[(req.params as { id: string }).id];
    if (!job) return reply.code(404).send({ code: "NOT_FOUND", message: "no such job" });
    if (!caller.admin && job.userId !== caller.user.id) return reply.code(403).send({ code: "NOT_OWNED", message: "job belongs to another user" });
    return jobInfo(job);
  });

  app.delete<{ Params: { id: string } }>("/v1/jobs/:id", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const job = jobs[(req.params as { id: string }).id];
    if (!job) return reply.code(404).send({ code: "NOT_FOUND", message: "no such job" });
    if (!caller.admin && job.userId !== caller.user.id) return reply.code(403).send({ code: "NOT_OWNED", message: "job belongs to another user" });
    if (job.status !== "pending") {
      return reply.code(400).send({ code: "NOT_CANCELLABLE", message: `job is ${job.status}` });
    }
    job.status = "cancelled";
    saveJobs();
    if (job.directQuota) store.failDirect(job.directQuota, true);
    audit({ event: "cancelled", jobId: job.id, account: job.body.account, title: job.body.title });
    return { ok: true };
  });

  // A possibly delivered draft cannot be safely retried just because
  // someone clicks retry: WeChat has no server-side idempotency contract.
  // Only a *locally confirmed*, matching draft can be reconciled without
  // sending any network request. A missing/expired record stays interrupted.
  // Known pre-publish failures retain the existing bounded retry path.
  app.post<{ Params: { id: string } }>("/v1/jobs/:id/retry", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    const job = jobs[(req.params as { id: string }).id];
    if (!job) return reply.code(404).send({ code: "NOT_FOUND", message: "no such job" });
    if (!caller.admin && job.userId !== caller.user.id) return reply.code(403).send({ code: "NOT_OWNED", message: "job belongs to another user" });
    if (job.status !== "interrupted" && job.status !== "failed") {
      return reply.code(400).send({ code: "NOT_RETRYABLE", message: `job is ${job.status}` });
    }
    if (job.status === "interrupted") {
      const hit = job.idempotencyKey ? idempotencyFresh(job.idempotencyKey) : null;
      if (!hit) {
        return reply.code(409).send({
          code: "DRAFT_OUTCOME_UNKNOWN",
          message: "Remote draft outcome is unknown. Inspect WeChat drafts manually; this endpoint cannot safely resend an interrupted job.",
          jobId: job.id,
        });
      }
      // A pre-v2 idempotency record with no fingerprint is insufficient
      // evidence of byte-identical content; do not trust a title match.
      if (!hit.requestFingerprint ||
          hit.requestFingerprint !== draftIdempotencyKey(job.body) ||
          !hit.mediaId ||
          !sameDraftIdentity(hit, job.body, job.userId)) {
        return reply.code(409).send({
          code: "IDEMPOTENCY_CONFLICT",
          message: "Recorded draft identity does not match this job; no retry attempted.",
          jobId: job.id,
        });
      }
      // The local delivery record already confirms this exact draft. Finish
      // the job in place instead of enqueueing it or consuming quota again.
      job.status = "done";
      job.result = {
        mediaId: hit.mediaId, deduped: true,
        account: job.body.account, title: job.body.title,
        requestId: job.idempotencyKey,
      };
      job.error = undefined;
      saveJobs();
      audit({ event: "job-reconciled", jobId: job.id, account: job.body.account, title: job.body.title });
      return { ok: true, job: jobInfo(job), deduped: true };
    }
    if (job.safeToRetry !== true) {
      // Older failures did not record whether draft/add was attempted.
      // Treat missing provenance as unknown rather than risking a duplicate.
      return reply.code(409).send({
        code: "DRAFT_OUTCOME_UNKNOWN",
        message: "Cannot prove that this failed job stopped before WeChat draft submission; no retry attempted.",
        jobId: job.id,
      });
    }
    job.status = "pending";
    job.attempts = 0;
    job.nextAttemptAt = Date.now();
    job.error = undefined;
    saveJobs();
    audit({ event: "job-retried", jobId: job.id, account: job.body.account, title: job.body.title });
    return { ok: true, job: jobInfo(job) };
  });

  // --- admin routes ----------------------------------------------------------

  function requireAdmin(req: unknown): boolean {
    return ((req as unknown as { caller: Caller }).caller as Caller).admin;
  }

  // Operator recovery for a paid order whose browser return was lost or whose
  // server restarted. It re-checks current proof + Permit before activating.
  app.post<{ Body: unknown }>("/v1/admin/hosted/reconcile", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const admission = config.hostedAdmission;
    if (!admission) return reply.code(503).send({ code: "HOSTED_ADMISSION_NOT_CONFIGURED" });
    const body = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).sort().join(",") !== "userId") {
      return reply.code(400).send({ code: "BAD_REQUEST" });
    }
    const userId = (body as Record<string, unknown>).userId;
    if (typeof userId !== "string" || !userId) return reply.code(400).send({ code: "BAD_REQUEST" });
    const user = store.findUserById(userId);
    if (!user || user.disabledAt) return reply.code(404).send({ code: "USER_NOT_FOUND" });
    const offerId = store.latestHostedOffer(user.id) ?? admission.offerId;
    if (!isHostedOfferId(offerId)) return reply.code(400).send({ code: "HOSTED_OFFER_UNKNOWN" });
    const offer = HOSTED_OFFERS[offerId];
    const subject = store.resolveHostedSubject(user.id);
    if (!subject) return reply.code(409).send({ code: "HOSTED_IDENTITY_MISSING" });
    const decision = await checkHostedAdmission({ endpoint: admission.endpoint, serviceId: admission.serviceId,
      secret: admission.secret, issuer: admission.issuer, offerId, subject, plan: offer.plan,
      racketExecutable: admission.racketExecutable, verifierScript: admission.verifierScript,
      trustStore: admission.trustStore, fence: store.hostedFence(), enroll: admission.enroll,
      fetcher: admission.fetcher });
    if (!decision.allowed) return reply.code(409).send({ code: "HOSTED_ADMISSION_REQUIRED",
      message: `Hosted entitlement is not current (${decision.reason ?? "denied"}).` });
    const paidThrough = Date.parse(decision.useExpiresAt ?? "");
    if (!Number.isSafeInteger(paidThrough) || paidThrough <= Date.now()) {
      return reply.code(409).send({ code: "HOSTED_ENTITLEMENT_EXPIRED" });
    }
    store.setPlanUntil(user.id, offer.plan, paidThrough);
    store.recordHostedPurchase(user.id, offerId, "operator-reconcile");
    audit({ event: "hosted-reconciled", userId: user.id, plan: offer.plan, entitlementId: decision.entitlementId, revision: decision.revision });
    return { ok: true, plan: offer.plan, paidThrough: new Date(paidThrough).toISOString(),
      entitlementId: decision.entitlementId, revision: decision.revision };
  });

  app.get("/v1/admin/users", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    return {
      users: store.listUsers().map((u) => ({
        id: u.id,
        contact: u.contact,
        plan: u.plan,
        expiresAt: u.expiresAt || undefined,
        used: store.getUsage(u),
        limit: planLimit(u),
        disabled: Boolean(u.disabledAt),
        apiKey: u.apiKey,
        createdAt: u.createdAt,
      })),
    };
  });

  app.post<{ Body: { contact?: string; plan?: string; months?: number } }>("/v1/admin/users", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const { contact, plan, months } = req.body ?? {};
    if (!contact) return reply.code(400).send({ code: "BAD_REQUEST", message: "contact required" });
    if (plan !== undefined && plan !== "free" && plan !== "personal" && plan !== "studio") {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "plan must be free, personal or studio" });
    }
    const existing = store.findUserByContact(contact);
    if (existing) {
      if (plan === "personal" || plan === "studio") store.extendPlan(existing.id, plan, Number(months) || 1);
      return { ok: true, extended: plan === "personal" || plan === "studio", apiKey: existing.apiKey, expiresAt: store.findUserById(existing.id)?.expiresAt };
    }
    const user = store.createUser(contact, (plan as Plan) ?? "free", Number(months) || 1);
    audit({ event: "admin-created", contact, plan });
    return { ok: true, apiKey: user.apiKey, userId: user.id };
  });

  app.post<{ Params: { id: string }; Body: { disabled?: boolean } }>("/v1/admin/users/:id/disable", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const user = store.findUserById((req.params as { id: string }).id);
    if (!user) return reply.code(404).send({ code: "NOT_FOUND", message: "no such user" });
    store.setDisabled(user.id, Boolean((req.body as { disabled?: boolean }).disabled));
    audit({ event: "admin-disabled", contact: user.contact, disabled: Boolean((req.body as { disabled?: boolean }).disabled) });
    return { ok: true };
  });

  // credential rotation (#7): issue a fresh key; the old one stops working
  // immediately while plan, usage and bound accounts are preserved
  app.post<{ Params: { id: string } }>("/v1/admin/users/:id/rotate-key", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const user = store.findUserById((req.params as { id: string }).id);
    if (!user) return reply.code(404).send({ code: "NOT_FOUND", message: "no such user" });
    const apiKey = store.rotateApiKey(user.id);
    audit({ event: "key-rotated", contact: user.contact });
    return { ok: true, apiKey };
  });

  app.post<{ Body: { name?: string; appId?: string; appSecret?: string; ownerContact?: string } }>("/v1/admin/accounts", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const { name, appId, appSecret, ownerContact } = req.body ?? {};
    if (!name || !appId || !appSecret) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "name / appId / appSecret required" });
    }
    const owner = ownerContact ? store.findUserByContact(ownerContact) : null;
    if (ownerContact && !owner) return reply.code(400).send({ code: "BAD_REQUEST", message: `unknown owner contact "${ownerContact}"` });
    if (owner) {
      const limit = store.planAllowance(owner).accounts;
      if (store.countAccountsOwnedBy(owner.id) >= limit) {
        return reply.code(400).send({ code: "ACCOUNT_LIMIT", message: `plan limit is ${limit} account(s)` });
      }
    }
    store.upsertAccount({ name, appId, appSecret, ownerUserId: owner?.id ?? null });
    audit({ event: "admin-account-added", name, owner: ownerContact ?? "shared" });
    return { ok: true };
  });

  // novice onboarding: verify an AppID/AppSecret pair from THIS server so the
  // user learns immediately whether the IP whitelist / secret is right
  app.post<{ Body: { appId?: string; appSecret?: string } }>("/v1/admin/verify-wechat", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const { appId, appSecret } = req.body ?? {};
    if (!appId || !appSecret) return reply.code(400).send({ code: "BAD_REQUEST", message: "appId / appSecret required" });
    const result = await checkWechatCredential(appId, appSecret);
    audit({ event: "verify-wechat", appId, ok: result.ok, errcode: result.errcode });
    return result;
  });

  app.get<{ Querystring: { status?: string } }>("/v1/admin/orders", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const status = (req.query as { status?: string }).status;
    return { orders: store.listOrders(status || undefined) };
  });

  app.post<{ Params: { id: string } }>("/v1/admin/orders/:id/complete", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const done = payments.completeOrder((req.params as { id: string }).id);
    if (!done) return reply.code(404).send({ code: "NOT_FOUND", message: "no such order" });
    audit({ event: "admin-order-completed", orderId: done.id, contact: done.contact });
    return { ok: done.status === "paid", order: done };
  });

  // operator dashboard aggregates (one round-trip for the whole overview)
  app.get("/v1/admin/overview", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const users = store.listUsers();
    const mk = monthKey();
    const pro = users.filter((u) => store.isProActive(u)).length;
    const disabled = users.filter((u) => u.disabledAt).length;
    const monthTotal = users
      .filter((u) => u.monthKey === mk)
      .reduce((acc, u) => acc + u.publishCount, 0);
    const orders = store.listOrders();
    const pending = orders.filter((o) => o.status === "pending").length;
    const paid = orders.filter((o) => o.status === "paid");
    const todayPrefix = new Date().toISOString().slice(0, 10);
    let eventsToday = 0;
    try {
      const lines = fs.readFileSync(historyFile, "utf-8").trim().split("\n").slice(-2000);
      for (const line of lines) {
        try { if (String(JSON.parse(line).ts ?? "").startsWith(todayPrefix)) eventsToday += 1; }
        catch { /* skip malformed */ }
      }
    } catch { /* no history yet */ }
    return {
      users: { total: users.length, pro, disabled },
      publishes: { monthTotal },
      orders: { pending, paid: paid.length, revenueFen: paid.reduce((a, o) => a + o.amountFen, 0) },
      accounts: { total: (config.accounts ?? []).length + store.listAccounts().length },
      claims: { pending: store.listImmediateClaims("pending", 500).length },
      eventsToday,
    };
  });

  // account inventory for the console: names + appIds + resolved owner
  // contact; secrets never leave the server
  // verify one configured account from THIS server without exposing secrets:
  // the operator learns immediately whether the AppID/secret and IP whitelist
  // still work, instead of discovering it on the next real draft.
  app.post<{ Params: { name: string } }>("/v1/admin/accounts/:name/verify", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const name = (req.params as { name: string }).name;
    const cred = resolveAccount(name, { admin: true });
    if (!cred) return reply.code(404).send({ code: "NOT_FOUND", message: "no such account" });
    const result = await checkWechatCredential(cred.appId, cred.appSecret);
    audit({ event: "verify-account", account: cred.name, ok: result.ok, errcode: result.errcode });
    return { account: cred.name, ...result };
  });

  app.get("/v1/admin/accounts", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const configNames = new Set((config.accounts ?? []).map((a) => a.name));
    const all = [
      ...(config.accounts ?? []).map((a) => ({ name: a.name, appId: a.appId, owner: null as string | null, source: "config" })),
      ...store.listAccounts()
        .filter((a) => !configNames.has(a.name))
        .map((a) => ({
          name: a.name,
          appId: a.appId,
          owner: a.ownerUserId ? (store.findUserById(a.ownerUserId)?.contact ?? null) : null,
          source: "db",
        })),
    ];
    return { accounts: all };
  });

  // --- operator system + metrics -------------------------------------------
  //
  // The console needs durable facts, not invented numbers: version/uptime,
  // memory, data volume, job states and daily event buckets derived from the
  // append-only audit log. Everything is admin-only and read-only.

  function serverVersion(): string {
    try {
      const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8")) as { version?: string };
      return pkg.version ?? "unknown";
    } catch { return "unknown"; }
  }

  function directoryUsage(dir: string): { bytes: number; files: number } {
    let bytes = 0, files = 0;
    const walk = (current: string): void => {
      let entries: fs.Dirent[];
      try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try { bytes += fs.statSync(full).size; files += 1; } catch { /* skip unreadable */ }
        }
      }
    };
    walk(dir);
    return { bytes, files };
  }

  function shanghaiDate(iso: unknown): string | null {
    if (typeof iso !== "string") return null;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return date.toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
  }

  app.get("/v1/admin/system", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const usage = directoryUsage(dataDir);
    const historyStat = (() => { try { return fs.statSync(historyFile); } catch { return null; } })();
    let historyLines = 0;
    try { historyLines = fs.readFileSync(historyFile, "utf-8").split("\n").filter(Boolean).length; } catch { /* empty */ }
    const jobCounts = { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, interrupted: 0 } as Record<string, number>;
    for (const job of Object.values(jobs)) jobCounts[job.status] = (jobCounts[job.status] ?? 0) + 1;
    const memory = process.memoryUsage();
    return {
      version: serverVersion(),
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      uptimeSec: Math.round(process.uptime()),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      now: new Date().toISOString(),
      memory: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed },
      dataDir: { path: dataDir, bytes: usage.bytes, files: usage.files },
      history: { bytes: historyStat?.size ?? 0, lines: historyLines },
      jobs: jobCounts,
      claims: { pending: store.listImmediateClaims("pending", 500).length },
      counts: {
        users: store.listUsers().length,
        accounts: (config.accounts ?? []).length + store.listAccounts().length,
        orders: store.listOrders().length,
      },
    };
  });

  app.get<{ Querystring: { days?: string } }>("/v1/admin/metrics", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const requested = Number.parseInt((req.query as { days?: string }).days ?? "14", 10);
    const days = Math.min(Math.max(Number.isFinite(requested) ? requested : 14, 7), 30);
    const counts: Record<string, { published: number; failed: number; scheduled: number; unknown: number; other: number }> = {};
    for (let offset = days - 1; offset >= 0; offset -= 1) {
      const date = new Date(Date.now() - offset * 86_400_000);
      const key = date.toLocaleDateString("en-CA", { timeZone: "Asia/Shanghai" });
      counts[key] = { published: 0, failed: 0, scheduled: 0, unknown: 0, other: 0 };
    }
    const totals = { published: 0, failed: 0, scheduled: 0, unknown: 0, other: 0 };
    let events = 0;
    try {
      const lines = fs.readFileSync(historyFile, "utf-8").split("\n").filter(Boolean).slice(-20000);
      for (const line of lines) {
        let entry: { ts?: unknown; event?: unknown };
        try { entry = JSON.parse(line); } catch { continue; }
        const bucket = counts[shanghaiDate(entry.ts) ?? ""];
        if (!bucket) continue;
        events += 1;
        const event = String(entry.event ?? "");
        if (event === "published" || event === "scheduled-published") { bucket.published += 1; totals.published += 1; }
        else if (event === "failed" || event === "scheduled-failed") { bucket.failed += 1; totals.failed += 1; }
        else if (event === "scheduled") { bucket.scheduled += 1; totals.scheduled += 1; }
        else if (event === "outcome-unknown" || event === "scheduled-outcome-unknown") { bucket.unknown += 1; totals.unknown += 1; }
        else { bucket.other += 1; totals.other += 1; }
      }
    } catch { /* no history yet */ }
    return {
      days,
      timeZone: "Asia/Shanghai",
      events,
      totals,
      series: Object.entries(counts).map(([date, value]) => ({ date, ...value })),
    };
  });

  // --- operator reconciliation of unresolved immediate requests -------------
  //
  // A submission whose response was lost can leave a pending claim forever.
  // The operator may resolve it only with evidence read back from WeChat's
  // draft box in this same request; a free-form console note alone is never
  // evidence. "delivered" records the verified media_id so the original
  // identity dedupes, while "absent" releases the claim only when no
  // same-title draft is visible in a completely read box, letting the caller
  // retry under the original identity.

  /** Latest audit context per request key (legacy claims predate stored context). */
  function latestAuditContext(): Map<string, { account?: string; title?: string }> {
    const index = new Map<string, { account?: string; title?: string }>();
    for (const entry of readHistory(2000)) {
      if (!entry || typeof entry.key !== "string" || !entry.key) continue;
      const account = typeof entry.account === "string" ? entry.account : undefined;
      const title = typeof entry.title === "string" ? entry.title : undefined;
      if (account || title) index.set(entry.key, { account, title });
    }
    return index;
  }

  function claimOwnerLabel(owner: string): string {
    if (owner === "admin") return "operator";
    const match = /^user:(.+)$/.exec(owner);
    if (!match) return owner;
    return store.findUserById(match[1])?.contact ?? "deleted user";
  }

  type DraftBoxRead =
    | { ok: true; account: string; totalCount: number; complete: boolean; items: WechatDraftSummary[] }
    | { ok: false; status: number; code: string; message: string };

  async function readDraftBox(account: string): Promise<DraftBoxRead> {
    const cred = resolveAccount(account, { admin: true });
    if (!cred) return { ok: false, status: 404, code: "ACCOUNT_NOT_FOUND", message: `Unknown account "${account}"` };
    try {
      const token = await tokens.get(cred.appId, cred.appSecret);
      const listing = await listDraftSummaries(token, 200);
      return {
        ok: true,
        account: cred.name,
        totalCount: listing.totalCount,
        complete: listing.items.length >= listing.totalCount,
        items: listing.items,
      };
    } catch (error) {
      const code = error instanceof WechatError ? `WECHAT_${error.errcode}` : "WECHAT_UNAVAILABLE";
      return { ok: false, status: 502, code, message: "Could not read the WeChat draft box; no claim state was changed." };
    }
  }

  function claimContext(claim: ImmediateClaimRow, fallback: { account?: string; title?: string } | undefined): { account: string | null; title: string | null } {
    return { account: claim.account ?? fallback?.account ?? null, title: claim.title ?? fallback?.title ?? null };
  }

  app.get<{ Querystring: { state?: string } }>("/v1/admin/claims", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const requested = (req.query as { state?: string }).state;
    const state: "pending" | "confirmed" | "all" = requested === "all" || requested === "confirmed" ? requested : "pending";
    const fallback = latestAuditContext();
    const claims = store.listImmediateClaims(state, 200).map((claim) => {
      const context = claimContext(claim, fallback.get(claim.key));
      return {
        key: claim.key,
        owner: claim.owner,
        ownerContact: claimOwnerLabel(claim.owner),
        account: context.account,
        title: context.title,
        state: claim.state,
        mediaId: claim.mediaId ?? undefined,
        createdAt: claim.createdAt ?? undefined,
        completedAt: claim.completedAt ?? undefined,
      };
    });
    return { claims, pending: store.listImmediateClaims("pending", 500).length };
  });

  app.get<{ Params: { key: string }; Querystring: { includeAll?: string } }>("/v1/admin/claims/:key/candidates", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const key = (req.params as { key: string }).key;
    const claim = store.getImmediateClaim(key);
    if (!claim) return reply.code(404).send({ code: "NOT_FOUND", message: "no unresolved claim for this key" });
    if (claim.state !== "pending") return reply.code(409).send({ code: "CLAIM_NOT_PENDING", message: "this claim is already resolved" });
    const context = claimContext(claim, latestAuditContext().get(key));
    if (!context.account) {
      return reply.code(409).send({ code: "CLAIM_CONTEXT_MISSING", message: "The claim has no account context; keep it blocked and reconcile the account manually." });
    }
    const box = await readDraftBox(context.account);
    if (!box.ok) return reply.code(box.status).send({ code: box.code, message: box.message });
    const normalizedTitle = (context.title ?? "").trim();
    const sameTitle = normalizedTitle ? box.items.filter((item) => item.title.trim() === normalizedTitle) : [];
    const includeAll = (req.query as { includeAll?: string }).includeAll === "1";
    const visible = includeAll ? box.items : sameTitle;
    return {
      key,
      account: box.account,
      title: context.title,
      totalCount: box.totalCount,
      scanned: box.items.length,
      complete: box.complete,
      sameTitleCount: sameTitle.length,
      candidates: visible.map((item) => ({ mediaId: item.mediaId, title: item.title, updateTime: item.updateTime || undefined })),
    };
  });

  app.post<{ Params: { key: string }; Body: { outcome?: string; mediaId?: string; note?: string } }>("/v1/admin/claims/:key/reconcile", async (req, reply) => {
    if (!requireAdmin(req)) return reply.code(403).send({ code: "FORBIDDEN", message: "admin only" });
    const key = (req.params as { key: string }).key;
    const body = (req.body ?? {}) as { outcome?: string; mediaId?: string; note?: string };
    if (body.outcome !== "delivered" && body.outcome !== "absent") {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "outcome must be delivered or absent" });
    }
    const note = typeof body.note === "string" ? body.note.trim() : "";
    if (note.length < 4 || note.length > 500) {
      return reply.code(400).send({ code: "BAD_REQUEST", message: "note must record how the WeChat draft box was checked (4-500 characters)" });
    }
    const claim = store.getImmediateClaim(key);
    if (!claim) return reply.code(404).send({ code: "NOT_FOUND", message: "no unresolved claim for this key" });
    if (claim.state !== "pending") return reply.code(409).send({ code: "CLAIM_NOT_PENDING", message: "this claim is already resolved" });
    const context = claimContext(claim, latestAuditContext().get(key));
    if (!context.account) {
      return reply.code(409).send({ code: "CLAIM_CONTEXT_MISSING", message: "The claim has no account context; keep it blocked and reconcile the account manually." });
    }
    const box = await readDraftBox(context.account);
    if (!box.ok) return reply.code(box.status).send({ code: box.code, message: box.message });

    if (body.outcome === "delivered") {
      const requestedMediaId = typeof body.mediaId === "string" ? body.mediaId.trim() : "";
      if (!requestedMediaId || requestedMediaId.length > 512) {
        return reply.code(400).send({ code: "BAD_REQUEST", message: "mediaId must be the media_id of a draft visible in this account" });
      }
      const match = box.items.find((item) => item.mediaId === requestedMediaId);
      if (!match) {
        return reply.code(409).send({ code: "CLAIM_NOT_VERIFIED", message: "That draft is not visible in this account's draft box; refresh the listing before resolving." });
      }
      if (!store.reconcileImmediateClaim(key, match.mediaId, Date.now())) {
        return reply.code(409).send({ code: "CLAIM_NOT_PENDING", message: "this claim is already resolved" });
      }
      audit({ event: "claim-reconciled", key, outcome: "delivered", account: box.account, title: match.title || context.title, owner: claim.owner, mediaId: match.mediaId, note });
      return { ok: true, claim: { key, state: "confirmed", mediaId: match.mediaId } };
    }

    const normalizedTitle = (context.title ?? "").trim();
    if (!normalizedTitle) {
      return reply.code(409).send({ code: "CLAIM_CONTEXT_MISSING", message: "The claim has no title to compare; keep it blocked rather than guessing it was absent." });
    }
    if (!box.complete) {
      return reply.code(409).send({ code: "CLAIM_ABSENCE_UNPROVEN", message: `The draft box has ${box.totalCount} drafts but only ${box.items.length} could be read; archive old drafts or resolve by media_id instead.` });
    }
    const present = box.items.find((item) => item.title.trim() === normalizedTitle);
    if (present) {
      return reply.code(409).send({ code: "CLAIM_STILL_PRESENT", message: "A draft with this title is still in the account's draft box; resolve it as delivered instead." });
    }
    if (!store.releaseImmediateClaimByOperator(key)) {
      return reply.code(409).send({ code: "CLAIM_NOT_PENDING", message: "this claim is already resolved" });
    }
    audit({ event: "claim-reconciled", key, outcome: "absent", account: box.account, title: context.title, owner: claim.owner, scanned: box.items.length, note });
    return { ok: true, claim: { key, state: "released" } };
  });

  // --- websocket tickets --------------------------------------------------------

  // the long-lived key is exchanged over an authenticated header here and the
  // short-lived signed ticket goes into the gateway URL instead (#8)
  app.post("/v1/ws-ticket", async (req, reply) => {
    const caller = (req as unknown as { caller: Caller }).caller;
    if (!config.secretKey) {
      return reply.code(501).send({ code: "NO_TICKET_KEY", message: "set secretKey in server.json to enable WS tickets" });
    }
    const identity = caller.admin ? "admin" : `user:${caller.user.id}`;
    const { ticket, expiresAt } = signWsTicket(config.secretKey, identity);
    return { ticket, expiresAt: new Date(expiresAt).toISOString(), identity };
  });

  return app;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const configIdx = argv.indexOf("--config");
  const configPath = configIdx >= 0 ? argv[configIdx + 1] : undefined;
  const config = loadServerConfig(configPath);
  if (!config.publicIp) {
    config.publicIp = (await detectEgressIp()) ?? undefined;
    if (config.publicIp) console.log(`[boot] detected egress IP: ${config.publicIp} (set "publicIp" in server.json to pin it)`);
  }
  if (!config.secretKey) {
    config.secretKey = crypto.randomBytes(32).toString('hex');
    const cfgFile = configPath ?? process.env.PUBLY_SERVER_CONFIG ?? path.join(os.homedir(), '.publy', 'server.json');
    try {
      const raw = JSON.parse(fs.readFileSync(cfgFile, 'utf-8'));
      raw.secretKey = config.secretKey;
      fs.writeFileSync(cfgFile, JSON.stringify(raw, null, 2), { mode: 0o600 });
      console.log('[boot] generated secretKey for AppSecret encryption');
    } catch { console.error('[boot] could not persist secretKey — secrets stay encrypted only after manual key setup'); }
  }
  const app = buildApp(config);
  await app.listen({ port: config.port, host: config.host ?? "127.0.0.1" });
  console.log(`publy-server listening on ${config.host ?? "127.0.0.1"}:${config.port}`);
}

// systemd commonly starts the server through an atomic release symlink.
// Node resolves import.meta.url to the real file, so compare real paths rather
// than silently exiting when argv contains the symlinked release directory.
const invokedServerAs = (() => {
  try { return process.argv[1] ? pathToFileURL(fs.realpathSync(path.resolve(process.argv[1]))).href : ""; }
  catch { return ""; }
})();
if (import.meta.url === invokedServerAs) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
