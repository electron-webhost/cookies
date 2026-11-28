import type { Frame, Page } from "@playwright/test";

import type { WorkerCommand } from "../e2e/app/service-worker.mts";
import { expect, requestCookie, type Fixture } from "../e2e/fixture.ts";
import { command, observe, register, running } from "../e2e/service-worker-fixture.ts";
import { drained, marker, records, scopes, version, visibleItem, workerChecks } from "./checks.ts";
import { type Operation } from "./workload.ts";

async function listen(frame: Frame) {
  await frame.evaluate(() => cookieStore.addEventListener("change", () => {}));
}
async function addFrame(page: Page, path: string) {
  await page.evaluate(
    (src) =>
      new Promise<void>((resolve) => {
        const child = document.createElement("iframe");
        child.addEventListener("load", () => resolve(), { once: true });
        child.src = src;
        document.body.append(child);
      }),
    path,
  );
  const frame = page.frames().find((entry) => entry.parentFrame() && new URL(entry.url()).pathname === path);
  if (!frame) throw new Error("Missing child frame at " + path);
  await listen(frame);
}
export async function load(f: Fixture) {
  const pages = [f.page];
  async function prepare(i: number, page: Page) {
    await listen(page.mainFrame());
    await addFrame(page, scopes[1 - i] + "page");
  }
  await listen(f.page.mainFrame());
  await observe(f.page);
  for (const [i, scope] of scopes.entries()) {
    const page = await f.peer("jar", scope + "page");
    pages.push(page);
    await prepare(i, page);
  }
  const subscriptions = scopes.map((_s, i) => new Set([marker, "n0", "n" + (i + 1)]));
  for (const [i, scope] of scopes.entries()) {
    await register(f.page, version(i), "active", scope);
    await command(
      f.page,
      { kind: "subscribe", entries: [...subscriptions[i]].map((name) => ({ name })) },
      "active",
      scope,
    );
  }
  const fence = workerChecks(f, subscriptions);
  const cdp = await f.page.context().newCDPSession(f.page);
  const ids = new Map<string, string>();
  cdp.on("ServiceWorker.workerVersionUpdated", ({ versions }) => {
    for (const worker of versions) {
      if (worker.status === "activated") ids.set(worker.scriptURL, worker.versionId);
    }
  });
  await cdp.send("ServiceWorker.enable");

  async function run(op: Operation) {
    const page = pages[op.window + 1];
    const frame = op.subframe ? page.frames().find((entry) => !!entry.parentFrame())! : page.mainFrame();
    const scope = scopes[op.worker];
    const field = op.name + "=" + op.value + "; Secure; Path=" + op.path;
    switch (op.kind) {
      case "server":
        await f.set([
          field + op.lifetime + (op.domain ? "; Domain=127.0.0.1" : "") + (op.httpOnly ? "; HttpOnly" : ""),
        ]);
        break;
      case "downgrade":
        await f.set([field + "; HttpOnly"]);
        expect(
          (await records(f, op.path)).find((c) => c.hostOnly && c.path === op.path && c.name === op.name),
          "HttpOnly cookie before downgrade",
        ).toMatchObject({ value: op.value, httpOnly: true });
        await f.set([op.name + "=" + op.value + "-public; Secure; Path=" + op.path]);
        expect(
          (await records(f, op.path)).find((c) => c.hostOnly && c.path === op.path && c.name === op.name),
          "server HttpOnly downgrade",
        ).toMatchObject({ value: op.value + "-public", httpOnly: false });
        break;
      case "clear": {
        const url = await f.replyPath({ cookies: [], clearSiteData: '"cookies"' });
        await frame.evaluate(async (target) => {
          const response = await fetch(target);
          if (!response.ok) throw new Error("Clear-Site-Data HTTP " + response.status);
          await response.text();
        }, url);
        expect(await f.stored("jar"), "Clear-Site-Data cleared all paths").toEqual([]);
        break;
      }
      case "documentWrite":
        await frame.evaluate(
          (text) => {
            document.cookie = text;
          },
          field + (op.domain ? "; Domain=app" : ""),
        );
        break;
      case "documentRead": {
        const visible = (await records(f, new URL(frame.url()).pathname)).filter((c) => !c.httpOnly);
        expect(await frame.evaluate(() => document.cookie), "document.cookie at " + frame.url()).toBe(
          visible.map((c) => c.name + "=" + c.value).join("; "),
        );
        break;
      }
      case "race": {
        // The loopback route releases both response headers only after both requests arrive.
        const replies = await Promise.all(
          [op.value, op.value + "-peer"].map((value) =>
            f.replyPath([op.name + "=" + value + "; Secure; Path=" + op.path], "/colliding-downgrades"),
          ),
        );
        await Promise.all([
          ...replies.map((url) => requestCookie(f.page, url + "&pair=" + op.value)),
          frame.evaluate(
            (text) => {
              document.cookie = text + "; SameSite=Lax";
            },
            op.name + "=" + op.value + "-doc; Secure; Path=" + op.path,
          ),
        ]);
        break;
      }
      case "windowStore":
      case "workerStore": {
        const request: WorkerCommand = { kind: op.method, name: op.name, path: op.path, value: op.value, record: true };
        const result =
          op.kind === "workerStore"
            ? await command(f.page, request, "active", scope)
            : await frame.evaluate(async ({ method, name, value, path }) => {
                try {
                  switch (method) {
                    case "set":
                      return await cookieStore.set({ name, value, path });
                    case "delete":
                      return await cookieStore.delete({ name, path });
                    case "get":
                      return await cookieStore.get(name);
                    case "all":
                      return await cookieStore.getAll();
                  }
                } catch (error) {
                  if (!(error instanceof Error)) throw error;
                  return { error: { name: error.name, message: error.message } };
                }
              }, op);
        if (op.method === "get" || op.method === "all") {
          const path = op.kind === "workerStore" ? "/scripts/service-worker.js" : new URL(frame.url()).pathname;
          const visible = (await records(f, path))
            .filter((c) => !c.httpOnly)
            .map((c) => visibleItem(c, new URL(f.origins.jar).hostname));
          expect(result, op.kind + " " + op.method + " at " + path).toEqual(
            op.method === "all" ? visible : (visible.find((c) => c.name === op.name) ?? null),
          );
        }
        if (result && typeof result === "object" && "error" in result) {
          expect(["set", "delete"], "only writes can be blocked by HttpOnly").toContain(op.method);
          expect(result.error).toMatchObject({
            name: "TypeError",
            message: expect.stringContaining("Cookie was malformed"),
          });
          expect(
            (await records(f, op.path)).find((c) => c.hostOnly && c.name === op.name && c.path === op.path),
            "refused script overwrite",
          ).toMatchObject({ httpOnly: true });
        }
        break;
      }
      case "subscription": {
        await fence();
        const names = subscriptions[op.worker];
        const kind = names.has(op.name) ? "unsubscribe" : "subscribe";
        await command(f.page, { kind, name: op.name }, "active", scope);
        if (kind === "subscribe") names.add(op.name);
        else names.delete(op.name);
        break;
      }
      case "stop": {
        await fence();
        await drained(f);
        const target = f.origins.jar + "/scripts/service-worker.js?version=" + version(op.worker);
        const versionId = ids.get(target);
        if (!versionId) throw new Error("Missing active CDP worker " + target);
        await cdp.send("ServiceWorker.stopWorker", { versionId });
        await expect
          .poll(async () => (await running(f)).map((w) => w.scope), { message: "worker stopped before wake" })
          .not.toContain(f.origins.jar + scope);
        await fence(); // No postMessage to the stopped worker before this store change.
        break;
      }
      case "reload":
        await page.reload();
        await prepare(op.window, page);
        break;
      case "reopen": {
        await page.close();
        const peer = await f.peer("jar", scopes[op.window] + "page");
        pages[op.window + 1] = peer;
        await prepare(op.window, peer);
        break;
      }
      case "frame":
        await page.evaluate(() => document.querySelector("iframe")!.remove());
        await addFrame(page, scopes[1 - op.window] + "page");
        break;
      case "omit": {
        const url = op.path + "echo";
        const response = op.subframe
          ? await frame.evaluate(async (path) => {
              const r = await fetch(path, { credentials: "omit" });
              return { status: r.status, body: await r.text() };
            }, url)
          : await command(f.page, { kind: "fetch", url: f.origins.jar + url, credentials: "omit" }, "active", scope);
        expect(response, "credentials-omit upstream echo").toEqual({ status: 200, body: "" });
        break;
      }
    }
  }
  return { pages, subscriptions, fence, run, detach: () => cdp.detach() };
}
