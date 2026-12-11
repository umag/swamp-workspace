/**
 * Shared helpers for the `@magistr/jepsen/*` behaviors: process runner,
 * toolchain discovery (JDK 21+, Leiningen, Maelstrom, elle-cli), EDN → JSON
 * conversion through the elle-cli jar, and result summarisation.
 *
 * Every helper that starts a process takes a {@link CommandRunner} as its
 * first parameter, so tests can pass a scripted fake.
 *
 * @module
 */

import { z } from "npm:zod@4";

/** Result of one finished process. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  /** True when stdout or stderr was longer than `maxBytes` and only its tail kept. */
  truncated?: boolean;
}

/** Options for one process run. */
export interface RunOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  /** Characters of stdout and stderr to keep (the tail). Default OUTPUT_TAIL. */
  maxBytes?: number;
}

/** Starts a process and waits for it. Injected so tests can fake it. */
export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: RunOptions,
) => Promise<RunResult>;

/** Keep at most this many characters of process output (the tail). */
export const OUTPUT_TAIL = 200_000;

/** Return the last `n` characters of `s`. */
export function tail(s: string, n: number): string {
  return s.length > n ? s.slice(s.length - n) : s;
}

/** Real process runner on Deno.Command, with timeout and output cap. */
export const defaultRunner: CommandRunner = async (cmd, args, opts = {}) => {
  const ac = new AbortController();
  let timedOut = false;
  const timer = opts.timeoutMs
    ? setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, opts.timeoutMs)
    : undefined;
  try {
    const child = new Deno.Command(cmd, {
      args,
      cwd: opts.cwd,
      env: opts.env,
      stdin: opts.stdin === undefined ? "null" : "piped",
      stdout: "piped",
      stderr: "piped",
      signal: ac.signal,
    }).spawn();
    if (opts.stdin !== undefined) {
      const w = child.stdin.getWriter();
      await w.write(new TextEncoder().encode(opts.stdin));
      await w.close();
    }
    const out = await child.output();
    const dec = new TextDecoder();
    const max = opts.maxBytes ?? OUTPUT_TAIL;
    const stdout = dec.decode(out.stdout);
    const stderr = dec.decode(out.stderr);
    return {
      code: timedOut ? 124 : out.code,
      stdout: tail(stdout, max),
      stderr: tail(stderr, max),
      timedOut,
      truncated: stdout.length > max || stderr.length > max,
    };
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      return { code: 127, stdout: "", stderr: `${cmd}: not found` };
    }
    throw e;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

/** User home directory. */
export function userHome(): string {
  const h = Deno.env.get("HOME");
  if (!h) throw new Error("HOME is not set");
  return h;
}

/** Toolkit root: where downloads, suites and run stores live. */
export function toolkitHome(override?: string): string {
  return override && override.length > 0
    ? override
    : `${userHome()}/.jepsen-swamp`;
}

/** Default versions of the downloaded tools. */
export const DEFAULT_VERSIONS = {
  maelstrom: "0.2.4",
  elleCli: "0.1.11",
} as const;

/** Global arguments shared by every behavior that needs the toolchain. */
export const ToolGlobals = {
  home: z.string().optional().describe(
    "Toolkit root for downloads, suites and run stores. " +
      "Default: ~/.jepsen-swamp",
  ),
  javaHome: z.string().optional().describe(
    "JDK 21+ home to use. Default: discovered (JAVA_HOME, Homebrew " +
      "openjdk@21, /usr/lib/jvm, /usr/libexec/java_home, PATH)",
  ),
  maelstromVersion: z.string().regex(/^\d+\.\d+\.\d+$/).default(
    DEFAULT_VERSIONS.maelstrom,
  ).describe("Maelstrom release to use"),
  elleCliVersion: z.string().regex(/^\d+\.\d+\.\d+$/).default(
    DEFAULT_VERSIONS.elleCli,
  ).describe("elle-cli release to use (also converts EDN to JSON)"),
};

