/**
 * `@magistr/jepsen/maelstrom` — run Maelstrom workloads against your own
 * node binary (any language, JSON over stdin/stdout) on a simulated network.
 *
 * - `run`  — one `maelstrom test` run; records validity, anomaly types,
 *   operation and network statistics, and the store path with
 *   `history.edn`, `messages.svg` and `timeline.html`.
 * - `runs` — list recorded runs in the Maelstrom store, newest first.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  type CommandRunner,
  defaultRunner,
  ednFileToJson,
  type ExecContext,
  findElleJar,
  firstError,
  inlineIfSmall,
  isFile,
  LabelSchema,
  latestStoreDir,
  listStoreRuns,
  mtimeMs,
  optionFlags,
  OptionsSchema,
  outcomeFromExit,
  outcomeFromValidity,
  requireFile,
  requireToolchain,
  summarizeResults,
  tail,
  type Toolchain,
  ToolGlobals,
  toolkitHome,
} from "./lib/common.ts";

const GlobalArgsSchema = z.object({
  ...ToolGlobals,
  workDir: z.string().optional().describe(
    "Directory Maelstrom runs in; its store/ keeps every run. " +
      "Default: <home>/maelstrom-runs",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Workloads Maelstrom 0.2.x provides. */
export const WORKLOADS = [
  "echo",
  "unique-ids",
  "broadcast",
  "g-set",
  "g-counter",
  "pn-counter",
  "lin-kv",
  "txn-list-append",
  "txn-rw-register",
  "kafka",
] as const;

const RunArgsSchema = z.object({
  workload: z.enum(WORKLOADS).describe("Maelstrom workload"),
  bin: z.string().min(1).describe(
    "Absolute path of the node binary (executable)",
  ),
  binArgs: z.array(z.string()).default([]).describe(
    "Arguments passed to every node binary",
  ),
  nodeCount: z.number().int().min(1).max(64).default(1),
  timeLimit: z.number().int().positive().default(10).describe("Seconds"),
  rate: z.number().nonnegative().optional().describe(
    "Approximate requests per second (Maelstrom default 5)",
  ),
  concurrency: z.string().regex(/^\d+n?$/).optional().describe(
    "Client count, e.g. 4 or 2n (per node)",
  ),
  latency: z.number().int().nonnegative().optional().describe(
    "Mean network latency in ms",
  ),
  latencyDist: z.enum(["constant", "uniform", "exponential"]).optional(),
  nemesis: z.array(z.enum(["partition", "kill", "pause"])).default([])
    .describe("Faults to inject"),
  nemesisInterval: z.number().positive().optional().describe(
    "Mean seconds between nemesis operations",
  ),
  availability: z.union([z.number().min(0).max(1), z.literal("total")])
    .optional().describe(
      "Fraction of requests that must succeed, or `total`",
    ),
  consistencyModels: z.array(z.string().regex(/^[a-z][a-z-]*$/)).default([])
    .describe("Models to check, e.g. linearizable, strict-serializable"),
  topology: z.string().regex(/^[a-z0-9-]+$/).optional().describe(
    "broadcast topology: grid, line, total, tree2, tree3, tree4",
  ),
  logStderr: z.boolean().default(false).describe(
    "Copy node stderr into the Jepsen log",
  ),
  options: OptionsSchema.default({}).describe(
    "Extra Maelstrom flags as --key value (e.g. key-count, max-txn-length)",
  ),
  timeoutMinutes: z.number().int().positive().max(24 * 60).default(20),
  label: LabelSchema.default("run").describe(
    "Data name for the result (not `latest`)",
  ),
});

/** Parsed `run` arguments. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** Build the `maelstrom test` argument vector. */
export function maelstromArgv(args: RunArgs): string[] {
  const a = [
    "test",
    "-w",
    args.workload,
    "--bin",
    args.bin,
    "--node-count",
    String(args.nodeCount),
    "--time-limit",
    String(args.timeLimit),
  ];
  if (args.rate !== undefined) a.push("--rate", String(args.rate));
  if (args.concurrency) a.push("--concurrency", args.concurrency);
  if (args.latency !== undefined) a.push("--latency", String(args.latency));
  if (args.latencyDist) a.push("--latency-dist", args.latencyDist);
  if (args.nemesis.length > 0) a.push("--nemesis", args.nemesis.join(","));
  if (args.nemesisInterval !== undefined) {
    a.push("--nemesis-interval", String(args.nemesisInterval));
  }
  if (args.availability !== undefined) {
    a.push("--availability", String(args.availability));
  }
  if (args.consistencyModels.length > 0) {
    a.push("--consistency-models", args.consistencyModels.join(","));
  }
  if (args.topology) a.push("--topology", args.topology);
  if (args.logStderr) a.push("--log-stderr");
  a.push(...optionFlags(args.options));
  a.push(...args.binArgs);
  return a;
}

const RunSchema = z.object({
  workload: z.string(),
  bin: z.string(),
  argv: z.array(z.string()),
  exitCode: z.number(),
  outcome: z.enum(["valid", "invalid", "unknown", "crashed"]),
  valid: z.union([z.boolean(), z.literal("unknown")]).nullable(),
  checkers: z.record(z.string(), z.union([z.boolean(), z.literal("unknown")])),
  anomalyTypes: z.array(z.string()),
  notValidAt: z.array(z.string()),
  stats: z.unknown().nullable(),
  net: z.unknown().nullable(),
  storePath: z.string().nullable(),
  historyPath: z.string().nullable(),
  results: z.unknown().nullable(),
  resultsTruncated: z.boolean(),
  outputTail: z.string(),
  error: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string(),
});

