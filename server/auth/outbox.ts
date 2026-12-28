import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import nodemailer from "nodemailer";
import { ObjectId, type ClientSession, type Db, type Filter } from "mongodb";
import type { Outbox as NewsletterOutbox } from "../newsletter/service.js";
import { appConfig } from "../../lib/config.ts";
import { authDatabaseConfig, authPublicOrigin } from "./config.ts";
import { authCollections, authConnection, transactionOperation, withDatabaseTransaction, type AuthOutbox } from "./db.ts";
import { normalizeEmail, tokenHash } from "./security.ts";

type MailPayload = { to: string; subject: string; text: string };
const testMailbox: MailPayload[] = [];
function recipientMatches(value: string | { address?: string }, expected: string): boolean {
  const address = typeof value === "string" ? value : value.address ?? "";
  return address.trim().toLowerCase() === expected.trim().toLowerCase();
}

export function isRecipientRejected(error: unknown): boolean {
  const responseCode = error && typeof error === "object" && "responseCode" in error ? Number(error.responseCode) : 0;
  const command = error && typeof error === "object" && "command" in error ? String(error.command) : "";
  const rejected = Boolean(error && typeof error === "object" && "recipientRejected" in error && error.recipientRejected === true);
  return rejected || [550, 551, 553].includes(responseCode) && command.startsWith("RCPT");
}

function decodeKey(value: string | undefined): Buffer {
  const decoded = value ? Buffer.from(value, "base64") : Buffer.alloc(0);
  if (decoded.length !== 32) throw new Error("Authentication mail is not configured");
  return decoded;
}

function currentKey() {
  const keyId = process.env.AUTH_OUTBOX_KEY_ID ?? "v1";
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(keyId)) throw new Error("Authentication mail is not configured");
  return { keyId, key: decodeKey(process.env.AUTH_OUTBOX_KEY) };
}

function keyFor(keyId: string): Buffer {
  if (keyId === currentKey().keyId) return currentKey().key;
  if (keyId === process.env.AUTH_OUTBOX_PREVIOUS_KEY_ID) return decodeKey(process.env.AUTH_OUTBOX_PREVIOUS_KEY);
  throw new Error("Authentication mail key unavailable");
}

function encrypt(payload: MailPayload, aad: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad));
  const body = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return [iv, cipher.getAuthTag(), body].map((part) => part.toString("base64url")).join(".");
}

function decrypt(value: string, aad: string, keyId: string): MailPayload {
  const [iv, tag, body] = value.split(".").map((part) => Buffer.from(part, "base64url"));
  if (!iv || !tag || !body || iv.length !== 12 || tag.length !== 16) throw new Error("Invalid mail payload");
  const decipher = createDecipheriv("aes-256-gcm", keyFor(keyId), iv);
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8")) as MailPayload;
}

export function mailLink(path: string, rawToken: string): string {
  const url = new URL(path, authPublicOrigin());
  url.hash = `token=${encodeURIComponent(rawToken)}`;
  return url.toString();
}

export async function queueMail(payload: MailPayload, tokenId?: string, session?: ClientSession, noticeUserId?: ObjectId) {
  transportConfig();
  const { db } = await authConnection();
  const now = new Date();
  const _id = new ObjectId();
  const { keyId, key } = currentKey();
  const entry: AuthOutbox = {
    _id, kind: "auth", recipientHash: tokenHash(normalizeEmail(payload.to)), encryptedPayload: encrypt(payload, `${_id.toHexString()}:${tokenId ?? ""}`, key), keyId, tokenId,
    status: "pending", deliveryVersion: 2, attempts: 0, availableAt: now, ...(noticeUserId ? { noticeUserId } : {}),
    expiresAt: new Date(now.getTime() + appConfig.auth.outboxRetentionSeconds * 1000), createdAt: now,
  };
  await authCollections(db).outbox.insertOne(entry, transactionOperation(session));
}

