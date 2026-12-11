/**
 * `@magistr/jepsen/test` — fetch a Jepsen test suite (a Leiningen project
 * such as jepsen-io/etcd) and run it against a cluster.
 *
 * - `prepare` — clone or update the suite at a git ref and fetch its
 *   dependencies with `lein deps`. Records the commit.
 * - `run`     — `lein run test` with the nodes and SSH access from a
 *   `cluster` contract, the workload, nemesis and time limit. Records the
 *   outcome, every checker's validity, anomaly types and the store path
 *   (with `history.edn` for re-checking).
 * - `runs`    — list recorded runs in the suite's store, newest first.
 *
 * The cluster comes in as a method argument with the provider-neutral
 * contract shape, normally wired with a CEL expression from a cluster
 * provider's `cluster` resource.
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
  findLein,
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
  requireToolchain,
  summarizeResults,
  tail,
  ToolGlobals,
  toolkitHome,
} from "./lib/common.ts";
import { type Cluster, ClusterSchema } from "./lib/cluster.ts";

const GlobalArgsSchema = z.object({
  ...ToolGlobals,
  repo: z.string().regex(/^(https:\/\/|git@|file:\/\/|\/)\S+$/).describe(
    "Git URL of the suite, e.g. https://github.com/jepsen-io/etcd",
  ),
  ref: z.string().regex(/^[A-Za-z0-9._][A-Za-z0-9._\/-]*$/).default("main")
    .describe(
      "Branch, tag or commit to check out",
    ),
  name: z.string().regex(/^[a-z0-9][a-z0-9_.-]*$/).optional().describe(
    "Directory name under <home>/suites. Default: the repo's basename",
  ),
  subdir: z.string().regex(/^[A-Za-z0-9._\/-]+$/).refine(
    (s) => !s.split("/").includes(".."),
    "subdir must stay inside the repo",
  ).optional().describe(
    "Path of the Leiningen project inside the repo, when not at the root",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

/** Suite directory name from the repo URL. */
export function suiteName(g: GlobalArgs): string {
  if (g.name) return g.name;
  const base = g.repo.replace(/\/+$/, "").split(/[/:]/).pop() ?? "suite";
  return base.replace(/\.git$/, "").toLowerCase().replace(
    /[^a-z0-9_.-]/g,
    "-",
  );
}

/** Clone and project directories of the suite. */
export function suitePaths(g: GlobalArgs) {
  const clone = `${toolkitHome(g.home)}/suites/${suiteName(g)}`;
  return { clone, project: g.subdir ? `${clone}/${g.subdir}` : clone };
}

const SuiteSchema = z.object({
  repo: z.string(),
  ref: z.string(),
  commit: z.string(),
  path: z.string(),
  changed: z.boolean(),
  timestamp: z.string(),
});

const PrepareArgsSchema = z.object({
  deps: z.boolean().default(true).describe("Run `lein deps` after checkout"),
  timeoutMinutes: z.number().int().positive().max(24 * 60).default(30),
});

