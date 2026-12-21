/**
 * `@magistr/sbom` — SBOM + vulnerability scan (SCA). A full, recursive
 * software bill of materials for a container image, a directory, a git
 * repository, a registry package or a live Debian/Ubuntu host, plus a
 * separate vulnerability report (VDR) for every component.
 *
 * - `tools` — download (pinned, checksum-verified) syft and grype, report
 *             their versions and the grype database status.
 * - `scan`  — build the dependency graph of each target and close it:
 *   1. catalog the target (syft for images, dirs and repos; `dpkg-query`
 *      over SSH for hosts; deps.dev for registry packages);
 *   2. gap fill: every language package without dependency edges is looked
 *      up — deps.dev for npm/PyPI/Cargo/Maven/NuGet, the module's go.mod on
 *      the Go proxy for Go — and linked to the version present in the target,
 *      recursively until the tree is closed;
 *   3. scan the merged graph with grype and attach the matches to nodes;
 *   4. record a summary resource, the SBOM (CycloneDX 1.6, present
 *      components only, no vulnerability data), the VDR (full graph with
 *      vulnerabilities) and a text tree.
 *
 * Scanners run as native binaries downloaded into `toolsDir`, so the same
 * method works on a workstation and inside `swamp serve`.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  addNode,
  attachGrype,
  attachOrphans,
  DEPS_DEV_SYSTEM,
  DPKG_FORMAT,
  fetchDepsDev,
  type Fetcher,
  fromCycloneDx,
  gapFill,
  type GapFillResult,
  type Graph,
  type GraphNode,
  ingestDpkg,
  ingestSyft,
  kernelReleaseOf,
  makePurl,
  maxDepth,
  newGraph,
  parseAptInstalled,
  parseDpkgQuery,
  parseOsRelease,
  presentOnly,
  renderTree,
  severityRank,
  toCycloneDx,
  unameRelease,
} from "./sbom_graph.ts";
import {
  BUCKETS,
  buildSnapshot,
  diffSnapshots,
  fetchGoOs,
  type Finding,
  groupActions,
  type ModuleFacts,
  moduleName,
  type Snapshot,
  triage,
} from "./sbom_triage.ts";

const HOME = Deno.env.get("HOME") ?? "/tmp";

const GlobalArgsSchema = z.object({
  toolsDir: z.string().default(`${HOME}/.cache/swamp-sbom`).describe(
    "Directory for the downloaded syft and grype binaries",
  ),
  grypeDbDir: z.string().optional().describe(
    "grype vulnerability database cache (~4 GB); default <toolsDir>/grype-db",
  ),
  syftVersion: z.string().default("1.58.0").describe("syft release to use"),
  grypeVersion: z.string().default("0.124.0").describe("grype release to use"),
  syftBinary: z.string().optional().describe(
    "Use this syft executable instead of downloading one",
  ),
  grypeBinary: z.string().optional().describe(
    "Use this grype executable instead of downloading one",
  ),
  depsDevUrl: z.string().default("https://api.deps.dev").describe(
    "deps.dev API base URL",
  ),
  goProxy: z.string().default("https://proxy.golang.org").describe(
    "Go module proxy used to read go.mod files",
  ),
  sshIdentityFile: z.string().optional().describe(
    "SSH private key for ssh:// targets (default: ssh's own config)",
  ),
  concurrency: z.number().int().min(1).max(32).default(8).describe(
    "Parallel deps.dev / Go proxy lookups",
  ),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

interface ExecContext {
  globalArgs: Record<string, unknown>;
  signal?: AbortSignal;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  createFileWriter: (
    spec: string,
    name: string,
  ) => { writeText: (text: string) => Promise<{ name: string }> };
  logger?: { info: (msg: string, meta?: Record<string, unknown>) => void };
  readResource?: (
    name: string,
    version?: number,
  ) => Promise<Record<string, unknown> | null>;
  modelType?: string;
  modelId?: string;
  dataRepository?: {
    findByName: (
      type: string,
      modelId: string,
      name: string,
      version?: number,
    ) => Promise<{ version: number } | null>;
    getContent?: (
      type: string,
      modelId: string,
      name: string,
      version?: number,
    ) => Promise<Uint8Array | null>;
  };
}

// ---------------------------------------------------------------------------
// Process runner (injectable)
// ---------------------------------------------------------------------------

/** Result of one subprocess. */
export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Options for one subprocess. */
export interface RunOptions {
  env?: Record<string, string>;
  cwd?: string;
  signal?: AbortSignal;
}

/** Run a program with argv (never a shell). */
export type CommandRunner = (
  cmd: string,
  args: string[],
  opts?: RunOptions,
) => Promise<RunResult>;

/** The real runner: `Deno.Command`, stdout/stderr captured. */
export const defaultRunner: CommandRunner = async (cmd, args, opts = {}) => {
  let out;
  try {
    out = await new Deno.Command(cmd, {
      args,
      env: opts.env,
      cwd: opts.cwd,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
      signal: opts.signal,
    }).output();
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      throw new Error(`${cmd} not found on PATH`);
    }
    throw e;
  }
  const dec = new TextDecoder();
  return {
    code: out.code,
    stdout: dec.decode(out.stdout),
    stderr: dec.decode(out.stderr).trim(),
  };
};

/** Real fetcher. */
export const defaultFetcher: Fetcher = (url, init) =>
  fetch(url, { signal: init?.signal });

/** Injected dependencies of the method implementations. */
export interface Deps {
  run: CommandRunner;
  fetcher: Fetcher;
  /** Download a URL to a file (binary). */
  download: (url: string, path: string, signal?: AbortSignal) => Promise<void>;
}

const defaultDeps: Deps = {
  run: defaultRunner,
  fetcher: defaultFetcher,
  download: async (url, path, signal) => {
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error(`download ${url} failed: HTTP ${r.status}`);
    await Deno.writeFile(path, new Uint8Array(await r.arrayBuffer()));
  },
};

async function must(
  deps: Deps,
  cmd: string,
  args: string[],
  opts: RunOptions = {},
): Promise<string> {
  const r = await deps.run(cmd, args, opts);
  if (r.code !== 0) {
    throw new Error(
      `${cmd} ${args[0] ?? ""} failed (exit ${r.code}): ${
        (r.stderr || r.stdout).slice(-1500)
      }`,
    );
  }
  return r.stdout;
}

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Tools: pinned, checksum-verified syft / grype
// ---------------------------------------------------------------------------

/** Release asset name of an anchore tool for this OS/arch. */
export function assetName(
  tool: string,
  version: string,
  os: string,
  arch: string,
): string {
  const o = os === "darwin" ? "darwin" : os === "linux" ? "linux" : "";
  const a = arch === "x86_64" ? "amd64" : arch === "aarch64" ? "arm64" : "";
  if (!o || !a) throw new Error(`unsupported platform ${os}/${arch}`);
  return `${tool}_${version}_${o}_${a}.tar.gz`;
}

/** sha256 of `asset` from a goreleaser checksums.txt, or undefined. */
export function checksumFor(text: string, asset: string): string | undefined {
  for (const line of text.split("\n")) {
    const [sum, file] = line.trim().split(/\s+/);
    if (file === asset) return sum.toLowerCase();
  }
  return undefined;
}

