# @electron-webhost/cookies

If your Electron app serves pages over a custom scheme, Chromium does not process `Set-Cookie` headers on custom-scheme responses. For one custom-scheme application origin, `@electron-webhost/cookies` connects server cookies, `document.cookie`, and the Cookie Store API to the same Electron session store. Windows use both script APIs, and service workers use `cookieStore`. The host owns scheme registration, protocol handling, URL mapping, header shaping, and window creation.

## Install

Use Electron 45 and an ESM main process. The package publishes ESM JavaScript and TypeScript declarations.

```sh
npm install @electron-webhost/cookies
npm install --save-dev electron@45
```

Bundle the preload entry into a single CommonJS file for Electron's sandbox, keeping `electron` external. Turn off function-name preservation (`keepNames` in esbuild) and any transform that adds helpers to functions. Electron serializes the shims into the page, where such helpers are undefined: the preload then fails, script APIs see no jar cookies, and `credentials: "omit"` requests still send them.

## Wiring one origin

This example uses `desk://local` as the application origin and `https://desk.invalid` as the storage origin. The `./host.js` module supplies the host's logger, session permission policy, persistent wake storage, and application request handler. The handler accepts a Fetch `Request` at the fixed internal origin and returns a `Response` (including any redirect) with relative or application-origin `Location` headers.

### Main process setup

Register the custom scheme before Electron is ready. Install the window and service worker IPC handlers before loading the window, and use the dedicated session for cookie changes and service workers.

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
import { app, BrowserWindow, ipcMain, protocol, session, type Session, type WebContents } from "electron";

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

function installCookies(site: Session) {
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
  return { jar, workers };
}
```

### Protocol handler, window, and shutdown

Continue in the main process. Pass the original request headers and Electron's `initiatorOrigin` to both jar methods, and set the jar's `Cookie` header only on the outgoing header copy. Apply any host-specific request or response header policy at this boundary.

```ts
async function start() {
  const site = session.fromPartition("persist:desk");
  const { jar, workers } = installCookies(site);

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
  // Runs after all windows accept quit.
  app.once("will-quit", (event) => {
    event.preventDefault();
    void Promise.all([workers.quitAll(), flushForQuit(site.cookies, log)]).finally(() => app.quit());
  });

  await win.loadURL(origin + "/");
}

// A top-level `await app.whenReady()` never resolves: Electron waits for this module to finish loading first.
void app.whenReady().then(start);
```

### Preload

Use the same bundled preload for the window, its subframes, and service workers. Install the applicable APIs at preload entry, before application scripts run.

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

For example, when a handler returns `Set-Cookie: theme=dark; Path=/; Secure`, the next page sees `theme=dark` through `document.cookie`. Adding `HttpOnly` hides the cookie from script reads while still sending it on eligible requests.

## API

### `@electron-webhost/cookies/main`

- `createCookieJar(options)` — returns `cookieHeader(request, signal?)`, `storeResponseCookies(headers, request)`, and the script adapter used by IPC.
- `installCookieIpc(options)` — serves windows.
- `installCookieWorkerIpc(options)` — serves service workers and returns a handle with `quitAll()`.
- `stripCookieMarkers(headers)` — removes the omit marker from the outgoing header copy.
- `flushForQuit(store, log)` — bounds the final store flush on shutdown.
- `CookieStoreLookupError` — identifies a failed request lookup, including its timeout subclass `CookieStoreTimeoutError`.

### `@electron-webhost/cookies/preload`

- `installWindowCookiePreload(options)` and `installServiceWorkerCookiePreload(options)` — install the applicable APIs through the sandboxed preload.
- `prepareCookieFrame`, `selectCookieInstallation`, and serializable `installCookieShims` — lower-level exports for custom preload wiring.

### `@electron-webhost/cookies/shared`

- `cookieIpcChannels(prefix)` and `OMIT_COOKIES_HEADER` — channel names and the omit header marker; use the same `prefix` in the main process and preload.
- IPC contracts — `CookieReply`, `CookieIpcError`, `WindowCookie`, `CookiePush`, and `WorkerCookieEvent`.

## Configuration

### Jar

- **Application origin**: supply the public host and either its origin or its registered custom scheme (which derives `scheme://host`; an explicit origin wins).
- **Storage origin**: provide a private HTTPS origin such as `https://desk.invalid`. Keep this storage origin fixed across environments and never request it in this session.
- **Upstream and store**: pass the upstream hostname and the application session's cookies. A server `Domain` must equal the upstream hostname; [parent domains are rejected](docs/spec.md#known-differences).
- **`secureScheme`**: match the custom scheme's `secure` privilege so trustworthy responses can clear jar cookies (defaults to `false`).
- **`HttpOnly` replacement probe**: supply a session factory and permission-policy callback for the lazy in-memory `HttpOnly` replacement probe.
- **Logger**: implement `debug(fields, message)` and `warn(fields, message)`.
- **`timeoutMs`**: optionally bound a protocol lookup or response batch (defaults to five seconds).

