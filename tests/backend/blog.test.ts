import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { Readable } from "node:stream";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import * as blog from "../../server/blog/service.js";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Collection, MongoServerError, ObjectId } from "mongodb";
import { Storage } from "@google-cloud/storage";
import { appConfig, testOrigin } from "../../lib/config.js";
import { adminArticle, adminArticles, auditBlogImages, BlogError, bucketName, cleanHtml, createArticle, deleteArticle, deleteAuditedImages, importLegacyArticle, normalizeSubtitle, objectKey, processDueBlogCleanup, resolveInlinePlaceholders, startBlogStorageMonitor, storageAccessFailure, storageErrorInfo, updateArticle, type LegacyArticle } from "../../server/blog/service.js";
import * as db from "../../server/auth/db.js";
import { runImageReconciliation } from "../../server/blog/reconcile.js";
import { runMigration } from "../../server/blog/migrate.js";
import { authCollections, authConnection, closeAuthConnection } from "../../server/auth/db.js";
import { authCookieConfig } from "../../server/auth/config.js";
import { createSession, csrfToken, tokenHash } from "../../server/auth/security.js";
import { createApp } from "../../server/app.js";
import request from "supertest";

const id = new ObjectId("507f1f77bcf86cd799439011");
const ownImage = `/api/blog/images/${id.toHexString()}/inline-0/${"a".repeat(64)}-${"b".repeat(16)}.webp`;
afterEach(() => vi.unstubAllEnvs());

describe("blog HTML boundary", () => {
  it("normalizes optional legacy subtitles and requires safe text for new articles", () => {
    expect(normalizeSubtitle(undefined)).toBeUndefined();
    expect(normalizeSubtitle("  Hello  ", true)).toBe("Hello");
    for (const subtitle of [undefined, "  ", "x".repeat(241), "Hello\u0000world"]) {
      expect(() => normalizeSubtitle(subtitle, true)).toThrow(BlogError);
    }
  });
  it("rejects missing, blank, unsafe and oversized categories for new articles", async () => {
    const connection = vi.spyOn(db, "authConnection").mockRejectedValue(new Error("Unexpected database access"));
    const valid = { locale: "bg", title: "Example", subtitle: "Subtitle", html: "<p>Hello</p>", seoTitle: "Example", seoDescription: "Description", heroAlt: "Hero", thumbnailAlt: "Thumbnail", createKey: "00000000-0000-0000-0000-000000000001" };
    try {
      for (const category of [undefined, "  ", "x".repeat(61), "Brand\u0000ing"]) {
        await expect(createArticle({ ...valid, category }, [], id)).rejects.toMatchObject({ status: 400 });
      }
      expect(connection).not.toHaveBeenCalled();
    } finally { connection.mockRestore(); }
  });
  it("keeps permitted formatting while stripping scripts and unsafe links", () => {
    vi.stubEnv("BLOG_GCS_BUCKET", "blog-test");
    const html = cleanHtml('<h2>Hello</h2><script>alert(1)</script><p><a href="javascript:alert(1)" onclick="alert(2)">link</a></p>', id);
    expect(html).toContain("<h2>Hello</h2>");
    expect(html).not.toMatch(/script|onclick|javascript|alert/);
    expect(html).toContain("link");
  });
  it("keeps safe internal links in the same tab and rejects disguised external paths", () => {
    const internal = cleanHtml('<p><a href="/contacts" target="_blank" rel="noopener">Contact</a> <a href="https://example.com/">External</a></p>', id);
    expect(internal).toContain('<a href="/contacts">Contact</a>');
    expect(internal).toContain('href="https://example.com/" rel="noopener noreferrer" target="_blank"');
    expect(cleanHtml(internal, id)).toBe(internal);
    for (const href of ["//evil.com", "/.//evil.com", "/%2e//evil.com", "/..//evil.com", "/blog/../..//evil.com", "/%2E%2E/x", "/a/%2F/b", "/.", "/%2f%2fevil.com", "/%5cevil.com", "/&#47;/evil.com", "&#x2F;&#x2F;evil.com", "javascript:alert(1)"]) {
      const cleaned = cleanHtml(`<p><a href="${href}">Unsafe destination</a></p>`, id);
      expect(cleaned).not.toContain("<a ");
      expect(cleaned).toContain("Unsafe destination");
    }
  });
  it("accepts only images from the same article with alt text", () => {
    vi.stubEnv("BLOG_GCS_BUCKET", "blog-test");
    expect(cleanHtml(`<p>Text</p><img src="${ownImage}" alt="Example">`, id)).toContain(ownImage);
    for (const url of [ownImage.replace(id.toHexString(), "507f1f77bcf86cd799439012"), `${ownImage}?token=1`, `//example.com${ownImage}`, ownImage.replace("/api/blog/images/", "/api/contact/"), "https://example.com/photo.webp"]) {
      expect(() => cleanHtml(`<p>Text</p><img src="${url}" alt="Example">`, id)).toThrow(BlogError);
    }
    expect(() => cleanHtml(`<p>Text</p><img src="${ownImage}">`, id)).toThrow(BlogError);
  });
  it("accepts only the exact blog image path", () => {
    expect(objectKey(ownImage, id)).toBe(`blog/${id.toHexString()}/inline-0/${"a".repeat(64)}-${"b".repeat(16)}.webp`);
    for (const url of [ownImage.replace("inline-0", "inline-20"), ownImage.replace("/images/", "//images/"), `${ownImage}/`, `${ownImage}#x`, `${ownImage}%2f`, `${ownImage}?x=1`, ownImage.replace("/inline-0/", "/../")]) {
      expect(() => objectKey(url, id)).toThrow(BlogError);
    }
  });
  it("replaces inline image 1 without corrupting inline image 10", () => {
    const html = '<p><img src="pending:inline-1" alt="One"><img src="pending:inline-10" alt="Ten"></p>';
    expect(resolveInlinePlaceholders(html, new Map([["inline-1", "https://example.test/one.webp"], ["inline-10", "https://example.test/ten.webp"]])))
      .toContain('<img src="https://example.test/ten.webp"');
    expect(() => resolveInlinePlaceholders(html, new Map([["inline-1", "https://example.test/one.webp"]]))).toThrow(BlogError);
  });
  it("allows ordinary text containing pending:", () => {
    expect(resolveInlinePlaceholders("<p>Status pending: review</p>", new Map())).toBe("<p>Status pending: review</p>");
  });
});

describe("blog storage diagnostics", () => {
  it("extracts only safe fields from each storage error shape", () => {
    const oauth = Object.assign(new Error("token ya29.secret"), { status: 400, response: { status: 400, data: { error: "invalid_grant", error_subtype: "invalid_rapt" } }, config: { headers: { authorization: "Bearer ya29.secret" } } });
    const gcsJson = Object.assign(new Error("denied for blog-bucket/blog/key.webp"), { response: { status: 403, data: { error: { errors: [{ reason: "forbidden" }] } } } });
    const apiError = Object.assign(new Error("No such object"), { code: 404, errors: [{ reason: "notFound" }] });
    const network = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const noCredentials = new Error("Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started for more information.");
    const missingKeyFile = Object.assign(new Error("ENOENT: no such file, open '/etc/secrets/key.json'"), { code: "ENOENT" });
    const mongo = Object.assign(new Error("Authentication failed for mongodb://user:pw@host"), { code: 18, codeName: "AuthenticationFailed" });
    const mongoConflict = Object.assign(new Error("conflict"), { code: 403 });
    expect(storageErrorInfo(missingKeyFile)).toEqual({ name: "Error", code: "ENOENT", reason: "no_credentials" });
    expect(storageErrorInfo(mongo)).toEqual({ name: "Error", numericCode: 18 });
    expect(storageAccessFailure(storageErrorInfo(mongoConflict))).toBe(false);
    const hostile = Object.assign(new Error("x"), { name: "Bearer ya29", code: "lower-case secret", response: { status: 99, data: { error: "reason with spaces" } } });
    expect(storageErrorInfo(oauth)).toEqual({ name: "Error", status: 400, reason: "invalid_grant" });
    expect(storageErrorInfo(gcsJson)).toEqual({ name: "Error", status: 403, reason: "forbidden" });
    expect(storageErrorInfo(apiError)).toEqual({ name: "Error", status: 404, reason: "notFound" });
    expect(storageErrorInfo(network)).toEqual({ name: "Error", code: "ECONNRESET" });
    expect(storageErrorInfo(noCredentials)).toEqual({ name: "Error", reason: "no_credentials" });
    expect(storageErrorInfo(hostile)).toEqual({ name: "Unknown" });
    expect(storageErrorInfo("plain string")).toEqual({ name: "Unknown" });
    expect(JSON.stringify([oauth, gcsJson, hostile, missingKeyFile, mongo].map(storageErrorInfo))).not.toMatch(/ya29|authorization|blog-bucket|key\.webp|spaces|secrets|mongodb:|pw@/);
    expect([oauth, gcsJson, noCredentials].map((error) => storageAccessFailure(storageErrorInfo(error)))).toEqual([true, true, true]);
    expect([apiError, network].map((error) => storageAccessFailure(storageErrorInfo(error)))).toEqual([false, false]);
  });
  it("fails startup on an invalid bucket name with a loggable code", () => {
    vi.stubEnv("BLOG_GCS_BUCKET", "Bad_Bucket..name");
    expect(() => bucketName()).toThrow(expect.objectContaining({ code: "BLOG_STORAGE_CONFIG" }));
  });
});

