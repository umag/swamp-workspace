/**
 * Pure dependency-graph logic for `@magistr/sbom`: the graph type, readers for
 * syft JSON and `dpkg-query` output, deps.dev and Go-proxy gap filling with an
 * injectable fetcher, grype match attachment, and CycloneDX / tree rendering.
 *
 * Nothing here spawns a process. Network access goes through a `Fetcher`, so
 * tests can drive every path offline.
 *
 * @module
 */

/** Where a node or an edge came from. */
export type Origin = "scan" | "dpkg" | "deps.dev" | "go.mod" | "target";

/** One vulnerability attached to a node. */
export interface Vuln {
  id: string;
  severity: string;
  /** "advisory" when the advisory rated it; "related" when taken from an alias (e.g. the CVE); "none" when unrated. */
  severitySource: "advisory" | "related" | "none";
  fixVersions: string[];
  dataSource: string;
  aliases: string[];
  description: string;
}

/** One component in the graph. */
export interface GraphNode {
  ref: string;
  name: string;
  version: string;
  ecosystem: string;
  purl?: string;
  /** CPE 2.3 names (from syft), used by grype for CPE matching. */
  cpes?: string[];
  type: "application" | "library" | "operating-system" | "container" | "file";
  origin: Origin;
  /** false when the component was only declared (deps.dev / go.mod), not found in the target. */
  present: boolean;
  licenses: string[];
  properties: Record<string, string>;
  vulns: Vuln[];
}

/** A directed dependency graph: `edges.get(a)` holds what `a` depends on. */
export interface Graph {
  root: string;
  nodes: Map<string, GraphNode>;
  edges: Map<string, Set<string>>;
}

/** Make an empty graph whose root is `root`. */
export function newGraph(root: GraphNode): Graph {
  const g: Graph = { root: root.ref, nodes: new Map(), edges: new Map() };
  addNode(g, root);
  return g;
}

/** Add `node` unless a node with the same ref exists; return the stored node. */
export function addNode(g: Graph, node: GraphNode): GraphNode {
  const have = g.nodes.get(node.ref);
  if (have) return have;
  g.nodes.set(node.ref, node);
  g.edges.set(node.ref, new Set());
  return node;
}

/** Add the edge `from` depends on `to` (both must exist; self-loops ignored). */
export function addEdge(g: Graph, from: string, to: string): void {
  if (from === to || !g.nodes.has(from) || !g.nodes.has(to)) return;
  g.edges.get(from)!.add(to);
}

