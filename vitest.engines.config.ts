import { defineConfig } from "vitest/config";

// The views in a plain page, in Chromium and WebKit. Run with `npm run test:engines`.
export default defineConfig({
  test: {
    // The one limit for waiting: a busy computer can take seconds. Tests give none of their own.
    expect: { poll: { timeout: 15_000 } },
    include: ["test/engines/**/*.engine.ts"], environment: "node", testTimeout: 60000, hookTimeout: 60000,
    maxWorkers: 2,
  },
});
