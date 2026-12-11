import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import {
  checkAcknowledged,
  completionType,
  countTypes,
  History,
  nemesisCommands,
  parseReadValues,
  roleFromLog,
  swampErrorCode,
  targetsLeader,
} from "./lib/swamp_harness.ts";
import { valuesOf } from "./jepsen_kv.ts";

Deno.test("completionType follows the v3 exit-code contract", () => {
  assertEquals(completionType(0), "ok");
  assertEquals(completionType(75), "fail");
  assertEquals(completionType(1), "info");
  assertEquals(completionType(124), "info");
  assertEquals(completionType(0, true), "info");
});

Deno.test("swampErrorCode reads the --json error code", () => {
  assertEquals(
    swampErrorCode(
      '{\n "error": "x",\n "code": "datastore_v3_commit_may_land"\n}',
    ),
    "datastore_v3_commit_may_land",
  );
  assertEquals(swampErrorCode("plain text"), null);
});

Deno.test("History numbers events in order with rising time", () => {
  const h = new History();
  h.add(0, "invoke", [["append", 1, 1]]);
  h.add(0, "ok", [["append", 1, 1]]);
  assertEquals(h.events.map((e) => e.index), [0, 1]);
  assert(h.events[1].time >= h.events[0].time);
  assertEquals(countTypes(h.events), { invoke: 1, ok: 1, fail: 0, info: 0 });
});

Deno.test("checkAcknowledged finds lost, failed-but-present and duplicates", () => {
  const h = new History();
  h.add(0, "ok", [["append", 1, 1]]);
  h.add(0, "ok", [["append", 1, 2]]);
  h.add(1, "fail", [["append", 1, 3]]);
  h.add(1, "info", [["append", 1, 4]]);
  h.add(1, "info", [["append", 2, 5]]);
  const r = checkAcknowledged(h.events, new Map([[1, [1, 3, 4, 4]]]));
  assertEquals(r.lost, [{ key: 1, value: 2 }]);
  assertEquals(r.failedButPresent, [{ key: 1, value: 3 }]);
  assertEquals(r.duplicates, [{ key: 1, value: 4 }]);
  assertEquals(r.indeterminate, { landed: 1, absent: 0 });
  assertEquals(r.unreadKeys, [2]);
});

Deno.test("checkAcknowledged passes a clean history", () => {
  const h = new History();
  h.add(0, "ok", [["append", 7, 1]]);
  h.add(0, "fail", [["append", 7, 2]]);
  const r = checkAcknowledged(h.events, new Map([[7, [1]]]));
  assertEquals(r.lost.length + r.failedButPresent.length, 0);
  assertEquals(r.duplicates, []);
});

Deno.test("roleFromLog takes the newest role line", () => {
  assertEquals(
    roleFromLog([
      "This serve node leads the datastore",
      'Serve instance "x" leads this datastore at "https://a"; this node follows it',
    ]),
    "follower",
  );
  assertEquals(roleFromLog(["This serve node leads the datastore"]), "leader");
  assertEquals(roleFromLog(["nothing"]), "unknown");
});

Deno.test("parseReadValues reads the first result's values", () => {
  assertEquals(
    parseReadValues('{"query":"q","results":[{"key":"k1","values":[1,2]}]}'),
    [1, 2],
  );
  assertEquals(parseReadValues('{"results":[]}'), []);
  assertEquals(parseReadValues("no json"), null);
  assertEquals(parseReadValues('{"results":[{"nope":1}]}'), null);
});

Deno.test("peer partition drops only the peers, never the whole VPC", () => {
  const c = nemesisCommands("partition-leader-peers", "10.42.0.0/16", [
    "10.42.1.12",
    "10.42.1.13",
  ]);
  assert(c.start.includes("-s 10.42.1.12 -j DROP"));
  assert(c.start.includes("-d 10.42.1.13 -j DROP"));
  assert(!c.start.includes("-s 10.42.0.0/16"));
  assert(c.heal.includes("iptables -F JEPSEN"));
});

Deno.test("bucket partition drops HTTPS leaving the VPC only", () => {
  const c = nemesisCommands("partition-leader-bucket", "10.42.0.0/16");
  assert(c.start.includes("--dport 443 ! -d 10.42.0.0/16 -j DROP"));
});

Deno.test("kill and pause target the serve unit", () => {
  assert(nemesisCommands("kill-leader", "x").start.includes("kill -s KILL"));
  assert(nemesisCommands("pause-follower", "x").heal.includes("kill -CONT"));
  assert(targetsLeader("partition-leader-bucket"));
  assert(!targetsLeader("kill-follower"));
});

