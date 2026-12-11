/**
 * `@magistr/jepsen/checker` — check an operation history with elle-cli
 * (Elle, Knossos and Jepsen checkers) on the JVM.
 *
 * - `check` — run one checker model over one EDN or JSON history file and
 *   record validity, anomaly types and the full analysis.
 *
 * Histories can come from anywhere: a Jepsen or Maelstrom store
 * (`<storePath>/history.edn`) or a test harness in another language that
 * writes Jepsen-shaped operations.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  type CommandRunner,
  defaultRunner,
  type ExecContext,
  findElleJar,
  inlineIfSmall,
  isFile,
  LabelSchema,
  outcomeFromValidity,
  requireToolchain,
  summarizeResults,
  tail,
  ToolGlobalsSchema,
  type ToolGlobalsT,
  validity,
} from "./lib/common.ts";

const GlobalArgsSchema = ToolGlobalsSchema;

/** Checker models elle-cli 0.1.x accepts. */
export const CHECKER_MODELS = [
  "list-append",
  "rw-register",
  "cas-register",
  "mutex",
  "bank",
  "long-fork",
  "counter",
  "set",
  "set-full",
  "comments",
  "sequential",
] as const;

/** Elle transactional checkers (accept consistency models and anomalies). */
export const ELLE_MODELS = new Set(["list-append", "rw-register"]);

const Keyword = z.string().regex(/^[A-Za-z][A-Za-z0-9-]*$/);

const CheckArgsSchema = z.object({
  history: z.string().min(1).describe(
    "Absolute path of the history file (EDN or JSON)",
  ),
  model: z.enum(CHECKER_MODELS).describe(
    "Checker: list-append / rw-register (Elle), cas-register / mutex " +
      "(Knossos), bank, long-fork, counter, set, set-full, comments, " +
      "sequential",
  ),
  format: z.enum(["auto", "edn", "json"]).default("auto").describe(
    "History format. auto: from the file extension",
  ),
  consistencyModels: z.array(Keyword).default([]).describe(
    "Elle only: models the history must obey, e.g. strict-serializable, " +
      "serializable, snapshot-isolation. Default: strict-serializable",
  ),
  anomalies: z.array(Keyword).default([]).describe(
    "Elle only: extra anomalies to look for, e.g. G0, G1c, G-single, G2-item",
  ),
  cycleSearchTimeout: z.number().int().positive().optional().describe(
    "Elle only: ms to search one SCC for a cycle (default 1000)",
  ),
  plotFormat: z.enum(["svg", "png"]).default("svg").describe(
    "Elle only: format of anomaly cycle plots",
  ),
  outputDir: z.string().optional().describe(
    "Where Elle writes plots and anomaly files. Default: " +
      "<home>/checks/<label>-<timestamp>",
  ),
  totalAmount: z.number().int().positive().optional().describe(
    "bank only: total amount across accounts",
  ),
  maxTransfer: z.number().int().positive().optional().describe(
    "bank only: largest transfer",
  ),
  allowNegativeBalances: z.boolean().default(false).describe(
    "bank only: accept negative balances",
  ),
  timeoutMinutes: z.number().int().positive().max(24 * 60).default(30),
  label: LabelSchema.default("check").describe(
    "Data name for the result (not `latest`)",
  ),
});

/** Parsed `check` arguments. */
export type CheckArgs = z.infer<typeof CheckArgsSchema>;

const CheckSchema = z.object({
  history: z.string(),
  model: z.string(),
  consistencyModels: z.array(z.string()),
  valid: z.union([z.boolean(), z.literal("unknown")]),
  outcome: z.enum(["valid", "invalid", "unknown"]),
  anomalyTypes: z.array(z.string()),
  notValidAt: z.array(z.string()),
  outputDir: z.string(),
  analysis: z.unknown().nullable(),
  analysisTruncated: z.boolean(),
  durationMs: z.number(),
  timestamp: z.string(),
});

/** Detect history format from the file name. */
export function historyFormat(path: string, f: CheckArgs["format"]) {
  if (f !== "auto") return f;
  return path.toLowerCase().endsWith(".json") ? "json" : "edn";
}

