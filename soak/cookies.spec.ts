import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { expect, test as fixtureTest } from "../e2e/fixture.ts";
import { checkReaders, resources, scopes } from "./checks.ts";
import { load } from "./load.ts";
import { durationMs, operations, weights, type Operation } from "./workload.ts";

function summary() {
  return {
    seed: process.env.SOAK_SEED || randomBytes(8).toString("hex"),
    durationMs: durationMs(process.env.SOAK_DURATION),
    versions: {} as Record<string, string>,
    index: 0,
    phase: "launch",
    counts: Object.fromEntries(weights.map(([key]) => [key, 0])),
    recent: [] as (Operation & { index: number })[],
    heap: [] as { index: number; bytes: number }[],
    baselineBytes: 0,
    toleranceBytes: 0,
  };
}

const test = fixtureTest.extend<{ report: ReturnType<typeof summary> }>({
  report: [
    async ({ soak }, use, info) => {
      if (!soak) throw new Error("The soak fixture must be enabled");
      const report = summary();
      console.log("SOAK_SEED=" + report.seed + " duration=" + report.durationMs + "ms");
      try {
        await use(report);
      } finally {
        const failures = info.errors.map((error) => error.message ?? error.value);
        const body = JSON.stringify({ ...report, status: info.status, failures }, null, 2);
        if (failures.length || info.status !== "passed") {
          const { seed, index, phase, recent } = report;
          console.error(JSON.stringify({ seed, index, phase, recent, failures }, null, 2));
        }
        console.log("SOAK_SEED=" + report.seed + " counts=" + JSON.stringify(report.counts));
        await info.attach("soak-summary", { body, contentType: "application/json" });
        if (process.env.SOAK_REPORT) {
          const path = resolve(process.env.SOAK_REPORT);
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, body + "\n");
        }
      }
    },
    { auto: true },
  ],
});
test.use({ soak: true });

test("seeded cookie and lifecycle soak", async ({ report, fixture: f }) => {
  report.versions = f.versions;
  const pageErrors: string[] = [];
  f.page.context().on("weberror", (e) => pageErrors.push(String(e.error().stack)));
  report.phase = "setup";
  const workload = await load(f);
  const next = operations(report.seed);
  async function step(warmupKind?: Operation["kind"]) {
    const index = ++report.index;
    const op = next(index);
    if (warmupKind) op.kind = warmupKind;
    report.phase = op.kind;
    report.recent.push({ index, ...op });
    if (report.recent.length > 32) report.recent.shift();
    report.counts[op.kind]++;
    await test.step("operation " + index + " " + op.kind, () => workload.run(op), { timeout: 30_000 });
  }
  async function checkpoint() {
    report.phase = "checkpoint after operation " + report.index;
    await workload.fence();
    await checkReaders(f, workload.pages);
    expect(pageErrors, "unhandled renderer errors and rejections").toEqual([]);
    return resources(f, workload.pages, workload.subscriptions);
  }

  try {
    // Warm Chromium, the isolated HttpOnly probe and the lifecycle paths before measuring.
    for (const [kind] of weights) await step(kind);
    const baseline = await checkpoint();
    report.baselineBytes = baseline.heap;
    report.toleranceBytes = Math.max(baseline.heap * 0.25, 16 * 1024 ** 2);
    report.heap.push({ index: report.index, bytes: baseline.heap });
    // Four planned operations per second. Slow hosts finish the same sequence without
    // skipping draws. Each epoch holds at most twelve operations between event fences.
    const start = performance.now();
    const count = Math.ceil(report.durationMs / 250);
    for (let i = 1; i <= count; i++) {
      await step();
      if (i % 12 === 0 || i === count) {
        const current = await checkpoint();
        expect(current.listeners, "ipcMain listener counts vs warm baseline").toEqual(baseline.listeners);
        expect(current.handlers, "ipcMain handler registrations vs warm baseline").toEqual(baseline.handlers);
        report.heap.push({ index: report.index, bytes: current.heap });
        const tail = report.heap.slice(-3);
        expect(
          tail.length === 3 && tail.every((s) => s.bytes > baseline.heap + report.toleranceBytes),
          "sustained post-GC heap growth: " +
            JSON.stringify({ baseline: baseline.heap, tolerance: report.toleranceBytes, tail }),
        ).toBe(false);
      }
      await delay(Math.max(0, start + Math.min(i * 250, report.durationMs) - performance.now()));
    }

    report.phase = "unregister and drain";
    for (const scope of scopes) {
      expect(
        await f.page.evaluate(async (url) => (await navigator.serviceWorker.getRegistration(url))?.unregister(), scope),
        "unregister " + scope,
      ).toBe(true);
      expect(
        await f.app.evaluate(
          (_e, url) => globalThis.cookieFixture.workers.index().filter((r) => r.scope === url),
          f.origins.jar + scope,
        ),
        "no stale wake hints for " + scope,
      ).toEqual([]);
    }
    expect(await f.app.evaluate(() => globalThis.cookieFixture.workers.index())).toEqual([]);
    // Closing the last peer must release its frame registrations without a subsequent cookie change.
    for (const peer of workload.pages.splice(1)) await peer.close();
    const final = await resources(f, workload.pages, []);
    expect(final.listeners, "ipcMain listeners after peer shutdown").toEqual(baseline.listeners);
    expect(final.handlers, "ipcMain handlers after peer shutdown").toEqual(baseline.handlers);
    expect(await f.page.evaluate(() => window.swChanges), "late or duplicate worker deliveries").toEqual([]);
    expect(pageErrors, "unhandled renderer errors and rejections").toEqual([]);
    report.phase = "finished";
  } finally {
    await workload.detach();
  }
});
