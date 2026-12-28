import { appConfig } from "../../lib/config.ts";
import { MongoClient, ObjectId, type ClientSession, type Db } from "mongodb";
import { authDatabaseConfig, AuthConfigurationError, operationKeys } from "./config.ts";

// The driver may re-enter the callback or retry commit on its own. Only the
// application work shares this deadline. Keep the session alive until commit settles.
const deadlines = new WeakMap<ClientSession, number>();

function remainingTime(deadline: number) {
  const ms = Math.floor(deadline - performance.now());
  if (ms < 1) throw new Error("Database transaction budget exhausted");
  return ms;
}

export function transactionOperation(session?: ClientSession) {
  const deadline = session && deadlines.get(session);
  return deadline === undefined ? { session } : { session, maxTimeMS: remainingTime(deadline) };
}

export async function withDatabaseTransaction<T>(session: ClientSession, work: () => Promise<T>): Promise<T> {
  const { transactionBudgetMS, maxCommitTimeMS } = appConfig.database;
  const deadline = performance.now() + transactionBudgetMS;
  let stage: "callback" | "commit" = "callback";
  const timer = setTimeout(() => {
    console.warn("Database transaction exceeded application budget", { stage, transactionBudgetMS });
  }, transactionBudgetMS);
  timer.unref();
  deadlines.set(session, deadline);
  try {
    return await session.withTransaction(async () => {
      stage = "callback";
      remainingTime(deadline);
      const result = await work();
      remainingTime(deadline);
      stage = "commit";
      return result;
    }, {
      readConcern: { level: "snapshot" }, writeConcern: { w: "majority" },
      readPreference: "primary", maxCommitTimeMS,
    });
  } finally {
    clearTimeout(timer);
    deadlines.delete(session);
  }
}

export type AdminStatus = "active" | "disabled";
export type BootstrapState = "uninitialized" | "pending" | "consumed";
export type TokenKind = "bootstrap" | "invitation" | "reset" | "email-change" | "reactivation";

export type AdminUser = {
  _id: ObjectId;
  email: string;
  username: string;
  passwordHash: string;
  authGeneration: number;
  authorizationSerial?: number;
  previousEmailHashes?: string[];
  createdBy?: ObjectId;
  resetGeneration?: number;
  emailChangeGeneration?: number;
  reactivationGeneration?: number;
  status: AdminStatus;
  createdAt: Date;
  updatedAt: Date;
};

export type AuthSession = {
  _id: string;
  userId: ObjectId;
  authGeneration: number;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  deviceLabel: string;
  csrfSecret: string;
  reauthUntil?: Date;
  sensitiveSerial?: number;
};

export type AuthToken = {
  _id: string;
  kind: TokenKind;
  userId?: ObjectId;
  email: string;
  createdAt: Date;
  expiresAt: Date;
  consumedAt?: Date;
  createdBy?: ObjectId;
  mailState?: "queued" | "accepted" | "failed";
  mailStateAt?: Date;
};

export type AdminControl = {
  _id: "singleton";
  schemaId: "wct-auth-v1";
  bootstrapState: BootstrapState;
  bootstrapEmail?: string;
  ownerUserId?: ObjectId;
  activeCount: number;
  tokenSerial?: number;
  blogMigrationClosed?: boolean;
  operations?: { version: 1; active: string; secondary?: string; previousActive?: string; rotatedAt: Date; revision: number };
};

export type AuthOperation = {
  _id: string;
  keyId: string;
  fingerprint: string;
  createdAt: Date;
  validUntil: Date;
  expiresAt: Date;
};

export type MailDelivery = {
  _id: ObjectId;
  encryptedPayload: string;
  keyId: string;
  status: "pending" | "leased" | "sending" | "uncertain" | "refused" | "failed" | "sent";
  deliveryVersion?: 2;
  attemptId?: ObjectId;
  startedAt?: Date;
  uncertainAt?: Date;
  attempts: number;
  availableAt: Date;
  expiresAt: Date;
  leaseUntil?: Date;
  leaseId?: string;
};

export type AuthOutbox = MailDelivery & {
  kind: "auth";
  recipientHash: string;
  noticeUserId?: ObjectId;
  tokenId?: string;
  createdAt: Date;
};

export type AuthAudit = {
  _id: ObjectId;
  kind: string;
  at: Date;
  expiresAt: Date;
  actorId?: ObjectId;
  targetId?: ObjectId;
  outcome: "success" | "failure" | "unknown";
  mailDecision?: "accepted" | "rejected";
  decidedAt?: Date;
  evidenceHash?: string;
  ipPrefix?: string;
};

export type AuthRateLimit = {
  _id: string;
  count: number;
  expiresAt: Date;
};

export type AuthCollections = ReturnType<typeof authCollections>;