async function git(
  run: CommandRunner,
  args: string[],
  cwd?: string,
): Promise<string> {
  const r = await run("git", args, { cwd, timeoutMs: 10 * 60_000 });
  if (r.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${r.code}): ${tail(r.stderr, 2000)}`,
    );
  }
  return r.stdout.trim();
}

/** Clone or update the suite and fetch its dependencies. Idempotent. */
export async function prepareImpl(
  run: CommandRunner,
  g: GlobalArgs,
  args: z.infer<typeof PrepareArgsSchema>,
) {
  const { clone, project } = suitePaths(g);
  const exists = await isFile(`${clone}/.git/HEAD`);
  const before = exists ? await git(run, ["rev-parse", "HEAD"], clone) : "";
  if (!exists) {
    await Deno.mkdir(clone.replace(/\/[^/]+$/, ""), { recursive: true });
    await git(run, ["clone", "--quiet", g.repo, clone]);
  } else {
    const url = await git(run, ["remote", "get-url", "origin"], clone);
    if (url !== g.repo) {
      throw new Error(
        `${clone} is a clone of ${url}, not ${g.repo}; set a different name`,
      );
    }
    await git(run, ["fetch", "--quiet", "--tags", "origin"], clone);
  }
  // A branch resolves through origin/<ref>; a tag or commit resolves as is.
  const target = await run("git", [
    "rev-parse",
    "--verify",
    "--quiet",
    `origin/${g.ref}^{commit}`,
  ], { cwd: clone });
  const rev = target.code === 0 ? target.stdout.trim() : g.ref;
  await git(run, ["checkout", "--quiet", "--detach", rev], clone);
  const commit = await git(run, ["rev-parse", "HEAD"], clone);
  if (!(await isFile(`${project}/project.clj`))) {
    throw new Error(`no project.clj in ${project}; set subdir`);
  }
  if (args.deps) {
    const tc = await requireToolchain(run, g);
    const lein = await findLein(run, tc.home, g);
    if (!lein) {
      throw new Error(
        "Leiningen not found; run the toolchain behavior's install method",
      );
    }
    const r = await run(lein, ["deps"], {
      cwd: project,
      env: tc.env,
      timeoutMs: args.timeoutMinutes * 60_000,
    });
    if (r.code !== 0) {
      throw new Error(
        `lein deps failed (exit ${r.code}): ${
          tail(r.stderr || r.stdout, 2000)
        }`,
      );
    }
  }
  return {
    repo: g.repo,
    ref: g.ref,
    commit,
    path: project,
    changed: commit !== before,
    timestamp: new Date().toISOString(),
  };
}

const RunArgsSchema = z.object({
  cluster: ClusterSchema.describe(
    "Cluster contract, e.g. the `cluster` resource of a provider wired " +
      "with a CEL expression",
  ),
  timeLimit: z.number().int().positive().default(60).describe("Seconds"),
  concurrency: z.string().regex(/^\d+n?$/).default("1n").describe(
    "Workers, e.g. 10 or 2n (per node)",
  ),
  testCount: z.number().int().positive().max(1000).default(1),
  workload: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional().describe(
    "Suite workload (-w), e.g. append, register, set for etcd",
  ),
  nemesis: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)).default([])
    .describe("Faults, e.g. partition, kill, pause, clock, member"),
  nemesisInterval: z.number().positive().optional().describe("Seconds"),
  rate: z.number().positive().optional().describe("Requests per second"),
  options: OptionsSchema.default({}).describe(
    "Extra suite flags as --key value (booleans as bare flags)",
  ),
  leaveDbRunning: z.boolean().default(false),
  timeoutMinutes: z.number().int().positive().max(24 * 60).default(90),
  label: LabelSchema.default("run").describe(
    "Data name for the result (not `latest`)",
  ),
});

/** Parsed `run` arguments. */
export type RunArgs = z.infer<typeof RunArgsSchema>;

/** Build the `lein run test` argument vector. */
export function testArgv(args: RunArgs): string[] {
  const c: Cluster = args.cluster;
  const a = [
    "run",
    "test",
    "--nodes",
    c.nodes.join(","),
    "--username",
    c.ssh.user,
    "--time-limit",
    String(args.timeLimit),
    "--concurrency",
    args.concurrency,
    "--test-count",
    String(args.testCount),
  ];
  if (c.ssh.keyPath) a.push("--ssh-private-key", c.ssh.keyPath);
  if (c.ssh.strictHostKeyChecking) a.push("--strict-host-key-checking");
  if (args.workload) a.push("--workload", args.workload);
  if (args.nemesis.length > 0) a.push("--nemesis", args.nemesis.join(","));
  if (args.nemesisInterval !== undefined) {
    a.push("--nemesis-interval", String(args.nemesisInterval));
  }
  if (args.rate !== undefined) a.push("--rate", String(args.rate));
  if (args.leaveDbRunning) a.push("--leave-db-running");
  a.push(...optionFlags(args.options));
  return a;
}

const RunSchema = z.object({
  suite: z.string(),
  commit: z.string().nullable(),
  nodes: z.array(z.string()),
  argv: z.array(z.string()),
  exitCode: z.number(),
  outcome: z.enum(["valid", "invalid", "unknown", "crashed"]),
  valid: z.union([z.boolean(), z.literal("unknown")]).nullable(),
  checkers: z.record(z.string(), z.union([z.boolean(), z.literal("unknown")])),
  anomalyTypes: z.array(z.string()),
  notValidAt: z.array(z.string()),
  storePath: z.string().nullable(),
  historyPath: z.string().nullable(),
  results: z.unknown().nullable(),
  resultsTruncated: z.boolean(),
  outputTail: z.string(),
  error: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string(),
});

/** Run the suite once against the cluster. */
export async function runImpl(
  run: CommandRunner,
  g: GlobalArgs,
  args: RunArgs,
) {
  const { clone, project } = suitePaths(g);
  if (!(await isFile(`${project}/project.clj`))) {
    throw new Error(`suite not prepared at ${project}; run prepare first`);
  }
  if (args.cluster.ssh.keyPath && !(await isFile(args.cluster.ssh.keyPath))) {
    throw new Error(`SSH key not found: ${args.cluster.ssh.keyPath}`);
  }
  const tc = await requireToolchain(run, g);
  const lein = await findLein(run, tc.home, g);
  if (!lein) {
    throw new Error(
      "Leiningen not found; run the toolchain behavior's install method",
    );
  }
  const elleJar = await findElleJar(tc.paths.elleCliDir);
  if (!elleJar) {
    throw new Error(
      "elle-cli is needed to read results.edn; run the toolchain " +
        "behavior's install method first",
    );
  }
  const commitR = await run("git", ["rev-parse", "HEAD"], { cwd: clone });
  const argv = testArgv(args);
  const startedAt = new Date();
  const r = await run(lein, argv, {
    cwd: project,
    env: tc.env,
    timeoutMs: args.timeoutMinutes * 60_000,
  });
  const latest = await latestStoreDir(project);
  const fresh = latest &&
    (await mtimeMs(latest)) >= startedAt.getTime() - 1000;
  const storePath = fresh ? latest : null;
  let parsed:
    | { results: unknown; valid: ReturnType<typeof summarizeResults> }
    | null = null;
  if (storePath && await isFile(`${storePath}/results.edn`)) {
    const results = await ednFileToJson(
      run,
      tc,
      elleJar,
      `${storePath}/results.edn`,
    );
    parsed = { results, valid: summarizeResults(results) };
  }
  const outcome = parsed
    ? outcomeFromValidity(parsed.valid.valid)
    : r.timedOut
    ? "crashed"
    : outcomeFromExit(r.code);
  const inline = parsed ? inlineIfSmall(parsed.results) : null;
  const historyPath = storePath && await isFile(`${storePath}/history.edn`)
    ? `${storePath}/history.edn`
    : null;
  return {
    suite: suiteName(g),
    commit: commitR.code === 0 ? commitR.stdout.trim() : null,
    nodes: args.cluster.nodes,
    argv,
    exitCode: r.code,
    outcome,
    valid: parsed ? parsed.valid.valid : null,
    checkers: parsed?.valid.checkers ?? {},
    anomalyTypes: parsed?.valid.anomalyTypes ?? [],
    notValidAt: parsed?.valid.notValidAt ?? [],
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
  suite: z.string(),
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
  type: "@magistr/jepsen/test",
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
    suite: {
      description: "Checked-out suite commit and project path",
      schema: SuiteSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    run: {
      description: "Outcome, checker validity, anomalies and store path " +
        "of one Jepsen run",
      schema: RunSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    runs: {
      description: "Runs in the suite's store, newest first",
      schema: RunsSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    prepare: {
      description: "Clone or update the suite at `ref` and run `lein deps`",
      arguments: PrepareArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = PrepareArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const res = await prepareImpl(defaultRunner, g, args);
        await context.writeResource("suite", "suite", res);
        context.logger?.info("suite prepared", {
          commit: res.commit,
          changed: res.changed,
        });
        return {};
      },
    },
    run: {
      description: "Run `lein run test` against the cluster. An invalid " +
        "result is data; a crash fails the method",
      arguments: RunArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = RunArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const res = await runImpl(defaultRunner, g, args);
        await context.writeResource("run", args.label, res);
        context.logger?.info("jepsen run", {
          outcome: res.outcome,
          anomalyTypes: res.anomalyTypes,
          storePath: res.storePath,
        });
        if (res.outcome === "crashed") {
          throw new Error(
            `jepsen test crashed (exit ${res.exitCode}): ${
              res.error ?? tail(res.outputTail, 1500)
            }`,
          );
        }
        return {};
      },
    },
    runs: {
      description: "List runs in the suite's store, newest first",
      arguments: RunsArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = RunsArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const { project } = suitePaths(g);
        const all = await listStoreRuns(project);
        await context.writeResource("runs", "runs", {
          suite: suiteName(g),
          total: all.length,
          runs: all.slice(0, args.limit),
          timestamp: new Date().toISOString(),
        });
        return {};
      },
    },
  },
};
