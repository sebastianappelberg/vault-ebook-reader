import { defineConfig } from "vitest/config";

// The views in a plain page, in Chromium and WebKit. Run with `npm run test:engines`.
export default defineConfig({
  test: {
    include: ["test/engines/**/*.engine.ts"], environment: "node", testTimeout: 60000, hookTimeout: 60000,
    maxWorkers: 2,
  },
});
