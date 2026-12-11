/**
 * Pure parts of the swamp datastore harness: the exit-code contract,
 * history recording in elle-cli's JSON format, the acknowledged-write checks,
 * and the fault (nemesis) commands run on serve nodes.
 *
 * @module
 */

/** Jepsen completion type. */
export type OpType = "invoke" | "ok" | "fail" | "info";

/**
 * Map a swamp CLI result to a Jepsen completion type, per the v3 exit-code
 * contract: 0 landed, 75 nothing landed (safe to retry), anything else
 * (1 `commit_may_land`, `*_partly_committed`, crashes, timeouts) unknown.
 */
export function completionType(code: number, timedOut = false): OpType {
  if (timedOut) return "info";
  if (code === 0) return "ok";
  if (code === 75) return "fail";
  return "info";
}

/** Error code a swamp `--json` error printed, if any. */
export function swampErrorCode(output: string): string | null {
  const m = output.match(/"code"\s*:\s*"([a-z0-9_.-]+)"/i);
  return m ? m[1] : null;
}

/** One micro-op: append or read. */
export type MicroOp = ["append", number, number] | [
  "r",
  number,
  number[] | null,
];

/** One history event, as elle-cli reads it. */
export interface HistoryEvent {
  index: number;
  process: number;
  type: OpType;
  f: "txn";
  value: MicroOp[];
  time: number;
  node?: string;
  error?: string;
}

/** Appends events in real-time order and numbers them. */
export class History {
  readonly events: HistoryEvent[] = [];
  #t0 = performance.now();

