# Electron cookie E2E

From the repository root, on a graphical host with Electron 45 and `openssl` on PATH:

```sh
pnpm test:e2e
```

The command compiles the fixture main and worker with TypeScript and bundles the sandbox preload with Rolldown into
`dist/e2e/fixture`, then runs Playwright's Electron driver. It uses the package's Electron executable.
The first launch needs that executable installed or available in Electron's download cache.
The list reporter prints the Electron and Chromium versions. Each test result also includes a
`process.versions` attachment. Set `COOKIE_FIXTURE_SCHEME` to exercise a different scheme.

Each test generates a profile and a one-day self-signed certificate. The clean-quit and hard-kill restart tests
reopen their respective profiles. Chromium trusts the generated public key for this launch. Resolver rules
point `cookie.test` and `localhost` at loopback, with proxying disabled. The HTTP and HTTPS
servers bind to random ports on 127.0.0.1 and use the same handler. Test-controlled responses
issue individual Set-Cookie fields and an optional Date, and echo the incoming Cookie bytes.
The two malformed control-byte responses use fixed raw HTTP fields and a lenient loopback
reader on the jar side so they can also reach the parser.

The privileged scheme defaults to `fixture://app`. Its handler forwards GET requests to the
HTTP server, calls the package's jar with the real path, headers, signal and initiator, waits
for response cookie storage, and strips Set-Cookie before returning the response.
The jar uses the profile's persistent Chromium store under `https://<scheme>.invalid` (default `https://fixture.invalid`).
Native requests go through Chromium's HTTP stack. Playwright inspects records in the main
process and normalizes only the site hostname, preserving the domain-cookie leading dot.
Partitioned identity and invalid UTF-8 are compared on the wire. The same sandboxed preload runs in
main and subframes with context isolation. Only the fixture origin installs the package's shims.
Window tests compare page values, Cookie Store errors and change events with Electron's native pages.
The HTTPS ordinary domain supplies the reference for domain cookies, since localhost is single-label.

| Spec                               | Coverage                                                                                                                                                                                                                 |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `clear-site-data.spec.ts`          | Native Clear-Site-Data on navigation and fetch, wildcard and malformed lists, same-response Set-Cookie, storage-host isolation, and window and worker events for clearing and HttpOnly replacement.                      |
| `differential.spec.ts`             | Stored fields, nameless cookies, partitioned identity, wire bytes including a leading BOM, URL-derived default paths, equal-path order within a response, response Date clock skew.                                      |
| `server.spec.ts`                   | HttpOnly downgrade ordering and concurrent real-store reads, domain identity in dev and production, HMR handshake, path deletion, hard-kill persistence and timeout recovery.                                            |
| `initiator.spec.ts`                | Main-process loads, dedicated and shared worker credentials, opaque sandbox frames and foreign initiators.                                                                                                               |
| `document-cookie.spec.ts`          | Script writes, attributes and paths, restart, partition and domain identity, UTF-8.                                                                                                                                      |
| `cookie-store.spec.ts`             | Structured queries, error details, store synchronization, event contents and listener delivery.                                                                                                                          |
| `frames.spec.ts`                   | Inherited cookie URLs, opaque and foreign frames, blob and about:blank.                                                                                                                                                  |
| `credentials.spec.ts`              | Pins the known differences for manifest links, credentials-omit module workers and Cache.add/put on app://. Marker at protocol entry, headers and methods at the HTTP(S) server, argument conversion and fetch failures. |
| `store-outage.spec.ts`             | A store gate checks synchronous/async deadlines, cooldown and snapshot refresh. The network service crash test uses POSIX signals.                                                                                       |
| `redirects.spec.ts`                | Set-Cookie on 302/303/307 for fetch and navigation, manual redirects, the omit marker across same-origin and cross-origin redirects.                                                                                     |
| `requests.spec.ts`                 | Non-2xx Set-Cookie, FormData, Blob and streamed bodies, keepalive, XHR, forms, images, scripts and EventSource.                                                                                                          |
| `cookie-store-identity.spec.ts`    | Native CookieStore identity in windows and workers, event trust, listeners borrowed from other realms.                                                                                                                   |
| `service-worker.spec.ts`           | Script-URL reads, URL resolution, subscriptions and cookiechange contents against a native worker.                                                                                                                       |
| `service-worker-lifecycle.spec.ts` | Wake after stop and restart, hard kills, re-registration, updates, waitUntil keepalive across a real idle-termination window (slow, about 90 s) and timeouts, notification ordering, lost unregister holders.            |