/** Parsed tool globals. */
export const ToolGlobalsSchema = z.object(ToolGlobals);
/** Parsed tool globals type. */
export type ToolGlobalsT = z.infer<typeof ToolGlobalsSchema>;

/**
 * Parse the major version out of `java -version` output.
 * `1.8.0_351` → 8, `21.0.2` → 21, `25` → 25.
 */
export function parseJavaMajor(out: string): number | null {
  const m = out.match(/version "([^"]+)"/);
  if (!m) return null;
  const parts = m[1].split(/[._+-]/);
  const first = Number(parts[0]);
  if (!Number.isFinite(first)) return null;
  if (first === 1 && parts.length > 1) {
    const second = Number(parts[1]);
    return Number.isFinite(second) ? second : null;
  }
  return first;
}

/** A located JDK. */
export interface JavaInfo {
  home: string;
  bin: string;
  major: number;
}

/** Minimum JDK major version: Jepsen 0.3.x and elle-cli need Java 21. */
export const MIN_JAVA = 21;

async function isFile(path: string): Promise<boolean> {
  try {
    return (await Deno.stat(path)).isFile;
  } catch {
    return false;
  }
}

async function listDir(path: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const e of Deno.readDir(path)) out.push(e.name);
  } catch {
    // missing directory: nothing to list
  }
  return out.sort();
}

/** Ask one `java` binary for its version. */
export async function probeJava(
  run: CommandRunner,
  home: string,
): Promise<JavaInfo | null> {
  const bin = `${home}/bin/java`;
  const r = await run(bin, ["-version"]);
  if (r.code !== 0) return null;
  const major = parseJavaMajor(`${r.stderr}\n${r.stdout}`);
  return major === null ? null : { home, bin, major };
}

/** Candidate JDK homes, most specific first. */
export async function javaCandidates(
  run: CommandRunner,
  override?: string,
  toolkit?: string,
): Promise<string[]> {
  if (override) return [override];
  const c: string[] = [];
  if (toolkit) c.push(`${toolkit}/env/lib/jvm`, `${toolkit}/env`);
  const envHome = Deno.env.get("JAVA_HOME");
  if (envHome) c.push(envHome);
  for (const prefix of ["/opt/homebrew", "/usr/local"]) {
    c.push(`${prefix}/opt/openjdk@21`, `${prefix}/opt/openjdk`);
  }
  const jh = await run("/usr/libexec/java_home", ["-v", `${MIN_JAVA}+`]);
  if (jh.code === 0 && jh.stdout.trim()) c.push(jh.stdout.trim());
  for (const name of (await listDir("/usr/lib/jvm")).reverse()) {
    c.push(`/usr/lib/jvm/${name}`);
  }
  const which = await run("/bin/sh", ["-c", "command -v java"]);
  if (which.code === 0 && which.stdout.trim()) {
    const real = await Deno.realPath(which.stdout.trim()).catch(() => null);
    if (real) c.push(real.replace(/\/bin\/java$/, ""));
  }
  return [...new Set(c)];
}

/** Find the first JDK with major >= {@link MIN_JAVA}. */
export async function resolveJava(
  run: CommandRunner,
  override?: string,
  toolkit?: string,
): Promise<{ found: JavaInfo | null; rejected: JavaInfo[] }> {
  const rejected: JavaInfo[] = [];
  for (const home of await javaCandidates(run, override, toolkit)) {
    const info = await probeJava(run, home);
    if (!info) continue;
    if (info.major >= MIN_JAVA) return { found: info, rejected };
    rejected.push(info);
  }
  return { found: null, rejected };
}

/** Paths of the downloaded tools under the toolkit root. */
export function toolPaths(home: string, g: ToolGlobalsT) {
  return {
    bin: `${home}/bin`,
    lein: `${home}/bin/lein`,
    maelstromDir: `${home}/maelstrom/${g.maelstromVersion}`,
    maelstromJar:
      `${home}/maelstrom/${g.maelstromVersion}/maelstrom/lib/maelstrom.jar`,
    elleCliDir: `${home}/elle-cli/${g.elleCliVersion}`,
    suites: `${home}/suites`,
    maelstromRuns: `${home}/maelstrom-runs`,
    checks: `${home}/checks`,
    keys: `${home}/keys`,
    env: `${home}/env`,
    envBin: `${home}/env/bin`,
    micromamba: `${home}/bin/micromamba`,
    mambaRoot: `${home}/mamba`,
  };
}

