/**
 * Triage for `@magistr/sbom`: put every vulnerability finding in one bucket
 * using only facts from the scan, build the compact per-scan snapshot the
 * timeline keeps, and diff two snapshots.
 *
 * Buckets, checked in this order:
 * - `not-applicable` — the finding provably does not apply: the component is
 *   only declared (not in the target), the Debian source package is already
 *   at or past the fixed version, or a Go advisory only affects other OSes.
 * - `remove` — the component should not be there: a kernel release that is
 *   not running, or a package no configured repository offers any more.
 * - `fix-now` — a fixed version exists and you can get it: the apt candidate
 *   reaches it (hosts), or the fix exists for an image/dir/package target.
 * - `mitigated` — no fix applied, but the advisory's kernel subsystem is a
 *   module that is disabled (blacklisted or `install … /bin/false`).
 * - `mitigate` — no fix available, but the subsystem is a loadable module
 *   that can be disabled.
 * - `wait` — nothing to do yet: no fix upstream, the fix is not in your
 *   repositories yet, or the code is built into the kernel.
 *
 * Every decision carries `evidence`: the facts it rests on.
 *
 * @module
 */

import { type Fetcher, type Graph, type GraphNode } from "./sbom_graph.ts";

/** The six buckets, in decision order. */
export const BUCKETS = [
  "not-applicable",
  "remove",
  "fix-now",
  "mitigated",
  "mitigate",
  "wait",
] as const;

/** One triage bucket. */
export type Bucket = typeof BUCKETS[number];

// ---------------------------------------------------------------------------
// Debian version comparison (deb-version(7))
// ---------------------------------------------------------------------------

function order(c: string): number {
  if (c === "~") return -1;
  if (c === "") return 0;
  if (/[A-Za-z]/.test(c)) return c.charCodeAt(0);
  return c.charCodeAt(0) + 256;
}

function compareFragment(a: string, b: string): number {
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    let first = 0;
    while (
      (i < a.length && !/\d/.test(a[i])) || (j < b.length && !/\d/.test(b[j]))
    ) {
      const ac = i < a.length && !/\d/.test(a[i]) ? a[i] : "";
      const bc = j < b.length && !/\d/.test(b[j]) ? b[j] : "";
      const d = order(ac) - order(bc);
      if (d !== 0) return d;
      if (ac !== "") i++;
      if (bc !== "") j++;
      if (ac === "" && bc === "") break;
    }
    while (a[i] === "0") i++;
    while (b[j] === "0") j++;
    while (i < a.length && /\d/.test(a[i]) && j < b.length && /\d/.test(b[j])) {
      if (!first) first = a.charCodeAt(i) - b.charCodeAt(j);
      i++;
      j++;
    }
    if (i < a.length && /\d/.test(a[i])) return 1;
    if (j < b.length && /\d/.test(b[j])) return -1;
    if (first) return first;
  }
  return 0;
}

function splitDeb(v: string): [number, string, string] {
  const colon = v.indexOf(":");
  const epoch = colon > 0 && /^\d+$/.test(v.slice(0, colon))
    ? Number(v.slice(0, colon))
    : 0;
  const rest = colon > 0 && /^\d+$/.test(v.slice(0, colon))
    ? v.slice(colon + 1)
    : v;
  const dash = rest.lastIndexOf("-");
  return dash >= 0
    ? [epoch, rest.slice(0, dash), rest.slice(dash + 1)]
    : [epoch, rest, ""];
}

/** Compare two Debian versions: negative, 0 or positive like `a - b`. */
export function compareDebVersions(a: string, b: string): number {
  const [ea, ua, ra] = splitDeb(a.trim());
  const [eb, ub, rb] = splitDeb(b.trim());
  if (ea !== eb) return ea - eb;
  return compareFragment(ua, ub) || compareFragment(ra, rb);
}

/** Lowest of the fixed versions (Debian order), or undefined. */
export function minFix(fixes: string[]): string | undefined {
  return [...fixes].sort(compareDebVersions)[0];
}

/** Version without a leading Go-style "v", for comparison. */
function bare(v: string): string {
  return v.replace(/^v(?=\d)/, "");
}

/**
 * The fixed version to move to from `installed`: the lowest fix above the
 * installed version. Advisories list one fix per release line (2.11.55 and
 * 3.7.11), and a lower line's fix is no upgrade. Falls back to the highest
 * fix when none is above.
 */
