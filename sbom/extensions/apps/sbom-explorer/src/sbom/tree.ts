/**
 * The target tree of the explorer: host → group (compose project, Unraid
 * templates, standalone) → service → container → software. Built from the
 * latest scan of each target; pure, so `bun test` covers it.
 */
import { assetOfPoint, type Finding, type ScanPoint, SEVERITIES } from "./model.ts";

export type NodeKind = "host" | "group" | "service" | "container" | "software";

export interface TreeNode {
  id: string;
  kind: NodeKind;
  label: string;
  /** Version shown next to the label (container, host). */
  version?: string;
  /** Scan target whose timeline this node opens (host scan, container, artifact). */
  target?: string;
  /** Latest scans of every target under this node, for the totals. */
  latest: ScanPoint[];
  children: TreeNode[];
}

/** Where a scan target runs, from the scan or, for older scans, its target. */
export interface Placement {
  host: string;
  group?: string;
  groupKind?: "compose" | "unraid" | "standalone";
  service?: string;
  container?: string;
}

export const UNGROUPED = "not grouped yet (next scan)";
export const ARTIFACTS = "images and packages";

export function placementOfPoint(p: ScanPoint): Placement {
  if (p.placement) return p.placement;
  const t = p.target;
  const c = /^container\+ssh:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+)$/.exec(t);
  if (c) return { host: c[1], group: UNGROUPED, service: c[2], container: c[2] };
  if (t.startsWith("ssh://")) return { host: new URL(t).hostname };
  return { host: ARTIFACTS, group: assetOfPoint(p).name };
}

/** Latest scan of each target. */
export function latestByTarget(points: ScanPoint[]): Map<string, ScanPoint> {
  const out = new Map<string, ScanPoint>();
  for (const p of points) {
    const have = out.get(p.target);
    if (!have || p.createdAt > have.createdAt) out.set(p.target, p);
  }
  return out;
}

const GROUP_ORDER = ["compose", "unraid", "standalone", undefined];

function child(
  parent: TreeNode,
  id: string,
  kind: NodeKind,
  label: string,
): TreeNode {
  let n = parent.children.find((c) => c.id === id);
  if (!n) {
    n = { id, kind, label, latest: [], children: [] };
    parent.children.push(n);
  }
  return n;
}

/** Build the tree from every scan point (any order). */
export function buildTargetTree(points: ScanPoint[]): TreeNode {
  const root: TreeNode = { id: "root", kind: "group", label: "all", latest: [], children: [] };
  const kinds = new Map<string, Placement["groupKind"]>();
  for (const p of latestByTarget(points).values()) {
    const pl = placementOfPoint(p);
    const a = assetOfPoint(p);
    root.latest.push(p);
    const host = child(root, `h:${pl.host}`, "host", pl.host);
    host.latest.push(p);
    if (!pl.group) {
      // The host scan itself: the host node opens its timeline.
      host.target = p.target;
      host.version = a.version;
      continue;
    }
    const gid = `g:${pl.host}/${pl.group}`;
    const group = child(host, gid, "group", pl.group);
    kinds.set(gid, pl.groupKind);
    group.latest.push(p);
    let parent = group;
    if (pl.service && pl.container && pl.service !== pl.container) {
      parent = child(group, `s:${gid}/${pl.service}`, "service", pl.service);
      parent.latest.push(p);
    }
    const leaf = child(
      parent,
      `c:${p.target}`,
      "container",
      pl.container ?? a.name,
    );
    leaf.target = p.target;
    leaf.version = a.name === leaf.label ? a.version : `${a.name} ${a.version}`.trim();
    leaf.latest.push(p);
  }
  const sort = (n: TreeNode) => {
    n.children.sort((x, y) => {
      if (x.kind === "group" && y.kind === "group") {
        const d = GROUP_ORDER.indexOf(kinds.get(x.id)) -
          GROUP_ORDER.indexOf(kinds.get(y.id));
        if (d !== 0) return d;
      }
      if (x.label === ARTIFACTS) return 1;
      if (y.label === ARTIFACTS) return -1;
      return x.label.localeCompare(y.label, undefined, { sensitivity: "base" });
    });
    n.children.forEach(sort);
  };
  sort(root);
  return root;
}

/** Find a node by id. */
export function findNode(n: TreeNode, id: string): TreeNode | undefined {
  if (n.id === id) return n;
  for (const c of n.children) {
    const f = findNode(c, id);
    if (f) return f;
  }
  return undefined;
}

/** Ids from the root to `id` (excluding the root), or [] when absent. */
export function pathTo(n: TreeNode, id: string): string[] {
  if (n.id === id) return [];
  for (const c of n.children) {
    if (c.id === id) return [c.id];
    const p = pathTo(c, id);
    if (p.length > 0) return [c.id, ...p];
  }
  return [];
}

/** Summed severities and buckets over the latest scans under a node. */
export function totals(n: TreeNode) {
  const bySeverity: Record<string, number> = {};
  const buckets: Record<string, { findings: number; uniqueVulns: number }> = {};
  for (const p of n.latest) {
    for (const [s, v] of Object.entries(p.bySeverity)) {
      bySeverity[s] = (bySeverity[s] ?? 0) + v;
    }
    for (const [b, v] of Object.entries(p.buckets ?? {})) {
      const t = buckets[b] ?? { findings: 0, uniqueVulns: 0 };
      t.findings += v.findings;
      t.uniqueVulns += v.uniqueVulns;
      buckets[b] = t;
    }
  }
  return { bySeverity, buckets, targets: n.latest.length };
}

/** Software inside a container: the direct dependency findings come through. */
export interface Software {
  name: string;
  findings: number;
  uniqueVulns: number;
  critical: number;
  high: number;
  worst: string;
}

export function softwareOf(findings: Finding[]): Software[] {
  const by = new Map<string, Map<string, string>>();
  const count = new Map<string, number>();
  for (const f of findings) {
    const name = f.via ?? f.component;
    const ids = by.get(name) ?? new Map<string, string>();
    ids.set(f.id, f.severity);
    by.set(name, ids);
    count.set(name, (count.get(name) ?? 0) + 1);
  }
  const rank = (s: string) => {
    const i = SEVERITIES.indexOf(s as typeof SEVERITIES[number]);
    return i < 0 ? SEVERITIES.length : i;
  };
  return [...by].map(([name, ids]) => {
    const sev = [...ids.values()];
    return {
      name,
      findings: count.get(name)!,
      uniqueVulns: ids.size,
      critical: sev.filter((s) => s === "Critical").length,
      high: sev.filter((s) => s === "High").length,
      worst: sev.reduce((w, s) => (rank(s) < rank(w) ? s : w), "Unknown"),
    };
  }).sort((a, b) =>
    b.critical - a.critical || b.high - a.high ||
    b.uniqueVulns - a.uniqueVulns || a.name.localeCompare(b.name)
  );
}