  /** Record an event now. */
  add(
    process: number,
    type: OpType,
    value: MicroOp[],
    extra: { node?: string; error?: string } = {},
  ): HistoryEvent {
    const ev: HistoryEvent = {
      index: this.events.length,
      process,
      type,
      f: "txn",
      value,
      time: Math.round((performance.now() - this.#t0) * 1e6),
      ...extra,
    };
    this.events.push(ev);
    return ev;
  }
}

/** Count events by completion type. */
export function countTypes(events: HistoryEvent[]): Record<OpType, number> {
  const c: Record<OpType, number> = { invoke: 0, ok: 0, fail: 0, info: 0 };
  for (const e of events) c[e.type]++;
  return c;
}

/** Result of the acknowledged-write checks. */
export interface AckCheck {
  /** `:ok` appends missing from the final read of their key (lost writes). */
  lost: { key: number; value: number }[];
  /** `:fail` appends present in a final read (exit 75 but it landed). */
  failedButPresent: { key: number; value: number }[];
  /** Values that appear twice in one final read (a retry landed twice). */
  duplicates: { key: number; value: number }[];
  /** `:info` appends: how many landed and how many did not. */
  indeterminate: { landed: number; absent: number };
  /** Keys with no final read at all. */
  unreadKeys: number[];
}

/**
 * Check every append against the final reads (the longest list read for each
 * key after healing). `:ok` must be present, `:fail` must be absent, and no
 * value may appear twice.
 */
export function checkAcknowledged(
  events: HistoryEvent[],
  finalReads: Map<number, number[]>,
): AckCheck {
  const result: AckCheck = {
    lost: [],
    failedButPresent: [],
    duplicates: [],
    indeterminate: { landed: 0, absent: 0 },
    unreadKeys: [],
  };
  const keys = new Set<number>();
  for (const e of events) {
    if (e.type === "invoke") continue;
    for (const op of e.value) {
      if (op[0] !== "append") continue;
      const [, key, value] = op;
      keys.add(key);
      const read = finalReads.get(key);
      if (!read) continue;
      const present = read.includes(value);
      if (e.type === "ok" && !present) result.lost.push({ key, value });
      if (e.type === "fail" && present) {
        result.failedButPresent.push({ key, value });
      }
      if (e.type === "info") {
        if (present) result.indeterminate.landed++;
        else result.indeterminate.absent++;
      }
    }
  }
  for (const [key, read] of finalReads) {
    const seen = new Set<number>();
    for (const v of read) {
      if (seen.has(v)) result.duplicates.push({ key, value: v });
      seen.add(v);
    }
  }
  result.unreadKeys = [...keys].filter((k) => !finalReads.has(k)).sort();
  return result;
}

/** Faults the nemesis can inject. */
export const NEMESES = [
  "kill-leader",
  "pause-leader",
  "kill-follower",
  "pause-follower",
  "partition-leader-bucket",
  "partition-leader-peers",
  "clock-skew-leader",
  "compact-history",
] as const;

/** A nemesis fault kind. */
export type Nemesis = typeof NEMESES[number];

/** Remote shell commands for starting and healing each fault. */
export function nemesisCommands(
  kind: Nemesis,
  vpcCidr: string,
  peers: string[] = [],
): { start: string; heal: string } {
  const pid = "$(systemctl show -p MainPID --value swamp-serve)";
  const chain = "JEPSEN";
  const ensure =
    `sudo iptables -N ${chain} 2>/dev/null; sudo iptables -C OUTPUT -j ${chain} 2>/dev/null || sudo iptables -I OUTPUT -j ${chain}; ` +
    `sudo iptables -C INPUT -j ${chain} 2>/dev/null || sudo iptables -I INPUT -j ${chain}`;
  const flush = `sudo iptables -F ${chain} 2>/dev/null; true`;
  switch (kind) {
    case "kill-leader":
    case "kill-follower":
      return {
        start: "sudo systemctl kill -s KILL swamp-serve",
        heal:
          "sudo systemctl reset-failed swamp-serve; sudo systemctl start swamp-serve",
      };
    case "pause-leader":
    case "pause-follower":
      return {
        start: `sudo kill -STOP ${pid}`,
        heal: `sudo kill -CONT ${pid}`,
      };
    case "partition-leader-bucket":
      // Drop HTTPS to anything outside the VPC: S3 (and swamp-club) unreachable.
      return {
        start:
          `${ensure}; sudo iptables -A ${chain} -p tcp --dport 443 ! -d ${vpcCidr} -j DROP`,
        heal: flush,
      };
    case "clock-skew-leader":
      // Stop time sync and step the clock 30 s ahead; heal restores sync.
      return {
        start:
          'sudo systemctl stop systemd-timesyncd chrony 2>/dev/null; sudo date -s "@$(($(date +%s) + 30))" >/dev/null',
        heal:
          "sudo systemctl start systemd-timesyncd 2>/dev/null || sudo systemctl start chrony; sudo timedatectl set-ntp true 2>/dev/null; true",
      };
    case "compact-history":
      // Run by the harness itself through serve, not on the node.
      return { start: "true", heal: "true" };
    case "partition-leader-peers":
      // Cut the leader off from the other serve nodes only; clients and S3 stay.
      return {
        start: `${ensure}; ` +
          peers.map((p) =>
            `sudo iptables -A ${chain} -s ${p} -j DROP; sudo iptables -A ${chain} -d ${p} -j DROP`
          ).join("; "),
        heal: flush,
      };
  }
}

/** Does the fault target the leader (otherwise a follower)? */
export function targetsLeader(kind: Nemesis): boolean {
  return kind.endsWith("-leader") || kind.includes("-leader-") ||
    kind === "compact-history";
}

/**
 * Judge a node's role from its serve log lines (oldest first): the last line
 * that names a role wins.
 */
export function roleFromLog(
  lines: string[],
): "leader" | "follower" | "unknown" {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (/This serve node leads the datastore/i.test(l)) return "leader";
    if (/this node follows it/i.test(l)) return "follower";
  }
  return "unknown";
}

/** Parse the list a `swamp data query --select content --json` printed. */
export function parseReadValues(stdout: string): number[] | null {
  const start = stdout.indexOf("{");
  if (start < 0) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(stdout.slice(start));
  } catch {
    return null;
  }
  const results = (doc as { results?: unknown[] }).results;
  if (!Array.isArray(results)) return null;
  if (results.length === 0) return [];
  const first = results[0] as { values?: unknown };
  if (!Array.isArray(first?.values)) return null;
  return first.values.filter((v): v is number => Number.isInteger(v));
}
