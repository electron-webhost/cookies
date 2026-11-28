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

**Main process.** Register the scheme before Electron is ready. Install both IPC handlers on the dedicated session before loading the window.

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
const internalOrigin = "https://server.internal";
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

For example, a handler response with `Set-Cookie: theme=dark; Path=/; Secure` makes `theme=dark` visible through `document.cookie` on the next page. Adding `HttpOnly` limits access to eligible upstream requests.

## Public interface

| Export      | Interface                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./main`    | `createCookieJar(options)` returns `cookieHeader(request, signal?)`, `storeResponseCookies(headers, request)` and the script adapter used by IPC. `installCookieIpc(options)` serves windows. `installCookieWorkerIpc(options)` serves workers and returns a handle with `quitAll()`. `flushForQuit(store, log)` bounds the final flush. `CookieStoreLookupError` identifies a failed request lookup, including its timeout subclass `CookieStoreTimeoutError`. |
| `./preload` | `installWindowCookiePreload(options)` and `installServiceWorkerCookiePreload(options)` install the applicable APIs through the sandboxed preload. Lower-level exports include `prepareCookieFrame`, `selectCookieInstallation` and the serializable `installCookieShims`.                                                                                                                                                                                       |
| `./shared`  | `cookieIpcChannels(prefix)`, `OMIT_COOKIES_HEADER` and the IPC contracts, including `CookieReply`, `CookieIpcError`, `WindowCookie`, `CookiePush` and `WorkerCookieEvent`. Use the same prefix in main and preload.                                                                                                                                                                                                                                             |

## Configuration

Configure the jar with the public host and either its origin or its registered scheme (the origin is then `scheme://host`; an explicit origin wins), a private HTTPS storage origin such as `https://desk.invalid`, the upstream hostname and the application session's cookies. Set `secureScheme` to the registered scheme’s `secure` privilege so trustworthy responses can clear jar cookies (defaults to false). Keep the storage origin fixed across environments and never request it in this session. Supply a session factory and permission-policy callback for the lazy in-memory HttpOnly replacement probe. The logger implements `debug(fields, message)` and `warn(fields, message)`. Optional `timeoutMs` bounds a protocol lookup or response batch (default five seconds).

With cookie encryption enabled, the first store access can outlast `timeoutMs` while macOS prompts for keychain access after a signature change or Linux unlocks a keyring. Before loading the first window, read `session.cookies.get({ url: storageOrigin })`. The host controls startup retries and how long to wait for an interactive unlock.

IPC takes the application URL predicate, a webContents ownership check and the session's cookie change source. Worker IPC additionally needs that session's serviceWorkers and a `WakeStorage` adapter. Its synchronous `read()` returns wake records at startup. Its asynchronous `write(records)` atomically replaces the complete index. Optional `quitTimeoutMs` bounds how long `quitAll()` waits for wake-index finalization (default 2,000 ms); at the deadline main warns and quit proceeds, an in-flight atomic write may still finish and queued writes are discarded. Optional `wakeTimeoutMs` bounds each `startWorkerForScope()` call (default 60,000 ms, Chromium's startup limit for an installed Service Worker); a timeout uses the scope's retry schedule and a worker returned after the deadline gets nothing from that attempt. Optional `taskTimeoutMs` bounds each event's keepalive from send until acknowledgement, including pending `waitUntil` promises (default five minutes, matching Chromium's request timeout). Chromium keeps the actual subscriptions in `registration.cookies`.

A subscription waits up to five seconds for its wake-index write, including time in the write queue. A timeout rejects the subscribe before it reaches Chromium. Further subscribes can retry after the outstanding writes settle. A successful native unsubscribe or unregister immediately updates in-memory delivery eligibility and keeps its native result if cleanup fails. Main retries cleanup with the latest index and flushes outstanding changes on clean quit. A forced exit during a storage failure can leave old wake hints on disk.

## Behavior and compatibility