export function authCollections(db: Db) {
  return {
    users: db.collection<AdminUser>("adminUsers"),
    sessions: db.collection<AuthSession>("authSessions"),
    tokens: db.collection<AuthToken>("authTokens"),
    control: db.collection<AdminControl>("adminControl"),
    outbox: db.collection<AuthOutbox>("authOutbox"),
    audit: db.collection<AuthAudit>("authAudit"),
    limits: db.collection<AuthRateLimit>("authRateLimits"),
    operations: db.collection<AuthOperation>("authOperations"),
  };
}

export type AuthConnection = { client: MongoClient; db: Db };
const shared = globalThis as typeof globalThis & { __wctAuthConnection?: Promise<AuthConnection> };

export async function authConnection(): Promise<AuthConnection> {
  if (!shared.__wctAuthConnection) {
    const { uri, databaseName, tlsRequired } = authDatabaseConfig();
    const { serverSelectionTimeoutMS, connectTimeoutMS, waitQueueTimeoutMS, socketTimeoutMS } = appConfig.database;
    const client = new MongoClient(uri, {
      appName: "wct-admin", serverSelectionTimeoutMS, connectTimeoutMS, waitQueueTimeoutMS, socketTimeoutMS,
      ...(tlsRequired ? { tls: true, tlsAllowInvalidCertificates: false, tlsAllowInvalidHostnames: false } : {}),
    });
    shared.__wctAuthConnection = client.connect().then(() => ({ client, db: client.db(databaseName) })).catch(async (error: unknown) => {
      shared.__wctAuthConnection = undefined;
      await client.close().catch(() => {});
      throw error;
    });
  }
  return shared.__wctAuthConnection;
}

export async function closeAuthConnection() {
  const connection = shared.__wctAuthConnection;
  shared.__wctAuthConnection = undefined;
  if (connection) await (await connection).client.close();
}

export async function createAuthIndexes(db: Db) {
  const collections = authCollections(db);
  await collections.users.createIndex({ email: 1 }, { unique: true, collation: { locale: "en", strength: 2 } });
  await collections.users.createIndex({ status: 1 });
  await collections.sessions.createIndex({ userId: 1 });
  await collections.sessions.createIndex({ absoluteExpiresAt: 1 }, { expireAfterSeconds: 0 });
  await collections.tokens.createIndex({ kind: 1, email: 1 });
  await collections.tokens.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await collections.outbox.createIndex({ status: 1, availableAt: 1 });
  await collections.outbox.createIndex({ recipientHash: 1 });
  await collections.outbox.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await collections.limits.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await collections.audit.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
}

export async function ensureAdminControl(db: Db, session?: ClientSession) {
  const { control } = authCollections(db);
  await control.updateOne(
    { _id: "singleton" },
    { $setOnInsert: { schemaId: "wct-auth-v1", bootstrapState: "uninitialized", activeCount: 0 } },
    { upsert: true, ...transactionOperation(session) },
  );
}

const checkedOperationIndexes = new WeakMap<Db, number>();

async function checkOperationStorage(db: Db, ids: string[], revision?: number) {
  const { operations } = authCollections(db);
  if (revision === undefined || checkedOperationIndexes.get(db) !== revision) {
    const indexes = await operations.listIndexes().toArray();
    if (!indexes.some((i) => i.name === "_id_" && i.key._id === 1)
      || !indexes.some((i) => Object.keys(i.key).join(",") === "keyId,expiresAt" && i.key.keyId === 1 && i.key.expiresAt === 1 && !i.partialFilterExpression)
      || !indexes.some((i) => i.key.expiresAt === 1 && Object.keys(i.key).length === 1 && i.expireAfterSeconds === 0 && !i.partialFilterExpression)) {
      throw new AuthConfigurationError();
    }
    if (revision !== undefined) checkedOperationIndexes.set(db, revision);
  }
  if (await operations.findOne({ expiresAt: { $gt: new Date() }, keyId: { $nin: ids } },
    { projection: { _id: 1 }, hint: { keyId: 1, expiresAt: 1 } })) {
    throw new AuthConfigurationError();
  }
}