describe("blog image reconciliation", () => {
  it("excludes hidden deletions from both admin reads", async () => {
    const find = vi.fn((filter: unknown) => { void filter; return { sort: () => ({ toArray: async () => [] }) }; });
    const findOne = vi.fn(async (filter: unknown) => { void filter; return null; });
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: () => ({ find, findOne }) } } as never);
    try {
      await adminArticles();
      await adminArticle(id.toHexString());
      expect(find.mock.calls[0][0]).toEqual({ state: { $nin: ["deleting", "deleted"] } });
      expect(findOne.mock.calls[0][0]).toEqual({ _id: id, state: { $nin: ["deleting", "deleted"] } });
    } finally { connection.mockRestore(); }
  });
  it("requires explicit historical-delete approval before scanning", async () => {
    await expect(runImageReconciliation("execute", "0".repeat(64))).rejects.toThrow("Explicit approval flag is required");
  });
  it("does not execute a manual deletion while lifecycle writes are disabled", async () => {
    vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "");
    await expect(deleteAuditedImages("0".repeat(64))).rejects.toMatchObject({ status: 503 });
  });
  it("measures orphan age at audit start even when scanning is slow", async () => {
    vi.stubEnv("BLOG_GCS_BUCKET", "blog-test");
    const started = Date.now();
    const key = `blog/507f1f77bcf86cd799439012/hero/${"e".repeat(64)}-${"f".repeat(16)}.webp`;
    const clock = vi.spyOn(Date, "now").mockReturnValueOnce(started).mockReturnValue(started + 2 * 60_000);
    const bucket = vi.spyOn(Storage.prototype, "bucket").mockReturnValue({ getFiles: vi.fn().mockResolvedValue([[{ name: key, metadata: { timeCreated: new Date(started - appConfig.blog.imageDeleteGraceMilliseconds + 1).toISOString() } }], null]) } as never);
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: () => ({ find: () => ({ async *[Symbol.asyncIterator]() { /* No articles. */ } }) }) } } as never);
    try {
      const audit = await auditBlogImages();
      expect(audit.candidates).toEqual([]);
      expect(audit.recent).toBe(1);
    } finally { clock.mockRestore(); bucket.mockRestore(); connection.mockRestore(); }
  });
  it("queues a replaced inline image in the same versioned article update", async () => {
    vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
    vi.stubEnv("AUTH_MONGODB_URI", "");
    const hero = `/api/blog/images/${id.toHexString()}/hero/${"1".repeat(64)}-${"2".repeat(16)}.webp`;
    const thumbnail = `/api/blog/images/${id.toHexString()}/thumbnail/${"3".repeat(64)}-${"4".repeat(16)}.webp`;
    const old = { title: "Example", category: "Branding", html: `<p>Hello <img src="${ownImage}" alt="Example"></p>`, seoTitle: "Example", seoDescription: "Example", heroAlt: "Hero", thumbnailAlt: "Thumbnail", updatedAt: new Date() };
    const previous = { _id: id, version: 2, heroUrl: hero, thumbnailUrl: thumbnail, locales: { bg: old } };
    const current = { ...previous, version: 3, locales: { bg: { ...old, html: "<p>Hello</p>" } }, pendingImageCleanup: [ownImage] };
    const findOne = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce(current);
    const findOneAndUpdate = vi.fn().mockResolvedValue(previous);
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: () => ({ findOne, findOneAndUpdate }) } } as never);
    try {
      const saved = await updateArticle(id.toHexString(), { locale: "bg", title: "Example", html: "<p>Hello</p>", seoTitle: "Example", seoDescription: "Example", heroAlt: "Hero", thumbnailAlt: "Thumbnail", version: 2 }, [], id);
      expect(saved).toBe(current);
      const update = findOneAndUpdate.mock.calls[0][1];
      expect(update.$addToSet.pendingImageCleanup.$each).toEqual([ownImage]);
      expect(update.$set.cleanupNextAt).toBeInstanceOf(Date);
      expect(update.$inc.version).toBe(1);
      expect(update.$set["locales.bg"].category).toBe("Branding");
    } finally { connection.mockRestore(); }
  });
  it("does not allow clearing an existing category during an update", async () => {
    const hero = ownImage.replace("/inline-0/", "/hero/");
    const thumbnail = ownImage.replace("/inline-0/", "/thumbnail/");
    const previous = { _id: id, version: 2, heroUrl: hero, thumbnailUrl: thumbnail, locales: { bg: { title: "Example", category: "Branding", html: "<p>Hello</p>", seoTitle: "Example", seoDescription: "Description", heroAlt: "Hero", thumbnailAlt: "Thumbnail" } } };
    const input = { locale: "bg", title: "Example", category: "", html: "<p>Hello</p>", seoTitle: "Example", seoDescription: "Description", heroAlt: "Hero", thumbnailAlt: "Thumbnail", version: 2 };
    const findOne = vi.fn().mockResolvedValue(previous);
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: () => ({ findOne }) } } as never);
    try {
      await expect(updateArticle(id.toHexString(), input, [], id)).rejects.toMatchObject({ status: 400 });
      expect(findOne).toHaveBeenCalledTimes(1);
    } finally { connection.mockRestore(); }
  });
  it("allows an uncategorized legacy article to save and requires a category for its first English translation", async () => {
    const hero = ownImage.replace("/inline-0/", "/hero/");
    const thumbnail = ownImage.replace("/inline-0/", "/thumbnail/");
    const old = { title: "Example", html: "<p>Hello</p>", seoTitle: "Example", seoDescription: "Description", heroAlt: "Hero", thumbnailAlt: "Thumbnail" };
    const previous = { _id: id, version: 2, heroUrl: hero, thumbnailUrl: thumbnail, locales: { bg: old } };
    const current = { ...previous, version: 3 };
    const findOne = vi.fn().mockResolvedValueOnce(previous).mockResolvedValueOnce(current).mockResolvedValueOnce(previous);
    const findOneAndUpdate = vi.fn().mockResolvedValue(previous);
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: () => ({ findOne, findOneAndUpdate }) } } as never);
    const input = { title: "Example", html: "<p>Hello</p>", seoTitle: "Example", seoDescription: "Description", heroAlt: "Hero", thumbnailAlt: "Thumbnail", version: 2, category: "" };
    try {
      await updateArticle(id.toHexString(), { ...input, locale: "bg" }, [], id);
      expect(findOneAndUpdate.mock.calls[0][1].$set["locales.bg"].category).toBeUndefined();
      await expect(updateArticle(id.toHexString(), { ...input, locale: "en", subtitle: "English subtitle" }, [], id)).rejects.toMatchObject({ status: 400 });
      expect(findOneAndUpdate).toHaveBeenCalledTimes(1);
    } finally { connection.mockRestore(); }
  });
  it("pages through storage and deletes only aged, unreferenced article images", async () => {
    vi.stubEnv("BLOG_GCS_BUCKET", "blog-test");
    vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
    const base = `blog/${id.toHexString()}`;
    const live = `${base}/inline-0/${"a".repeat(64)}-${"b".repeat(16)}.webp`;
    const orphan = `${base}/inline-1/${"c".repeat(64)}-${"d".repeat(16)}.webp`;
    const missing = `blog/507f1f77bcf86cd799439012/hero/${"e".repeat(64)}-${"f".repeat(16)}.webp`;
    const recent = `${base}/inline-2/${"1".repeat(64)}-${"2".repeat(16)}.webp`;
    const invalid = "blog/notes.txt";
    const oldTime = new Date(Date.now() - 60 * 60_000).toISOString();
    const getFiles = vi.fn(async (options: { pageToken?: string }) => options.pageToken
      ? [[{ name: missing, metadata: { timeCreated: oldTime } }, { name: recent, metadata: { timeCreated: new Date().toISOString() } }, { name: invalid, metadata: { timeCreated: oldTime } }], null]
      : [[{ name: live, metadata: { timeCreated: oldTime } }, { name: orphan, metadata: { timeCreated: oldTime } }], { pageToken: "next" }]);
    const remove = vi.fn().mockResolvedValue(undefined);
    const bucket = vi.spyOn(Storage.prototype, "bucket").mockReturnValue({ getFiles, file: vi.fn(() => ({ delete: remove })) } as never);
    const article = { _id: id, heroUrl: ownImage, thumbnailUrl: ownImage, locales: { bg: { html: `<p><img src="${ownImage}" alt="Live"></p>` } } };
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: (name: string) => ({ find: () => ({ async *[Symbol.asyncIterator]() { if (name === appConfig.blog.collection) yield article; } }) }) } } as never);
    try {
      const audit = await auditBlogImages();
      expect(audit.candidates.map((candidate) => candidate.key)).toEqual([orphan, missing]);
      expect(audit.recent).toBe(1);
      expect(audit.invalidKeys).toEqual([invalid]);
      expect(audit.foreignReferences).toEqual([]);
      await expect(deleteAuditedImages("0".repeat(64))).rejects.toMatchObject({ status: 409 });
      expect(await deleteAuditedImages(audit.digest)).toEqual({ deleted: 2, failed: 0 });
      expect(remove).toHaveBeenCalledTimes(2);
      expect(getFiles).toHaveBeenCalledWith(expect.objectContaining({ prefix: "blog/", autoPaginate: false }));
    } finally { bucket.mockRestore(); connection.mockRestore(); }
  });
  it("removes the article after the first sweep and keeps a marker for the second", async () => {
    vi.stubEnv("BLOG_GCS_BUCKET", "blog-test");
    vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
    vi.stubEnv("AUTH_MONGODB_URI", "mongodb://127.0.0.1");
    const events: string[] = [];
    const article = { _id: id, version: 1, state: "active", cleanupClaim: "" };
    let removed = false;
    let marker: { _id: ObjectId; dueAt: Date; cleanupClaim?: string } | null = null;
    const getFiles = vi.fn()
      .mockResolvedValueOnce([[{ name: `blog/${id.toHexString()}/hero/file.webp`, delete: vi.fn(async () => { events.push("gcs-delete"); }) }]])
      .mockResolvedValueOnce([[]])
      .mockResolvedValueOnce([[]]);
    const bucket = vi.spyOn(Storage.prototype, "bucket").mockReturnValue({ getFiles } as never);
    const collection = {
      createIndex: vi.fn().mockResolvedValue("index"),
      findOne: vi.fn(async () => removed ? null : article),
      find: vi.fn(() => ({ async *[Symbol.asyncIterator]() { /* No foreign references. */ }, toArray: async () => [] })),
      findOneAndUpdate: vi.fn(async (_filter: unknown, update: { $set: Record<string, unknown>; $inc?: Record<string, number> }) => {
        Object.assign(article, update.$set);
        if (update.$inc?.version) article.version += update.$inc.version;
        return { ...article };
      }),
      updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 }),
      deleteOne: vi.fn(async () => { expect(marker).not.toBeNull(); events.push("mongo-delete"); removed = true; return { deletedCount: 1 }; }),
    };
    const markerCollection = {
      createIndex: vi.fn().mockResolvedValue("index"),
      findOne: vi.fn(async () => marker),
      find: vi.fn(() => ({ toArray: async () => marker ? [{ _id: id }] : [] })),
      updateOne: vi.fn(async (_filter: unknown, update: { $setOnInsert?: { _id: ObjectId; dueAt: Date } }) => { if (!marker && update.$setOnInsert) marker = { ...update.$setOnInsert }; return { matchedCount: 1 }; }),
      findOneAndUpdate: vi.fn(async (_filter: unknown, update: { $set: { cleanupClaim: string } }) => { if (!marker) return null; marker.cleanupClaim = update.$set.cleanupClaim; return { ...marker }; }),
      deleteOne: vi.fn(async () => { marker = null; events.push("marker-delete"); return { deletedCount: 1 }; }),
    };
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: (name: string) => name === appConfig.blog.cleanupCollection ? markerCollection : collection } } as never);
    try {
      expect(await deleteArticle(id.toHexString(), 1)).toEqual({ complete: false, remaining: 0 });
      expect(removed).toBe(true);
      expect(marker).toMatchObject({ _id: id, dueAt: expect.any(Date) });
      expect(await deleteArticle(id.toHexString(), 1)).toEqual({ complete: false, remaining: 0 });
      marker!.dueAt = new Date(Date.now() - 1);
      removed = false;
      article.state = "active";
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try { await processDueBlogCleanup(); } finally { error.mockRestore(); }
      expect(marker).not.toBeNull();
      expect(getFiles).toHaveBeenCalledTimes(2);
      removed = true;
      await processDueBlogCleanup();
      expect(await deleteArticle(id.toHexString(), 1)).toEqual({ complete: true, remaining: 0 });
      expect(events).toEqual(["gcs-delete", "mongo-delete", "marker-delete"]);
    } finally { bucket.mockRestore(); connection.mockRestore(); }
  });
  it("keeps a failed GCS deletion hidden and available for retry", async () => {
    vi.stubEnv("BLOG_GCS_BUCKET", "blog-test");
    vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
    const article = { _id: id, version: 1, state: "active", cleanupClaim: "" };
    const bucket = vi.spyOn(Storage.prototype, "bucket").mockReturnValue({ getFiles: vi.fn().mockRejectedValue(new Error("storage unavailable")) } as never);
    const collection = {
      findOne: vi.fn(async () => article),
      find: vi.fn(() => ({ async *[Symbol.asyncIterator]() { /* No foreign references. */ } })),
      findOneAndUpdate: vi.fn(async (_filter: unknown, update: { $set: Record<string, unknown>; $inc?: { version?: number } }) => { Object.assign(article, update.$set); article.version += update.$inc?.version ?? 0; return { ...article }; }),
      updateOne: vi.fn().mockResolvedValue({ matchedCount: 1 }),
      deleteOne: vi.fn(),
    };
    const markerCollection = { updateOne: vi.fn() };
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: (name: string) => name === appConfig.blog.cleanupCollection ? markerCollection : collection } } as never);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await deleteArticle(id.toHexString(), 1)).toEqual({ complete: false, remaining: 0 });
      expect(article.state).toBe("deleting");
      expect(collection.deleteOne).not.toHaveBeenCalled();
      expect(markerCollection.updateOne).not.toHaveBeenCalled();
    } finally { error.mockRestore(); bucket.mockRestore(); connection.mockRestore(); }
  });
  it("does not start a legacy deletion if the migration guard cannot be stored", async () => {
    vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
    const article = { _id: id, version: 1, state: "active", legacyId: id.toHexString() };
    const collection = {
      findOne: vi.fn(async () => article),
      find: vi.fn(() => ({ async *[Symbol.asyncIterator]() { /* No foreign references. */ } })),
      findOneAndUpdate: vi.fn(),
    };
    const control = { updateOne: vi.fn().mockResolvedValue({ matchedCount: 0 }) };
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: (name: string) => name === "adminControl" ? control : collection } } as never);
    try {
      await expect(deleteArticle(id.toHexString(), 1)).rejects.toMatchObject({ status: 503 });
      expect(article.state).toBe("active");
      expect(collection.findOneAndUpdate).not.toHaveBeenCalled();
    } finally { connection.mockRestore(); }
  });
  it("blocks unrestricted legacy import after deletion and reuse of a cleanup marker", async () => {
    const collection = { createIndex: vi.fn().mockResolvedValue("index"), findOne: vi.fn().mockResolvedValue(null) };
    const markerCollection = { createIndex: vi.fn().mockResolvedValue("index"), findOne: vi.fn().mockResolvedValue({ _id: id }) };
    const control = { findOne: vi.fn().mockResolvedValue({ blogMigrationClosed: true }) };
    const connection = vi.spyOn(db, "authConnection").mockResolvedValue({ db: { collection: (name: string) => name === "adminControl" ? control : name === appConfig.blog.cleanupCollection ? markerCollection : collection } } as never);
    const raw = { _id: id } as LegacyArticle;
    try {
      await expect(importLegacyArticle(raw, id, [], "")).rejects.toMatchObject({ status: 409 });
      await expect(importLegacyArticle(raw, id, [], "", new Set([id.toHexString()]))).rejects.toMatchObject({ status: 409 });
      expect(markerCollection.findOne).toHaveBeenCalledTimes(1);
    } finally { connection.mockRestore(); }
  });
});

