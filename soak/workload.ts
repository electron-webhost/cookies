import { createHash } from "node:crypto";

export function durationMs(input = "10m") {
  const match = /^(\d+(?:\.\d+)?)([smh])$/.exec(input);
  if (!match) throw new Error("SOAK_DURATION must be a positive duration such as 90s, 10m or 1h");
  const ms = Number(match[1]) * ({ s: 1000, m: 60_000, h: 3_600_000 }[match[2]] ?? 0);
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2 ** 30) throw new Error("SOAK_DURATION out of range: " + input);
  return ms;
}

export const paths = ["/", "/area/", "/scripts/"];
export const weights = [
  ["server", 20],
  ["downgrade", 4],
  ["clear", 1],
  ["documentWrite", 13],
  ["documentRead", 7],
  ["windowStore", 14],
  ["workerStore", 14],
  ["subscription", 5],
  ["stop", 3],
  ["reload", 4],
  ["reopen", 3],
  ["frame", 5],
  ["omit", 4],
  ["race", 3],
] as const;

export function operations(seed: string) {
  let state = createHash("sha256").update(seed).digest().readUInt32LE();
  // Mulberry32. Only the controller draws numbers, never an asynchronous callback.
  function draw(limit: number) {
    state = (state + 0x6d2b79f5) >>> 0;
    let x = Math.imul(state ^ (state >>> 15), state | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return Math.floor((((x ^ (x >>> 14)) >>> 0) / 2 ** 32) * limit);
  }
  const kinds = weights.flatMap(([kind, count]) => Array<typeof kind>(count).fill(kind));
  const methods = ["set", "delete", "get", "all"] as const;
  return (index: number) => ({
    kind: kinds[draw(kinds.length)],
    name: "n" + draw(16),
    path: paths[draw(paths.length)],
    value: "v" + index,
    window: draw(2),
    subframe: !!draw(2),
    worker: draw(2),
    method: methods[draw(4)],
    domain: !!draw(2),
    httpOnly: !draw(4),
    lifetime: ["", "; Max-Age=86400", "; Max-Age=0"][draw(3)],
  });
}
export type Operation = ReturnType<ReturnType<typeof operations>>;