export function transportConfig() {
  if (process.env.AUTH_MAIL_TRANSPORT === "test") {
    if (process.env.NODE_ENV !== "test") throw new Error("Test mail transport is unavailable outside tests");
    return null;
  }
  const host = process.env.AUTH_SMTP_HOST;
  const port = Number(process.env.AUTH_SMTP_PORT);
  const user = process.env.AUTH_SMTP_USER;
  const pass = process.env.AUTH_SMTP_PASSWORD;
  const from = process.env.AUTH_SMTP_FROM;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !user || !pass || !from) throw new Error("Authentication mail is not configured");
  return { host, port, secure: port === 465, auth: { user, pass }, from, connectionTimeout: 20_000, greetingTimeout: 20_000, socketTimeout: 30_000 };
}

async function finishOutboxEntry(entry: AuthOutbox, state?: "accepted" | "failed", sent = false) {
  const { client, db } = await authConnection();
  const { outbox, tokens } = authCollections(db);
  const transaction = client.startSession();
  try {
    await withDatabaseTransaction(transaction, async () => {
      const token = entry.tokenId ? await tokens.findOne({ _id: entry.tokenId }, transactionOperation(transaction)) : null;
      const invitation = token?.kind === "invitation";
      const filter = { _id: entry._id, kind: "auth" as const, status: sent ? "sent" as const : entry.status, attemptId: entry.attemptId, leaseId: entry.leaseId };
      const changed = state === "failed" && !invitation && (!entry.tokenId || token)
        ? await outbox.updateOne(filter, { $set: { status: "failed" }, $unset: { leaseUntil: "", leaseId: "" } }, transactionOperation(transaction))
        : await outbox.deleteOne(filter, transactionOperation(transaction));
      if ("modifiedCount" in changed ? changed.modifiedCount !== 1 : changed.deletedCount !== 1) return;
      if (invitation && token && !token.consumedAt && token.expiresAt > new Date() && token.mailState === "queued" && state) {
        const marked = await tokens.updateOne({ _id: token._id, mailState: "queued", consumedAt: { $exists: false }, expiresAt: { $gt: new Date() } }, { $set: { mailState: state, mailStateAt: new Date() } }, transactionOperation(transaction));
        if (marked.modifiedCount !== 1) throw new Error("Invitation state changed");
      }
    });
  } finally { await transaction.endSession(); }
}

type Job = AuthOutbox | NewsletterOutbox;
export type MailQueue = "auth" | "newsletter";
const majority = { writeConcern: { w: "majority" as const } };
const leaseMs = appConfig.auth.outboxLeaseSeconds * 1000;
const maxAttempts = appConfig.auth.outboxMaxAttempts;
const release = { leaseId: "", leaseUntil: "" } as const;

function queueFor(entry: Job): MailQueue {
  return entry.kind === "auth" ? "auth" : "newsletter";
}

export function mailbox(db: Db, queue: MailQueue) {
  const name = queue === "auth" ? authCollections(db).outbox.collectionName : appConfig.newsletter.collection;
  const scope: Filter<Job> = queue === "auth" ? { kind: "auth" }
    : { recordType: "outbox", kind: { $in: ["confirmation", "resend", "active-status"] } };
  return { jobs: db.collection<Job>(name), scope };
}

function identity(entry: Job) {
  return { _id: entry._id, kind: entry.kind, ...(entry.kind === "auth" ? {} : { recordType: "outbox" as const }) };
}

// This trace survives cancellation and TTL cleanup. Never copy the payload,
// recipient, token, or any reference to the owner into the audit collection.
async function traceAttempt(db: Db, queue: MailQueue, attemptId: ObjectId, at: Date, session: ClientSession) {
  await authCollections(db).audit.insertOne({
    _id: attemptId, at, kind: `mail-${queue}`, outcome: "unknown",
    expiresAt: new Date(at.getTime() + appConfig.auth.auditRetentionSeconds * 1000),
  }, transactionOperation(session));
}

function alertUncertain(queue: MailQueue) {
  console.error("Mail delivery requires verification", { queue, reviewWithinSeconds: appConfig.auth.outboxReviewSeconds });
}