/** Read and summarise `results.edn` from one store directory. */
export async function readStoreResults(
  run: CommandRunner,
  tc: Toolchain,
  elleJar: string,
  storePath: string,
) {
  const file = `${storePath}/results.edn`;
  if (!(await isFile(file))) return null;
  const results = await ednFileToJson(run, tc, elleJar, file);
  return { results, summary: summarizeResults(results) };
}

function pick(results: unknown, key: string): unknown {
  return results && typeof results === "object" && !Array.isArray(results)
    ? (results as Record<string, unknown>)[key] ?? null
    : null;
}

/** Run one Maelstrom test. */
export async function runImpl(
  run: CommandRunner,
  g: GlobalArgs,
  args: RunArgs,
) {
  if (!args.bin.startsWith("/")) {
    throw new Error(`bin must be an absolute path: ${args.bin}`);
  }
  if (!(await isFile(args.bin))) {
    throw new Error(`node binary not found: ${args.bin}`);
  }
  const tc = await requireToolchain(run, g);
  await requireFile(tc.paths.maelstromJar, `Maelstrom ${g.maelstromVersion}`);
  const elleJar = await findElleJar(tc.paths.elleCliDir);
  if (!elleJar) {
    throw new Error(
      "elle-cli is needed to read results.edn; run the toolchain " +
        "behavior's install method first",
    );
  }
  const workDir = g.workDir ?? tc.paths.maelstromRuns;
  await Deno.mkdir(workDir, { recursive: true });
  const argv = maelstromArgv(args);
  const startedAt = new Date();
  const r = await run(tc.java.bin, [
    "-Djava.awt.headless=true",
    "-jar",
    tc.paths.maelstromJar,
    ...argv,
  ], {
    cwd: workDir,
    env: tc.env,
    timeoutMs: args.timeoutMinutes * 60_000,
  });
  const latest = await latestStoreDir(workDir);
  const fresh = latest &&
    (await mtimeMs(latest)) >= startedAt.getTime() - 1000;
  const storePath = fresh ? latest : null;
  const parsed = storePath
    ? await readStoreResults(run, tc, elleJar, storePath)
    : null;
  const outcome = parsed
    ? outcomeFromValidity(parsed.summary.valid)
    : r.timedOut
    ? "crashed"
    : outcomeFromExit(r.code);
  const inline = parsed ? inlineIfSmall(parsed.results) : null;
  const historyPath = storePath && await isFile(`${storePath}/history.edn`)
    ? `${storePath}/history.edn`
    : null;
  return {
    workload: args.workload,
    bin: args.bin,
    argv,
    exitCode: r.code,
    outcome,
    valid: parsed ? parsed.summary.valid : null,
    checkers: parsed?.summary.checkers ?? {},
    anomalyTypes: parsed?.summary.anomalyTypes ?? [],
    notValidAt: parsed?.summary.notValidAt ?? [],
    stats: parsed ? pick(parsed.results, "stats") : null,
    net: parsed ? pick(parsed.results, "net") : null,
    storePath,
    historyPath,
    results: inline,
    resultsTruncated: parsed !== null && inline === null,
    outputTail: tail(`${r.stdout}\n${r.stderr}`.trim(), 4000),
    error: outcome === "crashed"
      ? firstError(`${r.stdout}\n${r.stderr}`)
      : null,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

const RunsArgsSchema = z.object({
  limit: z.number().int().positive().max(500).default(20),
});

const RunsSchema = z.object({
  workDir: z.string(),
  total: z.number(),
  runs: z.array(z.object({
    test: z.string(),
    timestamp: z.string(),
    path: z.string(),
  })),
  timestamp: z.string(),
});

/** Swamp behavior definition. */
export const model = {
  type: "@magistr/jepsen/maelstrom",
  version: "2026.12.11.1",
  upgrades: [
    {
      toVersion: "2026.12.11.1",
      description: "First published release; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    run: {
      description: "Outcome, statistics and store path of one Maelstrom run",
      schema: RunSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    runs: {
      description: "Runs in the Maelstrom store, newest first",
      schema: RunsSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    run: {
      description: "Run one Maelstrom workload against a node binary. " +
        "An invalid run is a result; a crash fails the method",
      arguments: RunArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = RunArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const res = await runImpl(defaultRunner, g, args);
        await context.writeResource("run", args.label, res);
        context.logger?.info("maelstrom run", {
          outcome: res.outcome,
          anomalyTypes: res.anomalyTypes,
          storePath: res.storePath,
        });
        if (res.outcome === "crashed") {
          throw new Error(
            `maelstrom crashed (exit ${res.exitCode}): ${
              res.error ?? tail(res.outputTail, 1500)
            }`,
          );
        }
        return {};
      },
    },
    runs: {
      description: "List runs in the Maelstrom store, newest first",
      arguments: RunsArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = RunsArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const home = toolkitHome(g.home);
        const workDir = g.workDir ?? `${home}/maelstrom-runs`;
        const all = await listStoreRuns(workDir);
        await context.writeResource("runs", "runs", {
          workDir,
          total: all.length,
          runs: all.slice(0, args.limit),
          timestamp: new Date().toISOString(),
        });
        return {};
      },
    },
  },
};