const migrationIntegration = process.env.AUTH_TEST_MONGODB_URI ? describe : describe.skip;

// The migration downloads images from the old host: the URL checks are the only barrier against fetching from
// another server or escaping the legacy image folder.
migrationIntegration("legacy blog migration on an isolated local replica set", () => {
  const prefix = appConfig.blog.legacyImagePrefix;
  const authName = "wct_migration_auth_" + randomBytes(5).toString("hex");
  const legacyName = "legacy_blog_" + randomBytes(5).toString("hex");
  const owner = new ObjectId();
  let png: Buffer, gif: Buffer;
  const article = (overrides: Partial<LegacyArticle> = {}): LegacyArticle => ({
    _id: new ObjectId(), articleTitle: "A legacy article", articleImage: prefix + "hero.png", articleThumbnailImage: prefix + "thumb.png",
    // The inline image has no alt text: the migration must fall back to the article's alt text.
    articleAlt: "Legacy picture", articleContent: `<p>Hello <img src="${prefix}inline.png"></p>`,
    articleMetaTitle: "A legacy article", articleMetaDescription: "A short description", dateCreated: "2024-05-01T10:00:00Z", ...overrides,
  });

  beforeAll(async () => {
    png = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ef7f1a" } }).png().toBuffer();
    gif = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#749728" } }).gif().toBuffer();
  });
  beforeEach(async () => {
    vi.stubEnv("AUTH_MONGODB_URI", process.env.AUTH_TEST_MONGODB_URI!);
    vi.stubEnv("AUTH_DB_NAME", authName);
    vi.stubEnv(appConfig.blog.bucketEnv, "wct-migration-test");
    const { db: auth, client } = await authConnection();
    await authCollections(auth).control.updateOne({ _id: "singleton" }, { $set: { ownerUserId: owner }, $unset: { blogMigrationClosed: "" } }, { upsert: true });
    await client.db(legacyName).collection(appConfig.blog.collection).deleteMany({});
  });
  afterAll(async () => {
    const { client } = await authConnection().catch(() => ({ client: undefined }));
    await client?.db(authName).dropDatabase();
    await client?.db(legacyName).dropDatabase();
    await closeAuthConnection();
  });

  async function migrate(records: object[], execute = false, allowed?: ReadonlySet<string>) {
    const { client } = await authConnection();
    if (records.length) await client.db(legacyName).collection(appConfig.blog.collection).insertMany(records as never[]);
    const images: Record<string, () => Response> = {
      "hero.png": () => new Response(new Uint8Array(png)), "thumb.png": () => new Response(new Uint8Array(png)), "inline.png": () => new Response(new Uint8Array(png)),
      "animated.gif": () => new Response(new Uint8Array(gif)), "missing.png": () => new Response("gone", { status: 404 }),
      "huge.png": () => new Response(new Uint8Array(appConfig.blog.maxFileBytes + 1)),
      "offline.png": () => { throw new TypeError("fetch failed"); },
    };
    const fetched: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      fetched.push(url);
      expect(init?.redirect).toBe("manual");
      return (images[url.slice(prefix.length)] ?? (() => new Response("", { status: 404 })))();
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runMigration(legacyName, execute, allowed);
      const result = info.mock.calls.find(([message]) => message === "Blog migration result")?.[1];
      const reasons = warn.mock.calls.map(([, detail]) => (detail as { reason: string }).reason);
      return { result, reasons, fetched };
    } finally {
      fetchSpy.mockRestore(); info.mockRestore(); warn.mockRestore();
      process.exitCode = undefined;
    }
  }

  it("refuses protected or identical database names and an unconfigured target", async () => {
    for (const name of ["wct_2026_live", "admin", "Local", "bad name", ""]) {
      await expect(runMigration(name)).rejects.toThrow("Invalid legacy database name");
    }
    await expect(runMigration(authName)).rejects.toThrow("Source and destination databases must differ");
    vi.stubEnv(appConfig.blog.bucketEnv, "");
    await expect(runMigration(legacyName)).rejects.toThrow("Blog bucket name is not configured");
    vi.stubEnv(appConfig.blog.bucketEnv, "wct-migration-test");
    const { db: auth } = await authConnection();
    await authCollections(auth).control.updateOne({ _id: "singleton" }, { $unset: { ownerUserId: "" } });
    await expect(runMigration(legacyName)).rejects.toThrow("Blog migration requires an active owner");
  });

  it("checks a valid article in a dry run and never fetches outside the legacy image folder", async () => {
    const { result, reasons, fetched } = await migrate([
      article(),
      article({ articleImage: "https://evil.test/hero.png" }),
      article({ articleImage: prefix + "../secrets.png" }),
      article({ articleThumbnailImage: prefix + "folder%2Fthumb.png" }),
      article({ articleImage: prefix + "hero.png?download=1" }),
      article({ articleContent: `<p><img src="https://user:pass@${new URL(prefix).host}/x.png" alt="x"></p>` }),
      article({ articleImage: prefix + "animated.gif" }),
      article({ articleImage: prefix + "missing.png" }),
      article({ articleImage: prefix + "huge.png" }),
      article({ dateCreated: "not a date" }),
      { _id: "not-an-object-id", articleTitle: "Broken" },
      article({ articleImage: 42 as never }),
      article({ articleContent: `<p>${`<img src="${prefix}inline.png" alt="x">`.repeat(appConfig.blog.maxImages)}</p>` }),
      article({ articleImage: prefix + "offline.png" }),
    ]);
    expect(result).toEqual({ mode: "dry-run", checked: 1, imported: 0, skipped: 0, failed: 13 });
    expect(reasons).toEqual(expect.arrayContaining(["Invalid legacy image URL", "Invalid legacy image format", "Legacy image unavailable", "Legacy image too large",
      "Invalid legacy article", "Too many legacy images", "Validation or network failure"]));
    expect(reasons.filter((reason) => reason === "Invalid legacy image URL")).toHaveLength(6);
    expect(fetched.every((url) => url.startsWith(prefix) && !url.includes(".."))).toBe(true);
  });

  it("limits a closed migration to the explicitly allowed articles and skips ones already imported", async () => {
    const { db: auth } = await authConnection();
    await authCollections(auth).control.updateOne({ _id: "singleton" }, { $set: { blogMigrationClosed: true } });
    await expect(runMigration(legacyName, true)).rejects.toThrow("Legacy migration requires an explicit allowed ID list");
    const done = article(), other = article();
    await auth.collection(appConfig.blog.collection).insertOne({ legacyId: done._id.toHexString() });
    const { result, fetched } = await migrate([done, other, { _id: "legacy-string-id" }], true, new Set([done._id.toHexString()]));
    expect(result).toEqual({ mode: "execute", checked: 0, imported: 0, skipped: 2, failed: 1 });
    expect(fetched).toEqual([]);
  });
});