export async function claimMail(db: Db, queue: MailQueue, now: Date, stop?: AbortSignal) {
  if (stop?.aborted) return null;
  const { jobs, scope } = mailbox(db, queue);
  // An old lease proves nothing about SMTP. Old pending retries may already
  // have been submitted, even if they have no persisted SMTP marker.
  const stale: Filter<Job> = { ...scope, $or: [
    { status: "sending", leaseUntil: { $lte: now } },
    { status: "leased", deliveryVersion: { $exists: false } },
    { status: "pending", deliveryVersion: { $exists: false }, attempts: { $ne: 0 } },
  ] };
  const lost = await jobs.findOne(stale, { projection: { _id: 1, kind: 1, status: 1, leaseId: 1, attemptId: 1 } });
  // Stop may have arrived during the read. Once a lease request is in flight,
  // let that attempt finish, including its SMTP result and final database write.
  if (stop?.aborted) return null;
  if (lost) {
    await db.client.withSession((session) => withDatabaseTransaction(session, async () => {
      const attemptId = lost.attemptId ?? new ObjectId();
      const changed = await jobs.updateOne({ ...stale, ...identity(lost), status: lost.status, leaseId: lost.leaseId, attemptId: lost.attemptId },
        { $set: { status: "uncertain", uncertainAt: now, attemptId } }, transactionOperation(session));
      if (changed.modifiedCount && !lost.attemptId) await traceAttempt(db, queue, attemptId, now, session);
    }));
    alertUncertain(queue);
    return "isolated" as const;
  }
  return jobs.findOneAndUpdate({
    ...scope, availableAt: { $lte: now }, expiresAt: { $gt: now }, attemptId: { $exists: false },
    $or: [
      { status: "pending", deliveryVersion: { $exists: false }, attempts: 0 },
      { status: "pending", deliveryVersion: 2, attempts: { $lt: maxAttempts } },
      { status: "leased", deliveryVersion: 2, leaseUntil: { $lte: now }, attempts: { $lt: maxAttempts } },
    ],
  }, { $set: { deliveryVersion: 2, status: "leased", leaseId: randomBytes(16).toString("hex"), leaseUntil: new Date(now.getTime() + leaseMs) } },
  { ...majority, sort: { availableAt: 1 }, returnDocument: "after" });
}

export async function authMailValid(db: Db, entry: AuthOutbox, session: ClientSession) {
  if (entry.noticeUserId) {
    const user = await authCollections(db).users.findOne({ _id: entry.noticeUserId, status: "active" },
      { ...transactionOperation(session), projection: { email: 1, previousEmailHashes: 1 } });
    return Boolean(user && (tokenHash(user.email) === entry.recipientHash || user.previousEmailHashes?.includes(entry.recipientHash)));
  }
  if (!entry.tokenId) return true; // Legacy notices are cancelled by recipient hash.
  return Boolean(await authCollections(db).tokens.findOne({
    _id: entry.tokenId, consumedAt: { $exists: false }, expiresAt: { $gt: new Date() },
  }, transactionOperation(session)));
}

function smtpFailure(error: unknown) {
  if (isRecipientRejected(error)) return "permanent";
  if (!error || typeof error !== "object") return "unknown";
  const failure = error as { code?: string; originalCode?: string; timeoutType?: string; responseCode?: number; command?: string };
  const { command = "", code: reason, timeoutType, originalCode } = failure;
  const code = Number(failure.responseCode);
  // Nodemailer also labels socket errors after DATA as CONN. Only a
  // setup-specific cause proves the envelope could not have been submitted.
  if (reason === "EDNS" || reason === "EAUTH" || reason === "ETLS"
    || reason === "ECONNREFUSED" || originalCode === "ECONNREFUSED"
    || reason === "ETIMEDOUT" && ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"].includes(timeoutType ?? "")
    || reason === "EPROTOCOL" && command === "CONN" && code === 421
    || /^(EHLO|HELO|STARTTLS|AUTH(?: |$))/.test(command)) return "temporary";
  if (!Number.isInteger(code) || !/^(RCPT TO|MAIL FROM|DATA)$/.test(command)) return "unknown";
  if (code >= 400 && code < 500) return "temporary";
  return code >= 500 && code < 600 ? "permanent" : "unknown";
}

