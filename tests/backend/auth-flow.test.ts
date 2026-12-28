import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import nodemailer from "nodemailer";
import request from "supertest";
import { appConfig } from "../../lib/config.js";
import { createApp } from "../../server/app.js";
import { authCookieConfig } from "../../server/auth/config.js";
import { authCollections, authConnection, closeAuthConnection, createAuthIndexes, ensureAdminControl, prepareOperations, transitionAdminStatus } from "../../server/auth/db.js";
import { bootstrapOwner, requestPasswordReset } from "../../server/auth/service.js";
import { recoverOwner } from "../../server/auth/service.js";
import { ClientSession, MongoClient, ObjectId } from "mongodb";
import { drainTestMailbox, queueMail, runOutboxOnce } from "../../server/auth/outbox.js";
import { createSession, csrfToken, operationDeadline, randomToken, tokenHash } from "../../server/auth/security.js";
import { runAuthOperator, runAuthOperatorCli } from "../../server/auth/operator.js";
import { hashPassword } from "../../server/auth/password.js";

const integration = process.env.AUTH_TEST_MONGODB_URI ? describe : describe.skip;

integration("administrator invitation, sign in, and sign out", () => {
  const app = createApp((_req, res) => { res.status(404).end(); }, () => true);
  const origin = "http://localhost:3000";
  let databaseName: string;
  function key(at = Date.now()) { return `v1.${Math.floor(at / 1000)}.${randomUUID()}`; }
  function publicHeaders() { return { "Idempotency-Key": key(), "X-WCT-Request-Context": randomUUID() }; }
  function resetAttempt() { return { key: key(), context: randomUUID(), ip: appConfig.testHost }; }
  const observedCommands = new Set<string>();
  const unboundedCommands = new Set<string>();
  const activeKey = randomBytes(32).toString("base64");

  async function nextLink(path?: string) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!await runOutboxOnce()) break;
      const link = drainTestMailbox().map((mail) => mail.text.match(/https?:\/\/\S+/)?.[0]).find((value) => value && (!path || new URL(value).pathname === path));
      if (link) return link;
    }
    throw new Error("No test mail link");
  }

  async function reauthorize(cookie: string, password: string) {
    const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    const result = await request(app).post("/api/auth/reauth").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ currentPassword: password }).expect(200);
    return { cookie: result.headers["set-cookie"][0].split(";")[0] as string, csrf: result.body.csrf as string };
  }

  beforeAll(async () => {
    databaseName = `wct_auth_flow_${randomBytes(6).toString("hex")}`;
    const target = new URL(process.env.AUTH_TEST_MONGODB_URI!);
    target.searchParams.set("monitorCommands", "true");
    process.env.AUTH_MONGODB_URI = target.href;
    process.env.AUTH_DB_NAME = databaseName;
    process.env.AUTH_OUTBOX_KEY = randomBytes(32).toString("base64");
    process.env.AUTH_MAIL_TRANSPORT = "test";
    process.env.SITE_URL = origin;
    const { db, client } = await authConnection();
    client.on("commandStarted", ({ commandName, command }) => {
      if (command.autocommit !== false || ["commitTransaction", "abortTransaction", "getMore", "killCursors"].includes(commandName)) return;
      observedCommands.add(commandName);
      if (!Number.isInteger(command.maxTimeMS) || command.maxTimeMS <= 0 || command.maxTimeMS > appConfig.database.transactionBudgetMS) {
        unboundedCommands.add(commandName);
      }
    });
    await createAuthIndexes(db);
    await ensureAdminControl(db);
    vi.stubEnv("AUTH_OPERATION_KEY", activeKey);
    vi.stubEnv("AUTH_OPERATION_KEY_ID", "test-current");
    await prepareOperations(db);
  });

  beforeEach(async () => {
    vi.stubEnv("AUTH_OPERATION_KEY", activeKey);
    vi.stubEnv("AUTH_OPERATION_KEY_ID", "test-current");
    // The scenario suite shares profiles but each test has its own rate window.
    await authCollections((await authConnection()).db).limits.deleteMany({});
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (databaseName) {
      const { db } = await authConnection();
      await db.dropDatabase();
      await closeAuthConnection();
    }
    delete process.env.AUTH_MONGODB_URI;
    delete process.env.AUTH_DB_NAME;
    delete process.env.AUTH_OUTBOX_KEY;
    delete process.env.AUTH_MAIL_TRANSPORT;
    delete process.env.SITE_URL;
    expect([...observedCommands]).toEqual(expect.arrayContaining(["find", "insert", "update", "delete"]));
    expect([...unboundedCommands]).toEqual([]);
  });

  it.each(["aborted", "committed", "late success"] as const)(
    "keeps login single-shot across a %s transaction outcome",
    async (outcome) => {
      const { db, client } = await authConnection();
      const observer = new MongoClient(process.env.AUTH_TEST_MONGODB_URI!);
      const { users, sessions } = authCollections(observer.db(databaseName));
      const id = new ObjectId(), now = new Date();
      const email = randomBytes(10).toString("hex") + "@example.test";
      const password = randomBytes(24).toString("base64");
      const original = ClientSession.prototype.commitTransaction;
      const commit = vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementation(async function (this: ClientSession) {
        if (outcome === "aborted") await this.abortTransaction();
        else {
          if (outcome === "late success") await new Promise((resolve) => setTimeout(resolve, appConfig.database.transactionBudgetMS + 50));
          expect(this.hasEnded).toBe(false);
          await original.call(this);
          if (outcome === "late success") return;
        }
        throw new Error("No definitive outcome available to the route");
      });
      const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        expect(client.options).toMatchObject({
          serverSelectionTimeoutMS: appConfig.database.serverSelectionTimeoutMS,
          connectTimeoutMS: appConfig.database.connectTimeoutMS,
          waitQueueTimeoutMS: appConfig.database.waitQueueTimeoutMS,
          socketTimeoutMS: appConfig.database.socketTimeoutMS,
        });
        await authCollections(db).users.insertOne({
          _id: id, email, passwordHash: await hashPassword(password), username: "Timing",
          status: "active", authGeneration: 0, createdAt: now, updatedAt: now,
        });
        const response = await request(app).post(appConfig.paths.authApi + "/login").set(publicHeaders()).set("Origin", origin).send({ email, password });
        expect(commit).toHaveBeenCalledTimes(1);
        if (outcome === "late success") {
          expect(response.status).toBe(200);
          expect(Boolean(response.headers["set-cookie"])).toBe(true);
          expect(warning).toHaveBeenCalledWith("Database transaction exceeded application budget", expect.objectContaining({ stage: "commit" }));
        } else {
          expect(response.status).toBe(outcome === "committed" ? 409 : 503);
          expect(response.body).toEqual({ error: "Operation unavailable" });
          expect(Boolean(response.headers["set-cookie"])).toBe(false);
        }
        expect(await sessions.countDocuments({ userId: id })).toBe(outcome === "aborted" ? 0 : 1);
      } finally {
        commit.mockRestore();
        warning.mockRestore();
        await sessions.deleteMany({ userId: id });
        await users.deleteOne({ _id: id });
        await observer.close();
      }
    }, appConfig.database.transactionBudgetMS + 15000,
  );

  it("keeps a public status anonymous without a cookie", async () => {
    const response = await request(app).get("/api/auth/status").expect(200);
    expect(response.body).toEqual({ authenticated: false });
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers.vary).toBe("Cookie");
  });

  it("creates one owner via a private invitation and invalidates the session on logout", async () => {
    await bootstrapOwner("owner@example.test", key());
    await expect(bootstrapOwner("other@example.test", key())).rejects.toThrow();
    const raw = new URL(await nextLink()).hash.slice("#token=".length);
    const password = "correct horse battery staple";
    await request(app).post("/api/auth/token/check").set("Origin", origin).send({ kind: "bootstrap", token: raw }).expect(200, { valid: true, email: "owner@example.test" });
    await request(app).post("/api/auth/invite/accept").set("Origin", origin).send({ token: raw, username: "Owner", password }).expect(200);
    await request(app).post("/api/auth/invite/accept").set("Origin", origin).send({ token: raw, username: "Owner", password }).expect(400);
    await expect(bootstrapOwner("owner@example.test", key())).rejects.toThrow();
    await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", "http://evil.test").send({ email: "owner@example.test", password }).expect(403);
    const signedIn = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password }).expect(200);
    const cookie = signedIn.headers["set-cookie"]?.[0]?.split(";")[0];
    expect(cookie).toMatch(/^wct_admin_dev=/);
    const status = await request(app).get("/api/auth/status").set("Cookie", cookie).expect(200);
    expect(status.body).toMatchObject({ authenticated: true, username: "Owner" });
    await request(app).post("/api/auth/logout").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", status.body.logoutCsrf).expect(200);
    await request(app).get("/api/auth/status").set("Cookie", cookie).expect(200, { authenticated: false });
  });

  it("changes a display name without a password but still requires CSRF and valid input", async () => {
    const password = "correct horse battery staple";
    const login = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password }).expect(200);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    await request(app).post("/api/auth/username").set("Origin", origin).set("Cookie", cookie).send({ username: "Owner Two" }).expect(403);
    await request(app).post("/api/auth/username").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ username: "" }).expect(400);
    await request(app).post("/api/auth/email/change").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ email: "owner-new@example.test" }).expect(400);
    await request(app).post("/api/auth/password/change").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ newPassword: "a different secure password" }).expect(400);
    const changed = await request(app).post("/api/auth/username").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ username: "Owner Two" }).expect(200);
    expect(changed.body.username).toBe("Owner Two");
    expect((await request(app).get("/api/auth/status").set("Cookie", cookie).expect(200)).body.username).toBe("Owner Two");
  });

  it("rotates only the current session for a five-minute confirmation without extending its expiry", async () => {
    const password = "correct horse battery staple";
    const login = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password }).expect(200);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    const { db } = await authConnection();
    const before = await authCollections(db).sessions.findOne({ _id: tokenHash(cookie.split("=")[1]) });
    const secondLogin = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password }).expect(200);
    const secondCookie = secondLogin.headers["set-cookie"][0].split(";")[0];
    await request(app).post("/api/auth/username").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ username: "Owner updated" }).expect(200);
    await request(app).post("/api/auth/sessions/revoke").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ id: "a".repeat(64), currentPassword: password }).expect(428);
    const authorized = await reauthorize(cookie, password);
    await request(app).get("/api/auth/me").set("Cookie", cookie).expect(401);
    const oldStatus = await request(app).get("/api/auth/status").set("Cookie", cookie).expect(200, { authenticated: false });
    expect(oldStatus.headers["set-cookie"]).toBeUndefined();
    await request(app).get("/api/auth/me").set("Cookie", authorized.cookie).expect(200);
    await request(app).get("/api/auth/me").set("Cookie", secondCookie).expect(200);
    const session = await authCollections(db).sessions.findOne({ _id: tokenHash(authorized.cookie.split("=")[1]) });
    expect(session?.reauthUntil?.getTime()).toBeLessThanOrEqual(Date.now() + appConfig.auth.reauthSeconds * 1000);
    expect(session?.createdAt).toEqual(before?.createdAt);
    expect(session?.absoluteExpiresAt).toEqual(before?.absoluteExpiresAt);
    await request(app).post("/api/auth/sessions/revoke").set("Origin", origin).set("Cookie", authorized.cookie).set("x-csrf-token", authorized.csrf).send({ id: "a".repeat(64) }).expect(200);
    await authCollections(db).sessions.updateOne({ _id: session!._id }, { $set: { reauthUntil: new Date(Date.now() - 1) } });
    await request(app).post("/api/auth/sessions/revoke").set("Origin", origin).set("Cookie", authorized.cookie).set("x-csrf-token", authorized.csrf).send({ id: "a".repeat(64) }).expect(428);
  });

  it("allows only one concurrent reauthorization and keeps background reads from extending idle time", async () => {
    const password = "correct horse battery staple";
    const login = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password }).expect(200);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    const attempts = await Promise.all([1, 2].map(() => request(app).post("/api/auth/reauth").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ currentPassword: password })));
    const successful = attempts.filter((result) => result.status === 200);
    expect(successful).toHaveLength(1);
    expect(attempts.filter((result) => result.status !== 200).every((result) => [401, 409].includes(result.status))).toBe(true);
    await request(app).get("/api/auth/me").set("Cookie", cookie).expect(401);
    const rotatedCookie = successful[0].headers["set-cookie"][0].split(";")[0];
    const { db } = await authConnection();
    const sessions = authCollections(db).sessions;
    const sessionId = tokenHash(rotatedCookie.split("=")[1]);
    await sessions.updateOne({ _id: sessionId }, { $set: {
      lastSeenAt: new Date(Date.now() - (appConfig.auth.activityWriteSeconds + 60) * 1000),
      idleExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    } });
    const before = await sessions.findOne({ _id: sessionId });
    await request(app).get("/api/auth/administrators").set("Cookie", rotatedCookie).expect(200);
    const after = await sessions.findOne({ _id: before!._id });
    expect(after?.lastSeenAt).toEqual(before?.lastSeenAt);
    expect(after?.idleExpiresAt).toEqual(before?.idleExpiresAt);
    expect(after?.reauthUntil).toEqual(before?.reauthUntil);
    await request(app).get("/api/auth/sessions").set("Cookie", rotatedCookie).expect(200);
    const touched = await sessions.findOne({ _id: sessionId });
    expect(touched!.lastSeenAt.getTime()).toBeGreaterThan(before!.lastSeenAt.getTime());
    expect(touched!.idleExpiresAt.getTime()).toBeGreaterThan(before!.idleExpiresAt.getTime());
    expect(touched?.reauthUntil).toEqual(before?.reauthUntil);
  });

  it("ends the rotated current session after the confirmation dialog flow", async () => {
    const password = "correct horse battery staple";
    const login = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password }).expect(200);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    await request(app).post("/api/auth/sessions/revoke").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", me.body.csrf).send({ id: "current" }).expect(428);
    const authorized = await reauthorize(cookie, password);
    await request(app).post("/api/auth/sessions/revoke").set("Origin", origin).set("Cookie", authorized.cookie).set("x-csrf-token", authorized.csrf).send({ id: "current" }).expect(200);
    await request(app).get("/api/auth/me").set("Cookie", authorized.cookie).expect(401);
  });

  it("rejects legacy two-day sessions and hides expired devices", async () => {
    const { db } = await authConnection();
    const { users, sessions } = authCollections(db);
    const owner = await users.findOne({ email: "owner@example.test" });
    expect(owner).toBeTruthy();
    const now = new Date();
    const day = 24 * 60 * 60 * 1000;
    const [currentRaw, legacyRaw, idleRaw, nearCapRaw] = await Promise.all([
      createSession(owner!._id, owner!.authGeneration, "current"),
      createSession(owner!._id, owner!.authGeneration, "legacy"),
      createSession(owner!._id, owner!.authGeneration, "idle"),
      createSession(owner!._id, owner!.authGeneration, "near cap"),
    ]);
    const cookie = (raw: string) => `${authCookieConfig({ NODE_ENV: "development" }).name}=${raw}`;
    await sessions.updateOne({ _id: tokenHash(legacyRaw) }, { $set: {
      createdAt: new Date(now.getTime() - 3 * day),
      absoluteExpiresAt: new Date(now.getTime() + 11 * day),
      idleExpiresAt: new Date(now.getTime() + day),
    } });
    await sessions.updateOne({ _id: tokenHash(idleRaw) }, { $set: { idleExpiresAt: new Date(now.getTime() - 1000) } });
    const nearCapCreatedAt = new Date(now.getTime() - 47 * 60 * 60 * 1000);
    await sessions.updateOne({ _id: tokenHash(nearCapRaw) }, { $set: {
      createdAt: nearCapCreatedAt,
      lastSeenAt: new Date(now.getTime() - 6 * 60 * 1000),
      absoluteExpiresAt: new Date(now.getTime() + 11 * day),
      idleExpiresAt: new Date(now.getTime() + 6 * 60 * 60 * 1000),
    } });
    const expired = await request(app).get("/api/auth/status").set("Cookie", cookie(legacyRaw)).expect(200);
    expect(expired.body).toEqual({ authenticated: false });
    await request(app).get("/api/auth/me").set("Cookie", cookie(legacyRaw)).expect(401);
    await request(app).get("/api/auth/me").set("Cookie", cookie(nearCapRaw)).expect(200);
    const refreshed = await sessions.findOne({ _id: tokenHash(nearCapRaw) });
    expect(refreshed?.idleExpiresAt.getTime()).toBe(nearCapCreatedAt.getTime() + appConfig.auth.absoluteSeconds * 1000);
    const listing = await request(app).get("/api/auth/sessions").set("Cookie", cookie(currentRaw)).expect(200);
    const ids = listing.body.sessions.map((item: { id: string }) => item.id);
    expect(ids).toContain(tokenHash(currentRaw));
    expect(ids).not.toContain(tokenHash(legacyRaw));
    expect(ids).not.toContain(tokenHash(idleRaw));
  });

  it("keeps equal administrators independent and revokes invitations from a disabled inviter", async () => {
    const password = "correct horse battery staple";
    const ownerLogin = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password }).expect(200);
    const ownerCookie = ownerLogin.headers["set-cookie"][0].split(";")[0];
    const ownerMe = await request(app).get("/api/auth/me").set("Cookie", ownerCookie).expect(200);
    await request(app).post("/api/auth/invite").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", ownerCookie).set("x-csrf-token", ownerMe.body.csrf).send({ email: "partner@example.test", currentPassword: password }).expect(428);
    const ownerAuth = await reauthorize(ownerCookie, password);
    await request(app).post("/api/auth/invite").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", ownerAuth.cookie).set("x-csrf-token", ownerAuth.csrf).send({ email: "partner@example.test" }).expect(200);
    const queued = await request(app).get("/api/auth/administrators").set("Cookie", ownerAuth.cookie).expect(200);
    expect(queued.body.invitations.find((item: { email: string }) => item.email === "partner@example.test")?.mailState).toBe("queued");
    const partnerLink = await nextLink();
    const delivered = await request(app).get("/api/auth/administrators").set("Cookie", ownerAuth.cookie).expect(200);
    expect(delivered.body.invitations.find((item: { email: string }) => item.email === "partner@example.test")?.mailState).toBe("accepted");
    expect(JSON.stringify(delivered.body)).not.toContain(new URL(partnerLink).hash.slice(7));
    expect(JSON.stringify(delivered.body)).not.toContain("encryptedPayload");
    await request(app).post("/api/auth/invite/accept").set("Origin", origin).send({ token: new URL(partnerLink).hash.slice(7), username: "Partner", password }).expect(200);
    const partnerLogin = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "partner@example.test", password }).expect(200);
    const partnerCookie = partnerLogin.headers["set-cookie"][0].split(";")[0];
    const partnerMe = await request(app).get("/api/auth/me").set("Cookie", partnerCookie).expect(200);
    await request(app).post("/api/auth/invite").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", ownerAuth.cookie).set("x-csrf-token", ownerAuth.csrf).send({ email: "stale@example.test" }).expect(200);
    const staleLink = await nextLink();
    const partnerAuth = await reauthorize(partnerCookie, password);
    await request(app).post("/api/auth/administrators/disable").set("Origin", origin).set("Cookie", partnerAuth.cookie).set("x-csrf-token", partnerAuth.csrf).send({ id: ownerMe.body.id }).expect(200);
    await request(app).post("/api/auth/invite/accept").set("Origin", origin).send({ token: new URL(staleLink).hash.slice(7), username: "Stale", password }).expect(400);
    await request(app).get("/api/auth/me").set("Cookie", ownerCookie).expect(401);
    await request(app).get("/api/auth/me").set("Cookie", partnerAuth.cookie).expect(200);
    await request(app).post("/api/auth/administrators/disable").set("Origin", origin).set("Cookie", partnerAuth.cookie).set("x-csrf-token", partnerAuth.csrf).send({ id: partnerMe.body.id }).expect(409);
  });

  it("confirms a new email, resets a password, and permanently removes a disabled account", async () => {
    const password = "correct horse battery staple";
    const nextPassword = "an even longer replacement password";
    const oldLogin = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "partner@example.test", password }).expect(200);
    const oldCookie = oldLogin.headers["set-cookie"][0].split(";")[0];
    const oldMe = await request(app).get("/api/auth/me").set("Cookie", oldCookie).expect(200);
    await request(app).post("/api/auth/email/change").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", oldCookie).set("x-csrf-token", oldMe.body.csrf).send({ email: "new@example.test", currentPassword: password }).expect(200);
    const emailLink = await nextLink();
    await request(app).post("/api/auth/email/confirm").set("Origin", origin).send({ token: new URL(emailLink).hash.slice(7) }).expect(200);
    const { db: mailDb } = await authConnection();
    expect(await authCollections(mailDb).outbox.countDocuments({ recipientHash: tokenHash("partner@example.test") })).toBeGreaterThan(0);
    await request(app).get("/api/auth/me").set("Cookie", oldCookie).expect(401);
    await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "partner@example.test", password }).expect(401);
    const resetJobsBefore = await authCollections(mailDb).outbox.countDocuments({ recipientHash: tokenHash("missing@example.test") });
    await request(app).post("/api/auth/forgot").set(publicHeaders()).set("Origin", origin).send({ email: "Missing@Example.test" }).expect(200, { ok: true });
    expect(await authCollections(mailDb).outbox.countDocuments({ recipientHash: tokenHash("missing@example.test") })).toBe(resetJobsBefore);
    expect(await authCollections(mailDb).tokens.countDocuments({ kind: "reset", email: "missing@example.test" })).toBe(0);
    await request(app).post("/api/auth/forgot").set(publicHeaders()).set("Origin", origin).send({ email: "NEW@Example.test" }).expect(200, { ok: true });
    const resetLink = await nextLink();
    await request(app).post("/api/auth/reset").set("Origin", origin).send({ token: new URL(resetLink).hash.slice(7), password: nextPassword }).expect(200);
    await request(app).post("/api/auth/reset").set("Origin", origin).send({ token: new URL(resetLink).hash.slice(7), password: nextPassword }).expect(400);
    const partnerLogin = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "new@example.test", password: nextPassword }).expect(200);
    const partnerCookie = partnerLogin.headers["set-cookie"][0].split(";")[0];
    const partnerAuth = await reauthorize(partnerCookie, nextPassword);
    await request(app).post("/api/auth/invite").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", partnerAuth.cookie).set("x-csrf-token", partnerAuth.csrf).send({ email: "temporary@example.test" }).expect(200);
    const inviteLink = await nextLink();
    await request(app).post("/api/auth/invite/accept").set("Origin", origin).send({ token: new URL(inviteLink).hash.slice(7), username: "Temporary", password }).expect(200);
    const listing = await request(app).get("/api/auth/administrators").set("Cookie", partnerAuth.cookie).expect(200);
    const temporary = listing.body.administrators.find((item: { email: string }) => item.email === "temporary@example.test");
    await request(app).post("/api/auth/administrators/disable").set("Origin", origin).set("Cookie", partnerAuth.cookie).set("x-csrf-token", partnerAuth.csrf).send({ id: temporary.id }).expect(200);
    await queueMail({ to: "temporary@example.test", subject: "Pending notification", text: "Pending notification" });
    await request(app).post("/api/auth/administrators/delete").set("Origin", origin).set("Cookie", partnerAuth.cookie).set("x-csrf-token", partnerAuth.csrf).send({ id: temporary.id, confirmation: "wrong@example.test" }).expect(400);
    await request(app).post("/api/auth/administrators/delete").set("Origin", origin).set("Cookie", partnerAuth.cookie).set("x-csrf-token", partnerAuth.csrf).send({ id: temporary.id, confirmation: "temporary@example.test" }).expect(200);
    const after = await request(app).get("/api/auth/administrators").set("Cookie", partnerAuth.cookie).expect(200);
    expect(after.body.administrators.some((item: { id: string }) => item.id === temporary.id)).toBe(false);
    const { db } = await authConnection();
    const deletedId = new ObjectId(temporary.id);
    expect(await authCollections(db).outbox.countDocuments({ recipientHash: tokenHash("temporary@example.test") })).toBe(0);
    expect(await authCollections(db).audit.countDocuments({ $or: [{ actorId: deletedId }, { targetId: deletedId }] })).toBe(0);
    expect(await authCollections(db).audit.countDocuments({ kind: "administrator-deleted" })).toBeGreaterThan(0);
  });

  it("reactivates by email and lets a verified operator recover the original owner", async () => {
    const partnerPassword = "an even longer replacement password";
    const ownerPassword = "a newly assigned owner password";
    const recoveredPassword = "a completely different owner password";
    const login = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "new@example.test", password: partnerPassword }).expect(200);
    const cookie = login.headers["set-cookie"][0].split(";")[0];
    const me = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    const records = await request(app).get("/api/auth/administrators").set("Cookie", cookie).expect(200);
    const owner = records.body.administrators.find((item: { email: string }) => item.email === "owner@example.test");
    const authorized = await reauthorize(cookie, partnerPassword);
    await request(app).post("/api/auth/administrators/reactivate").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", authorized.cookie).set("x-csrf-token", authorized.csrf).send({ id: owner.id }).expect(200);
    const link = await nextLink();
    await request(app).post("/api/auth/reactivate/accept").set("Origin", origin).send({ token: new URL(link).hash.slice(7), password: ownerPassword }).expect(200);
    await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password: ownerPassword }).expect(200);
    const connection = await authConnection();
    const staleActor = await authCollections(connection.db).users.findOne({ _id: new ObjectId(me.body.id) });
    expect(staleActor).toBeTruthy();
    const report = await recoverOwner("recovered@example.test", [new ObjectId(me.body.id)], key());
    expect(report.repeated).toBe(false);
    if (!report.repeated) expect(report.value.createdIds).toEqual([]);
    await expect(transitionAdminStatus(connection, new ObjectId(owner.id), "active", "disabled", staleActor!)).rejects.toThrow();
    await request(app).get("/api/auth/me").set("Cookie", cookie).expect(401);
    await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "owner@example.test", password: ownerPassword }).expect(401);
    const resetLink = await nextLink();
    await request(app).post("/api/auth/reset").set("Origin", origin).send({ token: new URL(resetLink).hash.slice(7), password: recoveredPassword }).expect(200);
    await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "recovered@example.test", password: recoveredPassword }).expect(200);
  });

  it("keeps only one reset token when requests race", async () => {
    const results = await Promise.allSettled([
      requestPasswordReset("recovered@example.test", resetAttempt()),
      requestPasswordReset("recovered@example.test", resetAttempt()),
    ]);
    expect(results.every((item) => item.status === "fulfilled")).toBe(true);
    const { db } = await authConnection();
    const active = await db.collection("authTokens").countDocuments({ kind: "reset", email: "recovered@example.test", consumedAt: { $exists: false } });
    expect(active).toBe(1);
    await nextLink("/admin/reset");
    expect(await authCollections(db).outbox.countDocuments({})).toBe(0);
  });

  it("rejects a session inserted after password rotation with a stale generation", async () => {
    const password = "a completely different owner password";
    const login = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: "recovered@example.test", password }).expect(200);
    const oldCookie = login.headers["set-cookie"][0].split(";")[0];
    const me = await request(app).get("/api/auth/me").set("Cookie", oldCookie).expect(200);
    const { db } = await authConnection();
    const owner = await authCollections(db).users.findOne({ _id: new ObjectId(me.body.id) });
    expect(owner).toBeTruthy();
    await request(app).post("/api/auth/email/change").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", oldCookie).set("x-csrf-token", me.body.csrf)
      .send({ email: "attacker-one@example.test", currentPassword: password }).expect(200);
    const firstEmailToken = new URL(await nextLink("/admin/email")).hash.slice(7);
    const changed = await request(app).post("/api/auth/password/change").set("Origin", origin).set("Cookie", oldCookie).set("x-csrf-token", me.body.csrf)
      .send({ currentPassword: password, newPassword: "another secure owner password" }).expect(200);
    await request(app).post("/api/auth/email/confirm").set("Origin", origin).send({ token: firstEmailToken }).expect(400);
    const newCookie = changed.headers["set-cookie"][0].split(";")[0];
    await request(app).get("/api/auth/me").set("Cookie", oldCookie).expect(401);
    await request(app).get("/api/auth/me").set("Cookie", newCookie).expect(200);
    const staleRaw = await createSession(owner!._id, owner!.authGeneration, "stale login race");
    await request(app).get("/api/auth/me").set("Cookie", `wct_admin_dev=${staleRaw}`).expect(401);
    const fresh = await request(app).get("/api/auth/me").set("Cookie", newCookie).expect(200);
    const beforeRevoke = await authCollections(db).users.findOne({ _id: owner!._id });
    await request(app).post("/api/auth/email/change").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", newCookie).set("x-csrf-token", fresh.body.csrf)
      .send({ email: "attacker-two@example.test", currentPassword: "another secure owner password" }).expect(200);
    const secondEmailToken = new URL(await nextLink("/admin/email")).hash.slice(7);
    const revokeAuth = await reauthorize(newCookie, "another secure owner password");
    await request(app).post("/api/auth/sessions/revoke-all").set("Origin", origin).set("Cookie", revokeAuth.cookie).set("x-csrf-token", revokeAuth.csrf)
      .send({}).expect(200);
    await request(app).post("/api/auth/email/confirm").set("Origin", origin).send({ token: secondEmailToken }).expect(400);
    const lateRaw = await createSession(owner!._id, beforeRevoke!.authGeneration, "late concurrent login");
    await request(app).get("/api/auth/me").set("Cookie", `wct_admin_dev=${lateRaw}`).expect(401);
    const nextLogin = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin)
      .send({ email: "recovered@example.test", password: "another secure owner password" }).expect(200);
    const nextCookie = nextLogin.headers["set-cookie"][0].split(";")[0];
    const nextMe = await request(app).get("/api/auth/me").set("Cookie", nextCookie).expect(200);
    await request(app).post("/api/auth/email/change").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", nextCookie).set("x-csrf-token", nextMe.body.csrf)
      .send({ email: "attacker-three@example.test", currentPassword: "another secure owner password" }).expect(200);
    const thirdEmailToken = new URL(await nextLink("/admin/email")).hash.slice(7);
    await request(app).post("/api/auth/forgot").set(publicHeaders()).set("Origin", origin).send({ email: "recovered@example.test" }).expect(200);
    const resetToken = new URL(await nextLink("/admin/reset")).hash.slice(7);
    await request(app).post("/api/auth/reset").set("Origin", origin)
      .send({ token: resetToken, password: "another replacement owner password" }).expect(200);
    await request(app).post("/api/auth/email/confirm").set("Origin", origin).send({ token: thirdEmailToken }).expect(400);
  });

  it("finishes a previously sent invitation without sending it again", async () => {
    const { db } = await authConnection();
    const { tokens, outbox } = authCollections(db);
    const now = new Date();
    const id = tokenHash("sent-mail-fixture");
    await tokens.insertOne({ _id: id, kind: "invitation", email: "sent@example.test", createdAt: now, expiresAt: new Date(now.getTime() + 60_000), mailState: "queued", mailStateAt: now });
    await queueMail({ to: "sent@example.test", subject: "Test invitation", text: "Test" }, id);
    await outbox.updateOne({ tokenId: id }, { $set: { status: "sent" }, $unset: { leaseId: "", leaseUntil: "" } });
    drainTestMailbox();
    expect(await runOutboxOnce()).toBe(true);
    expect((await tokens.findOne({ _id: id }))?.mailState).toBe("accepted");
    expect(await outbox.countDocuments({ tokenId: id })).toBe(0);
    expect(drainTestMailbox()).toEqual([]);
  });

  it("retries a temporary SMTP refusal and records final and recipient refusals", async () => {
    const { db } = await authConnection();
    const { tokens, outbox } = authCollections(db);
    for (let attempt = 0; attempt < 20 && await runOutboxOnce(); attempt += 1) drainTestMailbox();
    expect(await outbox.countDocuments({})).toBe(0);
    const send = vi.fn();
    const transport = vi.spyOn(nodemailer, "createTransport").mockReturnValue({ sendMail: send, close: () => {} } as unknown as ReturnType<typeof nodemailer.createTransport>);
    vi.stubEnv("AUTH_MAIL_TRANSPORT", "");
    vi.stubEnv("AUTH_SMTP_HOST", "smtp.example.test");
    vi.stubEnv("AUTH_SMTP_PORT", "465");
    vi.stubEnv("AUTH_SMTP_USER", "sender@example.test");
    vi.stubEnv("AUTH_SMTP_PASSWORD", "test-only-placeholder");
    vi.stubEnv("AUTH_SMTP_FROM", "sender@example.test");
    const firstId = tokenHash("temporary-smtp-fixture");
    const secondId = tokenHash("rejected-recipient-fixture");
    try {
      const now = new Date();
      await tokens.insertOne({ _id: firstId, kind: "invitation", email: "temp@example.test", createdAt: now, expiresAt: new Date(now.getTime() + 60_000), mailState: "queued", mailStateAt: now });
      await queueMail({ to: "temp@example.test", subject: "Test", text: "Test" }, firstId);
      send.mockRejectedValueOnce(Object.assign(new Error("Temporary SMTP refusal"), { responseCode: 450, command: "RCPT TO" }));
      expect(await runOutboxOnce()).toBe(true);
      expect((await tokens.findOne({ _id: firstId }))?.mailState).toBe("queued");
      const waiting = await outbox.findOne({ tokenId: firstId });
      expect(waiting?.status).toBe("pending");
      expect(waiting!.availableAt.getTime()).toBeGreaterThan(Date.now());
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: { address: "temp@example.test" } }));
      await outbox.updateOne({ tokenId: firstId }, { $set: { availableAt: new Date(0) } });
      send.mockRejectedValueOnce(Object.assign(new Error("Permanent SMTP refusal"), { responseCode: 550, command: "RCPT TO" }));
      expect(await runOutboxOnce()).toBe(true);
      expect((await tokens.findOne({ _id: firstId }))?.mailState).toBe("failed");
      expect(await outbox.countDocuments({ tokenId: firstId })).toBe(0);

      await tokens.insertOne({ _id: secondId, kind: "invitation", email: "rejected@example.test", createdAt: now, expiresAt: new Date(now.getTime() + 60_000), mailState: "queued", mailStateAt: now });
      await queueMail({ to: "rejected@example.test", subject: "Test", text: "Test" }, secondId);
      send.mockResolvedValueOnce({ accepted: ["rejected@example.test"], rejected: ["rejected@example.test"] });
      expect(await runOutboxOnce()).toBe(true);
      expect((await tokens.findOne({ _id: secondId }))?.mailState).toBe("failed");
      expect(await outbox.countDocuments({ tokenId: secondId })).toBe(0);
    } finally {
      await outbox.deleteMany({ tokenId: { $in: [firstId, secondId] } });
      await tokens.deleteMany({ _id: { $in: [firstId, secondId] } });
      transport.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("drops mail jobs for cancelled and expired invitations without sending", async () => {
    const { db } = await authConnection();
    const { tokens, outbox } = authCollections(db);
    expect(await outbox.countDocuments({})).toBe(0);
    drainTestMailbox();
    const now = new Date();
    const cancelledId = tokenHash("cancelled-mail-fixture");
    const expiredId = tokenHash("expired-mail-fixture");
    await tokens.insertMany([
      { _id: cancelledId, kind: "invitation", email: "cancelled@example.test", createdAt: now, expiresAt: new Date(now.getTime() + 60_000), mailState: "queued", mailStateAt: now },
      { _id: expiredId, kind: "invitation", email: "expired@example.test", createdAt: now, expiresAt: new Date(now.getTime() - 1), mailState: "queued", mailStateAt: now },
    ]);
    await queueMail({ to: "cancelled@example.test", subject: "Test", text: "Test" }, cancelledId);
    await queueMail({ to: "expired@example.test", subject: "Test", text: "Test" }, expiredId);
    await tokens.deleteOne({ _id: cancelledId });
    expect(await runOutboxOnce()).toBe(true);
    expect(await runOutboxOnce()).toBe(true);
    expect(await outbox.countDocuments({ tokenId: { $in: [cancelledId, expiredId] } })).toBe(0);
    expect((await tokens.findOne({ _id: expiredId }))?.mailState).toBe("queued");
    expect(drainTestMailbox()).toEqual([]);
  });

  it("removes a cancelled invitation and its queued mail before creating a fresh one", async () => {
    const password = "an independent cancellation test password";
    const operatorEmail = "cancel-operator@example.test";
    const email = "cancel-and-resend@example.test";
    const operatorId = new ObjectId();
    const { db } = await authConnection();
    const { users, control, sessions, tokens, outbox } = authCollections(db);
    const now = new Date();
    const existingOutboxIds = await outbox.distinct("_id");
    let inserted = false;
    let incremented = false;
    try {
      await users.insertOne({ _id: operatorId, email: operatorEmail, username: "Cancellation tester", passwordHash: await hashPassword(password), authGeneration: 0, status: "active", createdAt: now, updatedAt: now });
      inserted = true;
      await control.updateOne({ _id: "singleton" }, { $inc: { activeCount: 1 } });
      incremented = true;
      const login = await request(app).post("/api/auth/login").set(publicHeaders()).set("Origin", origin).send({ email: operatorEmail, password }).expect(200);
      const cookie = login.headers["set-cookie"][0].split(";")[0];
      const authorized = await reauthorize(cookie, password);
      await request(app).post("/api/auth/invite").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", authorized.cookie).set("x-csrf-token", authorized.csrf).send({ email }).expect(200);
      const firstList = await request(app).get("/api/auth/administrators").set("Cookie", authorized.cookie).expect(200);
      const firstId = firstList.body.invitations.find((item: { email: string }) => item.email === email)?.id as string;
      expect(firstId).toMatch(/^[a-f0-9]{64}$/);
      await request(app).post("/api/auth/invite/cancel").set("Origin", origin).set("Cookie", authorized.cookie).set("x-csrf-token", authorized.csrf).send({ id: firstId }).expect(200);
      expect(await tokens.findOne({ _id: firstId })).toBeNull();
      expect(await outbox.countDocuments({ tokenId: firstId })).toBe(0);
      await request(app).post("/api/auth/invite").set("Idempotency-Key", key()).set("Origin", origin).set("Cookie", authorized.cookie).set("x-csrf-token", authorized.csrf).send({ email }).expect(200);
      const secondList = await request(app).get("/api/auth/administrators").set("Cookie", authorized.cookie).expect(200);
      const secondId = secondList.body.invitations.find((item: { email: string }) => item.email === email)?.id as string;
      expect(secondId).toMatch(/^[a-f0-9]{64}$/);
      expect(secondId).not.toBe(firstId);
      expect(await outbox.countDocuments({ tokenId: secondId })).toBe(1);
    } finally {
      await outbox.deleteMany({ _id: { $nin: existingOutboxIds } });
      await tokens.deleteMany({ email });
      if (inserted) { await sessions.deleteMany({ userId: operatorId }); await users.deleteOne({ _id: operatorId }); }
      if (incremented) await control.updateOne({ _id: "singleton" }, { $inc: { activeCount: -1 } });
    }
  });

  describe("operation receipts", () => {
    let isolated: string;
    const secondaryKey = randomBytes(32).toString("base64");
    const paths = appConfig.auth.operations.paths;
    beforeEach(async () => {
      await closeAuthConnection();
      isolated = "wct_operations_" + randomBytes(8).toString("hex");
      vi.stubEnv("AUTH_DB_NAME", isolated);
      const { db } = await authConnection();
      await createAuthIndexes(db);
      await ensureAdminControl(db);
      await prepareOperations(db);
    });
    afterEach(async () => {
      const { db } = await authConnection();
      if (db.databaseName !== isolated) throw new Error("Unexpected operation test database");
      await db.dropDatabase();
      await closeAuthConnection();
      vi.unstubAllEnvs();
    });

    it.each(["login", "forgot", "invite", "email", "reactivate", "bootstrap", "recover-owner"] as const)(
      "commits one effect for %s across races, lost responses and conflicting or expired keys", async (action) => {
        const { db } = await authConnection();
        const { users, control, sessions, tokens, operations, outbox, audit } = authCollections(db);
        const actor = new ObjectId(), target = new ObjectId(), now = new Date();
        const email = randomUUID() + "@example.test", other = randomUUID() + "@example.test";
        const password = randomBytes(32).toString("base64url");
        const cli = action === "bootstrap" || action === "recover-owner";
        const privateAction = action === "invite" || action === "email" || action === "reactivate";
        let cookie = "", csrf = "";
        if (action !== "bootstrap") {
          const user = { _id: actor, email, passwordHash: await hashPassword(password), username: "Tester",
            status: "active" as const, authGeneration: 0, createdAt: now, updatedAt: now };
          await users.insertOne(user);
          await control.updateOne({ _id: "singleton" }, { $set: { bootstrapState: "consumed", activeCount: 1, ownerUserId: actor } });
          if (action === "reactivate") await users.insertOne({ ...user, email: other, _id: target, status: "disabled" });
          if (privateAction) {
            const raw = await createSession(actor, 0, "Test");
            const session = await sessions.findOneAndUpdate({ _id: tokenHash(raw) },
              { $set: { reauthUntil: new Date(Date.now() + appConfig.auth.reauthSeconds * 1000) } }, { returnDocument: "after" });
            cookie = authCookieConfig().name + "=" + raw;
            csrf = csrfToken(session!, "private");
          }
        }
        vi.stubEnv("AUTH_FIRST_ADMIN_EMAIL", email);
        vi.stubEnv("AUTH_RECOVERY_VERIFIED", "yes-independent-verification");
        vi.stubEnv("AUTH_RECOVERY_EMAIL", email);
        vi.stubEnv("AUTH_COMPROMISED_ADMIN_IDS", "");
        const context = randomUUID(), attempt = key();
        const submit = async (id: string, changed = false, reissue = false) => {
          if (action === "bootstrap" || action === "recover-owner") {
            if (changed) vi.stubEnv(action === "bootstrap" ? "AUTH_FIRST_ADMIN_EMAIL" : "AUTH_RECOVERY_EMAIL", other);
            try {
              const result = await runAuthOperator(action, ["--operation", id, ...(reissue ? ["--reissue"] : [])]);
              return result === "already-completed" ? 208 : 200;
            } finally {
              if (changed) vi.stubEnv(action === "bootstrap" ? "AUTH_FIRST_ADMIN_EMAIL" : "AUTH_RECOVERY_EMAIL", email);
            }
          }
          const post = request(app).post(appConfig.paths.authApi + paths[action]).set("Origin", origin).set("Idempotency-Key", id);
          if (privateAction) post.set("Cookie", cookie).set("x-csrf-token", csrf);
          else post.set("X-WCT-Request-Context", context);
          const address = action === "email" || action === "invite" ? other : email;
          const response = await post.send(action === "reactivate" ? { id: (changed ? actor : target).toHexString() }
            : { email: changed ? randomUUID() + "@example.test" : address,
              ...(action === "login" ? { password } : action === "email" ? { currentPassword: password } : {}) });
          if (action === "login") expect(Boolean(response.headers["set-cookie"])).toBe(response.status === 200);
          if (action === "forgot" && response.status === 200) expect(response.body).toEqual({ ok: true });
          return response.status;
        };
        const aborted = vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementationOnce(async function (this: ClientSession) {
          await this.abortTransaction();
          throw new Error("No commit");
        });
        try {
          if (cli) await expect(submit(attempt)).rejects.toMatchObject({ status: 503 });
          else expect(await submit(attempt)).toBe(action === "forgot" ? 200 : 503);
        } finally { aborted.mockRestore(); }
        expect(await operations.countDocuments()).toBe(0);
        expect(await outbox.countDocuments()).toBe(0);
        expect(await audit.countDocuments({ outcome: "success" })).toBe(0);
        const results = await Promise.all([submit(attempt), submit(attempt)]);
        expect(results.sort()).toEqual([200, cli ? 208 : action === "login" ? 409 : 200]);
        expect(await operations.countDocuments()).toBe(1);
        expect(await audit.countDocuments({ outcome: "success" })).toBe(1);
        expect(await outbox.countDocuments()).toBe(action === "login" ? 0 : action === "invite" || action === "email" ? 2 : 1);
        const original = await tokens.distinct("_id");
        expect(original).toHaveLength(action === "login" ? 0 : 1);
        if (action === "login") expect(await sessions.countDocuments()).toBe(1);
        if (cli) await expect(submit(attempt, true)).rejects.toMatchObject({ status: 409 });
        else expect(await submit(attempt, true)).toBe(action === "login" ? 401 : action === "forgot" ? 200 : 409);
        expect(await tokens.distinct("_id")).toEqual(original);
        const receipt = await operations.findOne({});
        expect(Object.keys(receipt!).sort()).toEqual(["_id", "createdAt", "expiresAt", "fingerprint", "keyId", "validUntil"]);
        expect(JSON.stringify(receipt)).not.toContain(email);
        expect(JSON.stringify(receipt)).not.toContain(attempt);
        const next = key();
        const commit = ClientSession.prototype.commitTransaction;
        const lost = vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementationOnce(async function (this: ClientSession) {
          await commit.call(this);
          throw new Error("Commit acknowledgement lost");
        });
        try { expect(await submit(next, false, action === "bootstrap")).toBe(cli ? 208 : action === "login" ? 409 : 200); }
        finally { lost.mockRestore(); }
        expect(await operations.countDocuments()).toBe(2);
        expect(await audit.countDocuments({ outcome: "success" })).toBe(2);
        if (action === "login") expect(await sessions.countDocuments()).toBe(2);
        else expect(await tokens.distinct("_id")).not.toEqual(original);
        const window = cli ? appConfig.auth.operations.operatorSeconds : appConfig.auth.operations.httpSeconds;
        const expired = key(Date.now() - (window + 1) * 1000);
        if (cli) await expect(submit(expired)).rejects.toMatchObject({ status: 400 });
        else expect(await submit(expired)).toBe(400);
        if (privateAction) {
          await sessions.deleteMany({ userId: actor });
          expect(await submit(attempt)).toBe(401);
        } else if (action === "recover-owner") {
          vi.stubEnv("AUTH_RECOVERY_VERIFIED", "");
          await expect(submit(attempt)).rejects.toThrow("Recovery verification missing");
        } else if (action === "bootstrap") {
          vi.stubEnv("AUTH_FIRST_ADMIN_EMAIL", "");
          await expect(submit(attempt)).rejects.toThrow("Missing first administrator email");
        } else {
          await users.updateOne({ _id: actor }, { $set: { status: "disabled" } });
          expect(await submit(attempt)).toBe(action === "login" ? 401 : 200);
        }
        expect(await operations.countDocuments()).toBe(2);
        // Simulate TTL cleanup. For revoked private sessions check freshness
        // separately so a 401 cannot conceal accidental reuse of the old key.
        vi.stubEnv("AUTH_FIRST_ADMIN_EMAIL", email);
        vi.stubEnv("AUTH_RECOVERY_VERIFIED", "yes-independent-verification");
        await operations.deleteMany({});
        const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + (appConfig.auth.operations.retentionSeconds + 1) * 1000);
        try {
          if (cli) await expect(submit(attempt)).rejects.toMatchObject({ status: 400 });
          else if (!privateAction) expect(await submit(attempt)).toBe(400);
          else expect(() => operationDeadline(attempt)).toThrow();
        } finally { later.mockRestore(); }
        expect(await operations.countDocuments()).toBe(0);
      }, 30000);

    it("never tests a password against an unprepared service and admits simultaneous distinct logins after preparation", async () => {
      const { db } = await authConnection();
      const { users, control, sessions, operations } = authCollections(db);
      const password = randomBytes(32).toString("base64url");
      const passwordHash = await hashPassword(password);
      const now = new Date();
      const addresses = Array.from({ length: 5 }, () => randomUUID() + "@example.test");
      await users.insertMany(addresses.map((email) => ({
        _id: new ObjectId(), email, passwordHash, username: "Test", status: "active" as const, authGeneration: 0, createdAt: now, updatedAt: now,
      })));
      const enter = (email: string, value: string) => request(app).post(appConfig.paths.authApi + paths.login)
        .set("Origin", origin).set(publicHeaders()).send({ email, password: value });
      await control.updateOne({ _id: "singleton" }, { $unset: { operations: "" } });
      const correct = await enter(addresses[0], password);
      const incorrect = await enter(addresses[0], randomBytes(32).toString("base64url"));
      expect([correct.status, incorrect.status]).toEqual([503, 503]);
      expect(correct.body).toEqual(incorrect.body);
      expect(await sessions.countDocuments()).toBe(0);
      await prepareOperations(db);
      const results = await Promise.all(addresses.map((email) => enter(email, password)));
      expect(results.map((result) => result.status)).toEqual(addresses.map(() => 200));
      expect(await sessions.countDocuments()).toBe(addresses.length);
      expect(await operations.countDocuments()).toBe(addresses.length);
    });

    it("rejects malformed, missing, duplicated or stale identifiers before a mutation", async () => {
      const api = appConfig.paths.authApi;
      const time = await request(app).head(api + "/status").expect(200);
      expect(Number(time.headers["x-wct-operation-time"])).toBeCloseTo(Date.now() / 1000, -1);
      expect(time.headers["cache-control"]).toContain("no-store");
      const headers = publicHeaders();
      const email = randomUUID() + "@example.test";
      for (const invalid of ["", "v1.bad", key(Date.now() + 125_000), key() + ", " + key()]) {
        await request(app).post(api + paths.forgot).set("Origin", origin).set(headers).set("Idempotency-Key", invalid).send({ email }).expect(400);
      }
      await request(app).post(api + paths.forgot).set("Origin", origin).send({ email }).expect(400);
      await request(app).post(api + paths.login).set("Origin", origin).set("Idempotency-Key", key()).send({ email }).expect(400);
      const { db } = await authConnection();
      expect(await authCollections(db).operations.countDocuments()).toBe(0);
    });

    it("blocks requests without the readiness index and never creates it on a request", async () => {
      const { db } = await authConnection();
      const { operations } = authCollections(db);
      await operations.dropIndex("keyId_1_expiresAt_1");
      await expect(requestPasswordReset("missing@example.test", resetAttempt())).rejects.toThrow("Authentication service is not configured");
      expect(await operations.indexExists("keyId_1_expiresAt_1")).toBe(false);
    });

    it("reconciles an operator command past its write window and refuses execution even after cleanup", async () => {
      const { db } = await authConnection();
      const { operations, tokens } = authCollections(db);
      const issued = await runAuthOperator("operation-key");
      if (!issued) throw new Error("No operation identifier");
      const args = ["--operation", issued];
      vi.stubEnv("AUTH_FIRST_ADMIN_EMAIL", randomUUID() + "@example.test");
      expect(await runAuthOperator("bootstrap", args)).toBe("completed");
      await expect(runAuthOperator("bootstrap", ["--operation", key()])).rejects.toThrow();
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3700_000);
      try {
        expect(await runAuthOperator("operation-status", ["bootstrap", ...args])).toBe("already-completed");
        await expect(runAuthOperator("bootstrap", args)).rejects.toMatchObject({ status: 400 });
        await operations.deleteMany({});
        await expect(runAuthOperator("bootstrap", args)).rejects.toMatchObject({ status: 400 });
        await expect(runAuthOperator("operation-status", ["bootstrap", ...args])).rejects.toMatchObject({ status: 503 });
        expect(await tokens.countDocuments()).toBe(1);
      } finally { clock.mockRestore(); }
    });

    it("binds unknown addresses to their original context, bounds new actions, and rolls back an aborted attempt", async () => {
      const { db } = await authConnection();
      const { operations } = authCollections(db);
      const email = randomUUID() + "@example.test", attempt = resetAttempt();
      const commit = vi.spyOn(ClientSession.prototype, "commitTransaction").mockImplementationOnce(async function (this: ClientSession) {
        await this.abortTransaction();
        throw new Error("Write aborted");
      });
      try { await expect(requestPasswordReset(email, attempt)).rejects.toMatchObject({ status: 503 }); }
      finally { commit.mockRestore(); }
      expect(await operations.countDocuments()).toBe(0);
      await requestPasswordReset(email, attempt);
      await expect(requestPasswordReset(email, { ...attempt, context: randomUUID() })).rejects.toMatchObject({ status: 409 });
      for (let i = 1; i < appConfig.auth.sensitiveLimit; i++) await requestPasswordReset(email, resetAttempt());
      await expect(requestPasswordReset(email, resetAttempt())).rejects.toMatchObject({ status: 429 });
      expect((await requestPasswordReset(email, attempt))?.repeated).toBe(true);
      await requestPasswordReset(randomUUID() + "@example.test", resetAttempt());
      expect(await operations.countDocuments()).toBe(appConfig.auth.sensitiveLimit + 1);
    });

    it("keeps receipts and address limits stable during key rotation and rollback", async () => {
      const { db } = await authConnection();
      const { operations } = authCollections(db);
      const email = randomUUID() + "@example.test", first = resetAttempt();
      await requestPasswordReset(email, first);
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY", secondaryKey);
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY_ID", "test-next");
      await prepareOperations(db);
      vi.stubEnv("AUTH_OPERATION_KEY", secondaryKey);
      vi.stubEnv("AUTH_OPERATION_KEY_ID", "test-next");
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY", activeKey);
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY_ID", "test-current");
      await prepareOperations(db);
      const repeated = await Promise.all([requestPasswordReset(email, first), requestPasswordReset(email, first)]);
      expect(repeated.every((result) => result?.repeated)).toBe(true);
      const second = resetAttempt();
      await requestPasswordReset(email, second);
      expect(await operations.countDocuments({ keyId: "test-next" })).toBe(1);
      vi.stubEnv("AUTH_OPERATION_KEY", activeKey);
      vi.stubEnv("AUTH_OPERATION_KEY_ID", "test-current");
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY", secondaryKey);
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY_ID", "test-next");
      await prepareOperations(db);
      expect((await requestPasswordReset(email, second))?.repeated).toBe(true);
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY", randomBytes(32).toString("base64"));
      vi.stubEnv("AUTH_OPERATION_PREVIOUS_KEY_ID", "third");
      await expect(prepareOperations(db)).rejects.toThrow();
      await expect(requestPasswordReset(email, second)).rejects.toThrow();
      expect(await operations.countDocuments()).toBe(2);
    });
  });

  // Each refusal below is a security boundary: a regression would let a cross-site page, a stale session,
  // a flood of guesses or malformed input reach the account logic.
  describe("route guards", () => {
    const api = appConfig.paths.authApi;
    const paths = appConfig.auth.operations.paths;
    const ip = appConfig.testHost;
    const statePaths = ["/reauth", paths.login, "/logout", "/token/check", "/invite/accept", paths.forgot, "/reset",
      "/reactivate/accept", "/email/confirm", paths.invite, "/invite/cancel", "/password/change", "/username", paths.email,
      "/sessions/revoke", "/sessions/revoke-all", "/administrators/disable", paths.reactivate, "/administrators/delete"];
    const reauthPaths = [paths.invite, "/invite/cancel", "/sessions/revoke", "/sessions/revoke-all", "/administrators/disable",
      paths.reactivate, "/administrators/delete"];

    async function signedIn(reauth: boolean) {
      const { db } = await authConnection();
      const { users, sessions } = authCollections(db);
      const id = new ObjectId(), now = new Date(), password = randomBytes(24).toString("base64url");
      await users.insertOne({ _id: id, email: randomUUID() + "@example.test", passwordHash: await hashPassword(password),
        username: "Guard", status: "active", authGeneration: 0, createdAt: now, updatedAt: now });
      const raw = await createSession(id, 0, "Test");
      const session = reauth
        ? await sessions.findOneAndUpdate({ _id: tokenHash(raw) }, { $set: { reauthUntil: new Date(Date.now() + appConfig.auth.reauthSeconds * 1000) } }, { returnDocument: "after" })
        : await sessions.findOne({ _id: tokenHash(raw) });
      return { id, password, raw, cookie: authCookieConfig().name + "=" + raw, csrf: csrfToken(session!, "private"), logoutCsrf: csrfToken(session!, "logout") };
    }

    async function exhaust(limitKey: string, limit: number) {
      const window = appConfig.auth.limitWindowSeconds * 1000;
      const bucket = Math.floor(Date.now() / window);
      await authCollections((await authConnection()).db).limits.updateOne({ _id: tokenHash(`${limitKey}:${bucket}`) },
        { $set: { count: limit, expiresAt: new Date((bucket + 1) * window) } }, { upsert: true });
    }

    it.each(statePaths)("refuses %s from a foreign origin or a cross-site fetch", async (path) => {
      const session = await signedIn(true);
      const { cookie } = session;
      const csrf = path === "/logout" ? session.logoutCsrf : session.csrf;
      const foreign = await request(app).post(api + path).set("Origin", "http://evil.test").set("Cookie", cookie).set("x-csrf-token", csrf).send({});
      expect([foreign.status, foreign.body]).toEqual([403, { error: "Forbidden" }]);
      if (path === "/logout") await request(app).get(api + "/me").set("Cookie", cookie).expect(200);
      const crossSite = await request(app).post(api + path).set("Origin", origin).set("Sec-Fetch-Site", "cross-site").set("Cookie", cookie).set("x-csrf-token", csrf).send({});
      expect([crossSite.status, crossSite.body]).toEqual([403, { error: "Forbidden" }]);
      if (path === "/logout") {
        await request(app).get(api + "/me").set("Cookie", cookie).expect(200);
        await request(app).post(api + path).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf).send({}).expect(200);
        await request(app).get(api + "/me").set("Cookie", cookie).expect(401);
      }
    });

    it.each(reauthPaths)("requires a recent password confirmation for %s", async (path) => {
      const { cookie, csrf } = await signedIn(false);
      const response = await request(app).post(api + path).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf)
        .set("Idempotency-Key", key()).send({ id: "0".repeat(24), email: randomUUID() + "@example.test", confirmation: "x" });
      expect([response.status, response.body]).toEqual([428, { error: "reauth_required" }]);
    });

    it.each(["/invite/cancel", "/sessions/revoke", "/administrators/disable", paths.reactivate, "/administrators/delete"])(
      "rejects a malformed record id for %s before touching the database", async (path) => {
        const { cookie, csrf } = await signedIn(true);
        const response = await request(app).post(api + path).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf)
          .send({ id: "{\"$gt\":\"\"}", confirmation: "x" });
        expect([response.status, response.body]).toEqual([400, { error: "Invalid input" }]);
      });

    it("refuses private reads without a session and issues a usable CSRF token with one", async () => {
      for (const path of ["/csrf", "/administrators", "/sessions"]) {
        await request(app).get(api + path).expect(401, { error: "Sign in required" });
      }
      const { cookie } = await signedIn(false);
      const { body } = await request(app).get(api + "/csrf").set("Cookie", cookie).expect(200);
      await request(app).post(api + "/username").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", body.csrf).send({ username: "Guard Two" }).expect(200);
    });

    it.each([
      ["/token/check", "token-check-ip", 100, { kind: "reset", token: "x" }],
      ["/invite/accept", "accept-ip", appConfig.auth.sensitiveLimit * 3, { token: "x", username: "x", password: "x" }],
      ["/reset", "reset-ip", appConfig.auth.sensitiveLimit * 3, { token: "x", password: "x" }],
      ["/reactivate/accept", "reactivate-ip", appConfig.auth.sensitiveLimit * 3, { token: "x", password: "x" }],
      ["/email/confirm", "email-confirm-ip", appConfig.auth.sensitiveLimit * 3, { token: "x" }],
    ] as const)("rate-limits %s per address", async (path, limitKey, limit, body) => {
      await exhaust(`${limitKey}:${ip}`, limit);
      await request(app).post(api + path).set("Origin", origin).send(body).expect(429, { error: "Too many attempts" });
    });

    it("rate-limits session status, sign-in, reset requests and password confirmation per address", async () => {
      const { cookie, csrf } = await signedIn(false);
      await exhaust(`status:${ip}`, 200);
      await request(app).get(api + "/status").set("Cookie", cookie).expect(429);
      await exhaust(`login-ip:${ip}`, appConfig.auth.loginLimit * 3);
      await request(app).post(api + paths.login).set(publicHeaders()).set("Origin", origin).send({ email: "a@example.test", password: "x" }).expect(429);
      await exhaust(`forgot-ip:${ip}`, appConfig.auth.sensitiveLimit * 3);
      await request(app).post(api + paths.forgot).set(publicHeaders()).set("Origin", origin).send({ email: "a@example.test" }).expect(429);
      await exhaust(`reauth-ip:${ip}`, appConfig.auth.sensitiveLimit * 3);
      await request(app).post(api + "/reauth").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf).send({ currentPassword: "x" }).expect(429);
    });

    it("answers invalid one-time-token and sign-in input with a generic 400", async () => {
      const post = (path: string) => request(app).post(api + path).set("Origin", origin);
      await post("/token/check").send({ kind: "admin", token: "x" }).expect(400, { error: "Invalid input" });
      await post("/invite/accept").send({ token: "x" }).expect(400, { error: "Invitation unavailable or invalid" });
      await post("/reset").send({ token: "x", password: "a long enough new password" }).expect(400, { error: "Reset unavailable or invalid" });
      await post("/reactivate/accept").send({}).expect(400, { error: "Reactivation unavailable or invalid" });
      await post("/email/confirm").send({}).expect(400, { error: "Email confirmation unavailable or invalid" });
      await post(paths.login).set(publicHeaders()).send({ email: "a@example.test", password: "x".repeat(appConfig.auth.passwordMaxLength + 1) }).expect(400, { error: "Invalid input" });
      await post(paths.login).set(publicHeaders()).send({ email: 42, password: "x" }).expect(400, { error: "Invalid input" });
      // A malformed address gets the same answer as a real one and queues nothing.
      const { outbox } = authCollections((await authConnection()).db);
      const queued = await outbox.countDocuments();
      await post(paths.forgot).set(publicHeaders()).send({ email: "not an address" }).expect(200, { ok: true });
      expect(await outbox.countDocuments()).toBe(queued);
      // Without the request context the attempt cannot be bound to a receipt.
      await post(paths.login).set("Idempotency-Key", key()).send({ email: "a@example.test", password: "x" }).expect(400, { error: "Operation unavailable" });
    });

    it("rejects a wrong current password and an invalid new password without changing the account", async () => {
      const { id, password, cookie, csrf } = await signedIn(false);
      const post = (path: string) => request(app).post(api + path).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf);
      await post("/reauth").send({ currentPassword: "wrong password" }).expect(403, { error: "Invalid password" });
      await post("/password/change").send({ currentPassword: "wrong password", newPassword: "another secure password" }).expect(403, { error: "Invalid password" });
      await post("/password/change").send({ currentPassword: password, newPassword: "short" }).expect(400, { error: "Invalid password" });
      const user = await authCollections((await authConnection()).db).users.findOne({ _id: id });
      expect(user?.authGeneration).toBe(0);
      await request(app).get(api + "/me").set("Cookie", cookie).expect(200);
    });

    it("signs out idempotently but refuses a logout without its CSRF token", async () => {
      const cleared = await request(app).post(api + "/logout").set("Origin", origin).expect(200, { ok: true });
      expect(cleared.headers["set-cookie"]?.[0]).toMatch(/Expires=Thu, 01 Jan 1970/);
      await request(app).post(api + "/logout").set("Origin", origin).set("Cookie", authCookieConfig().name + "=unknown").expect(200, { ok: true });
      const { cookie, logoutCsrf } = await signedIn(false);
      await request(app).post(api + "/logout").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", "forged").expect(403);
      await request(app).get(api + "/me").set("Cookie", cookie).expect(200);
      await request(app).post(api + "/logout").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", logoutCsrf).expect(200);
      await request(app).get(api + "/me").set("Cookie", cookie).expect(401);
    });

    async function user(status: "active" | "disabled", email = randomUUID() + "@example.test") {
      const id = new ObjectId(), now = new Date();
      await authCollections((await authConnection()).db).users.insertOne({ _id: id, email, passwordHash: await hashPassword(randomUUID()),
        username: "Stale", status, authGeneration: 0, createdAt: now, updatedAt: now });
      return id;
    }

    async function oneTimeToken(kind: "invitation" | "reset" | "email-change" | "reactivation", email: string, userId?: ObjectId, createdBy?: ObjectId) {
      const raw = randomToken();
      await authCollections((await authConnection()).db).tokens.insertOne({ _id: tokenHash(raw), kind, email, userId, createdBy,
        createdAt: new Date(), expiresAt: new Date(Date.now() + 60 * 60 * 1000) });
      return raw;
    }

    it("refuses an invitation from a disabled inviter or for an address that already has an account", async () => {
      const { users } = authCollections((await authConnection()).db);
      const invited = randomUUID() + "@example.test";
      const fromDisabled = await oneTimeToken("invitation", invited, undefined, await user("disabled"));
      await request(app).post(api + "/invite/accept").set("Origin", origin).send({ token: fromDisabled, username: "Joiner", password: "a long enough password" })
        .expect(400, { error: "Invitation unavailable or invalid" });
      expect(await users.countDocuments({ email: invited })).toBe(0);
      const taken = randomUUID() + "@example.test";
      await user("active", taken);
      const duplicate = await oneTimeToken("invitation", taken.toUpperCase(), undefined, await user("active"));
      await request(app).post(api + "/invite/accept").set("Origin", origin).send({ token: duplicate, username: "Joiner", password: "a long enough password" }).expect(400);
      expect(await users.countDocuments({ email: taken }, { collation: { locale: "en", strength: 2 } })).toBe(1);
    });

    it("refuses a reset link once its account is disabled and keeps the password", async () => {
      const { users } = authCollections((await authConnection()).db);
      const email = randomUUID() + "@example.test";
      const id = await user("disabled", email);
      const before = (await users.findOne({ _id: id }))!.passwordHash;
      const raw = await oneTimeToken("reset", email, id);
      await request(app).post(api + "/reset").set("Origin", origin).send({ token: raw, password: "a long enough new password" }).expect(400, { error: "Reset unavailable or invalid" });
      expect((await users.findOne({ _id: id }))?.passwordHash).toBe(before);
    });

    it("refuses an email confirmation when the address was taken meanwhile or the account is disabled", async () => {
      const { users } = authCollections((await authConnection()).db);
      const owner = randomUUID() + "@example.test", taken = randomUUID() + "@example.test";
      const id = await user("active", owner);
      await user("active", taken);
      await request(app).post(api + "/email/confirm").set("Origin", origin).send({ token: await oneTimeToken("email-change", taken, id) }).expect(400);
      expect((await users.findOne({ _id: id }))?.email).toBe(owner);
      const disabled = await user("disabled");
      await request(app).post(api + "/email/confirm").set("Origin", origin).send({ token: await oneTimeToken("email-change", randomUUID() + "@example.test", disabled) }).expect(400);
    });

    it("refuses a reactivation link whose requester has lost access", async () => {
      const { users } = authCollections((await authConnection()).db);
      const email = randomUUID() + "@example.test";
      const target = await user("disabled", email);
      const raw = await oneTimeToken("reactivation", email, target, await user("disabled"));
      await request(app).post(api + "/reactivate/accept").set("Origin", origin).send({ token: raw, password: "a long enough new password" }).expect(400, { error: "Reactivation unavailable or invalid" });
      expect((await users.findOne({ _id: target }))?.status).toBe("disabled");
    });

    it("refuses an email change to the current address and a reactivation of an active administrator", async () => {
      const { id, password, cookie, csrf } = await signedIn(true);
      const { users } = authCollections((await authConnection()).db);
      const current = (await users.findOne({ _id: id }))!.email;
      const post = (path: string) => request(app).post(api + path).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf).set("Idempotency-Key", key());
      await post(paths.email).send({ currentPassword: password, email: current }).expect(400, { error: "Email change unavailable" });
      const { tokens } = authCollections((await authConnection()).db);
      const invitations = await tokens.countDocuments({ kind: "invitation" });
      await post(paths.invite).send({ email: current.toUpperCase() }).expect(400, { error: "Invitation could not be created" });
      expect(await tokens.countDocuments({ kind: "invitation" })).toBe(invitations);
      const active = await user("active");
      await post(paths.reactivate).send({ id: active.toHexString() }).expect(400, { error: "Reactivation unavailable" });
      expect((await users.findOne({ _id: active }))?.status).toBe("active");
    });

    it("refuses owner recovery with malformed operation arguments or administrator IDs", async () => {
      const usage = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await runAuthOperatorCli(["recover-owner", "--operation", "not-a-key"])).toBe(2);
        expect(await runAuthOperatorCli(["recover-owner", "--operation", key(), "--reissue"])).toBe(2);
        // The usage message never echoes the operator's arguments.
        expect(JSON.stringify(usage.mock.calls)).not.toContain("not-a-key");
      } finally { usage.mockRestore(); }
      vi.stubEnv("AUTH_RECOVERY_VERIFIED", "yes-independent-verification");
      vi.stubEnv("AUTH_RECOVERY_EMAIL", "owner@example.test");
      vi.stubEnv("AUTH_COMPROMISED_ADMIN_IDS", `${new ObjectId().toHexString()}, not-an-id`);
      await expect(runAuthOperator("recover-owner", ["--operation", key()])).rejects.toThrow("Invalid administrator ID");
    });

    it("answers malformed and oversized bodies and unknown paths without reaching a handler", async () => {
      await request(app).post(api + "/token/check").set("Origin", origin).set("Content-Type", "application/json").send("{").expect(400, { error: "Invalid request body" });
      await request(app).post(api + "/token/check").set("Origin", origin).send({ token: "x".repeat(9 * 1024) }).expect(413, { error: "Invalid request body" });
      await request(app).get(api + "/unknown").expect(404, { error: "Not found" });
    });
  });
});
