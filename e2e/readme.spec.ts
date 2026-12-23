import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { _electron as electron, expect, test } from "@playwright/test";
import { rolldown } from "rolldown";

const root = resolve(import.meta.dirname, "..");

// The README delegates these exports to the host application.
const hostModule = `
export const log = { debug() {}, warn(fields, message) { console.error(message, fields); } };
export const wakeStorage = { read: () => [], write: async () => {} };
export function installPermissionPolicy(session) {
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
}
export async function handleRequest(request) {
  if (new URL(request.url).pathname === "/echo") return new Response(request.headers.get("cookie"));
  return new Response("<!doctype html><title>README</title>", {
    headers: [["content-type", "text/html"], ["set-cookie", "theme=dark; Path=/; Secure"], ["set-cookie", "sid=1; Path=/; Secure; HttpOnly"]],
  });
}
`;

test("the README example starts and shares cookies", async () => {
  const blocks = Array.from(readFileSync(join(root, "README.md"), "utf8").matchAll(/```ts\n(.*?)```/gs), (m) => m[1]);
  expect(blocks, "main process setup, protocol handler and preload").toHaveLength(3);

  // Stay inside the package so its own name resolves through the published exports.
  const directory = join(root, "dist/e2e/readme");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "host.js"), hostModule);
  writeFileSync(join(directory, "main.ts"), blocks[0] + blocks[1]);
  writeFileSync(join(directory, "preload.ts"), blocks[2]);
  for (const [input, file, format] of [
    ["main.ts", "main.js", "esm"],
    ["preload.ts", "preload.cjs", "cjs"],
  ] as const) {
    const bundle = await rolldown({ input: join(directory, input), external: ["electron"], platform: "node" });
    await bundle.write({ file: join(directory, file), format });
  }

  const executablePath: unknown = createRequire(import.meta.url)("electron");
  if (typeof executablePath !== "string") throw new Error("Missing Electron executable");
  const profile = mkdtempSync(join(tmpdir(), "electron-cookies-readme-"));
  try {
    const app = await electron.launch({
      executablePath,
      args: [join(directory, "main.js"), "--user-data-dir=" + profile, "--use-mock-keychain", "--password-store=basic"],
      timeout: 20_000,
    });
    try {
      const page = await app.firstWindow({ timeout: 20_000 });
      await page.waitForURL("desk://local/");
      const observed = await page.evaluate(async () => ({
        document: document.cookie,
        store: (await cookieStore.getAll()).map(({ name }) => name),
        sent: await (await fetch("/echo")).text(),
        omitted: await (await fetch("/echo", { credentials: "omit" })).text(),
      }));
      expect(observed).toEqual({
        document: "theme=dark",
        store: ["theme"],
        sent: "theme=dark; sid=1",
        omitted: "",
      });
    } finally {
      await app.close();
    }
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
});