async function sha256File(path: string): Promise<string> {
  const buf = await Deno.readFile(path);
  const d = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Path of a ready-to-run tool binary, downloading it on first use. */
export async function ensureTool(
  deps: Deps,
  g: GlobalArgs,
  tool: "syft" | "grype",
  signal?: AbortSignal,
): Promise<string> {
  const override = tool === "syft" ? g.syftBinary : g.grypeBinary;
  if (override) return override;
  const version = tool === "syft" ? g.syftVersion : g.grypeVersion;
  const dir = `${g.toolsDir}/${tool}-${version}`;
  const bin = `${dir}/${tool}`;
  if (await exists(bin)) return bin;
  await Deno.mkdir(dir, { recursive: true });
  const asset = assetName(tool, version, Deno.build.os, Deno.build.arch);
  const base =
    `https://github.com/anchore/${tool}/releases/download/v${version}`;
  const sums = await deps.fetcher(`${base}/${tool}_${version}_checksums.txt`, {
    signal,
  });
  if (!sums.ok) {
    throw new Error(`${tool} ${version}: checksums.txt HTTP ${sums.status}`);
  }
  const want = checksumFor(await sums.text(), asset);
  if (!want) throw new Error(`${tool} ${version}: no checksum for ${asset}`);
  const tgz = `${dir}/${asset}`;
  await deps.download(`${base}/${asset}`, tgz, signal);
  const got = await sha256File(tgz);
  if (got !== want) {
    await Deno.remove(tgz).catch(() => {});
    throw new Error(
      `${tool} ${version}: checksum mismatch (want ${want}, got ${got})`,
    );
  }
  await must(deps, "tar", ["-xzf", tgz, "-C", dir, tool]);
  await Deno.remove(tgz).catch(() => {});
  await Deno.chmod(bin, 0o755);
  return bin;
}

function toolEnv(g: GlobalArgs): Record<string, string> {
  return {
    SYFT_CHECK_FOR_APP_UPDATE: "false",
    GRYPE_CHECK_FOR_APP_UPDATE: "false",
    GRYPE_DB_CACHE_DIR: g.grypeDbDir ?? `${g.toolsDir}/grype-db`,
  };
}

// ---------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------

/** A parsed scan target. */
export type Target =
  | { kind: "image"; ref: string; raw: string }
  | { kind: "path"; path: string; raw: string }
  | { kind: "repo"; url: string; ref?: string; raw: string }
  | {
    kind: "package";
    ecosystem: string;
    name: string;
    version: string;
    raw: string;
  }
  | { kind: "host"; host: string; user?: string; port?: number; raw: string }
  | {
    kind: "container";
    host: string;
    user?: string;
    port?: number;
    container: string;
    raw: string;
  };

/** What a timeline groups scans by, and the version each scan saw. */
export interface Asset {
  name: string;
  version: string;
  /** "running" when read from a live container or host, else "artifact". */
  observed: "running" | "artifact";
}

/**
 * Image repository of an image reference, normalised the way Docker resolves
 * it: scheme prefixes, tag and digest dropped; `docker.io/library/` and
 * `docker.io/` removed. `traefik:v3.6` → `traefik`, `ghcr.io/o/a@sha256:…` →
 * `ghcr.io/o/a`.
 */
/**
 * Repository of an image reference. `schemes` strips a syft source scheme
 * (`registry:`, `docker:` …); turn it off for a reference docker itself
 * reports, where `registry:2.8.2` is the Docker Hub image "registry".
 */
export function imageRepository(ref: string, schemes = true): string {
  let r = schemes
    ? ref.replace(/^(registry|docker|podman|oci-archive|docker-archive):/, "")
    : ref;
  r = r.split("@")[0];
  const slash = r.lastIndexOf("/");
  const colon = r.lastIndexOf(":");
  if (colon > slash) r = r.slice(0, colon);
  r = r.replace(/^(index\.)?docker\.io\//, "").replace(/^library\//, "");
  return r.toLowerCase();
}

/** Tag of an image reference, else a short digest, else "". */
export function imageVersion(ref: string, schemes = true): string {
  const r = schemes ? ref.replace(/^(registry|docker|podman):/, "") : ref;
  const [name, digest] = r.split("@");
  const slash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  if (colon > slash) return name.slice(colon + 1);
  return digest ? digest.replace(/^sha256:/, "").slice(0, 12) : "";
}

/** The asset a scan belongs to and the version it saw, for every target kind. */
export function assetOf(
  t: Target,
  root: { name: string; version: string },
  extra: { runningKernel?: string; imageRef?: string; version?: string } = {},
): Asset {
  switch (t.kind) {
    case "image":
      return {
        name: imageRepository(t.ref),
        version: imageVersion(t.ref) || root.version,
        observed: "artifact",
      };
    case "container": {
      const ref = extra.imageRef ?? "";
      return {
        name: imageRepository(ref, false) || t.container,
        version: extra.version || root.version || imageVersion(ref, false),
        observed: "running",
      };
    }
    case "host":
      return {
        name: t.host,
        version: [root.version, extra.runningKernel].filter(Boolean).join(
          " · ",
        ),
        observed: "running",
      };
    case "package":
      return {
        name: `${t.ecosystem}/${t.name}`,
        version: t.version,
        observed: "artifact",
      };
    case "repo":
      return { name: t.url, version: root.version, observed: "artifact" };
    case "path":
      return { name: t.path, version: root.version, observed: "artifact" };
  }
}

const PURL_ECOSYSTEM: Record<string, string> = {
  npm: "npm",
  pypi: "pypi",
  cargo: "cargo",
  maven: "maven",
  nuget: "nuget",
  golang: "golang",
};

/**
 * Parse a target string:
 * - `pkg:npm/express@4.21.2` (purl) — registry package
 * - `ssh://user@host:22` — live Debian/Ubuntu host
 * - `git+https://…`, `https://….git`, `git@…` (optional `#ref`) — git repo
 * - `/abs`, `./rel`, `~/…`, `dir:…` — local directory or file
 * - `image:<ref>`, `docker:<ref>`, `registry:<ref>` or a bare image ref
 */
export function parseTarget(raw: string): Target {
  const t = raw.trim();
  if (t === "") throw new Error("empty target");
  if (t.startsWith("pkg:")) {
    const m = /^pkg:([a-z0-9.+-]+)\/(.+)@([^?#]+)/i.exec(t);
    if (!m) throw new Error(`purl needs a version: ${t}`);
    const eco = PURL_ECOSYSTEM[m[1].toLowerCase()];
    if (!eco) {
      throw new Error(
        `package ecosystem ${
          m[1]
        } unsupported (npm, pypi, cargo, maven, nuget, golang)`,
      );
    }
    let name = decodeURIComponent(m[2]);
    if (eco === "maven") name = name.replace("/", ":");
    return {
      kind: "package",
      ecosystem: eco,
      name,
      version: decodeURIComponent(m[3]),
      raw: t,
    };
  }
  if (t.startsWith("container+ssh://")) {
    const u = new URL(t.replace(/^container\+/, ""));
    const container = decodeURIComponent(u.pathname.replace(/^\//, ""));
    if (!u.hostname || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) {
      throw new Error(
        `container target is container+ssh://[user@]host[:port]/<container>: ${t}`,
      );
    }
    return {
      kind: "container",
      host: u.hostname,
      user: u.username || undefined,
      port: u.port ? Number(u.port) : undefined,
      container,
      raw: t,
    };
  }
  if (t.startsWith("ssh://")) {
    const u = new URL(t);
    if (!u.hostname) throw new Error(`ssh target needs a host: ${t}`);
    return {
      kind: "host",
      host: u.hostname,
      user: u.username || undefined,
      port: u.port ? Number(u.port) : undefined,
      raw: t,
    };
  }
  const repoish = t.startsWith("git+") || t.startsWith("git@") ||
    /^https?:\/\/.+\.git(#.*)?$/.test(t);
  if (repoish) {
    const [url, ref] = t.replace(/^git\+/, "").split("#");
    return { kind: "repo", url, ref: ref || undefined, raw: t };
  }
  if (t.startsWith("dir:")) return { kind: "path", path: t.slice(4), raw: t };
  if (/^(\/|\.\/|\.\.\/|~\/)/.test(t)) {
    const path = t.startsWith("~/") ? `${HOME}/${t.slice(2)}` : t;
    return { kind: "path", path, raw: t };
  }
  const m = /^(image|docker|registry):(.+)$/.exec(t);
  if (m) {
    return {
      kind: "image",
      ref: m[1] === "image" ? m[2] : `${m[1]}:${m[2]}`,
      raw: t,
    };
  }
  if (/\s/.test(t)) throw new Error(`not a target: ${t}`);
  return { kind: "image", ref: t, raw: t };
}

/** Stable data name for a target: a slug plus a short hash. */
export async function targetKey(raw: string): Promise<string> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw.trim()),
  );
  const h = [...new Uint8Array(d)].slice(0, 4).map((b) =>
    b.toString(16).padStart(2, "0")
  ).join("");
  const slug = raw.trim().toLowerCase().replace(/^[a-z+]+:\/\//, "")
    .replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return `${slug || "target"}-${h}`;
}

function rootNode(name: string, version: string, type: GraphNode["type"]) {
  return {
    ref: `target:${name}`,
    name,
    version,
    ecosystem: "target",
    type,
    origin: "target" as const,
    present: true,
    licenses: [],
    properties: {},
    vulns: [],
  };
}

interface Catalog {
  graph: Graph;
  distro?: { id: string; versionID: string; name: string };
  goAddMissing: boolean;
  /** Facts read from a live host (ssh targets only). */
  host?: HostFacts;
  /** The catalog is already a closed graph (deps.dev package mode). */
  complete?: boolean;
  /** Full kernel-module facts (ssh targets only), for triage. */
  modules?: ModuleFacts;
  /** Image reference a scanned container runs. */
  imageRef?: string;
  /** What decides a graph rebuild (container image digest or id). */
  fingerprint?: string;
  /** The graph came from the previous scan (fingerprint unchanged). */
  reused?: boolean;
  /** Where a scanned container runs (container targets only). */
  placement?: Placement;
  /** Software version a scanned container runs (see containerVersion). */
  version?: string;
}

async function syftCatalog(
  deps: Deps,
  g: GlobalArgs,
  source: string,
  root: GraphNode,
  platform: string | null | undefined,
  signal?: AbortSignal,
): Promise<Catalog> {
  const syft = await ensureTool(deps, g, "syft", signal);
  const args = ["scan", source, "-o", "syft-json", "-q"];
  if (platform) args.push("--platform", platform);
  const out = await must(deps, syft, args, { env: toolEnv(g), signal });
  const graph = newGraph(root);
  const facts = ingestSyft(graph, JSON.parse(out));
  if (facts.sourceVersion && root.version === "") {
    root.version = facts.sourceVersion;
  }
  return { graph, distro: facts.distro, goAddMissing: false };
}

/** Facts read from a live host, never inferred. */
export interface HostFacts {
  /** `uname -r` of the running kernel. */
  runningKernel: string;
  /** `uname -v` (build string) of the running kernel. */
  kernelBuild: string;
  /** Kernel releases with installed packages, and whether each is running. */
  kernels: Array<{ release: string; running: boolean; packages: string[] }>;
  /** Installed packages no configured repository offers (`apt list` "local"). */
  obsolete: string[];
  /** Installed packages a repository offers a newer version of. */
  upgradable: Array<{ name: string; installed: string; candidate: string }>;
  /** Kernel modules of the running kernel (`/proc/modules`, modprobe config). */
  modules: {
    loaded: string[];
    disabled: string[];
    builtinCount: number;
    availableCount: number;
  };
}

const SEP = "---SWAMP-SBOM---";

/**
 * Remote script parts that read kernel-module facts, each separated by SEP:
 * loaded (/proc/modules); disabled (modprobe `blacklist`, `install <m>
 * /bin/false|true`, kernel `module_blacklist=`); built-in (modules.builtin);
 * available (modules.dep). Every part tolerates a missing file.
 */
const MODULE_PARTS = [
  `echo ${SEP}`,
  "(cut -d' ' -f1 /proc/modules 2>/dev/null || true)",
  `echo ${SEP}`,
  `((modprobe --showconfig 2>/dev/null | awk '$1=="blacklist"{print $2} $1=="install" && $3 ~ /^(\\/usr)?\\/bin\\/(false|true)$/ {print $2}'; tr ' ' '\\n' < /proc/cmdline | sed -n 's/^module_blacklist=//p' | tr ',' '\\n') || true)`,
  `echo ${SEP}`,
  "(sed 's#.*/##; s/[.]ko.*$//' /lib/modules/$(uname -r)/modules.builtin 2>/dev/null || true)",
  `echo ${SEP}`,
  "(sed 's#:.*##; s#.*/##; s/[.]ko.*$//' /lib/modules/$(uname -r)/modules.dep 2>/dev/null || true)",
];

/** Parse one SEP-delimited list of module names (normalised, unique, sorted). */
export function moduleList(s: string): string[] {
  return [...new Set(s.split("\n").map(moduleName).filter((x) => x !== ""))]
    .sort();
}

async function hostCatalog(
  deps: Deps,
  g: GlobalArgs,
  t: Extract<Target, { kind: "host" }>,
  signal?: AbortSignal,
): Promise<Catalog> {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
  if (g.sshIdentityFile) args.push("-i", g.sshIdentityFile);
  if (t.port) args.push("-p", String(t.port));
  args.push(t.user ? `${t.user}@${t.host}` : t.host);
  args.push(
    [
      "uname -r",
      "uname -v",
      `echo ${SEP}`,
      "cat /etc/os-release",
      `echo ${SEP}`,
      `dpkg-query -W -f='${DPKG_FORMAT}'`,
      `echo ${SEP}`,
      "(apt list --installed 2>/dev/null || true)",
      ...MODULE_PARTS,
    ].join(" && "),
  );
  const out = await must(deps, "ssh", args, { signal });
  const parts = out.split(`${SEP}\n`);
  if (parts.length < 3) {
    throw new Error(`${t.host}: no dpkg-query output (not Debian/Ubuntu?)`);
  }
  const [
    unamePart,
    osPart,
    dpkgPart,
    aptPart = "",
    loadedPart = "",
    disabledPart = "",
    builtinPart = "",
    availablePart = "",
  ] = parts;
  const modules: ModuleFacts = {
    loaded: moduleList(loadedPart),
    disabled: moduleList(disabledPart),
    builtin: moduleList(builtinPart),
    available: moduleList(availablePart),
  };
  const [runningKernel = "", kernelBuild = ""] = unamePart.split("\n");
  const running = unameRelease(runningKernel);
  const os = parseOsRelease(osPart);
  const id = (os.ID ?? "debian").toLowerCase();
  const ver = os.VERSION_ID ?? "";
  const graph = newGraph(
    rootNode(t.host, os.PRETTY_NAME ?? ver, "operating-system"),
  );
  const root = graph.nodes.get(graph.root)!;
  root.properties["host:runningKernel"] = runningKernel.trim();
  ingestDpkg(graph, parseDpkgQuery(dpkgPart), id, ver);

  const apt = parseAptInstalled(aptPart);
  const kernels = new Map<string, string[]>();
  const obsolete: string[] = [];
  const upgradable: HostFacts["upgradable"] = [];
  for (const n of graph.nodes.values()) {
    if (n.ref === graph.root) continue;
    const fact = apt.get(n.name);
    if (fact) {
      n.properties["deb:aptOrigin"] = fact.local ? "local" : "repository";
      if (fact.local) obsolete.push(`${n.name}@${n.version}`);
      if (fact.candidate) {
        n.properties["deb:candidate"] = fact.candidate;
        upgradable.push({
          name: n.name,
          installed: n.version,
          candidate: fact.candidate,
        });
      }
    }
    const rel = kernelReleaseOf(
      n.name,
      n.version,
      n.properties["deb:source"] ?? "",
    );
    if (rel) {
      n.properties["kernel:release"] = rel;
      n.properties["kernel:running"] = String(rel === running);
      const list = kernels.get(rel) ?? [];
      list.push(`${n.name}@${n.version}`);
      kernels.set(rel, list);
    }
  }
  return {
    graph,
    distro: { id, versionID: ver, name: os.PRETTY_NAME ?? id },
    goAddMissing: false,
    host: {
      runningKernel: runningKernel.trim(),
      kernelBuild: kernelBuild.trim(),
      kernels: [...kernels.entries()]
        .map(([release, packages]) => ({
          release,
          running: release === running,
          packages: packages.sort(),
        }))
        .sort((a, b) => a.release.localeCompare(b.release)),
      obsolete: obsolete.sort(),
      upgradable: upgradable.sort((a, b) => a.name.localeCompare(b.name)),
      modules: {
        loaded: modules.loaded,
        disabled: modules.disabled,
        builtinCount: modules.builtin.length,
        availableCount: modules.available.length,
      },
    },
    modules,
  };
}

async function packageCatalog(
  deps: Deps,
  g: GlobalArgs,
  t: Extract<Target, { kind: "package" }>,
  signal?: AbortSignal,
): Promise<Catalog> {
  const purlOf = (name: string, version: string) => {
    if (t.ecosystem === "maven") {
      const [grp, art] = name.split(":");
      return makePurl("maven", grp, art ?? name, version);
    }
    if (t.ecosystem === "npm" && name.startsWith("@")) {
      const [scope, pkg] = name.split("/");
      return makePurl("npm", scope, pkg, version);
    }
    return makePurl(t.ecosystem, undefined, name, version);
  };
  const node = (name: string, version: string, origin: GraphNode["origin"]) => {
    const purl = purlOf(name, version);
    return {
      ref: purl,
      name,
      version,
      ecosystem: t.ecosystem,
      purl,
      type: "library" as const,
      origin,
      present: true,
      licenses: [],
      properties: {},
      vulns: [],
    };
  };
  const graph = newGraph(node(t.name, t.version, "target"));
  if (t.ecosystem === "golang") return { graph, goAddMissing: true };
  const dd = await fetchDepsDev(
    deps.fetcher,
    g.depsDevUrl,
    DEPS_DEV_SYSTEM[t.ecosystem],
    t.name,
    t.version,
    signal,
  );
  if ("error" in dd) throw new Error(`${t.raw}: ${dd.error}`);
  const refs = dd.nodes.map((n, i) =>
    i === 0 && n.relation === "SELF"
      ? graph.root
      : addNode(graph, node(n.name, n.version, "deps.dev")).ref
  );
  for (const e of dd.edges) {
    const from = refs[e.from], to = refs[e.to];
    if (from && to && from !== to) graph.edges.get(from)!.add(to);
  }
  return { graph, goAddMissing: false, complete: true };
}

async function catalog(
  deps: Deps,
  g: GlobalArgs,
  t: Target,
  platform: string | null | undefined,
  signal?: AbortSignal,
  prior?: PriorLookup,
): Promise<Catalog> {
  switch (t.kind) {
    case "image":
      return await syftCatalog(
        deps,
        g,
        t.ref,
        rootNode(t.ref, "", "container"),
        platform,
        signal,
      );
    case "path": {
      const st = await Deno.stat(t.path).catch(() => null);
      if (!st) throw new Error(`path not found: ${t.path}`);
      const src = st.isDirectory ? `dir:${t.path}` : `file:${t.path}`;
      return await syftCatalog(
        deps,
        g,
        src,
        rootNode(t.path, "", "application"),
        undefined,
        signal,
      );
    }
    case "repo": {
      const dir = await Deno.makeTempDir({ prefix: "swamp-sbom-repo-" });
      try {
        const args = ["clone", "--depth", "1", "--quiet"];
        if (t.ref) args.push("--branch", t.ref);
        args.push("--", t.url, dir);
        await must(deps, "git", args, {
          signal,
          env: { GIT_TERMINAL_PROMPT: "0" },
        });
        const head = (await must(deps, "git", ["-C", dir, "rev-parse", "HEAD"]))
          .trim();
        return await syftCatalog(
          deps,
          g,
          `dir:${dir}`,
          rootNode(t.url, t.ref ? `${t.ref}@${head}` : head, "application"),
          undefined,
          signal,
        );
      } finally {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      }
    }
    case "package":
      return await packageCatalog(deps, g, t, signal);
    case "host":
      return await hostCatalog(deps, g, t, signal);
    case "container":
      return await containerCatalog(deps, g, t, signal, prior);
  }
}

/**
 * The image a running container uses, read from the host with `docker
 * inspect`: its configured reference, image id and repo digests.
 */
export function parseContainerInspect(out: string): {
  imageRef: string;
  imageId: string;
  repoDigests: string[];
  labels: Record<string, string>;
  imageLabels: Record<string, string>;
  env: string[];
} {
  const [
    imageRef = "",
    imageId = "",
    digests = "[]",
    labelLine = "{}",
    imageLabelLine = "{}",
    envLine = "[]",
  ] = out.trim().split("\n");
  const json = <T>(line: string, empty: T): T => {
    try {
      return (JSON.parse(line) ?? empty) as T;
    } catch {
      return empty;
    }
  };
  let repoDigests: string[] = [];
  try {
    repoDigests = JSON.parse(digests) as string[];
  } catch {
    repoDigests = [];
  }
  return {
    imageRef: imageRef.trim(),
    imageId: imageId.trim(),
    repoDigests,
    labels: json<Record<string, string>>(labelLine, {}),
    imageLabels: json<Record<string, string>>(imageLabelLine, {}),
    env: json<string[]>(envLine, []),
  };
}

/**
 * The software version a container image carries. A precise tag
 * (`v3.7.22`) is used as is. A floating tag (`7`, `latest`, `release`)
 * says nothing about what runs, so look inside the image, most specific
 * first:
 * 1. a `<NAME>_VERSION` env named after the repository (`MONGO_VERSION`
 *    for mongo, `PG_VERSION` for postgres);
 * 2. a vendor label named after it (`com.clickhouse.build.version`);
 * 3. the OCI version label, unless a base image set it: Ubuntu's label says
 *    "22.04" with `ref.name` "ubuntu", which is not the software;
 * else keep the tag with the short digest, so a new image still shows.
 */
export function containerVersion(
  imageRef: string,
  fingerprint: string,
  imageLabels: Record<string, string>,
  env: string[],
): string {
  const tag = imageVersion(imageRef, false);
  if (/^v?\d+\.\d+\.\d+/.test(tag)) return tag;
  const repo = imageRepository(imageRef, false);
  const base = repo.split("/").pop()!.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  for (
    const name of [`${base}_VERSION`, base === "POSTGRES" ? "PG_VERSION" : ""]
  ) {
    const e = name && env.find((v) => v.startsWith(`${name}=`));
    if (e && /\d/.test(e)) return e.slice(name.length + 1);
  }
  // Words of the repository path that can name the software.
  const words = repo.toLowerCase().split(/[/._:-]/).filter((w) =>
    w.length >= 4 && !/^\d|^(docker|library|server|image|ghcr|index)$/.test(w)
  );
  for (const [k, v] of Object.entries(imageLabels)) {
    const key = k.toLowerCase();
    if (
      key.endsWith("version") && !key.startsWith("org.opencontainers.") &&
      words.some((w) => key.includes(w)) && /\d/.test(v)
    ) return v.trim();
  }
  const oci = imageLabels["org.opencontainers.image.version"]?.trim();
  const refName = imageLabels["org.opencontainers.image.ref.name"]
    ?.toLowerCase();
  const inherited = refName !== undefined &&
    !words.some((w) => refName.includes(w));
  if (oci && /\d/.test(oci) && !inherited) return oci;
  const short = fingerprint.replace(/^sha256:/, "").slice(0, 12);
  return [tag, short].filter(Boolean).join("@");
}

/**
 * Where a scanned thing runs: host → group (compose project, Unraid
 * template, standalone) → service → container. The explorer builds its
 * tree from this.
 */
export interface Placement {
  host: string;
  group?: string;
  groupKind?: "compose" | "unraid" | "standalone";
  service?: string;
  container?: string;
}

/** Placement of a container from its docker labels. */
export function containerPlacement(
  host: string,
  container: string,
  labels: Record<string, string>,
): Placement {
  const project = labels["com.docker.compose.project"];
  if (project) {
    return {
      host,
      group: project,
      groupKind: "compose",
      service: labels["com.docker.compose.service"] || container,
      container,
    };
  }
  if (labels["net.unraid.docker.managed"]) {
    return {
      host,
      group: "Unraid templates",
      groupKind: "unraid",
      service: container,
      container,
    };
  }
  return {
    host,
    group: "standalone",
    groupKind: "standalone",
    service: container,
    container,
  };
}

/** What the previous scan of a target left: its fingerprint and VDR. */
export interface Prior {
  fingerprint?: string;
  vdr?: Record<string, unknown>;
}

/** Looks up the previous scan of the current target, when reuse is on. */
export type PriorLookup = () => Promise<Prior | null>;

function sshArgs(
  g: GlobalArgs,
  t: { host: string; user?: string; port?: number },
): string[] {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=15"];
  if (g.sshIdentityFile) args.push("-i", g.sshIdentityFile);
  if (t.port) args.push("-p", String(t.port));
  args.push(t.user ? `${t.user}@${t.host}` : t.host);
  return args;
}

/** Rebuild the catalog from the previous scan's VDR (same image digest). */
function reusedCatalog(vdr: Record<string, unknown>): Catalog {
  const graph = fromCycloneDx(vdr);
  const root = graph.nodes.get(graph.root)!;
  const d = /^([^:]+):(.*)$/.exec(root.properties["scan:distro"] ?? "");
  return {
    graph,
    distro: d ? { id: d[1], versionID: d[2], name: d[1] } : undefined,
    goAddMissing: false,
    complete: true,
    reused: true,
  };
}

async function containerCatalog(
  deps: Deps,
  g: GlobalArgs,
  t: Extract<Target, { kind: "container" }>,
  signal?: AbortSignal,
  prior?: PriorLookup,
): Promise<Catalog> {
  // The container name is validated to [A-Za-z0-9_.-] by parseTarget.
  const info = parseContainerInspect(
    await must(deps, "ssh", [
      ...sshArgs(g, t),
      `img=$(docker inspect -f '{{.Image}}' ${t.container}) && ` +
      `docker inspect -f '{{.Config.Image}}' ${t.container} && echo "$img" && ` +
      `docker image inspect -f '{{json .RepoDigests}}' "$img" && ` +
      `docker inspect -f '{{json .Config.Labels}}' ${t.container} && ` +
      `docker image inspect -f '{{json .Config.Labels}}' "$img" && ` +
      `docker image inspect -f '{{json .Config.Env}}' "$img"`,
    ], { signal }),
  );
  if (!info.imageRef) {
    throw new Error(`${t.host}/${t.container}: docker inspect gave no image`);
  }
  const repo = imageRepository(info.imageRef, false);
  const pinned =
    info.repoDigests.find((d) => imageRepository(d, false) === repo) ??
      info.repoDigests[0];
  // The fingerprint is what decides a rebuild: the registry digest, or the
  // local image id for an image built on the host.
  const fingerprint = pinned ? pinned.split("@")[1] : info.imageId;
  const base = {
    imageRef: info.imageRef,
    fingerprint,
    placement: containerPlacement(t.host, t.container, info.labels),
    version: containerVersion(
      info.imageRef,
      fingerprint,
      info.imageLabels,
      info.env,
    ),
  };

  // An OCI version label equal to the distro release came from the base
  // image (Ubuntu 24.04 sets only that label): not the software's version.
  const fixVersion = (cat: Catalog): Catalog => {
    if (!cat.distro || cat.distro.versionID !== base.version) return cat;
    const version = containerVersion(
      info.imageRef,
      fingerprint,
      Object.fromEntries(
        Object.entries(info.imageLabels).filter(([k]) =>
          k !== "org.opencontainers.image.version"
        ),
      ),
      info.env,
    );
    const r = cat.graph.nodes.get(cat.graph.root);
    if (r) r.version = version;
    return { ...cat, version };
  };

  const prev = prior ? await prior() : null;
  if (prev?.fingerprint === fingerprint && prev.vdr) {
    return fixVersion({ ...reusedCatalog(prev.vdr), ...base });
  }

  const root = rootNode(
    t.container,
    base.version,
    "container",
  );
  root.properties["container:host"] = t.host;
  root.properties["container:imageRef"] = info.imageRef;
  root.properties["container:imageDigest"] = fingerprint;
  if (pinned) {
    const cat = await syftCatalog(
      deps,
      g,
      `registry:${pinned}`,
      root,
      undefined,
      signal,
    );
    return fixVersion({ ...cat, ...base });
  }
  // Built on the host: no registry has it. Stream it with docker save.
  const dir = await Deno.makeTempDir({ prefix: "swamp-sbom-image-" });
  try {
    const file = `${dir}/image.tar`;
    await must(deps, "sh", [
      "-c",
      'ssh "$@" > "$SBOM_OUT"',
      "sh",
      ...sshArgs(g, t),
      `docker save ${info.imageId}`,
    ], { env: { SBOM_OUT: file }, signal });
    const cat = await syftCatalog(
      deps,
      g,
      `docker-archive:${file}`,
      root,
      undefined,
      signal,
    );
    return fixVersion({ ...cat, ...base });
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Scan pipeline
// ---------------------------------------------------------------------------

const ScanArgsSchema = z.object({
  targets: z.array(z.string().min(1)).min(1).describe(
    "Images, paths, git repos, purls (pkg:npm/x@1) or ssh://user@host",
  ),
  platform: z.string().nullish().describe(
    "Image platform, e.g. linux/amd64 (images only; empty = host default)",
  ),
  gapFill: z.boolean().default(true).describe(
    "Look up missing dependency edges on deps.dev / the Go proxy",
  ),
  vulns: z.boolean().default(true).describe(
    "Scan the merged graph with grype",
  ),
  maxLookups: z.number().int().min(0).default(5000).describe(
    "Cap on gap-fill lookups per target",
  ),
  reuseGraph: z.boolean().default(true).describe(
    "Reuse the previous dependency graph when the fingerprint (image digest) is unchanged; false rebuilds every graph",
  ),
});

const VulnEntrySchema = z.object({
  id: z.string(),
  severity: z.string(),
  severitySource: z.enum(["advisory", "related", "none"]),
  aliases: z.array(z.string()),
  description: z.string(),
  component: z.string(),
  present: z.boolean(),
  fixVersions: z.array(z.string()),
});

/** Summary of one scanned target (the `sbom` resource). */
export const SbomSummarySchema = z.object({
  target: z.string(),
  kind: z.enum(["image", "path", "repo", "package", "host", "container"]),
  asset: z.object({
    name: z.string(),
    version: z.string(),
    observed: z.enum(["running", "artifact"]),
  }).optional().describe(
    "What the timeline groups scans by (image repository, host, package, repo) and the version this scan saw",
  ),
  placement: z.object({
    host: z.string(),
    group: z.string().optional(),
    groupKind: z.enum(["compose", "unraid", "standalone"]).optional(),
    service: z.string().optional(),
    container: z.string().optional(),
  }).optional().describe(
    "Where it runs: host → compose project / Unraid template / standalone → service → container",
  ),
  fingerprint: z.string().optional().describe(
    "What decides a dependency-graph rebuild: the container image digest (or local image id)",
  ),
  graph: z.enum(["rebuilt", "reused"]).optional().describe(
    "rebuilt: catalogued from scratch; reused: same fingerprint as the previous scan, graph taken from its VDR and only vulnerabilities re-matched",
  ),
  root: z.object({ name: z.string(), version: z.string() }),
  distro: z.string().optional(),
  components: z.number(),
  present: z.number(),
  declaredOnly: z.number(),
  edges: z.number(),
  depth: z.number(),
  byEcosystem: z.record(z.string(), z.number()),
  gapFill: z.object({
    enabled: z.boolean(),
    lookups: z.number(),
    edgesAdded: z.number(),
    nodesAdded: z.number(),
    truncated: z.boolean(),
  }),
  unresolved: z.array(z.object({ ref: z.string(), reason: z.string() })),
  unresolvedCount: z.number(),
  vulns: z.object({
    scanned: z.boolean(),
    total: z.number(),
    bySeverity: z.record(z.string(), z.number()),
    top: z.array(VulnEntrySchema).describe("Worst 50 matches, Critical first"),
    unrated: z.array(VulnEntrySchema).describe(
      "Every match with no severity rating yet (new advisories); never capped by top",
    ),
  }),
  host: z.object({
    runningKernel: z.string().describe("uname -r"),
    kernelBuild: z.string().describe("uname -v"),
    kernels: z.array(z.object({
      release: z.string(),
      running: z.boolean(),
      packages: z.array(z.string()),
      uniqueVulns: z.number(),
      critical: z.number(),
      high: z.number(),
    })),
    obsolete: z.array(z.string()).describe(
      "Installed packages no configured repository offers",
    ),
    upgradable: z.array(z.object({
      name: z.string(),
      installed: z.string(),
      candidate: z.string(),
    })),
    modules: z.object({
      loaded: z.array(z.string()),
      disabled: z.array(z.string()),
      builtinCount: z.number(),
      availableCount: z.number(),
    }),
  }).optional().describe("Facts read from an ssh:// host"),
  triage: z.object({
    buckets: z.record(
      z.string(),
      z.object({ findings: z.number(), uniqueVulns: z.number() }),
    ).describe("Per bucket: findings (vuln x component) and unique vulns"),
    actions: z.array(z.object({
      bucket: z.string(),
      action: z.string(),
      findings: z.number(),
      uniqueVulns: z.number(),
      critical: z.number(),
      high: z.number(),
    })).describe("Suggested actions, biggest critical/high reduction first"),
  }).optional().describe("Every finding bucketed from scan facts"),
  tools: z.record(z.string(), z.string()),
  files: z.object({
    cyclonedx: z.string().describe("SBOM: present components only, no vulns"),
    vdr: z.string().optional().describe("VDR: full graph + vulnerabilities"),
    triage: z.string().optional().describe(
      "Every finding with bucket, action, evidence and dependency path",
    ),
    snapshot: z.string().optional().describe(
      "Compact record kept for the timeline",
    ),
    tree: z.string(),
  }),
  scannedAt: z.string(),
});

/** Summary of one scan. */
export type SbomSummary = z.infer<typeof SbomSummarySchema>;

async function toolVersion(deps: Deps, bin: string): Promise<string> {
  const r = await deps.run(bin, ["version", "-o", "json"]);
  try {
    return String(JSON.parse(r.stdout).version ?? "unknown");
  } catch {
    return "unknown";
  }
}

async function grypeScan(
  deps: Deps,
  g: GlobalArgs,
  graph: Graph,
  distro: Catalog["distro"],
  signal?: AbortSignal,
): Promise<{ version: string }> {
  const grype = await ensureTool(deps, g, "grype", signal);
  const dir = await Deno.makeTempDir({ prefix: "swamp-sbom-grype-" });
  try {
    const file = `${dir}/sbom.cdx.json`;
    await Deno.writeTextFile(
      file,
      JSON.stringify(
        toCycloneDx(graph, {
          toolVersions: {},
          timestamp: new Date().toISOString(),
        }),
      ),
    );
    const args = [`sbom:${file}`, "-o", "json", "-q"];
    if (distro?.versionID) {
      args.push("--distro", `${distro.id}:${distro.versionID}`);
    }
    const out = await must(deps, grype, args, { env: toolEnv(g), signal });
    attachGrype(graph, JSON.parse(out));
    return { version: await toolVersion(deps, grype) };
  } finally {
    await Deno.remove(dir, { recursive: true }).catch(() => {});
  }
}

/** Build, close and scan the graph of one target; pure of swamp context. */
export async function scanTarget(
  deps: Deps,
  g: GlobalArgs,
  raw: string,
  opts: z.infer<typeof ScanArgsSchema>,
  signal?: AbortSignal,
  prior?: PriorLookup,
): Promise<
  {
    target: Target;
    graph: Graph;
    summary: Omit<SbomSummary, "files">;
    findings: Finding[];
    snapshot?: Snapshot;
  }
> {
  const target = parseTarget(raw);
  const cat = await catalog(deps, g, target, opts.platform, signal, prior);
  const graph = cat.graph;
  if (cat.distro && !cat.reused) {
    graph.nodes.get(graph.root)!.properties["scan:distro"] =
      `${cat.distro.id}:${cat.distro.versionID}`;
  }
  const tools: Record<string, string> = {};
  if (
    target.kind === "image" || target.kind === "path" ||
    target.kind === "repo" || target.kind === "container"
  ) {
    tools.syft = g.syftBinary ? "custom" : g.syftVersion;
  }

  let fill: GapFillResult = {
    lookups: 0,
    edgesAdded: 0,
    nodesAdded: 0,
    unresolved: [],
    truncated: false,
  };
  if (opts.gapFill && !cat.complete) {
    fill = await gapFill(graph, {
      fetcher: deps.fetcher,
      depsDevUrl: g.depsDevUrl,
      goProxy: g.goProxy,
      maxLookups: opts.maxLookups,
      concurrency: g.concurrency,
      addMissingGo: cat.goAddMissing,
      signal,
    });
  }
  attachOrphans(graph);

  if (opts.vulns) {
    tools.grype = (await grypeScan(deps, g, graph, cat.distro, signal)).version;
  }

  const nodes = [...graph.nodes.values()].filter((n) => n.ref !== graph.root);
  const byEcosystem: Record<string, number> = {};
  for (const n of nodes) {
    byEcosystem[n.ecosystem] = (byEcosystem[n.ecosystem] ?? 0) + 1;
  }
  const bySeverity: Record<string, number> = {};
  const all: SbomSummary["vulns"]["top"] = [];
  for (const n of graph.nodes.values()) {
    for (const v of n.vulns) {
      bySeverity[v.severity] = (bySeverity[v.severity] ?? 0) + 1;
      all.push({
        id: v.id,
        severity: v.severity,
        severitySource: v.severitySource,
        aliases: v.aliases,
        description: v.description.slice(0, 400),
        component: n.purl ?? `${n.name}@${n.version}`,
        present: n.present,
        fixVersions: v.fixVersions,
      });
    }
  }
  all.sort((a, b) =>
    severityRank(a.severity) - severityRank(b.severity) ||
    Number(b.present) - Number(a.present) || a.id.localeCompare(b.id)
  );
  let host: SbomSummary["host"];
  if (cat.host) {
    host = {
      ...cat.host,
      kernels: cat.host.kernels.map((k) => {
        const ids = new Map<string, string>();
        for (const n of graph.nodes.values()) {
          if (n.properties["kernel:release"] !== k.release) continue;
          for (const v of n.vulns) ids.set(v.id, v.severity);
        }
        const sev = [...ids.values()];
        return {
          ...k,
          uniqueVulns: ids.size,
          critical: sev.filter((s) => s === "Critical").length,
          high: sev.filter((s) => s === "High").length,
        };
      }),
    };
  }
  const rootNow = graph.nodes.get(graph.root)!;
  const asset = assetOf(
    target,
    { name: rootNow.name, version: rootNow.version },
    {
      runningKernel: cat.host?.runningKernel,
      imageRef: cat.imageRef,
      version: cat.version,
    },
  );
  let findings: Finding[] = [];
  let triageSummary: SbomSummary["triage"];
  let snapshot: Snapshot | undefined;
  const scannedAt = new Date().toISOString();
  if (opts.vulns) {
    const goIds = [...graph.nodes.values()].flatMap((n) =>
      n.vulns.map((v) => v.id)
    ).filter((id) => id.startsWith("GO-"));
    findings = triage(graph, {
      kind: target.kind,
      targetOs: target.kind === "image" || target.kind === "host" ||
          target.kind === "container"
        ? "linux"
        : undefined,
      runningKernelRelease: cat.host
        ? unameRelease(cat.host.runningKernel)
        : undefined,
      modules: cat.modules,
      goOs: goIds.length > 0
        ? await fetchGoOs(deps.fetcher, goIds, signal)
        : undefined,
    });
    snapshot = buildSnapshot(graph, findings, {
      target: raw,
      scannedAt,
      asset,
      runningKernel: cat.host?.runningKernel,
      kernels: cat.host?.kernels.map((k) => k.release),
    });
    triageSummary = {
      buckets: snapshot.buckets,
      actions: groupActions(findings).slice(0, 40),
    };
  }
  let edges = 0;
  for (const s of graph.edges.values()) edges += s.size;
  const root = graph.nodes.get(graph.root)!;
  return {
    target,
    graph,
    findings,
    snapshot,
    summary: {
      target: raw,
      kind: target.kind,
      root: { name: root.name, version: root.version },
      asset,
      placement: cat.placement ??
        (target.kind === "host" ? { host: target.host } : undefined),
      fingerprint: cat.fingerprint,
      graph: cat.reused ? "reused" : "rebuilt",
      distro: cat.distro
        ? `${cat.distro.id} ${cat.distro.versionID}`.trim()
        : undefined,
      components: nodes.length,
      present: nodes.filter((n) => n.present).length,
      declaredOnly: nodes.filter((n) => !n.present).length,
      edges,
      depth: maxDepth(graph),
      byEcosystem,
      gapFill: {
        enabled: opts.gapFill,
        lookups: fill.lookups,
        edgesAdded: fill.edgesAdded,
        nodesAdded: fill.nodesAdded,
        truncated: fill.truncated,
      },
      unresolved: fill.unresolved.slice(0, 100),
      unresolvedCount: fill.unresolved.length,
      vulns: {
        scanned: opts.vulns,
        total: all.length,
        bySeverity,
        top: all.slice(0, 50),
        unrated: all.filter((v) => v.severitySource === "none").slice(0, 500),
      },
      host,
      triage: triageSummary,
      tools,
      scannedAt,
    },
  };
}

/** Result of one target in a scan run. */
export interface ScanResult {
  target: string;
  ok: boolean;
  error?: string;
  asset?: string;
  version?: string;
  graph?: "rebuilt" | "reused";
  matches?: number;
  /** The container exited between discovery and its scan (fleet only). */
  gone?: boolean;
}

/** docker's answer for a container that no longer exists. */
export function containerGone(error: string | undefined): boolean {
  return /No such (object|container)/.test(error ?? "");
}

/** Scan every target; never throws for one target, reports each instead. */
export async function runScans(
  deps: Deps,
  args: z.infer<typeof ScanArgsSchema>,
  context: ExecContext,
): Promise<{ handles: Array<{ name: string }>; results: ScanResult[] }> {
  const g = GlobalArgsSchema.parse(context.globalArgs);
  const handles: Array<{ name: string }> = [];
  const results: ScanResult[] = [];
  for (const raw of args.targets) {
    try {
      const key = await targetKey(raw);
      context.logger?.info("sbom scan {target}", { target: raw });
      const prior: PriorLookup | undefined = args.reuseGraph
        ? async () => {
          const prev = await context.readResource?.(key).catch(() => null);
          if (!prev || typeof prev.fingerprint !== "string") return null;
          const raw = context.dataRepository?.getContent && context.modelType &&
              context.modelId
            ? await context.dataRepository.getContent(
              context.modelType,
              context.modelId,
              `${key}.vdr`,
            ).catch(() => null)
            : null;
          if (!raw) return { fingerprint: prev.fingerprint };
          try {
            return {
              fingerprint: prev.fingerprint,
              vdr: JSON.parse(new TextDecoder().decode(raw)),
            };
          } catch {
            return { fingerprint: prev.fingerprint };
          }
        }
        : undefined;
      const { graph, summary, findings, snapshot } = await scanTarget(
        deps,
        g,
        raw,
        args,
        context.signal,
        prior,
      );
      const meta = {
        toolVersions: summary.tools,
        timestamp: summary.scannedAt,
      };
      // The SBOM: only what is in the target, no vulnerability data, so it
      // stays true for the artifact. Vulnerabilities go to a separate VDR.
      const sbomDoc = toCycloneDx(presentOnly(graph), {
        ...meta,
        includeVulns: false,
      });
      handles.push(
        await context.createFileWriter("cyclonedx", `${key}.cdx`).writeText(
          JSON.stringify(sbomDoc, null, 1),
        ),
      );
      if (args.vulns) {
        const vdr = toCycloneDx(graph, { ...meta, includeVulns: true });
        handles.push(
          await context.createFileWriter("vdr", `${key}.vdr`).writeText(
            JSON.stringify(vdr, null, 1),
          ),
        );
      }
      if (args.vulns) {
        handles.push(
          await context.createFileWriter("triage", `${key}.triage`).writeText(
            JSON.stringify({
              target: raw,
              scannedAt: summary.scannedAt,
              buckets: BUCKETS,
              findings,
            }),
          ),
        );
      }
      if (snapshot) {
        handles.push(
          await context.writeResource(
            "snapshot",
            `${key}.snap`,
            snapshot as unknown as Record<string, unknown>,
          ),
        );
      }
      handles.push(
        await context.createFileWriter("tree", `${key}.tree`).writeText(
          renderTree(graph),
        ),
      );
      handles.push(
        await context.writeResource("sbom", key, {
          ...summary,
          files: {
            cyclonedx: `${key}.cdx`,
            vdr: args.vulns ? `${key}.vdr` : undefined,
            triage: args.vulns ? `${key}.triage` : undefined,
            snapshot: snapshot ? `${key}.snap` : undefined,
            tree: `${key}.tree`,
          },
        }),
      );
      results.push({
        target: raw,
        ok: true,
        asset: summary.asset?.name,
        version: summary.asset?.version,
        graph: summary.graph,
        matches: summary.vulns.total,
      });
    } catch (e) {
      results.push({
        target: raw,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return { handles, results };
}

/** `scan` method body with injected dependencies. */
export async function scanImpl(
  deps: Deps,
  rawArgs: Record<string, unknown>,
  context: ExecContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const args = ScanArgsSchema.parse(rawArgs);
  const { handles, results } = await runScans(deps, args, context);
  const failures = results.filter((r) => !r.ok).map((r) =>
    `${r.target}: ${r.error}`
  );
  if (failures.length > 0) {
    throw new Error(
      `${failures.length}/${args.targets.length} target(s) failed:\n${
        failures.join("\n")
      }`,
    );
  }
  return { dataHandles: handles };
}

const FleetArgsSchema = z.object({
  hosts: z.array(z.string().regex(/^ssh:\/\//, "ssh://[user@]host[:port]"))
    .min(1).describe("Hosts to cover, ssh://[user@]host[:port]"),
  containers: z.boolean().default(true).describe(
    "Scan every running Docker container on each host",
  ),
  packages: z.enum(["auto", "never"]).default("auto").describe(
    "auto: scan the host's OS packages when it has dpkg",
  ),
  exclude: z.array(z.string()).default([]).describe(
    "Container names to skip",
  ),
  vulns: z.boolean().default(true),
  gapFill: z.boolean().default(true),
  reuseGraph: z.boolean().default(true).describe(
    "Rebuild a dependency graph only when its fingerprint (image digest) changed",
  ),
  maxLookups: z.number().int().min(0).default(5000),
});

/** Parse the fleet discovery probe: whether dpkg exists, running containers. */
export function parseFleetProbe(
  out: string,
): { dpkg: boolean; containers: string[] } {
  const lines = out.split("\n").map((l) => l.trim());
  return {
    dpkg: lines.includes("DPKG=1"),
    containers: lines.filter((l) => l.startsWith("C="))
      .map((l) => l.slice(2))
      .filter((n) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(n))
      .sort(),
  };
}

/**
 * `fleet` method body: discover each host's scan targets (its OS packages
 * when it has dpkg, every running container) and scan them in one run.
 * Unchanged images reuse their dependency graph; changed ones are rebuilt.
 * Records a `fleet` summary; fails when any discovery or scan failed.
 */
export async function fleetImpl(
  deps: Deps,
  rawArgs: Record<string, unknown>,
  context: ExecContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const args = FleetArgsSchema.parse(rawArgs);
  const g = GlobalArgsSchema.parse(context.globalArgs);
  const hosts: Array<{
    host: string;
    ok: boolean;
    error?: string;
    targets: string[];
  }> = [];
  const targets: string[] = [];
  for (const h of args.hosts) {
    const u = new URL(h);
    const base = `${u.username ? `${u.username}@` : ""}${u.hostname}${
      u.port ? `:${u.port}` : ""
    }`;
    try {
      const probe = parseFleetProbe(
        await must(deps, "ssh", [
          ...sshArgs(g, {
            host: u.hostname,
            user: u.username || undefined,
            port: u.port ? Number(u.port) : undefined,
          }),
          "(command -v dpkg-query >/dev/null 2>&1 && echo DPKG=1); " +
          "(command -v docker >/dev/null 2>&1 && docker ps --format 'C={{.Names}}'); true",
        ], { signal: context.signal }),
      );
      const mine: string[] = [];
      if (args.packages === "auto" && probe.dpkg) mine.push(`ssh://${base}`);
      if (args.containers) {
        for (const c of probe.containers) {
          if (!args.exclude.includes(c)) {
            mine.push(`container+ssh://${base}/${c}`);
          }
        }
      }
      hosts.push({ host: h, ok: true, targets: mine });
      targets.push(...mine);
    } catch (e) {
      hosts.push({
        host: h,
        ok: false,
        error: e instanceof Error ? e.message : String(e),
        targets: [],
      });
    }
  }
  const { handles, results } = targets.length > 0
    ? await runScans(deps, {
      targets,
      vulns: args.vulns,
      gapFill: args.gapFill,
      reuseGraph: args.reuseGraph,
      maxLookups: args.maxLookups,
    }, context)
    : { handles: [] as Array<{ name: string }>, results: [] as ScanResult[] };
  // A short-lived container (`docker run --rm`) can exit after discovery.
  for (const r of results) {
    if (!r.ok && r.target.startsWith("container+") && containerGone(r.error)) {
      r.gone = true;
    }
  }
  const failed = results.filter((r) => !r.ok && !r.gone);
  handles.push(
    await context.writeResource("fleet", "fleet", {
      hosts,
      results,
      counts: {
        targets: results.length,
        rebuilt: results.filter((r) => r.graph === "rebuilt").length,
        reused: results.filter((r) => r.graph === "reused").length,
        failed: failed.length,
        hostsFailed: hosts.filter((h) => !h.ok).length,
      },
      timestamp: new Date().toISOString(),
    }),
  );
  const problems = [
    ...hosts.filter((h) => !h.ok).map((h) => `${h.host}: ${h.error}`),
    ...failed.map((r) => `${r.target}: ${r.error}`),
  ];
  if (problems.length > 0) {
    throw new Error(
      `fleet: ${problems.length} problem(s):\n${problems.join("\n")}`,
    );
  }
  return { dataHandles: handles };
}

const DiffArgsSchema = z.object({
  target: z.string().min(1).describe(
    "The target exactly as it was scanned (e.g. ssh://root@host, nginx:1.27)",
  ),
  fromVersion: z.number().int().min(0).nullish().describe(
    "Snapshot version to compare from (0/null: the one before toVersion)",
  ),
  toVersion: z.number().int().min(0).nullish().describe(
    "Snapshot version to compare to (0/null: the latest)",
  ),
});

const DIFF_LIST_CAP = 2000;

/** `diff` method body: compare two snapshot versions of one target. */
export async function diffImpl(
  rawArgs: Record<string, unknown>,
  context: ExecContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const args = DiffArgsSchema.parse(rawArgs);
  const key = await targetKey(args.target);
  const name = `${key}.snap`;
  if (
    !context.readResource || !context.dataRepository || !context.modelType ||
    !context.modelId
  ) {
    throw new Error("diff needs readResource and dataRepository in context");
  }
  const latest = await context.dataRepository.findByName(
    context.modelType,
    context.modelId,
    name,
  );
  if (!latest) {
    throw new Error(`no snapshot for ${args.target}: run scan first`);
  }
  const to = args.toVersion || latest.version;
  const toSnap = await context.readResource(name, to);
  if (!toSnap) {
    throw new Error(`snapshot version ${to} of ${args.target} not found`);
  }
  let from = args.fromVersion || undefined;
  let fromSnap: Record<string, unknown> | null = null;
  if (from !== undefined) {
    fromSnap = await context.readResource(name, from);
  } else {
    for (let v = to - 1; v >= 1 && !fromSnap; v--) {
      fromSnap = await context.readResource(name, v);
      from = v;
    }
  }
  if (!fromSnap || from === undefined) {
    throw new Error(
      `no earlier snapshot of ${args.target} to compare with version ${to}`,
    );
  }
  const d = diffSnapshots(
    fromSnap as unknown as Snapshot,
    toSnap as unknown as Snapshot,
  );
  const cap = <T>(xs: T[]) => xs.slice(0, DIFF_LIST_CAP);
  const h = await context.writeResource("diff", `${key}.diff`, {
    target: args.target,
    fromVersion: from,
    toVersion: to,
    from: d.from,
    to: d.to,
    counts: {
      componentsAdded: d.componentsAdded.length,
      componentsRemoved: d.componentsRemoved.length,
      vulnsNew: d.vulnsNew.length,
      vulnsGone: d.vulnsGone.length,
      bucketMoves: d.bucketMoves.length,
    },
    componentsAdded: cap(d.componentsAdded),
    componentsRemoved: cap(d.componentsRemoved),
    vulnsNew: cap(d.vulnsNew),
    vulnsGone: cap(d.vulnsGone),
    bucketMoves: cap(d.bucketMoves),
    hostChanges: d.hostChanges,
  });
  return { dataHandles: [h] };
}

/** `tools` method body with injected dependencies. */
export async function toolsImpl(
  deps: Deps,
  rawArgs: Record<string, unknown>,
  context: ExecContext,
): Promise<{ dataHandles: Array<{ name: string }> }> {
  const args = z.object({ updateDb: z.boolean().default(false) }).parse(
    rawArgs,
  );
  const g = GlobalArgsSchema.parse(context.globalArgs);
  const syft = await ensureTool(deps, g, "syft", context.signal);
  const grype = await ensureTool(deps, g, "grype", context.signal);
  const env = toolEnv(g);
  if (args.updateDb) {
    await must(deps, grype, ["db", "update"], { env, signal: context.signal });
  }
  const st = await deps.run(grype, ["db", "status", "-o", "json"], { env });
  let db: Record<string, unknown> = { valid: false, error: st.stderr };
  try {
    db = JSON.parse(st.stdout);
  } catch { /* keep error */ }
  const h = await context.writeResource("tools", "tools", {
    syft: { path: syft, version: await toolVersion(deps, syft) },
    grype: { path: grype, version: await toolVersion(deps, grype) },
    grypeDb: {
      dir: env.GRYPE_DB_CACHE_DIR,
      valid: db.valid === true,
      built: String(db.built ?? ""),
      schemaVersion: String(db.schemaVersion ?? ""),
    },
    timestamp: new Date().toISOString(),
  });
  return { dataHandles: [h] };
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** Compact per-scan record kept for the timeline. */
export const SnapshotSchema = z.object({
  target: z.string(),
  scannedAt: z.string(),
  asset: z.object({
    name: z.string(),
    version: z.string(),
    observed: z.enum(["running", "artifact"]),
  }).optional(),
  components: z.array(z.string()).describe("purls present in the target"),
  findings: z.array(
    z.tuple([z.string(), z.string(), z.string(), z.array(z.number())]),
  ).describe("[vuln id, severity, bucket, component indexes]"),
  buckets: z.record(
    z.string(),
    z.object({ findings: z.number(), uniqueVulns: z.number() }),
  ),
  bySeverity: z.record(z.string(), z.number()),
  host: z.object({
    runningKernel: z.string(),
    kernels: z.array(z.string()),
  }).optional(),
});

const VulnRef = z.object({
  id: z.string(),
  severity: z.string(),
  bucket: z.string(),
});

/** What changed between two snapshots of one target. */
export const DiffSchema = z.object({
  target: z.string(),
  fromVersion: z.number(),
  toVersion: z.number(),
  from: z.string(),
  to: z.string(),
  counts: z.object({
    componentsAdded: z.number(),
    componentsRemoved: z.number(),
    vulnsNew: z.number(),
    vulnsGone: z.number(),
    bucketMoves: z.number(),
  }),
  componentsAdded: z.array(z.string()),
  componentsRemoved: z.array(z.string()),
  vulnsNew: z.array(VulnRef),
  vulnsGone: z.array(VulnRef),
  bucketMoves: z.array(z.object({
    id: z.string(),
    severity: z.string(),
    from: z.string(),
    to: z.string(),
  })),
  hostChanges: z.array(z.string()),
});

/** The `@magistr/sbom` model definition. */
export const model = {
  type: "@magistr/sbom",
  version: "2026.12.21.1",
  upgrades: [
    {
      toVersion: "2026.12.11.2",
      description:
        "Adds triage (buckets, actions, evidence), host kernel-module facts, the timeline snapshot and the diff method; existing sbom records stay valid (new fields are optional)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.1",
      description:
        "Adds placement (host, compose project or Unraid template, service, container) and a real version for floating image tags; existing records stay valid (new field is optional)",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.2",
      description:
        "Container version read from the image's own env or vendor label before an OCI label a base image set; no attribute changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.12.3",
      description:
        "fleet results may carry gone=true for a container that exited before its scan; existing records stay valid",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.21.1",
      description:
        "Default syft 1.58.0 and grype 0.124.0; no attribute changes",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    sbom: {
      description: "Summary of one target's closed dependency graph",
      schema: SbomSummarySchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    snapshot: {
      description:
        "Compact per-scan record (components, findings with bucket, host facts) kept for the timeline",
      schema: SnapshotSchema,
      lifetime: "infinite",
      garbageCollection: 3650,
    },
    fleet: {
      description:
        "Latest fleet run: discovered targets per host and each scan result (rebuilt, reused, failed)",
      schema: z.object({
        hosts: z.array(z.object({
          host: z.string(),
          ok: z.boolean(),
          error: z.string().optional(),
          targets: z.array(z.string()),
        })),
        results: z.array(z.object({
          target: z.string(),
          ok: z.boolean(),
          error: z.string().optional(),
          asset: z.string().optional(),
          version: z.string().optional(),
          graph: z.enum(["rebuilt", "reused"]).optional(),
          matches: z.number().optional(),
          gone: z.boolean().optional().describe(
            "The container exited between discovery and its scan: not a failure",
          ),
        })),
        counts: z.object({
          targets: z.number(),
          rebuilt: z.number(),
          reused: z.number(),
          failed: z.number(),
          hostsFailed: z.number(),
        }),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 400,
    },
    diff: {
      description: "What changed between two snapshots of one target",
      schema: DiffSchema,
      lifetime: "infinite",
      garbageCollection: 50,
    },
    tools: {
      description: "syft / grype binaries and grype database status",
      schema: z.object({
        syft: z.object({ path: z.string(), version: z.string() }),
        grype: z.object({ path: z.string(), version: z.string() }),
        grypeDb: z.object({
          dir: z.string(),
          valid: z.boolean(),
          built: z.string(),
          schemaVersion: z.string(),
        }),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  files: {
    cyclonedx: {
      description:
        "SBOM: CycloneDX 1.6 JSON of the components present in the target and their dependency graph (no vulnerability data)",
      contentType: "application/vnd.cyclonedx+json",
      lifetime: "infinite",
      garbageCollection: 20,
    },
    vdr: {
      description:
        "VDR: CycloneDX 1.6 JSON of the full graph (incl. declared-only components) with grype vulnerabilities",
      contentType: "application/vnd.cyclonedx+json",
      lifetime: "infinite",
      garbageCollection: 20,
    },
    triage: {
      description:
        "Every finding (vuln x component) with its bucket, suggested action, evidence and the direct dependency it comes through",
      contentType: "application/json",
      lifetime: "infinite",
      garbageCollection: 20,
    },
    tree: {
      description: "Indented dependency tree with vulnerability counts",
      contentType: "text/plain",
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    scan: {
      description:
        "SBOM + vulnerability scan (SCA) with triage: recursive dependency graph of images, paths, git repos, packages (purl) or ssh:// Debian hosts; writes a clean SBOM, a VDR, the triage, a timeline snapshot and a tree",
      arguments: ScanArgsSchema,
      execute: (args: Record<string, unknown>, context: ExecContext) =>
        scanImpl(defaultDeps, args, context),
    },
    fleet: {
      description:
        "Scan all software on hosts: OS packages (dpkg) and every running container; rebuild a dependency graph only when its image digest changed, otherwise re-match vulnerabilities on the stored graph",
      arguments: FleetArgsSchema,
      execute: (args: Record<string, unknown>, context: ExecContext) =>
        fleetImpl(defaultDeps, args, context),
    },
    diff: {
      description:
        "Compare two timeline snapshots of one target: components added/removed, vulns new/gone, bucket moves, host changes",
      arguments: DiffArgsSchema,
      execute: (args: Record<string, unknown>, context: ExecContext) =>
        diffImpl(args, context),
    },
    tools: {
      description:
        "Install pinned syft/grype, report versions and grype DB status",
      arguments: z.object({
        updateDb: z.boolean().default(false).describe(
          "Download the latest grype vulnerability database first",
        ),
      }),
      execute: (args: Record<string, unknown>, context: ExecContext) =>
        toolsImpl(defaultDeps, args, context),
    },
  },
};