export function nextFix(
  installed: string,
  fixes: string[],
): string | undefined {
  if (fixes.length === 0) return undefined;
  const sorted = [...fixes].sort((a, b) =>
    compareDebVersions(bare(a), bare(b))
  );
  return sorted.find((f) => compareDebVersions(bare(f), bare(installed)) > 0) ??
    sorted[sorted.length - 1];
}

// ---------------------------------------------------------------------------
// Facts the triage reads
// ---------------------------------------------------------------------------

/** Kernel module facts read from a host. */
export interface ModuleFacts {
  loaded: string[];
  disabled: string[];
  builtin: string[];
  available: string[];
}

/** Everything triage needs besides the graph. */
export interface TriageFacts {
  /** "linux" for images and hosts; undefined when unknown (dirs, packages). */
  targetOs?: string;
  kind: "image" | "path" | "repo" | "package" | "host" | "container";
  runningKernelRelease?: string;
  modules?: ModuleFacts;
  /** Go advisory id → OSes it is limited to (empty = all OSes). */
  goOs?: Map<string, string[]>;
}

/** Normalise a module name the way modprobe does. */
export function moduleName(s: string): string {
  return s.trim().toLowerCase().replace(/-/g, "_");
}

/**
 * The kernel subsystem tokens of an advisory description written in the
 * kernel CVE style ("In the Linux kernel, … resolved: wifi: mt76: …"):
 * the colon-separated prefixes, each split on "/", most specific first.
 */
