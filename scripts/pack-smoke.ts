import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const pnpm = process.env.npm_execpath;
assert(pnpm, "Run this check with pnpm test:pack");

const consumer = mkdtempSync(join(tmpdir(), "electron-cookies-consumer-"));
try {
  // pnpm may be a native executable or a Node entry point.
  const isScript = /\.(?:cjs|mjs|js)$/i.test(pnpm);
  execFileSync(
    isScript ? process.execPath : pnpm,
    [...(isScript ? [pnpm] : []), "pack", "--pack-destination", consumer],
    {
      cwd: root,
      stdio: "inherit",
    },
  );
  const archives = readdirSync(consumer).filter((file) => file.endsWith(".tgz"));
  assert.equal(archives.length, 1);
  const archive = archives[0];
  const files = execFileSync("tar", ["-tzf", archive], { cwd: consumer, encoding: "utf8" }).trim().split(/\r?\n/);
  for (const entry of files) {
    assert.doesNotMatch(entry, /\.(test|spec)\.|\/(?:__tests__|tests?|testing|e2e|src)(?:\/|$)/, entry);
  }
  for (const file of ["LICENSE", "README.md", "CHANGELOG.md", "docs/spec.md"]) {
    assert(files.includes("package/" + file), "Missing " + file);
  }

  // Use the installed peer and Node declarations. Only the library under test comes from the tarball.
  const localDependency = (name: string) => "file:" + realpathSync(join(root, "node_modules", name));
  writeFileSync(
    join(consumer, "package.json"),
    JSON.stringify({
      private: true,
      type: "module",
      dependencies: {
        "@electron-webhost/cookies": "file:./" + archive,
        electron: localDependency("electron"),
        "@types/node": localDependency("@types/node"),
      },
    }),
  );
  execSync("npm install --offline --ignore-scripts --no-audit --no-fund --install-links=false", {
    cwd: consumer,
    env: { ...process.env, npm_config_cache: join(consumer, ".npm") },
    stdio: "inherit",
  });
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        'import { accessSync } from "node:fs";',
        'import { cookieIpcChannels } from "@electron-webhost/cookies/shared";',
        'cookieIpcChannels("consumer");',
        'for (const subpath of ["main", "preload"]) {',
        '  accessSync(new URL(import.meta.resolve("@electron-webhost/cookies/" + subpath)));',
        "}",
      ].join("\n"),
    ],
    { cwd: consumer, stdio: "inherit" },
  );
  writeFileSync(
    join(consumer, "consumer.ts"),
    [
      'import { createCookieJar, installCookieWorkerIpc } from "@electron-webhost/cookies/main";',
      'import { installWindowCookiePreload } from "@electron-webhost/cookies/preload";',
      'import { cookieIpcChannels } from "@electron-webhost/cookies/shared";',
      "export { createCookieJar, installCookieWorkerIpc, installWindowCookiePreload, cookieIpcChannels };",
    ].join("\n"),
  );
  execSync("tsc --noEmit --strict --module NodeNext --target ES2023 consumer.ts", { cwd: consumer, stdio: "inherit" });
} finally {
  rmSync(consumer, { recursive: true, force: true, maxRetries: 5 });
}
