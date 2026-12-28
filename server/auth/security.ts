import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { MongoServerError, ObjectId, type ClientSession } from "mongodb";
import ipaddr from "ipaddr.js";
import { appConfig } from "../../lib/config.ts";
import { authCookieConfig, authPublicOrigin, operationKeys } from "./config.ts";
import { authCollections, authConnection, operationReadiness, transactionOperation, withDatabaseTransaction, type AdminUser, type AuthConnection, type AuthOperation, type AuthSession } from "./db.ts";

export function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@,;<>"()]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(email)) throw new Error("Invalid email");
  return email;
}

export function validateUsername(value: string): string {
  const name = value.trim();
  if (name.length < 2 || name.length > 60 || /[\p{Cc}\p{Cf}<>]/u.test(name)) throw new Error("Invalid username");
  return name;
}

export function randomToken(): string { return randomBytes(appConfig.auth.tokenBytes).toString("base64url"); }
export function tokenHash(token: string): string { return createHash("sha256").update(token).digest("hex"); }

export function clientIpBucket(ip: string | undefined): string {
  if (!ip || !ipaddr.isValid(ip)) return "unknown";
  const address = ipaddr.process(ip);
  if (address.kind() === "ipv4") return address.toString();
  return `v6:${address.toByteArray().slice(0, 8).map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function cookieValue(header: string | undefined, name: string): string | undefined {
  const part = header?.split(";").map((item) => item.trim()).find((item) => item.startsWith(`${name}=`));
  return part?.slice(name.length + 1);
}

export function sessionCookieFromHeader(header: string | undefined): string | undefined {
  const value = cookieValue(header, authCookieConfig().name);
  return value && value.length === Math.ceil(appConfig.auth.tokenBytes * 8 / 6) && /^[A-Za-z0-9_-]+$/.test(value) ? value : undefined;
}

export function readSessionCookie(req: Request): string | undefined { return sessionCookieFromHeader(req.get("cookie")); }
export function hasSessionCookie(req: Request): boolean { return cookieValue(req.get("cookie"), authCookieConfig().name) !== undefined; }

export type VerifiedSession = { session: AuthSession; user: AdminUser };
export class ReauthRequiredError extends Error {}
export function hasRecentReauth(session: AuthSession, now = new Date()): boolean {
  return isSessionCurrent(session, now) && session.reauthUntil instanceof Date && session.reauthUntil > now;
}

export async function assertRecentReauth(verified: VerifiedSession, transaction: ClientSession): Promise<void> {
  const now = new Date();
  if (!hasRecentReauth(verified.session, now)) throw new ReauthRequiredError("Reauthentication required");
  const { db } = await authConnection();
  const result = await authCollections(db).sessions.updateOne({
    _id: verified.session._id, userId: verified.user._id, authGeneration: verified.user.authGeneration,
    reauthUntil: { $gt: now }, idleExpiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now },
    createdAt: { $gt: new Date(now.getTime() - appConfig.auth.absoluteSeconds * 1000) },
  }, { $inc: { sensitiveSerial: 1 } }, transactionOperation(transaction));
  if (result.modifiedCount !== 1) throw new ReauthRequiredError("Reauthentication required");
}
export function isSessionCurrent(session: AuthSession, now = new Date()): boolean {
  if (!(session.createdAt instanceof Date) || !(session.absoluteExpiresAt instanceof Date) || !(session.idleExpiresAt instanceof Date)) return false;
  const createdAt = session.createdAt.getTime();
  const absoluteExpiresAt = session.absoluteExpiresAt.getTime();
  const idleExpiresAt = session.idleExpiresAt.getTime();
  const nowMs = now.getTime();
  return Number.isFinite(createdAt) && Number.isFinite(absoluteExpiresAt) && Number.isFinite(idleExpiresAt)
    && createdAt <= nowMs + 60_000
    && Math.min(absoluteExpiresAt, createdAt + appConfig.auth.absoluteSeconds * 1000, idleExpiresAt) > nowMs;
}

export async function verifySessionCookie(cookieHeader: string | undefined, touch = false): Promise<VerifiedSession | null> {
  const raw = sessionCookieFromHeader(cookieHeader);
  if (!raw) return null;
  const { db } = await authConnection();
  const { sessions, users } = authCollections(db);
  const session = await sessions.findOne({ _id: tokenHash(raw) });
  const now = new Date();
  if (!session || !isSessionCurrent(session, now)) return null;
  const user = await users.findOne({ _id: session.userId, status: "active" });
  if (!user || session.authGeneration !== user.authGeneration) return null;
  if (touch && now.getTime() - session.lastSeenAt.getTime() >= appConfig.auth.activityWriteSeconds * 1000) {
    const idleExpiresAt = new Date(Math.min(now.getTime() + appConfig.auth.idleSeconds * 1000, session.absoluteExpiresAt.getTime(), session.createdAt.getTime() + appConfig.auth.absoluteSeconds * 1000));
    await sessions.updateOne({ _id: session._id, idleExpiresAt: { $gt: now } }, { $set: { lastSeenAt: now, idleExpiresAt } });
  }
  return { session, user };
}

export async function verifySession(req: Request, touch = false): Promise<VerifiedSession | null> {
  return verifySessionCookie(req.get("cookie"), touch);
}

export function csrfToken(session: AuthSession, purpose: "logout" | "private"): string {
  return createHmac("sha256", Buffer.from(session.csrfSecret, "base64url")).update(purpose).digest("base64url");
}

export function validCsrf(session: AuthSession, purpose: "logout" | "private", candidate: unknown): boolean {
  if (typeof candidate !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(candidate)) return false;
  const expected = Buffer.from(csrfToken(session, purpose));
  return timingSafeEqual(expected, Buffer.from(candidate));
}

export function validOrigin(req: Request): boolean {
  try { return req.get("origin") === authPublicOrigin().origin; } catch { return false; }
}

export async function createSession(userId: ObjectId, authGeneration: number, deviceLabel: string, transaction?: ClientSession) {
  const raw = randomToken();
  const now = new Date();
  const absoluteExpiresAt = new Date(now.getTime() + appConfig.auth.absoluteSeconds * 1000);
  const session: AuthSession = {
    _id: tokenHash(raw), userId, authGeneration, createdAt: now, lastSeenAt: now,
    idleExpiresAt: new Date(now.getTime() + appConfig.auth.idleSeconds * 1000),
    absoluteExpiresAt, deviceLabel: deviceLabel.slice(0, 120), csrfSecret: randomToken(),
  };
  const { db } = await authConnection();
  await authCollections(db).sessions.insertOne(session, transactionOperation(transaction));
  return raw;
}

export function setSessionCookie(res: Response, raw: string, maxAgeMilliseconds?: number) {
  const config = authCookieConfig();
  res.cookie(config.name, raw, { ...config, maxAge: maxAgeMilliseconds ?? config.maxAge });
}

export function clearSessionCookie(res: Response) {
  const config = authCookieConfig();
  res.clearCookie(config.name, { httpOnly: config.httpOnly, secure: config.secure, sameSite: config.sameSite, path: config.path });
}

export function privateResponse(res: Response) {
  res.set("Cache-Control", "private, no-store");
  res.set("Vary", "Cookie");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Frame-Options", "DENY");
}

async function incrementLimit(key: string, session?: ClientSession) {
  const { db } = await authConnection();
  const { limits } = authCollections(db);
  const bucket = Math.floor(Date.now() / (appConfig.auth.limitWindowSeconds * 1000));
  const id = tokenHash(`${key}:${bucket}`);
  const expiresAt = new Date((bucket + 1) * appConfig.auth.limitWindowSeconds * 1000);
  let record;
  try {
    record = await limits.findOneAndUpdate({ _id: id }, { $inc: { count: 1 }, $setOnInsert: { expiresAt } }, { ...transactionOperation(session), upsert: true, returnDocument: "after" });
  } catch (error) {
    if (session || !(error && typeof error === "object" && "code" in error && error.code === 11000)) throw error;
    record = await limits.findOneAndUpdate({ _id: id }, { $inc: { count: 1 } }, { returnDocument: "after" });
  }
  if (!record) throw new Error("Rate counter unavailable");
  return record.count;
}

export async function enforceLimit(key: string, limit: number, session?: ClientSession): Promise<boolean> {
  return await incrementLimit(key, session) <= limit;
}

const operationConfig = appConfig.auth.operations;
type Action = keyof typeof operationConfig.paths | "bootstrap" | "recover-owner";
export type PublicAttempt = { key: string; context: string; ip: string };
type Operation = {
  key: string;
  action: Action;
  actor: string;
  parameters: string[];
  ip?: string;
  verified?: VerifiedSession;
  statusOnly?: boolean;
};
export class OperationError extends Error {
  constructor(readonly status: 400 | 409 | 429 | 503) { super("Operation unavailable"); }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export function operationDeadline(key: string, cli = false, statusOnly = false) {
  const parts = key.split(".");
  if (parts.length !== 3 || parts[0] !== "v1" || !/^\d{10}$/.test(parts[1]) || !uuid.test(parts[2])) throw new OperationError(400);
  const started = Number(parts[1]) * 1000;
  const end = started + (cli ? operationConfig.operatorSeconds : operationConfig.httpSeconds) * 1000;
  if (!statusOnly && (started > Date.now() + operationConfig.clockSkewSeconds * 1000 || Date.now() >= end)) throw new OperationError(400);
  return new Date(end);
}

export function requestKey(req: Request) {
  const key = req.get(operationConfig.keyHeader) ?? "";
  operationDeadline(key);
  return key;
}

export function publicAttempt(req: Request): PublicAttempt {
  const context = req.get(operationConfig.contextHeader) ?? "";
  if (!uuid.test(context)) throw new OperationError(400);
  return { key: requestKey(req), context, ip: clientIpBucket(req.ip) };
}

type Keys = ReturnType<typeof operationKeys>;
function mac(key: Buffer, fields: string[]) {
  return createHmac("sha256", key).update(JSON.stringify(fields)).digest("hex");
}

// Charge both versions in a rotation window so changing the active version
// never grants a second allowance for the same address.
function addressBuckets(keys: Keys, email: string) {
  return keys.map(({ key }) => mac(key, ["forgot-limit-v1", email])).sort();
}

export async function allowResetRequest(attempt: PublicAttempt, email: string) {
  if (!await enforceLimit(`forgot-ip:${attempt.ip}`, appConfig.auth.sensitiveLimit * 3)) return false;
  const keys = await operationReadiness((await authConnection()).db);
  const counts = await Promise.all(addressBuckets(keys, email).map((bucket) => enforceLimit("forgot-email:" + bucket, appConfig.auth.sensitiveLimit)));
  return counts.every(Boolean);
}

async function chargeOperation(spec: Operation, keys: Keys, session: ClientSession) {
  const { action, actor, ip, parameters } = spec;
  const { loginLimit, sensitiveLimit } = appConfig.auth;
  const charge = async (target: string, limit: number) => {
    if (!await enforceLimit(`operations:${action}:${target}`, limit, session)) throw new OperationError(429);
  };
  if (action === "login") {
    await charge("account:" + parameters[1], loginLimit);
    await charge("ip:" + ip, loginLimit * 3);
  } else if (action === "forgot") {
    await charge("ip:" + ip, sensitiveLimit * 3);
    for (const id of addressBuckets(keys, parameters[0])) await charge("address:" + id, sensitiveLimit);
  } else if (action === "bootstrap" || action === "recover-owner") {
    await charge("operator", operationConfig.operatorLimit);
  } else await charge("actor:" + actor, operationConfig.privateLimit);
}

async function checkPrincipal(connection: AuthConnection, spec: Operation, session?: ClientSession) {
  if (!spec.verified) return;
  const { user, session: original } = spec.verified;
  const { sessions, users } = authCollections(connection.db);
  const options = session ? transactionOperation(session) : { readPreference: "primary" as const, readConcern: { level: "majority" as const } };
  const current = await sessions.findOne({ _id: original._id, userId: user._id, authGeneration: user.authGeneration }, options);
  if (!current || !isSessionCurrent(current)
    || !await users.findOne({ _id: user._id, status: "active", authGeneration: user.authGeneration }, { ...options, projection: { _id: 1 } })) {
    throw new OperationError(409);
  }
  if (spec.action !== "email" && !hasRecentReauth(current)) throw new ReauthRequiredError("Reauthentication required");
}

// This wrapper owns only the seven operations with a durable receipt. All
// business writes, including the outbox and the quota, share its transaction.
export async function runOperation<T>(connection: AuthConnection, spec: Operation, work: (session: ClientSession) => Promise<T>) {
  const { key, action, actor, parameters, statusOnly } = spec;
  const cli = action === "bootstrap" || action === "recover-owner";
  const deadline = () => operationDeadline(key, cli, statusOnly);
  const validUntil = deadline();
  const keys = await operationReadiness(connection.db);
  const { operations } = authCollections(connection.db);
  const _id = tokenHash("auth-operation-v1:" + key.split(".")[2]);
  const fingerprint = (secret: Buffer) => mac(secret, ["effect-v1", key, action, actor, ...parameters]);
  const replay = (record: AuthOperation) => {
    deadline();
    const version = keys.find((candidate) => candidate.id === record.keyId);
    if (!version || !(record.expiresAt instanceof Date) || record.expiresAt.getTime() <= Date.now()) throw new OperationError(503);
    if (record.validUntil.getTime() !== validUntil.getTime() || !/^[a-f0-9]{64}$/.test(record.fingerprint)
      || !timingSafeEqual(Buffer.from(record.fingerprint, "hex"), Buffer.from(fingerprint(version.key), "hex"))) throw new OperationError(409);
    return { repeated: true as const };
  };
  const reconcile = async () => {
    await checkPrincipal(connection, spec);
    const confirmed = await operations.findOne({ _id }, { readConcern: { level: "majority" }, readPreference: "primary" });
    if (!confirmed) throw new OperationError(503);
    return replay(confirmed);
  };
  if (statusOnly) return reconcile();
  let needsCheck = false;
  try {
    const result = await connection.client.withSession((session) => withDatabaseTransaction(session, async () => {
      needsCheck = false;
      deadline();
      await checkPrincipal(connection, spec, session);
      const existing = await operations.findOne({ _id }, transactionOperation(session));
      if (existing) return replay(existing);
      const createdAt = new Date();
      try {
        await operations.insertOne({
          _id, keyId: keys[0].id, fingerprint: fingerprint(keys[0].key), createdAt, validUntil,
          expiresAt: new Date(createdAt.getTime() + operationConfig.retentionSeconds * 1000),
        }, transactionOperation(session));
      } catch (error) {
        needsCheck = error instanceof MongoServerError && error.code === 11000 && error.keyValue?._id === _id;
        throw error;
      }
      await chargeOperation(spec, keys, session);
      deadline();
      const value = await work(session);
      deadline();
      needsCheck = true;
      return { repeated: false as const, value };
    }));
    // Monitoring can be approximate. Never serialize unrelated transactions
    // on a shared counter or turn a committed operation into an HTTP failure.
    if (!result.repeated) void incrementLimit("operations:volume:" + action).then((volume) => {
      if (volume % operationConfig.alertInterval === 0) console.warn("Authentication operation volume threshold", { action });
    }).catch(() => console.warn("Authentication operation volume unavailable", { action }));
    return result;
  } catch (error) {
    // Only the receipt's own unique-index conflict or a possibly committed
    // transaction warrants reconciliation. Never run the business work here.
    if (!needsCheck) throw error;
    return reconcile();
  }
}

export async function resetLimit(key: string): Promise<void> {
  const { db } = await authConnection();
  const bucket = Math.floor(Date.now() / (appConfig.auth.limitWindowSeconds * 1000));
  await authCollections(db).limits.deleteOne({ _id: tokenHash(`${key}:${bucket}`) });
}
