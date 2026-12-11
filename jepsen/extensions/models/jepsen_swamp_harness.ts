/**
 * `@magistr/jepsen/swamp-harness` — Jepsen-style safety test of a swamp v3
 * datastore in team mode.
 *
 * Runs on the control node. Each client is one member checkout (its own
 * principal and token) that appends unique values to a few keys of a
 * `@magistr/jepsen/kv` behavior through serve, and reads them back. A nemesis
 * kills, pauses or partitions serve nodes over SSH. Every operation is
 * recorded with the exit-code contract (0 ok, 75 fail, other info), and the
 * history is checked with Elle (list-append) plus an acknowledged-write check.
 *
 * - `nodes` — read-only: readiness and leader/follower role of each serve node.
 * - `setup` — create the member checkouts (idempotent).
 * - `run`   — one test run; records the outcome, anomalies and history path.
 *
 * With `remote` set (on the operator's machine), each method runs on the
 * control node over SSH and its result is copied back into local data.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  defaultRunner,
  type ExecContext,
  LabelSchema,
  tail,
  ToolGlobals,
  toolkitHome,
} from "./lib/common.ts";
import {
  checkAcknowledged,
  completionType,
  countTypes,
  History,
  type MicroOp,
  NEMESES,
  type Nemesis,
  nemesisCommands,
  parseReadValues,
  roleFromLog,
  swampErrorCode,
  targetsLeader,
} from "./lib/swamp_harness.ts";
import { checkImpl } from "./jepsen_checker.ts";
import {
  parseProfile,
  pickSpec,
  type Profile,
  recordText,
  rng,
  sha256,
  synthRecord,
} from "./lib/synth.ts";

const ServerSchema = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  url: z.string().regex(/^https:\/\/[0-9a-z.-]+:[0-9]+$/),
  host: z.string().regex(/^[0-9a-z.-]+$/),
});

const SafeName = /^[a-z][a-z0-9-]{0,62}$/;

const RemoteSchema = z.object({
  host: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@-]{0,252}$/).describe(
    "SSH destination of the control node (alias, host or user@host)",
  ),
  sshConfig: z.string().regex(/^[~\/A-Za-z0-9._-]+$/).optional().describe(
    "ssh -F config file",
  ),
  repo: z.string().regex(/^~?[\/A-Za-z0-9._-]+$/).refine(
    (s) => !s.split("/").includes(".."),
    "repo must not contain ..",
  ).default("~/harness").describe("Harness repo there"),
  instance: z.string().regex(SafeName).default("swamp-harness").describe(
    "Harness behavior name there",
  ),
});

const GlobalArgsSchema = z.object({
  ...ToolGlobals,
  servers: z.array(ServerSchema).min(1).describe(
    "Serve nodes: name, https URL, SSH host",
  ),
  membersDir: z.string().default("~/members"),
  // A directory path of token files, not a secret; tokens go only into the
  // member processes' environment.
  // swamp-quality-ignore credentials-sensitive-field
  tokensDir: z.string().default("~/member-tokens").describe(
    "One file per member (m1, m2, …) holding its serve token",
  ),
  caCert: z.string().default("~/tls/ca.pem"),
  sshUser: z.string().regex(/^[a-z_][a-z0-9_-]*$/).default("admin"),
  vpcCidr: z.string().regex(/^[0-9]{1,3}(\.[0-9]{1,3}){3}\/[0-9]{1,2}$/)
    .describe(
      "Private network of the cluster: the bucket partition drops HTTPS to " +
        "anything outside it",
    ),
  behavior: z.string().regex(SafeName).default("kv").describe(
    "kv behavior name in members",
  ),
  profilePath: z.string().default("~/jepsen-ext/references/move-profile.json")
    .describe("Shape profile for synthetic documents"),
  remote: RemoteSchema.optional().describe(
    "Run on the control node over SSH instead of here",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

function expand(p: string): string {
  return p.startsWith("~/") ? `${Deno.env.get("HOME")}/${p.slice(2)}` : p;
}

interface Proc {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

async function sh(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: Record<string, string>;
    timeoutMs?: number;
    maxBytes?: number;
  } = {},
): Promise<Proc> {
  const r = await defaultRunner(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    timeoutMs: opts.timeoutMs,
    maxBytes: opts.maxBytes ?? 16 * 1024 * 1024,
  });
  return {
    ...r,
    timedOut: r.timedOut ?? false,
    truncated: r.truncated ?? false,
  };
}

function ssh(g: GlobalArgs, host: string, script: string, timeoutMs = 60_000) {
  return sh("ssh", [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "StrictHostKeyChecking=accept-new",
    `${g.sshUser}@${host}`,
    script,
  ], { timeoutMs });
}

// ---------------------------------------------------------------- nodes

async function nodeStatus(g: GlobalArgs) {
  const ca = expand(g.caCert);
  return await Promise.all(g.servers.map(async (s) => {
    const ready = await sh("curl", [
      "-s",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "--max-time",
      "5",
      "--cacert",
      ca,
      `${s.url}/ready`,
    ]);
    const log = await ssh(
      g,
      s.host,
      "sudo journalctl -u swamp-serve --no-pager -b -o cat | grep -E 'leads the datastore|follows it' | tail -3; systemctl is-active swamp-serve",
      20_000,
    );
    const lines = log.stdout.split("\n").filter((l) => l.trim());
    return {
      name: s.name,
      url: s.url,
      ready: ready.stdout.trim() === "200",
      active: lines.at(-1) ?? "unknown",
      role: roleFromLog(lines.slice(0, -1)),
    };
  }));
}

async function waitReady(g: GlobalArgs, seconds: number) {
  const ca = expand(g.caCert);
  const results = await Promise.all(g.servers.map((s) =>
    sh("curl", [
      "-s",
      "-o",
      "/dev/null",
      "-w",
      "%{http_code}",
      "--max-time",
      "5",
      "--retry",
      String(Math.ceil(seconds / 3)),
      "--retry-delay",
      "3",
      "--retry-all-errors",
      "--cacert",
      ca,
      `${s.url}/ready`,
    ], { timeoutMs: (seconds + 30) * 1000 })
  ));
  return results.map((r, i) => ({
    name: g.servers[i].name,
    ready: r.stdout.trim() === "200",
  }));
}

// ---------------------------------------------------------------- members

const SetupArgs = z.object({
  members: z.number().int().min(1).max(32).default(6),
  template: z.string().default("~/team-repo.tgz").describe(
    "Tarball of the team repo (its .swamp.yaml names the datastore)",
  ),
  kvSource: z.string().default("~/jepsen-ext/extensions/models/jepsen_kv.ts"),
});

interface Member {
  name: string;
  index: number;
  dir: string;
  server: string;
  url: string;
}

function members(g: GlobalArgs, n: number): Member[] {
  return Array.from({ length: n }, (_, i) => {
    const s = g.servers[i % g.servers.length];
    return {
      name: `m${i + 1}`,
      index: i,
      dir: `${expand(g.membersDir)}/m${i + 1}`,
      server: s.name,
      url: s.url,
    };
  });
}

async function memberEnv(g: GlobalArgs, m: Member) {
  const token = (await Deno.readTextFile(
    `${expand(g.tokensDir)}/${m.name}`,
  )).trim();
  return {
    ...Deno.env.toObject(),
    SWAMP_CA_CERT: expand(g.caCert),
    SWAMP_SERVER_URL: m.url,
    SWAMP_SERVER_TOKEN: token,
    SWAMP_JEPSEN_CLIENT: m.name,
    SWAMP_NO_INBOX_NOTICE: "1",
    SWAMP_JEPSEN_PROFILE: expand(g.profilePath),
  };
}

async function setupImpl(g: GlobalArgs, args: z.infer<typeof SetupArgs>) {
  const out: Record<string, unknown>[] = [];
  for (const m of members(g, args.members)) {
    const fresh = !(await Deno.stat(`${m.dir}/.swamp.yaml`).catch(() => null));
    if (fresh) {
      await Deno.mkdir(m.dir, { recursive: true });
      const r = await sh("tar", [
        "xzf",
        expand(args.template),
        "-C",
        m.dir,
        "--strip-components=1",
      ]);
      if (r.code !== 0) throw new Error(`untar for ${m.name}: ${r.stderr}`);
    }
    await Deno.mkdir(`${m.dir}/extensions/models/lib`, { recursive: true });
    await Deno.copyFile(
      expand(args.kvSource),
      `${m.dir}/extensions/models/jepsen_kv.ts`,
    );
    await Deno.copyFile(
      expand(args.kvSource).replace(/jepsen_kv\.ts$/, "lib/synth.ts"),
      `${m.dir}/extensions/models/lib/synth.ts`,
    );
    let cfg = await Deno.readTextFile(`${m.dir}/.swamp.yaml`);
    cfg = cfg.replace(/^serverAddress:.*\n?/m, "");
    await Deno.writeTextFile(
      `${m.dir}/.swamp.yaml`,
      `${cfg.trimEnd()}\nserverAddress: ${m.url}\n`,
    );
    const probe = await sh("swamp", [
      "data",
      "query",
      `modelName == "${g.behavior}" && name == "k1"`,
      "--select",
      "content",
      "--json",
    ], { cwd: m.dir, env: await memberEnv(g, m), timeoutMs: 120_000 });
    out.push({
      member: m.name,
      server: m.server,
      fresh,
      readExit: probe.code,
      error: probe.code === 0
        ? null
        : swampErrorCode(probe.stdout + probe.stderr) ??
          tail(probe.stderr, 300),
    });
  }
  return out;
}

// ---------------------------------------------------------------- run

const RunArgs = z.object({
  clients: z.number().int().min(1).max(32).default(6),
  keys: z.number().int().min(1).max(50).default(3),
  seconds: z.number().int().min(5).max(3600).default(60),
  readRatio: z.number().min(0).max(1).default(0.3),
  docRatio: z.number().min(0).max(1).default(0).describe(
    "Share of operations that write a synthetic document (move-profile)",
  ),
  docsPerClient: z.number().int().min(1).max(200).default(5),
  freshReader: z.boolean().default(false).describe(
    "After the run, a brand-new checkout joins and reads everything",
  ),
  lagClients: z.number().int().min(0).max(31).default(0).describe(
    "The last N clients stay idle until the final reads, so they catch up " +
      "across whatever compaction happened meanwhile",
  ),
  opTimeoutSec: z.number().int().min(10).max(600).default(120),
  nemesis: z.array(z.enum(NEMESES)).default([]),
  nemesisIntervalSec: z.number().int().min(5).max(600).default(20),
  faultSec: z.number().int().min(1).max(600).default(15),
  recoverSec: z.number().int().min(10).max(900).default(180),
  consistencyModels: z.array(z.string().regex(/^[a-z-]+$/)).default([
    "serializable",
  ]),
  label: LabelSchema.default("run"),
});

type RunArgsT = z.infer<typeof RunArgs>;

interface NemesisEvent {
  at: string;
  kind: Nemesis | "heal-all";
  node: string;
  phase: "start" | "heal";
  exit: number;
}

async function pickTarget(g: GlobalArgs, kind: Nemesis) {
  const st = await nodeStatus(g);
  const leader = st.find((s) => s.role === "leader" && s.ready);
  const pool = targetsLeader(kind)
    ? (leader ? [leader] : [])
    : st.filter((s) => s.role !== "leader" && s.ready);
  if (pool.length === 0) return null;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  return g.servers.find((s) => s.name === pick.name) ?? null;
}

async function healAll(g: GlobalArgs, log: NemesisEvent[]) {
  const script = [
    "sudo iptables -F JEPSEN 2>/dev/null",
    'P=$(systemctl show -p MainPID --value swamp-serve); [ "$P" != 0 ] && sudo kill -CONT $P 2>/dev/null',
    "systemctl is-active -q swamp-serve || (sudo systemctl reset-failed swamp-serve; sudo systemctl start swamp-serve)",
    "true",
  ].join("; ");
  for (const s of g.servers) {
    const r = await ssh(g, s.host, script, 60_000);
    log.push({
      at: new Date().toISOString(),
      kind: "heal-all",
      node: s.name,
      phase: "heal",
      exit: r.code,
    });
  }
}

/** One synthetic-document write. */
interface DocWrite {
  process: number;
  name: string;
  spec: string;
  marker: number;
  type: "invoke" | "ok" | "fail" | "info";
  error?: string;
  ms: number;
}

