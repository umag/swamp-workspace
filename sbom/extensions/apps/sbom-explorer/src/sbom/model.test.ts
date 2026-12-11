import { expect, test } from "bun:test";
import {
  assetOfPoint,
  buildMap,
  diffSnapshots,
  groupByAsset,
  type ScanPoint,
  versionAt,
  versionChanges,
} from "./model.ts";

const pt = (
  target: string,
  createdAt: string,
  sev: Record<string, number>,
  asset?: ScanPoint["asset"],
): ScanPoint => ({
  key: target,
  target,
  version: 1,
  createdAt,
  runId: "",
  workflowName: "",
  components: 1,
  bySeverity: sev,
  asset,
});

test("assets: tags of one image share a timeline; packages and hosts derive too", () => {
  expect(assetOfPoint(pt("traefik:v3.6", "t", {})).name).toBe("traefik");
  expect(assetOfPoint(pt("registry:docker.io/library/traefik:v3.7", "t", {})).name)
    .toBe("traefik");
  expect(assetOfPoint(pt("pkg:npm/express@4.21.2", "t", {}))).toEqual({
    name: "npm/express",
    version: "4.21.2",
    observed: "artifact",
  });
  expect(assetOfPoint(pt("ssh://root@h1", "t", {})).observed).toBe("running");
  const g = groupByAsset(
    new Map([
      ["traefik:v3.6", [pt("traefik:v3.6", "2026-12-11T10:00:00Z", {})]],
      ["traefik:v3.7.22", [pt("traefik:v3.7.22", "2026-12-11T09:00:00Z", {})]],
    ]),
  );
  expect([...g.keys()]).toEqual(["traefik"]);
  expect(g.get("traefik")!.map((p) => p.target)).toEqual([
    "traefik:v3.7.22",
    "traefik:v3.6",
  ]);
});

test("version changes: running observations only, with the last image scan as baseline", () => {
  const run = (v: string) => ({ name: "traefik", version: v, observed: "running" as const });
  const points = [
    pt("traefik:v3.6", "2026-12-11T10:00:00Z", { Critical: 16, High: 94 }),
    pt("traefik:v3.7.22", "2026-12-11T10:30:00Z", { High: 9 }), // what-if tag scan
    pt("c", "2026-12-11T11:00:00Z", { High: 9 }, run("v3.7.22")),
    pt("traefik:v3.6", "2026-12-11T12:00:00Z", { Critical: 16 }), // later what-if: ignored
    pt("c", "2026-12-12T11:00:00Z", { High: 2 }, run("v3.7.23")),
  ];
  const c = versionChanges(points);
  expect(c.map((x) => [x.kind, x.from, x.to, x.index])).toEqual([
    ["observed", "v3.7.22", "v3.7.23", 4],
  ]);
  // baseline only when the image scan is the latest one before the first running scan
  const c2 = versionChanges([points[0], points[2], points[4]]);
  expect(c2.map((x) => [x.kind, x.from, x.to])).toEqual([
    ["baseline", "v3.6", "v3.7.22"],
    ["observed", "v3.7.22", "v3.7.23"],
  ]);
  expect(c2[0].delta).toEqual({ Critical: -16, High: -85 });
  // without running observations every scan counts
  expect(versionChanges([points[0], points[1]]).map((x) => x.to)).toEqual(["v3.7.22"]);
});

test("versionAt picks the version written by the same scan", () => {
  const vs = [
    { version: 1, createdAt: "2026-12-11T10:00:00Z" },
    { version: 2, createdAt: "2026-12-11T12:00:00Z" },
  ];
  expect(versionAt(vs, "2026-12-11T11:59:30Z")).toBe(2);
  expect(versionAt(vs, "2026-12-11T11:00:00Z")).toBe(1);
  expect(versionAt(vs, "2026-12-11T09:00:00Z")).toBeUndefined();
});

test("map and diff", () => {
  const m = buildMap([
    { id: "A", severity: "High", ref: "r", component: "x@1", bucket: "fix-now", action: "", evidence: [], fixVersions: [], via: "app@1" },
    { id: "B", severity: "Critical", ref: "r", component: "x@1", bucket: "fix-now", action: "", evidence: [], fixVersions: [], via: "app@1" },
  ]);
  expect(m.children![0].children![0].name).toBe("app@1");
  expect(m.children![0].children![0].children![0]).toMatchObject({ value: 2, worst: "Critical" });
  const d = diffSnapshots(
    { scannedAt: "a", components: ["x"], findings: [["A", "High", "wait", [0]]] },
    { scannedAt: "b", components: ["y"], findings: [["A", "High", "fix-now", [0]]] },
  );
  expect(d.bucketMoves).toEqual([{ id: "A", severity: "High", from: "wait", to: "fix-now" }]);
  expect([d.componentsAdded, d.componentsRemoved]).toEqual([["y"], ["x"]]);
});
