import type { Page } from "@playwright/test";
import type { Cookie } from "electron";

import type { ObservedCookie } from "../e2e/app/service-worker.mts";
import { expect, type Fixture } from "../e2e/fixture.ts";
import { command, index, write } from "../e2e/service-worker-fixture.ts";
import { paths } from "./workload.ts";

export const scopes = paths.slice(1);
export const marker = "soak-fence";
export const version = (i: number) => "soak-" + i;

export function visibleItem(c: Cookie, host: string) {
  return {
    name: c.name,
    value: c.value,
    path: c.path,
    domain: c.hostOnly ? null : host,
    expires: c.expirationDate === undefined ? null : c.expirationDate * 1000,
    sameSite: c.sameSite === "no_restriction" ? "none" : c.sameSite === "strict" ? "strict" : "lax",
    secure: c.secure,
    partitioned: false,
  };
}
function header(cookies: Cookie[]) {
  return cookies.map(({ name, value }) => name + "=" + value).join("; ");
}

// Ask Chromium to select by URL. Preserve creation order within equal paths.
export async function records(f: Fixture, pathname: string) {
  const rows = await f.app.evaluate(
    ({ session }, url) => session.defaultSession.cookies.get({ url }),
    f.storageOrigin + pathname,
  );
  return rows.toSorted((a, b) => (b.path ?? "/").length - (a.path ?? "/").length);
}

export async function checkReaders(f: Fixture, pages: Page[]) {
  const host = new URL(f.origins.jar).hostname;
  for (const frame of pages.flatMap((p) => p.frames())) {
    const rows = (await records(f, new URL(frame.url()).pathname)).filter((c) => !c.httpOnly);
    const actual = await frame.evaluate(async () => ({ text: document.cookie, items: await cookieStore.getAll() }));
    expect(actual, "script-visible cookies at " + frame.url()).toEqual({
      text: header(rows),
      items: rows.map((c) => visibleItem(c, host)),
    });
  }
  const rows = (await records(f, "/scripts/service-worker.js")).filter((c) => !c.httpOnly);
  for (const scope of scopes) {
    expect(await command(f.page, { kind: "all" }, "active", scope), "worker script URL, scope " + scope).toEqual(
      rows.map((c) => visibleItem(c, host)),
    );
  }
  for (const path of paths) {
    const url = path + "echo";
    const expected = header(await records(f, url));
    for (const credentials of ["include", "omit"] as const) {
      const actual = await f.page.evaluate(
        async (request) => {
          const r = await fetch(request.url, { credentials: request.credentials });
          if (!r.ok) throw new Error("upstream echo HTTP " + r.status);
          return r.text();
        },
        { url, credentials },
      );
      expect(actual, credentials + " upstream Cookie at " + url).toBe(credentials === "omit" ? "" : expected);
    }
  }
}

function identity(c: ObservedCookie) {
  return [c.name, c.path, c.domain, c.value ?? null];
}