// Only the explicit operator prepare command owns the new schema and key rollout.
export async function prepareOperations(db: Db) {
  const ids = operationKeys().map(({ id }) => id);
  const [active, secondary] = ids;
  const { control, operations } = authCollections(db);
  const marker = await control.findOne({ _id: "singleton", schemaId: "wct-auth-v1" });
  if (!marker) throw new AuthConfigurationError();
  const old = marker.operations;
  const now = new Date();
  const changing = old && active !== old.active;
  const recent = old && now.getTime() - old.rotatedAt.getTime() < appConfig.auth.operations.retentionSeconds * 1000;
  if (old && (old.version !== 1 || changing && (old.secondary !== active || secondary !== old.active)
    || recent && old.secondary && !ids.includes(old.secondary))) throw new AuthConfigurationError();
  await operations.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await operations.createIndex({ keyId: 1, expiresAt: 1 });
  await checkOperationStorage(db, ids);
  const previousActive = changing ? old.active : old?.previousActive;
  const result = await control.updateOne({
    _id: "singleton", schemaId: "wct-auth-v1",
    "operations.revision": old ? old.revision : { $exists: false },
  }, { $set: { operations: {
    version: 1, active, ...(secondary ? { secondary } : {}), ...(previousActive ? { previousActive } : {}),
    rotatedAt: changing || !old ? now : old.rotatedAt, revision: (old?.revision ?? 0) + 1,
  } } }, { writeConcern: { w: "majority" } });
  if (result.modifiedCount !== 1) throw new AuthConfigurationError();
}

export async function operationReadiness(db: Db) {
  const keys = operationKeys();
  const ids = keys.map(({ id }) => id);
  const marker = (await authCollections(db).control.findOne({ _id: "singleton", schemaId: "wct-auth-v1" },
    { projection: { operations: 1 }, readConcern: { level: "majority" } }))?.operations;
  if (!marker || marker.version !== 1 || !ids.includes(marker.active) || marker.secondary && !ids.includes(marker.secondary)
    || ![marker.active, marker.secondary].includes(ids[0])) throw new AuthConfigurationError();
  await checkOperationStorage(db, ids, marker.revision);
  return keys;
}

export async function assertAdminCount(connection: AuthConnection) {
  const { client, db } = connection;
  const { control, users } = authCollections(db);
  const session = client.startSession();
  try {
    return await withDatabaseTransaction(session, async () => {
      const record = await control.findOne({ _id: "singleton" }, transactionOperation(session));
      const actual = await users.countDocuments({ status: "active" }, transactionOperation(session));
      if (!record || record.schemaId !== "wct-auth-v1" || record.activeCount !== actual) throw new AdminTransitionError("Administrator count mismatch");
      return actual;
    });
  } finally {
    await session.endSession();
  }
}

export class AdminTransitionError extends Error {
  constructor(message: string) { super(message); }
}

export async function transitionAdminStatus(
  connection: AuthConnection,
  userId: ObjectId,
  from: AdminStatus,
  to: AdminStatus,
  actor?: AdminUser,
  onTransition?: (session: ClientSession) => Promise<void>,
  assertActorSession?: (session: ClientSession) => Promise<void>,
): Promise<void> {
  const { client, db } = connection;
  if (from === to) throw new AdminTransitionError("Status must change");
  const delta = to === "active" ? 1 : -1;
  const { control, users, tokens, outbox, sessions } = authCollections(db);
  const session = client.startSession();
  try {
    await withDatabaseTransaction(session, async () => {
        const snapshot = await control.findOne({ _id: "singleton" }, transactionOperation(session));
        const actual = await users.countDocuments({ status: "active" }, transactionOperation(session));
        if (!snapshot || snapshot.schemaId !== "wct-auth-v1" || snapshot.activeCount !== actual) throw new AdminTransitionError("Administrator count mismatch");
        if (actor) {
          if (assertActorSession) await assertActorSession(session);
          const checked = await users.updateOne({ _id: actor._id, status: "active", authGeneration: actor.authGeneration }, { $inc: { authorizationSerial: 1 } }, transactionOperation(session));
          if (checked.modifiedCount !== 1) throw new AdminTransitionError("Acting administrator unavailable");
        }
        const user = await users.updateOne({ _id: userId, status: from }, { $set: { status: to, updatedAt: new Date() }, $inc: { authGeneration: 1 } }, transactionOperation(session));
        if (user.modifiedCount !== 1) throw new AdminTransitionError("Administrator status changed");
        const controlResult = await control.updateOne(
          delta < 0 ? { _id: "singleton", activeCount: { $gt: 1 } } : { _id: "singleton" },
          { $inc: { activeCount: delta } },
          transactionOperation(session),
        );
        if (controlResult.modifiedCount !== 1) throw new AdminTransitionError("Cannot remove the final administrator");
        if (to === "disabled") {
          const stale = await tokens.find({ $or: [{ userId }, { kind: "invitation", createdBy: userId }] }, { ...transactionOperation(session), projection: { _id: 1 } }).toArray();
          await tokens.deleteMany({ $or: [{ userId }, { kind: "invitation", createdBy: userId }] }, transactionOperation(session));
          if (stale.length) await outbox.deleteMany({ tokenId: { $in: stale.map((item) => item._id) } }, transactionOperation(session));
          await outbox.deleteMany({ noticeUserId: userId }, transactionOperation(session));
          await sessions.deleteMany({ userId }, transactionOperation(session));
        }
        if (onTransition) await onTransition(session);
    });
  } finally {
    await session.endSession();
  }
}