function retryAt(attempts: number) {
  return new Date(Date.now() + Math.min(60_000 * 2 ** attempts, 3_600_000));
}

async function submit(entry: Job, payload: MailPayload, attemptId: ObjectId, config: ReturnType<typeof transportConfig>,
  testMailbox: MailPayload[], renew: () => Promise<boolean>) {
  if (!config) { testMailbox.push(payload); return; }
  const transport = nodemailer.createTransport(config);
  let renewal: Promise<void> | undefined;
  let lost = false;
  const stop = () => { lost = true; transport.close(); };
  const timer = setInterval(() => {
    if (renewal || lost) return;
    renewal = renew().then((ok) => { if (!ok) stop(); }).catch(stop).finally(() => { renewal = undefined; });
  }, Math.min(60_000, leaseMs / 3));
  timer.unref();
  let failure: { error: unknown } | undefined;
  try {
    const result = await transport.sendMail({
      from: config.from, to: { address: payload.to }, subject: payload.subject, text: payload.text,
      messageId: `<${attemptId.toHexString()}@${authPublicOrigin().hostname}>`,
      ...(entry.kind === "auth" ? {} : { headers: { "Auto-Submitted": "auto-generated" } }),
    });
    if (result.rejected?.some((address) => recipientMatches(address, payload.to))) {
      throw Object.assign(new Error("Recipient rejected"), { recipientRejected: true });
    }
    if (!result.accepted?.some((address) => recipientMatches(address, payload.to))) throw new Error("Unconfirmed recipient");
  } catch (error) {
    failure = { error };
  } finally {
    clearInterval(timer);
    if (renewal) await renewal;
    transport.close();
  }
  if (lost) throw new Error("Delivery lease lost");
  if (failure) throw failure.error;
}

export async function deliverMail(db: Db, entry: Job, valid: (session: ClientSession) => Promise<boolean>,
  prepare: () => MailPayload, mailboxForTests: MailPayload[]) {
  const queue = queueFor(entry);
  const { jobs } = mailbox(db, queue);
  const leased = { ...identity(entry), status: "leased" as const, leaseId: entry.leaseId, deliveryVersion: 2 as const };
  const attemptId = new ObjectId();
  const attempts = entry.attempts + 1;
  let payload: MailPayload;
  let config: ReturnType<typeof transportConfig>;
  try {
    payload = prepare();
    config = transportConfig();
  } catch {
    // No transport has been opened yet.
    await jobs.updateOne(leased, { $set: { attempts, status: attempts >= maxAttempts ? "refused" : "pending",
      availableAt: retryAt(attempts) }, $unset: release }, majority);
    return;
  }
  const sending = { ...identity(entry), status: "sending" as const, leaseId: entry.leaseId, attemptId };
  const live = () => ({ leaseUntil: { $gt: new Date() }, expiresAt: { $gt: new Date() } });
  try {
    const started = await db.client.withSession((session) => withDatabaseTransaction(session, async () => {
      if (!await valid(session)) {
        await jobs.deleteOne(leased, transactionOperation(session));
        return false;
      }
      const now = new Date();
      const changed = await jobs.updateOne({ ...leased, ...live(), attempts: entry.attempts, attemptId: { $exists: false } },
        { $set: { status: "sending", attemptId, attempts, startedAt: now, leaseUntil: new Date(now.getTime() + leaseMs) } },
        transactionOperation(session));
      if (changed.modifiedCount !== 1) return false;
      await traceAttempt(db, queue, attemptId, now, session);
      return true;
    }));
    if (!started) return;
    // A delayed commit may have outlived the lease or a cancellation.
    const current = await jobs.findOne({ ...sending, ...live() },
      { projection: { leaseUntil: 1, expiresAt: 1 }, readConcern: { level: "majority" } });
    if (!current?.leaseUntil || current.leaseUntil <= new Date() || current.expiresAt <= new Date()) {
      throw new Error("Delivery no longer owned");
    }
    let result: "accepted" | "temporary" | "permanent" | "unknown" = "accepted";
    try {
      await submit(entry, payload, attemptId, config, mailboxForTests, async () => {
        const renewed = await jobs.updateOne({ ...sending, ...live() },
          { $set: { leaseUntil: new Date(Date.now() + leaseMs) } }, majority);
        return renewed.matchedCount === 1;
      });
    } catch (error) { result = smtpFailure(error); }
    if (result === "unknown") throw new Error("Unknown delivery result");
    const retry = result === "temporary" && attempts < maxAttempts;
    const status = result === "accepted" ? "sent" : retry ? "pending" : "refused";
    await db.client.withSession((session) => withDatabaseTransaction(session, async () => {
      const marked = await jobs.updateOne({ ...sending, ...live() }, {
        $set: { status, ...(retry ? { availableAt: retryAt(attempts) } : {}) },
        $unset: { ...release, ...(retry ? { attemptId: "", startedAt: "" } as const : {}) },
      }, transactionOperation(session));
      if (marked.modifiedCount !== 1) throw new Error("Delivery lease changed");
      await authCollections(db).audit.updateOne({ _id: attemptId }, {
        $set: { outcome: status === "sent" ? "success" : "failure" },
      }, transactionOperation(session));
    }));
    return { status, attemptId } as const;
  } catch {
    // Never re-enter sendMail on an unknown write or SMTP outcome. A lost
    // acknowledgement of a successful 'sent' write cannot undo it here.
    alertUncertain(queue);
    await jobs.updateOne(sending, { $set: { status: "uncertain", uncertainAt: new Date() } }, majority);
  }
}

