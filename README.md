# @electron-webhost/cookies

Chromium does not process `Set-Cookie` on custom protocol responses. For one custom-scheme origin, this package connects server cookies, `document.cookie` and the Cookie Store API to the same Electron session store. Windows use both script APIs. Service workers use `cookieStore`. The host owns scheme registration, protocol handling, URL mapping, header shaping and window creation.

## Install

Use Electron 45 and an ESM main process. The package publishes ESM JavaScript and TypeScript declarations. Bundle the preload entry into a single CommonJS file for Electron's sandbox, with `electron` external.

```sh
npm install @electron-webhost/cookies
npm install --save-dev electron@45
```

## Wiring one origin

This example uses `desk://local` for the public site and `https://desk.invalid` for storage. The host module supplies its logger, session permission policy, persistent wake storage and application request handler. The handler accepts a Fetch `Request` at the fixed internal origin and returns a `Response`, including any redirect, with relative or public `Location` headers.

**Main process.** Register the scheme before Electron is ready. Install the window and worker IPC handlers before loading the window. Use the dedicated session for cookie changes and service workers.

```ts
import { join } from "node:path";

import {
  CookieStoreLookupError,
  createCookieJar,
  flushForQuit,
  installCookieIpc,
  installCookieWorkerIpc,
  stripCookieMarkers,
} from "@electron-webhost/cookies/main";
import { app, BrowserWindow, ipcMain, protocol, session, type WebContents } from "electron";

import { handleRequest, installPermissionPolicy, log, wakeStorage } from "./host.js";

const scheme = "desk";
const host = "local";
const origin = `${scheme}://${host}`;
const internalOrigin = "https://upstream.example";
const preload = join(import.meta.dirname, "preload.cjs");
const owned = new Set<WebContents>();
function isAppUrl(value: string) {
  const url = URL.parse(value);
  return url?.protocol === scheme + ":" && url.host === host;
}

protocol.registerSchemesAsPrivileged([
  {
    scheme,
    privileges: {
      standard: true,
      secure: true,
      allowServiceWorkers: true,
      supportFetchAPI: true,
      stream: true,
      corsEnabled: true,
      codeCache: true,
    },
  },
]);
await app.whenReady();
const site = session.fromPartition("persist:desk");
installPermissionPolicy(site);
const jar = createCookieJar({
  host,
  origin,
  secureScheme: true,
  storageOrigin: "https://desk.invalid",
  upstreamHost: new URL(internalOrigin).hostname,
  store: site.cookies,
  fromPartition: (partition) => session.fromPartition(partition),
  installPermissionPolicy,
  log,
});
const ipc = {
  jar,
  prefix: "desk",
  ipcMain,
  changes: site.cookies,
  isAppUrl,
  log,
  ownsSender: (sender: WebContents) => owned.has(sender) && sender.session === site,
};
installCookieIpc(ipc);
const workers = installCookieWorkerIpc({ ...ipc, serviceWorkers: site.serviceWorkers, storage: wakeStorage });
site.registerPreloadScript({ type: "service-worker", filePath: preload });
```

**Protocol handler and window.** Continue in the main process. Give both jar methods the original headers and Electron's `initiatorOrigin`. Only the outgoing copy receives the jar's Cookie header. Apply any additional host-specific request and response header policy at this boundary.

```ts
site.protocol.handle(scheme, async (request: Request & { initiatorOrigin?: string }) => {
  if (!isAppUrl(request.url)) return Response.error();
  const { pathname, search } = new URL(request.url);
  const lookup = { path: pathname, initiatorOrigin: request.initiatorOrigin, headers: request.headers };
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  headers.delete("host");
  stripCookieMarkers(headers);

  const { signal, method } = request;
  try {
    const cookie = await jar.cookieHeader(lookup, signal);
    signal.throwIfAborted();
    if (cookie !== undefined) headers.set("cookie", cookie);
  } catch (error) {
    if (error instanceof CookieStoreLookupError) {
      return new Response(null, { status: 503, headers: { "retry-after": "1" } });
    }
    throw error;
  }

  const target = new URL(internalOrigin);
  target.pathname = pathname;
  target.search = search;
  const hasBody = method !== "GET" && method !== "HEAD" && request.body !== null;
  const response = await handleRequest(
    new Request(target, {
      method,
      signal,
      headers,
      redirect: "manual",
      ...(hasBody ? { body: request.body, duplex: "half" } : {}),
    }),
  );
  await jar.storeResponseCookies(response.headers, lookup);
  const outgoing = new Headers(response.headers);
  outgoing.delete("set-cookie");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: outgoing });
});

const win = new BrowserWindow({
  webPreferences: {
    session: site,
    preload,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: true,
  },
});
const contents = win.webContents;
owned.add(contents);
win.once("closed", () => owned.delete(contents));
await win.loadURL(origin + "/");

// Await this in the host's shutdown path after all windows accept quit.
async function finishCookies() {
  await Promise.all([workers.quitAll(), flushForQuit(site.cookies, log)]);
}
```

**Preload.** Use the same bundled preload for the window, its subframes and service workers. Install the applicable APIs at preload entry, before application scripts run.

```ts
import { installServiceWorkerCookiePreload, installWindowCookiePreload } from "@electron-webhost/cookies/preload";
import { contextBridge, ipcRenderer } from "electron";