/** Find the elle-cli standalone jar inside its unpacked release. */
export async function findElleJar(dir: string): Promise<string | null> {
  const stack = [dir];
  const jars: string[] = [];
  while (stack.length > 0) {
    const d = stack.pop()!;
    try {
      for await (const e of Deno.readDir(d)) {
        const p = `${d}/${e.name}`;
        if (e.isDirectory) stack.push(p);
        else if (e.isFile && e.name.endsWith(".jar")) jars.push(p);
      }
    } catch {
      // unreadable or missing directory
    }
  }
  jars.sort();
  return jars.find((j) => j.includes("standalone")) ?? jars[0] ?? null;
}

/** Locate the Leiningen script: toolkit bin first, then PATH. */
export async function findLein(
  run: CommandRunner,
  home: string,
  g: ToolGlobalsT,
): Promise<string | null> {
  const local = toolPaths(home, g).lein;
  if (await isFile(local)) return local;
  const r = await run("/bin/sh", ["-c", "command -v lein"]);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/** Environment for JVM tools: JDK and toolkit bin first on PATH. */
export function javaEnv(java: JavaInfo, home: string): Record<string, string> {
  const path = Deno.env.get("PATH") ?? "/usr/bin:/bin";
  return {
    PATH: `${java.home}/bin:${home}/env/bin:${home}/bin:${path}`,
    JAVA_HOME: java.home,
    JAVA_CMD: java.bin,
    LEIN_JAVA_CMD: java.bin,
    HOME: userHome(),
  };
}

/** Everything a JVM-backed method needs, or a named error. */
export interface Toolchain {
  home: string;
  java: JavaInfo;
  env: Record<string, string>;
  paths: ReturnType<typeof toolPaths>;
}

/** Resolve the JDK or fail with the fix in the message. */
export async function requireToolchain(
  run: CommandRunner,
  g: ToolGlobalsT,
): Promise<Toolchain> {
  const home = toolkitHome(g.home);
  const { found, rejected } = await resolveJava(run, g.javaHome, home);
  if (!found) {
    const seen = rejected.map((j) => `${j.home} (Java ${j.major})`).join(
      ", ",
    );
    throw new Error(
      `JDK ${MIN_JAVA}+ not found${seen ? `; too old: ${seen}` : ""}. ` +
        "Run the toolchain behavior's install method, or set javaHome.",
    );
  }
  return {
    home,
    java: found,
    env: javaEnv(found, home),
    paths: toolPaths(home, g),
  };
}

/** Fail with a named error when a downloaded file is missing. */
export async function requireFile(path: string, what: string): Promise<void> {
  if (!(await isFile(path))) {
    throw new Error(
      `${what} not found at ${path}. Run the toolchain behavior's install ` +
        "method first.",
    );
  }
}

/** True when `path` is an existing regular file. */
export { isFile };

/**
 * Clojure program that reads one EDN value and writes it as JSON.
 * Keywords become strings without the colon, sets and lists become arrays,
 * non-string map keys are printed, tagged literals become
 * `{"#tag": ..., "value": ...}`, and other JVM objects become strings.
 */
export function edn2jsonProgram(inPath: string, outPath: string): string {
  const q = (s: string) => JSON.stringify(s);
  return `
(require '[clojure.edn :as edn] '[clojure.data.json :as json] '[clojure.java.io :as io])
(defn kname [k] (if (namespace k) (str (namespace k) "/" (name k)) (name k)))
(defn norm [x]
  (cond
    (map? x) (into {} (map (fn [[k v]] [(cond (keyword? k) (kname k) (string? k) k :else (pr-str k)) (norm v)]) x))
    (or (vector? x) (seq? x) (set? x)) (mapv norm x)
    (keyword? x) (kname x)
    (symbol? x) (str x)
    (instance? clojure.lang.TaggedLiteral x) {"#tag" (str (:tag x)) "value" (norm (:form x))}
    (or (string? x) (boolean? x) (nil? x)) x
    (and (number? x) (or (Double/isNaN (double x)) (Double/isInfinite (double x)))) (str x)
    (or (integer? x) (instance? Double x) (instance? Float x)) x
    (number? x) (double x)
    :else (str x)))
(with-open [r (java.io.PushbackReader. (io/reader ${q(inPath)}))]
  (spit ${
    q(outPath)
  } (json/write-str (norm (edn/read {:default tagged-literal :eof nil} r)))))
`;
}

/** Convert one EDN file to a parsed JSON value with the elle-cli jar. */
export async function ednFileToJson(
  run: CommandRunner,
  tc: Toolchain,
  elleJar: string,
  ednPath: string,
): Promise<unknown> {
  const out = await Deno.makeTempFile({ suffix: ".json" });
  try {
    const r = await run(tc.java.bin, [
      "-cp",
      elleJar,
      "clojure.main",
      "-e",
      edn2jsonProgram(ednPath, out),
    ], { env: tc.env, timeoutMs: 10 * 60_000 });
    if (r.code !== 0) {
      throw new Error(
        `EDN → JSON conversion of ${ednPath} failed (exit ${r.code}): ` +
          tail(r.stderr, 2000),
      );
    }
    return JSON.parse(await Deno.readTextFile(out));
  } finally {
    await Deno.remove(out).catch(() => {});
  }
}

/** Validity as Jepsen reports it. */
export type Validity = true | false | "unknown";

/** Normalise a `:valid?` value. */
export function validity(v: unknown): Validity {
  if (v === true) return true;
  if (v === false) return false;
  return "unknown";
}

/** Compact view of a Jepsen/Maelstrom/elle-cli result map. */
export interface ResultSummary {
  valid: Validity;
  checkers: Record<string, Validity>;
  anomalyTypes: string[];
  notValidAt: string[];
}

/**
 * Summarise a results map: top-level validity, validity of each nested
 * checker (dotted path), every reported anomaly type, and the paths of
 * checkers that were not valid.
 */
export function summarizeResults(results: unknown): ResultSummary {
  const checkers: Record<string, Validity> = {};
  const anomalies = new Set<string>();
  const notValidAt: string[] = [];
  const walk = (node: unknown, path: string, depth: number) => {
    if (depth > 8 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) return;
    const obj = node as Record<string, unknown>;
    if (path && "valid?" in obj) {
      const v = validity(obj["valid?"]);
      checkers[path] = v;
      if (v !== true) notValidAt.push(path);
    }
    for (const key of ["anomaly-types", "anomaly_types"]) {
      const at = obj[key];
      if (Array.isArray(at)) {
        for (const a of at) if (typeof a === "string") anomalies.add(a);
      }
    }
    const an = obj["anomalies"];
    if (an && typeof an === "object" && !Array.isArray(an)) {
      for (const k of Object.keys(an)) anomalies.add(k);
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === "anomalies" || k === "history") continue;
      walk(v, path ? `${path}.${k}` : k, depth + 1);
    }
  };
  walk(results, "", 0);
  const top = results && typeof results === "object" && !Array.isArray(results)
    ? (results as Record<string, unknown>)["valid?"]
    : undefined;
  return {
    valid: validity(top),
    checkers,
    anomalyTypes: [...anomalies].sort(),
    notValidAt,
  };
}