export async function runOutboxOnce(stop?: AbortSignal): Promise<boolean> {
  const { db } = await authConnection();
  const { outbox } = authCollections(db);
  const finished = await outbox.findOne({ kind: "auth", status: { $in: ["sent", "refused"] } });
  if (finished) {
    await finishOutboxEntry(finished, finished.status === "sent" ? "accepted" : "failed", finished.status === "sent");
    return true;
  }
  const entry = await claimMail(db, "auth", new Date(), stop);
  if (!entry || entry === "isolated") return Boolean(entry);
  if (entry.kind !== "auth") throw new Error("Invalid mail queue");
  const outcome = await deliverMail(db, entry, (session) => authMailValid(db, entry, session),
    () => decrypt(entry.encryptedPayload, `${entry._id.toHexString()}:${entry.tokenId ?? ""}`, entry.keyId), testMailbox);
  if (outcome && outcome.status !== "pending") {
    const sent = outcome.status === "sent";
    await finishOutboxEntry({ ...entry, ...outcome, leaseId: undefined }, sent ? "accepted" : "failed", sent);
  }
  return true;
}

export function startMailWorker(pollMs: number, run: (stop: AbortSignal) => Promise<boolean>, failure: string) {
  const controller = new AbortController();
  let active: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (active || controller.signal.aborted) return;
    // Handle ordinary poll failures without masking a rejected attempt from a
    // concurrent stop() that is already waiting for this promise.
    active = run(controller.signal).then(() => {});
    void active.then(
      () => { active = undefined; },
      () => { active = undefined; console.error(failure); },
    );
  }, pollMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    controller.abort();
    return active;
  };
}

export function startOutboxWorker() {
  if (!process.env.AUTH_MONGODB_URI) return () => {};
  authDatabaseConfig();
  authPublicOrigin();
  transportConfig();
  currentKey();
  return startMailWorker(appConfig.auth.outboxPollMilliseconds, runOutboxOnce, "Authentication mail delivery failed");
}

export function drainTestMailbox() {
  if (process.env.NODE_ENV !== "test") throw new Error("Unavailable outside tests");
  return testMailbox.splice(0);
}
