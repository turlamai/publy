// Multi-user storage on node:sqlite (stdlib, zero deps).
// users:    one row per paying/registered customer — apiKey is their credential
// accounts: wechat accounts customers may publish to (AppSecret stays server-side)
// orders:   purchase orders (payment provider reference, plan, months)

import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HostedIdentityBindings } from "./hosted-identity.js";
import { HostedEntitlementFence } from "./hosted-entitlement-fence.js";
import { HostedQuotaLedger } from "./hosted-quota.js";

export interface DirectQuotaTicket { subject: string; requestId: string; }
export interface DirectPeriod { validFrom: number; validUntil: number; }

export type Plan = "free" | "personal" | "studio";

export interface UserRow {
  id: string;
  contact: string;
  apiKey: string;
  plan: Plan;
  /** pro expiry, epoch ms; 0 = n/a */
  expiresAt: number;
  /** usage counter + calendar month key (Asia/Shanghai) */
  publishCount: number;
  monthKey: string;
  /** epoch ms when the user was disabled; 0 = active */
  disabledAt: number;
  createdAt: number;
}

export interface AccountRow {
  name: string;
  appId: string;
  appSecret: string;
  /** user id that owns this account (null = admin/shared) */
  ownerUserId: string | null;
}

export interface OrderRow {
  id: string;
  contact: string;
  plan: Plan;
  months: number;
  amountFen: number;
  provider: string;
  status: "pending" | "paid";
  userId: string | null;
  createdAt: number;
  paidAt: number;
}

export interface ImmediateClaimRow {
  key: string;
  owner: string;
  fingerprint: string;
  state: "pending" | "confirmed";
  mediaId: string | null;
  completedAt: number | null;
  /** submission context captured at claim time (null for legacy rows) */
  account: string | null;
  title: string | null;
  createdAt: number | null;
}

/** Plan allowances mirror PRICING.md `2026-10-v2`: Personal = 1 account /
 *  30 successful jobs per month, Studio = 3 accounts / 150 jobs. `free` is
 *  the operator-issued evaluation tier, not a published offer. */
export const PLAN_LIMITS: Record<Plan, { monthlyPublishes: number; accounts: number }> = {
  free: { monthlyPublishes: 30, accounts: 1 },
  personal: { monthlyPublishes: 30, accounts: 1 },
  studio: { monthlyPublishes: 150, accounts: 3 },
};

/** quota period key — PRICING `2026-10-v2`: quotas follow the UTC payment
 *  billing cycle, no rollover between periods */
export function monthKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 7); // UTC YYYY-MM
}

function newId(): string {
  return crypto.randomUUID();
}

export function newApiKey(): string {
  return `publy_${crypto.randomBytes(24).toString("hex")}`;
}

export class Store {
  private db: DatabaseSync;
  private hostedIdentities: HostedIdentityBindings;
  private hostedFences: HostedEntitlementFence;
  private directQuota: HostedQuotaLedger;
  private transactionDepth = 0;
  private secretKey: string | null = null;

