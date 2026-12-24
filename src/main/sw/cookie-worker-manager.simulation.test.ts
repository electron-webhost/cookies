/**
 * Runs the real manager against a simulated clock, disk and browser. fast-check picks the order in which
 * operations, cookie changes, failures and timeouts happen, and shrinks a failure to a short list of steps.
 * Replay one by passing the printed `seed` and `path` to `fc.assert`.
 */
import * as fc from "fast-check";
import { expect, it } from "vitest";

import {
  CookieWorkerManager,
  type CookieItem,
  type Operation,
  type OwnerId,
  type WakeRecord,
  type WorkerPort,
} from "./cookie-worker-manager.ts";
import { deferred } from "./deferred.ts";

const RUNS = Number(process.env.SIMULATION_RUNS) || 2_000;
const SCOPES = ["app://app/a/", "app://app/b/"] as const;
type Scope = (typeof SCOPES)[number];

interface Item extends CookieItem {
  readonly id: number;
}

const scopeArbitrary = fc.constantFrom(...SCOPES);
const nameArbitrary = fc.constantFrom("x", "y", undefined);
const pick = fc.nat({ max: 7 });
const stepArbitrary = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      type: fc.constant("acquire"),
      scope: scopeArbitrary,
      kind: fc.constantFrom("subscribe", "subscribe", "unsubscribe", "unregister"),
      names: fc.uniqueArray(nameArbitrary, { minLength: 1, maxLength: 2 }),
      owner: fc.constantFrom("frame-1", "frame-2", "worker"),
    }),
  },
  { weight: 4, arbitrary: fc.record({ type: fc.constant("complete"), pick, success: fc.boolean() }) },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant("change"),
      name: fc.constantFrom("x", "y"),
      path: fc.constantFrom("/", "/a", "/b"),
    }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constant("wake"),
      pick,
      result: fc.constantFrom("worker", "worker", "worker", "worker", "broken worker", "failure", "missing"),
    }),
  },
  { weight: 5, arbitrary: fc.record({ type: fc.constant("write"), success: fc.boolean() }) },
  {
    weight: 5,
    arbitrary: fc.record({ type: fc.constant("report"), pick, message: fc.constantFrom("started", "ack", "nack") }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ type: fc.constant("destroy frame"), owner: fc.constantFrom("frame-1", "frame-2") }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("destroy worker"), scope: scopeArbitrary }) },
  { weight: 2, arbitrary: fc.record({ type: fc.constant("outage") }) },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("advance"),
      ms: fc.constantFrom(100, 400, 1_600, 5_000, 10_000, 60_000, 300_000),
    }),
  },
);
type Step = typeof stepArbitrary extends fc.Arbitrary<infer T> ? T : never;

/**
 * Called from a microtask, so Node drains every queued microtask before this tick, as it does between two native
 * events. An event loop turn would do the same, but is slow enough on some CI runners to take most of the test's time.
 */
const settle = () => new Promise<void>((resolve) => process.nextTick(resolve));

function at<T>(items: readonly T[], index: number): T | undefined {
  return items.length ? items[index % items.length] : undefined;
}

function simulatedClock() {
  const timers = new Set<{ due: number; callback: () => void }>();
  let time = 0;
  let order = 0;
  return {
    timers,
    now: () => ++order,
    after(ms: number, callback: () => void) {
      const timer = { due: time + ms, callback };
      timers.add(timer);
      return () => void timers.delete(timer);
    },
    async advance(ms: number) {
      const end = time + ms;
      for (;;) {
        const [next] = [...timers].filter(({ due }) => due <= end).toSorted((a, b) => a.due - b.due);
        if (!next) break;
        time = next.due;
        timers.delete(next);
        next.callback();
        await settle();
      }
      time = end;
    },
    async advanceToNextTimer() {
      await this.advance(Math.min(...[...timers].map(({ due }) => due)) - time);
    },
  };
}

/** What the browser-side outcomes allow: the main process must never be more permissive than this. */
class ExpectedSubscriptions {
  readonly #scopes = new Map<Scope, Map<string | undefined, { eligible: boolean; pinned: boolean; since: number }>>(
    SCOPES.map((scope) => [scope, new Map()]),
  );
  /** A missing-registration reply may have removed these records, so only the upper bound applies. */
  readonly uncertain = new Set<Scope>();

  restore(scope: Scope, name: string) {
    this.#scopes.get(scope)!.set(name, { eligible: true, pinned: false, since: 0 });
  }

  settle({ scope, operation, since }: Grant, outcome: "success" | "failure" | "destroyed" | "expired") {
    const records = this.#scopes.get(scope)!;
    if (outcome === "failure") return;
    if (operation.kind === "unregister") {
      if (outcome === "success") records.clear();
      // The native unregister may have been committed. Its records may wake a worker but authorize nothing.
      else for (const record of records.values()) record.eligible = false;
      return;
    }
    for (const { name } of operation.subscriptions) {
      const record = records.get(name);
      if (operation.kind === "subscribe") {
        records.set(name, {
          eligible: true,
          pinned: outcome === "expired" || record?.pinned === true,
          since: record?.eligible ? record.since : since,
        });
      } else if (outcome === "success" && !record?.pinned) records.delete(name);
    }
  }

  names(scope: Scope) {
    return [...this.#scopes.get(scope)!].filter(([, { eligible }]) => eligible).map(([name]) => name);
  }

  allows(scope: Scope, name: string, time: number) {
    const records = this.#scopes.get(scope)!;
    return [name, undefined].some((key) => {
      const record = records.get(key);
      return record?.eligible === true && record.since < time;
    });
  }
}

