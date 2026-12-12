import { expect, test } from "bun:test";
import type { ScanPoint } from "./model.ts";
import {
  ARTIFACTS,
  buildTargetTree,
  findNode,
  pathTo,
  softwareOf,
  totals,
  UNGROUPED,
} from "./tree.ts";

const pt = (
  target: string,
  createdAt: string,
  extra: Partial<ScanPoint> = {},
): ScanPoint => ({
  key: target,
  target,
  version: 1,
  createdAt,
  runId: "",
  workflowName: "",
  components: 1,
  bySeverity: { Critical: 1, High: 2 },
  ...extra,
});

const C = "container+ssh://root@10.0.0.2";

test("tree: host → compose project → service → container; Unraid templates collapse service", () => {
  const tree = buildTargetTree([
    pt(`${C}/immich_server`, "2026-12-11", {
      asset: { name: "ghcr.io/immich-app/immich-server", version: "release", observed: "running" },
      placement: { host: "10.0.0.2", group: "immich", groupKind: "compose", service: "immich-server", container: "immich_server" },
    }),
    pt(`${C}/immich_server`, "2026-12-12", {
      asset: { name: "ghcr.io/immich-app/immich-server", version: "v2.4.1", observed: "running" },
      placement: { host: "10.0.0.2", group: "immich", groupKind: "compose", service: "immich-server", container: "immich_server" },
    }),
    pt(`${C}/MongoDB`, "2026-12-12", {
      asset: { name: "mongo", version: "7.0.28", observed: "running" },
      placement: { host: "10.0.0.2", group: "Unraid templates", groupKind: "unraid", service: "MongoDB", container: "MongoDB" },
    }),
    pt(`${C}/old`, "2026-12-11"),
    pt("ssh://root@do.example", "2026-12-12", {
      asset: { name: "do.example", version: "Ubuntu · 7.0", observed: "running" },
      placement: { host: "do.example" },
    }),
    pt("traefik:v3.6", "2026-12-10"),
  ]);
  expect(tree.children.map((h) => h.label)).toEqual(["10.0.0.2", "do.example", ARTIFACTS]);
  const unraid = tree.children[0];
  expect(unraid.children.map((g) => g.label)).toEqual(["immich", "Unraid templates", UNGROUPED]);
  const svc = unraid.children[0].children[0];
  expect([svc.kind, svc.label]).toEqual(["service", "immich-server"]);
  const leaf = svc.children[0];
  expect([leaf.kind, leaf.label, leaf.version]).toEqual([
    "container",
    "immich_server",
    "ghcr.io/immich-app/immich-server v2.4.1",
  ]);
  expect(unraid.children[1].children[0].kind).toBe("container");
  const doHost = tree.children[1];
  expect([doHost.target, doHost.children.length]).toEqual(["ssh://root@do.example", 0]);
  // Totals count only the latest scan of each target.
  expect(totals(unraid).targets).toBe(3);
  expect(totals(unraid).bySeverity.Critical).toBe(3);
  expect(pathTo(tree, leaf.id)).toEqual([unraid.id, unraid.children[0].id, svc.id, leaf.id]);
  expect(findNode(tree, leaf.id)).toBe(leaf);
});

test("software: grouped by the direct dependency, worst first", () => {
  const f = (id: string, severity: string, component: string, via?: string) => ({
    id, severity, component, via, ref: component, bucket: "fix-now" as const,
    action: "", evidence: [], fixVersions: [],
  });
  const s = softwareOf([
    f("A", "High", "libssl", undefined),
    f("B", "Critical", "golang.org/x/net", "traefik"),
    f("C", "Medium", "golang.org/x/text", "traefik"),
    f("B", "Critical", "golang.org/x/net", "traefik"),
  ]);
  expect(s.map((x) => [x.name, x.uniqueVulns, x.critical, x.worst])).toEqual([
    ["traefik", 2, 1, "Critical"],
    ["libssl", 1, 0, "High"],
  ]);
});
