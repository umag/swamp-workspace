/**
 * Pure data logic for the SBOM Explorer: timeline rows, version matching,
 * the findings map hierarchy and snapshot diffs. No React, no SDK, so
 * `bun test` covers all of it.
 */

export const SEVERITIES = [
  "Critical",
  "High",
  "Medium",
  "Low",
  "Negligible",
  "Unknown",
] as const;

export const SEVERITY_COLOR: Record<string, string> = {
  Critical: "var(--swamp-danger)",
  High: "#ea7a1e",
  Medium: "#d6b01c",
  Low: "#5b8fd6",
  Negligible: "#8c96a3",
  Unknown: "#a678d6",
};

export const BUCKETS = [
  "fix-now",
  "mitigate",
  "remove",
  "wait",
  "mitigated",
  "not-applicable",
] as const;
export type Bucket = typeof BUCKETS[number];

export const BUCKET_LABEL: Record<Bucket, string> = {
  "fix-now": "Fix now",
  mitigate: "Can mitigate",
  remove: "Remove",
  wait: "Wait (nothing to do)",
  mitigated: "Already mitigated",
  "not-applicable": "Not applicable",
};

export const BUCKET_COLOR: Record<Bucket, string> = {
  "fix-now": "var(--swamp-success)",
  mitigate: "#2f9e9e",
  remove: "#5b8fd6",
  wait: "#8c96a3",
  mitigated: "#6b7a8f",
  "not-applicable": "#b8c0cc",
};

/** One scan of one target, as the timeline shows it. */
export interface ScanPoint {
  key: string;
  target: string;
  version: number;
  createdAt: string;
  runId: string;
  workflowName: string;
  components: number;
  bySeverity: Record<string, number>;
  buckets?: Record<string, { findings: number; uniqueVulns: number }>;
  runningKernel?: string;
  asset?: { name: string; version: string; observed: "running" | "artifact" };
  placement?: {
    host: string;
    group?: string;
    groupKind?: "compose" | "unraid" | "standalone";
    service?: string;
    container?: string;
  };
}

