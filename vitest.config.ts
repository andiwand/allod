import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["**/test/**/*.test.ts"],
    exclude: ["**/node_modules/**", ".claude/**"],
    testTimeout: 60_000,
    // New libraries take the computer's time zone; tests must not depend on where they run.
    env: { TZ: "Europe/Vienna" },
  },
});