  constructor(dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(path.join(dataDir, "users.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        contact TEXT NOT NULL UNIQUE,
        api_key TEXT NOT NULL UNIQUE,
        plan TEXT NOT NULL DEFAULT 'free',
        expires_at INTEGER NOT NULL DEFAULT 0,
        publish_count INTEGER NOT NULL DEFAULT 0,
        month_key TEXT NOT NULL DEFAULT '',
        disabled_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS hosted_customer_enrollments (
        customer_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL UNIQUE REFERENCES users(id)
      );
      CREATE TABLE IF NOT EXISTS credential_recovery_operations (
        operation_id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        completed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credential_recovery_ack_outbox (
        operation_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY(operation_id) REFERENCES credential_recovery_operations(operation_id)
      );
      CREATE TABLE IF NOT EXISTS accounts (
        name TEXT PRIMARY KEY,
        app_id TEXT NOT NULL,
        app_secret TEXT NOT NULL,
        owner_user_id TEXT
      );
      CREATE TABLE IF NOT EXISTS immediate_publish_claims (
        request_key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending', 'confirmed')),
        media_id TEXT,
        completed_at INTEGER,
        account TEXT,
        title TEXT,
        created_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        contact TEXT NOT NULL,
        plan TEXT NOT NULL,
        months INTEGER NOT NULL,
        amount_fen INTEGER NOT NULL,
        provider TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        user_id TEXT,
        created_at INTEGER NOT NULL,
        paid_at INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.migrateImmediateClaims();
    this.hostedIdentities = new HostedIdentityBindings(this.db);
    this.hostedFences = new HostedEntitlementFence(this.db);
    this.directQuota = new HostedQuotaLedger(this.db, fn => this.transaction(fn));
    this.db.exec(`CREATE TABLE IF NOT EXISTS direct_periods (user_id TEXT PRIMARY KEY, valid_from INTEGER NOT NULL, valid_until INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS direct_quota_bindings (user_id TEXT NOT NULL, operation_key TEXT NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY(user_id,operation_key));`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS hosted_purchases (
      user_id TEXT PRIMARY KEY,
      offer_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
  }

  /**
   * Older databases predate claim context. Adding columns is additive, so an
   * existing pending claim stays blocked until an operator can reconstruct its
   * account/title from the audit trail; nothing is released implicitly.
   */
  private migrateImmediateClaims(): void {
    const columns = new Set(
      (this.db.prepare("PRAGMA table_info(immediate_publish_claims)").all() as Array<{ name: string }>).map((column) => column.name),
    );
    if (!columns.has("account")) this.db.exec("ALTER TABLE immediate_publish_claims ADD COLUMN account TEXT");
    if (!columns.has("title")) this.db.exec("ALTER TABLE immediate_publish_claims ADD COLUMN title TEXT");
    if (!columns.has("created_at")) this.db.exec("ALTER TABLE immediate_publish_claims ADD COLUMN created_at INTEGER");
  }

  /** close the sqlite handle (fastify onClose hook) */
  close(): void {
    this.db.close();
  }

  private transaction<T>(fn: () => T): T {
    if (this.transactionDepth) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.transactionDepth++;
    try { const result = fn(); this.db.exec("COMMIT"); return result; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
    finally { this.transactionDepth--; }
  }

  setDirectPeriod(userId: string, validFrom: number, validUntil: number): void {
    const now = Date.now();
    if (![validFrom, validUntil].every(Number.isSafeInteger) || validFrom > now || validUntil <= now || validFrom >= validUntil) throw new Error("DIRECT_PERIOD_INVALID");
    this.transaction(() => {
      this.setPlanUntil(userId, "personal", validUntil);
      this.db.prepare("INSERT INTO direct_periods(user_id,valid_from,valid_until) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET valid_from=excluded.valid_from,valid_until=excluded.valid_until").run(userId, validFrom, validUntil);
    });
  }

  directPeriod(userId: string): DirectPeriod | null {
    const row = this.db.prepare("SELECT valid_from,valid_until FROM direct_periods WHERE user_id=?").get(userId) as { valid_from: number; valid_until: number } | undefined;
    return row ? { validFrom: row.valid_from, validUntil: row.valid_until } : null;
  }

  directQuotaTicket(userId: string, operationKey: string): DirectQuotaTicket | null {
    const row = this.db.prepare("SELECT request_id FROM direct_quota_bindings WHERE user_id=? AND operation_key=?").get(userId, operationKey) as { request_id: string } | undefined;
    return row ? { subject: userId, requestId: row.request_id } : null;
  }

  reserveDirect(userId: string, operationKey: string, fingerprint: string, period: DirectPeriod, attachmentBytes: number): DirectQuotaTicket {
    return this.transaction(() => {
      const requestId = crypto.createHash("sha256").update(String(period.validFrom)).update("\0").update(operationKey).digest("hex");
      const old = this.directQuotaTicket(userId, operationKey);
      if (old && old.requestId !== requestId) {
        const state = this.directQuota.state(old.subject, old.requestId);
        if (state === "reserved") this.directQuota.cancelBeforeSend(old.subject, old.requestId);
        else if (state !== "cancelled") throw new Error("DIRECT_PREVIOUS_OUTCOME_UNRESOLVED");
      }
      const result = this.directQuota.reserve({ subject: userId, requestId, fingerprint: crypto.createHash("sha256").update(fingerprint).digest("hex"),
        periodStart: period.validFrom, periodEnd: period.validUntil, limit: 30, now: Date.now(), attachmentBytes, maxActiveBytes: 1_000_000_000 });
      if (result.status === "exhausted") throw new Error("QUOTA_EXCEEDED");
      if (result.state !== "reserved") throw new Error("DIRECT_PREVIOUS_OUTCOME_UNRESOLVED");
      this.db.prepare("INSERT INTO direct_quota_bindings(user_id,operation_key,request_id) VALUES(?,?,?) ON CONFLICT(user_id,operation_key) DO UPDATE SET request_id=excluded.request_id").run(userId, operationKey, requestId);
      return { subject: userId, requestId };
    });
  }

  claimDirectImmediate(key: string, owner: string, fingerprint: string, userId: string, period: DirectPeriod,
      attachmentBytes: number, context: { account: string; title: string }): { outcome: "claimed" | "existing"; ticket?: DirectQuotaTicket } {
    return this.transaction(() => {
      // A confirmed Direct request identity remains the same operation after
      // a billing boundary; a new draft intent needs a new idempotency key.
      const outcome = this.claimImmediate(key, owner, fingerprint, Date.now(), Number.MAX_SAFE_INTEGER, context);
      return outcome === "existing" ? { outcome } : { outcome, ticket: this.reserveDirect(userId, key, fingerprint, period, attachmentBytes) };
    });
  }

  beginDirectSend(ticket: DirectQuotaTicket): void { this.directQuota.beginSend(ticket.subject, ticket.requestId, Date.now()); }
  completeDirect(ticket: DirectQuotaTicket): void { this.directQuota.confirmSuccess(ticket.subject, ticket.requestId); }
  failDirect(ticket: DirectQuotaTicket, definitive: boolean): void {
    const state = this.directQuota.state(ticket.subject, ticket.requestId);
    if (state === "reserved") this.directQuota.cancelBeforeSend(ticket.subject, ticket.requestId);
    else if (state === "sending") {
      if (definitive) this.directQuota.confirmRejected(ticket.subject, ticket.requestId);
      else this.directQuota.markUnknown(ticket.subject, ticket.requestId);
    }
  }

  confirmDirectImmediate(ticket: DirectQuotaTicket, key: string, owner: string, fingerprint: string, mediaId: string): void {
    this.transaction(() => { this.confirmImmediate(key, owner, fingerprint, mediaId, Date.now()); this.completeDirect(ticket); });
  }

  releaseDirectImmediate(ticket: DirectQuotaTicket, key: string, owner: string, fingerprint: string): void {
    this.transaction(() => { this.failDirect(ticket, true); this.releaseImmediate(key, owner, fingerprint); });
  }

  private reconcileDirectClaim(key: string, owner: string, delivered: boolean): void {
    if (!owner.startsWith("user:")) return;
    const ticket = this.directQuotaTicket(owner.slice(5), key);
    if (ticket) this.directQuota.reconcileByOperator(ticket.subject, ticket.requestId, delivered);
  }

  private toUser(r: Record<string, unknown>): UserRow {
    return {
      id: r.id as string,
      contact: r.contact as string,
      apiKey: r.api_key as string,
      plan: r.plan as Plan,
      expiresAt: r.expires_at as number,
      publishCount: r.publish_count as number,
      monthKey: r.month_key as string,
      disabledAt: r.disabled_at as number,
      createdAt: r.created_at as number,
    };
  }

  // --- users ---------------------------------------------------------------

  createUser(contact: string, plan: Plan, months: number): UserRow {
    const now = Date.now();
    const expiresAt = plan === "free" ? 0 : now + months * 30 * 24 * 3600 * 1000;
    const stmt = this.db.prepare(
      "INSERT INTO users (id, contact, api_key, plan, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const user: UserRow = {
      id: newId(),
      contact,
      apiKey: newApiKey(),
      plan,
      expiresAt,
      publishCount: 0,
      monthKey: monthKey(now),
      disabledAt: 0,
      createdAt: now,
    };
    stmt.run(user.id, contact, user.apiKey, plan, expiresAt, now);
    return user;
  }

  findUserByContact(contact: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE contact = ?").get(contact) as Record<string, unknown> | undefined;
    return row ? this.toUser(row) : null;
  }

  findUserByKey(apiKey: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE api_key = ?").get(apiKey) as Record<string, unknown> | undefined;
    return row ? this.toUser(row) : null;
  }

  findUserById(id: string): UserRow | null {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.toUser(row) : null;
  }

  listUsers(): UserRow[] {
    return (this.db.prepare("SELECT * FROM users ORDER BY created_at DESC").all() as Record<string, unknown>[]).map((r) => this.toUser(r));
  }

  /** Internal enrollment only. The caller must authenticate the user and
   * separately establish that this is a new, not restored, binding. */
  enrollHostedSubject(userId: string): string {
    return this.hostedIdentities.enroll(userId, Date.now());
  }

  /** Legacy migration proof: possession of the CURRENT API key only.
   * Caller must separately authenticate the Commerce customer, bind the
   * resulting subject through authenticated S2S, and enforce rate limits.
   * Never return user contact, key, or payment details to the caller.
   * Only the Direct deployment adapter may opt into enrollment of a legacy
   * account after proving its current key. Existing subject mappings win. */
  proveLegacyAccountControl(apiKey: string, enrollLegacy = false): string | null {
    if (typeof apiKey !== "string" || apiKey.length === 0 || apiKey.length > 512) return null;
    return this.transaction(() => {
      const user = this.findUserByKey(apiKey);
      if (!user || user.disabledAt !== 0) return null;
      const subject = this.resolveHostedSubject(user.id);
      if (subject || !enrollLegacy) return subject;
      // Direct used the local user ID as its original billing subject. Derive
      // a stable recovery alias without changing that ID or its paid rights.
      const digest = crypto.createHash("sha256").update("publy-direct-recovery-v1\0" + user.id).digest("hex");
      const alias = "publy_account_" + digest;
      this.db.prepare("INSERT INTO hosted_identity_bindings(user_id, subject_id, created_at) VALUES (?, ?, ?)")
        .run(user.id, alias, Date.now());
      return alias;
    });
  }

  /** Commerce supplies its authenticated opaque customer ID over the private socket. */
  enrollHostedCustomer(customer: string): string | null {
    if (!/^cus_[a-f0-9]{64}$/.test(customer)) return null;
    return this.transaction(() => {
      const existing = this.db.prepare("SELECT user_id FROM hosted_customer_enrollments WHERE customer_id = ?")
        .get(customer) as { user_id: string } | undefined;
      if (existing) return this.resolveHostedSubject(existing.user_id);
      const user = this.createUser("hosted:" + crypto.randomUUID(), "free", 0);
      const account = this.enrollHostedSubject(user.id);
      this.db.prepare("INSERT INTO hosted_customer_enrollments(customer_id,user_id) VALUES (?,?)").run(customer, user.id);
      return account;
    });
  }

  /** Look up a trusted recovery alias without scanning or exposing users. */
  findRecoveryUserId(account: string): string | null {
    const result = this.db.prepare(`SELECT b.user_id FROM hosted_identity_bindings b
      JOIN users u ON u.id = b.user_id WHERE b.subject_id = ? AND u.disabled_at = 0`)
      .get(account) as { user_id: string } | undefined;
    return result?.user_id ?? null;
  }

  /** Internal lookup; an absent or disabled user cannot resolve a subject. */
  resolveHostedSubject(userId: string): string | null {
    return this.hostedIdentities.resolve(userId);
  }

  /** Durable anti-rollback fence; callers must still verify current proof. */
  hostedFence(): HostedEntitlementFence {
    return this.hostedFences;
  }

  /** Remember the most recent offer used to start a Commerce checkout. This
   * selects the Proof scope later; it is not payment evidence. */
  recordHostedPurchase(userId: string, offerId: string, requestId: string): void {
    this.db.prepare(`INSERT INTO hosted_purchases(user_id, offer_id, request_id, created_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET offer_id=excluded.offer_id,
      request_id=excluded.request_id, created_at=excluded.created_at`).run(userId, offerId, requestId, Date.now());
  }

  latestHostedOffer(userId: string): string | null {
    const row = this.db.prepare("SELECT offer_id FROM hosted_purchases WHERE user_id = ?").get(userId) as { offer_id: string } | undefined;
    return row?.offer_id ?? null;
  }

  /** Set the paid plan to the verified Permit paid-through instant. The
   * caller must have verified a current Commerce proof; this is a local cache,
   * not payment evidence or authorization by itself. */
  setPlanUntil(userId: string, plan: Exclude<Plan, "free">, expiresAt: number): void {
    if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error("PLAN_EXPIRY_INVALID");
    this.db.prepare("UPDATE users SET plan = ?, expires_at = ? WHERE id = ?").run(plan, expiresAt, userId);
  }

  /** paid expiry extension: adds months from the later of now / current expiry */
  extendPlan(userId: string, plan: Exclude<Plan, "free">, months: number): void {
    const u = this.findUserById(userId)!;
    const base = Math.max(u.expiresAt, Date.now());
    this.db.prepare("UPDATE users SET plan = ?, expires_at = ? WHERE id = ?").run(plan, base + months * 30 * 24 * 3600 * 1000, userId);
  }

  /** credential rotation: the old key stops working immediately; the user
   *  keeps plan, usage and bound accounts */
  rotateApiKey(userId: string): string {
    const apiKey = newApiKey();
    this.db.prepare("UPDATE users SET api_key = ? WHERE id = ?").run(apiKey, userId);
    return apiKey;
  }

  /** Internal only: the caller must verify a Commerce recovery operation
   * and its exact product/account scope before invoking this transaction.
   * A retry acknowledges completion without rotating or returning a key.
   * No public route may call this using untrusted request fields. */
  hasCredentialRecovery(userId: string, operationId: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM credential_recovery_operations WHERE operation_id = ? AND user_id = ?"
    ).get(operationId, userId);
  }

  /** Only already-applied local rotations can enter this outbox. No API key
   * or recovery grant is persisted in it. Use trusted service authentication
   * to acknowledge the exact operation and account at Commerce. */
  queueRecoveryAcknowledgement(userId: string, operationId: string): boolean {
    return this.transaction(() => {
      const accountId = this.resolveHostedSubject(userId);
      if (!accountId || !this.hasCredentialRecovery(userId, operationId)) return false;
      this.db.prepare(`INSERT INTO credential_recovery_ack_outbox(operation_id, account_id, created_at)
        VALUES (?, ?, ?) ON CONFLICT(operation_id) DO NOTHING`).run(operationId, accountId, Date.now());
      return true;
    });
  }

  pendingRecoveryAcknowledgements(limit = 100, accountId?: string): { operationId: string; accountId: string }[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("RECOVERY_ACK_LIMIT");
    return (this.db.prepare(`SELECT operation_id, account_id FROM credential_recovery_ack_outbox
      WHERE (? IS NULL OR account_id = ?) ORDER BY created_at, operation_id LIMIT ?`).all(accountId ?? null, accountId ?? null, limit) as {operation_id: string; account_id: string}[])
      .map(row => ({operationId: row.operation_id, accountId: row.account_id}));
  }

  confirmRecoveryAcknowledgement(operationId: string, accountId: string): void {
    this.db.prepare("DELETE FROM credential_recovery_ack_outbox WHERE operation_id = ? AND account_id = ?").run(operationId, accountId);
  }

  applyCredentialRecovery(userId: string, operationId: string):
    { status: "applied"; apiKey: string } | { status: "already-applied" } {
    if (!/^op_[a-f0-9]{64}$/.test(operationId)) throw new Error("RECOVERY_INVALID_OPERATION");
    return this.transaction(() => {
      const existing = this.db.prepare(
        "SELECT user_id FROM credential_recovery_operations WHERE operation_id = ?"
      ).get(operationId) as { user_id: string } | undefined;
      if (existing && existing.user_id !== userId) throw new Error("RECOVERY_SCOPE_CONFLICT");
      const user = this.findUserById(userId);
      if (!user || user.disabledAt !== 0) throw new Error("RECOVERY_ACCOUNT_UNAVAILABLE");
      if (existing) return { status: "already-applied" } as const;
      const apiKey = this.rotateApiKey(userId);
      this.db.prepare(
        "INSERT INTO credential_recovery_operations(operation_id, user_id, completed_at) VALUES (?, ?, ?)"
      ).run(operationId, userId, Date.now());
      // Persist the acknowledgement in the same transaction as the key change.
      // Legacy internal callers without a hosted subject do not have a remote operation.
      this.queueRecoveryAcknowledgement(userId, operationId);
      return { status: "applied", apiKey } as const;
    });
  }

  setDisabled(userId: string, disabled: boolean): void {
    this.db.prepare("UPDATE users SET disabled_at = ? WHERE id = ?").run(disabled ? Date.now() : 0, userId);
  }

  /** used publishes in the current calendar month (resets on rollover) */
  getUsage(user: UserRow): number {
    const direct = this.directPeriod(user.id);
    if (direct) return this.directQuota.usage(user.id, direct.validFrom).succeeded;
    const fresh = this.findUserById(user.id)!;
    return fresh.monthKey === monthKey() ? fresh.publishCount : 0;
  }

  /** consume one publish after success */
  incrementUsage(userId: string): void {
    const fresh = this.findUserById(userId)!;
    const mk = monthKey();
    const used = fresh.monthKey === mk ? fresh.publishCount : 0;
    this.db.prepare("UPDATE users SET publish_count = ?, month_key = ? WHERE id = ?").run(used + 1, mk, userId);
  }

  /** true when a paid plan is active (expiry is respected; `free` never counts) */
  isProActive(user: UserRow): boolean {
    return user.plan !== "free" && (user.expiresAt === 0 || user.expiresAt > Date.now());
  }

  /** the allowance currently in force for this user */
  planAllowance(user: UserRow): { monthlyPublishes: number; accounts: number } {
    return this.isProActive(user) ? PLAN_LIMITS[user.plan] : PLAN_LIMITS.free;
  }

  /** Durable immediate-publish claim; unknown outcomes never expire. */
  getImmediateClaim(key: string): ImmediateClaimRow | null {
    const row = this.db.prepare("SELECT request_key, owner, fingerprint, state, media_id, completed_at, account, title, created_at FROM immediate_publish_claims WHERE request_key = ?").get(key) as
      { request_key: string; owner: string; fingerprint: string; state: "pending" | "confirmed"; media_id: string | null; completed_at: number | null; account: string | null; title: string | null; created_at: number | null } | undefined;
    return row
      ? { key: row.request_key, owner: row.owner, fingerprint: row.fingerprint, state: row.state, mediaId: row.media_id, completedAt: row.completed_at, account: row.account, title: row.title, createdAt: row.created_at }
      : null;
  }

  /** Unresolved claims an operator must reconcile against the WeChat draft box. */
  listImmediateClaims(state: "pending" | "confirmed" | "all" = "pending", limit = 200): ImmediateClaimRow[] {
    const max = Math.min(Math.max(Math.trunc(limit) || 200, 1), 500);
    const statement = state === "all"
      ? this.db.prepare("SELECT request_key, owner, fingerprint, state, media_id, completed_at, account, title, created_at FROM immediate_publish_claims ORDER BY (state = 'pending') DESC, COALESCE(created_at, 0) DESC LIMIT ?")
      : this.db.prepare("SELECT request_key, owner, fingerprint, state, media_id, completed_at, account, title, created_at FROM immediate_publish_claims WHERE state = ? ORDER BY COALESCE(created_at, 0) DESC LIMIT ?");
    const rows = (state === "all" ? statement.all(max) : statement.all(state, max)) as Array<{
      request_key: string; owner: string; fingerprint: string; state: "pending" | "confirmed";
      media_id: string | null; completed_at: number | null; account: string | null; title: string | null; created_at: number | null;
    }>;
    return rows.map((row) => ({
      key: row.request_key, owner: row.owner, fingerprint: row.fingerprint, state: row.state,
      mediaId: row.media_id, completedAt: row.completed_at, account: row.account, title: row.title, createdAt: row.created_at,
    }));
  }

  claimImmediate(key: string, owner: string, fingerprint: string, now: number, ttl: number, context: { account?: string; title?: string } = {}): "claimed" | "existing" {
    return this.transaction(() => {
      const existing = this.getImmediateClaim(key);
      if (existing && !(existing.state === "confirmed" && existing.mediaId && existing.completedAt !== null && now - existing.completedAt >= ttl)) {
        return "existing";
      }
      if (existing) this.db.prepare("DELETE FROM immediate_publish_claims WHERE request_key = ?").run(key);
      this.db.prepare("INSERT INTO immediate_publish_claims(request_key, owner, fingerprint, state, account, title, created_at) VALUES (?, ?, ?, 'pending', ?, ?, ?)")
        .run(key, owner, fingerprint, context.account ?? null, context.title ?? null, now);
      return "claimed";
    });
  }

  releaseImmediate(key: string, owner: string, fingerprint: string): void {
    const changed = this.db.prepare("DELETE FROM immediate_publish_claims WHERE request_key = ? AND owner = ? AND fingerprint = ? AND state = 'pending'")
      .run(key, owner, fingerprint);
    if (Number(changed.changes) !== 1) throw new Error("IMMEDIATE_CLAIM_CONFLICT");
  }

  confirmImmediate(key: string, owner: string, fingerprint: string, mediaId: string, now: number): void {
    const changed = this.db.prepare("UPDATE immediate_publish_claims SET state = 'confirmed', media_id = ?, completed_at = ? WHERE request_key = ? AND owner = ? AND fingerprint = ? AND state = 'pending'")
      .run(mediaId, now, key, owner, fingerprint);
    if (Number(changed.changes) !== 1) throw new Error("IMMEDIATE_CLAIM_CONFLICT");
  }

  /**
   * Operator reconciliation: the server has just verified against WeChat that
   * this draft exists, so the claim may be resolved to it. Returns false when
   * the claim is no longer pending (it was resolved elsewhere) — the caller
   * must not retry implicitly.
   */
  reconcileImmediateClaim(key: string, mediaId: string, now: number): boolean {
    return this.transaction(() => {
      const claim = this.getImmediateClaim(key);
      if (!claim || claim.state !== "pending") return false;
      this.reconcileDirectClaim(key, claim.owner, true);
      const changed = this.db.prepare("UPDATE immediate_publish_claims SET state = 'confirmed', media_id = ?, completed_at = ? WHERE request_key = ? AND state = 'pending'").run(mediaId, now, key);
      return Number(changed.changes) === 1;
    });
  }

  /**
   * Operator reconciliation: the server has just verified that no matching
   * draft is visible in the account's draft box. Releasing the identity lets
   * the original requester retry; the caller must record the evidence.
   */
  releaseImmediateClaimByOperator(key: string): boolean {
    return this.transaction(() => {
      const claim = this.getImmediateClaim(key);
      if (!claim || claim.state !== "pending") return false;
      this.reconcileDirectClaim(key, claim.owner, false);
      const changed = this.db.prepare("DELETE FROM immediate_publish_claims WHERE request_key = ? AND state = 'pending'").run(key);
      return Number(changed.changes) === 1;
    });
  }

  // --- accounts ------------------------------------------------------------
  // AppSecret is encrypted at rest (AES-256-GCM, key = secretKey from
  // server.json). Rows written before the master key existed are stored as
  // plaintext and transparently encrypted on the next write.

  private encryptSecret(plain: string): string {
    if (!this.secretKey) return plain;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", Buffer.from(this.secretKey, "hex"), iv);
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return "enc1:" + iv.toString("hex") + ":" + tag.toString("hex") + ":" + ct.toString("hex");
  }

  private decryptSecret(stored: string): string {
    if (!stored.startsWith("enc1:")) return stored; // legacy plaintext
    const [, ivHex, tagHex, ctHex] = stored.split(":");
    if (!this.secretKey) return "";
    const decipher = crypto.createDecipheriv("aes-256-gcm", Buffer.from(this.secretKey, "hex"), Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    return Buffer.concat([decipher.update(Buffer.from(ctHex, "hex")), decipher.final()]).toString("utf8");
  }

  setSecretKey(keyHex: string): void {
    this.secretKey = keyHex;
  }

  /** one-time migration: encrypt any legacy plaintext secrets */
  migrateSecrets(): void {
    if (!this.secretKey) return;
    const rows = this.db.prepare("SELECT name, app_secret FROM accounts").all() as Record<string, unknown>[];
    for (const row of rows) {
      const stored = String(row.app_secret);
      if (stored.startsWith("enc1:")) continue;
      this.db.prepare("UPDATE accounts SET app_secret = ? WHERE name = ?").run(this.encryptSecret(stored), String(row.name));
    }
  }

  upsertAccount(acc: AccountRow): void {
    this.db
      .prepare(
        "INSERT INTO accounts (name, app_id, app_secret, owner_user_id) VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET app_id = excluded.app_id, app_secret = excluded.app_secret, owner_user_id = excluded.owner_user_id",
      )
      .run(acc.name, acc.appId, this.encryptSecret(acc.appSecret), acc.ownerUserId);
  }

  /** Atomically admit a new user-owned account without replacing an existing
   * name or exceeding the user's account allowance under concurrent binds. */
  insertOwnedAccount(acc: AccountRow, limit: number): boolean {
    if (!acc.ownerUserId) throw new Error("owner required");
    const result = this.db.prepare(`
      INSERT INTO accounts (name, app_id, app_secret, owner_user_id)
      SELECT ?, ?, ?, ?
      WHERE (SELECT COUNT(*) FROM accounts WHERE owner_user_id = ?) < ?
      ON CONFLICT(name) DO NOTHING
    `).run(acc.name, acc.appId, this.encryptSecret(acc.appSecret), acc.ownerUserId, acc.ownerUserId, limit);
    return Number(result.changes) === 1;
  }

  findAccount(name: string): AccountRow | null {
    const row = this.db.prepare("SELECT * FROM accounts WHERE name = ?").get(name) as Record<string, unknown> | undefined;
    return row
      ? { name: row.name as string, appId: row.app_id as string, appSecret: this.decryptSecret(row.app_secret as string), ownerUserId: (row.owner_user_id as string | null) ?? null }
      : null;
  }

  listAccounts(): AccountRow[] {
    return (this.db.prepare("SELECT * FROM accounts").all() as Record<string, unknown>[]).map((r) => ({
      name: r.name as string,
      appId: r.app_id as string,
      appSecret: this.decryptSecret(r.app_secret as string),
      ownerUserId: (r.owner_user_id as string | null) ?? null,
    }));
  }

  countAccountsOwnedBy(userId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE owner_user_id = ?").get(userId) as { n: number }).n;
  }

  // --- orders ----------------------------------------------------------------

  createOrder(contact: string, plan: Plan, months: number, amountFen: number, provider: string): OrderRow {
    const order: OrderRow = {
      id: newId(),
      contact,
      plan,
      months,
      amountFen,
      provider,
      status: "pending",
      userId: null,
      createdAt: Date.now(),
      paidAt: 0,
    };
    this.db
      .prepare("INSERT INTO orders (id, contact, plan, months, amount_fen, provider, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)")
      .run(order.id, contact, plan, months, amountFen, provider, order.createdAt);
    return order;
  }

  findOrder(id: string): OrderRow | null {
    const row = this.db.prepare("SELECT * FROM orders WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row
      ? {
          id: row.id as string,
          contact: row.contact as string,
          plan: row.plan as Plan,
          months: row.months as number,
          amountFen: row.amount_fen as number,
          provider: row.provider as string,
          status: row.status as OrderRow["status"],
          userId: (row.user_id as string | null) ?? null,
          createdAt: row.created_at as number,
          paidAt: row.paid_at as number,
        }
      : null;
  }

  markOrderPaid(id: string, userId: string): void {
    this.db.prepare("UPDATE orders SET status = 'paid', user_id = ?, paid_at = ? WHERE id = ?").run(userId, Date.now(), id);
  }

  listOrders(status?: string, limit = 100): OrderRow[] {
    const rows = status
      ? (this.db.prepare("SELECT * FROM orders WHERE status = ? ORDER BY created_at DESC LIMIT ?").all(status, limit) as Record<string, unknown>[])
      : (this.db.prepare("SELECT * FROM orders ORDER BY created_at DESC LIMIT ?").all(limit) as Record<string, unknown>[]);
    return rows.map((row) => ({
      id: row.id as string,
      contact: row.contact as string,
      plan: row.plan as Plan,
      months: row.months as number,
      amountFen: row.amount_fen as number,
      provider: row.provider as string,
      status: row.status as OrderRow["status"],
      userId: (row.user_id as string | null) ?? null,
      createdAt: row.created_at as number,
      paidAt: row.paid_at as number,
    }));
  }
}

/** Price table in fen (¥ * 100), mirroring PRICING.md `2026-10-v2` CNY
 *  targets: Personal ¥29/month or ¥290/year, Studio ¥79/month or ¥790/year.
 *  Providers settle CNY only; the USD column in PRICING is an independent
 *  regional target, not a separate checkout. */
export const PRICES: Record<Exclude<Plan, "free">, { months: number; fen: number }[]> = {
  personal: [
    { months: 1, fen: 2900 },
    { months: 12, fen: 29000 },
  ],
  studio: [
    { months: 1, fen: 7900 },
    { months: 12, fen: 79000 },
  ],
};
