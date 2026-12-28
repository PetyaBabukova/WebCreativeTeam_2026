import type { Readable } from "node:stream";
import express, { type Request, type Response } from "express";
import Busboy from "busboy";
import { appConfig } from "../../lib/config.js";
import { privateResponse, validCsrf, validOrigin, verifySession } from "../auth/security.js";
import { adminArticle, adminArticles, BlogError, blogImageFile, createArticle, deleteArticle, imageArticleVisible, logStorageFailure, processDueBlogCleanup, retryArticleImageCleanup, storageAccessFailure, storageErrorInfo, updateArticle, type Upload } from "./service.js";

export const blogRouter = express.Router();
const imageRequests = new Map<string, { count: number; expires: number }>();
let activeImageRequests = 0;
const activeImageIps = new Map<string, number>();

function imageRateAllowed(ip: string): boolean {
  const now = Date.now();
  const previous = imageRequests.get(ip);
  if (previous && previous.expires > now) {
    if (previous.count >= appConfig.blog.imageRateLimit) return false;
    previous.count++;
    return true;
  }
  if (imageRequests.size >= appConfig.blog.imageRateBucketLimit) {
    for (const [key, entry] of imageRequests) if (entry.expires <= now) imageRequests.delete(key);
    if (imageRequests.size >= appConfig.blog.imageRateBucketLimit) imageRequests.delete(imageRequests.keys().next().value!);
  }
  imageRequests.set(ip, { count: 1, expires: now + appConfig.blog.imageRateWindowMilliseconds });
  return true;
}

function imageError(res: Response, status: number) {
  if (res.headersSent) { res.destroy(); return; }
  res.set("Cache-Control", "no-store").status(status).end();
}

async function serveImage(req: Request, res: Response, head: boolean) {
  res.set("X-Content-Type-Options", "nosniff");
  let file: ReturnType<typeof blogImageFile>;
  try { file = blogImageFile(req.originalUrl); }
  catch (error) { imageError(res, error instanceof BlogError && error.status === 503 ? 503 : 404); return; }
  const ip = req.ip ?? req.socket.remoteAddress ?? "unknown";
  if (activeImageRequests >= appConfig.blog.imageConcurrentLimit || (activeImageIps.get(ip) ?? 0) >= appConfig.blog.imageConcurrentIpLimit || !imageRateAllowed(ip)) {
    res.set("Retry-After", String(Math.ceil(appConfig.blog.imageRateWindowMilliseconds / 1000)));
    imageError(res, 429);
    return;
  }
  activeImageRequests++;
  activeImageIps.set(ip, (activeImageIps.get(ip) ?? 0) + 1);
  let released = false;
  let stream: Readable | undefined;
  let idle: NodeJS.Timeout | undefined;
  const expire = (phase: "first_byte" | "idle" | "transfer") => {
    console.warn("Blog image timed out", phase === "first_byte" ? { phase } : { phase, waitingOn: res.writableNeedDrain ? "client" : "storage" });
    stream?.destroy();
    imageError(res, 503);
  };
  const timer = (phase: "first_byte" | "idle" | "transfer", milliseconds: number) => {
    const handle = setTimeout(() => expire(phase), milliseconds);
    handle.unref();
    return handle;
  };
  const firstByte = timer("first_byte", appConfig.blog.imageDeadlineMilliseconds);
  const transfer = timer("transfer", appConfig.blog.imageTransferMaxMilliseconds);
  const resetIdle = () => {
    if (released) return;
    clearTimeout(idle);
    idle = timer("idle", appConfig.blog.imageDeadlineMilliseconds);
  };
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(firstByte); clearTimeout(transfer); clearTimeout(idle);
    if (stream && !stream.readableEnded) stream.destroy();
    activeImageRequests--;
    const remaining = (activeImageIps.get(ip) ?? 1) - 1;
    if (remaining) activeImageIps.set(ip, remaining); else activeImageIps.delete(ip);
  };
  res.once("close", release);
  res.once("finish", release);
  const headers = (size: number) => res.set({ "Content-Type": "image/webp", "Content-Length": String(size), "Cache-Control": appConfig.blog.imageCacheControl }).status(200);
  try { if (!await imageArticleVisible(String(req.params.articleId))) { imageError(res, 404); return; } }
  catch (error) { console.error("Blog image article lookup failed", storageErrorInfo(error)); imageError(res, 503); return; }
  if (released || res.destroyed || res.writableEnded) return;
  try {
    const [metadata] = await file.getMetadata();
    if (released || res.destroyed || res.writableEnded) return;
    const size = Number(metadata.size);
    if (!Number.isSafeInteger(size) || size < 1 || size > appConfig.blog.maxFileBytes || metadata.contentType !== "image/webp" || (metadata.contentEncoding && metadata.contentEncoding !== "identity") || !metadata.generation) {
      imageError(res, 404);
      return;
    }
    if (head) { headers(size).end(); return; }
    const source = blogImageFile(req.originalUrl, String(metadata.generation)).createReadStream();
    stream = source;
    source.on("error", (error: unknown) => {
      imageError(res, logStorageFailure("Blog image read failed", error).status === 404 ? 404 : 503);
    });
    source.once("end", () => { if (!res.headersSent) imageError(res, 503); });
    source.once("data", (chunk: Buffer) => {
      source.pause();
      if (released || res.destroyed) { source.destroy(); return; }
      clearTimeout(firstByte);
      resetIdle();
      headers(size);
      res.write(chunk);
      source.on("data", resetIdle);
      res.on("drain", resetIdle);
      source.pipe(res);
    });
  } catch (error) {
    imageError(res, logStorageFailure("Blog image lookup failed", error).status === 404 ? 404 : 503);
  }
}