// Admin writes are the only way to change public content: the origin, CSRF and upload limits must hold
// before any article or storage work starts.
migrationIntegration("blog admin request guards on an isolated local replica set", () => {
  const origin = testOrigin;
  const authName = "wct_blog_admin_" + randomBytes(5).toString("hex");
  const api = appConfig.paths.blogApi + "/admin";
  const app = createApp((_req, res) => { res.status(404).end(); }, () => true);
  let cookie = "", csrf = "";

  beforeEach(async () => {
    vi.stubEnv("AUTH_MONGODB_URI", process.env.AUTH_TEST_MONGODB_URI!);
    vi.stubEnv("AUTH_DB_NAME", authName);
    vi.stubEnv("SITE_URL", origin);
    vi.stubEnv(appConfig.blog.bucketEnv, "wct-blog-admin-test");
    if (cookie) return;
    const { db: auth } = await authConnection();
    const userId = new ObjectId(), now = new Date();
    await authCollections(auth).users.insertOne({ _id: userId, email: "blog-admin@example.test", passwordHash: "unused", username: "Blog",
      status: "active", authGeneration: 0, createdAt: now, updatedAt: now });
    const raw = await createSession(userId, 0, "Test");
    const session = await authCollections(auth).sessions.findOne({ _id: tokenHash(raw) });
    cookie = authCookieConfig().name + "=" + raw;
    csrf = csrfToken(session!, "private");
  });
  afterAll(async () => {
    const { client } = await authConnection().catch(() => ({ client: undefined }));
    await client?.db(authName).dropDatabase();
    await closeAuthConnection();
  });

  const write = () => request(app).post(api).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf);
  const articleCount = async () => (await authConnection()).db.collection(appConfig.blog.collection).countDocuments();

  it("refuses writes from another origin, a cross-site fetch or without the CSRF token", async () => {
    await request(app).post(api).set("Origin", "http://evil.test").set("Cookie", cookie).set("x-csrf-token", csrf).field("title", "x").expect(403);
    await write().set("Sec-Fetch-Site", "cross-site").field("title", "x").expect(403);
    await request(app).post(api).set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", "forged").field("title", "x").expect(403);
    await request(app).delete(api + "/507f1f77bcf86cd799439011").set("Origin", "http://evil.test").set("Cookie", cookie).set("x-csrf-token", csrf).send({ version: 1 }).expect(403);
    expect(await articleCount()).toBe(0);
  });

  it("rejects non-multipart, duplicate, excessive and oversized uploads before creating an article", async () => {
    await write().send({ title: "x" }).expect(415, { error: "Multipart form required" });
    const duplicate = await write().field("title", "a").field("title", "b").expect(413, { error: "Invalid form fields", code: "invalid_fields" });
    expect(duplicate.headers.connection).toBe("close");
    let fields = write();
    for (let index = 0; index <= 10; index++) fields = fields.field("field" + index, "x");
    await fields.expect(413, { error: "Too many fields", code: "invalid_fields" });
    expect(await articleCount()).toBe(0);
  });

  it("rejects more images than an article may hold", async () => {
    let images = write();
    for (let index = 0; index <= appConfig.blog.maxImages; index++) images = images.attach("inline-" + index, Buffer.from([index]), "image.webp");
    await images.expect(413, { error: "Too many images", code: "too_many_images" });
    expect(await articleCount()).toBe(0);
  });

  it("rejects an oversized image", async () => {
    await write().attach("hero", Buffer.alloc(appConfig.blog.maxFileBytes + 1), "hero.webp").expect(413, { error: "Image too large", code: "file_too_large" });
    expect(await articleCount()).toBe(0);
  });

  describe("multipart boundaries", () => {
    const { maxFileBytes, maxTotalBytes, maxRequestBytes, maxHtmlBytes, maxFields, maxImages } = appConfig.blog;
    const upload = (method: "post" | "put") => request(app)[method](method === "post" ? api : api + "/" + id)
      .set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf);
    const saved = { slug: "saved" } as Awaited<ReturnType<typeof createArticle>>;
    const boundary = "wct-form";
    const field = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\na\r\n--${boundary}--\r\n`);
    const multipart = `multipart/form-data; boundary=${boundary}`;
    beforeEach(() => {
      vi.spyOn(blog, "createArticle").mockResolvedValue(saved);
      vi.spyOn(blog, "updateArticle").mockResolvedValue(saved);
    });
    afterEach(() => vi.restoreAllMocks());

    for (const method of ["post", "put"] as const) {
      const success = method === "post" ? 201 : 200;
      it.each([-1, 0, 1])(`${method} counts file, text, decoded and wire bytes at limit %i`, async (delta) => {
        const accepted = delta <= 0;
        const expected = accepted ? success : 413;
        const file = Buffer.alloc(maxFileBytes);
        const first = await upload(method).attach("hero", Buffer.alloc(maxFileBytes + delta), "a.webp").expect(expected);
        const second = await upload(method).field("html", "x".repeat(maxHtmlBytes + delta)).expect(expected);
        const text = "Блог\r\n🌱";
        const lastSize = maxTotalBytes - file.length * 2 - Buffer.byteLength(text) + delta;
        const third = await upload(method).field("title", text).attach("hero", file, "a.webp")
          .attach("thumbnail", file, "b.webp").attach("inline-0", Buffer.alloc(lastSize), "c.webp").expect(expected);
        const wire = Buffer.alloc(maxRequestBytes + delta, 32);
        field.copy(wire);
        // For a known oversized length the server may respond before the client finishes writing.
        // Send just the headers and prefix in that case. The chunked test exercises all bytes.
        const fourth = await upload(method).set("Content-Type", multipart).set("Content-Length", String(wire.length))
          .send(accepted ? wire : field).expect(expected);
        const calls = method === "post" ? vi.mocked(blog.createArticle).mock.calls
          : vi.mocked(blog.updateArticle).mock.calls.map(([, input, files]) => [input, files] as const);
        if (accepted) {
          expect(calls).toHaveLength(4);
          expect(calls[0][1][0].bytes).toHaveLength(maxFileBytes + delta);
          expect(calls[1][0].html).toHaveLength(maxHtmlBytes + delta);
          expect(calls[2][0].title).toBe(text);
          expect(calls[2][1].map((item) => item.bytes.length)).toEqual([file.length, file.length, lastSize]);
          expect(calls[3][0].title).toBe("a");
        } else {
          expect([first, second, third, fourth].map((r) => r.body.code)).toEqual([
            "file_too_large", "field_too_large", "form_too_large", "request_too_large",
          ]);
          expect(calls).toHaveLength(0);
        }
      }, 20000);

      it(`${method} permits all 30 parts and rejects the first excess part independently`, async () => {
        const form = (fields: number, images: number) => {
          let pending = upload(method);
          for (let i = 0; i < fields; i++) pending = pending.field("field" + i, "value");
          for (let i = 0; i < images; i++) pending = pending.attach("inline-" + i, Buffer.from([i]), "i.webp");
          return pending;
        };
        const [bad, good] = await Promise.all([form(maxFields, maxImages + 1), form(maxFields, maxImages)]);
        expect([bad.status, bad.body.code, good.status]).toEqual([413, "too_many_images", success]);
        await form(maxFields + 1, maxImages).expect(413);
        await upload(method).set("Content-Type", "multipart/form-data").send("broken").expect(400);
        await upload(method).set("Content-Type", multipart).send(field.subarray(0, -12)).expect(400);
        await form(1, 1).expect(success);
        expect(method === "post" ? blog.createArticle : blog.updateArticle).toHaveBeenCalledTimes(2);
      });
    }

    it("bounds chunked requests, incomplete uploads and idle connections on the same server", async () => {
      expect(appConfig.blog).toMatchObject({ uploadReceiveMilliseconds: 240000, uploadIdleMilliseconds: 30000,
        uploadDrainMilliseconds: 2000, uploadDrainBytes: 1024 * 1024, maxRequestBytes: 21 * 1024 * 1024 });
      const server = app.listen(0, appConfig.testHost);
      await once(server, "listening");
      const address = server.address() as AddressInfo;
      function send(parts: Buffer[], finish = true) {
        return new Promise<{ status: number; code?: string }>((resolve, reject) => {
          const req = httpRequest({ host: appConfig.testHost, port: address.port, path: api, method: "POST",
            headers: { Origin: origin, Cookie: cookie, "x-csrf-token": csrf, "Content-Type": multipart } }, (res) => {
            let text = "";
            res.setEncoding("utf8").on("data", (chunk) => { text += chunk; });
            res.once("end", () => {
              try { resolve({ status: res.statusCode!, code: JSON.parse(text).code }); }
              catch (error) { reject(error); }
            });
          });
          req.once("error", reject);
          for (const part of parts) req.write(part);
          if (finish) req.end();
        });
      }
      try {
        const start = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="hero"; filename="a.png"\r\n\r\n`);
        const end = Buffer.from(`\r\n--${boundary}--\r\n`);
        const full = Buffer.alloc(maxFileBytes);
        expect(await send([start, full, Buffer.from("x"), end])).toMatchObject({ status: 413, code: "file_too_large" });
        expect(await send([start, full, end])).toMatchObject({ status: 201 });
        const rest = Buffer.alloc(maxRequestBytes - field.length, 32);
        expect(await send([field, rest, Buffer.from("x")])).toMatchObject({ status: 413, code: "request_too_large" });
        expect(await send([field, rest])).toMatchObject({ status: 201 });
        const aborted = new Promise<void>((resolve) => {
          server.once("request", (incoming) => {
            incoming.once("aborted", resolve);
            // Observe the server consuming the body without starting it before the auth check.
            incoming.once("resume", () => incoming.once("data", () => partial.destroy()));
          });
        });
        const partial = httpRequest({ host: appConfig.testHost, port: address.port, path: api, method: "POST",
          headers: { Origin: origin, Cookie: cookie, "x-csrf-token": csrf, "Content-Type": multipart } });
        partial.on("error", () => { /* The client aborts deliberately. */ });
        partial.write(start);
        partial.write(full.subarray(0, full.length / 2));
        await aborted;
        expect(await send([field])).toMatchObject({ status: 201 });
        const original = { ...appConfig.blog };
        try {
          Object.assign(appConfig.blog, { uploadIdleMilliseconds: 60, uploadDrainMilliseconds: 100 });
          expect(await send([start], false)).toEqual({ status: 408, code: "upload_timeout" });
          Object.assign(appConfig.blog, { uploadIdleMilliseconds: 500, uploadReceiveMilliseconds: 70 });
          expect(await send([start], false)).toEqual({ status: 408, code: "upload_timeout" });
        } finally {
          Object.assign(appConfig.blog, { uploadIdleMilliseconds: original.uploadIdleMilliseconds,
            uploadReceiveMilliseconds: original.uploadReceiveMilliseconds, uploadDrainMilliseconds: original.uploadDrainMilliseconds });
        }
        expect(await send([field])).toMatchObject({ status: 201 });
        expect(blog.createArticle).toHaveBeenCalledTimes(4);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    }, 15000);
  });

  describe("article images in isolated storage", () => {
    const actor = new ObjectId();
    const images = new Map<string, Buffer>();
    const fields = { locale: "bg", title: "Test", subtitle: "Details", category: "UX", html: "<p>Example</p>",
      seoTitle: "Test", seoDescription: "Article", heroAlt: "Hero", thumbnailAlt: "Thumb" };
    const submission = () => ({ ...fields, createKey: randomUUID() });
    let png: Buffer;
    const uploadFiles = () => ["hero", "thumbnail"].map((name) => ({ name, bytes: png }));
    const store = {
      file: (name: string) => ({
        name,
        save: async (bytes: Buffer) => { images.set(name, bytes); },
        delete: async () => { images.delete(name); },
        getMetadata: async () => [{ size: images.get(name)?.length, contentType: "image/webp", generation: "1" }],
        createReadStream: () => Readable.from([images.get(name)!]),
      }),
      getFiles: async ({ prefix }: { prefix: string }) => [Array.from(images.keys()).filter((name) => name.startsWith(prefix)).map((name) => ({ name, delete: async () => { images.delete(name); } }))],
    };
    beforeAll(async () => {
      png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "blue" } }).png().toBuffer();
    });
    beforeEach(async () => {
      images.clear();
      vi.spyOn(Storage.prototype, "bucket").mockReturnValue(store as never);
      vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "");
      const { db: database } = await authConnection();
      expect(database.databaseName).toBe(authName);
      await database.collection(appConfig.blog.collection).deleteMany({});
      await database.collection(appConfig.blog.cleanupCollection).deleteMany({});
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      const { db: database } = await authConnection();
      if (database.databaseName !== authName) throw new Error("Unexpected blog test database");
      await database.collection(appConfig.blog.collection).deleteMany({});
    });

    it("stores WebP once, edits only the chosen language and preserves referenced images", async () => {
      const input = submission();
      const article = await createArticle(input, uploadFiles(), actor);
      const articleId = article._id.toHexString();
      const original = objectKey(article.heroUrl);
      expect(images.size).toBe(2);
      expect((await sharp(images.get(original)).metadata()).format).toBe("webp");
      expect((await createArticle(input, uploadFiles().reverse(), actor))._id).toEqual(article._id);
      expect(await articleCount()).toBe(1);
      expect((await blog.listArticles("en")).total).toBe(0);
      expect(await blog.getArticle(article.slug, "en")).toBeNull();
      const translation = { ...fields, locale: "en", version: 1, title: "English", html: `<p>Text <img src="${article.heroUrl}" alt="picture"></p>` };
      await expect(updateArticle(articleId, translation, uploadFiles(), actor)).rejects.toMatchObject({ status: 400, code: "translation_files" });
      await updateArticle(articleId, translation, [], actor);
      await expect(updateArticle(articleId, translation, [], actor)).rejects.toMatchObject({ status: 409 });
      const edited = await updateArticle(articleId, { ...fields, version: 2, html: '<p>Photo <img src="pending:inline-0" alt="Test"></p>' },
        [{ name: "hero", bytes: png }, { name: "inline-0", bytes: png }], actor);
      expect(edited.version).toBe(3);
      expect(edited.locales.bg.html).not.toContain("pending:");
      expect(images.has(original)).toBe(true);
      expect((await blog.getArticle(article.slug, "en"))?.locales.en?.title).toBe("English");
      expect((await blog.listArticles("bg")).rows[0].locales.bg.html).toBeUndefined();
      expect((await blog.listArticles("en")).total).toBe(1);
      await expect(blog.listArticles("bg", 2)).rejects.toMatchObject({ status: 404 });
      await expect(blog.listArticles("en", 0)).rejects.toMatchObject({ status: 404 });
      expect(await blog.getArticle("invalid slug", "bg")).toBeNull();
      await updateArticle(articleId, { ...fields, locale: "en", version: 3 }, [], actor);
      expect(images.has(original)).toBe(false);
      expect(await adminArticle(articleId)).toMatchObject({ version: 4 });
      await request(app).get(api).set("Cookie", cookie).expect(200);
      await request(app).get(api + "/" + articleId).set("Cookie", cookie).expect(200);
    });

    it("discards partially uploaded images and distinguishes invalid files and resolution", async () => {
      const bad = await write().field({ ...fields, createKey: randomUUID() }).attach("hero", png, "a.png")
        .attach("thumbnail", Buffer.from("invalid"), "b.png").expect(400);
      expect(bad.body.code).toBe("invalid_image");
      expect(images.size).toBe(0);
      const pixels = (width: number) => sharp({ create: { width, height: 4000, channels: 3, background: "green" } }).png().toBuffer();
      const large = await pixels(6001);
      await expect(createArticle(submission(), [{ name: "hero", bytes: large }], actor)).rejects.toMatchObject({ status: 413, code: "image_too_many_pixels" });
      const files = uploadFiles();
      files[0].bytes = await pixels(6000);
      const saved = await createArticle(submission(), files, actor);
      expect((await sharp(images.get(objectKey(saved.heroUrl))).metadata()).width).toBe(2400);
      expect(await articleCount()).toBe(1);
    }, 20000);

    it("refuses an oversized converted file and never leaves partial objects", async () => {
      const encode = vi.spyOn(sharp.prototype, "toBuffer").mockResolvedValueOnce(Buffer.alloc(appConfig.blog.maxFileBytes + 1) as never);
      try {
        await expect(createArticle(submission(), uploadFiles(), actor)).rejects.toMatchObject({ status: 413, code: "processed_too_large" });
      } finally { encode.mockRestore(); }
      expect(images.size).toBe(0);
      expect(await articleCount()).toBe(0);
    });

    it("confirms only an identical create retry, including the original actor, text, files and version", async () => {
      const input = submission();
      const saved = await createArticle(input, uploadFiles(), actor);
      const articleId = saved._id.toHexString();
      const other = await sharp(png).negate().png().toBuffer();
      // HTTP retries use the authenticated actor. A key from another admin is never a successful retry.
      await write().field(input).attach("hero", png, "a.png").attach("thumbnail", png, "b.png").expect(409);
      const own = submission();
      const post = (title: string, thumbnail: Buffer) => write().field({ ...own, title })
        .attach("hero", png, "a.png").attach("thumbnail", thumbnail, "b.png");
      const first = await post(own.title, png).expect(201);
      const again = await post(own.title, png).expect(201);
      expect(again.body.article._id).toBe(first.body.article._id);
      expect(again.body.article).not.toHaveProperty("createFingerprint");
      await post("Changed title", png).expect(409);
      await post(own.title, other).expect(409);
      await expect(createArticle(input, [], actor)).rejects.toMatchObject({ status: 409 });
      expect(await articleCount()).toBe(2);
      expect(images.size).toBe(4);
      expect((await adminArticle(articleId))?.locales.bg.title).toBe(input.title);
      for (const article of [saved, await adminArticle(articleId), await blog.getArticle(saved.slug, "bg"),
        ...(await adminArticles()), ...(await blog.listArticles("bg")).rows]) {
        expect(article).not.toHaveProperty("createFingerprint");
      }
      const updated = await updateArticle(articleId, { ...fields, version: 1, title: "Later edit" }, [], actor);
      expect(updated).not.toHaveProperty("createFingerprint");
      await expect(createArticle(input, uploadFiles(), actor)).rejects.toMatchObject({ status: 409 });
      const { db: database } = await authConnection();
      await database.collection(appConfig.blog.collection).updateOne({ createKey: own.createKey }, { $unset: { createFingerprint: "" } });
      await post(own.title, png).expect(409);
    });

    it("keeps the winning images after concurrent creates and lost database acknowledgements", async () => {
      const input = submission();
      const [left, right] = await Promise.all([createArticle(input, uploadFiles(), actor), createArticle(input, uploadFiles(), actor)]);
      expect(left._id).toEqual(right._id);
      expect(images.size).toBe(2);
      const insert = Collection.prototype.insertOne;
      const lostInsert = vi.spyOn(Collection.prototype, "insertOne").mockImplementationOnce(async function (this: Collection, doc, options) {
        await insert.call(this, doc, options);
        throw new Error("Lost insert acknowledgement");
      });
      const saved = await createArticle(submission(), uploadFiles(), actor);
      expect(lostInsert).toHaveBeenCalledOnce();
      expect(images.has(objectKey(saved.heroUrl))).toBe(true);
      expect(images.has(objectKey(saved.thumbnailUrl))).toBe(true);
      const change = Collection.prototype.findOneAndUpdate;
      const articleId = saved._id.toHexString();
      vi.spyOn(Collection.prototype, "findOneAndUpdate").mockImplementationOnce(async function (this: Collection, filter, update) {
        await change.call(this, filter, update);
        throw new Error("Lost update acknowledgement");
      });
      await expect(updateArticle(articleId, { ...fields, version: 1 }, [uploadFiles()[0]], actor)).rejects.toThrow("Lost update acknowledgement");
      const current = await adminArticle(articleId);
      expect(current?.version).toBe(2);
      expect(current?.heroUrl).not.toBe(saved.heroUrl);
      expect(images.has(objectKey(current!.heroUrl))).toBe(true);
      expect(await articleCount()).toBe(2);
    });

    it("discards rejected uploads but keeps them while a write is unconfirmed", async () => {
      const input = submission();
      const rejected = new MongoServerError({ code: 121, message: "Invalid document" });
      const insert = vi.spyOn(Collection.prototype, "insertOne").mockRejectedValueOnce(rejected);
      await expect(createArticle(input, uploadFiles(), actor)).rejects.toBe(rejected);
      expect(images.size).toBe(0);
      let delayed: blog.Article | undefined;
      insert.mockImplementationOnce(async (doc) => {
        delayed = doc as blog.Article;
        throw new Error("Unconfirmed");
      });
      await expect(createArticle(input, uploadFiles(), actor)).rejects.toThrow("Unconfirmed");
      expect(images.size).toBe(2);
      expect(await articleCount()).toBe(0);
      const { db: database } = await authConnection();
      await database.collection<blog.Article>(appConfig.blog.collection).insertOne(delayed!);
      const confirmed = await createArticle(input, uploadFiles(), actor);
      expect(confirmed._id).toEqual(delayed!._id);
      vi.spyOn(Collection.prototype, "findOneAndUpdate").mockRejectedValueOnce(rejected);
      await expect(updateArticle(confirmed._id.toHexString(), { ...fields, version: 1 }, uploadFiles(), actor)).rejects.toBe(rejected);
      expect(images.size).toBe(2);
      expect(images.has(objectKey(confirmed.heroUrl))).toBe(true);
      expect(images.has(objectKey(confirmed.thumbnailUrl))).toBe(true);
    });

    it("validates the submitted roles and never stores incomplete or ambiguous articles", async () => {
      const input = submission(), files = uploadFiles();
      for (const invalid of [{ locale: "en" }, { createKey: "bad" }, { category: "" }, { subtitle: "" }, { stray: 1 }]) {
        await expect(createArticle({ ...input, ...invalid }, files, actor)).rejects.toMatchObject({ status: 400 });
      }
      for (const invalid of [[files[0]], [files[0], files[0]], [{ name: "inline-0", bytes: png }], [{ name: "invalid", bytes: png }]]) {
        await expect(createArticle(input, invalid, actor)).rejects.toMatchObject({ status: 400 });
        expect(images.size).toBe(0);
      }
      await expect(updateArticle("invalid", fields, [], actor)).rejects.toMatchObject({ status: 400 });
      await expect(updateArticle(id.toHexString(), { ...fields, version: 0 }, [], actor)).rejects.toMatchObject({ status: 400 });
      await expect(updateArticle(id.toHexString(), { ...fields, version: 1 }, [], actor)).rejects.toMatchObject({ status: 404 });
      expect(await articleCount()).toBe(0);
    });

    it("serves only visible, size-checked WebP images and handles storage errors", async () => {
      const article = await createArticle(submission(), uploadFiles(), actor);
      const url = article.heroUrl, bytes = images.get(objectKey(url))!;
      await request(app).head(url).expect(200).expect("Content-Length", String(bytes.length));
      const image = await request(app).get(url).expect(200).expect("Content-Type", /image\/webp/);
      expect(image.body).toEqual(bytes);
      await request(app).get(url + "?query").expect(404);
      await request(app).get(ownImage).expect(404);
      await request(app).get(appConfig.paths.blogApi + appConfig.blog.imageRoute + "/invalid").expect(404);
      const metadata = { contentType: "image/webp", generation: "1", size: 2 };
      for (const bad of [{ size: 0 }, { size: 1.5 }, { size: appConfig.blog.maxFileBytes + 1 },
        { generation: "" }, { contentType: "text/plain" }, { contentEncoding: "gzip" }]) {
        vi.spyOn(blog, "blogImageFile").mockReturnValueOnce({ getMetadata: async () => [{ ...metadata, ...bad }] } as never);
        await request(app).get(url).expect(404);
      }
      for (const status of [404, 503]) {
        vi.spyOn(blog, "blogImageFile").mockReturnValueOnce({ getMetadata: async () => { throw { status }; } } as never);
        await request(app).get(url).expect(status).expect("Cache-Control", "no-store");
        vi.spyOn(blog, "blogImageFile").mockReturnValueOnce({ getMetadata: async () => [metadata] } as never)
          .mockReturnValueOnce({ createReadStream: () => new Readable({ read() { this.destroy(Object.assign(new Error(), { status })); } }) } as never);
        await request(app).get(url).expect(status);
      }
      vi.stubEnv(appConfig.blog.bucketEnv, "");
      await request(app).get(url).expect(503);
    });

    it("validates cleanup requests and never removes a file still referenced by another article", async () => {
      const current = await createArticle(submission(), uploadFiles(), actor);
      const other = await createArticle(submission(), uploadFiles(), actor);
      const { db: database } = await authConnection();
      const articles = database.collection(appConfig.blog.collection);
      const articleId = current._id.toHexString();
      const path = api + "/" + articleId;
      const headers = { Origin: origin, Cookie: cookie, "x-csrf-token": csrf };
      const cleanup = () => request(app).post(path + "/cleanup").set(headers).send({});
      const remove = () => request(app).delete(path).set(headers).send({ version: 1 });
      await request(app).get(api).expect(401);
      await request(app).get(path).expect(401);
      await request(app).put(path).expect(401);
      await request(app).post(path + "/cleanup").expect(401);
      await cleanup().expect(503);
      vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
      await cleanup().expect(200, { complete: true, remainingCount: 0 });
      await expect(blog.retryArticleImageCleanup("invalid")).rejects.toMatchObject({ status: 400 });
      await expect(blog.retryArticleImageCleanup(id.toHexString())).rejects.toMatchObject({ status: 404 });
      await expect(deleteArticle("invalid", 1)).rejects.toMatchObject({ status: 400 });
      await articles.updateOne({ _id: other._id }, { $set: { heroUrl: current.heroUrl } });
      await remove().expect(409);
      expect(images.size).toBe(4);
      await articles.updateOne({ _id: other._id }, { $set: { heroUrl: other.heroUrl } });
      const abandoned = current.heroUrl.replace("/hero/", "/inline-1/");
      const key = objectKey(abandoned);
      images.set(key, png);
      await articles.updateOne({ _id: current._id }, { $set: { pendingImageCleanup: [abandoned] } });
      await cleanup().expect(200, { complete: true, remainingCount: 0 });
      expect(images.has(key)).toBe(false);
      await remove().expect(202);
      expect(images.size).toBe(2);
      expect(await articleCount()).toBe(1);
      await request(app).delete(api + "/" + id).set(headers).send({ version: 1 }).expect(204);
    });

    it("imports only approved legacy records and blocks a second import while deletion is pending", async () => {
      const { db: database } = await authConnection();
      const control = authCollections(database).control;
      await control.updateOne({ _id: "singleton" }, { $set: { ownerUserId: actor, blogMigrationClosed: true } }, { upsert: true });
      const raw = { _id: new ObjectId(), articleTitle: "Old title", articleAlt: "Alt", articleContent: fields.html,
        articleMetaTitle: "SEO", articleMetaDescription: "Text", dateCreated: "2025-01-01" } as LegacyArticle;
      const legacy = raw._id.toHexString();
      const allowed = new Set([legacy]);
      const run = () => importLegacyArticle(raw, actor, uploadFiles(), fields.html, allowed);
      await expect(importLegacyArticle(raw, actor, [], fields.html)).rejects.toMatchObject({ status: 409 });
      expect(await run()).toBe(true);
      expect(await run()).toBe(false);
      expect(await blog.getLegacyArticle("bad")).toBeNull();
      expect(await blog.getLegacyArticle(legacy.toUpperCase())).toMatchObject({ slug: expect.stringContaining("old-title") });
      vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
      await deleteArticle(legacy, 1);
      expect(await blog.getLegacyArticle(legacy)).toBeNull();
      await expect(run()).rejects.toMatchObject({ status: 409 });
      expect(images.size).toBe(0);
    });

    it("keeps the previous version intact on storage failure, conflict or invalid image reference", async () => {
      const original = await createArticle(submission(), uploadFiles(), actor);
      const articleId = original._id.toHexString();
      const { db: database } = await authConnection();
      const rows = database.collection(appConfig.blog.collection);
      const data = { ...fields, version: 1 };
      const existing = objectKey(original.heroUrl);
      const foreign = original.heroUrl.replace("/hero/", "/inline-4/");
      await expect(updateArticle(articleId, { ...data, html: `<p>Text <img src="${foreign}" alt="Test"></p>` },
        [uploadFiles()[0]], actor)).rejects.toMatchObject({ status: 400 });
      expect(images.size).toBe(2);
      const writeFailure = vi.spyOn(store, "file").mockImplementationOnce((name) => ({
        name, save: async () => { throw new Error("Offline"); },
        delete: async () => {}, getMetadata: async () => [], createReadStream: () => Readable.from([]),
      }));
      try {
        await expect(updateArticle(articleId, data, [uploadFiles()[0]], actor)).rejects.toThrow("Offline");
      } finally { writeFailure.mockRestore(); }
      expect(images.has(existing)).toBe(true);
      await rows.updateOne({ _id: original._id }, { $set: { state: "deleting" } });
      await expect(updateArticle(articleId, data, [], actor)).rejects.toMatchObject({ status: 409 });
      vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
      await expect(blog.retryArticleImageCleanup(articleId)).rejects.toMatchObject({ status: 409 });
      await processDueBlogCleanup();
      expect(await articleCount()).toBe(0);
    });

    it("returns an explicit failure on unavailable storage, missing bytes and image timeouts", async () => {
      const article = await createArticle(submission(), uploadFiles(), actor);
      const url = article.heroUrl;
      const limits = appConfig.blog;
      const { imageDeadlineMilliseconds, imageConcurrentLimit, imageRateLimit } = limits;
      try {
        Object.assign(limits, { imageConcurrentLimit: 0 });
        await request(app).get(url).expect(429);
        Object.assign(limits, { imageConcurrentLimit, imageRateLimit: 0 });
        await request(app).get(url).expect(429);
        Object.assign(limits, { imageRateLimit, imageDeadlineMilliseconds: 60 });
        const lookup = vi.spyOn(blog, "imageArticleVisible").mockRejectedValueOnce(new Error("offline"));
        await request(app).get(url).expect(503);
        lookup.mockRestore();
        for (const stream of [Readable.from([]), new Readable({ read() {} })]) {
          const file = store.file("test");
          vi.spyOn(store, "file").mockReturnValueOnce({ ...file,
            getMetadata: async () => [{ size: 2, contentType: "image/webp", generation: "1" }] })
            .mockReturnValueOnce({ ...file, createReadStream: () => stream });
          await request(app).get(url).expect(503);
          expect(stream.destroyed).toBe(true);
        }
        vi.spyOn(blog, "adminArticles").mockRejectedValueOnce(new Error("offline"));
        await request(app).get(api).set("Cookie", cookie).expect(503);
      } finally { Object.assign(limits, { imageDeadlineMilliseconds, imageConcurrentLimit, imageRateLimit }); }
    });

    it("retains live images during cleanup and completes deletion after the grace period", async () => {
      const input = submission();
      const article = await createArticle(input, uploadFiles(), actor);
      const articleId = article._id.toHexString();
      const { db: database } = await authConnection();
      const rows = database.collection(appConfig.blog.collection);
      const markers = database.collection(appConfig.blog.cleanupCollection);
      await expect(deleteArticle(articleId, 1)).rejects.toMatchObject({ status: 503 });
      vi.stubEnv("BLOG_IMAGE_LIFECYCLE_WRITES", "true");
      await expect(deleteArticle(articleId, 2)).rejects.toMatchObject({ status: 409 });
      await rows.updateOne({ _id: article._id }, { $set: { pendingImageCleanup: [article.heroUrl] } });
      await expect(blog.retryArticleImageCleanup(articleId)).resolves.toEqual({ complete: true, remaining: 0 });
      expect(images.size).toBe(2);
      await expect(deleteArticle(articleId, 1)).resolves.toEqual({ complete: false, remaining: 0 });
      expect(images.size).toBe(0);
      expect(await articleCount()).toBe(0);
      expect(await markers.countDocuments()).toBe(1);
      await expect(createArticle(input, [], actor)).rejects.toMatchObject({ status: 409 });
      await markers.updateOne({ _id: article._id }, { $set: { dueAt: new Date(0) } });
      await processDueBlogCleanup();
      expect(await markers.countDocuments()).toBe(0);
      expect(await deleteArticle(articleId, 1)).toEqual({ complete: true, remaining: 0 });
    });
  });

  it("answers an unknown article and a malformed delete request without changing content", async () => {
    await request(app).get(api + "/507f1f77bcf86cd799439011").set("Cookie", cookie).expect(404, { error: "Article not found" });
    await request(app).delete(api + "/507f1f77bcf86cd799439011").set("Origin", origin).set("Cookie", cookie).set("x-csrf-token", csrf)
      .send({ version: "1", extra: true }).expect(400, { error: "Invalid request" });
  });
});

