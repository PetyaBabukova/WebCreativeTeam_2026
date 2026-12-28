import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as blog from "../../server/blog/service.js";
import { main, parsePort, startServer } from "../../server/index.js";
import * as authMail from "../../server/auth/outbox.js";
import * as newsletterMail from "../../server/newsletter/service.js";
import { appConfig, localOrigin } from "../../lib/config.js";
import { pageUrl } from "../../lib/routing.js";

const mockNext = vi.hoisted(() => vi.fn());
vi.mock("next", () => ({ default: mockNext }));
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = 0; });

function nextApp() {
  return { prepare: vi.fn(async () => {}), close: vi.fn(async () => {}), getRequestHandler: () => async (_req: unknown, res: import("node:http").ServerResponse) => { res.end("Next page"); } };
}

describe("server lifecycle", () => {
  beforeEach(() => {
    vi.spyOn(authMail, "startOutboxWorker").mockReturnValue(() => {});
    vi.spyOn(newsletterMail, "startNewsletterWorker").mockReturnValue(() => {});
    vi.spyOn(blog, "startBlogStorageMonitor").mockReturnValue(() => {});
    vi.spyOn(blog, "startBlogImageCleanupWorker").mockReturnValue(() => {});
  });
  it("stops polling immediately but waits for an active mail attempt, even on repeated stops", async () => {
    vi.useFakeTimers();
    const delivery = Promise.withResolvers<boolean>();
    const run = vi.fn<(stop: AbortSignal) => Promise<boolean>>(() => delivery.promise);
    const stop = authMail.startMailWorker(10, run, "mail failed");
    await vi.advanceTimersByTimeAsync(30);
    expect(run).toHaveBeenCalledOnce();
    const closed = vi.fn();
    const pending = stop();
    expect(stop()).toBe(pending);
    expect(run.mock.calls[0][0].aborted).toBe(true);
    const done = pending?.then(closed);
    await vi.advanceTimersByTimeAsync(20);
    expect(closed).not.toHaveBeenCalled();
    delivery.resolve(true);
    await done;
    await vi.advanceTimersByTimeAsync(20);
    expect(closed).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
  });
  it("continues after a failed poll and logs only the fixed diagnostic", async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const run = vi.fn().mockRejectedValueOnce(new Error("internal")).mockResolvedValue(false);
    const stop = authMail.startMailWorker(10, run, "mail failed");
    await vi.advanceTimersByTimeAsync(20);
    await stop();
    expect(run).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledExactlyOnceWith("mail failed");
  });
  it("reports failure to a waiting stop even though a normal poll failure is handled", async () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const delivery = Promise.withResolvers<boolean>();
    const stop = authMail.startMailWorker(10, () => delivery.promise, "mail failed");
    await vi.advanceTimersByTimeAsync(10);
    const stopped = stop();
    delivery.reject(new Error("delivery write failed"));
    await expect(stopped).rejects.toThrow("delivery write failed");
    expect(log).toHaveBeenCalledExactlyOnceWith("mail failed");
  });
  it.each(["auth", "newsletter"])("waits for %s even if Next fails to close", async (last) => {
    const auth = Promise.withResolvers<void>();
    const newsletter = Promise.withResolvers<void>();
    const stopAuth = vi.fn(() => auth.promise);
    const stopNewsletter = vi.fn(() => newsletter.promise);
    vi.mocked(authMail.startOutboxWorker).mockReturnValue(stopAuth);
    vi.mocked(newsletterMail.startNewsletterWorker).mockReturnValue(stopNewsletter);
    const app = nextApp();
    app.close.mockRejectedValue(new Error("Next failed"));
    const running = await startServer({ port: 0, dev: false, makeNext: () => app });
    const settled = vi.fn();
    const stopped = running.stop().catch(settled);
    expect(running.server.listening).toBe(false);
    expect(stopAuth).toHaveBeenCalledOnce();
    expect(stopNewsletter).toHaveBeenCalledOnce();
    (last === "auth" ? newsletter : auth).resolve();
    await vi.waitFor(() => expect(app.close).toHaveBeenCalledOnce());
    expect(settled).not.toHaveBeenCalled();
    (last === "auth" ? auth : newsletter).resolve();
    await stopped;
    expect(settled).toHaveBeenCalledWith(new Error("Next failed"));
  });
  it("bounds shutdown when mail never settles after HTTP closes", async () => {
    vi.mocked(authMail.startOutboxWorker).mockReturnValue(() => new Promise<void>(() => {}));
    const app = nextApp();
    const running = await startServer({ port: 0, dev: false, makeNext: () => app, shutdownMs: 30 });
    await expect(running.stop()).rejects.toThrow("Shutdown deadline exceeded");
    expect(app.close).toHaveBeenCalledOnce();
  });
  it("validates ports including boundaries", () => {
    expect(parsePort(undefined)).toBe(appConfig.defaultPort);
    expect(parsePort("1")).toBe(1); expect(parsePort("65535")).toBe(65535);
    for (const value of ["", "0", "65536", "-1", "3.5", "3000x", " 3000", "Infinity"]) expect(() => parsePort(value)).toThrow("Invalid PORT");
  });
  it("waits for Next prepare before binding and stops idempotently", async () => {
    const app = nextApp();
    let prepare!: () => void;
    app.prepare.mockImplementation(() => new Promise<void>((resolve) => { prepare = resolve; }));
    const starting = startServer({ port: 0, dev: false, makeNext: () => app });
    let started = false; void starting.then(() => { started = true; });
    await Promise.resolve(); expect(started).toBe(false); prepare();
    const running = await starting;
    const port = (running.server.address() as AddressInfo).port;
    expect(await (await fetch(new URL(appConfig.paths.health, localOrigin(appConfig.testHost, port)))).json()).toEqual({ status: "ok" });
    expect(await (await fetch(new URL(pageUrl("home", "bg"), localOrigin(appConfig.testHost, port)))).text()).toBe("Next page");
    const first = running.stop(); expect(running.stop()).toBe(first); await first;
    expect(app.close).toHaveBeenCalledOnce(); expect(running.server.listening).toBe(false);
  });
  it("closes Next after prepare failure", async () => {
    const app = nextApp(); app.prepare.mockRejectedValue(new Error("prepare failed"));
    await expect(startServer({ port: 0, dev: false, makeNext: () => app })).rejects.toThrow("prepare failed");
    expect(app.close).toHaveBeenCalledOnce();
  });
  it.each(["close", "timeout"])("preserves the startup failure when cleanup fails by %s", async (mode) => {
    vi.useFakeTimers();
    const startup = new Error("storage unavailable");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const app = nextApp();
    app.close.mockRejectedValue(new Error("cleanup failed"));
    const auth = Promise.withResolvers<void>();
    const newsletter = Promise.withResolvers<void>();
    const stopAuth = vi.fn(() => auth.promise);
    const stopNewsletter = vi.fn(() => newsletter.promise);
    vi.mocked(authMail.startOutboxWorker).mockReturnValue(stopAuth);
    vi.mocked(newsletterMail.startNewsletterWorker).mockReturnValue(stopNewsletter);
    vi.mocked(blog.startBlogStorageMonitor).mockImplementation(() => { throw startup; });
    const failed = vi.fn();
    const result = startServer({ port: 0, dev: false, makeNext: () => app, shutdownMs: 30 }).catch(failed);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopAuth).toHaveBeenCalledOnce();
    expect(stopNewsletter).toHaveBeenCalledOnce();
    auth.resolve();
    await vi.advanceTimersByTimeAsync(28);
    expect(failed).not.toHaveBeenCalled();
    if (mode === "close") newsletter.resolve();
    else await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(failed.mock.calls[0][0]).toBe(startup);
    expect(log).toHaveBeenCalledWith("Server shutdown incomplete after startup failure");
  });
  it("fails safely on an occupied port", async () => {
    const occupied = createServer(); await new Promise<void>((resolve) => occupied.listen(0, appConfig.listenHost, resolve));
    const app = nextApp();
    try { await expect(startServer({ port: (occupied.address() as AddressInfo).port, dev: false, makeNext: () => app })).rejects.toThrow(); expect(app.close).toHaveBeenCalledOnce(); }
    finally { await new Promise<void>((resolve) => occupied.close(() => resolve())); }
  });
  it("rejects shutdown when Next cleanup fails", async () => {
    const app = nextApp(); app.close.mockRejectedValue(new Error("close failed"));
    const running = await startServer({ port: 0, dev: false, makeNext: () => app });
    await expect(running.stop()).rejects.toThrow("close failed");
  });
  it("enforces a deadline even if Next cleanup never finishes", async () => {
    const app = nextApp(); app.close.mockImplementation(() => new Promise(() => {}));
    const running = await startServer({ port: 0, dev: false, makeNext: () => app, shutdownMs: 20 });
    await expect(running.stop()).rejects.toThrow("Shutdown deadline exceeded");
  });
  it("main reports safe startup failure with an unsuccessful exit code", async () => {
    vi.stubEnv("PORT", "invalid"); const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await main(); expect(process.exitCode).toBe(1); expect(log).toHaveBeenCalledWith("Server startup failed");
  });
  it("reports a CSP configuration failure without logging environment values", async () => {
    vi.stubEnv("PORT", "3000");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SITE_URL", "https://example.test");
    vi.stubEnv("AUTH_CSP_ENFORCE", "0");
    vi.stubEnv("AUTH_DEPLOYMENT_STAGE", "");
    mockNext.mockReturnValue(nextApp());
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await main();
    expect(process.exitCode).toBe(1);
    expect(log).toHaveBeenCalledExactlyOnceWith("Server startup failed: CSP_CONFIG");
  });
  it.each([0, 1])("main installs signal handlers and exits with %i after cleanup", async (code) => {
    const probe = createServer(); await new Promise<void>((r) => probe.listen(0, r));
    const port = (probe.address() as AddressInfo).port; await new Promise<void>((r) => probe.close(() => r()));
    vi.stubEnv("PORT", String(port)); vi.stubEnv("NODE_ENV", "development");
    const app = nextApp(); mockNext.mockReturnValue(app);
    const handlers: Record<string, () => void> = {};
    const originalOn = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string, handler: () => void) => {
      if (event === "SIGINT" || event === "SIGTERM") { handlers[event] = handler; return process; }
      return originalOn(event, handler);
    }) as typeof process.on);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
    vi.spyOn(console, "info").mockImplementation(() => {});
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    if (code) vi.mocked(authMail.startOutboxWorker).mockReturnValue(async () => { throw new Error("internal"); });
    await main(); expect(mockNext).toHaveBeenCalledWith({ dev: true });
    handlers.SIGTERM();
    handlers.SIGINT();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(code));
    if (code) expect(log).toHaveBeenCalledExactlyOnceWith("Server shutdown incomplete; check service and mail logs");
    else expect(log).not.toHaveBeenCalled();
  });
});