### Startup with encrypted cookie stores

With cookie encryption enabled, the first store access can outlast `timeoutMs` while macOS prompts for keychain access after a signature change or Linux unlocks a keyring. Before loading the first window in the example, await `site.cookies.get({ url: "https://desk.invalid" })`. The host controls startup retries and how long to wait for an interactive unlock.

### Window and service worker IPC

Window IPC requires:

- the application URL predicate;
- a `WebContents` ownership check;
- the session's cookie change source.

Service worker IPC additionally requires:

- the session's `serviceWorkers`;
- a `WakeStorage` adapter whose synchronous `read()` returns wake records at startup and whose asynchronous `write(records)` atomically replaces the complete index;
- optional timeouts: `wakeTimeoutMs` for worker startup, `taskTimeoutMs` for event delivery, and `quitTimeoutMs` for wake-index finalization.

Chromium keeps the actual subscriptions in `registration.cookies`. See the [service worker contract](docs/spec.md#service-workers) for defaults, limits, and recovery.

## Behavior

- Each jar supports one custom-scheme application origin. Direct HTTP(S) requests use Chromium's native cookies.
- The main process sends matching cookies and accepts `Set-Cookie` only for browser-initiated requests (absent `initiatorOrigin`) or the application origin, and only when the omit marker is absent.
- Window and service worker `fetch` wrappers manage the omit marker. Some requests, including same-origin `no-cors` fetches and requests from dedicated or shared workers, can lose omit semantics.

See the [cookie contract](docs/spec.md) for `Clear-Site-Data`, script access, outage behavior, and [differences from native Chromium](docs/spec.md#known-differences).

## Testing and publishing

### Testing

Use Node.js `^24.15.0 || >=26.0.0` and pnpm 12.14.0. From the repository root, run:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test:e2e
```

- `pnpm check` runs lint, formatting checks, type checking, unit tests, and the tarball consumer smoke test.
- `pnpm test` includes a simulation of the service worker manager that checks its guarantees over 2,000 random event orders. A failure prints a shortened list of steps with the seed and path to replay it. Set `SIMULATION_RUNS` for a longer search.
- `pnpm test:pack` runs the smoke test alone: it builds and packs the package, installs it in a temporary ESM project, imports the shared entry in Node, and type-checks all three entry points.
- `pnpm test:e2e` runs the Playwright suite, which requires the Electron 45 binary, `openssl` on `PATH`, a display, and loopback ports. Run `pnpm exec install-electron` to fetch the binary explicitly, and use `xvfb-run -a pnpm test:e2e` on headless Linux. The fixture records Electron and Chromium versions and compares the custom scheme with native HTTP(S). See [E2E fixture and coverage](https://github.com/electron-webhost/cookies/blob/main/e2e/README.md).
- `pnpm test:soak` runs the opt-in, seeded endurance test (10 minutes of planned load by default). See the [Soak test section](https://github.com/electron-webhost/cookies/blob/main/e2e/README.md#soak-test) for controls and replay instructions.

### Publishing

Releases are published from GitHub Actions with npm trusted publishing (OIDC) and provenance; no npm token is stored in the repository. The trusted publisher on `npmjs.com` is owner `electron-webhost`, repository `cookies`, workflow `release.yml`, with no environment.

To release, update the version and changelog on `main`, then push a matching `v<version>` tag. The release workflow runs the full CI matrix, checks that the tag matches `package.json`, skips publishing when that version is already on npm, runs the package checks, and publishes the tarball. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).