/** Map a Jepsen CLI exit code to an outcome. */
export function outcomeFromExit(
  code: number,
): "valid" | "invalid" | "unknown" | "crashed" {
  if (code === 0) return "valid";
  if (code === 1) return "invalid";
  if (code === 2) return "unknown";
  return "crashed";
}

/** Outcome from a parsed validity (preferred over the exit code). */
export function outcomeFromValidity(
  v: Validity,
): "valid" | "invalid" | "unknown" {
  return v === true ? "valid" : v === false ? "invalid" : "unknown";
}

/** Serialised JSON larger than this is not stored inline in swamp data. */
export const INLINE_RESULTS_LIMIT = 512 * 1024;

/** Keep `value` inline only when its JSON is small enough. */
export function inlineIfSmall(value: unknown): unknown | null {
  const s = JSON.stringify(value);
  return s !== undefined && s.length <= INLINE_RESULTS_LIMIT ? value : null;
}

/** Resolve `store/latest` (a symlink) under `root`, if it exists. */
export async function latestStoreDir(root: string): Promise<string | null> {
  try {
    return await Deno.realPath(`${root}/store/latest`);
  } catch {
    return null;
  }
}

/** Last modification time of a path in ms, or 0. */
export async function mtimeMs(path: string): Promise<number> {
  try {
    return (await Deno.stat(path)).mtime?.getTime() ?? 0;
  } catch {
    return 0;
  }
}

