import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import { addEdge, addNode, type GraphNode, newGraph } from "./sbom_graph.ts";
import {
  buildSnapshot,
  classify,
  compareDebVersions,
  diffSnapshots,
  fetchGoOs,
  groupActions,
  kernelSubsystems,
  nextFix,
  pathsTo,
  triage,
  type TriageFacts,
} from "./sbom_triage.ts";

const root = () => ({
  ref: "target:h",
  name: "h",
  version: "",
  ecosystem: "target",
  type: "operating-system" as const,
  origin: "target" as const,
  present: true,
  licenses: [],
  properties: {},
  vulns: [],
});

function deb(
  name: string,
  version: string,
  props: Record<string, string> = {},
): GraphNode {
  return {
    ref: `pkg:deb/ubuntu/${name}@${version}`,
    name,
    version,
    ecosystem: "deb",
    purl: `pkg:deb/ubuntu/${name}@${version}`,
    type: "library",
    origin: "dpkg",
    present: true,
    licenses: [],
    properties: {
      "deb:source": name,
      "deb:sourceVersion": version,
      ...props,
    },
    vulns: [],
  };
}

const KERNEL =
  "In the Linux kernel, the following vulnerability has been resolved:\n\n";
const hostFacts: TriageFacts = {
  kind: "host",
  targetOs: "linux",
  runningKernelRelease: "7.0.0-48",
  modules: {
    loaded: ["xfs"],
    disabled: ["ksmbd", "sctp"],
    builtin: ["ext4"],
    available: ["ksmbd", "sctp", "xfs", "btrfs"],
  },
};
const vuln = (fix: string[] = [], description = "") => ({
  id: "CVE-1",
  severity: "High",
  fixVersions: fix,
  description,
});

Deno.test("compareDebVersions follows deb-version(7)", () => {
  const lt: Array<[string, string]> = [
    ["1.0~rc1", "1.0"],
    ["1.0", "1.0+b1"],
    ["1.2.3-1", "1.2.3-1ubuntu1"],
    ["0.17+2.7-2ubuntu1.1", "2:2.7-2ubuntu1.1"],
    ["1.9", "1.10"],
    ["6.8.0-155.155", "7.0.0-27.27"],
  ];
  for (const [a, b] of lt) {
    assert(compareDebVersions(a, b) < 0, `${a} < ${b}`);
    assert(compareDebVersions(b, a) > 0, `${b} > ${a}`);
  }
  assertEquals(compareDebVersions("1:2.0-1", "1:2.0-1"), 0);
});

Deno.test("kernelSubsystems: most specific token first", () => {
  assertEquals(kernelSubsystems(`${KERNEL}wifi: mt76: fix`), ["mt76", "wifi"]);
  assertEquals(kernelSubsystems(`${KERNEL}drm/amdgpu: x`), ["amdgpu", "drm"]);
  assertEquals(kernelSubsystems("Redis allows ..."), []);
});

Deno.test("not-applicable: the source package is already at the fix (transitional binary)", () => {
  const g = newGraph(root());
  const n = addNode(
    g,
    deb("telnet", "0.17+2.7-2ubuntu1.1", {
      "deb:source": "inetutils",
      "deb:sourceVersion": "2:2.7-2ubuntu1.1",
    }),
  );
  const c = classify(g, n, vuln(["2:2.7-2ubuntu1.1"]), hostFacts);
  assertEquals(c.bucket, "not-applicable");
  assert(c.evidence[0].includes("inetutils"));
});

Deno.test("not-applicable: declared-only component and other-OS Go advisory", () => {
  const g = newGraph(root());
  const n = addNode(g, { ...deb("x", "1"), present: false });
  assertEquals(classify(g, n, vuln(), hostFacts).bucket, "not-applicable");
  const goNode = addNode(g, {
    ...deb("stdlib", "1.26.5"),
    ecosystem: "golang",
    properties: {},
  });
  const facts = { ...hostFacts, goOs: new Map([["CVE-1", ["windows"]]]) };
  const c = classify(g, goNode, vuln(["1.26.9"]), facts);
  assertEquals(c.bucket, "not-applicable");
  assert(c.evidence[0].includes("windows"));
});

Deno.test("remove: non-running kernel and repository-less packages", () => {
  const g = newGraph(root());
  const old = addNode(
    g,
    deb("linux-modules-6.8.0-155-generic", "6.8.0-155.155", {
      "kernel:release": "6.8.0-155",
      "kernel:running": "false",
    }),
  );
  assertEquals(
    classify(g, old, vuln(["6.8.0-160.160"]), hostFacts).bucket,
    "remove",
  );
  const local = addNode(
    g,
    deb("libssl1.0.0", "1.0.2n", { "deb:aptOrigin": "local" }),
  );
  const c = classify(g, local, vuln(), hostFacts);
  assertEquals([c.bucket, c.action], ["remove", "purge libssl1.0.0"]);
});

