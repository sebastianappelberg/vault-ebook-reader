import { defineConfig } from "vitest/config";

// Unit tests, in Node. A file that needs a DOM starts with: // @vitest-environment jsdom
export default defineConfig({
  test: { include: ["test/**/*.test.ts"], environment: "node" },
});