/** One final read of a document by one member. */
interface DocRead {
  process: number;
  name: string;
  marker: number | null;
  sha: string | null;
  error?: string;
}

function firstResult(stdout: string): Record<string, unknown> | null {
  const i = stdout.indexOf("{");
  if (i < 0) return null;
  try {
    const doc = JSON.parse(stdout.slice(i)) as { results?: unknown[] };
    const r = doc.results?.[0];
    return r && typeof r === "object" ? r as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function markerOf(rec: Record<string, unknown>): number | null {
  const j = rec._jepsen as { marker?: unknown } | undefined;
  return Number.isInteger(j?.marker) ? j!.marker as number : null;
}

/**
 * Check synthetic documents: per name, every member's final read holds the
 * last acknowledged marker (or a later indeterminate one), never a failed
 * write's marker, with content byte-identical to what that write generated,
 * and all members read the same version.
 */
export async function checkDocs(
  profile: Profile,
  writes: DocWrite[],
  reads: DocRead[],
) {
  const problems: Record<string, unknown>[] = [];
  const names = [...new Set(writes.map((w) => w.name))].sort();
  for (const name of names) {
    const ws = writes.filter((w) => w.name === name);
    const lastOk = ws.map((w) => w.type).lastIndexOf("ok");
    const allowed = new Set<number | null>(
      ws.slice(lastOk + 1).filter((w) => w.type === "info").map((w) =>
        w.marker
      ),
    );
    if (lastOk >= 0) allowed.add(ws[lastOk].marker);
    else allowed.add(null);
    const failed = new Set(
      ws.filter((w) => w.type === "fail").map((w) => w.marker),
    );
    const rs = reads.filter((r) => r.name === name);
    for (const r of rs) {
      if (r.error && r.error !== "empty") {
        problems.push({
          name,
          member: r.process,
          kind: "read-error",
          error: r.error,
        });
        continue;
      }
      if (r.marker !== null && failed.has(r.marker)) {
        problems.push({
          name,
          member: r.process,
          kind: "failed-write-visible",
          marker: r.marker,
        });
      }
      if (!allowed.has(r.marker)) {
        problems.push({
          name,
          member: r.process,
          kind: "wrong-version",
          read: r.marker,
          expected: [...allowed],
        });
        continue;
      }
      if (r.marker !== null) {
        const w = ws.find((x) => x.marker === r.marker)!;
        const want = await sha256(
          recordText(synthRecord(profile, w.spec, w.marker, w.marker)),
        );
        if (want !== r.sha) {
          problems.push({
            name,
            member: r.process,
            kind: "content-mismatch",
            marker: r.marker,
          });
        }
      }
    }
    const seen = new Set(rs.filter((r) => !r.error).map((r) => r.marker));
    if (seen.size > 1) {
      problems.push({ name, kind: "diverged", markers: [...seen] });
    }
  }
  const byType: Record<string, number> = {};
  for (const w of writes) byType[w.type] = (byType[w.type] ?? 0) + 1;
  const bySpec: Record<string, number> = {};
  for (const w of writes) bySpec[w.spec] = (bySpec[w.spec] ?? 0) + 1;
  const okMs = writes.filter((w) => w.type === "ok").map((w) => w.ms).sort((
    a,
    b,
  ) => a - b);
  return {
    names: names.length,
    writes: writes.length,
    byType,
    bySpec,
    writeMsP50: okMs[Math.floor(okMs.length / 2)] ?? null,
    reads: reads.length,
    problems: problems.slice(0, 200),
    problemCount: problems.length,
  };
}

async function runImpl(g: GlobalArgs, args: RunArgsT) {
  const ms = members(g, args.clients);
  const envs = await Promise.all(ms.map((m) => memberEnv(g, m)));
  const history = new History();
  const nemesisLog: NemesisEvent[] = [];
  const started = new Date();
  const deadline = Date.now() + args.seconds * 1000;
  let nextValue = 1;
  // Fresh keys per run, so no earlier write shares a key with this history.
  const keyBase = (Math.floor(Date.now() / 1000) % 9000) * 100;
  const keyOf = (i: number) => keyBase + i;
  const before = await nodeStatus(g);
  // Preflight: faults are injected only into a healthy team (one ready
  // leader, every node ready), so a run never starts from a broken state.
  if (!before.some((n) => n.role === "leader" && n.ready)) {
    throw new Error("preflight: no ready leader among the serve nodes");
  }
  const notReady = before.filter((n) => !n.ready).map((n) => n.name);
  if (notReady.length > 0) {
    throw new Error(`preflight: serve nodes not ready: ${notReady.join(", ")}`);
  }

  // Synthetic documents shaped like the bundled move-profile. Each client owns
  // its names, so per name the writes are sequential and the newest version
  // must hold the last acknowledged marker (or a later indeterminate one).
  const profile: Profile | null = args.docRatio > 0
    ? parseProfile(await Deno.readTextFile(expand(g.profilePath)))
    : null;
  const runTag = keyBase / 100;
  const docName = (p: number, i: number) => `d${p + 1}x${runTag}n${i}`;
  const docLog: DocWrite[] = [];
  const writeDoc = async (p: number) => {
    const m = ms[p];
    const i = 1 + Math.floor(Math.random() * args.docsPerClient);
    const name = docName(p, i);
    const spec = pickSpec(profile!, rng(keyBase + p * 1000 + i));
    const marker = nextValue++;
    const t0 = Date.now();
    const r = await sh("swamp", [
      "behavior",
      "run",
      g.behavior,
      "put_doc",
      "--input",
      `name=${name}`,
      "--input",
      `spec=${spec}`,
      "--input",
      `seed=${marker}`,
      "--input",
      `marker=${marker}`,
      "--json",
    ], { cwd: m.dir, env: envs[p], timeoutMs: args.opTimeoutSec * 1000 });
    docLog.push({
      process: p,
      name,
      spec,
      marker,
      type: completionType(r.code, r.timedOut),
      error: r.code === 0 ? undefined : (swampErrorCode(r.stdout + r.stderr) ??
        `exit ${r.code}`),
      ms: Date.now() - t0,
    });
  };

  const readKey = async (p: number, key: number) => {
    const m = ms[p];
    history.add(p, "invoke", [["r", key, null]], { node: m.server });
    const r = await sh("swamp", [
      "data",
      "query",
      `modelName == "${g.behavior}" && name == "k${key}"`,
      "--select",
      "content",
      "--json",
    ], { cwd: m.dir, env: envs[p], timeoutMs: args.opTimeoutSec * 1000 });
    const values = r.code === 0 && !r.truncated
      ? parseReadValues(r.stdout)
      : null;
    if (values) {
      history.add(p, "ok", [["r", key, values]], { node: m.server });
    } else {
      const t = r.code === 0 ? "info" : completionType(r.code, r.timedOut);
      history.add(p, t === "ok" ? "info" : t, [["r", key, null]], {
        node: m.server,
        error: swampErrorCode(r.stdout + r.stderr) ?? `exit ${r.code}`,
      });
    }
    return values;
  };

  const client = async (p: number) => {
    const m = ms[p];
    if (p >= ms.length - args.lagClients) return;
    while (Date.now() < deadline) {
      if (profile && Math.random() < args.docRatio) {
        await writeDoc(p);
        continue;
      }
      const key = keyOf(1 + Math.floor(Math.random() * args.keys));
      if (Math.random() < args.readRatio) {
        await readKey(p, key);
        continue;
      }
      const value = nextValue++;
      const op: MicroOp[] = [["append", key, value]];
      history.add(p, "invoke", op, { node: m.server });
      const r = await sh("swamp", [
        "behavior",
        "run",
        g.behavior,
        "append",
        "--input",
        `key=k${key}`,
        "--input",
        `value=${value}`,
        "--json",
      ], { cwd: m.dir, env: envs[p], timeoutMs: args.opTimeoutSec * 1000 });
      const t = completionType(r.code, r.timedOut);
      history.add(p, t, op, {
        node: m.server,
        error: t === "ok" ? undefined : (swampErrorCode(r.stdout + r.stderr) ??
          (r.timedOut ? "timeout" : `exit ${r.code}`)),
      });
    }
  };

  const nemesis = async () => {
    if (args.nemesis.length === 0) return;
    let i = 0;
    while (Date.now() + args.faultSec * 1000 < deadline) {
      await new Promise((res) =>
        setTimeout(res, args.nemesisIntervalSec * 1000)
      );
      if (Date.now() + args.faultSec * 1000 >= deadline) break;
      const kind = args.nemesis[i++ % args.nemesis.length];
      const target = await pickTarget(g, kind);
      if (!target) continue;
      const peers = g.servers.filter((s) => s.name !== target.name).map((s) =>
        s.host
      );
      const cmds = nemesisCommands(kind, g.vpcCidr, peers);
      const s1 = kind === "compact-history"
        ? await sh("swamp", [
          "datastore",
          "compact",
          "--history",
          "--server",
          target.url,
          "--json",
        ], { cwd: ms[0].dir, env: envs[0], timeoutMs: 300_000 })
        : await ssh(g, target.host, cmds.start);
      nemesisLog.push({
        at: new Date().toISOString(),
        kind,
        node: target.name,
        phase: "start",
        exit: s1.code,
      });
      await new Promise((res) => setTimeout(res, args.faultSec * 1000));
      const s2 = await ssh(g, target.host, cmds.heal);
      nemesisLog.push({
        at: new Date().toISOString(),
        kind,
        node: target.name,
        phase: "heal",
        exit: s2.code,
      });
    }
  };

  try {
    await Promise.all([...ms.map((_, p) => client(p)), nemesis()]);
  } finally {
    // Heal even when a client or the nemesis threw: never leave a node
    // paused, partitioned or clock-skewed.
    await healAll(g, nemesisLog);
  }
  const readiness = await waitReady(g, args.recoverSec);

  // Final reads: every client reads every key; the longest list wins.
  const finalReads = new Map<number, number[]>();
  for (let i = 1; i <= args.keys; i++) {
    const key = keyOf(i);
    const lists = await Promise.all(ms.map((_, p) => readKey(p, key)));
    for (const l of lists) {
      if (l && l.length >= (finalReads.get(key)?.length ?? -1)) {
        finalReads.set(key, l);
      }
    }
  }

  // Final document reads: every client reads every written document name.
  const docReads: DocRead[] = [];
  for (const name of [...new Set(docLog.map((d) => d.name))].sort()) {
    const reads = await Promise.all(ms.map(async (m, p) => {
      const r = await sh("swamp", [
        "data",
        "query",
        `modelName == "${g.behavior}" && name == "${name}"`,
        "--select",
        "content",
        "--json",
      ], { cwd: m.dir, env: envs[p], timeoutMs: args.opTimeoutSec * 1000 });
      return { p, r };
    }));
    for (const { p, r } of reads) {
      const content = r.code === 0 ? firstResult(r.stdout) : null;
      docReads.push({
        process: p,
        name,
        marker: content ? markerOf(content) : null,
        sha: content ? await sha256(recordText(content)) : null,
        error: r.code === 0
          ? (content ? undefined : "empty")
          : (swampErrorCode(r.stdout + r.stderr) ?? `exit ${r.code}`),
      });
    }
  }
  const docs = profile ? await checkDocs(profile, docLog, docReads) : null;

  // A brand-new checkout joins now, after whatever compaction happened, and
  // reads everything: no record may be unreadable (a chunk GC or compaction
  // dropped) and it must see the same lists and documents (E8, E9, E16).
  // Save the history now, so a failure in the optional steps below loses nothing.
  // It is removed once the full result is written below.
  await Deno.mkdir(`${toolkitHome(g.home)}/swamp-runs`, { recursive: true });
  await Deno.writeTextFile(
    `${toolkitHome(g.home)}/swamp-runs/${args.label}-${
      started.toISOString().replace(/[:.]/g, "-")
    }-history.json`,
    JSON.stringify(history.events),
  );
  let fresh: Record<string, unknown> | null = null;
  if (args.freshReader) {
    try {
      const dir = `${expand(g.membersDir)}/fresh-${Date.now()}`;
      await Deno.mkdir(`${dir}/extensions/models/lib`, { recursive: true });
      const untar = await sh("tar", [
        "xzf",
        expand("~/team-repo.tgz"),
        "-C",
        dir,
        "--strip-components=1",
      ]);
      if (untar.code !== 0) {
        throw new Error(`unpack ~/team-repo.tgz: ${tail(untar.stderr, 300)}`);
      }
      await Deno.copyFile(
        `${ms[0].dir}/extensions/models/jepsen_kv.ts`,
        `${dir}/extensions/models/jepsen_kv.ts`,
      );
      await Deno.copyFile(
        `${ms[0].dir}/extensions/models/lib/synth.ts`,
        `${dir}/extensions/models/lib/synth.ts`,
      );
      const cfg = await Deno.readTextFile(`${dir}/.swamp.yaml`);
      await Deno.writeTextFile(
        `${dir}/.swamp.yaml`,
        cfg.replace(/^repoId: .*$/m, `repoId: ${crypto.randomUUID()}`)
          .trimEnd() + `\nserverAddress: ${ms[0].url}\n`,
      );
      const env = envs[0];
      const problems: Record<string, unknown>[] = [];
      const t0 = Date.now();
      for (let i = 1; i <= args.keys; i++) {
        const key = keyOf(i);
        const r = await sh("swamp", [
          "data",
          "query",
          `modelName == "${g.behavior}" && name == "k${key}"`,
          "--select",
          "content",
          "--json",
        ], { cwd: dir, env, timeoutMs: 600_000 });
        const v = r.code === 0 ? parseReadValues(r.stdout) : null;
        const want = finalReads.get(key);
        if (!v) {
          problems.push({
            key,
            kind: "read-error",
            error: swampErrorCode(r.stdout + r.stderr) ?? `exit ${r.code}`,
          });
        } else if (want && v.length < want.length) {
          problems.push({
            key,
            kind: "shorter",
            read: v.length,
            members: want.length,
          });
        }
      }
      const joinMs = Date.now() - t0;
      for (const name of [...new Set(docLog.map((d) => d.name))].sort()) {
        const want = docReads.find((d) => d.name === name && !d.error);
        const r = await sh("swamp", [
          "data",
          "query",
          `modelName == "${g.behavior}" && name == "${name}"`,
          "--select",
          "content",
          "--json",
        ], { cwd: dir, env, timeoutMs: 600_000 });
        const c = r.code === 0 ? firstResult(r.stdout) : null;
        const sha = c ? await sha256(recordText(c)) : null;
        if (!c) {
          problems.push({
            name,
            kind: "read-error",
            error: swampErrorCode(r.stdout + r.stderr) ?? `exit ${r.code}`,
          });
        } else if (want && want.sha !== sha) {
          problems.push({ name, kind: "differs-from-members" });
        }
      }
      const doc = await sh("swamp", ["doctor", "datastores", "--json"], {
        cwd: dir,
        env,
        timeoutMs: 600_000,
      });
      const unreadable =
        (doc.stdout.match(/record_unreadable|ChunkMissing|ChunkIntegrity/g) ??
          [])
          .length;
      if (unreadable > 0) {
        problems.push({ kind: "doctor-unreadable", count: unreadable });
      }
      fresh = {
        dir,
        joinMs,
        problems,
        doctorExit: doc.code,
        doctorTail: tail(doc.stdout, 1500),
      };
      // The fresh checkout was only a reader: remove it.
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    } catch (e) {
      fresh = {
        problems: [{
          kind: "fresh-reader-setup",
          error: (e as Error).message.slice(0, 500),
        }],
      };
    }
  }

  const home = toolkitHome(g.home);
  const stamp = started.toISOString().replace(/[:.]/g, "-");
  const dir = `${home}/swamp-runs/${args.label}-${stamp}`;
  await Deno.mkdir(dir, { recursive: true });
  const historyPath = `${dir}/history.json`;
  await Deno.writeTextFile(historyPath, JSON.stringify(history.events));
  await Deno.remove(
    `${toolkitHome(g.home)}/swamp-runs/${args.label}-${
      started.toISOString().replace(/[:.]/g, "-")
    }-history.json`,
  ).catch(() => {});
  await Deno.writeTextFile(
    `${dir}/nemesis.json`,
    JSON.stringify(nemesisLog, null, 1),
  );

  const ack = checkAcknowledged(history.events, finalReads);
  let elle: Record<string, unknown> | null = null;
  try {
    const c = await checkImpl(defaultRunner, g, {
      history: historyPath,
      model: "list-append",
      format: "json",
      consistencyModels: args.consistencyModels,
      anomalies: [],
      plotFormat: "svg",
      outputDir: `${dir}/elle`,
      allowNegativeBalances: false,
      timeoutMinutes: 30,
      label: "check",
    });
    elle = {
      valid: c.valid,
      anomalyTypes: c.anomalyTypes,
      outputDir: c.outputDir,
    };
  } catch (e) {
    elle = { valid: "unknown", error: (e as Error).message.slice(0, 1500) };
  }
  const ackValid = ack.lost.length === 0 && ack.failedButPresent.length === 0 &&
    ack.duplicates.length === 0;
  const elleValid = elle?.valid;
  const docsValid = (!docs || docs.problems.length === 0) &&
    (!fresh || (fresh.problems as unknown[]).length === 0);
  const valid = !ackValid || !docsValid || elleValid === false
    ? false
    : elleValid === true
    ? true
    : "unknown";
  const errors: Record<string, number> = {};
  for (const e of history.events) {
    if (e.error) errors[e.error] = (errors[e.error] ?? 0) + 1;
  }
  return {
    label: args.label,
    keys: Array.from({ length: args.keys }, (_, i) => `k${keyOf(i + 1)}`),
    valid,
    outcome: valid === true ? "valid" : valid === false ? "invalid" : "unknown",
    elle,
    acknowledged: ack,
    docs,
    fresh,
    counts: countTypes(history.events),
    errors,
    finalReads: Object.fromEntries(
      [...finalReads].map(([k, v]) => [`k${k}`, v.length]),
    ),
    nemesis: nemesisLog,
    artifacts: {
      history: history.events,
      nemesis: nemesisLog,
      docWrites: docLog,
      docReads,
    },
    nodesBefore: before,
    readiness,
    historyPath,
    dir,
    args,
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- migrate

const MigrateArgs = z.object({
  bucket: z.string().regex(/^[a-z0-9.-]{3,63}$/),
  region: z.string().default("eu-central-1"),
  writers: z.number().int().min(1).max(12).default(3),
  keys: z.number().int().min(1).max(20).default(3),
  preSeconds: z.number().int().min(5).max(1800).default(45),
  afterSeconds: z.number().int().min(0).max(600).default(30),
  kvSource: z.string().default("~/jepsen-ext/extensions/models/jepsen_kv.ts"),
  consistencyModels: z.array(z.string().regex(/^[a-z-]+$/)).default([
    "serializable",
  ]),
  label: LabelSchema.default("migrate"),
});

/** One CLI step of the migration and what it returned. */
interface MigStep {
  step: string;
  exit: number;
  code: string | null;
  ms: number;
  tail: string;
}

async function migrateImpl(g: GlobalArgs, args: z.infer<typeof MigrateArgs>) {
  const tag = `${args.label}-${Math.floor(Date.now() / 1000) % 1_000_000}`;
  const root = `${expand("~/mig")}/${tag}`;
  const src = `${root}/src`;
  const env = {
    ...Deno.env.toObject(),
    SWAMP_NO_INBOX_NOTICE: "1",
    SWAMP_JEPSEN_PROFILE: expand(g.profilePath),
  };
  for (
    const k of ["SWAMP_SERVER_URL", "SWAMP_SERVE_URL", "SWAMP_SERVER_TOKEN"]
  ) {
    delete (env as Record<string, string>)[k];
  }
  const steps: MigStep[] = [];
  const swamp = async (step: string, cwd: string, a: string[], t = 900) => {
    const t0 = Date.now();
    const r = await sh("swamp", a, { cwd, env, timeoutMs: t * 1000 });
    steps.push({
      step,
      exit: r.code,
      code: swampErrorCode(r.stdout + r.stderr),
      ms: Date.now() - t0,
      tail: tail((r.stdout + "\n" + r.stderr).trim(), 1200),
    });
    return r;
  };
  const must = async (step: string, cwd: string, a: string[], t = 900) => {
    const r = await swamp(step, cwd, a, t);
    if (r.code !== 0) {
      throw new Error(
        `${step} failed (exit ${r.code}): ${tail(r.stdout + r.stderr, 1500)}`,
      );
    }
    return r;
  };

  // 1. A fresh v2 datastore on S3 with the kv behavior.
  await Deno.mkdir(src, { recursive: true });
  await must("init", src, ["repo", "init", "--json"]);
  await must("pull-s3", src, [
    "extension",
    "pull",
    "@swamp/s3-datastore",
    "--yes",
    "--json",
  ]);
  await must("setup-v2", src, [
    "datastore",
    "setup",
    "extension",
    "@swamp/s3-datastore",
    "--config",
    JSON.stringify({
      bucket: args.bucket,
      prefix: `${tag}-v2`,
      region: args.region,
    }),
    "--json",
  ]);
  await Deno.mkdir(`${src}/extensions/models/lib`, { recursive: true });
  await Deno.copyFile(
    expand(args.kvSource),
    `${src}/extensions/models/jepsen_kv.ts`,
  );
  await Deno.copyFile(
    expand(args.kvSource).replace(/jepsen_kv\.ts$/, "lib/synth.ts"),
    `${src}/extensions/models/lib/synth.ts`,
  );
  await must("create-kv", src, [
    "behavior",
    "create",
    "@magistr/jepsen/kv",
    g.behavior,
    "--json",
  ]);
  await swamp("sync-push", src, [
    "datastore",
    "sync",
    "--push",
    "--yes",
    "--json",
  ]);

  // 2. Writer checkouts on other machines (the serve nodes): cutover refuses
  //    while other swamp processes run on the migrating machine (F4), and the
  //    cross-machine freeze is what the test is about. Each clone gets its own
  //    repoId, since the local datastore cache is keyed by it.
  const bundle = `${root}/repo.tgz`;
  const t = await sh("tar", [
    "czf",
    bundle,
    "--exclude=src/.swamp",
    "-C",
    root,
    "src",
  ]);
  if (t.code !== 0) throw new Error(`bundle repo: ${t.stderr}`);
  const writers: { host: string; dir: string }[] = [];
  for (let w = 1; w <= args.writers; w++) {
    const host = g.servers[(w - 1) % g.servers.length].host;
    const dir = `mig/${tag}/w${w}`;
    const cp = await sh("scp", [
      "-q",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      bundle,
      `${g.sshUser}@${host}:/tmp/${tag}.tgz`,
    ]);
    if (cp.code !== 0) throw new Error(`copy to ${host}: ${cp.stderr}`);
    const un = await ssh(
      g,
      host,
      `mkdir -p ${dir} && tar xzf /tmp/${tag}.tgz -C ${dir} --strip-components=1 && rm -f /tmp/${tag}.tgz && sed -i "s/^repoId: .*/repoId: ${crypto.randomUUID()}/" ${dir}/.swamp.yaml`,
    );
    if (un.code !== 0) throw new Error(`unpack on ${host}: ${un.stderr}`);
    writers.push({ host, dir });
  }

  // 3. Writers append unique values until told to stop.
  const history = new History();
  let nextValue = 1;
  let stop = false;
  const keyBase = (Math.floor(Date.now() / 1000) % 9000) * 100;
  const keyOf = (i: number) => keyBase + i;
  const writer = async (p: number) => {
    while (!stop) {
      const key = keyOf(1 + Math.floor(Math.random() * args.keys));
      const value = nextValue++;
      const op: MicroOp[] = [["append", key, value]];
      history.add(p, "invoke", op);
      const w = writers[p];
      const r = await ssh(
        g,
        w.host,
        `set -a; . ~/.swamp-club.env; set +a; cd ${w.dir} && SWAMP_NO_INBOX_NOTICE=1 SWAMP_JEPSEN_CLIENT=w${
          p + 1
        } swamp behavior run ${g.behavior} append --input key=k${key} --input value=${value} --json`,
        180_000,
      );
      const t = completionType(r.code, r.timedOut);
      history.add(p, t, op, {
        error: t === "ok"
          ? undefined
          : (swampErrorCode(r.stdout + r.stderr) ?? `exit ${r.code}`),
      });
      if (t === "fail" && /moved|migrat/i.test(r.stdout + r.stderr)) {
        await new Promise((res) => setTimeout(res, 2000));
      }
    }
  };
  const writing = Promise.all(writers.map((_, p) => writer(p)));
  const pause = (s: number) => new Promise((res) => setTimeout(res, s * 1000));

  // 4. Rehearse twice while writers run, then cut over and finish.
  const run = `jepsen-${tag}`;
  let cut: Proc | null = null;
  let finish: Proc | null = null;
  try {
    await pause(args.preSeconds);
    await swamp("rehearse-1", src, [
      "datastore",
      "migrate-v3",
      "rehearse",
      "--run",
      run,
      "--json",
    ], 1800);
    await pause(10);
    await swamp("rehearse-2", src, [
      "datastore",
      "migrate-v3",
      "rehearse",
      "--run",
      run,
      "--json",
    ], 1800);
    cut = await swamp("cutover", src, [
      "datastore",
      "migrate-v3",
      "cutover",
      "--run",
      run,
      "--to-prefix",
      `${tag}-v3`,
      "--json",
    ], 1800);
    await pause(args.afterSeconds);
  } finally {
    stop = true;
    await writing;
  }
  // A bucket run can be verified only after finish (verify refuses a run
  // that is still "bucket_switched"); its result is recorded, not ignored.
  let verify: Proc | null = null;
  if (cut && cut.code === 0) {
    finish = await swamp("finish", src, [
      "datastore",
      "migrate-v3",
      "finish",
      "--run",
      run,
      "--json",
    ], 1800);
    verify = await swamp("verify", src, [
      "datastore",
      "migrate-v3",
      "verify",
      "--run",
      run,
      "--json",
    ], 1800);
  }

  // 5. Final reads from the migrated repo (v3 when the cut-over held).
  // On v2 the checkout reads its local cache, so pull first; v3 refuses sync.
  await swamp("sync-pull", src, ["datastore", "sync", "--json"], 600);
  const finalReads = new Map<number, number[]>();
  const p = writers.length;
  for (let i = 1; i <= args.keys; i++) {
    const key = keyOf(i);
    history.add(p, "invoke", [["r", key, null]]);
    const r = await swamp(`read-k${key}`, src, [
      "data",
      "query",
      `modelName == "${g.behavior}" && name == "k${key}"`,
      "--select",
      "content",
      "--json",
    ]);
    const values = r.code === 0 && !r.truncated
      ? parseReadValues(r.stdout)
      : null;
    if (values) {
      finalReads.set(key, values);
      history.add(p, "ok", [["r", key, values]]);
    } else {
      history.add(p, "fail", [["r", key, null]], { error: `exit ${r.code}` });
    }
  }
  const status = await swamp("status", src, ["datastore", "status", "--json"]);
  const formatAfter = Number(
    status.stdout.match(/"format"\s*:\s*(\d+)/)?.[1] ?? 0,
  );

  const dir = `${toolkitHome(g.home)}/swamp-runs/${tag}`;
  await Deno.mkdir(dir, { recursive: true });
  const historyPath = `${dir}/history.json`;
  await Deno.writeTextFile(historyPath, JSON.stringify(history.events));
  const ack = checkAcknowledged(history.events, finalReads);
  let elle: Record<string, unknown>;
  try {
    const c = await checkImpl(defaultRunner, g, {
      history: historyPath,
      model: "list-append",
      format: "json",
      consistencyModels: args.consistencyModels,
      anomalies: [],
      plotFormat: "svg",
      outputDir: `${dir}/elle`,
      allowNegativeBalances: false,
      timeoutMinutes: 30,
      label: "check",
    });
    elle = { valid: c.valid, anomalyTypes: c.anomalyTypes };
  } catch (e) {
    elle = { valid: "unknown", error: (e as Error).message.slice(0, 1500) };
  }
  const lossFree = ack.lost.length === 0 && ack.failedButPresent.length === 0 &&
    ack.duplicates.length === 0;
  const migrated = cut?.code === 0 && finish?.code === 0 && formatAfter === 3;
  const verified = verify ? verify.code === 0 : null;
  const valid = !lossFree || elle.valid === false
    ? false
    : migrated && elle.valid === true
    ? true
    : "unknown";
  const errors: Record<string, number> = {};
  for (const e of history.events) {
    if (e.error) errors[e.error] = (errors[e.error] ?? 0) + 1;
  }
  return {
    label: args.label,
    tag,
    valid,
    outcome: valid === true ? "valid" : valid === false ? "invalid" : "unknown",
    migrated,
    formatAfter,
    verified,
    elle,
    acknowledged: ack,
    counts: countTypes(history.events),
    errors,
    finalReads: Object.fromEntries(
      [...finalReads].map(([k, v]) => [`k${k}`, v.length]),
    ),
    steps: steps.filter((s) => !s.step.startsWith("read-")),
    artifacts: { history: history.events, steps },
    historyPath,
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- bench

const BenchArgs = z.object({
  sizesKiB: z.array(z.number().positive().max(16384)).default([
    0.1,
    4,
    8,
    9,
    16,
    45,
    128,
  ]),
  rounds: z.number().int().min(1).max(200).default(20),
  targets: z.array(z.enum(["leader", "follower"])).default([
    "leader",
    "follower",
  ]),
  contentionClients: z.number().int().min(0).max(16).default(4).describe(
    "Phase B: clients writing at once (0 skips it)",
  ),
  contentionSeconds: z.number().int().min(10).max(1800).default(90),
  contentionKiB: z.number().positive().default(4),
  otlpEndpoint: z.string().optional().describe(
    "OTLP/HTTP collector, e.g. http://10.42.1.10:4318; traces per op",
  ),
  jaegerUrl: z.string().optional().describe(
    "Jaeger query API, e.g. http://localhost:16686, to break ops into spans",
  ),
  label: LabelSchema.default("bench"),
});

function hex(n: number): string {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

function stats(xs: number[]) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return s.length === 0 ? null : {
    n: s.length,
    min: s[0],
    p50: q(0.5),
    p95: q(0.95),
    max: s[s.length - 1],
  };
}

async function benchImpl(g: GlobalArgs, args: z.infer<typeof BenchArgs>) {
  const nodes = await nodeStatus(g);
  const leader = nodes.find((n) => n.role === "leader" && n.ready);
  if (!leader) throw new Error("no ready leader");
  const all = members(g, g.servers.length * 2);
  const onLeader = all.find((m) => m.server === leader.name)!;
  const onFollower = all.find((m) => m.server !== leader.name);
  if (!onFollower && args.targets.includes("follower")) {
    throw new Error("the follower target needs at least two serve nodes");
  }
  const pick = (t: string) => (t === "leader" ? onLeader : onFollower!);
  const envFor = async (m: Member, traceparent?: string) => ({
    ...(await memberEnv(g, m)),
    ...(args.otlpEndpoint
      ? {
        OTEL_EXPORTER_OTLP_ENDPOINT: args.otlpEndpoint,
        OTEL_SERVICE_NAME: `member-${m.name}`,
      }
      : {}),
    ...(traceparent ? { TRACEPARENT: traceparent } : {}),
  });
  let marker = Date.now() % 1_000_000_000;
  const samples: Record<string, unknown>[] = [];
  const time = async (
    m: Member,
    a: string[],
    kind: string,
    sizeKiB: number | null,
    target: string,
  ) => {
    const traceId = hex(16);
    const tp = `00-${traceId}-${hex(8)}-01`;
    const env = await envFor(m, tp);
    const t0 = performance.now();
    const r = await sh("swamp", a, { cwd: m.dir, env, timeoutMs: 600_000 });
    const ms = Math.round(performance.now() - t0);
    samples.push({
      kind,
      sizeKiB,
      target,
      member: m.name,
      ms,
      exit: r.code,
      error: r.code === 0 ? null : swampErrorCode(r.stdout + r.stderr),
      traceId,
    });
    return r;
  };

  // Phase A: one client, no contention, interleaved rounds.
  const cells: { sizeKiB: number; target: string }[] = [];
  for (const sizeKiB of args.sizesKiB) {
    for (const target of args.targets) cells.push({ sizeKiB, target });
  }
  for (let round = 0; round < args.rounds; round++) {
    for (const target of args.targets) {
      const m = pick(target);
      await time(m, ["--version"], "cli-start", null, target);
      await time(
        m,
        [
          "data",
          "query",
          `modelName == "${g.behavior}" && name == "k1"`,
          "--json",
        ],
        "read",
        null,
        target,
      );
    }
    const order = [...cells].sort(() => Math.random() - 0.5);
    for (const c of order) {
      const m = pick(c.target);
      const key = `b${String(c.sizeKiB).replace(".", "p")}k-${c.target}`;
      await time(
        m,
        [
          "behavior",
          "run",
          g.behavior,
          "put_blob",
          "--input",
          `key=${key}`,
          "--input",
          `bytes=${Math.round(c.sizeKiB * 1024)}`,
          "--input",
          `marker=${marker++}`,
          "--json",
        ],
        "write",
        c.sizeKiB,
        c.target,
      );
    }
  }

  // Phase B: N clients at once, same behavior vs one behavior per client.
  const contention: Record<string, unknown> = {};
  if (args.contentionClients > 0) {
    const ms = members(g, Math.min(args.contentionClients, 6));
    for (let i = 1; i <= ms.length; i++) {
      const m = ms[i - 1];
      const exists = await sh("swamp", [
        "behavior",
        "get",
        `${g.behavior}b${i}`,
        "--json",
      ], {
        cwd: m.dir,
        env: await memberEnv(g, m),
      });
      if (exists.code !== 0) {
        const made = await sh("swamp", [
          "behavior",
          "create",
          "@magistr/jepsen/kv",
          `${g.behavior}b${i}`,
          "--json",
        ], { cwd: m.dir, env: await memberEnv(g, m), timeoutMs: 120_000 });
        if (made.code !== 0) {
          throw new Error(
            `create ${g.behavior}b${i}: ${
              swampErrorCode(made.stdout + made.stderr) ?? `exit ${made.code}`
            }`,
          );
        }
      }
    }
    for (const mode of ["same-behavior", "own-behavior"]) {
      const deadline = Date.now() + args.contentionSeconds * 1000;
      const before = samples.length;
      await Promise.all(ms.map(async (m, i) => {
        const behavior = mode === "same-behavior"
          ? g.behavior
          : `${g.behavior}b${i + 1}`;
        while (Date.now() < deadline) {
          await time(
            m,
            [
              "behavior",
              "run",
              behavior,
              "put_blob",
              "--input",
              `key=bc-${m.name}`,
              "--input",
              `bytes=${Math.round(args.contentionKiB * 1024)}`,
              "--input",
              `marker=${marker++}`,
              "--json",
            ],
            mode,
            args.contentionKiB,
            m.server,
          );
        }
      }));
      const mine = samples.slice(before);
      contention[mode] = {
        clients: ms.length,
        opsPerSec: Math.round(
          (mine.filter((s) => s.exit === 0).length /
            args.contentionSeconds) * 100,
        ) / 100,
        latency: stats(
          mine.filter((s) => s.exit === 0).map((s) => s.ms as number),
        ),
        errors: mine.filter((s) => s.exit !== 0).length,
      };
    }
  }

  // Optional span breakdown from Jaeger: median duration per span name.
  let spans: Record<string, unknown> | null = null;
  if (args.jaegerUrl) {
    spans = {};
    for (const c of cells) {
      const ids = samples.filter((s) =>
        s.kind === "write" && s.sizeKiB === c.sizeKiB &&
        s.target === c.target &&
        s.exit === 0
      ).map((s) => s.traceId as string).slice(0, 10);
      const byName: Record<string, number[]> = {};
      for (const id of ids) {
        try {
          const res = await fetch(`${args.jaegerUrl}/api/traces/${id}`, {
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) {
            await res.body?.cancel();
            continue;
          }
          const body = await res.json() as {
            data?: { spans: { operationName: string; duration: number }[] }[];
          };
          for (const sp of body.data?.[0]?.spans ?? []) {
            (byName[sp.operationName] ??= []).push(sp.duration / 1000);
          }
        } catch {
          // trace not found: leave it out
        }
      }
      spans[`${c.sizeKiB}KiB/${c.target}`] = Object.fromEntries(
        Object.entries(byName)
          .map(([k, v]) => [k, stats(v)!.p50] as [string, number])
          .sort((a, b) => b[1] - a[1])
          .slice(0, 15),
      );
    }
  }

  const dir = `${toolkitHome(g.home)}/swamp-runs/${args.label}-${Date.now()}`;
  await Deno.mkdir(dir, { recursive: true });
  await Deno.writeTextFile(`${dir}/samples.json`, JSON.stringify(samples));
  const pickStats = (
    kind: string,
    f: (s: Record<string, unknown>) => boolean,
  ) =>
    stats(
      samples.filter((s) => s.kind === kind && s.exit === 0 && f(s)).map((s) =>
        s.ms as number
      ),
    );
  return {
    label: args.label,
    leader: leader.name,
    leaderMember: onLeader.name,
    followerMember: onFollower?.name ?? null,
    baseline: Object.fromEntries(args.targets.flatMap((t) => [
      [`cli-start/${t}`, pickStats("cli-start", (s) => s.target === t)],
      [`read/${t}`, pickStats("read", (s) => s.target === t)],
    ])),
    writes: Object.fromEntries(cells.map((c) => [
      `${c.sizeKiB}KiB/${c.target}`,
      pickStats(
        "write",
        (s) => s.sizeKiB === c.sizeKiB && s.target === c.target,
      ),
    ])),
    writeErrors:
      samples.filter((s) => s.kind === "write" && s.exit !== 0).length,
    contention,
    spans,
    samplesPath: `${dir}/samples.json`,
    artifacts: { samples },
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------- remote

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Run the same method on the control node and return its stored result. */
async function remoteCall(
  g: GlobalArgs,
  method: string,
  args: Record<string, unknown>,
  spec: string,
  name: string,
) {
  const r = g.remote!;
  const inputs = Object.entries(args).flatMap(([k, v]) => [
    "--input",
    shellQuote(`${k}=${typeof v === "string" ? v : JSON.stringify(v)}`),
  ]);
  const remoteCmd = [
    `set -a; . ~/.swamp-club.env 2>/dev/null; set +a; cd ${r.repo}`,
    `swamp behavior run ${r.instance} ${method} ${
      inputs.join(" ")
    } --json >/tmp/harness-${method}.log 2>&1; echo EXIT=$?`,
    `swamp data query ${
      shellQuote(
        `modelName == "${r.instance}" && specName == "${spec}" && name == "${name}"`,
      )
    } --select content --json`,
  ].join("; ");
  const sshArgs = [
    ...(r.sshConfig ? ["-F", expand(r.sshConfig)] : []),
    r.host,
    remoteCmd,
  ];
  const res = await sh("ssh", sshArgs, { timeoutMs: 6 * 3600_000 });
  const exit = Number(res.stdout.match(/EXIT=(\d+)/)?.[1] ?? res.code);
  const json = res.stdout.slice(res.stdout.indexOf("{"));
  let content: Record<string, unknown> | null = null;
  try {
    content = (JSON.parse(json).results?.[0] ?? null) as
      | Record<string, unknown>
      | null;
  } catch {
    content = null;
  }
  if (exit !== 0 || !content) {
    const log = await sh("ssh", [
      ...(r.sshConfig ? ["-F", expand(r.sshConfig)] : []),
      r.host,
      `tail -c 3000 /tmp/harness-${method}.log`,
    ]);
    throw new Error(
      `remote ${method} failed (exit ${exit}): ${tail(log.stdout, 2500)}`,
    );
  }
  return content;
}

/** Read one stored record of the remote harness. */
async function remoteFetch(g: GlobalArgs, spec: string, name: string) {
  const r = g.remote!;
  const res = await sh("ssh", [
    ...(r.sshConfig ? ["-F", expand(r.sshConfig)] : []),
    r.host,
    `set -a; . ~/.swamp-club.env 2>/dev/null; set +a; cd ${r.repo}; swamp data query ${
      shellQuote(
        `modelName == "${r.instance}" && specName == "${spec}" && name == "${name}"`,
      )
    } --select content --json`,
  ], { timeoutMs: 600_000 });
  const json = res.stdout.slice(res.stdout.indexOf("{"));
  return (JSON.parse(json).results?.[0] ?? null) as
    | Record<string, unknown>
    | null;
}

/**
 * Store a result as two records: the summary under its own spec, and the raw
 * artifacts (history, fault log, samples) under `artifacts`, both named by
 * `<label>-artifacts` (a data name is unique per behavior). With `remote`, the artifacts are copied from the control node
 * too, so they live in this repo's datastore, not only as files there.
 */
async function storeResult(
  context: ExecContext,
  g: GlobalArgs,
  spec: string,
  label: string,
  data: Record<string, unknown>,
) {
  const { artifacts, ...summary } = data;
  await context.writeResource(spec, label, summary);
  const arts = g.remote
    ? await remoteFetch(g, "artifacts", `${label}-artifacts`)
    : artifacts as Record<string, unknown> | undefined;
  if (arts) {
    // Keep the record bounded: above 12 MiB, store only how big it was.
    const size = JSON.stringify(arts).length;
    const stored = size <= 12 * 1024 * 1024 ? arts : {
      truncated: true,
      bytes: size,
      note: "artifacts too large to store; see the files on the control node",
    };
    await context.writeResource("artifacts", `${label}-artifacts`, stored);
  }
  return summary;
}

// ---------------------------------------------------------------- model

const NodesSchema = z.object({
  nodes: z.array(z.record(z.string(), z.unknown())),
  timestamp: z.string(),
});

/** Swamp behavior definition. */
export const model = {
  type: "@magistr/jepsen/swamp-harness",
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
    nodes: {
      description: "Readiness and role of each serve node",
      schema: NodesSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    members: {
      description: "Member checkouts and their first read",
      schema: z.object({
        members: z.array(z.record(z.string(), z.unknown())),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    run: {
      description: "Outcome, anomalies, counts and history path of one run",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "infinite",
      garbageCollection: 100,
    },
    bench: {
      description: "Write latency by size and path, baseline and contention",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "infinite",
      garbageCollection: 50,
    },
    artifacts: {
      description: "Raw artifacts of a run, migration or bench (history, " +
        "fault log, document writes and reads, samples), named by its label",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "infinite",
      garbageCollection: 20,
    },
    migration: {
      description: "Outcome of one v2 to v3 migration under concurrent writes",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "infinite",
      garbageCollection: 50,
    },
  },
  methods: {
    bench: {
      description: "Clean write benchmark: one client by size (around the " +
        "8 KiB inline limit) via leader and follower, a no-op baseline, and " +
        "N clients on one behavior vs one behavior each; optional Jaeger spans",
      arguments: BenchArgs,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = BenchArgs.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const data = g.remote
          ? await remoteCall(g, "bench", args, "bench", args.label)
          : await benchImpl(g, args);
        await storeResult(context, g, "bench", args.label, data);
        context.logger?.info("bench", {
          label: args.label,
          writeErrors: data.writeErrors,
        });
        return {};
      },
    },
    migrate: {
      description: "E15: migrate a fresh v2 S3 datastore to v3 (rehearse, " +
        "cutover, finish) while writer checkouts append, then check no " +
        "acknowledged write was lost",
      arguments: MigrateArgs,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = MigrateArgs.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const data = g.remote
          ? await remoteCall(g, "migrate", args, "migration", args.label)
          : await migrateImpl(g, args);
        await storeResult(context, g, "migration", args.label, data);
        context.logger?.info("migration", {
          outcome: data.outcome,
          migrated: data.migrated,
        });
        return {};
      },
    },
    nodes: {
      description: "Read-only: readiness and leader/follower role per node",
      arguments: z.object({}),
      execute: async (_raw: Record<string, unknown>, context: ExecContext) => {
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const data = g.remote
          ? await remoteCall(g, "nodes", {}, "nodes", "nodes")
          : { nodes: await nodeStatus(g), timestamp: new Date().toISOString() };
        await context.writeResource("nodes", "nodes", data);
        context.logger?.info("serve nodes", { nodes: data.nodes });
        return {};
      },
    },
    setup: {
      description: "Create the member checkouts (idempotent) and probe each",
      arguments: SetupArgs,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = SetupArgs.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const data = g.remote
          ? await remoteCall(g, "setup", args, "members", "members")
          : {
            members: await setupImpl(g, args),
            timestamp: new Date().toISOString(),
          };
        await context.writeResource("members", "members", data);
        context.logger?.info("members ready", { members: data.members });
        return {};
      },
    },
    run: {
      description: "One test run: clients append and read through serve " +
        "while the nemesis injects faults; checked with Elle and the " +
        "acknowledged-write check. An invalid result is data, not a failure",
      arguments: RunArgs,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = RunArgs.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const data = g.remote
          ? await remoteCall(g, "run", args, "run", args.label)
          : await runImpl(g, args);
        await storeResult(context, g, "run", args.label, data);
        context.logger?.info("swamp harness run", {
          outcome: data.outcome,
          counts: data.counts,
        });
        return {};
      },
    },
  },
};
