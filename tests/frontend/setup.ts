import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, vi } from "vitest";
import { cleanup } from "@testing-library/react";
vi.mock("next/font/google", () => ({ Sofia_Sans: () => ({ variable: "font-sofia-sans-test" }), IBM_Plex_Mono: () => ({ variable: "font-about-counter-test" }), Inter: () => ({ variable: "font-about-display-test" }) }));
// jsdom has no observers. Installed before every test, so a test that calls vi.unstubAllGlobals() does not
// remove them for the tests that run after it, in whatever order.
beforeEach(() => {
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});
afterEach(cleanup);
