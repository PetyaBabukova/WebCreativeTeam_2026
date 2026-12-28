import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AboutTeam, { memberAt, teamProgress, type TeamCopy } from "@/components/AboutTeam";
import { createTeamScene, mixAt, samplePortrait, type PortraitSource } from "@/components/AboutTeamScene";
import { createAboutScene, resolveGlyphFonts } from "@/components/AboutScene";
import { appConfig } from "@/lib/config";
import AboutPage from "@/components/AboutPage";
import { messages } from "@/lib/messages";

// jsdom has no WebGL. This stand-in records what the scenes ask of the GPU; compile() reports a shader failure
// the way three.js does (through debug.onShaderError) when shaderError is set.
type FakeRenderer = {
  renders: number; compiles: number; sizes: number[][]; pixelRatios: number[]; disposed: boolean; released: boolean;
  debug: { onShaderError: (() => void) | null };
};
const gpu = vi.hoisted(() => ({ renderers: [] as unknown[], shaderError: false, contextLost: false }));
vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof import("three")>();
  class WebGLRenderer {
    renders = 0; compiles = 0; sizes: number[][] = []; pixelRatios: number[] = []; disposed = false; released = false;
    debug: { onShaderError: (() => void) | null } = { onShaderError: null };
    constructor() { gpu.renderers.push(this); }
    setPixelRatio(ratio: number) { this.pixelRatios.push(ratio); }
    setClearColor() {}
    setSize(width: number, height: number) { this.sizes.push([width, height]); }
    compile() { this.compiles++; if (gpu.shaderError) this.debug.onShaderError?.(); }
    // Like three.js, a render brings the world matrices up to date (the scenes project points with them).
    render(scene: { updateMatrixWorld(): void }, camera: { updateMatrixWorld(): void }) { scene.updateMatrixWorld(); camera.updateMatrixWorld(); this.renders++; }
    getContext() { return { isContextLost: () => gpu.contextLost }; }
    dispose() { this.disposed = true; }
    forceContextLoss() { this.released = true; }
  }
  return { ...actual, WebGLRenderer };
});
const lastRenderer = () => gpu.renderers.at(-1) as FakeRenderer;

// A width × height RGBA image whose left half is an opaque subject, for portraits read through the 2D canvas.
const subject = (width: number, height: number) => image(width, height, (x, y) => [80 + y * 3, 90 + x * 2, 120, x < width / 2 ? 255 : 0]);

// Animation frames run only when a test asks, so every frame is deterministic.
function frameQueue() {
  let next = 1;
  const pending = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { pending.set(next, callback); return next++; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { pending.delete(id); });
  return {
    get count() { return pending.size; },
    run(now: number) { const due = [...pending.values()]; pending.clear(); for (const callback of due) callback(now); },
    // Runs frames spaced step milliseconds apart and returns the time of the last one.
    runMany(times: number, start: number, step: number) { let now = start; for (let i = 0; i < times; i++) this.run(now += step); return now; },
  };
}

// The 2D canvas, image decoding and canvas size are all missing in jsdom.
const drawn = { fillText: 0, decodes: [] as string[] };
function installGraphics({ width = 800, height = 600, failing = "broken" } = {}) {
  drawn.fillText = 0; drawn.decodes = [];
  let source = "";
  const context = {
    fillStyle: "", font: "", textAlign: "", textBaseline: "", globalAlpha: 1,
    fillRect() {}, clearRect() {}, beginPath() {}, moveTo() {}, arc() {}, fill() {}, setTransform() {},
    fillText() { drawn.fillText++; },
    createRadialGradient: () => ({ addColorStop() {} }),
    drawImage(element: HTMLImageElement) { source = element.src; },
    getImageData: (_x: number, _y: number, w: number, h: number) => source.includes("depth") ? image(w, h, () => [200, 200, 200, 255]) : subject(w, h),
  };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
  const restore: [object, string, PropertyDescriptor | undefined][] = [];
  const define = (target: object, key: string, get: () => number) => {
    restore.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
    Object.defineProperty(target, key, { configurable: true, get });
  };
  define(HTMLCanvasElement.prototype, "clientWidth", () => width);
  define(HTMLCanvasElement.prototype, "clientHeight", () => height);
  define(HTMLImageElement.prototype, "naturalWidth", () => 40);
  define(HTMLImageElement.prototype, "naturalHeight", () => 40);
  restore.push([HTMLImageElement.prototype, "decode", Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "decode")]);
  Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value(this: HTMLImageElement) {
    drawn.decodes.push(this.src);
    return this.src.includes(failing) ? Promise.reject(new Error("Image failed")) : Promise.resolve();
  } });
  const resizes: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class { constructor(callback: () => void) { resizes.push(callback); } observe() {} unobserve() {} disconnect() {} });
  return {
    resizes,
    restore() { for (const [target, key, descriptor] of restore.reverse()) { if (descriptor) Object.defineProperty(target, key, descriptor); else Reflect.deleteProperty(target, key); } },
  };
}
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });

describe("About WebGL scenes", () => {
  let graphics: ReturnType<typeof installGraphics>;
  let frames: ReturnType<typeof frameQueue>;
  beforeEach(() => { gpu.renderers.length = 0; gpu.shaderError = false; gpu.contextLost = false; graphics = installGraphics(); frames = frameQueue(); });
  afterEach(() => { graphics.restore(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it("draws the hero cloud, follows pause and collapse, thins out on slow frames and hands the context back", () => {
    const canvas = document.createElement("canvas");
    const scene = createAboutScene({ canvas, compact: false, glyphFonts: { letters: "Sans", symbols: "Mono" }, onContextLost: vi.fn() });
    const renderer = lastRenderer();
    expect(renderer.compiles).toBe(1);
    expect(renderer.sizes.at(-1)).toEqual([800, 600]);
    expect(drawn.fillText).toBe(29);
    scene.start();
    expect(frames.count).toBe(1);
    let rendered = renderer.renders;
    let now = frames.runMany(3, 0, 16);
    expect(renderer.renders).toBe(rendered + 3);
    scene.setPaused(true);
    expect(frames.count).toBe(0);
    rendered = renderer.renders;
    // A paused cloud still follows the scroll with one frame per change.
    scene.setCollapse(.5);
    scene.setCollapse(.5);
    expect(renderer.renders).toBe(rendered + 1);
    scene.setPaused(false);
    // Three windows of slow frames: the particles halve twice, then the budget stops reducing.
    now = frames.runMany(180, now, 40);
    expect(renderer.pixelRatios).toEqual([1, .75, .75]);
    scene.dispose();
    scene.dispose();
    expect(frames.count).toBe(0);
    expect([renderer.disposed, renderer.released]).toEqual([true, true]);
    rendered = renderer.renders;
    scene.setCollapse(1);
    frames.run(now + 16);
    expect(renderer.renders).toBe(rendered);
  });

  it("stops the hero cloud on a lost context and keeps dots only without glyph fonts", () => {
    const canvas = document.createElement("canvas");
    const lost = vi.fn();
    const scene = createAboutScene({ canvas, compact: true, glyphFonts: null, onContextLost: lost });
    expect(drawn.fillText).toBe(0);
    scene.start();
    const event = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(lost).toHaveBeenCalledOnce();
    expect(frames.count).toBe(0);
    scene.dispose();
  });

  it("releases the GPU context when a scene cannot initialise", () => {
    const canvas = document.createElement("canvas");
    const portraits = [{ color: "/a-color.webp", depth: "/a-depth.webp", eyeLine: .3 }];
    gpu.shaderError = true;
    expect(() => createAboutScene({ canvas, compact: false, glyphFonts: null, onContextLost: vi.fn() })).toThrow("About scene failed to initialise");
    expect([lastRenderer().disposed, lastRenderer().released]).toEqual([true, true]);
    expect(() => createTeamScene({ canvas, compact: false, smooth: true, glyphFonts: null, portraits, referenceEyeLine: .3, onContextLost: vi.fn() })).toThrow("About team scene failed to initialise");
    expect([lastRenderer().disposed, lastRenderer().released]).toEqual([true, true]);
    gpu.shaderError = false;
    gpu.contextLost = true;
    expect(() => createAboutScene({ canvas, compact: false, glyphFonts: null, onContextLost: vi.fn() })).toThrow();
    gpu.contextLost = false;
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
    expect(() => createAboutScene({ canvas, compact: false, glyphFonts: null, onContextLost: vi.fn() })).toThrow("Canvas 2D unavailable");
    expect(lastRenderer().disposed).toBe(true);
    expect(() => createTeamScene({ canvas, compact: true, smooth: false, glyphFonts: null, portraits, referenceEyeLine: .3, onContextLost: vi.fn() })).toThrow("Canvas 2D unavailable");
    expect(lastRenderer().disposed).toBe(true);
  });

  it("uses the glyph fonts only once both are loaded, and never waits past the limit", async () => {
    const fonts = { load: vi.fn(async () => []), check: vi.fn(() => true) };
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    try {
      expect(await resolveGlyphFonts("Sans", "Mono", 50)).toEqual({ letters: "Sans", symbols: "Mono" });
      fonts.check.mockReturnValueOnce(true).mockReturnValueOnce(false);
      expect(await resolveGlyphFonts("Sans", "Mono", 50)).toBeNull();
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      fonts.load.mockImplementation(() => new Promise(() => {}));
      fonts.check.mockReturnValue(false);
      const waiting = resolveGlyphFonts("Sans", "Mono", 1500);
      await vi.advanceTimersByTimeAsync(1500);
      expect(await waiting).toBeNull();
    } finally { vi.useRealTimers(); Reflect.deleteProperty(document, "fonts"); }
  });

  const portrait = (id: string): PortraitSource => ({ color: `/team/${id}-color.webp`, depth: `/team/${id}-depth.webp`, eyeLine: .3 });

  it("loads every member, retries a failed one and shows the scroll position as a mix of two portraits", async () => {
    const mixes: [string, number | null][] = [];
    const scene = createTeamScene({ canvas: document.createElement("canvas"), compact: false, smooth: true, glyphFonts: null,
      portraits: [portrait("ann"), portrait("bo"), portrait("broken")], referenceEyeLine: .34, onContextLost: vi.fn(),
      onMix: (mix, eyes) => mixes.push([mix, eyes]), topInset: () => 40 });
    const renderer = lastRenderer();
    await scene.ready(0);
    await scene.ready(1);
    await expect(scene.ready(2)).rejects.toThrow("Image failed");
    // A failed member is read again on the next request instead of staying broken for the visit.
    const attempts = () => drawn.decodes.filter((url) => url.includes("broken-color")).length;
    const before = attempts();
    await expect(scene.ready(2)).rejects.toThrow("Image failed");
    expect(attempts()).toBe(before + 1);
    scene.setProgress(0);
    let now = frames.runMany(1, 0, 16);
    expect(mixes.at(-1)?.[0]).toBe("0:0.00:0.00|1:1.00:1.00");
    expect(mixes.at(-1)?.[1]).toBeGreaterThan(0);
    // Smooth mode eases towards the scroll position instead of jumping.
    scene.setProgress(.5);
    now = frames.runMany(1, now, 16);
    expect(mixes.at(-1)?.[0]).not.toBe("0:0.32:0.62|1:0.32:0.62");
    now = frames.runMany(120, now, 16);
    expect(mixes.at(-1)?.[0]).toBe("0:0.32:0.62|1:0.32:0.62");
    // A jump of more than one member lands at once.
    scene.setProgress(9);
    now = frames.runMany(1, now, 16);
    expect(mixes.at(-1)?.[0]).toBe("1:1.00:1.00|2:0.00:0.00");
    expect(mixes.at(-1)?.[1]).toBeNull();
    scene.setPointer(5, -5);
    scene.setPaused(true);
    scene.setPaused(true);
    expect(frames.count).toBe(0);
    const rendered = renderer.renders;
    scene.setPointer(1, 1);
    expect(frames.count).toBe(0);
    // Paused, a new scroll position still draws once, without easing.
    scene.setProgress(0);
    expect(renderer.renders).toBe(rendered + 1);
    expect(mixes.at(-1)?.[0]).toBe("0:0.00:0.00|1:1.00:1.00");
    graphics.resizes.forEach((resize) => resize());
    expect(renderer.renders).toBe(rendered + 2);
    scene.setPaused(false);
    expect(frames.count).toBe(1);
    frames.runMany(180, now, 40);
    expect(renderer.pixelRatios).toEqual([1, 1, 1]);
    scene.dispose();
    scene.dispose();
    expect([renderer.disposed, renderer.released, frames.count]).toEqual([true, true, 0]);
    await expect(scene.ready(0)).resolves.toBeUndefined();
    scene.setProgress(1);
    expect(frames.count).toBe(0);
  });

  it("fits narrow screens, cross-fades with reduced motion and stops on a lost context", async () => {
    graphics.restore();
    graphics = installGraphics({ width: 300, height: 600 });
    const canvas = document.createElement("canvas");
    const lost = vi.fn();
    const mixes: string[] = [];
    const scene = createTeamScene({ canvas, compact: true, smooth: false, glyphFonts: { letters: "Sans", symbols: "Mono" },
      portraits: [portrait("ann"), portrait("bo")], referenceEyeLine: .34, onContextLost: lost, onMix: (mix) => mixes.push(mix) });
    expect(drawn.fillText).toBe(29);
    scene.setProgress(.5);
    await scene.ready(1);
    frames.run(16);
    expect(mixes.at(-1)).toBe("0:0.32:0.62|1:0.32:0.62");
    const event = new Event("webglcontextlost", { cancelable: true });
    canvas.dispatchEvent(event);
    expect([event.defaultPrevented, lost.mock.calls.length, frames.count]).toEqual([true, 1, 0]);
    scene.dispose();
  });

  it("drops a member that arrives after the scene is released", async () => {
    const waiting: (() => void)[] = [];
    const finish = () => waiting.forEach((resolve) => resolve());
    Object.defineProperty(HTMLImageElement.prototype, "decode", { configurable: true, value: () => new Promise<void>((resolve) => { waiting.push(resolve); }) });
    const scene = createTeamScene({ canvas: document.createElement("canvas"), compact: false, smooth: true, glyphFonts: null,
      portraits: [portrait("late")], referenceEyeLine: .34, onContextLost: vi.fn() });
    const ready = scene.ready(0);
    scene.dispose();
    const rendered = lastRenderer().renders;
    finish();
    await expect(ready).resolves.toBeUndefined();
    // A released scene neither builds the late portrait nor draws with the returned context.
    expect(lastRenderer().renders).toBe(rendered);
  });
});

// A width × height RGBA image filled by a per-pixel function.
function image(width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(pixel(x, y), (y * width + x) * 4);
  return { data, width, height, colorSpace: "srgb" } as ImageData;
}

describe("samplePortrait", () => {
  it("lays the dots on an even hexagonal grid and skips the transparent background", () => {
    // Left half opaque, right half transparent.
    const color = image(40, 40, (x) => [128, 128, 128, x < 20 ? 255 : 0]);
    const depth = image(40, 40, () => [128, 128, 128, 255]);
    const points = samplePortrait(color, depth, 10_000, 20);
    const xs = Array.from({ length: points.count }, (_, index) => points.positions[index * 3]);
    // Nothing from the transparent half (x > 0 in portrait units, since the portrait is centred).
    expect(Math.max(...xs)).toBeLessThan(0);
    // Two rows: the second starts half a step to the right of the first.
    const rows = new Map<number, number[]>();
    for (let index = 0; index < points.count; index++) {
      const y = points.positions[index * 3 + 1].toFixed(4);
      rows.set(Number(y), [...(rows.get(Number(y)) ?? []), points.positions[index * 3]]);
    }
    const [first, second] = [...rows.values()];
    const step = first[1] - first[0];
    expect(step).toBeCloseTo(points.spacing, 5);
    expect(second[0] - first[0]).toBeCloseTo(step / 2, 5);
  });

  it("never exceeds the point budget, however fine the requested grid", () => {
    const color = image(200, 200, () => [200, 200, 200, 255]);
    const depth = image(200, 200, () => [128, 128, 128, 255]);
    expect(samplePortrait(color, depth, 500, 400).count).toBeLessThanOrEqual(500);
  });

  it("stretches the photo's lightness, lights nearer points more and fades the lower edge", () => {
    // A dim photo (lightness 40..80 of 255): the stretch still reaches full white on the lightest, nearest points.
    const color = image(60, 60, (x) => { const v = 40 + Math.round(x / 59 * 40); return [v, v, v, 255]; });
    const near = image(60, 60, () => [255, 255, 255, 255]);
    const far = image(60, 60, () => [0, 0, 0, 255]);
    const tones = (points: ReturnType<typeof samplePortrait>) => Array.from({ length: points.count }, (_, index) => points.colors[index * 3 + 1]);
    const lit = samplePortrait(color, near, 10_000, 30);
    expect(Math.max(...tones(lit))).toBeGreaterThan(.9);
    // Same photo, everything far away: darker.
    expect(Math.max(...tones(samplePortrait(color, far, 10_000, 30)))).toBeLessThan(Math.max(...tones(lit)) * .6);
    // The bottom row has faded out.
    const bottom = Math.min(...Array.from({ length: lit.count }, (_, index) => lit.positions[index * 3 + 1]));
    const bottomTones = Array.from({ length: lit.count }, (_, index) => index).filter((index) => lit.positions[index * 3 + 1] === bottom).map((index) => lit.colors[index * 3 + 1]);
    expect(Math.max(...bottomTones)).toBeLessThan(.05);
  });

  it("refuses a portrait with no subject", () => {
    const empty = image(10, 10, () => [0, 0, 0, 0]);
    expect(() => samplePortrait(empty, empty, 100, 10)).toThrow();
  });
});

describe("AboutTeam", () => {
  const member = (id: string, name: string) => ({ id, name, role: `${name} role`, bio: `${name} bio` });
  const copy: TeamCopy = {
    heading: "Team", next: "Next team member: {name}", first: "Back to the first team member: {name}", position: "{current} of {total}", portraitAlt: "Portrait of {name}",
    members: [member("a", "Ann"), member("b", "Bo"), member("c", "Cy"), member("d", "Dee")],
  };

  // jsdom has neither media queries nor observers; a tall screen with scripting gets the scroll stage.
  const screenWith = (features: string[]) => (query: string) => ({ matches: features.some((feature) => query.includes(feature)), media: query, addEventListener() {}, removeEventListener() {} });
  beforeEach(() => {
    vi.stubGlobal("matchMedia", screenWith(["scripting"]));
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("takes its members, count and order from the copy alone, so a new member needs no code", () => {
    const { container } = render(<AboutTeam copy={copy} />);
    const items = within(container.querySelector(".about-team__members")!).getAllByRole("listitem");
    expect(items.map((item) => within(item).getByRole("heading", { level: 3 }).textContent)).toEqual(["Ann", "Bo", "Cy", "Dee"]);
    expect(container.querySelector(".about-team__counter")!.textContent).toBe("01 / 04");
    expect(container.querySelectorAll(".about-team__progress span")).toHaveLength(4);
    expect(screen.getByAltText("Portrait of Dee")).toBeInTheDocument();
    expect(screen.getByText("4 of 4")).toBeInTheDocument();
    // Three scroll steps after the first screen.
    expect(container.querySelector<HTMLElement>(".about-team")!.style.getPropertyValue("--about-team-steps")).toBe("3");
  });

  it("serves the undecided markup, and the client settles on the photo-less scroll stage before the next paint", () => {
    // The server leaves the choice to CSS (stage with scripting, cards without), with the next button hidden.
    const html = renderToString(<AboutTeam copy={copy} />);
    expect(html).toContain('data-about-team="auto"');
    // A layout effect, not a later effect, so no frame shows a state between the two.
    const { container } = render(<AboutTeam copy={copy} />);
    const section = container.querySelector(".about-team")!;
    expect(section.getAttribute("data-about-team")).toBe("preparing");
    // The next button waits for the scene, so it does not join the tab order early.
    expect(container.querySelector(".about-team__next")).toHaveAttribute("hidden");
  });

  it("keeps the cards on a very short screen and in a browser that cannot tell whether scripting is on", () => {
    // Without the scripting media feature the CSS never showed the stage, so the client must not either.
    for (const features of [["scripting", "height"], []]) {
      vi.stubGlobal("matchMedia", screenWith(features));
      const { container, unmount } = render(<AboutTeam copy={copy} />);
      expect(container.querySelector(".about-team")!.getAttribute("data-about-team")).toBe("cards");
      expect(container.querySelector(".about-team__next")).toHaveAttribute("hidden");
      unmount();
    }
  });
});

// Media queries whose answers a test can change, with the change listeners AboutTeam and AboutPage register.
function mediaFeatures(initial: string[]) {
  const features = new Set(initial);
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() { return [...features].some((feature) => query.includes(feature)); }, media: query,
    addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
  }));
  return { set(feature: string, on: boolean) { if (on) features.add(feature); else features.delete(feature); listeners.forEach((listener) => listener()); } };
}
// Intersection observers report only when a test says an element entered or left the screen.
function sightings() {
  const observers: { callback: IntersectionObserverCallback; options?: IntersectionObserverInit; targets: Element[] }[] = [];
  vi.stubGlobal("IntersectionObserver", class {
    targets: Element[] = [];
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) { observers.push({ callback, options, targets: this.targets }); }
    observe(target: Element) { this.targets.push(target); }
    unobserve() {}
    disconnect() {}
  });
  return (match: (entry: (typeof observers)[number]) => boolean, isIntersecting: boolean) => act(async () => {
    for (const entry of observers.filter(match)) entry.callback([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
  });
}

describe("AboutTeam with its WebGL scene", () => {
  const member = (id: string, name: string) => ({ id, name, role: `${name} role`, bio: `${name} bio` });
  // The second member's images fail, so its photo stands in for the point cloud.
  const copy: TeamCopy = {
    heading: "Team", next: "Next team member: {name}", first: "Back to the first team member: {name}", position: "{current} of {total}", portraitAlt: "Portrait of {name}",
    members: [member("petya", "Ann"), member("broken", "Bo"), member("poli", "Cy"), member("dee", "Dee")],
  };
  let graphics: ReturnType<typeof installGraphics>;
  let frames: ReturnType<typeof frameQueue>;
  let media: ReturnType<typeof mediaFeatures>;
  let sight: ReturnType<typeof sightings>;
  let scrollTo: ReturnType<typeof vi.fn>;
  const box = { top: 0, height: 768 + 3 * 1000 };
  beforeEach(() => {
    gpu.renderers.length = 0; gpu.shaderError = false; gpu.contextLost = false;
    graphics = installGraphics();
    frames = frameQueue();
    media = mediaFeatures(["scripting"]);
    sight = sightings();
    scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    Object.defineProperty(document, "fonts", { configurable: true, value: { load: async () => [], check: () => true } });
    box.top = 0;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    graphics.restore();
    Reflect.deleteProperty(document, "fonts");
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function live() {
    const view = render(<div className="site-page--about"><header className="site-header" /><AboutTeam copy={copy} /></div>);
    const section = view.container.querySelector<HTMLElement>(".about-team")!;
    vi.spyOn(section, "getBoundingClientRect").mockImplementation(() => ({ top: box.top, bottom: box.top + box.height, height: box.height, left: 0, right: 1024, width: 1024 } as DOMRect));
    expect(section.dataset.aboutTeam).toBe("preparing");
    await sight((entry) => Boolean(entry.options?.rootMargin), true);
    await flush();
    await sight((entry) => !entry.options?.rootMargin && entry.targets.includes(section), true);
    return { ...view, section, root: view.container.firstElementChild as HTMLElement };
  }
  const scrollToMember = async (position: number) => {
    box.top = -position * 1000;
    fireEvent.scroll(window);
    await act(async () => { frames.run(performance.now()); });
  };

  it("shows each member's cloud, a photo where a cloud fails, and moves with the scroll, button, keys and swipes", async () => {
    const { section } = await live();
    const renderer = lastRenderer();
    expect(section.dataset.aboutTeam).toBe("live");
    const next = screen.getByRole("button", { name: "Next team member: Bo" });
    expect(next).not.toHaveAttribute("hidden");
    await flush();
    const figures = [...section.querySelectorAll(".about-team__figure")];
    expect(figures.map((figure) => [figure.hasAttribute("data-cloud"), figure.hasAttribute("data-fallback")])).toEqual([[true, false], [false, true], [true, false], [true, false]]);
    await act(async () => { frames.run(performance.now()); });
    expect(section.dataset.aboutTeamMix).toBe("0:0.00:0.00|1:1.00:1.00");
    expect(Number(section.dataset.aboutTeamEyes)).toBeGreaterThan(0);
    // The scroll alone picks the member; the counter and the progress line follow, and the new member is announced after a rest.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await scrollToMember(1.5);
    expect(section.querySelector(".about-team__counter")).toHaveTextContent("03 / 04");
    expect([...section.querySelectorAll<HTMLElement>(".about-team__progress span")].map((span) => span.style.getPropertyValue("--about-team-fill"))).toEqual(["1", "1", "0.5", "0"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(399); });
    expect(section.querySelector("[aria-live]")).not.toHaveTextContent("Cy, Cy role, 3 of 4");
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(section.querySelector("[aria-live]")).toHaveTextContent("Cy, Cy role, 3 of 4");
    // The button scrolls to the next member and announces it at once; a second quick press builds on that target and loops back in one jump.
    fireEvent.click(screen.getByRole("button", { name: "Next team member: Dee" }));
    expect(section.querySelector("[aria-live]")).toHaveTextContent("Dee, Dee role, 4 of 4");
    fireEvent.click(screen.getByRole("button", { name: "Next team member: Dee" }));
    // Targets are offsets within the section, which now starts 1.5 members above the screen.
    const at = (position: number) => box.top + position * 1000;
    expect(scrollTo.mock.calls.map(([options]) => options)).toEqual([{ top: at(3), behavior: "smooth" }, { top: at(0), behavior: "instant" }]);
    fireEvent.keyDown(section, { key: "ArrowLeft", ctrlKey: true });
    expect(scrollTo).toHaveBeenCalledTimes(2);
    // Another key takes the scroll over, so the arrows start again from the member shown.
    fireEvent.keyDown(window, { key: "PageDown" });
    fireEvent.keyDown(section, { key: "ArrowLeft" });
    expect(scrollTo.mock.calls.at(-1)?.[0]).toEqual({ top: at(1), behavior: "smooth" });
    fireEvent.keyDown(section, { key: "ArrowRight" });
    expect(scrollTo.mock.calls.at(-1)?.[0]).toEqual({ top: at(2), behavior: "smooth" });
    // A horizontal swipe moves one member; a vertical drag and a mouse press do not.
    const stage = section.querySelector(".about-team__stage")!;
    const swipe = (pointerType: string, from: [number, number], to: [number, number]) => {
      fireEvent.pointerDown(stage, { pointerType, clientX: from[0], clientY: from[1] });
      fireEvent.pointerUp(stage, { pointerType, clientX: to[0], clientY: to[1] });
    };
    fireEvent.wheel(window);
    const calls = scrollTo.mock.calls.length;
    swipe("mouse", [300, 100], [100, 100]);
    swipe("touch", [300, 100], [280, 300]);
    expect(scrollTo).toHaveBeenCalledTimes(calls);
    swipe("touch", [100, 100], [300, 110]);
    expect(scrollTo.mock.calls.at(-1)?.[0]).toEqual({ top: at(1), behavior: "smooth" });
    fireEvent.pointerDown(stage, { pointerType: "touch", clientX: 0, clientY: 0 });
    fireEvent.pointerCancel(stage);
    fireEvent.pointerUp(stage, { pointerType: "touch", clientX: 300, clientY: 0 });
    expect(scrollTo.mock.calls.at(-1)?.[0]).toEqual({ top: at(1), behavior: "smooth" });
    fireEvent.pointerMove(stage, { pointerType: "mouse", clientX: 900, clientY: 10 });
    fireEvent.pointerLeave(stage);
    expect(frames.count).toBeGreaterThan(0);
    // The page-wide pause and leaving the screen hold the scene; coming back resumes it.
    const root = section.closest<HTMLElement>(".site-page--about")!;
    await act(async () => { root.setAttribute("data-about-paused", ""); await Promise.resolve(); });
    expect(frames.count).toBe(0);
    await act(async () => { root.removeAttribute("data-about-paused"); await Promise.resolve(); });
    expect(frames.count).toBe(1);
    await sight((entry) => !entry.options?.rootMargin, false);
    expect(frames.count).toBe(0);
    expect(renderer.disposed).toBe(false);
  });

  it("asks again for a failed member when it comes back and lifts its photo onto the shared eye line", async () => {
    const { section } = await live();
    await flush();
    await scrollToMember(1);
    await flush();
    const figure = section.querySelector<HTMLElement>(".about-team__member[data-active] .about-team__figure")!;
    expect(figure).toHaveAttribute("data-fallback");
    expect(figure.style.getPropertyValue("--about-team-lift")).toMatch(/px$/);
    const attempts = drawn.decodes.filter((url) => url.includes("broken-color")).length;
    await scrollToMember(2);
    await scrollToMember(1);
    await flush();
    expect(drawn.decodes.filter((url) => url.includes("broken-color")).length).toBeGreaterThan(attempts);
    graphics.resizes.forEach((resize) => resize());
    figure.querySelector("img")!.dispatchEvent(new Event("load"));
    expect(figure.style.getPropertyValue("--about-team-lift")).toMatch(/px$/);
  });

  it("returns to the photo cards for good after a lost context and while the screen is very short", async () => {
    const { section } = await live();
    const first = lastRenderer();
    media.set("height", true);
    await flush();
    expect(section.dataset.aboutTeam).toBe("cards");
    expect(first.disposed).toBe(true);
    media.set("height", false);
    await flush();
    expect(section.dataset.aboutTeam).toBe("live");
    expect(gpu.renderers).toHaveLength(2);
    await act(async () => { section.querySelector("canvas")!.dispatchEvent(new Event("webglcontextlost", { cancelable: true })); });
    expect(section.dataset.aboutTeam).toBe("cards");
    expect(section.querySelector(".about-team__next")).toHaveAttribute("hidden");
    // After a failure the cards stay, even when the screen grows tall again.
    media.set("height", true);
    media.set("height", false);
    await flush();
    expect(section.dataset.aboutTeam).toBe("cards");
    expect(gpu.renderers).toHaveLength(2);
  });

  it("keeps the photo cards when WebGL cannot start", async () => {
    gpu.shaderError = true;
    const { section } = await live();
    expect(section.dataset.aboutTeam).toBe("cards");
    expect(lastRenderer().released).toBe(true);
  });

  it("advances by itself while the stage is pinned and stops at any input, a pause or focus on a control", async () => {
    const { section, root } = await live();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Pinned: the section fills the screen.
      fireEvent(window, new Event("resize"));
      await act(async () => { await vi.advanceTimersByTimeAsync(appConfig.aboutTeam.autoAdvanceMilliseconds); });
      expect(scrollTo.mock.calls.map(([options]) => options)).toEqual([{ top: 1000, behavior: "smooth" }]);
      // The automatic change is silent for screen readers.
      expect(section.querySelector("[aria-live]")).toHaveTextContent("");
      // Input during the automatic scroll stops it where it is.
      fireEvent.pointerDown(window);
      expect(scrollTo.mock.calls.slice(1).map(([options]) => options.behavior)).toEqual(["instant", "instant"]);
      fireEvent.scroll(window);
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      const calls = scrollTo.mock.calls.length;
      await act(async () => { root.setAttribute("data-about-paused", ""); await vi.advanceTimersByTimeAsync(appConfig.aboutTeam.autoAdvanceMilliseconds); });
      expect(scrollTo).toHaveBeenCalledTimes(calls);
      await act(async () => { root.removeAttribute("data-about-paused"); await vi.advanceTimersByTimeAsync(0); });
      act(() => { screen.getByRole("button", { name: /Next team member/ }).focus(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(appConfig.aboutTeam.autoAdvanceMilliseconds); });
      expect(scrollTo).toHaveBeenCalledTimes(calls);
      act(() => { screen.getByRole("button", { name: /Next team member/ }).blur(); });
      // Not pinned: the section has scrolled away.
      box.top = 500;
      fireEvent(window, new Event("resize"));
      await act(async () => { await vi.advanceTimersByTimeAsync(appConfig.aboutTeam.autoAdvanceMilliseconds); });
      expect(scrollTo).toHaveBeenCalledTimes(calls);
    } finally { vi.useRealTimers(); }
  });
});

describe("team scroll mapping", () => {
  it("maps the section's scroll range to 0..1 and stays put without a range", () => {
    // Section at 1000px, 3000px tall, 1000px screen: 2000px of travel.
    expect(teamProgress(500, 1000, 3000, 1000)).toBe(0);
    expect(teamProgress(2000, 1000, 3000, 1000)).toBe(.5);
    expect(teamProgress(9000, 1000, 3000, 1000)).toBe(1);
    expect(teamProgress(2000, 1000, 800, 1000)).toBe(0);
  });

  it("switches members only well past the middle, so stopping on a boundary does not flicker", () => {
    expect(memberAt(.39, 0, 3)).toBe(0);
    expect(memberAt(.45, 0, 3)).toBe(0);
    expect(memberAt(.54, 0, 3)).toBe(0);
    expect(memberAt(.56, 0, 3)).toBe(1);
    // Coming back up, the later member holds the same band.
    expect(memberAt(.46, 1, 3)).toBe(1);
    expect(memberAt(.44, 1, 3)).toBe(0);
  });

  it("lands on the nearest member after a jump, without stepping through the ones in between", () => {
    // From the first member straight into the band between the second and the third.
    expect(memberAt(1.5, 0, 3)).toBe(2);
    expect(memberAt(2, 0, 3)).toBe(2);
    expect(memberAt(0, 2, 3)).toBe(0);
  });
});

describe("portrait mix along the scroll", () => {
  const round = (mix: ReturnType<typeof mixAt>) => Object.fromEntries(Object.entries(mix).map(([key, value]) => [key, Number(value.toFixed(2))]));

  it("slides the outgoing portrait up and brings the next one up from below, as the design table says", () => {
    expect(round(mixAt(0, 3))).toEqual({ index: 0, scatter: 0, slide: 0, nextScatter: 1, nextSlide: 1 });
    expect(round(mixAt(.3, 3))).toEqual({ index: 0, scatter: 0, slide: .16, nextScatter: .96, nextSlide: .98 });
    // Midway both portraits are seen: little dust, each part of the way along its slide.
    expect(round(mixAt(.5, 3))).toEqual({ index: 0, scatter: .32, slide: .62, nextScatter: .32, nextSlide: .62 });
    expect(round(mixAt(.7, 3))).toEqual({ index: 0, scatter: .96, slide: .98, nextScatter: 0, nextSlide: .16 });
    expect(round(mixAt(1, 3))).toEqual({ index: 1, scatter: 0, slide: 0, nextScatter: 1, nextSlide: 1 });
  });

  it("moves continuously with the scroll, so there is no sudden jump or light-up", () => {
    for (let position = 0; position < 1.99; position += .01) {
      const [now, next] = [mixAt(position, 3), mixAt(position + .01, 3)];
      if (now.index !== next.index) continue;
      for (const key of ["scatter", "slide", "nextScatter", "nextSlide"] as const) expect(Math.abs(next[key] - now[key]), `${key} at ${position}`).toBeLessThan(.05);
    }
  });

  it("never leaves only dust: through a hand-over one portrait is always mostly whole", () => {
    for (let position = 0; position <= 1; position += .01) {
      const mix = mixAt(position, 3);
      expect(Math.min(mix.scatter, mix.nextScatter), `at ${position}`).toBeLessThan(.5);
    }
  });

  it("ends on the last member whole and clamps outside the range", () => {
    expect(round(mixAt(2, 3))).toEqual({ index: 1, scatter: 1, slide: 1, nextScatter: 0, nextSlide: 0 });
    expect(round(mixAt(9, 3))).toEqual(round(mixAt(2, 3)));
    expect(round(mixAt(-1, 3))).toEqual(round(mixAt(0, 3)));
    expect(round(mixAt(0, 1))).toEqual({ index: 0, scatter: 0, slide: 0, nextScatter: 1, nextSlide: 1 });
  });
});

describe("About page intro, strip and pause", () => {
  const copy = messages.en.about;
  const consent = `${appConfig.cookieChoice.name}=${appConfig.cookieChoice.version}.all`;
  const scrollYDescriptor = Object.getOwnPropertyDescriptor(window, "scrollY")!;
  let graphics: ReturnType<typeof installGraphics>;
  let frames: ReturnType<typeof frameQueue>;
  let media: ReturnType<typeof mediaFeatures>;
  let sight: ReturnType<typeof sightings>;
  let scrollTo: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    gpu.renderers.length = 0; gpu.shaderError = false; gpu.contextLost = false;
    graphics = installGraphics();
    frames = frameQueue();
    media = mediaFeatures([]);
    sight = sightings();
    scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve(), load: async () => [], check: () => true, addEventListener() {}, removeEventListener() {} } });
    document.cookie = consent;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    // Unmount first: the page removes its listeners from the stubbed font set.
    cleanup();
    vi.useRealTimers();
    document.cookie = `${appConfig.cookieChoice.name}=; max-age=0`;
    history.replaceState(null, "", location.pathname);
    Object.defineProperty(window, "scrollY", scrollYDescriptor);
    Reflect.deleteProperty(document, "hidden");
    Reflect.deleteProperty(window, "__aboutBootDeadline");
    Reflect.deleteProperty(document, "fonts");
    graphics.restore();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function page() {
    const view = render(<><a className="skip-link" href="#main">Skip</a><div className="site-page site-page--about">
      <header className="site-header"><details className="site-menu"><summary>Menu</summary></details></header>
      <AboutPage copy={copy} />
      <footer className="site-footer" tabIndex={-1} />
    </div></>);
    const root = view.container.querySelector<HTMLElement>(".site-page--about")!;
    return {
      ...view, root,
      intro: () => root.getAttribute("data-about-intro"),
      counter: root.querySelector(".about-counter")!,
      status: root.querySelector(".about-hero [aria-live]")!,
      pause: root.querySelector<HTMLButtonElement>(".about-scene__toggle")!,
      particles: root.querySelector<HTMLCanvasElement>(".about-particles")!,
    };
  }
  // Advances frames and timers together until the intro leaves the given phases.
  async function settle(view: ReturnType<typeof page>, phases: string[]) {
    for (let i = 0; i < 200 && phases.includes(view.intro() ?? ""); i++) {
      await act(async () => { frames.run(performance.now() + 5000); await vi.advanceTimersByTimeAsync(20); });
    }
  }
  const scrollYAt = (value: number) => Object.defineProperty(window, "scrollY", { configurable: true, value });

  it("counts up while the cloud prepares, reveals it, and lets the visitor pause every moving layer", async () => {
    const view = page();
    expect(view.intro()).toBe("preloading");
    expect(view.status).toHaveTextContent(copy.loading);
    await settle(view, ["preloading", "wipe"]);
    expect(view.intro()).toBe("live");
    expect(view.counter).toHaveTextContent("100");
    expect(view.counter).toHaveAttribute("data-done");
    expect(view.status).toHaveTextContent(copy.loaded);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(view.status).toHaveTextContent("");
    const renderer = lastRenderer();
    const rendered = renderer.renders;
    await act(async () => { frames.run(performance.now()); });
    expect(renderer.renders).toBeGreaterThan(rendered);
    // One button pauses the particles, the background dots and the team scene.
    expect(view.pause).not.toHaveAttribute("hidden");
    fireEvent.click(view.pause);
    expect(view.pause).toHaveAttribute("aria-label", copy.backgroundPlay);
    expect(view.pause).toHaveTextContent("▶");
    expect(view.root).toHaveAttribute("data-about-paused");
    fireEvent.click(view.pause);
    expect(view.pause).toHaveAttribute("aria-label", copy.backgroundPause);
    expect(view.root).not.toHaveAttribute("data-about-paused");
    // An open dialog, an open menu and a hidden tab pause the motion too.
    const dialog = document.body.appendChild(document.createElement("dialog"));
    await act(async () => { dialog.setAttribute("open", ""); await Promise.resolve(); });
    expect(view.root).toHaveAttribute("data-about-paused");
    dialog.remove();
    const menu = view.root.querySelector("details")!;
    await act(async () => { menu.open = true; menu.dispatchEvent(new Event("toggle")); });
    expect(view.root).toHaveAttribute("data-about-paused");
    await act(async () => { menu.open = false; menu.dispatchEvent(new Event("toggle")); });
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    fireEvent(document, new Event("visibilitychange"));
    expect(view.root).toHaveAttribute("data-about-paused");
    Reflect.deleteProperty(document, "hidden");
    fireEvent(document, new Event("visibilitychange"));
    expect(view.root).not.toHaveAttribute("data-about-paused");
    // Scrolling drives the background dots and the strip; wheel input is smoothed, other input lands at once.
    fireEvent.wheel(window);
    fireEvent.scroll(window);
    await act(async () => { frames.runMany(3, performance.now(), 16); await vi.advanceTimersByTimeAsync(250); });
    fireEvent.keyDown(window, { key: "End" });
    // At the footer the pause leaves with the moving layers; focus on it moves to the footer.
    view.pause.focus();
    await sight((entry) => entry.targets.some((target) => target.classList.contains("site-footer")), true);
    expect(view.pause).toHaveAttribute("hidden");
    expect(document.activeElement).toHaveClass("site-footer");
    await sight((entry) => entry.targets.some((target) => target.classList.contains("about-team")), true);
    await sight((entry) => entry.targets.some((target) => target.classList.contains("site-footer")), false);
    expect(view.pause).not.toHaveAttribute("hidden");
    // A lost context ends the cloud for the visit; the static hero stays.
    await act(async () => { view.particles.dispatchEvent(new Event("webglcontextlost", { cancelable: true })); });
    expect(view.intro()).toBe("static");
    expect(renderer.released).toBe(true);
    view.unmount();
    expect(view.root).not.toHaveAttribute("data-about-intro");
  });

  it("moves the cue, the skip link, focused messages and fragment links to where the text is readable", async () => {
    const view = page();
    await settle(view, ["preloading", "wipe"]);
    const cue = view.root.querySelector<HTMLAnchorElement>(".about-hero__cue")!;
    expect(fireEvent.click(cue, { button: 0, ctrlKey: true })).toBe(true);
    expect(fireEvent.click(cue, { button: 0 })).toBe(false);
    expect(location.hash).toBe("#about-title");
    expect(document.activeElement).toHaveAttribute("id", "about-title");
    expect(fireEvent.click(document.querySelector(".skip-link")!)).toBe(false);
    expect(document.activeElement).toHaveAttribute("id", "about-title");
    const message = view.root.querySelector<HTMLElement>("#about-message-3")!;
    act(() => message.focus());
    // The cue, the skip link and the focused message each scrolled once.
    expect(scrollTo).toHaveBeenCalledTimes(3);
    const fragment = async (hash: string) => {
      scrollTo.mockClear();
      history.replaceState(null, "", hash);
      fireEvent(window, new HashChangeEvent("hashchange"));
      await act(async () => { frames.run(performance.now()); });
      return scrollTo.mock.calls.length;
    };
    expect(await fragment("#about-message-2")).toBeGreaterThan(0);
    expect(document.activeElement).toHaveAttribute("id", "about-message-2");
    expect(await fragment("#about-team")).toBe(1);
    expect(await fragment("#unknown")).toBe(0);
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    expect(view.intro()).toBe("live");
  });

  it("waits for the cookie choice, then shows the static hero when the visitor scrolls during the count", async () => {
    document.cookie = `${appConfig.cookieChoice.name}=; max-age=0`;
    document.documentElement.setAttribute("data-about-boot", "");
    const view = page();
    expect(view.intro()).toBeNull();
    expect(document.documentElement).not.toHaveAttribute("data-about-boot");
    // A hidden tab coming back without a choice still waits.
    fireEvent(document, new Event("visibilitychange"));
    expect(view.intro()).toBeNull();
    document.cookie = consent;
    fireEvent(window, new Event(appConfig.cookieChoice.eventName));
    expect(view.intro()).toBe("preloading");
    scrollYAt(10);
    fireEvent.scroll(window);
    expect(view.intro()).toBe("static");
    expect(view.status).toHaveTextContent(copy.loaded);
    fireEvent(window, new Event(appConfig.cookieChoice.eventName));
    expect(view.intro()).toBe("static");
  });

  it("starts from a restored page or a returning tab once the choice exists", async () => {
    document.cookie = `${appConfig.cookieChoice.name}=; max-age=0`;
    const first = page();
    document.cookie = consent;
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: false }));
    expect(first.intro()).toBe("preloading");
    // A page restored from the back-forward cache during the count shows the static hero.
    fireEvent(window, new PageTransitionEvent("pageshow", { persisted: true }));
    expect(first.intro()).toBe("static");
    first.unmount();
    document.cookie = `${appConfig.cookieChoice.name}=; max-age=0`;
    const second = page();
    document.cookie = consent;
    fireEvent(document, new Event("visibilitychange"));
    expect(second.intro()).toBe("preloading");
  });

  it("finishes the count and keeps the static hero when the cloud cannot start", async () => {
    gpu.shaderError = true;
    // The finishing count is timed by the clock, so the clock moves with the frames.
    let clock = performance.now();
    vi.spyOn(performance, "now").mockImplementation(() => clock += 5);
    const view = page();
    await settle(view, ["preloading"]);
    expect(view.intro()).toBe("static");
    expect(view.counter).toHaveTextContent("100");
    expect(lastRenderer().released).toBe(true);
  });

  it("skips the intro after the boot deadline, for a fragment link and on a very short screen", async () => {
    (window as Window & { __aboutBootDeadline?: number }).__aboutBootDeadline = performance.now() - 1;
    const late = page();
    expect(late.intro()).toBe("static");
    late.unmount();
    history.replaceState(null, "", "#about-message-1");
    const linked = page();
    expect(linked.intro()).toBe("static");
    await act(async () => { frames.run(performance.now()); await vi.advanceTimersByTimeAsync(0); frames.run(performance.now()); });
    expect(document.activeElement).toHaveAttribute("id", "about-message-1");
    linked.unmount();
    history.replaceState(null, "", location.pathname);
    scrollTo.mockClear();
    media.set("height", true);
    const short = page();
    await settle(short, ["preloading", "wipe"]);
    const content = short.root.querySelector("main")!;
    expect(content).not.toHaveAttribute("data-about-strip");
    // Without the strip the browser follows the links itself; the skip link still focuses the heading.
    expect(fireEvent.click(short.root.querySelector(".about-hero__cue")!, { button: 0 })).toBe(true);
    expect(fireEvent.click(document.querySelector(".skip-link")!)).toBe(true);
    await act(async () => { frames.run(performance.now()); });
    expect(document.activeElement).toHaveAttribute("id", "about-title");
    act(() => short.root.querySelector<HTMLElement>("#about-message-1")!.focus());
    fireEvent(window, new Event("resize"));
    expect(scrollTo).not.toHaveBeenCalled();
  });
});