describe("blog storage monitor", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  function monitorWith(getFiles: ReturnType<typeof vi.fn>) {
    vi.stubEnv("AUTH_MONGODB_URI", "mongodb://127.0.0.1");
    vi.stubEnv("BLOG_GCS_BUCKET", "blog-test");
    const bucket = vi.spyOn(Storage.prototype, "bucket").mockReturnValue({ getFiles } as never);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    return { bucket, info, error };
  }
  const interval = appConfig.blog.storageCheckMilliseconds;
  const invalidGrant = Object.assign(new Error("expired"), { status: 400, response: { status: 400, data: { error: "invalid_grant" } } });

  it("logs readiness and failures only when the state changes", async () => {
    vi.useFakeTimers();
    const getFiles = vi.fn().mockResolvedValueOnce([[]]).mockResolvedValueOnce([[]]).mockRejectedValueOnce(invalidGrant).mockRejectedValueOnce(invalidGrant).mockResolvedValue([[]]);
    const { bucket, info, error } = monitorWith(getFiles);
    const stop = startBlogStorageMonitor();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(bucket).toHaveBeenCalledWith("blog-test");
      expect(getFiles).toHaveBeenCalledWith({ prefix: "blog/", maxResults: 1, autoPaginate: false });
      expect(info).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(interval);
      expect(info).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(interval * 2);
      expect(error).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith("Blog storage access failed", { context: "check", name: "Error", status: 400, reason: "invalid_grant" });
      await vi.advanceTimersByTimeAsync(interval);
      expect(info).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenLastCalledWith("Blog storage ready");
    } finally { stop(); }
  });
  it("checks that a listed image can actually be read", async () => {
    vi.useFakeTimers();
    const forbidden = Object.assign(new Error("denied"), { code: 403, errors: [{ reason: "forbidden" }] });
    const { error, info } = monitorWith(vi.fn().mockResolvedValue([[{ getMetadata: vi.fn().mockRejectedValue(forbidden) }]]));
    const stop = startBlogStorageMonitor();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(info).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith("Blog storage access failed", { context: "check", name: "Error", status: 403, reason: "forbidden" });
    } finally { stop(); }
  });
  it("reports a hung check, waits for it before checking again and ignores results after stop", async () => {
    vi.useFakeTimers();
    let finishHung!: () => void;
    let finishLast!: () => void;
    const getFiles = vi.fn()
      .mockReturnValueOnce(new Promise((resolve) => { finishHung = () => resolve([[]]); }))
      .mockReturnValueOnce(new Promise((resolve) => { finishLast = () => resolve([[]]); }));
    const { info, error } = monitorWith(getFiles);
    const stop = startBlogStorageMonitor();
    await vi.advanceTimersByTimeAsync(appConfig.blog.storageCheckTimeoutMilliseconds);
    expect(error).toHaveBeenCalledWith("Blog storage check failed", { context: "check", name: "Error", code: "TIMEOUT" });
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(getFiles).toHaveBeenCalledTimes(1);
    finishHung();
    await vi.advanceTimersByTimeAsync(interval);
    expect(getFiles).toHaveBeenCalledTimes(2);
    stop();
    finishLast();
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(info).not.toHaveBeenCalled();
    expect(getFiles).toHaveBeenCalledTimes(2);
  });
  it("reports missing bucket configuration only in a real environment", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const bucket = vi.spyOn(Storage.prototype, "bucket");
    vi.stubEnv("AUTH_MONGODB_URI", "");
    vi.stubEnv("BLOG_GCS_BUCKET", "");
    startBlogStorageMonitor()();
    expect(error).not.toHaveBeenCalled();
    vi.stubEnv("AUTH_MONGODB_URI", "mongodb://127.0.0.1");
    startBlogStorageMonitor()();
    expect(error).toHaveBeenCalledWith("Blog storage is not configured");
    expect(bucket).not.toHaveBeenCalled();
  });
});