/** Build the elle-cli argument vector (after `-jar <jar>`). */
export function checkerArgv(args: CheckArgs, outputDir: string): string[] {
  const argv = [
    "--model",
    args.model,
    "--format",
    historyFormat(args.history, args.format),
    "--output",
    "json",
  ];
  if (ELLE_MODELS.has(args.model)) {
    if (args.consistencyModels.length > 0) {
      argv.push("--consistency-models", args.consistencyModels.join(","));
    }
    if (args.anomalies.length > 0) {
      argv.push("--anomalies", args.anomalies.join(","));
    }
    if (args.cycleSearchTimeout !== undefined) {
      argv.push("--cycle-search-timeout", String(args.cycleSearchTimeout));
    }
    argv.push("--plot-format", args.plotFormat, "--directory", outputDir);
  }
  if (args.model === "bank") {
    if (args.totalAmount !== undefined) {
      argv.push("--total-amount", String(args.totalAmount));
    }
    if (args.maxTransfer !== undefined) {
      argv.push("--max-transfer", String(args.maxTransfer));
    }
    if (args.allowNegativeBalances) argv.push("--allow-negative-balances");
  }
  argv.push(args.history);
  return argv;
}

/**
 * Parse elle-cli `--output json` stdout. Logging may precede the JSON, so
 * take the text from the first line that starts a JSON object.
 */
export function parseCheckerOutput(stdout: string): unknown {
  const start = stdout.search(/^\{/m);
  if (start < 0) throw new Error("elle-cli printed no JSON analysis");
  return JSON.parse(stdout.slice(start));
}

/** Run `check`. */
export async function checkImpl(
  run: CommandRunner,
  g: ToolGlobalsT,
  args: CheckArgs,
) {
  if (!args.history.startsWith("/")) {
    throw new Error(`history must be an absolute path: ${args.history}`);
  }
  if (!(await isFile(args.history))) {
    throw new Error(`history file not found: ${args.history}`);
  }
  const tc = await requireToolchain(run, g);
  const jar = await findElleJar(tc.paths.elleCliDir);
  if (!jar) {
    throw new Error(
      `elle-cli ${g.elleCliVersion} not found under ${tc.paths.elleCliDir}. ` +
        "Run the toolchain behavior's install method first.",
    );
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outputDir = args.outputDir ??
    `${tc.paths.checks}/${args.label}-${stamp}`;
  await Deno.mkdir(outputDir, { recursive: true });
  const started = Date.now();
  const r = await run(tc.java.bin, [
    "-Djava.awt.headless=true",
    "-jar",
    jar,
    ...checkerArgv(args, outputDir),
  ], {
    env: tc.env,
    timeoutMs: args.timeoutMinutes * 60_000,
    maxBytes: 64 * 1024 * 1024,
  });
  if (r.timedOut) {
    throw new Error(`elle-cli timed out after ${args.timeoutMinutes} min`);
  }
  if (r.truncated) {
    throw new Error("elle-cli printed more than 64 MiB; the analysis was cut");
  }
  let analysis: unknown;
  try {
    analysis = parseCheckerOutput(r.stdout);
  } catch (e) {
    throw new Error(
      `elle-cli failed (exit ${r.code}): ${(e as Error).message}. ` +
        tail(r.stderr || r.stdout, 2000),
    );
  }
  const summary = summarizeResults(analysis);
  const valid = validity(
    (analysis as Record<string, unknown> | null)?.["valid?"],
  );
  const inline = inlineIfSmall(analysis);
  return {
    history: args.history,
    model: args.model,
    consistencyModels: args.consistencyModels,
    valid,
    outcome: outcomeFromValidity(valid),
    anomalyTypes: summary.anomalyTypes,
    notValidAt: summary.notValidAt,
    outputDir,
    analysis: inline,
    analysisTruncated: inline === null,
    durationMs: Date.now() - started,
    timestamp: new Date().toISOString(),
  };
}

/** Swamp behavior definition. */
export const model = {
  type: "@magistr/jepsen/checker",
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
    check: {
      description: "Validity, anomaly types and analysis of one history",
      schema: CheckSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    check: {
      description: "Check one EDN/JSON history with elle-cli (Elle, " +
        "Knossos or a Jepsen checker). An invalid history is a result, " +
        "not a method failure",
      arguments: CheckArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = CheckArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const res = await checkImpl(defaultRunner, g, args);
        await context.writeResource("check", args.label, res);
        context.logger?.info("history checked", {
          outcome: res.outcome,
          anomalyTypes: res.anomalyTypes,
        });
        return {};
      },
    },
  },
};