const options = { appOrigin: "desk://local", appHost: "local", prefix: "desk", ipcRenderer, contextBridge };
if (process.type === "service-worker") {
  installServiceWorkerCookiePreload(options);
} else {
  installWindowCookiePreload({ ...options, frame: window, isMainFrame: process.isMainFrame });
}
```

For example, a handler response with `Set-Cookie: theme=dark; Path=/; Secure` makes `theme=dark` visible through `document.cookie` on the next page. Adding `HttpOnly` keeps the cookie out of script reads while still sending it on eligible requests.

## Public interface

| Export      | Interface                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./main`    | `createCookieJar(options)` returns `cookieHeader(request, signal?)`, `storeResponseCookies(headers, request)` and the script adapter used by IPC. `installCookieIpc(options)` serves windows. `installCookieWorkerIpc(options)` serves workers and returns a handle with `quitAll()`. `flushForQuit(store, log)` bounds the final flush. `CookieStoreLookupError` identifies a failed request lookup, including its timeout subclass `CookieStoreTimeoutError`. |
| `./preload` | `installWindowCookiePreload(options)` and `installServiceWorkerCookiePreload(options)` install the applicable APIs through the sandboxed preload. Lower-level exports include `prepareCookieFrame`, `selectCookieInstallation` and the serializable `installCookieShims`.                                                                                                                                                                                       |
| `./shared`  | `cookieIpcChannels(prefix)`, `OMIT_COOKIES_HEADER` and the IPC contracts, including `CookieReply`, `CookieIpcError`, `WindowCookie`, `CookiePush` and `WorkerCookieEvent`. Use the same prefix in main and preload.                                                                                                                                                                                                                                             |

## Configuration

Configure the jar with the public host and either its origin or its registered scheme (the origin is then `scheme://host`; an explicit origin wins), a private HTTPS storage origin such as `https://desk.invalid`, the upstream hostname and the application session's cookies. Set `secureScheme` to the registered scheme’s `secure` privilege so trustworthy responses can clear jar cookies (defaults to false). Keep the storage origin fixed across environments and never request it in this session. Supply a session factory and permission-policy callback for the lazy in-memory HttpOnly replacement probe. The logger implements `debug(fields, message)` and `warn(fields, message)`. Optional `timeoutMs` bounds a protocol lookup or response batch (default five seconds).

With cookie encryption enabled, the first store access can outlast `timeoutMs` while macOS prompts for keychain access after a signature change or Linux unlocks a keyring. Before loading the first window in the example, await `site.cookies.get({ url: "https://desk.invalid" })`. The host controls startup retries and how long to wait for an interactive unlock.

IPC takes the application URL predicate, a webContents ownership check and the session's cookie change source. Worker IPC additionally needs that session's serviceWorkers and a `WakeStorage` adapter. Its synchronous `read()` returns wake records at startup. Its asynchronous `write(records)` atomically replaces the complete index. Set `wakeTimeoutMs` for worker startup, `taskTimeoutMs` for event delivery and `quitTimeoutMs` for wake-index finalization. Chromium keeps the actual subscriptions in `registration.cookies`. See the [service worker contract](docs/spec.md#service-workers) for defaults, limits and recovery.

## Behavior and compatibility

Main sends matching cookies and accepts Set-Cookie only for browser-initiated requests (absent `initiatorOrigin`) or the application origin, and only without the omit marker. Window and service worker fetch wrappers manage the marker. Some requests, including same-origin no-cors fetches and requests from dedicated or shared workers, can lose omit semantics. Direct HTTP(S) requests use Chromium's native cookies.

The jar supports one custom-scheme origin. See the [cookie contract](docs/spec.md) for Clear-Site-Data, script access, outage behavior and [differences from native Chromium](docs/spec.md#known-differences).

## Testing and contributing

Use Node.js `^24.15.0 || >=26.0.0` and pnpm 12.14.0. From the repository root run:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test:e2e
```

`pnpm check` runs lint, formatting checks, type checking, unit tests and the tarball consumer smoke test. Run the smoke test separately with `pnpm test:pack`. It builds and packs the package, installs it in a temporary ESM project, imports the shared entry in Node and type-checks all three entry points.

Run the opt-in, seeded endurance test with `pnpm test:soak` (10 minutes of planned load by default). Its controls and replay instructions are in the [Soak test section](https://github.com/electron-webhost/cookies/blob/main/e2e/README.md#soak-test).

The Playwright suite needs the Electron 45 binary, `openssl` on PATH, a display and loopback ports. Use `pnpm exec install-electron` to fetch the binary explicitly and `xvfb-run -a pnpm test:e2e` on headless Linux. The fixture records Electron and Chromium versions and compares the custom scheme with native HTTP(S). [E2E fixture and coverage](https://github.com/electron-webhost/cookies/blob/main/e2e/README.md)

### Publishing

Publish the first version manually from a clean checkout with `pnpm publish --access public` using an npm account with publish access to the `@electron-webhost` scope. When ready to publish the next release, configure a GitHub Actions trusted publisher in the package settings on npmjs.com. Use owner `electron-webhost`, repository `cookies` and workflow filename `release.yml`. Leave the environment blank and allow direct publishing with `npm publish`. Update the version and changelog, then push a matching `v<version>` tag. A new trusted publisher must complete its first publish within two days of setup. The release workflow checks the version, runs the package checks and publishes the tarball to npm with OIDC and provenance. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
