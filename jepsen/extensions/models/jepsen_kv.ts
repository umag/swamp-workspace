/**
 * `@magistr/jepsen/kv` — a minimal workload target for testing a swamp
 * datastore itself (Jepsen style).
 *
 * - `append` — read the key's list, append one value, write the new list as a
 *   new version of the data named by the key. The behavior lock makes the
 *   read-modify-write one transaction, so each version is a list-append
 *   transaction: Elle's `list-append` checker reads the history back.
 * - `put`    — write `value` as a new version of the key (no read): a set or
 *   register write.
 *
 * Reads are not a method: a client reads the key's latest version with
 * `swamp data query`, which shows what that checkout's copy holds.
 *
 * @module
 */

import { z } from "npm:zod@4";
import { parseProfile, type Profile, synthRecord } from "./lib/synth.ts";

const Key = z.string().regex(/^k[0-9]{1,6}$/).describe("Key: k<number>");

const AppendArgs = z.object({
  key: Key,
  value: z.number().int().nonnegative().describe("Unique value to append"),
});

const PutArgs = z.object({
  key: Key,
  value: z.number().int().nonnegative(),
});

const BlobArgs = z.object({
  key: z.string().regex(/^b[0-9a-z-]{1,40}$/).describe("Blob name: b<...>"),
  bytes: z.number().int().min(1).max(16 * 1024 * 1024).describe(
    "Payload size in bytes (random, incompressible)",
  ),
  marker: z.number().int().nonnegative(),
});

/** Random printable text of exactly n bytes. */
export function randomText(n: number): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const buf = new Uint8Array(n);
  // getRandomValues fills at most 64 KiB per call.
  for (let o = 0; o < n; o += 65536) {
    crypto.getRandomValues(buf.subarray(o, Math.min(n, o + 65536)));
  }
  let s = "";
  for (let i = 0; i < n; i++) s += alphabet[buf[i] % alphabet.length];
  return s;
}

const DocName = z.string().regex(/^d[0-9]{1,3}x[0-9]{1,4}n[0-9]{1,3}$/)
  .describe(
    "Document name: d<client>x<run>n<i>",
  );

const PutDocArgs = z.object({
  name: DocName,
  spec: z.string().regex(/^[A-Za-z]+$/).describe(
    "Profile spec, e.g. apartment",
  ),
  seed: z.number().int().nonnegative(),
  marker: z.number().int().nonnegative().describe("Unique value of this write"),
});

async function loadProfile(): Promise<Profile> {
  const path = Deno.env.get("SWAMP_JEPSEN_PROFILE");
  if (!path) throw new Error("SWAMP_JEPSEN_PROFILE is not set");
  return parseProfile(await Deno.readTextFile(path));
}

const ListSchema = z.object({
  key: z.string(),
  values: z.array(z.number().int()),
  last: z.number().int(),
  writer: z.string(),
  at: z.string(),
});

interface KvContext {
  globalArgs: Record<string, unknown>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  readResource?: (name: string) => Promise<unknown>;
}

/** Pull the values array out of whatever readResource returns. */
export function valuesOf(stored: unknown): number[] {
  let v: unknown = stored;
  if (typeof v === "string") {
    try {
      v = JSON.parse(v);
    } catch {
      return [];
    }
  }
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const inner = (o.attributes ?? o.content ?? o) as Record<string, unknown>;
    const vals = inner.values;
    if (Array.isArray(vals)) {
      return vals.filter((x): x is number => Number.isInteger(x));
    }
  }
  return [];
}

function writer(): string {
  let host = "?";
  try {
    host = Deno.hostname();
  } catch {
    // no sys permission: the writer is still named by its client
  }
  return `${Deno.env.get("SWAMP_JEPSEN_CLIENT") ?? "?"}@${host}`;
}

/** Swamp behavior definition. */
export const model = {
  type: "@magistr/jepsen/kv",
  version: "2026.12.11.1",
  upgrades: [
    {
      toVersion: "2026.12.11.1",
      description: "First published release; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: z.object({}),
  resources: {
    list: {
      description: "A key's list after one append (one version per append)",
      schema: ListSchema,
      lifetime: "infinite",
      garbageCollection: 100000,
    },
    blob: {
      description: "A benchmark payload of an exact size",
      schema: z.object({ marker: z.number().int(), data: z.string() }),
      lifetime: "infinite",
      garbageCollection: 3,
    },
    doc: {
      description: "A synthetic document shaped like a real apartment record",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  methods: {
    append: {
      description: "Append one value to the key's list (read-modify-write " +
        "under the behavior lock)",
      arguments: AppendArgs,
      execute: async (raw: Record<string, unknown>, context: KvContext) => {
        const args = AppendArgs.parse(raw);
        const before = context.readResource
          ? await context.readResource(args.key).catch((e: unknown) => {
            // A key never written yet reads as an empty list; any other read
            // failure must fail the append, or the harness would report a
            // lost write that never happened.
            if (/not.?found|no such|does not exist|no data/i.test(String(e))) {
              return null;
            }
            throw e;
          })
          : null;
        const values = [...valuesOf(before), args.value];
        await context.writeResource("list", args.key, {
          key: args.key,
          values,
          last: args.value,
          writer: writer(),
          at: new Date().toISOString(),
        });
        return {};
      },
    },
    put_blob: {
      description: "Benchmark write: one version of exactly `bytes` random " +
        "bytes (the JSON adds ~30 bytes)",
      arguments: BlobArgs,
      execute: async (raw: Record<string, unknown>, context: KvContext) => {
        const args = BlobArgs.parse(raw);
        await context.writeResource("blob", args.key, {
          marker: args.marker,
          data: randomText(args.bytes),
        });
        return {};
      },
    },
    put_doc: {
      description: "Write a synthetic document (from the shape profile and " +
        "seed) as a new version of the name",
      arguments: PutDocArgs,
      execute: async (raw: Record<string, unknown>, context: KvContext) => {
        const args = PutDocArgs.parse(raw);
        const rec = synthRecord(
          await loadProfile(),
          args.spec,
          args.seed,
          args.marker,
        );
        await context.writeResource("doc", args.name, rec);
        return {};
      },
    },
    put: {
      description: "Write the value as a new version of the key (no read)",
      arguments: PutArgs,
      execute: async (raw: Record<string, unknown>, context: KvContext) => {
        const args = PutArgs.parse(raw);
        await context.writeResource("list", args.key, {
          key: args.key,
          values: [args.value],
          last: args.value,
          writer: writer(),
          at: new Date().toISOString(),
        });
        return {};
      },
    },
  },
};