export function workerChecks(f: Fixture, subscriptions: Set<string>[]) {
  let serial = 0;
  const publicHost = new URL(f.origins.jar).hostname;
  return async () => {
    const value = String(++serial);
    await write(f.page, marker, value);
    // The permanent fence subscription orders all earlier notifications for each scope,
    // even across worker boots. BroadcastChannel is observed by a window we never reload.
    await expect
      .poll(
        () =>
          f.page.evaluate(
            (probe) =>
              window.swChanges
                .filter((e) => e.changed.some((c) => c.name === probe.marker && c.value === probe.value))
                .map((e) => e.version)
                .toSorted(),
            { value, marker },
          ),
        { message: "workers observing fence " + value, timeout: 10_000 },
      )
      .toEqual(scopes.map((_s, i) => version(i)));
    const delivered = await f.page.evaluate(() => window.swChanges.splice(0));
    const changes = await f.app.evaluate(() => globalThis.cookieFixture.soak!.changes.splice(0));
    for (const [i, scope] of scopes.entries()) {
      const expected = changes.flatMap(({ cookie, cause }) => {
        if (cookie.httpOnly || !subscriptions[i].has(cookie.name) || !scope.startsWith(cookie.path ?? "/")) return [];
        // Cookie Store events omit intermediate overwrite removals and identical rewrites from the native change stream.
        if (cause === "overwrite" || cause === "inserted-no-change-overwrite") return [];
        const inserted = cause === "inserted" || cause === "inserted-no-value-change-overwrite";
        const item = [cookie.name, cookie.path, cookie.hostOnly ? null : publicHost, inserted ? cookie.value : null];
        return [{ changed: inserted ? [item] : [], deleted: inserted ? [] : [item] }];
      });
      const actual = delivered
        .filter((e) => e.version === version(i))
        .map((e) => ({
          changed: e.changed.map(identity),
          deleted: e.deleted.map(identity),
        }));
      expect(actual, "ordered native changes delivered exactly once to " + scope + " through fence " + value).toEqual(
        expected,
      );
    }
    expect(
      delivered.filter((e) => !scopes.some((_s, i) => version(i) === e.version)),
      "unknown worker deliveries",
    ).toEqual([]);
  };
}

export async function drained(f: Fixture) {
  await expect
    .poll(
      () =>
        f.app.evaluate(() => {
          const { workers, soak } = globalThis.cookieFixture;
          return {
            tasks: workers
              .running()
              .map((w) => workers.deliveryState(w.scope).pending)
              .filter((count) => count !== 0),
            timers: soak!.scheduling().pending,
          };
        }),
      { message: "pending worker keepalives and scheduler timers" },
    )
    .toEqual({ tasks: [], timers: 0 });
}

export async function resources(f: Fixture, pages: Page[], subscriptions: Set<string>[]) {
  await drained(f);
  const registered = await f.page.evaluate(async () =>
    (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope).toSorted(),
  );
  expect(registered, "live registrations").toEqual(
    subscriptions.map((_names, i) => f.origins.jar + scopes[i]).toSorted(),
  );
  const hints = await index(f);
  const expected = subscriptions
    .flatMap((names, i) => [...names].map((name) => f.origins.jar + scopes[i] + "#" + name))
    .toSorted();
  expect(hints.map((h) => h.scope + "#" + h.name).toSorted(), "persisted wake records for live subscriptions").toEqual(
    expected,
  );
  expect(new Set(hints.map((h) => h.scope)).size).toBeLessThanOrEqual(128);
  for (const scope of registered) expect(hints.filter((h) => h.scope === scope).length).toBeLessThanOrEqual(256);
  await expect
    .poll(
      async () => {
        const p = await f.app.evaluate(() => globalThis.cookieFixture.soak!.processes());
        return { windows: p.windows, frames: p.frames, extraRenderers: p.renderers.length - p.owners.length };
      },
      { message: "renderer processes vs distinct live frame and worker processes", timeout: 10_000 },
    )
    .toEqual({
      windows: pages.length,
      frames: pages.flatMap((p) => p.frames()).length,
      extraRenderers: 0,
    });
  const sample = await f.app.evaluate(() => globalThis.cookieFixture.soak!.sample());
  expect(sample.registrations, "installCookieIpc registered frames").toBe(pages.flatMap((p) => p.frames()).length);
  const diagnostics = await f.app.evaluate(() => {
    const { soak, preloadErrors } = globalThis.cookieFixture;
    globalThis.cookieFixture.clearObservations();
    return {
      warnings: soak!.warnings,
      errors: [...soak!.errors, ...preloadErrors],
      scheduled: soak!.scheduling().scheduled,
    };
  });
  expect(diagnostics.scheduled, "scheduler timer instrumentation saw worker activity").toBeGreaterThan(0);
  // No warnings are expected for valid writes, indexed subscriptions and successful wakes.
  expect(diagnostics.warnings, "fixture logger warnings").toEqual([]);
  expect(diagnostics.errors, "main, worker, preload or renderer failures").toEqual([]);
  return sample;
}
