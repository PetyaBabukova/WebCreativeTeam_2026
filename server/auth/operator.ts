import { pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";
import { assertAdminCount, authCollections, authConnection, closeAuthConnection, createAuthIndexes, ensureAdminControl, prepareOperations, transactionOperation, withDatabaseTransaction } from "./db.ts";
import { operationKeys } from "./config.ts";
import { operationDeadline } from "./security.ts";
import { authMailValid, mailbox, type MailQueue } from "./outbox.ts";
import { bootstrapOwner } from "./service.ts";
import { recoverOwner } from "./service.ts";
import { ObjectId } from "mongodb";
import { appConfig } from "../../lib/config.ts";
import { newsletterConnection, newsletterMailValid, prepareNewsletterSchema } from "../newsletter/service.ts";
import nextEnv from "@next/env";

const { loadEnvConfig } = nextEnv;

type OperatorCommand = "prepare" | "prepare-newsletter" | "check-count" | "bootstrap" | "recover-owner" | "mail-inspect" | "mail-resolve" | "operation-status" | "operation-key";
class UsageError extends Error {}

const expectedCollections = new Set([
  "adminUsers", "authSessions", "authTokens", "adminControl", "authOutbox", "authAudit", "authRateLimits", "authOperations",
  appConfig.newsletter.collection,
  appConfig.blog.collection,
  appConfig.blog.cleanupCollection,
  ...appConfig.newsletter.legacyCollections,
]);

async function reviewMail(queue: MailQueue, decision?: string[]) {
  const { db, client } = queue === "auth" ? await authConnection() : await newsletterConnection();
  const { control, audit } = authCollections(db);
  if ((await control.findOne({ _id: "singleton" }))?.schemaId !== "wct-auth-v1") throw new Error("Authentication database ownership marker missing");
  const { jobs, scope } = mailbox(db, queue);
  if (!decision) {
    const now = new Date();
    const oldest = await jobs.findOne({ ...scope, status: "pending", availableAt: { $lte: now }, expiresAt: { $gt: now } },
      { sort: { availableAt: 1 }, projection: { availableAt: 1 } });
    console.info("Mail queue", { queue, oldestDueSeconds: oldest ? Math.floor((now.getTime() - oldest.availableAt.getTime()) / 1000) : 0 });
    const cursor = jobs.find({ ...scope, status: { $in: ["uncertain", "sending"] } },
      { projection: { _id: 0, attemptId: 1, status: 1, startedAt: 1, uncertainAt: 1, expiresAt: 1, leaseUntil: 1 } });
    for await (const job of cursor) {
      const since = job.uncertainAt ?? job.startedAt;
      console.info("Mail attempt", {
        queue, status: job.status, attempt: job.attemptId?.toHexString(), expiresAt: job.expiresAt,
        ageSeconds: since && Math.floor((now.getTime() - since.getTime()) / 1000),
        overdue: job.status === "uncertain" || !job.leaseUntil || job.leaseUntil <= now,
      });
    }
    return;
  }
  // Pass only a digest of the evidence. The operator keeps the provider's
  // original record outside the application. A timeout alone is not evidence.
  const [id, verdict, evidenceHash, stopped] = decision;
  if (decision.length !== 4 || !/^[a-f0-9]{24}$/.test(id) || (verdict !== "accepted" && verdict !== "rejected")
    || !/^[a-f0-9]{64}$/.test(evidenceHash) || stopped !== "sender-stopped") throw new Error("Invalid mail decision");
  const attemptId = new ObjectId(id);
  return client.withSession((session) => withDatabaseTransaction(session, async () => {
    const trace = await audit.findOne({ _id: attemptId, kind: `mail-${queue}` }, transactionOperation(session));
    if (trace?.mailDecision === verdict && trace.evidenceHash === evidenceHash) return "already-resolved";
    if (!trace || trace.mailDecision || trace.outcome !== "unknown") throw new Error("Mail attempt unavailable");
    const filter = { ...scope, status: "uncertain" as const, attemptId };
    const job = await jobs.findOne(filter, transactionOperation(session));
    if (!job || job.expiresAt <= new Date() || job.leaseUntil && job.leaseUntil > new Date()) throw new Error("Mail attempt unavailable");
    const valid = job.kind === "auth" ? await authMailValid(db, job, session) : await newsletterMailValid(db, job, session);
    if (!valid) throw new Error("Mail attempt unavailable");
    // Never replay historical attempts that predate per-attempt identification.
    const retry = verdict === "rejected" && job.deliveryVersion === 2 && job.attempts < appConfig.auth.outboxMaxAttempts;
    const status = verdict === "accepted" ? "sent" : retry ? "pending" : "refused";
    const now = new Date();
    const changed = await jobs.updateOne({ ...filter, _id: job._id, expiresAt: { $gt: now } }, {
      $set: { status, ...(retry ? { availableAt: now } : {}) },
      $unset: { leaseId: "", leaseUntil: "", uncertainAt: "", ...(retry ? { attemptId: "", startedAt: "" } as const : {}) },
    }, transactionOperation(session));
    const recorded = await audit.updateOne({ _id: attemptId, outcome: "unknown", mailDecision: { $exists: false } }, {
      $set: { mailDecision: verdict, evidenceHash, decidedAt: now, outcome: verdict === "accepted" ? "success" : "failure" },
    }, transactionOperation(session));
    if (changed.modifiedCount !== 1 || recorded.modifiedCount !== 1) throw new Error("Mail attempt unavailable");
    return status;
  }));
}

export async function runAuthOperator(command: OperatorCommand, args: string[] = []) {
  if (command === "operation-key") {
    if (args.length) throw new UsageError();
    return `v1.${Math.floor(Date.now() / 1000)}.${randomUUID()}`;
  }
  if (command === "bootstrap" || command === "recover-owner" || command === "operation-status") {
    const statusOnly = command === "operation-status";
    const action = statusOnly ? args[0] : command;
    const parts = statusOnly ? args.slice(1) : args;
    const [option, key, mode] = parts;
    const reissue = mode === "--reissue";
    if ((action !== "bootstrap" && action !== "recover-owner") || option !== "--operation"
      || (parts.length !== 2 && !(parts.length === 3 && action === "bootstrap" && reissue))) throw new UsageError();
    try { operationDeadline(key, true, true); } catch { throw new UsageError(); }
    if (action === "bootstrap") {
      const email = process.env.AUTH_FIRST_ADMIN_EMAIL;
      if (!email) throw new Error("Missing first administrator email");
      const result = await bootstrapOwner(email, key, reissue, statusOnly);
      return result.repeated ? "already-completed" : "completed";
    }
    if (process.env.AUTH_RECOVERY_VERIFIED !== "yes-independent-verification" || !process.env.AUTH_RECOVERY_EMAIL) throw new Error("Recovery verification missing");
    const ids = (process.env.AUTH_COMPROMISED_ADMIN_IDS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
    if (ids.some((value) => !ObjectId.isValid(value) || value.length !== 24)) throw new Error("Invalid administrator ID");
    const result = await recoverOwner(process.env.AUTH_RECOVERY_EMAIL, ids.map((value) => new ObjectId(value)), key, statusOnly);
    if (result.repeated) return "already-completed";
    console.info("Disabled accounts created by compromised administrators; review before reactivation", result.value.createdIds);
    console.info("Review invitation identifiers", result.value.pendingIds);
    return "completed";
  }
  if (command === "mail-inspect" || command === "mail-resolve") {
    const [queue, ...decision] = args;
    if ((queue !== "auth" && queue !== "newsletter") || (command === "mail-inspect" && decision.length)) throw new Error("Invalid mail decision");
    return reviewMail(queue, command === "mail-resolve" ? decision : undefined);
  }
  const connection = await authConnection();
  const { db } = connection;
  if (command === "prepare" || command === "prepare-newsletter") {
    const hello = await db.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== "isdbgrid") throw new Error("Authentication database must support transactions");
    const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((collection) => collection.name);
    if (names.length || command === "prepare-newsletter") {
      if (names.some((name) => !expectedCollections.has(name))) throw new Error("Database contains unexpected collections");
      const marker = await authCollections(db).control.findOne({ _id: "singleton" });
      if (marker?.schemaId !== "wct-auth-v1") throw new Error("Authentication database ownership marker missing");
      await assertAdminCount(connection);
    }
    if (command === "prepare") {
      operationKeys();
      await createAuthIndexes(db);
      await ensureAdminControl(db);
      await prepareOperations(db);
    }
    const legacy = appConfig.newsletter.legacyCollections.filter((name) => names.includes(name));
    if (legacy.length && !db.databaseName.startsWith(appConfig.newsletter.legacyDatabasePrefix)) {
      throw new Error("Legacy newsletter cleanup database mismatch");
    }
    for (const name of legacy) {
      if (await db.collection(name).countDocuments({}) !== 0) throw new Error("Legacy newsletter collection is not empty");
    }
    for (const name of legacy) {
      if (await db.collection(name).countDocuments({}) !== 0) throw new Error("Legacy newsletter collection is not empty");
      await db.dropCollection(name);
    }
    await prepareNewsletterSchema(db);
    await assertAdminCount(connection);
    return;
  }
  await assertAdminCount(connection);
}

export async function runAuthOperatorCli([command, ...args]: string[]) {
  if (command !== "prepare" && command !== "prepare-newsletter" && command !== "check-count" && command !== "bootstrap" && command !== "recover-owner"
    && command !== "mail-inspect" && command !== "mail-resolve" && command !== "operation-key" && command !== "operation-status") {
    console.error("Usage: npm run auth:operator -- prepare|prepare-newsletter|check-count|operation-key|operation-status|bootstrap|recover-owner|mail-inspect|mail-resolve");
    return 2;
  }
  try {
    const outcome = await runAuthOperator(command, args);
    if (command === "operation-key") console.info(outcome);
    else console.info(`Authentication ${command} completed`, outcome ?? "");
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error("Expected [operation-status] bootstrap|recover-owner --operation <key> [--reissue for bootstrap only]");
      return 2;
    }
    const safe = error && typeof error === "object" ? error as { name?: string; code?: number; codeName?: string } : {};
    // Only expose known, static application errors. Driver messages may contain connection details.
    const knownReasons = new Set([
      "Authentication database must support transactions",
      "Database contains unexpected collections",
      "Authentication database ownership marker missing",
      "Invalid mail decision",
      "Mail attempt unavailable",
      "Administrator count mismatch",
      "Newsletter schema version mismatch",
      "Legacy newsletter collection is not empty",
      "Legacy newsletter cleanup database mismatch",
    ]);
    const reason = error instanceof Error && knownReasons.has(error.message) ? error.message : undefined;
    console.error(`Authentication ${command} failed`, { name: safe.name, code: safe.code, codeName: safe.codeName, reason });
    return 1;
  } finally {
    await closeAuthConnection().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== "operation-key") loadEnvConfig(process.cwd(), process.env.NODE_ENV === "development");
  process.exitCode = await runAuthOperatorCli(process.argv.slice(2));
}