const imageRoute = `${appConfig.blog.imageRoute}/:articleId/:role/:file`;
blogRouter.head(imageRoute, (req, res) => { void serveImage(req, res, true); });
blogRouter.get(imageRoute, (req, res) => { void serveImage(req, res, false); });
blogRouter.use(appConfig.blog.imageRoute, (_req, res) => { imageError(res, 404); });

function safe(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response) => { void handler(req, res).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof BlogError) {
      if (error.status === 413 || error.status === 408 || !req.complete) res.set("Connection", "close");
      res.status(error.status).json({ error: error.message, code: error.code }); return;
    }
    const info = storageErrorInfo(error);
    if (storageAccessFailure(info)) console.error("Blog storage access failed", { context: "Blog request failed", ...info });
    else console.error("Blog request failed", info);
    res.status(503).json({ error: "Blog temporarily unavailable" });
  }); };
}
async function admin(req: Request, res: Response, write = false) {
  const verified = await verifySession(req, write);
  if (!verified) { res.status(401).json({ error: "Sign in required" }); return null; }
  if (write && (!validOrigin(req) || req.get("sec-fetch-site") && !["same-origin", "none"].includes(req.get("sec-fetch-site")!) || !validCsrf(verified.session, "private", req.get("x-csrf-token")))) {
    res.status(403).json({ error: "Forbidden" }); return null;
  }
  return verified;
}
// A failed upload must not keep the connection busy indefinitely while the response flushes.
function drainUpload(req: Request) {
  if (req.destroyed || req.readableEnded) return;
  let remaining = appConfig.blog.uploadDrainBytes;
  const timer = setTimeout(() => req.destroy(), appConfig.blog.uploadDrainMilliseconds);
  function discard(chunk: Buffer) {
    remaining -= chunk.length;
    if (remaining <= 0) req.destroy();
  }
  req.once("close", () => { clearTimeout(timer); req.off("data", discard); });
  req.on("data", discard);
  req.resume();
}