/** Connect every node without a parent to the root, so the tree is closed. */
export function attachOrphans(g: Graph): number {
  const hasParent = new Set<string>();
  for (const tos of g.edges.values()) for (const t of tos) hasParent.add(t);
  let n = 0;
  for (const ref of g.nodes.keys()) {
    if (ref !== g.root && !hasParent.has(ref)) {
      addEdge(g, g.root, ref);
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// purl helpers
// ---------------------------------------------------------------------------

/** The purl type (`npm`, `deb`, `golang`, …) or "" when there is none. */
export function purlType(purl: string | undefined): string {
  const m = /^pkg:([a-z0-9.+-]+)\//i.exec(purl ?? "");
  return m ? m[1].toLowerCase() : "";
}

/** Normalise a PyPI name per PEP 503. */
export function pep503(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

/** Key used to match a dependency name to installed nodes of one ecosystem. */
export function nameKey(ecosystem: string, name: string): string {
  const n = ecosystem === "pypi" ? pep503(name) : name.toLowerCase();
  return `${ecosystem}:${n}`;
}

/** Maven name `group:artifact` from a purl, or the plain name otherwise. */
export function depsDevName(node: GraphNode): string {
  if (node.ecosystem === "maven" && node.purl) {
    const m = /^pkg:maven\/([^/]+)\/([^@?#]+)/i.exec(node.purl);
    if (m) {
      return `${decodeURIComponent(m[1])}:${decodeURIComponent(m[2])}`;
    }
  }
  return node.name;
}

/** Build a purl from parts, with optional qualifiers. */
export function makePurl(
  type: string,
  namespace: string | undefined,
  name: string,
  version: string,
  qualifiers: Record<string, string> = {},
): string {
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/%2F/gi, "/").replace(/%3A/gi, ":");
  const ns = namespace ? `${enc(namespace)}/` : "";
  const q = Object.entries(qualifiers)
    .filter(([, v]) => v !== "")
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");
  return `pkg:${type}/${ns}${enc(name)}@${encodeURIComponent(version)}${
    q ? `?${q}` : ""
  }`;
}

const SYFT_TYPE_ECOSYSTEM: Record<string, string> = {
  "deb": "deb",
  "apk": "apk",
  "rpm": "rpm",
  "npm": "npm",
  "python": "pypi",
  "go-module": "golang",
  "rust-crate": "cargo",
  "java-archive": "maven",
  "jenkins-plugin": "maven",
  "dotnet": "nuget",
  "gem": "gem",
  "php-composer": "composer",
  "binary": "binary",
};

/** Ecosystem of a syft artifact: from its purl, else from its syft type. */
export function ecosystemOf(syftType: string, purl?: string): string {
  const fromPurl = purlType(purl);
  const map: Record<string, string> = { pypi: "pypi", golang: "golang" };
  if (fromPurl) return map[fromPurl] ?? fromPurl;
  return SYFT_TYPE_ECOSYSTEM[syftType] ?? (syftType || "unknown");
}

// ---------------------------------------------------------------------------
// syft JSON
// ---------------------------------------------------------------------------

interface SyftArtifact {
  id: string;
  name: string;
  version: string;
  type: string;
  purl?: string;
  cpes?: Array<{ cpe?: string } | string>;
  licenses?: Array<{ value?: string; spdxExpression?: string }>;
  metadata?: Record<string, unknown>;
}

/** Facts about the scanned source that syft reports. */
export interface SyftFacts {
  distro?: { id: string; versionID: string; name: string };
  sourceName?: string;
  sourceVersion?: string;
  descriptor?: { name: string; version: string };
}

/**
 * Add every package of a syft JSON document to `g`, with syft's
 * `dependency-of` edges (`parent` is the dependency, `child` the dependent).
 * File-level artifacts are skipped. Returns the distro and source facts.
 */
export function ingestSyft(g: Graph, doc: Record<string, unknown>): SyftFacts {
  const artifacts = (doc.artifacts ?? []) as SyftArtifact[];
  const idToRef = new Map<string, string>();
  for (const a of artifacts) {
    const eco = ecosystemOf(a.type, a.purl);
    const props: Record<string, string> = { "syft:type": a.type };
    const md = a.metadata ?? {};
    const src = typeof md.source === "string" ? md.source : "";
    const srcVer = typeof md.sourceVersion === "string" ? md.sourceVersion : "";
    const origin = typeof md.originPackage === "string" ? md.originPackage : "";
    if (eco === "deb") {
      props["deb:source"] = src || a.name;
      props["deb:sourceVersion"] = srcVer || a.version;
    }
    if (eco === "apk" && origin) props["apk:origin"] = origin;
    if (eco === "golang" && typeof md.mainModule === "string") {
      props["go:mainModule"] = md.mainModule;
    }
    const ref = a.purl || `syft:${a.id}`;
    const node = addNode(g, {
      ref,
      name: a.name,
      version: a.version,
      ecosystem: eco,
      purl: a.purl || undefined,
      cpes: (a.cpes ?? [])
        .map((c) => typeof c === "string" ? c : c.cpe ?? "")
        .filter((c) => c !== ""),
      type: a.type === "binary" ? "application" : "library",
      origin: "scan",
      present: true,
      licenses: (a.licenses ?? [])
        .map((l) => l.spdxExpression || l.value || "")
        .filter((l) => l !== ""),
      properties: props,
      vulns: [],
    });
    idToRef.set(a.id, node.ref);
  }
  const rels = (doc.artifactRelationships ?? []) as Array<
    { parent: string; child: string; type: string }
  >;
  for (const r of rels) {
    if (r.type !== "dependency-of") continue;
    const dep = idToRef.get(r.parent);
    const dependent = idToRef.get(r.child);
    if (dep && dependent) addEdge(g, dependent, dep);
  }
  const facts: SyftFacts = {};
  const distro = doc.distro as Record<string, unknown> | undefined;
  if (distro && typeof distro.id === "string" && distro.id !== "") {
    facts.distro = {
      id: distro.id,
      versionID: String(distro.versionID ?? ""),
      name: String(distro.prettyName ?? distro.name ?? distro.id),
    };
  }
  const source = doc.source as Record<string, unknown> | undefined;
  if (source) {
    facts.sourceName = String(source.name ?? "");
    facts.sourceVersion = String(source.version ?? "");
  }
  const desc = doc.descriptor as Record<string, unknown> | undefined;
  if (desc) {
    facts.descriptor = {
      name: String(desc.name ?? ""),
      version: String(desc.version ?? ""),
    };
  }
  return facts;
}

// ---------------------------------------------------------------------------
// dpkg-query (SSH host)
// ---------------------------------------------------------------------------

/** The `dpkg-query -f` format `parseDpkgQuery` reads (tab-separated). */
export const DPKG_FORMAT =
  "${Package}\\t${Version}\\t${Architecture}\\t${Source}\\t${Depends}\\t${Pre-Depends}\\t${Provides}\\t${db:Status-Abbrev}\\n";

/** One installed Debian package as dpkg reports it. */
export interface DpkgPackage {
  name: string;
  version: string;
  arch: string;
  source: string;
  sourceVersion: string;
  depends: string[][];
  provides: string[];
}

/** Split a Depends field into alternatives groups of bare package names. */
export function parseDependsField(field: string): string[][] {
  if (field.trim() === "") return [];
  return field.split(",").map((group) =>
    group.split("|")
      .map((alt) => alt.trim().split(/[\s(]/)[0].replace(/:[a-z0-9-]+$/, ""))
      .filter((n) => n !== "")
  ).filter((g) => g.length > 0);
}

/** Parse `dpkg-query -W -f DPKG_FORMAT` output; only installed packages. */
export function parseDpkgQuery(out: string): DpkgPackage[] {
  const pkgs: DpkgPackage[] = [];
  for (const line of out.split("\n")) {
    if (line.trim() === "") continue;
    const f = line.split("\t");
    if (f.length < 8) continue;
    const status = f[7].trim();
    if (!/^[ih]i/.test(status)) continue;
    const [name, version, arch, sourceField] = f;
    const sm = /^(\S+)(?:\s+\(([^)]+)\))?/.exec(sourceField.trim());
    pkgs.push({
      name,
      version,
      arch,
      source: sm ? sm[1] : name,
      sourceVersion: sm && sm[2] ? sm[2] : version,
      depends: [...parseDependsField(f[5]), ...parseDependsField(f[4])],
      provides: parseDependsField(f[6]).flat(),
    });
  }
  return pkgs;
}

/** Parse /etc/os-release into a record. */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].replace(/^"(.*)"$/, "$1");
  }
  return out;
}

/**
 * Add installed Debian packages to `g` with their Depends/Pre-Depends graph.
 * An alternative group resolves to its first installed member, directly or
 * through Provides. Each node keeps its source package (debsbom-style).
 */
export function ingestDpkg(
  g: Graph,
  pkgs: DpkgPackage[],
  distroId: string,
  distroVersion: string,
): void {
  const byName = new Map<string, string>();
  const provider = new Map<string, string>();
  for (const p of pkgs) {
    const purl = makePurl("deb", distroId, p.name, p.version, {
      arch: p.arch,
      distro: distroVersion ? `${distroId}-${distroVersion}` : distroId,
      upstream: p.source !== p.name ? p.source : "",
    });
    addNode(g, {
      ref: purl,
      name: p.name,
      version: p.version,
      ecosystem: "deb",
      purl,
      type: "library",
      origin: "dpkg",
      present: true,
      licenses: [],
      properties: {
        "deb:source": p.source,
        "deb:sourceVersion": p.sourceVersion,
        "deb:arch": p.arch,
      },
      vulns: [],
    });
    if (!byName.has(p.name)) byName.set(p.name, purl);
    for (const v of p.provides) if (!provider.has(v)) provider.set(v, purl);
  }
  for (const p of pkgs) {
    const from = byName.get(p.name)!;
    for (const group of p.depends) {
      for (const alt of group) {
        const to = byName.get(alt) ?? provider.get(alt);
        if (to) {
          addEdge(g, from, to);
          break;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Gap filling: deps.dev and the Go module proxy
// ---------------------------------------------------------------------------

/** Minimal fetch shape, injectable for tests. */
export type Fetcher = (
  url: string,
  init?: { signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/** deps.dev system name for an ecosystem, or undefined when unsupported. */
export const DEPS_DEV_SYSTEM: Record<string, string> = {
  npm: "npm",
  pypi: "pypi",
  cargo: "cargo",
  maven: "maven",
  nuget: "nuget",
};

/** A component reported by deps.dev. */
export interface DepsDevNode {
  name: string;
  version: string;
  relation: string;
}

/** A resolved deps.dev graph: nodes plus index edges. */
export interface DepsDevGraph {
  nodes: DepsDevNode[];
  edges: Array<{ from: number; to: number }>;
}

/** Fetch the resolved dependency graph of one package version from deps.dev. */
export async function fetchDepsDev(
  fetcher: Fetcher,
  baseUrl: string,
  system: string,
  name: string,
  version: string,
  signal?: AbortSignal,
): Promise<DepsDevGraph | { error: string }> {
  const url = `${baseUrl.replace(/\/$/, "")}/v3/systems/${system}/packages/${
    encodeURIComponent(name)
  }/versions/${encodeURIComponent(version)}:dependencies`;
  const r = await fetcher(url, { signal });
  const body = await r.text();
  if (!r.ok) {
    return { error: `deps.dev ${r.status}: ${body.slice(0, 200).trim()}` };
  }
  const doc = JSON.parse(body) as {
    nodes?: Array<
      { versionKey: { name: string; version: string }; relation: string }
    >;
    edges?: Array<{ fromNode: number; toNode: number }>;
  };
  return {
    nodes: (doc.nodes ?? []).map((n) => ({
      name: n.versionKey.name,
      version: n.versionKey.version,
      relation: n.relation,
    })),
    edges: (doc.edges ?? []).map((e) => ({ from: e.fromNode, to: e.toNode })),
  };
}

/** Escape a Go module path for the module proxy (capitals become `!x`). */
export function goEscape(path: string): string {
  return path.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
}

/** Direct (non-`// indirect`) requirements of a go.mod file. */
export function parseGoModRequires(
  text: string,
): Array<{ path: string; version: string }> {
  const out: Array<{ path: string; version: string }> = [];
  let inBlock = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (inBlock) {
      if (line === ")") {
        inBlock = false;
        continue;
      }
      const m = /^(\S+)\s+(\S+)(.*)$/.exec(line);
      if (m && !/\/\/\s*indirect/.test(m[3])) {
        out.push({ path: m[1], version: m[2] });
      }
      continue;
    }
    if (/^require\s*\($/.test(line)) {
      inBlock = true;
      continue;
    }
    const m = /^require\s+(\S+)\s+(\S+)(.*)$/.exec(line);
    if (m && !/\/\/\s*indirect/.test(m[3])) {
      out.push({ path: m[1], version: m[2] });
    }
  }
  return out;
}

/** Fetch a module's go.mod from the Go module proxy. */
export async function fetchGoMod(
  fetcher: Fetcher,
  proxy: string,
  module: string,
  version: string,
  signal?: AbortSignal,
): Promise<string | { error: string }> {
  const url = `${proxy.replace(/\/$/, "")}/${goEscape(module)}/@v/${
    goEscape(version)
  }.mod`;
  const r = await fetcher(url, { signal });
  const body = await r.text();
  if (!r.ok) {
    return { error: `go proxy ${r.status}: ${body.slice(0, 200).trim()}` };
  }
  return body;
}

/** Settings and counters for one gap-fill pass. */
export interface GapFillOptions {
  fetcher: Fetcher;
  depsDevUrl: string;
  goProxy: string;
  maxLookups: number;
  concurrency: number;
  /** Add go.mod requirements missing from the target (package mode). */
  addMissingGo?: boolean;
  signal?: AbortSignal;
}

/** What one gap-fill pass did. */
export interface GapFillResult {
  lookups: number;
  edgesAdded: number;
  nodesAdded: number;
  unresolved: Array<{ ref: string; reason: string }>;
  truncated: boolean;
}

function isFillable(n: GraphNode): boolean {
  if (n.ecosystem === "golang") {
    return n.name !== "stdlib" && n.version !== "" &&
      n.version !== "(devel)";
  }
  return n.ecosystem in DEPS_DEV_SYSTEM && n.version !== "";
}

/** Index installed nodes by ecosystem-qualified name. */
function nameIndex(g: Graph): Map<string, GraphNode[]> {
  const idx = new Map<string, GraphNode[]>();
  for (const n of g.nodes.values()) {
    if (n.ref === g.root) continue;
    const k = nameKey(
      n.ecosystem,
      n.ecosystem === "maven" ? depsDevName(n) : n.name,
    );
    const list = idx.get(k) ?? [];
    list.push(n);
    idx.set(k, list);
  }
  return idx;
}

function pickVersion(cands: GraphNode[], want: string): GraphNode {
  return cands.find((c) => c.version === want) ??
    cands.find((c) => c.present) ?? cands[0];
}

function purlFor(eco: string, name: string, version: string): string {
  if (eco === "maven") {
    const [group, artifact] = name.split(":");
    return makePurl("maven", group, artifact ?? name, version);
  }
  if (eco === "npm" && name.startsWith("@")) {
    const [scope, pkg] = name.split("/");
    return makePurl("npm", scope, pkg, version);
  }
  return makePurl(eco === "golang" ? "golang" : eco, undefined, name, version);
}

/**
 * Close the dependency tree. Every language node with no outgoing edges is
 * looked up — deps.dev for npm/PyPI/Cargo/Maven/NuGet, the module's go.mod
 * for Go — and its direct dependencies are linked to the version present in
 * the target. A dependency the target does not contain is added as a
 * `present: false` node and looked up in turn, until nothing is left or
 * `maxLookups` is reached.
 */
export async function gapFill(
  g: Graph,
  opts: GapFillOptions,
): Promise<GapFillResult> {
  const res: GapFillResult = {
    lookups: 0,
    edgesAdded: 0,
    nodesAdded: 0,
    unresolved: [],
    truncated: false,
  };
  const idx = nameIndex(g);
  const done = new Set<string>();
  const goMainChildren = new Map<string, Set<string>>();

  // A Go main module's flat edges come from syft (every module of the binary
  // hangs off it). Re-derive them from its go.mod; keep the flat set aside.
  for (const n of g.nodes.values()) {
    if (n.ecosystem === "golang" && n.properties["go:mainModule"] === n.name) {
      goMainChildren.set(n.ref, new Set(g.edges.get(n.ref)));
      g.edges.set(n.ref, new Set());
    }
  }

  const queue = (): GraphNode[] =>
    [...g.nodes.values()].filter((n) =>
      !done.has(n.ref) && isFillable(n) && g.edges.get(n.ref)!.size === 0
    );

  const link = (from: GraphNode, eco: string, name: string, ver: string) => {
    const cands = idx.get(nameKey(eco, name));
    let to: GraphNode;
    if (cands && cands.length > 0) {
      to = pickVersion(cands, ver);
    } else {
      if (eco === "golang" && !opts.addMissingGo) return; // pruned from the build
      const purl = purlFor(eco, name, ver);
      to = addNode(g, {
        ref: purl,
        name,
        version: ver,
        ecosystem: eco,
        purl,
        type: "library",
        origin: eco === "golang" ? "go.mod" : "deps.dev",
        present: false,
        licenses: [],
        properties: {},
        vulns: [],
      });
      idx.set(nameKey(eco, name), [to]);
      res.nodesAdded++;
    }
    const before = g.edges.get(from.ref)!.size;
    addEdge(g, from.ref, to.ref);
    if (g.edges.get(from.ref)!.size > before) res.edgesAdded++;
  };

  const lookup = async (n: GraphNode): Promise<void> => {
    if (n.ecosystem === "golang") {
      const mod = await fetchGoMod(
        opts.fetcher,
        opts.goProxy,
        n.name,
        n.version,
        opts.signal,
      );
      if (typeof mod !== "string") {
        res.unresolved.push({ ref: n.ref, reason: mod.error });
        return;
      }
      for (const req of parseGoModRequires(mod)) {
        link(n, "golang", req.path, req.version);
      }
      return;
    }
    const system = DEPS_DEV_SYSTEM[n.ecosystem];
    const dd = await fetchDepsDev(
      opts.fetcher,
      opts.depsDevUrl,
      system,
      depsDevName(n),
      n.version,
      opts.signal,
    );
    if ("error" in dd) {
      res.unresolved.push({ ref: n.ref, reason: dd.error });
      return;
    }
    const self = dd.nodes.findIndex((x) => x.relation === "SELF");
    for (const e of dd.edges) {
      if (e.from !== (self < 0 ? 0 : self)) continue;
      const d = dd.nodes[e.to];
      if (d) link(n, n.ecosystem, d.name, d.version);
    }
  };

  let batch = queue();
  while (batch.length > 0) {
    for (let i = 0; i < batch.length; i += opts.concurrency) {
      if (res.lookups >= opts.maxLookups) {
        res.truncated = true;
        break;
      }
      const slice = batch.slice(
        i,
        i + Math.min(opts.concurrency, opts.maxLookups - res.lookups),
      );
      for (const n of slice) done.add(n.ref);
      res.lookups += slice.length;
      await Promise.all(slice.map((n) =>
        lookup(n).catch((e) => {
          res.unresolved.push({
            ref: n.ref,
            reason: e instanceof Error ? e.message : String(e),
          });
        })
      ));
    }
    if (res.truncated) break;
    batch = queue();
  }

  // Main modules whose go.mod could not be read keep a transitive reduction of
  // syft's flat list: drop a module reachable from another kept module.
  for (const [main, flat] of goMainChildren) {
    const mine = g.edges.get(main)!;
    if (mine.size > 0) {
      // go.mod linked the direct deps; keep any flat module not reachable.
      const reach = reachable(g, [...mine]);
      for (const c of flat) if (!reach.has(c)) mine.add(c);
      continue;
    }
    const kids = [...flat];
    for (const c of kids) {
      const others = reachable(g, kids.filter((k) => k !== c));
      if (!others.has(c)) mine.add(c);
    }
  }
  return res;
}

/** Every ref reachable from `starts` (inclusive). */
export function reachable(g: Graph, starts: string[]): Set<string> {
  const seen = new Set<string>();
  const stack = [...starts];
  while (stack.length > 0) {
    const r = stack.pop()!;
    if (seen.has(r)) continue;
    seen.add(r);
    for (const t of g.edges.get(r) ?? []) if (!seen.has(t)) stack.push(t);
  }
  return seen;
}

/** Longest shortest-path depth from the root (BFS levels). */
export function maxDepth(g: Graph): number {
  const depth = new Map<string, number>([[g.root, 0]]);
  const q = [g.root];
  let max = 0;
  while (q.length > 0) {
    const r = q.shift()!;
    const d = depth.get(r)!;
    for (const t of g.edges.get(r) ?? []) {
      if (!depth.has(t)) {
        depth.set(t, d + 1);
        if (d + 1 > max) max = d + 1;
        q.push(t);
      }
    }
  }
  return max;
}

// ---------------------------------------------------------------------------
// Vulnerabilities (grype JSON)
// ---------------------------------------------------------------------------

/** Attach grype matches to nodes by purl, then by name@version. Returns count. */
export function attachGrype(g: Graph, doc: Record<string, unknown>): number {
  const byPurl = new Map<string, GraphNode>();
  const byNv = new Map<string, GraphNode>();
  for (const n of g.nodes.values()) {
    if (n.purl) byPurl.set(n.purl, n);
    byNv.set(`${n.name}@${n.version}`, n);
  }
  let attached = 0;
  const matches = (doc.matches ?? []) as Array<Record<string, unknown>>;
  for (const m of matches) {
    const a = (m.artifact ?? {}) as Record<string, unknown>;
    const v = (m.vulnerability ?? {}) as Record<string, unknown>;
    const node = byPurl.get(String(a.purl ?? "")) ??
      byNv.get(`${a.name}@${a.version}`);
    if (!node) continue;
    const id = String(v.id ?? "");
    if (node.vulns.some((x) => x.id === id)) continue;
    const fix = (v.fix ?? {}) as Record<string, unknown>;
    const related = (Array.isArray(m.relatedVulnerabilities)
      ? m.relatedVulnerabilities
      : []) as Array<Record<string, unknown>>;
    let severity = String(v.severity || "Unknown");
    let severitySource: Vuln["severitySource"] = "advisory";
    if (severity === "Unknown") {
      const rated = related.find((r) =>
        typeof r.severity === "string" && r.severity !== "" &&
        r.severity !== "Unknown"
      );
      if (rated) {
        severity = String(rated.severity);
        severitySource = "related";
      } else {
        severitySource = "none";
      }
    }
    const description = String(
      v.description || related.find((r) =>
        r.description
      )?.description || "",
    ).replace(/\s+/g, " ").trim();
    node.vulns.push({
      id,
      severity,
      severitySource,
      fixVersions: Array.isArray(fix.versions) ? fix.versions.map(String) : [],
      dataSource: String(v.dataSource ?? ""),
      aliases: related.map((r) => String(r.id ?? "")).filter((x) =>
        x !== "" && x !== id
      ),
      description,
    });
    attached++;
  }
  return attached;
}

const SEVERITY_ORDER = [
  "Critical",
  "High",
  "Medium",
  "Low",
  "Negligible",
  "Unknown",
];

/** Rank of a severity name, Critical first. */
export function severityRank(s: string): number {
  const i = SEVERITY_ORDER.indexOf(s);
  return i < 0 ? SEVERITY_ORDER.length : i;
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

/** Render the graph as CycloneDX 1.6 JSON, with dependencies and vulnerabilities. */
export function toCycloneDx(
  g: Graph,
  meta: {
    toolVersions: Record<string, string>;
    timestamp: string;
    /** Embed the `vulnerabilities` section (a VDR). Default true. */
    includeVulns?: boolean;
  },
): Record<string, unknown> {
  const root = g.nodes.get(g.root)!;
  const comp = (n: GraphNode) => {
    const props = Object.entries(n.properties).map(([name, value]) => ({
      name,
      value,
    }));
    props.push({ name: "swamp-sbom:origin", value: n.origin });
    props.push({ name: "swamp-sbom:present", value: String(n.present) });
    const c: Record<string, unknown> = {
      "bom-ref": n.ref,
      type: n.type,
      name: n.name,
      version: n.version,
      properties: props,
    };
    if (n.purl) c.purl = n.purl;
    if (n.cpes && n.cpes.length > 0) {
      c.cpe = n.cpes[0];
      for (const extra of n.cpes.slice(1)) {
        props.push({ name: "syft:cpe23", value: extra });
      }
    }
    if (n.licenses.length > 0) {
      c.licenses = n.licenses.map((l) =>
        /\s(AND|OR|WITH)\s/.test(l)
          ? { expression: l }
          : { license: { name: l } }
      );
    }
    return c;
  };
  const vulns = new Map<string, { v: Vuln; affects: string[] }>();
  for (const n of g.nodes.values()) {
    for (const v of n.vulns) {
      const e = vulns.get(v.id) ?? { v, affects: [] };
      e.affects.push(n.ref);
      vulns.set(v.id, e);
    }
  }
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    serialNumber: `urn:uuid:${crypto.randomUUID()}`,
    version: 1,
    metadata: {
      timestamp: meta.timestamp,
      tools: {
        components: Object.entries(meta.toolVersions).map((
          [name, version],
        ) => ({
          type: "application",
          name,
          version,
        })),
      },
      component: comp(root),
    },
    components: [...g.nodes.values()].filter((n) => n.ref !== g.root).map(comp),
    dependencies: [...g.nodes.keys()].map((ref) => ({
      ref,
      dependsOn: [...g.edges.get(ref)!],
    })),
    vulnerabilities: meta.includeVulns === false ? undefined : [
      ...vulns.values(),
    ].map(({ v, affects }) => ({
      id: v.id,
      description: v.description || undefined,
      references: v.aliases.length > 0
        ? v.aliases.map((id) => ({ id, source: { name: "alias" } }))
        : undefined,
      source: v.dataSource ? { url: v.dataSource } : undefined,
      ratings: [{ severity: v.severity.toLowerCase() }],
      recommendation: v.fixVersions.length > 0
        ? `fixed in ${v.fixVersions.join(", ")}`
        : undefined,
      affects: affects.map((ref) => ({ ref })),
    })),
  };
}

function vulnTag(n: GraphNode): string {
  if (n.vulns.length === 0) return "";
  const c: Record<string, number> = {};
  for (const v of n.vulns) c[v.severity] = (c[v.severity] ?? 0) + 1;
  const parts = Object.entries(c)
    .sort(([a], [b]) => severityRank(a) - severityRank(b))
    .map(([s, k]) => `${s[0]}${k}`);
  return ` [vulns ${parts.join(" ")}]`;
}

/**
 * Render the graph as an indented text tree. A subtree is expanded once; later
 * references print `(see above)`, so the output stays linear in graph size.
 */
export function renderTree(g: Graph): string {
  const lines: string[] = [];
  const expanded = new Set<string>();
  const label = (n: GraphNode) =>
    `${n.name}@${n.version} (${n.ecosystem}${n.present ? "" : ", declared"})${
      vulnTag(n)
    }`;
  const sortKids = (ref: string) =>
    [...(g.edges.get(ref) ?? [])].sort((a, b) => {
      const na = g.nodes.get(a)!, nb = g.nodes.get(b)!;
      return na.ecosystem.localeCompare(nb.ecosystem) ||
        na.name.localeCompare(nb.name);
    });
  const walk = (ref: string, prefix: string, last: boolean, top: boolean) => {
    const n = g.nodes.get(ref)!;
    const branch = top ? "" : last ? "└── " : "├── ";
    const kids = sortKids(ref);
    const seen = expanded.has(ref) && kids.length > 0;
    lines.push(`${prefix}${branch}${label(n)}${seen ? " (see above)" : ""}`);
    if (seen) return;
    expanded.add(ref);
    const next = top ? "" : prefix + (last ? "    " : "│   ");
    kids.forEach((k, i) => walk(k, next, i === kids.length - 1, false));
  };
  walk(g.root, "", true, true);
  return lines.join("\n") + "\n";
}

/**
 * The graph restricted to components present in the target: a clean SBOM.
 * A path that passed through declared-only nodes becomes a direct edge
 * between the present nodes at its ends, so no dependency is lost.
 */
export function presentOnly(g: Graph): Graph {
  const out = newGraph({ ...g.nodes.get(g.root)! });
  for (const n of g.nodes.values()) {
    if (n.present && n.ref !== g.root) addNode(out, { ...n, vulns: [] });
  }
  for (const from of out.nodes.keys()) {
    const seen = new Set<string>();
    const stack = [...(g.edges.get(from) ?? [])];
    while (stack.length > 0) {
      const r = stack.pop()!;
      if (seen.has(r)) continue;
      seen.add(r);
      if (out.nodes.has(r)) {
        addEdge(out, from, r);
      } else {
        for (const t of g.edges.get(r) ?? []) stack.push(t);
      }
    }
  }
  attachOrphans(out);
  return out;
}

/** What `apt list --installed` says about one package. */
export interface AptFact {
  /** No configured repository offers the installed version (obsolete/local). */
  local: boolean;
  /** Newer version a repository offers, when upgradable. */
  candidate?: string;
}

/** Parse `apt list --installed` lines into facts per package name. */
export function parseAptInstalled(text: string): Map<string, AptFact> {
  const out = new Map<string, AptFact>();
  for (const line of text.split("\n")) {
    const m = /^([^/\s]+)\/\S+\s+\S+\s+\S+\s+\[([^\]]*)\]/.exec(line.trim());
    if (!m) continue;
    const flags = m[2];
    const up = /upgradable to: ([^,\]]+)/.exec(flags);
    out.set(m[1], {
      local: /(^|,)local(,|$)/.test(flags),
      candidate: up ? up[1].trim() : undefined,
    });
  }
  return out;
}

/**
 * The kernel release (`7.0.0-48`) a Debian kernel package belongs to, from its
 * name (`linux-modules-7.0.0-48-generic`) or, for packages built from the
 * kernel source without one (`linux-perf`, `bpftool`), its version
 * (`7.0.0-48.48`, `7.7.0+7.0.0-48.48`). Undefined for non-kernel packages.
 */
export function kernelReleaseOf(
  name: string,
  version: string,
  source: string,
): string | undefined {
  const fromName = /-(\d+\.\d+\.\d+-\d+)(?:-[a-z0-9]+)?$/.exec(name);
  if (/^linux-/.test(name) && fromName) return fromName[1];
  if (
    !/^linux(-signed|-meta|-restricted-modules)?(-(hwe|oem|lowlatency)[a-z0-9.-]*)?$/
      .test(source)
  ) {
    return undefined;
  }
  const fromVer = /(?:^|\+)(\d+\.\d+\.\d+-\d+)\.\d+/.exec(version);
  return fromVer ? fromVer[1] : undefined;
}

/** The kernel release part of `uname -r` (`7.0.0-48-generic` → `7.0.0-48`). */
export function unameRelease(uname: string): string {
  const m = /^(\d+\.\d+\.\d+-\d+)/.exec(uname.trim());
  return m ? m[1] : uname.trim();
}

/**
 * Rebuild a graph from a CycloneDX document this extension wrote (a VDR or an
 * SBOM): components, dependencies, properties and the present flag. The
 * vulnerabilities are dropped, so a fresh grype pass can attach current ones
 * without rebuilding the dependency graph.
 */
export function fromCycloneDx(doc: Record<string, unknown>): Graph {
  const meta = (doc.metadata ?? {}) as Record<string, unknown>;
  const toNode = (c: Record<string, unknown>, isRoot: boolean): GraphNode => {
    const props: Record<string, string> = {};
    const cpes: string[] = [];
    if (typeof c.cpe === "string") cpes.push(c.cpe);
    for (
      const p of (c.properties ?? []) as Array<{ name: string; value: string }>
    ) {
      // syft:cpe23 repeats, one per extra CPE: a map would keep only the last.
      if (p.name === "syft:cpe23") cpes.push(p.value);
      else props[p.name] = p.value;
    }
    const origin =
      (props["swamp-sbom:origin"] ?? (isRoot ? "target" : "scan")) as Origin;
    const present = props["swamp-sbom:present"] !== "false";
    delete props["swamp-sbom:origin"];
    delete props["swamp-sbom:present"];
    const purl = typeof c.purl === "string" ? c.purl : undefined;
    const licenses = ((c.licenses ?? []) as Array<Record<string, unknown>>)
      .map((l) =>
        typeof l.expression === "string" ? l.expression : String(
          (l.license as Record<string, unknown> | undefined)?.name ?? "",
        )
      ).filter((l) => l !== "");
    return {
      ref: String(c["bom-ref"]),
      name: String(c.name ?? ""),
      version: String(c.version ?? ""),
      ecosystem: isRoot
        ? "target"
        : (purl
          ? ecosystemOf(String(props["syft:type"] ?? ""), purl)
          : String(props["syft:type"] ?? "unknown")),
      purl,
      cpes: cpes.length > 0 ? cpes : undefined,
      type: (c.type ?? "library") as GraphNode["type"],
      origin,
      present,
      licenses,
      properties: props,
      vulns: [],
    };
  };
  const rootComp = meta.component as Record<string, unknown> | undefined;
  if (!rootComp) {
    throw new Error("CycloneDX document has no metadata.component");
  }
  const g = newGraph(toNode(rootComp, true));
  for (const c of (doc.components ?? []) as Array<Record<string, unknown>>) {
    addNode(g, toNode(c, false));
  }
  for (
    const d of (doc.dependencies ?? []) as Array<
      { ref: string; dependsOn?: string[] }
    >
  ) {
    for (const t of d.dependsOn ?? []) addEdge(g, d.ref, t);
  }
  return g;
}
