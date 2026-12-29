import { defineConfig } from "vitest/config";

// End-to-end tests in a real, downloaded Obsidian. Run with `npm run test:obsidian`.
export default defineConfig({
  test: {
    // The one limit for waiting: a busy computer can take seconds. Tests give none of their own.
    expect: { poll: { timeout: 20_000 } },
    include: ["test/obsidian/**/*.e2e.ts"], environment: "node", testTimeout: 120000, hookTimeout: 60000,
    globalSetup: "test/obsidian/prepare.ts",
    fileParallelism: false, // each test has an Obsidian window of its own
  },
});