function multipart(req: Request, started: number): Promise<{ input: Record<string, unknown>; files: Upload[] }> {
  return new Promise((resolve, reject) => {
    const limits = appConfig.blog;
    const input: Record<string, unknown> = Object.create(null);
    const files: Upload[] = [];
    let total = 0, received = 0;
    let settled = false;
    let parser: ReturnType<typeof Busboy> | undefined;
    const remaining = limits.uploadReceiveMilliseconds - (performance.now() - started);
    const deadline = setTimeout(timeout, Math.max(1, remaining));
    const idle = setTimeout(timeout, limits.uploadIdleMilliseconds);

    function detach() {
      clearTimeout(deadline);
      clearTimeout(idle);
      req.off("data", read);
      req.off("end", end);
      req.off("close", closed);
      parser?.off("drain", resume);
    }
    function fail(error: BlogError) {
      if (settled) return;
      settled = true;
      detach();
      reject(error);
      // Busboy still accesses its file stream synchronously after emitting limit.
      // Keep error handlers installed while destroy propagates through the streams.
      queueMicrotask(() => { parser?.destroy(error); drainUpload(req); });
    }
    function timeout() { fail(new BlogError(408, "Upload timed out", "upload_timeout")); }
    function malformed() { fail(new BlogError(400, "Invalid multipart form")); }
    function tooLarge() { fail(new BlogError(413, "Request too large", "request_too_large")); }
    function closed() { if (!req.complete) fail(new BlogError(400, "Request aborted")); }
    function resume() { if (!settled) req.resume(); }
    function read(chunk: Buffer) {
      received += chunk.length;
      if (received > limits.maxRequestBytes) return tooLarge();
      idle.refresh();
      if (!parser!.write(chunk) && !settled) req.pause();
    }
    function end() {
      clearTimeout(idle);
      parser!.end();
    }
    function acceptBytes(size: number) {
      total += size;
      if (total > limits.maxTotalBytes) fail(new BlogError(413, "Form too large", "form_too_large"));
      return !settled;
    }

    if (req.destroyed) return fail(new BlogError(400, "Request aborted"));
    req.once("error", malformed);
    req.once("close", closed);
    if (remaining <= 0) return timeout();
    if (!req.is("multipart/form-data")) return fail(new BlogError(415, "Multipart form required"));
    if (Number(req.headers["content-length"]) > limits.maxRequestBytes) return tooLarge();
    try {
      // Sizes and parts emit at equality. Counts of fields and files emit on the next item.
      parser = Busboy({ headers: req.headers, limits: {
        fields: limits.maxFields, files: limits.maxImages, parts: limits.maxImages + limits.maxFields + 1,
        fileSize: limits.maxFileBytes + 1, fieldSize: limits.maxHtmlBytes + 1, headerPairs: 30,
      } });
    } catch { return malformed(); }

    parser.on("field", (name, value, info) => {
      if (settled) return;
      if (info.nameTruncated || Object.hasOwn(input, name)) return fail(new BlogError(413, "Invalid form fields", "invalid_fields"));
      const size = Buffer.byteLength(value);
      if (info.valueTruncated || size > limits.maxHtmlBytes) return fail(new BlogError(413, "Field too large", "field_too_large"));
      if (acceptBytes(size)) input[name] = value;
    });
    parser.on("file", (name, stream) => {
      stream.on("error", malformed);
      if (settled) { stream.resume(); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      const oversized = () => fail(new BlogError(413, "Image too large", "file_too_large"));
      stream.on("limit", oversized);
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        size += chunk.length;
        if (size > limits.maxFileBytes) return oversized();
        if (acceptBytes(chunk.length)) chunks.push(chunk);
      });
      stream.on("end", () => { if (!settled) files.push({ name, bytes: Buffer.concat(chunks, size) }); });
    });
    parser.on("fieldsLimit", () => fail(new BlogError(413, "Too many fields", "invalid_fields")));
    parser.on("filesLimit", () => fail(new BlogError(413, "Too many images", "too_many_images")));
    parser.on("partsLimit", () => fail(new BlogError(413, "Too many form parts", "invalid_fields")));
    parser.on("error", malformed);
    parser.on("drain", resume);
    // Busboy delays finish until the final file stream has ended.
    parser.once("finish", () => {
      if (settled) return;
      settled = true;
      detach();
      resolve({ input, files });
    });
    req.once("end", end);
    req.on("data", read);
  });
}

blogRouter.use("/admin", (_req, res, next) => { privateResponse(res); next(); });
blogRouter.get("/admin", safe(async (req, res) => {
  if (!await admin(req, res)) return;
  void processDueBlogCleanup();
  res.json({ articles: await adminArticles() });
}));
blogRouter.get("/admin/:id", safe(async (req, res) => {
  if (!await admin(req, res)) return;
  const article = await adminArticle(String(req.params.id));
  if (!article) throw new BlogError(404, "Article not found");
  res.json({ article });
}));
blogRouter.post("/admin", safe(async (req, res) => {
  const started = performance.now();
  const verified = await admin(req, res, true);
  if (!verified) return;
  const { input, files } = await multipart(req, started);
  const article = await createArticle(input, files, verified.user._id);
  res.status(201).json({ article });
}));
blogRouter.put("/admin/:id", safe(async (req, res) => {
  const started = performance.now();
  const verified = await admin(req, res, true);
  if (!verified) return;
  const { input, files } = await multipart(req, started);
  const article = await updateArticle(String(req.params.id), input, files, verified.user._id);
  res.json({ article });
}));
blogRouter.post("/admin/:id/cleanup", safe(async (req, res) => {
  if (!await admin(req, res, true)) return;
  const result = await retryArticleImageCleanup(String(req.params.id));
  res.status(result.complete ? 200 : 202).json({ complete: result.complete, remainingCount: result.remaining });
}));
blogRouter.delete("/admin/:id", express.json({ limit: "1kb" }), safe(async (req, res) => {
  if (!await admin(req, res, true)) return;
  if (!req.is("application/json") || !req.body || Object.keys(req.body).length !== 1 || typeof req.body.version !== "number") throw new BlogError(400, "Invalid request");
  const result = await deleteArticle(String(req.params.id), req.body.version);
  if (result.complete) res.status(204).end();
  else res.status(202).json({ state: "deleting", remainingCount: result.remaining });
}));