## Soak test

Run `pnpm test:soak` on a graphical host, or `xvfb-run -a pnpm test:soak` on headless Linux. It uses the same fixture build and one fresh Electron profile for the whole run. A separate Playwright config discovers only `soak/`. GitHub Actions runs it weekly and on manual dispatch across Linux, macOS and Windows, with a default load duration of 30 minutes.

| Control         | Meaning                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------ |
| `SOAK_DURATION` | Load duration after warm-up, default `10m`. Examples include `90s`, `10m` and `1h`.                          |
| `SOAK_SEED`     | Any seed string. An empty or omitted value generates a seed and prints it before launch.                     |
| `SOAK_REPORT`   | Optional destination for a copy of the JSON summary. The Playwright result always gets a summary attachment. |

For example, to reproduce a two-minute run:

```sh
SOAK_SEED=nightly-42 SOAK_DURATION=2m SOAK_REPORT=dist/e2e/soak-summary.json pnpm test:soak
```

One local Mulberry32 generator chooses every operation and its arguments. The test runs one warm-up operation of each kind, then four operations per requested second (rounded up). It paces the load and completes every planned operation on slower hosts. The same seed and duration replay the same input sequence. Chromium schedules concurrent writes, notifications and process lifecycles independently. The summary records the runtime versions, seed, operation counts, heap samples, operation index and last 32 inputs. Failures include the phase and Playwright assertion diff. The Playwright JSON report is in `dist/e2e/soak-results/results.json`.

Three windows include a permanent observer and two peers with same-origin child frames. Two service workers run the fixture script with distinct registration scopes. Sixteen cookie names collide across three paths and host-only/domain identities. Each draw uses the following weights out of 100.

| Operations                                                                                     | Weights in the same order                           |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Server Set-Cookie, forced HttpOnly downgrade, Clear-Site-Data                                  | 20, 4, 1                                            |
| Document write, document read                                                                  | 13, 7                                               |
| Window Cookie Store, worker Cookie Store                                                       | 14, 14 (set, delete, get and getAll equally likely) |
| Toggle one worker subscription, stop and wake a worker                                         | 5, 3                                                |
| Reload a peer, close and reopen a peer, replace a child frame                                  | 4, 3, 5                                             |
| Credentials-omit echo, paired server responses and a concurrent document write to one identity | 4, 3                                                |

Server fields vary Path, Domain, HttpOnly and session, persistent or expired lifetime. Every twelve operations, and before changing subscription eligibility, both workers must receive a unique root cookie through a permanent subscription. A stable observer collects actual worker events across restarts. For each scope the test compares the ordered events through that fence with the independent `session.cookies` change stream, filtering by subscription, path, HttpOnly and Chromium change cause. Missing, duplicate, reordered or invented changes fail the comparison. Subscription calls contain three entries during setup and one during load. The small jar and intervals between fences keep the workload below the delivery queue limit.

At each load checkpoint the test also checks:

- Every live document's `document.cookie` and `cookieStore.getAll()`, and each worker's script-URL read, against Chromium's URL-filtered store, including field values and HttpOnly exclusion. The real HTTP upstream echoes the ordered Cookie header at all three paths and an empty header for omit requests.
- The fixture logger, main-process exceptions and rejections, renderer page errors and crashes, preload failures and worker errors. The warning allow-list is empty. Any future exception must match a specific documented warning and include a comment explaining which deliberate operation produces it.
- Main IPC listener counts and handler names against the warm baseline. A fixture-only Node inspector reads the actual frame registration map and compares its size with the live listening documents. Persisted wake records must exactly match current subscriptions, obey the 128-scope and 256-record-per-scope caps, and disappear on wrapped unregister. A final sample after both peers close checks that their registrations are released before another write.
- Electron's external worker request counts and the worker scheduler's live Node timers must drain to zero. The number of renderer processes in Electron's app metrics must equal the number of distinct Chromium process IDs hosting live frames and workers, accounting for process sharing.
- Main V8 used heap after forced collection by the inspector. The baseline is taken after warm-up. Three consecutive post-GC samples above baseline plus the larger of 25% or 16 MiB fail the run. This sustained-growth rule tolerates isolated high samples. The fixture drains its request and event journals between checkpoints so the measurement excludes accumulating test history.