Deno.test("fix-now only when the apt candidate reaches the fix; otherwise wait", () => {
  const g = newGraph(root());
  const ok = addNode(
    g,
    deb("gpg", "2.4.8-4ubuntu3.1", { "deb:candidate": "2.4.8-4ubuntu3.2" }),
  );
  assertEquals(
    classify(g, ok, vuln(["2.4.8-4ubuntu3.2"]), hostFacts).bucket,
    "fix-now",
  );
  const behind = addNode(g, deb("curl", "8.1-1", { "deb:candidate": "8.1-2" }));
  const c = classify(g, behind, vuln(["8.1-3"]), hostFacts);
  assertEquals(c.bucket, "wait");
  assert(c.evidence.some((e) => e.includes("below the fix")));
  const none = addNode(g, deb("zlib1g", "1.3-1"));
  assertEquals(classify(g, none, vuln(["1.3-2"]), hostFacts).bucket, "wait");
});

Deno.test("image targets: any published fix is fix-now", () => {
  const g = newGraph(root());
  const n = addNode(g, {
    ...deb("musl", "1.2.5-r0"),
    ecosystem: "apk",
    properties: {},
  });
  const c = classify(g, n, vuln(["1.2.5-r1"]), {
    kind: "image",
    targetOs: "linux",
  });
  assertEquals([c.bucket, c.action], [
    "fix-now",
    "upgrade musl to >= 1.2.5-r1",
  ]);
});

Deno.test("kernel modules: disabled → mitigated, loadable → mitigate, built-in → wait", () => {
  const g = newGraph(root());
  const k = addNode(
    g,
    deb("linux-modules-7.0.0-48-generic", "7.0.0-48.48", {
      "kernel:release": "7.0.0-48",
      "kernel:running": "true",
      "deb:source": "linux",
    }),
  );
  assertEquals(
    classify(g, k, vuln([], `${KERNEL}ksmbd: fix UAF`), hostFacts).bucket,
    "mitigated",
  );
  const x = classify(g, k, vuln([], `${KERNEL}xfs: fix`), hostFacts);
  assertEquals([x.bucket, x.action], ["mitigate", "disable module xfs"]);
  assert(x.evidence[1].includes("loaded now"));
  const b = classify(g, k, vuln([], `${KERNEL}btrfs: fix`), hostFacts);
  assert(b.evidence[1].includes("not loaded now"));
  assertEquals(
    classify(g, k, vuln([], `${KERNEL}ext4: fix`), hostFacts).bucket,
    "wait",
  );
  assertEquals(
    classify(g, k, vuln([], `${KERNEL}bpf: fix`), hostFacts).bucket,
    "wait",
  );
});

Deno.test("pathsTo finds shortest paths; triage records the direct dependency", () => {
  const g = newGraph(root());
  const a = addNode(g, deb("a", "1"));
  const b = addNode(g, deb("b", "1"));
  const c = addNode(g, {
    ...deb("c", "1"),
    vulns: [{
      id: "CVE-9",
      severity: "Critical",
      severitySource: "advisory",
      fixVersions: [],
      dataSource: "",
      aliases: [],
      description: "",
    }],
  });
  addEdge(g, g.root, a.ref);
  addEdge(g, a.ref, b.ref);
  addEdge(g, b.ref, c.ref);
  addEdge(g, a.ref, c.ref);
  assertEquals(pathsTo(g, c.ref, 1)[0], [g.root, a.ref, c.ref]);
  const f = triage(g, hostFacts);
  assertEquals(f.length, 1);
  assertEquals(f[0].via, "a@1");
  assertEquals(groupActions(f)[0].critical, 1);
});

