import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";
import next from "next";
import nextEnv from "@next/env";
import { createApp } from "./app.js";
import { appConfig } from "../lib/config.js";
import { startOutboxWorker } from "./auth/outbox.js";
import { startNewsletterWorker } from "./newsletter/service.js";
import { startBlogImageCleanupWorker, startBlogStorageMonitor } from "./blog/service.js";

const { loadEnvConfig } = nextEnv;

export function parsePort(value: string | undefined): number {
  if (value === undefined) return appConfig.defaultPort;
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("Invalid PORT");
  return Number(value);
}

type NextApplication = {
  prepare: () => Promise<void>;
  close: () => Promise<void>;
  getRequestHandler: () => (req: IncomingMessage, res: ServerResponse) => Promise<void>;
};
// Next's CommonJS factory is callable at runtime; its re-exported declarations
// are resolved as a namespace by NodeNext. Keep that interop at this boundary.
const createNext = next as unknown as (options: { dev: boolean }) => NextApplication;

export async function startServer(options: {
  port: number;
  dev: boolean;
  makeNext?: (dev: boolean) => NextApplication;
  shutdownMs?: number;
}): Promise<{ server: Server; stop: () => Promise<void> }> {
  loadEnvConfig(process.cwd(), options.dev);
  const app = (options.makeNext ?? ((dev) => createNext({ dev })))(options.dev);
  let ready = false;
  let stopping: Promise<void> | undefined;
  let stopOutbox: () => void | Promise<void> = () => {};
  let stopNewsletter: () => void | Promise<void> = () => {};
  let stopBlogStorage = () => {};
  let stopBlogCleanup = () => {};
  let startupStage = "next-prepare";
  const handler = app.getRequestHandler();
  const server = createServer(createApp(async (req, res) => { await handler(req, res); }, () => ready));
  try {
    await app.prepare();
    startupStage = "auth-outbox";
    stopOutbox = startOutboxWorker();
    startupStage = "newsletter-worker";
    stopNewsletter = startNewsletterWorker();
    startupStage = "blog-storage";
    stopBlogStorage = startBlogStorageMonitor();
    startupStage = "blog-cleanup";
    stopBlogCleanup = startBlogImageCleanupWorker();
    startupStage = "http-listen";
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port, appConfig.listenHost, () => { server.off("error", reject); ready = true; resolve(); });
    });
  } catch (error) {
    console.error(`Server startup stage failed: ${startupStage}`);
    try { await stop(); }
    catch { console.error("Server shutdown incomplete after startup failure"); }
    throw error;
  }
  async function closeHttp() {
    try {
      if (server.listening) {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => { if (error) reject(error); else resolve(); });
          server.closeIdleConnections();
        });
      }
    } finally {
      await app.close();
    }
  }
  function stop() {
    if (stopping) return stopping;
    ready = false;
    const mail = [stopOutbox(), stopNewsletter()];
    stopBlogStorage();
    stopBlogCleanup();
    stopping = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        server.closeAllConnections();
        reject(new Error("Shutdown deadline exceeded"));
      }, options.shutdownMs ?? appConfig.shutdownMilliseconds);
      // An HTTP/Next close error must not cut short an in-flight delivery.
      void Promise.allSettled([...mail, closeHttp()]).then((results) => {
        clearTimeout(timer);
        const failure = results.find((result) => result.status === "rejected");
        if (failure) reject(failure.reason);
        else resolve();
      });
    });
    return stopping;
  }
  return { server, stop };
}

export async function main() {
  try {
    loadEnvConfig(process.cwd(), process.env.NODE_ENV === "development");
    const { stop } = await startServer({ port: parsePort(process.env.PORT), dev: process.env.NODE_ENV === "development" });
    console.info("WebCreativeTeam server ready");
    let shuttingDown = false;
    const onSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      void stop().then(() => process.exit(0), () => {
        console.error("Server shutdown incomplete; check service and mail logs");
        process.exit(1);
      });
    };
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  } catch (error) {
    // Keep arbitrary framework/configuration error text out of production logs.
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    console.error(code === "EADDRINUSE" || code === "EACCES" || code === "CSP_CONFIG" || code === "BLOG_STORAGE_CONFIG" ? `Server startup failed: ${code}` : "Server startup failed");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main();