- Main sends matching cookies and accepts Set-Cookie only for browser-initiated requests (absent initiatorOrigin) or the application origin, and only without the `x-electron-cookies-omit` marker. Window and service worker fetch wrappers set or clear that marker for application requests according to the effective credentials mode. Same-origin no-cors, dedicated workers, shared workers and about:blank frames can lose omit semantics. Opaque frames receive no jar cookies, even with include.
- On eligible navigation and subresource responses, an ASCII Clear-Site-Data list containing `"cookies"` or `"*"` clears the private host’s host-only and domain cookies on every path, including HttpOnly. Chromium suppresses Set-Cookie when the same response has either HTTP list token. The jar flushes deletions before delivery. Window and worker events report only script-visible deletions. The jar implements only the cookie portion of site-data clearing.
- Server writes preserve HttpOnly. Scripts can read and write non-HttpOnly cookies, including valid nameless cookies. Document writes parse text and silently ignore rejected cookies. Cookie Store validates structured arguments and rejects invalid writes. Only server response batches explicitly flush before delivery. Concurrent batches that downgrade HttpOnly on overlapping cookie identities can interleave. Old cookies keep their stored flags.
- Window cookie access uses the document creation URL, including across history changes and when another same-origin window's accessor or CookieStore method is applied to the document. Such a borrowed CookieStore method rejects argument-validation failures in the method's window; once the call reaches storage, its promise and any storage error (such as a refused HttpOnly overwrite) belong to the receiving store's window, as in Chromium. Same-origin srcdoc inherits the parent's recorded URL when available. Same-origin blob: and srcdoc without a recorded parent URL retain native cookie APIs and registration methods and receive only the fetch wrapper. Initial and navigated about:blank frames lack preload and jar-cookie inheritance. During a store failure, synchronous reads can return a stale per-URL snapshot or the empty string.
- Explicit script Domain equal to the public host creates a domain cookie even on a single-label host. Partitioned requires Secure but shares ordinary identity, deletion and eviction limits. Cookie Store reports partitioned=false. Server fields with invalid UTF-8 are dropped. Cookie Store TypeError stacks refer to the shim, and fetch rejection messages can refer to Request construction.
- Visible changes reach matching window documents as change events. Main uses the persisted wake index to find service workers by cookie name and path. The active worker checks native subscriptions before dispatching cookiechange. Each event has an independent waitUntil lifetime bounded at five minutes. Events are synthetic (isTrusted=false). Changes during subscribe can be delivered. Removal outside wrapped unregister can leave stale eligibility at a reused scope. Electron 45 gives the same error for missing registrations and transient wake failures. Each scope queues at most 128 waiting changes (oldest dropped first) and shares one wake schedule: an immediate attempt and retries after 100, 400 and 1,600 ms. A change whose worker dies or whose send fails before `started` is retried as the oldest waiting change. After the last failure main warns, drops the queue and retains the index; the next matching change tries again. Three exhausted schedules in a row make a scope's hints dormant until it subscribes again. Each subscribe accepts up to 128 entries and names up to 4,096 bytes; the index holds up to 256 subscriptions per scope and 128 scopes. Successful wrapped unregister clears it. Closing a window releases its change registrations.
- Other custom schemes do not participate. Multiple cookie-bearing custom-scheme sites and using protocol.handle to intercept HTTP(S) are unsupported. Direct HTTP(S) requests use Chromium's native cookies.

The native comparison baseline is Electron 45.0.0 / Chromium 156.0.8078.48. Rerun the differential suite and review the compatibility boundaries on upgrade. See the full request-source policy, outage semantics and native differences in the [cookie contract](docs/spec.md).

## Testing and contributing

Use Node.js `^24.15.0 || >=26.0.0` and pnpm 12.14.0. From the repository root run:

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test:e2e
```

`pnpm check` runs lint, formatting checks, type checking, unit tests and the tarball consumer smoke test. Run the smoke test separately with `pnpm test:pack`. It builds and packs the package, installs it in a temporary ESM project, imports the shared entry in Node and type-checks all three entry points.

Run the opt-in, seeded endurance test with `pnpm test:soak` (10 minutes by default). Its controls and replay instructions are in the [Soak test section](e2e/README.md#soak-test).

The Playwright suite needs the Electron 45 binary, `openssl` on PATH, a display and loopback ports. Use `pnpm exec install-electron` to fetch the binary explicitly and `xvfb-run -a pnpm test:e2e` on headless Linux. The fixture records Electron and Chromium versions and compares the custom scheme with native HTTP(S). [E2E fixture and coverage](https://github.com/electron-webhost/cookies/blob/main/e2e/README.md)

### Publishing

Publish the first version manually from a clean checkout with `pnpm publish --access public` using an npm account with publish access to the `@electron-webhost` scope. Then configure a GitHub Actions trusted publisher in the package settings on npmjs.com. Use owner `electron-webhost`, repository `cookies` and workflow filename `release.yml`, leaving the environment blank. For subsequent releases, update the version and changelog, then push a matching `v<version>` tag. The release workflow checks the version, runs the package checks and publishes the tarball to npm with OIDC and provenance. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
