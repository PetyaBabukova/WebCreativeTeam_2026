import { randomBytes } from "node:crypto";
import { ClientSession, MongoServerError, ObjectId } from "mongodb";
import nodemailer from "nodemailer";
import { tokenHash } from "../../server/auth/security.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appConfig, testOrigin } from "../../lib/config.js";
import { createApp } from "../../server/app.js";
import { authCollections, authConnection, closeAuthConnection } from "../../server/auth/db.js";
import { runAuthOperator, runAuthOperatorCli } from "../../server/auth/operator.js";
import { claimMail, deliverMail, drainTestMailbox, isRecipientRejected, queueMail, runOutboxOnce, startOutboxWorker } from "../../server/auth/outbox.js";
import { decideSubscription, drainNewsletterTestMailbox, newsletterConnection, normalizeNewsletterEmail, requestSubscription, resendConfirmation, reserveNewsletterDecisionIp, reserveNewsletterIp, runNewsletterOutboxOnce, startNewsletterWorker } from "../../server/newsletter/service.js";
import request from "supertest";

describe("newsletter boundaries", () => {
  it("treats a permanent SMTP recipient refusal as final", () => {
    expect(isRecipientRejected({ code: "EENVELOPE", responseCode: 550, command: "RCPT TO" })).toBe(true);
    expect(isRecipientRejected({ code: "ECONNRESET" })).toBe(false);
  });

  it("uses one lower-case key for every casing and accepts IDNA domains", () => {
    expect(normalizeNewsletterEmail("  PetYa@Example.COM  ")).toBe("petya@example.com");
    expect(normalizeNewsletterEmail("PETYA@example.com")).toBe("petya@example.com");
    expect(normalizeNewsletterEmail("petya@bücher.de")).toBe("petya@xn--bcher-kva.de");
    for (const email of ["a..b@example.com", "a@invalid", "a@example.com.", "Име@example.com", "a@bad..example.com", "a@example.com\r\nBcc:x@example.com"]) {
      expect(() => normalizeNewsletterEmail(email)).toThrow();
    }
  });

  it("rejects cross-origin, missing consent and invalid decision tokens before database work", async () => {
    vi.stubEnv("SITE_URL", testOrigin);
    try {
      const app = createApp((_req, res) => { res.end("next"); }, () => true);
      const route = `${appConfig.paths.newsletterApi}/request`;
      await request(app).post(route).send({ email: "a@example.com", locale: "bg" }).expect(403);
      await request(app).post(route).set("Origin", testOrigin).send({ email: "a@example.com", locale: "bg", consentNews: false, consentPrivacy: true }).expect(400);
      await request(app).post(`${appConfig.paths.newsletterApi}/decision`).set("Origin", testOrigin).send({ action: "confirm", token: "bad" }).expect(400);
    } finally { vi.unstubAllEnvs(); }
  });

  it("isolates decision pages from referrers, caches and external CAPTCHA scripts", async () => {
    const app = createApp((_req, res) => { res.status(200).send("page"); }, () => true);
    const response = await request(app).get(appConfig.paths.newsletterConfirm + "/bg").set("Accept", "text/html").expect(200);
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-robots-tag"]).toContain("noindex");
    const policy = String(response.headers["content-security-policy"] ?? response.headers["content-security-policy-report-only"]);
    expect(policy).toContain("connect-src 'self'");
    expect(policy).not.toContain("recaptcha");
  });

  it("caps repeated decision attempts from one IP before database work", () => {
    const bucket = `test-${randomBytes(8).toString("hex")}`;
    for (let attempt = 0; attempt < appConfig.newsletter.decisionMinuteLimit; attempt += 1) {
      expect(reserveNewsletterDecisionIp(bucket)).toBe(true);
    }
    expect(reserveNewsletterDecisionIp(bucket)).toBe(false);
  });
});

