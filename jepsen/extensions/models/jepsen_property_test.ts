/**
 * Property suite (fast-check). FC_NUM_RUNS sets the run count: small in CI,
 * large in the nightly soak.
 */
import fc from "npm:fast-check@4.8.0";
import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import { optionFlags, parseJavaMajor, summarizeResults } from "./lib/common.ts";
import {
  checkAcknowledged,
  completionType,
  History,
  parseReadValues,
} from "./lib/swamp_harness.ts";
import { fromShape, recordText, rng, synthRecord } from "./lib/synth.ts";
import { randomText } from "./jepsen_kv.ts";

const numRuns = Number(Deno.env.get("FC_NUM_RUNS") ?? 200);

Deno.test("summarizeResults never throws and always yields a validity", () => {
  fc.assert(
    fc.property(fc.jsonValue(), (v) => {
      const s = summarizeResults(v);
      assert([true, false, "unknown"].includes(s.valid));
      assert(Array.isArray(s.anomalyTypes));
    }),
    { numRuns },
  );
});

Deno.test("completionType is total: 0 ok, 75 fail, anything else info", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: -1, max: 300 }),
      fc.boolean(),
      (code, timedOut) => {
        const t = completionType(code, timedOut);
        if (timedOut) assertEquals(t, "info");
        else if (code === 0) assertEquals(t, "ok");
        else if (code === 75) assertEquals(t, "fail");
        else assertEquals(t, "info");
      },
    ),
    { numRuns },
  );
});

Deno.test("an ok append in its final read is never reported lost; a missing one always is", () => {
  fc.assert(
    fc.property(
      fc.uniqueArray(fc.integer({ min: 1, max: 10_000 }), {
        minLength: 1,
        maxLength: 40,
      }),
      fc.integer({ min: 0, max: 39 }),
      (values, drop) => {
        const h = new History();
        for (const v of values) h.add(0, "ok", [["append", 1, v]]);
        const dropped = values[drop % values.length];
        const read = values.filter((v) => v !== dropped);
        const r = checkAcknowledged(h.events, new Map([[1, read]]));
        assertEquals(r.lost, [{ key: 1, value: dropped }]);
        assertEquals(
          checkAcknowledged(h.events, new Map([[1, values]])).lost,
          [],
        );
      },
    ),
    { numRuns },
  );
});

Deno.test("optionFlags emits every true/value key once and no false key", () => {
  fc.assert(
    fc.property(
      fc.dictionary(
        fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/),
        fc.oneof(
          fc.boolean(),
          fc.integer(),
          fc.stringMatching(/^[a-z0-9]{1,6}$/),
        ),
      ),
      (opts) => {
        const flags = optionFlags(opts);
        for (const [k, v] of Object.entries(opts)) {
          const n = flags.filter((f) => f === `--${k}`).length;
          assertEquals(n, v === false ? 0 : 1);
        }
      },
    ),
    { numRuns },
  );
});

Deno.test("parseJavaMajor reads modern and legacy version strings", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 9, max: 40 }),
      fc.integer({ min: 0, max: 30 }),
      (major, minor) => {
        assertEquals(
          parseJavaMajor(`openjdk version "${major}.0.${minor}"`),
          major,
        );
        assertEquals(
          parseJavaMajor(`java version "1.${major}.0_${minor}"`),
          major,
        );
      },
    ),
    { numRuns },
  );
});

Deno.test("synthetic records are deterministic by seed and keep string lengths", () => {
  const profile = {
    description: "p",
    specs: {
      s: {
        weight: 1,
        versionsPerName: 1,
        garbageCollection: 1,
        sizeBytes: { p10: 1, p50: 1, p90: 1, max: 1 },
        shape: { a: "str:12", b: { _array: 3, _item: "str:2" }, c: "int" },
      },
    },
  };
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 2 ** 31 }), (seed) => {
      const a = synthRecord(profile, "s", seed, seed);
      assertEquals(
        recordText(a),
        recordText(synthRecord(profile, "s", seed, seed)),
      );
      assertEquals((a.a as string).length, 12);
      assertEquals((fromShape("str:5", rng(seed)) as string).length, 5);
    }),
    { numRuns },
  );
});

Deno.test("parseReadValues round-trips any integer list", () => {
  fc.assert(
    fc.property(fc.array(fc.integer()), (vals) => {
      assertEquals(
        parseReadValues(JSON.stringify({ results: [{ values: vals }] })),
        vals,
      );
    }),
    { numRuns },
  );
});

Deno.test("randomText always has the requested length", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 200_000 }), (n) => {
      assertEquals(randomText(n).length, n);
    }),
    { numRuns: Math.min(numRuns, 50) },
  );
});