export function kernelSubsystems(description: string): string[] {
  const m = /resolved:\s*((?:[A-Za-z0-9_./ -]+?:\s*){1,3})/.exec(description);
  if (!m) return [];
  const parts = m[1].split(":").map((p) => p.trim()).filter((p) => p !== "");
  const tokens: string[] = [];
  for (const p of parts) {
    for (const t of p.split("/")) {
      if (/^[A-Za-z0-9_-]+$/.test(t)) tokens.push(moduleName(t));
    }
  }
  return [...new Set(tokens.reverse())];
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Up to `limit` shortest dependency paths from the root to `ref`, each a list
 * of refs root-first. Breadth-first over reversed edges, so the first paths
 * found are the shortest.
 */
export function pathsTo(g: Graph, ref: string, limit = 3): string[][] {
  const parents = new Map<string, string[]>();
  for (const [from, tos] of g.edges) {
    for (const t of tos) {
      const list = parents.get(t) ?? [];
      list.push(from);
      parents.set(t, list);
    }
  }
  const out: string[][] = [];
  const queue: string[][] = [[ref]];
  const seenDepth = new Map<string, number>([[ref, 0]]);
  while (queue.length > 0 && out.length < limit) {
    const path = queue.shift()!;
    const head = path[0];
    if (head === g.root) {
      out.push(path);
      continue;
    }
    for (const p of parents.get(head) ?? []) {
      if (path.includes(p)) continue;
      const d = path.length;
      const best = seenDepth.get(p);
      if (best !== undefined && best < d) continue;
      seenDepth.set(p, d);
      queue.push([p, ...path]);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/** One finding: one vulnerability on one component, with its bucket. */
export interface Finding {
  id: string;
  severity: string;
  ref: string;
  component: string;
  bucket: Bucket;
  action: string;
  evidence: string[];
  fixVersions: string[];
  /** The fixed version chosen for this finding (fix-now). */
  fixTo?: string;
  /** Direct dependency of the target the component comes through. */
  via?: string;
}

function label(n: GraphNode): string {
  return `${n.name}@${n.version}`;
}

/** Classify one vulnerability on one node. Pure. */
export function classify(
  _g: Graph,
  n: GraphNode,
  v: {
    id: string;
    severity: string;
    fixVersions: string[];
    description: string;
  },
  facts: TriageFacts,
): Omit<
  Finding,
  "id" | "severity" | "ref" | "component" | "fixVersions" | "via"
> {
  const fix = n.ecosystem === "deb"
    ? minFix(v.fixVersions)
    : nextFix(n.version, v.fixVersions);
  const p = n.properties;

  // not-applicable ---------------------------------------------------------
  if (!n.present) {
    return {
      bucket: "not-applicable",
      action: "none",
      evidence: ["component is declared by a dependency but not in the target"],
    };
  }
  if (n.ecosystem === "deb" && fix && p["deb:sourceVersion"]) {
    const sv = p["deb:sourceVersion"];
    if (sv !== n.version && compareDebVersions(sv, fix) >= 0) {
      return {
        bucket: "not-applicable",
        action: "none",
        evidence: [
          `source package ${
            p["deb:source"]
          } is at ${sv}, which is >= the fix ${fix}`,
          `the binary version ${n.version} differs from its source version`,
        ],
      };
    }
  }
  const goos = facts.goOs?.get(v.id);
  if (
    goos && goos.length > 0 && facts.targetOs && !goos.includes(facts.targetOs)
  ) {
    return {
      bucket: "not-applicable",
      action: "none",
      evidence: [
        `Go advisory ${v.id} only affects ${
          goos.join(", ")
        }; target OS is ${facts.targetOs}`,
      ],
    };
  }

  // remove ----------------------------------------------------------------
  const rel = p["kernel:release"];
  if (rel && p["kernel:running"] === "false") {
    return {
      bucket: "remove",
      action: `purge kernel ${rel} packages (not running)`,
      evidence: [
        `kernel release ${rel} is installed but the running kernel is ${facts.runningKernelRelease}`,
      ],
    };
  }
  if (p["deb:aptOrigin"] === "local") {
    return {
      bucket: "remove",
      action: `purge ${n.name}`,
      evidence: [`no configured repository offers ${label(n)} any more`],
    };
  }

  // fix-now / wait on a fix that exists ------------------------------------
  if (fix) {
    if (facts.kind === "host" && n.ecosystem === "deb") {
      const cand = p["deb:candidate"];
      if (cand && compareDebVersions(cand, fix) >= 0) {
        return {
          bucket: "fix-now",
          action: rel
            ? `apt upgrade (kernel ${cand}, then reboot)`
            : `apt upgrade ${n.name} (to ${cand})`,
          evidence: [`apt candidate ${cand} >= fix ${fix}`],
        };
      }
      return {
        bucket: "wait",
        action: "wait for the fix to reach your repositories",
        evidence: [
          `fixed upstream in ${fix}`,
          cand
            ? `apt candidate ${cand} is below the fix`
            : "apt offers no newer version",
        ],
      };
    }
    return {
      bucket: "fix-now",
      action: `upgrade ${n.name} to >= ${fix}`,
      fixTo: fix,
      evidence: [
        `fixed in ${
          v.fixVersions.join(", ")
        }; next fix above ${n.version} is ${fix}`,
      ],
    };
  }

  // mitigation through kernel modules --------------------------------------
  if (rel && facts.modules) {
    const m = facts.modules;
    const disabled = new Set(m.disabled.map(moduleName));
    const builtin = new Set(m.builtin.map(moduleName));
    const available = new Set(m.available.map(moduleName));
    const loaded = new Set(m.loaded.map(moduleName));
    for (const t of kernelSubsystems(v.description)) {
      if (disabled.has(t)) {
        return {
          bucket: "mitigated",
          action: "none",
          evidence: [
            `advisory subsystem "${t}" is a kernel module`,
            `module ${t} is disabled (modprobe blacklist/install or module_blacklist=)`,
          ],
        };
      }
      if (builtin.has(t)) {
        return {
          bucket: "wait",
          action: "wait for a kernel with the fix",
          evidence: [`advisory subsystem "${t}" is built into the kernel`],
        };
      }
      if (available.has(t)) {
        return {
          bucket: "mitigate",
          action: `disable module ${t}`,
          evidence: [
            `advisory subsystem "${t}" is a loadable module`,
            loaded.has(t)
              ? `module ${t} is loaded now: check what uses it first`
              : `module ${t} is not loaded now, but can be autoloaded`,
          ],
        };
      }
    }
  }

  return {
    bucket: "wait",
    action: "wait for an upstream fix",
    evidence: ["no fixed version is published"],
  };
}

/** Classify every finding of the graph. */
export function triage(g: Graph, facts: TriageFacts): Finding[] {
  const rootKids = new Set(g.edges.get(g.root) ?? []);
  const out: Finding[] = [];
  for (const n of g.nodes.values()) {
    if (n.vulns.length === 0) continue;
    let via: string | undefined;
    if (!rootKids.has(n.ref)) {
      const path = pathsTo(g, n.ref, 1)[0];
      if (path && path.length > 2) {
        const d = g.nodes.get(path[1]);
        if (d) via = label(d);
      }
    }
    for (const v of n.vulns) {
      const c = classify(g, n, v, facts);
      out.push({
        id: v.id,
        severity: v.severity,
        ref: n.ref,
        component: label(n),
        fixVersions: v.fixVersions,
        via,
        ...c,
      });
    }
  }
  // One action per component: the highest fix any of its findings needs.
  const need = new Map<string, string>();
  for (const f of out) {
    if (f.bucket !== "fix-now" || !f.fixTo) continue;
    const have = need.get(f.ref);
    if (!have || compareDebVersions(bare(f.fixTo), bare(have)) > 0) {
      need.set(f.ref, f.fixTo);
    }
  }
  for (const f of out) {
    const to = need.get(f.ref);
    if (f.bucket === "fix-now" && f.fixTo && to) {
      const name = g.nodes.get(f.ref)?.name ?? f.component;
      f.action = `upgrade ${name} to >= ${to}${f.via ? ` (via ${f.via})` : ""}`;
    }
  }
  return out;
}

/** One suggested action with what it clears. */
export interface ActionGroup {
  bucket: Bucket;
  action: string;
  findings: number;
  uniqueVulns: number;
  critical: number;
  high: number;
}

/** Group findings by action, biggest critical/high reduction first. */
export function groupActions(findings: Finding[]): ActionGroup[] {
  const by = new Map<
    string,
    { b: Bucket; ids: Map<string, string>; n: number }
  >();
  for (const f of findings) {
    if (f.action === "none") continue;
    const k = `${f.bucket}\u0000${f.action}`;
    const e = by.get(k) ?? { b: f.bucket, ids: new Map(), n: 0 };
    e.ids.set(f.id, f.severity);
    e.n++;
    by.set(k, e);
  }
  return [...by.entries()].map(([k, e]) => {
    const sev = [...e.ids.values()];
    return {
      bucket: e.b,
      action: k.split("\u0000")[1],
      findings: e.n,
      uniqueVulns: e.ids.size,
      critical: sev.filter((s) => s === "Critical").length,
      high: sev.filter((s) => s === "High").length,
    };
  }).sort((a, b) =>
    b.critical - a.critical || b.high - a.high || b.uniqueVulns - a.uniqueVulns
  );
}

// ---------------------------------------------------------------------------
// Go advisory OS facts
// ---------------------------------------------------------------------------

/**
 * OS restrictions of Go advisories from the Go vulnerability database: for
 * each `GO-…` id, the union of `goos` over its affected imports (empty when
 * any import is unrestricted). Failures leave the id out (no claim made).
 */
export async function fetchGoOs(
  fetcher: Fetcher,
  ids: string[],
  signal?: AbortSignal,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  await Promise.all(
    [...new Set(ids)].filter((id) => /^GO-\d{4}-\d+$/.test(id))
      .map(async (id) => {
        try {
          const r = await fetcher(`https://vuln.go.dev/ID/${id}.json`, {
            signal,
          });
          if (!r.ok) return;
          const doc = JSON.parse(await r.text()) as {
            affected?: Array<
              { ecosystem_specific?: { imports?: Array<{ goos?: string[] }> } }
            >;
          };
          const oses = new Set<string>();
          let unrestricted = false;
          for (const a of doc.affected ?? []) {
            const imports = a.ecosystem_specific?.imports ?? [];
            if (imports.length === 0) unrestricted = true;
            for (const i of imports) {
              if (!i.goos || i.goos.length === 0) unrestricted = true;
              for (const o of i.goos ?? []) oses.add(o);
            }
          }
          out.set(id, unrestricted ? [] : [...oses].sort());
        } catch {
          // no claim without the fact
        }
      }),
  );
  return out;
}

// ---------------------------------------------------------------------------
// Snapshot (kept for the timeline) and diff
// ---------------------------------------------------------------------------

/** Compact per-scan record kept for the timeline. */
export interface Snapshot {
  target: string;
  scannedAt: string;
  components: string[];
  /** [id, severity, bucket, component indexes] per unique vulnerability+bucket. */
  findings: Array<[string, string, Bucket, number[]]>;
  buckets: Record<Bucket, { findings: number; uniqueVulns: number }>;
  bySeverity: Record<string, number>;
  host?: { runningKernel: string; kernels: string[] };
  asset?: { name: string; version: string; observed: "running" | "artifact" };
}

/** Build the snapshot of one scan. */
export function buildSnapshot(
  g: Graph,
  findings: Finding[],
  meta: {
    target: string;
    scannedAt: string;
    asset?: Snapshot["asset"];
    runningKernel?: string;
    kernels?: string[];
  },
): Snapshot {
  const components = [...g.nodes.values()]
    .filter((n) => n.ref !== g.root && n.present)
    .map((n) => n.purl ?? `${n.name}@${n.version}`)
    .sort();
  const index = new Map(components.map((c, i) => [c, i]));
  const grouped = new Map<string, [string, string, Bucket, number[]]>();
  const buckets = Object.fromEntries(
    BUCKETS.map((b) => [b, { findings: 0, uniqueVulns: 0 }]),
  ) as Snapshot["buckets"];
  const uniq = new Map<Bucket, Set<string>>();
  const bySeverity: Record<string, number> = {};
  for (const f of findings) {
    const n = g.nodes.get(f.ref);
    const key = n?.purl ?? f.component;
    const k = `${f.id}\u0000${f.bucket}`;
    const e = grouped.get(k) ?? [f.id, f.severity, f.bucket, []];
    const i = index.get(key);
    if (i !== undefined) e[3].push(i);
    grouped.set(k, e);
    buckets[f.bucket].findings++;
    const s = uniq.get(f.bucket) ?? new Set();
    s.add(f.id);
    uniq.set(f.bucket, s);
    bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
  }
  for (const [b, s] of uniq) buckets[b].uniqueVulns = s.size;
  return {
    target: meta.target,
    scannedAt: meta.scannedAt,
    components,
    findings: [...grouped.values()].sort((a, b) => a[0].localeCompare(b[0])),
    buckets,
    bySeverity,
    asset: meta.asset,
    host: meta.runningKernel
      ? { runningKernel: meta.runningKernel, kernels: meta.kernels ?? [] }
      : undefined,
  };
}

/** What changed between two snapshots. */
export interface SnapshotDiff {
  from: string;
  to: string;
  componentsAdded: string[];
  componentsRemoved: string[];
  vulnsNew: Array<{ id: string; severity: string; bucket: Bucket }>;
  vulnsGone: Array<{ id: string; severity: string; bucket: Bucket }>;
  bucketMoves: Array<
    { id: string; severity: string; from: Bucket; to: Bucket }
  >;
  hostChanges: string[];
}

function bucketOf(
  s: Snapshot,
): Map<string, { severity: string; bucket: Bucket }> {
  // A vuln can sit in several buckets (different components); keep the most
  // actionable one so a move is reported once.
  const rank = (b: Bucket) =>
    ["fix-now", "mitigate", "remove", "wait", "mitigated", "not-applicable"]
      .indexOf(b);
  const m = new Map<string, { severity: string; bucket: Bucket }>();
  for (const [id, severity, bucket] of s.findings) {
    const have = m.get(id);
    if (!have || rank(bucket) < rank(have.bucket)) {
      m.set(id, { severity, bucket });
    }
  }
  return m;
}

/** Diff two snapshots of the same target. */
export function diffSnapshots(a: Snapshot, b: Snapshot): SnapshotDiff {
  const ca = new Set(a.components), cb = new Set(b.components);
  const va = bucketOf(a), vb = bucketOf(b);
  const out: SnapshotDiff = {
    from: a.scannedAt,
    to: b.scannedAt,
    componentsAdded: [...cb].filter((c) => !ca.has(c)).sort(),
    componentsRemoved: [...ca].filter((c) => !cb.has(c)).sort(),
    vulnsNew: [],
    vulnsGone: [],
    bucketMoves: [],
    hostChanges: [],
  };
  for (const [id, x] of vb) {
    const y = va.get(id);
    if (!y) out.vulnsNew.push({ id, ...x });
    else if (y.bucket !== x.bucket) {
      out.bucketMoves.push({
        id,
        severity: x.severity,
        from: y.bucket,
        to: x.bucket,
      });
    }
  }
  for (const [id, y] of va) if (!vb.has(id)) out.vulnsGone.push({ id, ...y });
  if (a.host && b.host && a.host.runningKernel !== b.host.runningKernel) {
    out.hostChanges.push(
      `running kernel ${a.host.runningKernel} -> ${b.host.runningKernel}`,
    );
  }
  if (a.host && b.host) {
    const ka = new Set(a.host.kernels), kb = new Set(b.host.kernels);
    for (const k of kb) {
      if (!ka.has(k)) out.hostChanges.push(`kernel ${k} installed`);
    }
    for (const k of ka) {
      if (!kb.has(k)) out.hostChanges.push(`kernel ${k} removed`);
    }
  }
  const bySev = (x: { severity: string }, y: { severity: string }) =>
    ["Critical", "High", "Medium", "Low", "Negligible", "Unknown"].indexOf(
      x.severity,
    ) -
    ["Critical", "High", "Medium", "Low", "Negligible", "Unknown"].indexOf(
      y.severity,
    );
  out.vulnsNew.sort(bySev);
  out.vulnsGone.sort(bySev);
  out.bucketMoves.sort(bySev);
  return out;
}
