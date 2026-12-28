import { defineConfig } from "vitest/config";
import { appConfig } from "./lib/config.ts";

// These suites drop their test databases. Validate both targets before any worker starts.
for (const name of ["AUTH_TEST_MONGODB_URI", "NEWSLETTER_TEST_MONGODB_URI"]) {
  const uri = process.env[name];
  if (!uri && process.env.REQUIRE_MONGODB_TESTS !== "true") continue;
  const target = uri && URL.canParse(uri) ? new URL(uri) : null;
  if (!target || target.protocol !== "mongodb:" || target.username || target.password
    || (target.hostname !== appConfig.testHost && target.hostname !== appConfig.localHost)
    || !target.port || !target.searchParams.get("replicaSet")) {
    throw new Error(`${name} must point to a dedicated loopback replica set with an explicit port`);
  }
}

export default defineConfig({
  test: {
    environment: "node", include: ["tests/backend/**/*.test.ts"],
    coverage: {
      provider: "v8", include: ["server/**/*.ts"],
      reporter: ["text", "html", "json-summary", "lcov"], reportsDirectory: "coverage/backend",
      thresholds: { lines: 80, statements: 80, functions: 80, branches: 80 },
    },
  },
});