/** One test run directory in a Jepsen store: store/<test>/<timestamp>. */
export interface StoreRun {
  test: string;
  timestamp: string;
  path: string;
}

/** List store runs, newest first (timestamps sort lexically). */
export async function listStoreRuns(root: string): Promise<StoreRun[]> {
  const runs: StoreRun[] = [];
  const store = `${root}/store`;
  for (const test of await listDir(store)) {
    if (test === "latest" || test === "current" || test.startsWith(".")) {
      continue;
    }
    const tdir = `${store}/${test}`;
    try {
      if (!(await Deno.lstat(tdir)).isDirectory) continue;
    } catch {
      continue;
    }
    for (const ts of await listDir(tdir)) {
      if (ts === "latest" || ts.startsWith(".")) continue;
      const p = `${tdir}/${ts}`;
      try {
        if ((await Deno.lstat(p)).isDirectory) {
          runs.push({ test, timestamp: ts, path: p });
        }
      } catch {
        // vanished while listing
      }
    }
  }
  return runs.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** Render `--key value` flags from an options record (booleans as bare flags). */
export function optionFlags(
  options: Record<string, string | number | boolean>,
): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(options)) {
    if (v === false) continue;
    out.push(`--${k}`);
    if (v !== true) out.push(String(v));
  }
  return out;
}

/** Option keys accepted in `options` records: CLI-flag shaped. */
export const OptionKey = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** Options record for extra CLI flags, rejecting `__proto__`. */
export const OptionsSchema = z.preprocess(
  (v, ctx) => {
    if (v && typeof v === "object" && Object.hasOwn(v, "__proto__")) {
      ctx.addIssue({ code: "custom", message: "invalid option key" });
    }
    return v;
  },
  z.record(OptionKey, z.union([z.string(), z.number(), z.boolean()])),
);

/** Data names must not collide with swamp's reserved `latest`. */
/** Data names a label may not take: swamp's own, and every fixed record name here. */
export const RESERVED_LABELS = new Set([
  "latest",
  "nodes",
  "members",
  "runs",
  "suite",
  "toolchain",
  "cluster",
  "preflight",
]);

/** Data names for results: safe characters, no reserved name, no `-artifacts` suffix. */
export const LabelSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,52}$/)
  .refine((s) => !RESERVED_LABELS.has(s), "this name is reserved")
  .refine(
    (s) => !s.endsWith("-artifacts"),
    "`-artifacts` names the raw artifacts of a result",
  );

/** Minimal method context used by every behavior here. */
export interface ExecContext {
  globalArgs: Record<string, unknown>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void };
}

/** First exception or assertion line in process output, for error messages. */
export function firstError(text: string): string | null {
  const m = text.match(
    /^.*(?:Exception|Error|Assert failed)[^\n]*:[^\n]*$/m,
  );
  return m ? m[0].trim().slice(0, 1000) : null;
}