Deno.test("snapshot + diff: new, gone, bucket moves and kernel changes", () => {
  const g1 = newGraph(root());
  addNode(g1, deb("a", "1"));
  addNode(g1, deb("b", "1"));
  const s1 = buildSnapshot(g1, [
    {
      id: "CVE-1",
      severity: "High",
      ref: "pkg:deb/ubuntu/a@1",
      component: "a@1",
      bucket: "wait",
      action: "x",
      evidence: [],
      fixVersions: [],
    },
    {
      id: "CVE-2",
      severity: "Low",
      ref: "pkg:deb/ubuntu/b@1",
      component: "b@1",
      bucket: "wait",
      action: "x",
      evidence: [],
      fixVersions: [],
    },
  ], {
    target: "t",
    scannedAt: "t1",
    runningKernel: "6.8.0-155-generic",
    kernels: ["6.8.0-155", "7.0.0-48"],
  });
  const g2 = newGraph(root());
  addNode(g2, deb("a", "1"));
  addNode(g2, deb("c", "1"));
  const s2 = buildSnapshot(g2, [
    {
      id: "CVE-1",
      severity: "High",
      ref: "pkg:deb/ubuntu/a@1",
      component: "a@1",
      bucket: "fix-now",
      action: "y",
      evidence: [],
      fixVersions: ["2"],
    },
    {
      id: "CVE-3",
      severity: "Critical",
      ref: "pkg:deb/ubuntu/c@1",
      component: "c@1",
      bucket: "wait",
      action: "x",
      evidence: [],
      fixVersions: [],
    },
  ], {
    target: "t",
    scannedAt: "t2",
    runningKernel: "7.0.0-48-generic",
    kernels: ["7.0.0-48"],
  });
  assertEquals(s2.buckets["fix-now"], { findings: 1, uniqueVulns: 1 });
  const d = diffSnapshots(s1, s2);
  assertEquals(d.componentsAdded, ["pkg:deb/ubuntu/c@1"]);
  assertEquals(d.componentsRemoved, ["pkg:deb/ubuntu/b@1"]);
  assertEquals(d.vulnsNew.map((v) => v.id), ["CVE-3"]);
  assertEquals(d.vulnsGone.map((v) => v.id), ["CVE-2"]);
  assertEquals(d.bucketMoves, [{
    id: "CVE-1",
    severity: "High",
    from: "wait",
    to: "fix-now",
  }]);
  assertEquals(d.hostChanges, [
    "running kernel 6.8.0-155-generic -> 7.0.0-48-generic",
    "kernel 6.8.0-155 removed",
  ]);
});

Deno.test("fetchGoOs: OS-limited, unrestricted, and failures make no claim", async () => {
  const bodies: Record<string, string> = {
    "https://vuln.go.dev/ID/GO-2026-1.json": JSON.stringify({
      affected: [{ ecosystem_specific: { imports: [{ goos: ["windows"] }] } }],
    }),
    "https://vuln.go.dev/ID/GO-2026-2.json": JSON.stringify({
      affected: [{ ecosystem_specific: { imports: [{ path: "x" }] } }],
    }),
  };
  const m = await fetchGoOs(
    (url) =>
      Promise.resolve({
        ok: url in bodies,
        status: url in bodies ? 200 : 404,
        text: () => Promise.resolve(bodies[url] ?? ""),
      }),
    ["GO-2026-1", "GO-2026-2", "GO-2026-3", "CVE-2026-1"],
  );
  assertEquals(m.get("GO-2026-1"), ["windows"]);
  assertEquals(m.get("GO-2026-2"), []);
  assertEquals(m.has("GO-2026-3"), false);
  assertEquals(m.has("CVE-2026-1"), false);
});

Deno.test("nextFix: the lowest fix above the installed version, across release lines", () => {
  assertEquals(nextFix("3.6.25", ["2.11.55", "3.7.11"]), "3.7.11");
  assertEquals(nextFix("v1.26.5", ["1.25.13", "1.26.9", "1.27.2"]), "1.26.9");
  assertEquals(nextFix("1.0", ["0.9"]), "0.9");
  assertEquals(nextFix("1.0", []), undefined);
});

Deno.test("triage: one fix-now action per component, at the highest fix needed", () => {
  const g = newGraph(root());
  const mk = (id: string, fix: string[]) => ({
    id,
    severity: "High",
    severitySource: "advisory" as const,
    fixVersions: fix,
    dataSource: "",
    aliases: [],
    description: "",
  });
  const t = addNode(g, {
    ...deb("traefik", "3.6.25"),
    ecosystem: "binary",
    properties: {},
    vulns: [mk("A", ["2.11.55", "3.7.11"]), mk("B", ["2.11.58", "3.7.13"])],
  });
  addEdge(g, g.root, t.ref);
  const f = triage(g, { kind: "image", targetOs: "linux" });
  assertEquals(f.map((x) => x.action), [
    "upgrade traefik to >= 3.7.13",
    "upgrade traefik to >= 3.7.13",
  ]);
  assertEquals(f.map((x) => x.fixTo), ["3.7.11", "3.7.13"]);
});