const integration = process.env.NEWSLETTER_TEST_MONGODB_URI ? describe : describe.skip;
integration("newsletter lifecycle with MongoDB", () => {
  const databaseName = `wct_2026_newsletter_test_${randomBytes(5).toString("hex")}`;
  beforeAll(async () => {
    vi.stubEnv("AUTH_OPERATION_KEY", randomBytes(32).toString("base64"));
    vi.stubEnv("AUTH_OPERATION_KEY_ID", "newsletter-test");
    const testUri = process.env.NEWSLETTER_TEST_MONGODB_URI;
    if (!testUri) throw new Error("Newsletter test database is unavailable");
    vi.stubEnv("SITE_URL", testOrigin);
    vi.stubEnv("AUTH_MONGODB_URI", testUri);
    vi.stubEnv("AUTH_DB_NAME", databaseName);
    vi.stubEnv("AUTH_OUTBOX_KEY", Buffer.alloc(32, 7).toString("base64"));
    vi.stubEnv("AUTH_OUTBOX_KEY_ID", "test-v1");
    vi.stubEnv("AUTH_MAIL_TRANSPORT", "test");
    await expect(newsletterConnection()).rejects.toThrow("Newsletter database is not prepared");
    const { db } = await authConnection();
    await db.createCollection(appConfig.newsletter.collection);
    await expect(runAuthOperator("prepare")).rejects.toThrow("Authentication database ownership marker missing");
    await db.dropCollection(appConfig.newsletter.collection);
    await runAuthOperator("prepare");
    const control = db.collection<{ _id: string }>("adminControl");
    const authMarkerBefore = await control.findOne({ _id: "singleton" });
    await db.dropCollection(appConfig.newsletter.collection);
    for (const name of appConfig.newsletter.legacyCollections) await db.createCollection(name);
    await closeAuthConnection();
    await expect(newsletterConnection()).rejects.toThrow("Newsletter database is not prepared");
    await runAuthOperator("prepare-newsletter");
    const { db: preparedDb } = await authConnection();
    expect(await preparedDb.collection<{ _id: string }>("adminControl").findOne({ _id: "singleton" })).toEqual(authMarkerBefore);
    expect(await preparedDb.collection<{ _id: string }>(appConfig.newsletter.collection).findOne({ _id: "__newsletter_schema__" }))
      .toMatchObject({ recordType: "schema", schemaId: "wct-newsletter-v2" });
    for (const name of appConfig.newsletter.legacyCollections) {
      expect(await preparedDb.listCollections({ name }).hasNext()).toBe(false);
    }
  });
  afterAll(async () => {
    try { const { db } = await newsletterConnection(); await db.dropDatabase(); } catch { /* Database may never have opened. */ }
    await closeAuthConnection();
    vi.unstubAllEnvs();
  });

  it.each([
    ["missing", {}],
    ["wrong type", { localTime: "invalid" }],
    ["invalid date", { localTime: new Date(NaN) }],
    ["interrupted", null],
  ] as const)("fails closed on a %s database clock and recovers on the next request", async (_, result) => {
    const { db } = await newsletterConnection();
    const records = db.collection(appConfig.newsletter.collection);
    const before = await records.countDocuments({ recordType: "limit" });
    const clock = vi.spyOn(db, "command").mockImplementation(async () => {
      if (!result) throw new Error("Clock unavailable");
      return result;
    });
    try {
      expect(await reserveNewsletterIp(randomBytes(12).toString("hex"))).toBe("unavailable");
      expect(await records.countDocuments({ recordType: "limit" })).toBe(before);
      await expect(runNewsletterOutboxOnce()).rejects.toThrow();
      expect(drainNewsletterTestMailbox()).toHaveLength(0);
      const signals = clock.mock.calls.map(([command, options]) => {
        expect(command).toEqual({ hello: 1 });
        return options?.signal;
      });
      expect(signals).toHaveLength(2);
      expect(signals[0]).toBeInstanceOf(AbortSignal);
      expect(signals[1]).not.toBe(signals[0]);
    } finally { clock.mockRestore(); }

    expect((await newsletterConnection()).db).toBe(db);
    expect(await reserveNewsletterIp(randomBytes(12).toString("hex"))).toBe("allowed");
    expect(await records.countDocuments({ recordType: "limit" })).toBe(before + 2);
    expect(await runNewsletterOutboxOnce()).toBe(false);
  });

  it("does not prepare a foreign or unowned database", async () => {
    const foreignName = `foreign_newsletter_test_${randomBytes(5).toString("hex")}`;
    await closeAuthConnection();
    vi.stubEnv("AUTH_DB_NAME", foreignName);
    try {
      await expect(runAuthOperator("prepare-newsletter")).rejects.toThrow("Authentication database ownership marker missing");
      const { db } = await authConnection();
      expect(await db.listCollections().toArray()).toHaveLength(0);
      await runAuthOperator("prepare");
      const legacyName = appConfig.newsletter.legacyCollections[0];
      await db.createCollection(legacyName);
      await expect(runAuthOperator("prepare-newsletter")).rejects.toThrow("Legacy newsletter cleanup database mismatch");
      expect(await db.listCollections({ name: legacyName }).hasNext()).toBe(true);
      await db.dropDatabase();
    } finally {
      await closeAuthConnection();
      vi.stubEnv("AUTH_DB_NAME", databaseName);
    }
  });

  it("prepares only known newsletter collections and refuses a version mismatch", async () => {
    const { db } = await authConnection();
    const markers = db.collection<{ _id: string; schemaId: string }>(appConfig.newsletter.collection);
    const authMarkerBefore = await db.collection<{ _id: string }>("adminControl").findOne({ _id: "singleton" });
    await db.createCollection("unexpectedForNewsletterPrepareTest");
    await expect(runAuthOperator("prepare-newsletter")).rejects.toThrow("Database contains unexpected collections");
    await db.dropCollection("unexpectedForNewsletterPrepareTest");
    await markers.updateOne({ _id: "__newsletter_schema__" }, { $set: { schemaId: "wct-newsletter-v0" } });
    try {
      await expect(runAuthOperator("prepare-newsletter")).rejects.toThrow("Newsletter schema version mismatch");
      expect(await markers.findOne({ _id: "__newsletter_schema__" })).toMatchObject({ schemaId: "wct-newsletter-v0" });
    } finally {
      await markers.updateOne({ _id: "__newsletter_schema__" }, { $set: { schemaId: "wct-newsletter-v2" } });
    }
    await runAuthOperator("prepare-newsletter");
    await runAuthOperator("prepare-newsletter");
    expect(await db.collection<{ _id: string }>("adminControl").findOne({ _id: "singleton" })).toEqual(authMarkerBefore);
  });

  it("removes old newsletter collections only when every one is empty", async () => {
    const { db } = await authConnection();
    const second = appConfig.newsletter.legacyCollections[1];
    for (const name of appConfig.newsletter.legacyCollections) await db.createCollection(name);
    await db.collection<{ _id: string }>(second).insertOne({ _id: "keep" });
    await expect(runAuthOperator("prepare-newsletter")).rejects.toThrow("Legacy newsletter collection is not empty");
    expect(await db.listCollections({ name: appConfig.newsletter.legacyCollections[0] }).hasNext()).toBe(true);
    expect(await db.listCollections({ name: second }).hasNext()).toBe(true);
    await db.collection<{ _id: string }>(second).deleteOne({ _id: "keep" });
    await runAuthOperator("prepare-newsletter");
    for (const name of appConfig.newsletter.legacyCollections) {
      expect(await db.listCollections({ name }).hasNext()).toBe(false);
    }
    expect(await db.listCollections({ name: appConfig.newsletter.collection }).hasNext()).toBe(true);
  });

  it("keeps subscriber and pending uniqueness separate in one collection", async () => {
    const { db } = await authConnection();
    const records = db.collection(appConfig.newsletter.collection);
    const email = `index-${randomBytes(5).toString("hex")}@example.com`;
    try {
      await records.insertOne({ recordType: "pending", email });
      await records.insertOne({ recordType: "subscription", email });
      await expect(records.insertOne({ recordType: "pending", email })).rejects.toMatchObject({ code: 11000 });
      await expect(records.insertOne({ recordType: "subscription", email })).rejects.toMatchObject({ code: 11000 });
      const indexes = await records.listIndexes().toArray();
      expect(indexes.some((index) => index.name === "purgeAt_1" && index.expireAfterSeconds === 0)).toBe(true);
      expect(indexes.some((index) => index.name === "expiresAt_1" && index.expireAfterSeconds === 0)).toBe(true);
      expect(indexes.some((index) => index.name === "recordType_1_ownerId_1")).toBe(true);
      expect(indexes.find((index) => index.name === "subscription_email_unique")?.partialFilterExpression).toEqual({ recordType: "subscription" });
      expect(indexes.find((index) => index.name === "pending_email_unique")?.partialFilterExpression).toEqual({ recordType: "pending" });
    } finally {
      await records.deleteMany({ email });
    }
  });

  it("handles concurrent first IP attempts without a database error", async () => {
    const bucket = `new-${randomBytes(8).toString("hex")}`;
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => reserveNewsletterIp(bucket)));
    expect(outcomes).not.toContain("unavailable");
    expect(outcomes).toContain("allowed");
  });

  it("only reports the decision of the committed attempt after a transient commit failure", async () => {
    const { db } = await newsletterConnection();
    const records = db.collection(appConfig.newsletter.collection);
    const email = randomBytes(10).toString("hex") + "@example.test";
    const raw = randomBytes(32).toString("base64url");
    expect(await requestSubscription(email, "bg", "footer")).toBe("accepted");
    const pending = await records.findOne({ recordType: "pending", email });
    if (!pending) throw new Error("Missing test subscription");
    await records.updateOne({ _id: pending._id }, { $set: { confirmHashes: [tokenHash(raw)] } });
    const commit = vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementationOnce(async function (this: ClientSession) {
      await this.abortTransaction();
      // Another request invalidates the first attempt's link before the driver retries.
      await records.updateOne({ _id: pending._id }, { $set: { confirmHashes: [] } });
      const failure = new MongoServerError({ message: "Transient commit error" });
      failure.addErrorLabel("TransientTransactionError");
      throw failure;
    });
    try {
      expect(await decideSubscription("confirm", raw)).toBe("invalid");
      expect(commit).toHaveBeenCalledTimes(2);
      expect(await records.countDocuments({ recordType: "subscription", email })).toBe(0);
    } finally {
      commit.mockRestore();
      await records.deleteMany({ $or: [{ email }, { ownerId: pending._id }] });
    }
  });

  it("keeps resend limits and queued mail consistent across concurrent requests", async () => {
    const { db } = await newsletterConnection();
    const records = db.collection(appConfig.newsletter.collection);
    const email = randomBytes(10).toString("hex") + "@example.test";
    expect(await requestSubscription(email, "en", "footer")).toBe("accepted");
    const pending = await records.findOne({ recordType: "pending", email });
    if (!pending) throw new Error("Missing pending request");
    const filter = { _id: pending._id };
    try {
      expect(await resendConfirmation(email)).toBe("accepted");
      expect((await records.findOne(filter))?.resends).toBe(0);
      await records.updateOne(filter, { $set: { lastMailAt: new Date(0) } });
      expect(await Promise.all([resendConfirmation(email), resendConfirmation(email)])).toEqual(["accepted", "accepted"]);
      expect((await records.findOne(filter))?.resends).toBe(1);
      expect(await records.countDocuments({ recordType: "outbox", ownerId: pending._id, kind: "resend" })).toBe(1);
    } finally {
      await records.deleteMany({ $or: [filter, { ownerId: pending._id }] });
    }
  });

  it("keeps one pending request and one queued letter under concurrent submits", async () => {
    const { db } = await authConnection();
    const records = db.collection(appConfig.newsletter.collection);
    const email = `parallel-${randomBytes(5).toString("hex")}@example.com`;
    try {
      const outcomes = await Promise.all([requestSubscription(email, "bg", "footer"), requestSubscription(email, "bg", "contact")]);
      expect(outcomes).toEqual(["accepted", "accepted"]);
      const pending = await records.findOne({ recordType: "pending", email });
      expect(pending).toBeTruthy();
      expect(await records.countDocuments({ recordType: "pending", email })).toBe(1);
      expect(await records.countDocuments({ recordType: "outbox", ownerId: pending?._id })).toBe(1);
    } finally {
      const pending = await records.findOne({ recordType: "pending", email });
      if (pending) await records.deleteMany({ recordType: "outbox", ownerId: pending._id });
      await records.deleteMany({ recordType: "pending", email });
    }
  });

  it("deletes declined requests immediately and preserves history after unsubscribe", async () => {
    const email = normalizeNewsletterEmail("PetYa@example.com");
    const { db } = await newsletterConnection();
    await runAuthOperator("prepare");
    await db.createCollection("unexpectedForOperatorTest");
    await expect(runAuthOperator("prepare")).rejects.toThrow("Database contains unexpected collections");
    await db.dropCollection("unexpectedForOperatorTest");
    // The blog creates its image cleanup collection on its own in a live database.
    await db.createCollection(appConfig.blog.cleanupCollection);
    await runAuthOperator("prepare");
    await runAuthOperator("prepare-newsletter");
    await db.dropCollection(appConfig.blog.cleanupCollection);
    await runAuthOperator("prepare");
    expect(await requestSubscription(email, "bg", "footer")).toBe("accepted");
    expect(await db.collection(appConfig.newsletter.collection).findOne({ email, recordType: "pending" }))
      .toMatchObject({ status: "pending_approval" });
    expect(await requestSubscription(normalizeNewsletterEmail("PETYA@example.com"), "en", "footer")).toBe("accepted");
    expect(await db.collection(appConfig.newsletter.collection).countDocuments({ recordType: "outbox" })).toBe(1);
    expect(await runNewsletterOutboxOnce()).toBe(true);
    const first = drainNewsletterTestMailbox()[0].text;
    expect(first).toContain("Потвърдете абонамента си:\n");
    expect(first).toContain("Отказ:\n");
    expect(first).not.toContain("Потвърдете до");
    const links = first.match(/https?:\/\/\S+/g) ?? [];
    expect(links).toHaveLength(2);
    const decline = new URL(links[1]!).hash.slice("#token=".length);
    expect(await decideSubscription("decline", decodeURIComponent(decline))).toBe("done");
    expect(await db.collection(appConfig.newsletter.collection).countDocuments({ email, recordType: "pending" })).toBe(0);
    expect(await requestSubscription(email, "bg", "contact")).toBe("accepted");
    expect(await runNewsletterOutboxOnce()).toBe(true);
    const second = drainNewsletterTestMailbox()[0].text.match(/https?:\/\/\S+/g) ?? [];
    const confirm = new URL(second[0]!).hash.slice("#token=".length);
    const unsubscribe = new URL(second[1]!).hash.slice("#token=".length);
    expect(await decideSubscription("confirm", decodeURIComponent(confirm))).toBe("done");
    expect(await decideSubscription("confirm", decodeURIComponent(confirm))).toBe("invalid");
    const approved = await db.collection(appConfig.newsletter.collection).findOne({ email, recordType: "subscription" });
    expect(approved?.status).toBe("approved");
    expect(await requestSubscription(email, "en", "footer")).toBe("accepted");
    expect(await runNewsletterOutboxOnce()).toBe(true);
    expect(drainNewsletterTestMailbox()[0].subject).toContain("WebCreativeTeam");
    expect(await requestSubscription(email, "en", "footer")).toBe("accepted");
    expect(await db.collection(appConfig.newsletter.collection).countDocuments({ recordType: "outbox" })).toBe(0);
    expect(await decideSubscription("decline", decodeURIComponent(unsubscribe))).toBe("done");
    const prior = await db.collection(appConfig.newsletter.collection).findOne({ email, recordType: "subscription" });
    expect(prior?.status).toBe("unsubscribed");
    expect(prior?.firstApprovedAt).toEqual(approved?.firstApprovedAt);
    expect(await requestSubscription(email, "en", "footer")).toBe("accepted");
    expect(await runNewsletterOutboxOnce()).toBe(true);
    const third = drainNewsletterTestMailbox()[0].text.match(/https?:\/\/\S+/g) ?? [];
    const declineAgain = new URL(third[1]!).hash.slice("#token=".length);
    expect(await decideSubscription("decline", decodeURIComponent(declineAgain))).toBe("done");
    expect(await db.collection(appConfig.newsletter.collection).findOne({ email, recordType: "subscription" })).toMatchObject({ status: "unsubscribed", firstApprovedAt: approved?.firstApprovedAt });
    expect(await db.collection(appConfig.newsletter.collection).countDocuments({ email, recordType: "pending" })).toBe(0);
    const previousClient = (await newsletterConnection()).client;
    await closeAuthConnection();
    expect((await newsletterConnection()).client).not.toBe(previousClient);
  });

  it("keeps status-mail unsubscribe links usable after 30 days and after another status mail", async () => {
    const email = `status-${randomBytes(5).toString("hex")}@example.test`;
    const { db } = await newsletterConnection();
    const records = db.collection(appConfig.newsletter.collection);
    expect(await requestSubscription(email, "en", "footer")).toBe("accepted");
    expect(await runNewsletterOutboxOnce()).toBe(true);
    const confirmation = drainNewsletterTestMailbox()[0].text;
    expect(confirmation).toContain("Confirm your subscription:\n");
    expect(confirmation).toContain("Decline:\n");
    expect(confirmation).not.toContain("Confirm by");
    const confirmLink = confirmation.match(/https?:\/\/\S+/g)?.[0];
    expect(confirmLink).toBeTruthy();
    const confirmToken = new URL(confirmLink!).hash.slice("#token=".length);
    expect(await decideSubscription("confirm", decodeURIComponent(confirmToken))).toBe("done");
    expect(await requestSubscription(email, "bg", "contact")).toBe("accepted");
    expect(await runNewsletterOutboxOnce()).toBe(true);
    const firstStatus = drainNewsletterTestMailbox()[0].text;
    expect(firstStatus).toContain("You're already subscribed");
    expect(firstStatus).not.toContain("within 30 days");
    const firstLink = firstStatus.match(/https?:\/\/\S+/g)?.[0];
    expect(firstLink).toBeTruthy();
    const firstToken = new URL(firstLink!).hash.slice("#token=".length);
    expect(await requestSubscription(email, "bg", "footer")).toBe("accepted");
    expect(await records.countDocuments({ recordType: "outbox", kind: "active-status" })).toBe(0);
    await records.updateOne({ email, recordType: "subscription" }, {
      $set: { statusNoticeAt: new Date(Date.now() - appConfig.newsletter.statusNoticeWaitMilliseconds - 60_000), "statusCancelTokens.0.expiresAt": new Date(Date.now() - 60_000) },
    });
    expect(await requestSubscription(email, "bg", "footer")).toBe("accepted");
    expect(await runNewsletterOutboxOnce()).toBe(true);
    const secondStatus = drainNewsletterTestMailbox()[0].text;
    const secondLink = secondStatus.match(/https?:\/\/\S+/g)?.[0];
    expect(secondLink).toBeTruthy();
    const secondToken = new URL(secondLink!).hash.slice("#token=".length);
    const record = await records.findOne({ email, recordType: "subscription" });
    expect(record?.statusCancelTokens).toHaveLength(2);
    expect(await decideSubscription("decline", decodeURIComponent(firstToken))).toBe("done");
    expect(await decideSubscription("decline", decodeURIComponent(secondToken))).toBe("invalid");
    expect(await records.findOne({ email, recordType: "subscription" })).toMatchObject({ status: "unsubscribed" });
  });

  it("delivers queued mail after rotating the shared master key", async () => {
    const email = normalizeNewsletterEmail("rotate@example.com");
    expect(await requestSubscription(email, "en", "footer")).toBe("accepted");
    vi.stubEnv("AUTH_OUTBOX_KEY", Buffer.alloc(32, 8).toString("base64"));
    vi.stubEnv("AUTH_OUTBOX_KEY_ID", "test-v2");
    vi.stubEnv("AUTH_OUTBOX_PREVIOUS_KEY", Buffer.alloc(32, 7).toString("base64"));
    vi.stubEnv("AUTH_OUTBOX_PREVIOUS_KEY_ID", "test-v1");
    expect(await runNewsletterOutboxOnce()).toBe(true);
    const delivered = drainNewsletterTestMailbox();
    expect(delivered).toHaveLength(1);
    expect(delivered[0].to).toBe(email);
  });

  it("reports CLI usage, queue health and invalid decisions without printing the operator arguments", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const invalid = randomBytes(10).toString("hex");
    try {
      expect(await runAuthOperatorCli([invalid])).toBe(2);
      expect(await runAuthOperatorCli(["mail-inspect", "newsletter"])).toBe(0);
      expect(info).toHaveBeenCalledWith("Mail queue", expect.objectContaining({ queue: "newsletter", oldestDueSeconds: expect.any(Number) }));
      expect(await runAuthOperatorCli(["mail-resolve", "auth", invalid])).toBe(1);
      expect(error).toHaveBeenCalledWith("Authentication mail-resolve failed", expect.objectContaining({ reason: "Invalid mail decision" }));
      expect(JSON.stringify([...error.mock.calls, ...info.mock.calls])).not.toContain(invalid);
    } finally { info.mockRestore(); error.mockRestore(); }
  });

  describe.each(["auth", "newsletter"] as const)("%s delivery safety", (queue) => {
    const run = queue === "auth" ? runOutboxOnce : runNewsletterOutboxOnce;
    const drain = queue === "auth" ? drainTestMailbox : drainNewsletterTestMailbox;
    async function fixture() {
      const { db } = await newsletterConnection();
      const email = randomBytes(10).toString("hex") + "@example.test";
      const { audit, outbox } = authCollections(db);
      const records = db.collection(appConfig.newsletter.collection);
      const jobs = db.collection(queue === "auth" ? outbox.collectionName : records.collectionName);
      const filter = queue === "auth" ? { kind: "auth" } : { recordType: "outbox" };
      expect(await jobs.countDocuments(filter)).toBe(0);
      drain();
      if (queue === "auth") await queueMail({ to: email, subject: "Notice", text: "Test" });
      else {
        // Keep this matrix independent of the shared hourly quotas exercised above.
        await records.deleteMany({ recordType: "limit" });
        expect(await requestSubscription(email, "en", "footer")).toBe("accepted");
      }
      const entry = await jobs.findOne(filter);
      if (!entry) throw new Error("Missing test job");
      const id = { _id: entry._id };
      return { db, audit, jobs, records, email, id, ownerId: entry.ownerId };
    }

    it("does not claim pending mail when stopped before or during the stale lease lookup", async () => {
      const { db, jobs, id } = await fixture();
      const controller = new AbortController();
      const checking = claimMail(db, queue, new Date(), controller.signal);
      controller.abort();
      expect(await checking).toBeNull();
      expect(await run(controller.signal)).toBe(false);
      expect(await jobs.findOne(id)).toMatchObject({ status: "pending", attempts: 0 });
      expect(drain()).toHaveLength(0);
      expect(await run()).toBe(true);
      expect(drain()).toHaveLength(1);
      expect(await jobs.findOne(id)).toBeNull();
    });

    it("reclaims only a pre-SMTP lease, fences the original worker and submits once", async () => {
      const { db, jobs, id } = await fixture();
      const previous = await claimMail(db, queue, new Date());
      if (!previous || previous === "isolated") throw new Error("Lease missing");
      await jobs.updateOne(id, { $set: { leaseUntil: new Date(0) } });
      const outcomes = await Promise.all([run(), run()]);
      expect(outcomes.filter(Boolean)).toHaveLength(1);
      expect(drain()).toHaveLength(1);
      expect(await jobs.findOne(id)).toBeNull();
      const stale: { to: string; subject: string; text: string }[] = [];
      await deliverMail(db, previous, async () => true, () => ({ to: "unused@example.test", subject: "", text: "" }), stale);
      expect(stale).toHaveLength(0);
    });

    it("leaves an expired job for TTL cleanup and discards a job without a valid owner", async () => {
      const { jobs, id, records, ownerId } = await fixture();
      await jobs.updateOne(id, { $set: { expiresAt: new Date(0) } });
      expect(await run()).toBe(false);
      await jobs.deleteOne(id);
      const next = await fixture();
      if (queue === "auth") await jobs.updateOne(next.id, { $set: { noticeUserId: new ObjectId() } });
      else {
        await records.deleteOne({ _id: ownerId });
        await records.updateOne({ _id: next.ownerId }, { $set: { recordType: "subscription", status: "unsubscribed" } });
        await jobs.updateOne(next.id, { $set: { kind: "active-status" } });
      }
      expect(await run()).toBe(true);
      expect(await jobs.findOne(next.id)).toBeNull();
      expect(drain()).toHaveLength(0);
    });

    it("isolates an abandoned sending attempt before a delayed worker can start SMTP", async () => {
      const { jobs, id, audit } = await fixture();
      const commit = ClientSession.prototype.commitTransaction;
      let beforeExpiry: string | undefined;
      const start = vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementationOnce(async function (this: ClientSession) {
        await commit.call(this);
        const job = await jobs.findOne(id);
        beforeExpiry = job?.status;
        await jobs.updateOne(id, { $set: { leaseUntil: new Date(0) } });
        await run();
      });
      try { await run(); } finally { start.mockRestore(); }
      expect(beforeExpiry).toBe("sending");
      const isolated = await jobs.findOne(id);
      expect(isolated?.status).toBe("uncertain");
      expect(await audit.findOne({ _id: isolated!.attemptId })).toMatchObject({ outcome: "unknown" });
      expect(await run()).toBe(false);
      expect(drain()).toHaveLength(0);
      await jobs.deleteOne(id);
    });

    it.each(["leased", "pending"])("isolates old %s attempts even after lease expiry", async (status) => {
      const { jobs, id } = await fixture();
      await jobs.updateOne(id, { $unset: { deliveryVersion: "" }, $set: { attempts: 1, status, leaseUntil: new Date(0) } });
      expect(await run()).toBe(true);
      expect(await run()).toBe(false);
      const isolated = await jobs.findOne(id);
      expect(isolated).toMatchObject({ status: "uncertain" });
      const decision = [queue, isolated!.attemptId.toHexString(), "rejected", randomBytes(32).toString("hex"), "sender-stopped"];
      expect(await runAuthOperator("mail-resolve", decision)).toBe("refused");
      await run();
      expect(await run()).toBe(false);
      expect(drain()).toHaveLength(0);
      await jobs.deleteOne(id);
    });

    it("bounds failures before SMTP without ever starting a delivery attempt", async () => {
      const { jobs, id } = await fixture();
      await jobs.updateOne(id, { $set: { encryptedPayload: "unreadable", attempts: appConfig.auth.outboxMaxAttempts - 2 } });
      await run();
      const waiting = await jobs.findOne(id);
      expect(waiting).toMatchObject({ status: "pending", attempts: appConfig.auth.outboxMaxAttempts - 1 });
      expect(waiting?.attemptId).toBeUndefined();
      await jobs.updateOne(id, { $set: { availableAt: new Date(0) } });
      await run();
      expect(await jobs.findOne(id)).toMatchObject({ status: "refused", attempts: appConfig.auth.outboxMaxAttempts });
      await run();
      expect(await run()).toBe(false);
      expect(drain()).toHaveLength(0);
      await jobs.deleteOne(id);
    });

    it.each(["start", "before-sent", "after-sent"])("never repeats a submission on lost commit acknowledgement at %s", async (point) => {
      const { jobs, id, records, ownerId } = await fixture();
      const original = ClientSession.prototype.commitTransaction;
      let commits = 0;
      const commit = vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementation(async function (this: ClientSession) {
        commits++;
        if (point === "before-sent" && commits === 2) await this.abortTransaction();
        else await original.call(this);
        if (commits === (point === "start" ? 1 : 2)) throw new Error("Lost write response");
      });
      try { expect(await run()).toBe(true); }
      finally { commit.mockRestore(); }
      expect(drain()).toHaveLength(point === "start" ? 0 : 1);
      const job = await jobs.findOne(id);
      expect(job?.status).toBe(point === "after-sent" ? "sent" : "uncertain");
      expect(job?.attemptId).toBeInstanceOf(ObjectId);
      await jobs.updateOne(id, { $set: { leaseUntil: new Date(0) } });
      if (point !== "after-sent") {
        const args = [queue, job!.attemptId.toHexString(), "accepted", randomBytes(32).toString("hex"), "sender-stopped"];
        await expect(runAuthOperator("mail-resolve", args.slice(0, -1))).rejects.toThrow("Invalid mail decision");
        await expect(runAuthOperator("mail-resolve", args)).resolves.toBe("sent");
        await expect(runAuthOperator("mail-resolve", args)).resolves.toBe("already-resolved");
      }
      await Promise.all([run(), run()]);
      expect(await jobs.findOne(id)).toBeNull();
      expect(drain()).toHaveLength(0);
      if (queue === "newsletter") expect(await records.findOne({ _id: ownerId })).toMatchObject({ acceptedCount: 1 });
    });

    it("preserves a minimal trace when an interrupted job is cancelled and cannot restore it", async () => {
      const { jobs, audit, id } = await fixture();
      const attemptId = new ObjectId();
      await jobs.updateOne(id, { $set: { status: "sending", attemptId, leaseUntil: new Date(0) } });
      await audit.insertOne({ _id: attemptId, kind: "mail-" + queue, at: new Date(), outcome: "unknown", expiresAt: new Date(Date.now() + 60_000) });
      expect(await run()).toBe(true);
      expect(await jobs.findOne(id)).toMatchObject({ status: "uncertain" });
      const report = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        await runAuthOperator("mail-inspect", [queue]);
        expect(report).toHaveBeenCalledWith("Mail attempt", expect.objectContaining({ attempt: attemptId.toHexString() }));
        expect(JSON.stringify(report.mock.calls)).not.toMatch(/@|encryptedPayload|recipientHash|ownerId/);
      } finally { report.mockRestore(); }
      await jobs.deleteOne(id);
      await expect(runAuthOperator("mail-resolve", [queue, attemptId.toHexString(), "rejected", randomBytes(32).toString("hex"), "sender-stopped"])).rejects.toThrow("Mail attempt unavailable");
      expect(await run()).toBe(false);
      expect(drain()).toHaveLength(0);
      expect(Object.keys((await audit.findOne({ _id: attemptId }))!).sort()).toEqual(["_id", "at", "expiresAt", "kind", "outcome"]);
    });

    const setupFailures = {
      refused: { code: "ESOCKET", command: "CONN", originalCode: "ECONNREFUSED" },
      connect: { code: "ETIMEDOUT", command: "CONN", timeoutType: "CONNECT_TIMEOUT" },
      greeting: { code: "EPROTOCOL", command: "CONN", responseCode: 421 },
      tls: { code: "ETLS", command: "STARTTLS" },
      login: { code: "EAUTH", command: "AUTH PLAIN", responseCode: 535 },
    };
    it.each([...Object.keys(setupFailures), "temporary", "exhausted", "permanent", "unknown", "socket", "ECONNECTION", "ETIMEDOUT", "late", "renewal", "cancel", "shutdown"])("handles %s SMTP results without unsafe retries", async (kind) => {
      const { jobs, id, email, audit, ownerId } = await fixture();
      if (kind === "exhausted") await jobs.updateOne(id, { $set: { attempts: appConfig.auth.outboxMaxAttempts - 1 } });
      const intervals = vi.spyOn(globalThis, "setInterval");
      const close = vi.fn();
      let interrupted: ObjectId | undefined;
      const release = Promise.withResolvers<void>();
      const send = vi.fn(async () => {
        if (kind === "shutdown") {
          await release.promise;
          return { accepted: [email], rejected: [] };
        }
        if (kind in setupFailures) throw setupFailures[kind as keyof typeof setupFailures];
        if (kind === "ECONNECTION" || kind === "ETIMEDOUT") throw { code: kind, command: "CONN" };
        if (kind === "socket") throw { code: "ETIMEDOUT", command: "CONN", timeoutType: "SOCKET_TIMEOUT" };
        if (kind === "renewal" || kind === "cancel") {
          const current = await jobs.findOne(id);
          interrupted = current?.attemptId;
          if (kind === "cancel") {
            if (queue === "auth") await jobs.deleteMany({ recipientHash: current!.recipientHash });
            else await jobs.deleteMany({ recordType: "outbox", ownerId });
          } else await jobs.updateOne(id, { $set: { leaseUntil: new Date(0) } });
          const renew = intervals.mock.calls.find(([, ms]) => ms === Math.min(60_000, appConfig.auth.outboxLeaseSeconds * 1000 / 3))?.[0];
          if (typeof renew === "function") renew();
          return { accepted: [email], rejected: [] };
        }
        if (kind === "late") {
          await jobs.updateOne(id, { $set: { leaseUntil: new Date(0) } });
          await run();
          return { accepted: [email], rejected: [] };
        }
        if (kind === "unknown") throw Object.assign(new Error("Connection lost"), { code: "ECONNRESET" });
        throw Object.assign(new Error("Refused"), { command: "RCPT TO", responseCode: kind === "permanent" ? 550 : 450 });
      });
      const transport = vi.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: send, close } as unknown as ReturnType<typeof nodemailer.createTransport>);
      vi.stubEnv("AUTH_MAIL_TRANSPORT", "");
      vi.stubEnv("AUTH_SMTP_HOST", new URL(testOrigin).hostname);
      vi.stubEnv("AUTH_SMTP_PORT", String(appConfig.testPort));
      vi.stubEnv("AUTH_SMTP_USER", email);
      vi.stubEnv("AUTH_SMTP_PASSWORD", randomBytes(16).toString("hex"));
      vi.stubEnv("AUTH_SMTP_FROM", email);
      try {
        if (kind === "shutdown") {
          const stop = queue === "auth" ? startOutboxWorker() : startNewsletterWorker();
          try {
            const tick = intervals.mock.calls.at(-1)?.[0];
            if (typeof tick !== "function") throw new Error("Missing mail timer");
            tick();
            await vi.waitFor(() => expect(send).toHaveBeenCalledOnce(), { timeout: 5000 });
            const stopped = stop();
            expect(stopped).toBeInstanceOf(Promise);
            expect(await jobs.findOne(id)).toMatchObject({ status: "sending" });
            release.resolve();
            await stopped;
            expect(await jobs.findOne(id)).toBeNull();
            expect(close).toHaveBeenCalledOnce();
            expect(await run()).toBe(false);
            expect(send).toHaveBeenCalledOnce();
          } finally {
            release.resolve();
            await stop();
          }
          return;
        }
        await run();
        expect(send).toHaveBeenCalledTimes(1);
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ messageId: expect.any(String) }));
        expect(await run()).toBe(false);
        const job = await jobs.findOne(id);
        if (kind === "renewal" || kind === "cancel") {
          expect(close).toHaveBeenCalledTimes(2);
          expect(interrupted).toBeInstanceOf(ObjectId);
          expect(await audit.findOne({ _id: interrupted })).toMatchObject({ outcome: "unknown" });
          if (kind === "cancel") expect(job).toBeNull();
          else expect(job?.status).toBe("uncertain");
          await jobs.deleteOne(id);
          return;
        }
        if (kind === "temporary" || kind in setupFailures) {
          expect(job?.status).toBe("pending");
          expect(job?.attemptId).toBeUndefined();
          await jobs.updateOne(id, { $set: { availableAt: new Date(0) } });
        } else if (kind === "permanent" || kind === "exhausted") {
          if (queue === "auth") expect(job?.status).toBe("failed");
          else expect(job).toBeNull();
          await jobs.deleteOne(id);
          return;
        } else {
          expect(job?.status).toBe("uncertain");
          const args = [queue, job!.attemptId.toHexString(), "rejected", randomBytes(32).toString("hex"), "sender-stopped"];
          if (kind === "unknown") await expect(runAuthOperator("mail-resolve", args)).rejects.toThrow("Mail attempt unavailable");
          await jobs.updateOne(id, { $set: { leaseUntil: new Date(0) } });
          expect(await run()).toBe(false);
          expect(await runAuthOperator("mail-resolve", args)).toBe("pending");
          expect(await runAuthOperator("mail-resolve", args)).toBe("already-resolved");
        }
        send.mockResolvedValueOnce({ accepted: [email], rejected: [] });
        await run();
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[0]).not.toEqual(send.mock.calls[1]);
        expect(await jobs.findOne(id)).toBeNull();
      } finally {
        intervals.mockRestore();
        transport.mockRestore();
        vi.stubEnv("AUTH_MAIL_TRANSPORT", "test");
      }
    });
  });

  describe("public HTTP routes", () => {
    let app: ReturnType<typeof createApp>;
    let isolated: string;
    const blockExternalFetch = () => vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("External requests disabled"));
    let verify: ReturnType<typeof blockExternalFetch>;
    let connection: typeof import("../../server/auth/db.js") | undefined;
    let service: typeof import("../../server/newsletter/service.js");
    beforeEach(async () => {
      await closeAuthConnection();
      isolated = "wct_2026_newsletter_test_" + randomBytes(8).toString("hex");
      vi.stubEnv("AUTH_DB_NAME", isolated);
      verify = blockExternalFetch();
      connection = undefined;
      vi.resetModules();
      connection = await import("../../server/auth/db.js");
      const operator = await import("../../server/auth/operator.js");
      service = await import("../../server/newsletter/service.js");
      const { createApp: freshApp } = await import("../../server/app.js");
      const { db } = await connection.authConnection();
      if (db.databaseName !== isolated) throw new Error("Unexpected newsletter database");
      await operator.runAuthOperator("prepare");
      expect((await service.newsletterConnection()).db.databaseName).toBe(isolated);
      app = freshApp((_req, res) => { res.status(404).end(); }, () => true);
    });
    afterEach(async () => {
      try {
        service?.drainNewsletterTestMailbox();
        if (!connection) return;
        const { db } = await connection.authConnection();
        if (!isolated || db.databaseName !== isolated) throw new Error("Unexpected newsletter database");
        await db.dropDatabase();
      } finally {
        try { await connection?.closeAuthConnection(); }
        finally {
          vi.stubEnv("AUTH_DB_NAME", databaseName);
          verify?.mockRestore();
          connection = undefined;
        }
      }
    });
    const api = appConfig.paths.newsletterApi;
    const post = (path: string) => request(app).post(api + path).set("Origin", testOrigin);
    const consent = { locale: "bg", consentNews: true, consentPrivacy: true, captchaToken: "test-token" };
    // Deliver queued mail and return the links of the letter sent to this address.
    async function mailedLinks(email: string) {
      for (let i = 0; i < 10 && await service.runNewsletterOutboxOnce(); i++) { /* bounded test deliveries */ }
      const letter = service.drainNewsletterTestMailbox().findLast((mail) => mail.to === email);
      if (!letter) throw new Error("Expected newsletter delivery");
      return (letter.text.match(/https?:\/\/\S+/g) ?? []).map((link) => decodeURIComponent(new URL(link).hash.slice("#token=".length)));
    }

    it("refuses wrong content types, malformed bodies and unknown operations before any work", async () => {
      await post("/request").set("Content-Type", "text/plain").send("email=a@example.com").expect(415);
      await post("/request").send([{ email: "a@example.com" }]).expect(400, { error: "Invalid form data" });
      await post("/request").set("Content-Type", "application/json").send("{").expect(400, { error: "Invalid form data" });
      await post("/request").send({ email: "x".repeat(9 * 1024) }).expect(413, { error: "Invalid form data" });
      await post("/unknown").send({ email: "a@example.com", locale: "bg" }).expect(404);
      await post("/request").send({ ...consent, email: "a@example.com", locale: "xx" }).expect(400, { error: "Invalid form data" });
      await post("/request").send({ ...consent, email: "not an email" }).expect(400, { error: "Invalid form data" });
      await post("/decision").send({ action: "delete", token: "x" }).expect(400, { error: "Invalid decision" });
      await post("/request").set("Sec-Fetch-Site", "cross-site").send({ ...consent, email: "a@example.com" }).expect(403);
    });

    it("subscribes only after a valid CAPTCHA and confirms by the mailed link", async () => {
      const email = `http-${randomBytes(4).toString("hex")}@example.com`;
      try {
        // Without a configured CAPTCHA no subscription can be requested.
        vi.stubEnv("CAPTCHA_SITE_KEY", "");
        await post("/request").send({ ...consent, email }).expect(503, { error: "Service unavailable" });
        vi.stubEnv("CAPTCHA_SITE_KEY", "public-test-key");
        vi.stubEnv("CAPTCHA_SECRET_SITE_KEY", "private-test-key");
        await post("/request").send({ ...consent, email, captchaToken: "with space" }).expect(400, { error: "captcha" });
        expect(verify).not.toHaveBeenCalled();
        verify.mockResolvedValueOnce(Response.json({ success: false }));
        await post("/request").send({ ...consent, email }).expect(400, { error: "captcha" });
        verify.mockRejectedValueOnce(new Error("offline"));
        await post("/request").send({ ...consent, email }).expect(503, { error: "Service unavailable" });
        expect(verify).toHaveBeenCalledTimes(2);
        const { db } = await service.newsletterConnection();
        const records = db.collection(appConfig.newsletter.collection);
        expect(await records.countDocuments({ email: normalizeNewsletterEmail(email) })).toBe(0);
        verify.mockImplementation(async () => Response.json({ success: true, hostname: new URL(testOrigin).hostname }));
        await post("/request").send({ ...consent, email }).expect(202, { result: "check-email" });
        await post("/resend").send({ email, locale: "bg", captchaToken: "test-token" }).expect(202);
        const [confirm] = await mailedLinks(normalizeNewsletterEmail(email));
        await post("/decision").send({ action: "confirm", token: confirm }).expect(200, { result: "done" });
        await post("/decision").send({ action: "confirm", token: confirm }).expect(400, { result: "invalid" });
        expect(await records.findOne({ email: normalizeNewsletterEmail(email), recordType: "subscription" })).toMatchObject({ status: "approved" });
      } finally {
        vi.stubEnv("CAPTCHA_SITE_KEY", "");
        vi.stubEnv("CAPTCHA_SECRET_SITE_KEY", "");
        service.drainNewsletterTestMailbox();
      }
    });

    it("fails closed without the mail encryption key", async () => {
      const email = normalizeNewsletterEmail(`nokey-${randomBytes(4).toString("hex")}@example.com`);
      vi.stubEnv("AUTH_OUTBOX_KEY", "");
      try {
        expect(await service.reserveNewsletterIp("198.51.100.7")).toBe("unavailable");
        expect(await service.requestSubscription(email, "bg", "footer")).toBe("unavailable");
      } finally { vi.stubEnv("AUTH_OUTBOX_KEY", Buffer.alloc(32, 7).toString("base64")); }
      const { db } = await service.newsletterConnection();
      expect(await db.collection(appConfig.newsletter.collection).countDocuments({ email })).toBe(0);
    });

    it("re-approves an unsubscribed address and keeps its first approval date", async () => {
      const email = normalizeNewsletterEmail(`again-${randomBytes(4).toString("hex")}@example.com`);
      const { db } = await service.newsletterConnection();
      const records = db.collection(appConfig.newsletter.collection);
      expect(await service.requestSubscription(email, "en", "footer")).toBe("accepted");
      const [confirm, unsubscribe] = await mailedLinks(email);
      expect(await service.decideSubscription("confirm", confirm)).toBe("done");
      const approved = await records.findOne({ email, recordType: "subscription" });
      expect(await service.decideSubscription("decline", unsubscribe)).toBe("done");
      expect(await service.requestSubscription(email, "en", "footer")).toBe("accepted");
      const [again] = await mailedLinks(email);
      expect(await service.decideSubscription("confirm", again)).toBe("done");
      expect(await records.findOne({ email, recordType: "subscription" })).toMatchObject({ status: "approved", firstApprovedAt: approved?.firstApprovedAt });
      expect(await records.countDocuments({ email, recordType: "subscription" })).toBe(1);
    });

    it("queues nothing past the hourly request cap and defers mail past the hourly SMTP cap", async () => {
      const { db } = await service.newsletterConnection();
      const records = db.collection<{ _id: string | ObjectId; ownerId?: ObjectId; email?: string; recordType?: string; status?: string; availableAt?: Date }>(appConfig.newsletter.collection);
      const full = (id: string) => records.updateOne({ _id: id }, { $set: { recordType: "limit", count: appConfig.newsletter.globalHourlyLimit, expiresAt: new Date(Date.now() + 60 * 60 * 1000) } }, { upsert: true });
      const email = normalizeNewsletterEmail(`capped-${randomBytes(4).toString("hex")}@example.com`);
      try {
        await full("global-hour");
        expect(await service.requestSubscription(email, "bg", "footer")).toBe("limited");
        expect(await records.countDocuments({ email })).toBe(0);
        await records.deleteOne({ _id: "global-hour" });
        expect(await service.requestSubscription(email, "bg", "footer")).toBe("accepted");
        await full("smtp-hour");
        expect(await service.runNewsletterOutboxOnce()).toBe(true);
        expect(service.drainNewsletterTestMailbox()).toHaveLength(0);
        const pending = await records.findOne({ recordType: "pending", email });
        if (!pending || !(pending._id instanceof ObjectId)) throw new Error("Missing pending subscription");
        const deferred = await records.findOne({ recordType: "outbox", ownerId: pending._id });
        expect(deferred?.status).toBe("pending");
        expect(deferred!.availableAt!.getTime()).toBeGreaterThan(Date.now());
        await records.deleteOne({ _id: "smtp-hour" });
        await records.updateOne({ _id: deferred!._id, recordType: "outbox", ownerId: pending._id }, { $set: { availableAt: new Date(0) } });
        expect(await service.runNewsletterOutboxOnce()).toBe(true);
        expect(service.drainNewsletterTestMailbox()).toHaveLength(1);
      } finally {
        await records.deleteMany({ _id: { $in: ["global-hour", "smtp-hour"] } });
      }
    });
  });
});