Deno.test("kv valuesOf accepts stored records in each shape", () => {
  assertEquals(valuesOf({ values: [1, 2] }), [1, 2]);
  assertEquals(valuesOf({ attributes: { values: [3] } }), [3]);
  assertEquals(valuesOf('{"values":[4,5]}'), [4, 5]);
  assertEquals(valuesOf(null), []);
  assertEquals(valuesOf({ values: ["x", 6] }), [6]);
});

import {
  fromShape,
  pickSpec,
  type Profile,
  recordText,
  rng,
  sha256 as sha,
  synthRecord,
} from "./lib/synth.ts";
import { checkDocs } from "./jepsen_swamp_harness.ts";

const profile: Profile = {
  description: "test",
  specs: {
    apartment: {
      weight: 3,
      versionsPerName: 5,
      garbageCollection: 5,
      sizeBytes: { p10: 1, p50: 1, p90: 1, max: 1 },
      shape: {
        street: "str:10",
        rooms: "int",
        tags: { _array: 2, _item: "str:3" },
        gone: "null",
      },
    },
    bundle: {
      weight: 1,
      versionsPerName: 1,
      garbageCollection: 10,
      sizeBytes: { p10: 1, p50: 1, p90: 1, max: 1 },
      shape: { x: "float" },
    },
  },
};

Deno.test("synthetic records follow the shape and are reproducible", () => {
  const a = synthRecord(profile, "apartment", 7, 7);
  const b = synthRecord(profile, "apartment", 7, 7);
  assertEquals(recordText(a), recordText(b));
  assertEquals((a.street as string).length, 10);
  assertEquals((a.tags as string[]).length, 2);
  assertEquals(a.gone, null);
  assertEquals(a._jepsen, { spec: "apartment", seed: 7, marker: 7 });
  assert(recordText(synthRecord(profile, "apartment", 8, 8)) !== recordText(a));
});

Deno.test("fromShape and pickSpec stay in range", () => {
  const r = rng(1);
  assertEquals(typeof fromShape("bool", r), "boolean");
  const picks = new Set(Array.from({ length: 50 }, () => pickSpec(profile, r)));
  assert(picks.has("apartment"));
});

Deno.test("checkDocs accepts the last acknowledged version everywhere", async () => {
  const writes = [
    {
      process: 0,
      name: "d1x1n1",
      spec: "apartment",
      marker: 1,
      type: "ok" as const,
      ms: 1,
    },
    {
      process: 0,
      name: "d1x1n1",
      spec: "apartment",
      marker: 2,
      type: "ok" as const,
      ms: 1,
    },
    {
      process: 0,
      name: "d1x1n1",
      spec: "apartment",
      marker: 3,
      type: "fail" as const,
      ms: 1,
    },
  ];
  const good = await sha(recordText(synthRecord(profile, "apartment", 2, 2)));
  const ok = await checkDocs(profile, writes, [
    { process: 0, name: "d1x1n1", marker: 2, sha: good },
    { process: 1, name: "d1x1n1", marker: 2, sha: good },
  ]);
  assertEquals(ok.problemCount, 0);
  const bad = await checkDocs(profile, writes, [
    { process: 0, name: "d1x1n1", marker: 1, sha: "x" },
    { process: 1, name: "d1x1n1", marker: 3, sha: "y" },
    { process: 2, name: "d1x1n1", marker: 2, sha: "tampered" },
  ]);
  const kinds = bad.problems.map((p) => p.kind).sort();
  assertEquals(kinds, [
    "content-mismatch",
    "diverged",
    "failed-write-visible",
    "wrong-version",
    "wrong-version",
  ]);
});

import { randomText } from "./jepsen_kv.ts";

Deno.test("randomText makes payloads above the 64 KiB entropy limit", () => {
  assertEquals(randomText(200_000).length, 200_000);
  assertEquals(randomText(1).length, 1);
});

import { defaultRunner } from "./lib/common.ts";

Deno.test("the runner flags output it had to cut", async () => {
  const r = await defaultRunner("/bin/sh", [
    "-c",
    "printf 'x%.0s' $(seq 1 500)",
  ], { maxBytes: 100 });
  assertEquals(r.stdout.length, 100);
  assert(r.truncated);
  const s = await defaultRunner("/bin/sh", ["-c", "printf ok"], {
    maxBytes: 100,
  });
  assert(!s.truncated);
});