/** Turn projected `data.query` rows into scan points grouped by target. */
export function toScanPoints(
  rows: Record<string, unknown>[],
): Map<string, ScanPoint[]> {
  const by = new Map<string, ScanPoint[]>();
  for (const r of rows) {
    const target = String(r.target ?? "");
    if (target === "") continue;
    const p: ScanPoint = {
      key: String(r.name ?? ""),
      target,
      version: Number(r.version ?? 0),
      createdAt: String(r.createdAt ?? ""),
      runId: String(r.runId ?? ""),
      workflowName: String(r.workflowName ?? ""),
      components: Number(r.components ?? 0),
      bySeverity: (r.bySeverity ?? {}) as Record<string, number>,
      buckets: (r.buckets ?? undefined) as ScanPoint["buckets"],
      runningKernel: r.runningKernel ? String(r.runningKernel) : undefined,
      asset: (r.asset ?? undefined) as ScanPoint["asset"],
      placement: (r.placement ?? undefined) as ScanPoint["placement"],
    };
    const list = by.get(target) ?? [];
    list.push(p);
    by.set(target, list);
  }
  for (const list of by.values()) {
    list.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  return by;
}

/** Total matches of a scan point. */
export function total(p: ScanPoint): number {
  return Object.values(p.bySeverity).reduce((a, b) => a + b, 0);
}

/**
 * The version written by the same scan as `at`: the latest version created
 * no later than `at` plus a small slack (files are written seconds before the
 * summary). Undefined when none is that old.
 */
export function versionAt(
  versions: Array<{ version: number; createdAt: string }>,
  at: string,
  slackMs = 120_000,
): number | undefined {
  const limit = Date.parse(at) + slackMs;
  let best: { version: number; t: number } | undefined;
  for (const v of versions) {
    const t = Date.parse(v.createdAt);
    if (t <= limit && (!best || t > best.t)) best = { version: v.version, t };
  }
  return best?.version;
}

/** One triage finding, as the scan writes it to `<key>.triage`. */
export interface Finding {
  id: string;
  severity: string;
  ref: string;
  component: string;
  bucket: Bucket;
  action: string;
  evidence: string[];
  fixVersions: string[];
  fixTo?: string;
  via?: string;
}

/** A node of the findings map: bucket → direct dependency → component. */
export interface MapNode {
  name: string;
  value?: number;
  worst?: string;
  bucket?: Bucket;
  children?: MapNode[];
}

function worse(a: string | undefined, b: string): string {
  if (!a) return b;
  return SEVERITIES.indexOf(b as typeof SEVERITIES[number]) <
      SEVERITIES.indexOf(a as typeof SEVERITIES[number])
    ? b
    : a;
}

/**
 * The findings map: one branch per bucket, then the direct dependency each
 * finding comes through (or the component itself when it is direct), then
 * the component. Leaf value = unique vulnerabilities on that component.
 */
export function buildMap(findings: Finding[]): MapNode {
  const tree = new Map<Bucket, Map<string, Map<string, Map<string, string>>>>();
  for (const f of findings) {
    const b = tree.get(f.bucket) ?? new Map();
    const group = f.via ?? f.component;
    const g = b.get(group) ?? new Map();
    const c = g.get(f.component) ?? new Map<string, string>();
    c.set(f.id, f.severity);
    g.set(f.component, c);
    b.set(group, g);
    tree.set(f.bucket, b);
  }
  const root: MapNode = { name: "findings", children: [] };
  for (const bucket of BUCKETS) {
    const b = tree.get(bucket);
    if (!b) continue;
    const bn: MapNode = { name: BUCKET_LABEL[bucket], bucket, children: [] };
    for (const [group, comps] of b) {
      const gn: MapNode = { name: group, bucket, children: [] };
      for (const [comp, ids] of comps) {
        let w: string | undefined;
        for (const s of ids.values()) w = worse(w, s);
        gn.children!.push({ name: comp, value: ids.size, worst: w, bucket });
        gn.worst = worse(gn.worst, w!);
      }
      bn.worst = worse(bn.worst, gn.worst!);
      bn.children!.push(gn);
    }
    root.children!.push(bn);
  }
  return root;
}

/** The compact snapshot the scan keeps for the timeline. */
export interface Snapshot {
  scannedAt: string;
  components: string[];
  findings: Array<[string, string, Bucket, number[]]>;
  host?: { runningKernel: string; kernels: string[] };
}

/** What changed between two snapshots. */
export interface Diff {
  componentsAdded: string[];
  componentsRemoved: string[];
  vulnsNew: Array<{ id: string; severity: string; bucket: Bucket }>;
  vulnsGone: Array<{ id: string; severity: string; bucket: Bucket }>;
  bucketMoves: Array<{ id: string; severity: string; from: Bucket; to: Bucket }>;
  hostChanges: string[];
}

const ACTIONABLE: Bucket[] = [
  "fix-now",
  "mitigate",
  "remove",
  "wait",
  "mitigated",
  "not-applicable",
];

function vulnBuckets(s: Snapshot) {
  const m = new Map<string, { severity: string; bucket: Bucket }>();
  for (const [id, severity, bucket] of s.findings) {
    const have = m.get(id);
    if (!have || ACTIONABLE.indexOf(bucket) < ACTIONABLE.indexOf(have.bucket)) {
      m.set(id, { severity, bucket });
    }
  }
  return m;
}

const sevRank = (s: string) =>
  SEVERITIES.indexOf(s as typeof SEVERITIES[number]);

/** Diff two snapshots (same rules as the behavior's `diff` method). */
export function diffSnapshots(a: Snapshot, b: Snapshot): Diff {
  const ca = new Set(a.components), cb = new Set(b.components);
  const va = vulnBuckets(a), vb = vulnBuckets(b);
  const d: Diff = {
    componentsAdded: [...cb].filter((c) => !ca.has(c)).sort(),
    componentsRemoved: [...ca].filter((c) => !cb.has(c)).sort(),
    vulnsNew: [],
    vulnsGone: [],
    bucketMoves: [],
    hostChanges: [],
  };
  for (const [id, x] of vb) {
    const y = va.get(id);
    if (!y) d.vulnsNew.push({ id, ...x });
    else if (y.bucket !== x.bucket) {
      d.bucketMoves.push({ id, severity: x.severity, from: y.bucket, to: x.bucket });
    }
  }
  for (const [id, y] of va) if (!vb.has(id)) d.vulnsGone.push({ id, ...y });
  if (a.host && b.host) {
    if (a.host.runningKernel !== b.host.runningKernel) {
      d.hostChanges.push(
        `running kernel ${a.host.runningKernel} → ${b.host.runningKernel}`,
      );
    }
    const ka = new Set(a.host.kernels), kb = new Set(b.host.kernels);
    for (const k of kb) if (!ka.has(k)) d.hostChanges.push(`kernel ${k} installed`);
    for (const k of ka) if (!kb.has(k)) d.hostChanges.push(`kernel ${k} removed`);
  }
  const by = (x: { severity: string }, y: { severity: string }) =>
    sevRank(x.severity) - sevRank(y.severity);
  d.vulnsNew.sort(by);
  d.vulnsGone.sort(by);
  d.bucketMoves.sort(by);
  return d;
}

/** Severity counts from a scan point in display order, zeros dropped. */
export function severityParts(p: ScanPoint): Array<[string, number]> {
  return SEVERITIES.map((s) => [s, p.bySeverity[s] ?? 0] as [string, number])
    .filter(([, n]) => n > 0);
}

/** Image repository of a reference (same rules as the behavior). */
export function imageRepository(ref: string): string {
  let r = ref.replace(/^(registry|docker|podman|oci-archive|docker-archive):/, "");
  r = r.split("@")[0];
  const slash = r.lastIndexOf("/");
  const colon = r.lastIndexOf(":");
  if (colon > slash) r = r.slice(0, colon);
  return r.replace(/^(index\.)?docker\.io\//, "").replace(/^library\//, "")
    .toLowerCase();
}

/**
 * Asset name and version of a scan. Scans that recorded `asset` use it;
 * older scans derive it from the target the same way the behavior does.
 */
export function assetOfPoint(p: ScanPoint): {
  name: string;
  version: string;
  observed: "running" | "artifact";
} {
  if (p.asset) return p.asset;
  const t = p.target;
  if (t.startsWith("pkg:")) {
    const m = /^pkg:([^/]+)\/(.+)@([^?#]+)/.exec(t);
    if (m) {
      return {
        name: `${m[1]}/${decodeURIComponent(m[2])}`,
        version: m[3],
        observed: "artifact",
      };
    }
  }
  if (t.startsWith("ssh://")) {
    return {
      name: new URL(t).hostname,
      version: p.runningKernel ?? "",
      observed: "running",
    };
  }
  if (/^(\/|\.|~|dir:|git\+|git@|https?:)/.test(t)) {
    return { name: t, version: "", observed: "artifact" };
  }
  const r = t.replace(/^(image|registry|docker):/, "");
  const name = r.split("@")[0];
  const slash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  return {
    name: imageRepository(r),
    version: colon > slash ? name.slice(colon + 1) : "",
    observed: "artifact",
  };
}

/** Group scan points by asset, each group sorted by time. */
export function groupByAsset(
  byTarget: Map<string, ScanPoint[]>,
): Map<string, ScanPoint[]> {
  const out = new Map<string, ScanPoint[]>();
  for (const list of byTarget.values()) {
    for (const p of list) {
      const a = assetOfPoint(p);
      const g = out.get(a.name) ?? [];
      g.push(p);
      out.set(a.name, g);
    }
  }
  for (const g of out.values()) {
    g.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  return out;
}

/** Where the version changes between consecutive scans of one asset. */
export interface VersionChange {
  index: number;
  /** "observed": both scans saw the running thing; "baseline": the earlier one is an image/artifact scan. */
  kind: "observed" | "baseline";
  from: string;
  to: string;
  before: ScanPoint;
  after: ScanPoint;
  delta: Record<string, number>;
}

/**
 * Version changes of an asset. When it has running observations (a
 * container or host), only those count, plus the last image/artifact scan
 * before the first running one as a baseline; image-tag scans taken later
 * are what-ifs, not history. Without running observations every scan counts.
 */
export function versionChanges(points: ScanPoint[]): VersionChange[] {
  const running = points
    .map((p, i) => ({ p, i }))
    .filter(({ p }) => assetOfPoint(p).observed === "running");
  let seq = points.map((p, i) => ({ p, i }));
  if (running.length > 0) {
    const first = running[0].i;
    const base = points
      .map((p, i) => ({ p, i }))
      .filter(({ p, i }) => i < first && assetOfPoint(p).observed !== "running")
      .at(-1);
    seq = base ? [base, ...running] : running;
  }
  const out: VersionChange[] = [];
  for (let k = 1; k < seq.length; k++) {
    const before = seq[k - 1].p, after = seq[k].p;
    const a = assetOfPoint(before), b = assetOfPoint(after);
    if (a.version === b.version) continue;
    const delta: Record<string, number> = {};
    for (const s of SEVERITIES) {
      const d = (after.bySeverity[s] ?? 0) - (before.bySeverity[s] ?? 0);
      if (d !== 0) delta[s] = d;
    }
    out.push({
      index: seq[k].i,
      kind: a.observed === "running" ? "observed" : "baseline",
      from: a.version,
      to: b.version,
      before,
      after,
      delta,
    });
  }
  return out;
}
