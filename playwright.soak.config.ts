import { defineConfig } from "@playwright/test";

import { durationMs } from "./soak/workload.ts";

export default defineConfig({
  testDir: "./soak",
  workers: 1,
  retries: 0,
  forbidOnly: !!process.env.CI,
  timeout: durationMs(process.env.SOAK_DURATION) + 180_000,
  reporter: [["list"], ["json", { outputFile: "dist/e2e/soak-results/results.json" }]],
  outputDir: "dist/e2e/soak-results",
});