interface Grant {
  readonly id: string;
  readonly scope: Scope;
  readonly operation: Operation;
  readonly owner: OwnerId;
  readonly since: number;
}

interface Delivery {
  readonly scope: Scope;
  readonly versionId: number;
  readonly eventId: string;
  readonly change: number;
  started: boolean;
}

function simulate(restored: boolean) {
  const clock = simulatedClock();
  const subscriptions = new ExpectedSubscriptions();
  let disk: readonly WakeRecord[] = [];
  if (restored) {
    disk = [{ scope: SCOPES[0], name: "x", since: 7, eligible: true }];
    subscriptions.restore(SCOPES[0], "x");
  }
  const write: { settle?: (success: boolean) => void; count: number; failed: boolean } = { count: 0, failed: false };
  let wakes: { scope: Scope; progress: number; done: ReturnType<typeof deferred<WorkerPort<Item> | null>> }[] = [];
  const versions = new Map<Scope, number>(SCOPES.map((scope, index) => [scope, index + 1]));
  let nextVersion = SCOPES.length + 1;
  const deliveries: Delivery[] = [];
  const latest = new Map<Scope, Delivery>();
  const dispatched: { scope: Scope; change: number }[] = [];
  const tasks: { versionId: number; ends: number }[] = [];
  const changes = new Map<number, number>();
  /** The newest change when a scope's queue was last cancelled by unregister. */
  const cancelled = new Map<Scope, number>();
  const grants: Grant[] = [];
  const active = new Map<string, Grant>();
  const progress = new Map<Scope, number>(SCOPES.map((scope) => [scope, 0]));
  let waiting = 0;
  let closed = false;
  // The manager catches errors thrown by its ports, so collect violations instead of throwing there.
  const violations: string[] = [];
  const check = (holds: boolean, violation: string) => {
    if (!holds) violations.push(violation);
  };

  const heldTasks = () => tasks.filter(({ ends }) => ends === 0).length;

  function advanceProgress(scope: Scope) {
    progress.set(scope, progress.get(scope)! + 1);
  }

  function finish(grant: Grant, outcome: Parameters<ExpectedSubscriptions["settle"]>[1]) {
    if (!active.delete(grant.id)) return;
    subscriptions.settle(grant, outcome);
    if (grant.operation.kind === "unregister" && outcome !== "failure") cancelled.set(grant.scope, changes.size);
    if (outcome === "success") advanceProgress(grant.scope);
  }

  const manager = new CookieWorkerManager<Item>({
    scheduler: clock,
    storage: {
      read: () => disk,
      write(records) {
        check(!write.settle, "two index writes overlap");
        write.count++;
        const snapshot = structuredClone(records);
        const done = deferred<void>();
        write.settle = (success) => {
          write.settle = undefined;
          write.failed = !success;
          if (success) {
            disk = snapshot;
            done.resolve();
          } else done.reject(new Error("disk full"));
        };
        return done.promise;
      },
    },
    logger: {
      warn(fields, message) {
        check(message !== "Cookie change delivery failed", "a delivery queue hit an unexpected error");
        const grant = "operationId" in fields && fields.operationId ? active.get(fields.operationId) : undefined;
        if (grant) finish(grant, "expired");
      },
    },
    native: {
      startWorkerForScope(target) {
        check(!closed, "a worker was started after quit");
        const scope = SCOPES.find((known) => known === target)!;
        check(changes.size > (cancelled.get(scope) ?? 0), "a worker was started for changes cancelled by unregister");
        const done = deferred<WorkerPort<Item> | null>();
        wakes.push({ scope, progress: progress.get(scope)!, done });
        return done.promise;
      },
    },
  });

  function port(scope: Scope, broken: boolean): WorkerPort<Item> {
    const versionId = versions.get(scope)!;
    return {
      scope,
      versionId,
      startTask() {
        const task = { versionId, ends: 0 };
        tasks.push(task);
        return {
          end() {
            task.ends++;
            check(task.ends === 1, "a keep-alive task ended twice");
          },
        };
      },
      send({ eventId, changed }) {
        if (broken) throw new Error("render frame gone");
        check(!closed, "a change was sent after quit");
        const [{ id, name }] = changed;
        const previous = latest.get(scope);
        check(
          !previous || id > previous.change || (id === previous.change && !previous.started),
          `change ${id} was sent to ${scope} after change ${previous?.change}`,
        );
        check(
          subscriptions.allows(scope, name, changes.get(id)!),
          `change ${id} of ${name} reached ${scope} without a subscription that covers it`,
        );
        const delivery = { scope, versionId, eventId, change: id, started: false };
        latest.set(scope, delivery);
        deliveries.push(delivery);
      },
      finish(eventId) {
        remove(eventId);
      },
    };
  }

  function remove(eventId: string) {
    const index = deliveries.findIndex((delivery) => delivery.eventId === eventId);
    if (index >= 0) deliveries.splice(index, 1);
  }

  function acquire(scope: Scope, operation: Operation, owner: OwnerId) {
    const since = clock.now();
    waiting++;
    const granted = ({ operationId }: { operationId: string }) => {
      waiting--;
      check(![...active.values()].some((grant) => grant.scope === scope), `${scope} has two granted operations`);
      if (operation.kind === "subscribe") {
        const saved = new Set(disk.filter((record) => record.scope === scope).map(({ name }) => name));
        check(
          operation.subscriptions.every(({ name }) => saved.has(name)),
          "a subscribe was granted before its records reached the disk",
        );
      }
      const grant = { id: operationId, scope, operation, owner, since };
      grants.push(grant);
      active.set(operationId, grant);
      advanceProgress(scope);
    };
    void manager.acquire(scope, operation, owner).then(granted, () => waiting--);
  }

  function complete(grant: Grant, success: boolean) {
    finish(grant, success ? "success" : "failure");
    void manager.complete(grant.id, success, grant.owner);
  }

  function destroy(owner: OwnerId) {
    for (const grant of active.values()) if (grant.owner === owner) finish(grant, "destroyed");
    if (typeof owner === "number") manager.workerDestroyed(owner);
    else manager.ownerDestroyed(owner);
  }

  function change(name: string, path: string) {
    const id = changes.size + 1;
    const time = clock.now();
    changes.set(id, time);
    manager.onChange({ changed: [{ id, name, path }], deleted: [], time });
    return id;
  }

  function wake(index: number, result: "worker" | "broken worker" | "failure" | "missing") {
    const pending = at(wakes, index);
    if (!pending) return;
    wakes = wakes.filter((other) => other !== pending);
    const { scope, done } = pending;
    if (result === "failure") done.reject(new Error("start failed"));
    else if (result === "missing") {
      // Cleanup may only remove records when no operation has progressed since this wake began.
      if (progress.get(scope) === pending.progress) subscriptions.uncertain.add(scope);
      done.resolve(null);
    } else done.resolve(port(scope, result === "broken worker"));
  }

  function report(index: number, message: "started" | "ack" | "nack") {
    const delivery = at(deliveries, index);
    if (!delivery) return;
    // Mirror the preload: it reports started before it can acknowledge, and rejects only before dispatch.
    if (message === "nack") {
      if (delivery.started) return;
      remove(delivery.eventId);
      manager.nack(delivery);
    } else if (message === "started" || !delivery.started) {
      delivery.started = true;
      dispatched.push({ scope: delivery.scope, change: delivery.change });
      manager.started(delivery);
    } else {
      remove(delivery.eventId);
      manager.ack(delivery);
    }
  }

  async function run(step: Step) {
    switch (step.type) {
      case "acquire": {
        const { scope, kind, names } = step;
        const owner = step.owner === "worker" ? versions.get(scope)! : step.owner;
        const entries = names.map((name) => (name === undefined ? {} : { name }));
        acquire(scope, kind === "unregister" ? { kind } : { kind, subscriptions: entries }, owner);
        break;
      }
      case "complete": {
        // Includes operations that already finished: a late completion must change nothing.
        const grant = at(grants.toReversed(), step.pick);
        if (grant) complete(grant, step.success);
        break;
      }
      case "change":
        change(step.name, step.path);
        break;
      case "wake":
        wake(step.pick, step.result);
        break;
      case "write":
        write.settle?.(step.success);
        break;
      case "report":
        report(step.pick, step.message);
        break;
      case "destroy frame":
        destroy(step.owner);
        break;
      case "destroy worker": {
        const versionId = versions.get(step.scope)!;
        versions.set(step.scope, nextVersion++);
        for (const { eventId } of deliveries.filter((delivery) => delivery.versionId === versionId)) remove(eventId);
        destroy(versionId);
        check(
          tasks.every((task) => task.versionId !== versionId || task.ends === 1),
          "a destroyed worker still holds a keep-alive task",
        );
        break;
      }
      case "outage":
        for (let attempt = 0; attempt < 4; attempt++) {
          while (wakes.length) wake(0, "failure");
          await settle();
          await clock.advance(1_600);
        }
        break;
      case "advance":
        await clock.advance(step.ms);
        break;
    }
    await settle();
  }

  function verifyDisk() {
    for (const scope of SCOPES) {
      const saved = disk.filter((record) => record.scope === scope && record.eligible).map(({ name }) => name);
      const expected = subscriptions.names(scope);
      if (subscriptions.uncertain.has(scope)) expect(expected).toEqual(expect.arrayContaining(saved));
      else expect(new Set(saved), `subscriptions saved for ${scope}`).toEqual(new Set(expected));
    }
  }

  /** New work succeeds from here on. */
  async function drain() {
    for (let round = 0; round < 1_000; round++) {
      if (write.settle) write.settle(true);
      else if (wakes.length) wake(0, "worker");
      else if (deliveries.length) report(0, "ack");
      else if (clock.timers.size) await clock.advanceToNextTimer();
      else return;
      await settle();
    }
    throw new Error("The manager did not become idle after recovery");
  }

  /** Whatever hung stays hung. Only the manager's own timeouts can release it. */
  async function recover() {
    wakes = [];
    deliveries.length = 0;
    await drain();
    expect(waiting, "operations that never settled").toBe(0);
    expect(active.size, "leases that never expired").toBe(0);
    expect(heldTasks(), "keep-alive tasks still held").toBe(0);
    if (!write.failed) verifyDisk();
  }

  /** Each change starts exactly once, in order, in every scope with a matching subscription. */
  async function verifyDelivery() {
    for (const scope of SCOPES) {
      // A confirmed subscribe also wakes a scope that went dormant during an outage.
      acquire(scope, { kind: "subscribe", subscriptions: [{ name: "probe" }] }, "frame-3");
      await settle();
      write.settle?.(true);
      await settle();
      expect(active.size, "subscribe granted after recovery").toBe(1);
      const [grant] = active.values();
      complete(grant, true);
      await drain();
    }
    dispatched.length = 0;
    const probes = ["probe", "x", "y", "probe"].map((name) => ({ name, id: change(name, "/") }));
    // One failed start and one worker that stops before dispatch must not lose a change.
    for (const result of ["failure", "worker"] as const) {
      while (wakes.length) wake(0, result);
      await settle();
      await clock.advance(100);
    }
    while (deliveries.length) report(0, "nack");
    await settle();
    await drain();
    for (const scope of SCOPES) {
      const names = subscriptions.names(scope);
      const matching = probes.filter(({ name }) => names.includes(name) || names.includes(undefined));
      const received = dispatched.filter((entry) => entry.scope === scope).map((entry) => entry.change);
      if (subscriptions.uncertain.has(scope)) {
        const certain = probes.filter(({ name }) => name === "probe").map(({ id }) => id);
        expect(received).toEqual(expect.arrayContaining(certain));
      } else expect(received, `changes delivered to ${scope}`).toEqual(matching.map(({ id }) => id));
    }
  }

  async function quit(storage: "working" | "stalled") {
    for (const grant of active.values()) finish(grant, "destroyed");
    closed = true;
    let finished = false;
    void manager.quitAll().then(() => (finished = true));
    await settle();
    if (storage === "stalled" && write.settle) {
      await clock.advance(2_000);
      expect(finished, "quit waits at most two seconds for the disk").toBe(true);
      const { count } = write;
      write.settle(true);
      await settle();
      expect(write.count, "index writes started after the quit deadline").toBe(count);
      return;
    }
    while (write.settle) {
      write.settle(true);
      await settle();
    }
    expect(finished, "quit completes once the disk settles").toBe(true);
    expect(heldTasks(), "keep-alive tasks held after quit").toBe(0);
    verifyDisk();
  }

  return { run, recover, verifyDelivery, quit, violations };
}

it("keeps its delivery, ownership and persistence guarantees under any order of events", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(stepArbitrary, { maxLength: 80, size: "max" }),
      fc.boolean(),
      fc.constantFrom("recover", "quit", "quit with a stalled disk"),
      async (steps, restored, ending) => {
        const simulation = simulate(restored);
        for (const step of steps) {
          await simulation.run(step);
          expect(simulation.violations.join("\n")).toBe("");
        }
        if (ending === "recover") {
          await simulation.recover();
          await simulation.verifyDelivery();
        }
        await simulation.quit(ending === "quit with a stalled disk" ? "stalled" : "working");
        expect(simulation.violations.join("\n")).toBe("");
      },
    ),
    { numRuns: RUNS },
  );
}, 600_000);
