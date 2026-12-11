import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import {
  addEdge,
  addNode,
  attachGrype,
  attachOrphans,
  type Fetcher,
  fromCycloneDx,
  gapFill,
  goEscape,
  ingestDpkg,
  ingestSyft,
  kernelReleaseOf,
  makePurl,
  maxDepth,
  newGraph,
  parseAptInstalled,
  parseDependsField,
  parseDpkgQuery,
  parseGoModRequires,
  parseOsRelease,
  presentOnly,
  reachable,
  renderTree,
  toCycloneDx,
  unameRelease,
} from "./sbom_graph.ts";

const root = () => ({
  ref: "target:t",
  name: "t",
  version: "",
  ecosystem: "target",
  type: "container" as const,
  origin: "target" as const,
  present: true,
  licenses: [],
  properties: {},
  vulns: [],
});

/** Fetcher answering from a url → body table; unknown urls are 404. */
function tableFetcher(table: Record<string, string>): Fetcher & {
  calls: string[];
} {
  const calls: string[] = [];
  const f = ((url: string) => {
    calls.push(url);
    const body = table[url];
    return Promise.resolve({
      ok: body !== undefined,
      status: body !== undefined ? 200 : 404,
      text: () => Promise.resolve(body ?? "not found"),
    });
  }) as Fetcher & { calls: string[] };
  f.calls = calls;
  return f;
}

const DD = "https://dd";
const GP = "https://gp";
const ddUrl = (sys: string, name: string, ver: string) =>
  `${DD}/v3/systems/${sys}/packages/${encodeURIComponent(name)}/versions/${
    encodeURIComponent(ver)
  }:dependencies`;
const ddBody = (self: [string, string], deps: Array<[string, string]>) =>
  JSON.stringify({
    nodes: [
      { versionKey: { name: self[0], version: self[1] }, relation: "SELF" },
      ...deps.map(([n, v]) => ({
        versionKey: { name: n, version: v },
        relation: "DIRECT",
      })),
    ],
    edges: deps.map((_, i) => ({ fromNode: 0, toNode: i + 1 })),
  });

Deno.test("ingestSyft: dependency-of parent is the dependency", () => {
  const g = newGraph(root());
  const facts = ingestSyft(g, {
    artifacts: [
      {
        id: "a",
        name: "libc6",
        version: "2.36",
        type: "deb",
        purl: "pkg:deb/debian/libc6@2.36?distro=debian-12",
        metadata: { source: "glibc" },
      },
      {
        id: "b",
        name: "bash",
        version: "5.2",
        type: "deb",
        purl: "pkg:deb/debian/bash@5.2?distro=debian-12",
        metadata: {},
      },
    ],
    artifactRelationships: [
      { parent: "a", child: "b", type: "dependency-of" },
      { parent: "a", child: "f", type: "contains" },
    ],
    distro: { id: "debian", versionID: "12", prettyName: "Debian 12" },
  });
  const bash = "pkg:deb/debian/bash@5.2?distro=debian-12";
  const libc = "pkg:deb/debian/libc6@2.36?distro=debian-12";
  assertEquals([...g.edges.get(bash)!], [libc]);
  assertEquals(g.nodes.get(libc)!.properties["deb:source"], "glibc");
  assertEquals(g.nodes.get(bash)!.properties["deb:source"], "bash");
  assertEquals(facts.distro?.versionID, "12");
});

Deno.test("parseDependsField: versions, arch qualifiers, alternatives", () => {
  assertEquals(
    parseDependsField(
      "libc6 (>= 2.34), libgcc-s1 | libgcc1, python3:any (>= 3.11~)",
    ),
    [["libc6"], ["libgcc-s1", "libgcc1"], ["python3"]],
  );
  assertEquals(parseDependsField(""), []);
});

Deno.test("parseDpkgQuery + ingestDpkg: installed only, alternatives via Provides", () => {
  const out = [
    "bash\t5.2-1\tamd64\t\tlibc6 (>= 2.36), debianutils\t\t\tii ",
    "libc6\t2.36-9\tamd64\tglibc\t\t\t\tii ",
    "mawk\t1.3.4\tamd64\t\tlibc6\t\tawk\tii ",
    "tool\t1.0\tamd64\tsrc-tool (1.0-2)\tgawk | awk\t\t\tii ",
    "gone\t1.0\tamd64\t\t\t\t\trc ",
  ].join("\n");
  const pkgs = parseDpkgQuery(out);
  assertEquals(pkgs.map((p) => p.name), ["bash", "libc6", "mawk", "tool"]);
  assertEquals(pkgs[1].source, "glibc");
  assertEquals(pkgs[3].sourceVersion, "1.0-2");
  const g = newGraph(root());
  ingestDpkg(g, pkgs, "debian", "12");
  const ref = (n: string) =>
    [...g.nodes.values()].find((x) => x.name === n)!.ref;
  assertEquals([...g.edges.get(ref("tool"))!], [ref("mawk")]);
  assertEquals([...g.edges.get(ref("bash"))!], [ref("libc6")]);
  assert(ref("libc6").includes("upstream=glibc"));
  assert(ref("libc6").includes("distro=debian-12"));
});

Deno.test("parseOsRelease strips quotes", () => {
  assertEquals(
    parseOsRelease('ID=ubuntu\nVERSION_ID="26.04"\n'),
    { ID: "ubuntu", VERSION_ID: "26.04" },
  );
});

Deno.test("parseGoModRequires: direct only, block and single-line", () => {
  const mod = `module x
go 1.22
require github.com/a/b v1.0.0
require (
\tgithub.com/c/d v0.2.0
\tgithub.com/e/f v1.1.0 // indirect
)
`;
  assertEquals(parseGoModRequires(mod), [
    { path: "github.com/a/b", version: "v1.0.0" },
    { path: "github.com/c/d", version: "v0.2.0" },
  ]);
  assertEquals(
    goEscape("github.com/BurntSushi/toml"),
    "github.com/!burnt!sushi/toml",
  );
});

Deno.test("gapFill npm: links installed versions, adds declared-only, recurses", async () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      {
        id: "1",
        name: "app",
        version: "1.0.0",
        type: "npm",
        purl: "pkg:npm/app@1.0.0",
      },
      {
        id: "2",
        name: "dep",
        version: "2.0.0",
        type: "npm",
        purl: "pkg:npm/dep@2.0.0",
      },
    ],
    artifactRelationships: [],
  });
  const f = tableFetcher({
    [ddUrl("npm", "app", "1.0.0")]: ddBody(["app", "1.0.0"], [
      ["dep", "2.0.1"],
      ["missing", "3.0.0"],
    ]),
    [ddUrl("npm", "dep", "2.0.0")]: ddBody(["dep", "2.0.0"], []),
    [ddUrl("npm", "missing", "3.0.0")]: ddBody(["missing", "3.0.0"], [[
      "leaf",
      "1.0.0",
    ]]),
    [ddUrl("npm", "leaf", "1.0.0")]: ddBody(["leaf", "1.0.0"], []),
  });
  const r = await gapFill(g, {
    fetcher: f,
    depsDevUrl: DD,
    goProxy: GP,
    maxLookups: 100,
    concurrency: 4,
  });
  assertEquals(r.lookups, 4);
  assertEquals(r.nodesAdded, 2);
  assertEquals(r.unresolved, []);
  const app = [...g.edges.get("pkg:npm/app@1.0.0")!].sort();
  assertEquals(app, ["pkg:npm/dep@2.0.0", "pkg:npm/missing@3.0.0"]);
  assertEquals(g.nodes.get("pkg:npm/missing@3.0.0")!.present, false);
  assertEquals([...g.edges.get("pkg:npm/missing@3.0.0")!], [
    "pkg:npm/leaf@1.0.0",
  ]);
  attachOrphans(g);
  assertEquals([...g.edges.get(g.root)!], ["pkg:npm/app@1.0.0"]);
  assertEquals(maxDepth(g), 3);
});

Deno.test("gapFill respects maxLookups and records failures", async () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      {
        id: "1",
        name: "a",
        version: "1",
        type: "python",
        purl: "pkg:pypi/a@1",
      },
      {
        id: "2",
        name: "b",
        version: "1",
        type: "python",
        purl: "pkg:pypi/b@1",
      },
    ],
  });
  const r = await gapFill(g, {
    fetcher: tableFetcher({}),
    depsDevUrl: DD,
    goProxy: GP,
    maxLookups: 1,
    concurrency: 4,
  });
  assertEquals(r.lookups, 1);
  assert(r.truncated);
  assertEquals(r.unresolved.length, 1);
  assert(r.unresolved[0].reason.startsWith("deps.dev 404"));
});

Deno.test("gapFill Go: go.mod edges to built versions, main module re-derived", async () => {
  const g = newGraph(root());
  const go = (id: string, name: string, version: string) => ({
    id,
    name,
    version,
    type: "go-module",
    purl: `pkg:golang/${name}@${version}`,
    metadata: { mainModule: "example.com/main" },
  });
  ingestSyft(g, {
    artifacts: [
      go("m", "example.com/main", "v1.0.0"),
      go("a", "github.com/A/a", "v1.2.0"),
      go("b", "github.com/b/b", "v0.5.0"),
    ],
    artifactRelationships: [
      { parent: "a", child: "m", type: "dependency-of" },
      { parent: "b", child: "m", type: "dependency-of" },
    ],
  });
  const f = tableFetcher({
    [`${GP}/example.com/main/@v/v1.0.0.mod`]:
      "module example.com/main\nrequire github.com/A/a v1.1.0\n",
    [`${GP}/github.com/!a/a/@v/v1.2.0.mod`]:
      "module github.com/A/a\nrequire (\n\tgithub.com/b/b v0.4.0\n\tgolang.org/x/pruned v1.0.0\n)\n",
    [`${GP}/github.com/b/b/@v/v0.5.0.mod`]: "module github.com/b/b\n",
  });
  const r = await gapFill(g, {
    fetcher: f,
    depsDevUrl: DD,
    goProxy: GP,
    maxLookups: 100,
    concurrency: 2,
  });
  assertEquals(r.unresolved, []);
  assertEquals(r.nodesAdded, 0);
  const main = "pkg:golang/example.com/main@v1.0.0";
  const a = "pkg:golang/github.com/A/a@v1.2.0";
  const b = "pkg:golang/github.com/b/b@v0.5.0";
  assertEquals([...g.edges.get(main)!], [a]);
  assertEquals([...g.edges.get(a)!], [b]);
  assert(reachable(g, [main]).has(b));
});

Deno.test("gapFill Go: main go.mod missing → transitive reduction of flat list", async () => {
  const g = newGraph(root());
  const go = (id: string, name: string, version: string) => ({
    id,
    name,
    version,
    type: "go-module",
    purl: `pkg:golang/${name}@${version}`,
    metadata: { mainModule: "example.com/main" },
  });
  ingestSyft(g, {
    artifacts: [
      go("m", "example.com/main", "(devel)"),
      go("a", "github.com/a/a", "v1.0.0"),
      go("b", "github.com/b/b", "v1.0.0"),
    ],
    artifactRelationships: [
      { parent: "a", child: "m", type: "dependency-of" },
      { parent: "b", child: "m", type: "dependency-of" },
    ],
  });
  await gapFill(g, {
    fetcher: tableFetcher({
      [`${GP}/github.com/a/a/@v/v1.0.0.mod`]: "require github.com/b/b v1.0.0\n",
      [`${GP}/github.com/b/b/@v/v1.0.0.mod`]: "module b\n",
    }),
    depsDevUrl: DD,
    goProxy: GP,
    maxLookups: 100,
    concurrency: 2,
  });
  assertEquals([...g.edges.get("pkg:golang/example.com/main@(devel)")!], [
    "pkg:golang/github.com/a/a@v1.0.0",
  ]);
});

Deno.test("attachGrype + CycloneDX + tree", () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      { id: "1", name: "x", version: "1", type: "npm", purl: "pkg:npm/x@1" },
      { id: "2", name: "y", version: "2", type: "npm", purl: "pkg:npm/y@2" },
      { id: "3", name: "z", version: "3", type: "npm", purl: "pkg:npm/z@3" },
    ],
    artifactRelationships: [
      { parent: "2", child: "1", type: "dependency-of" },
      { parent: "2", child: "3", type: "dependency-of" },
      { parent: "1", child: "3", type: "dependency-of" },
    ],
  });
  attachOrphans(g);
  const n = attachGrype(g, {
    matches: [
      {
        artifact: { purl: "pkg:npm/y@2", name: "y", version: "2" },
        vulnerability: {
          id: "CVE-1",
          severity: "High",
          fix: { versions: ["2.1"] },
        },
      },
      {
        artifact: { purl: "pkg:npm/y@2" },
        vulnerability: { id: "CVE-1", severity: "High" },
      },
    ],
  });
  assertEquals(n, 1);
  const cdx = toCycloneDx(g, { toolVersions: { syft: "1" }, timestamp: "t" });
  assertEquals((cdx.components as unknown[]).length, 3);
  const vulns = cdx.vulnerabilities as Array<
    { id: string; affects: unknown[] }
  >;
  assertEquals(vulns[0].id, "CVE-1");
  assertEquals(vulns[0].affects, [{ ref: "pkg:npm/y@2" }]);
  const tree = renderTree(g);
  assert(tree.startsWith("t@ (target)\n└── z@3 (npm)\n"));
  assert(tree.includes("y@2 (npm) [vulns H1]"));
  assertEquals(tree.split("\n").filter((l) => l.includes("y@2")).length, 2);
});

Deno.test("makePurl encodes and sorts qualifiers", () => {
  assertEquals(
    makePurl("deb", "debian", "libc6", "2.36-9+deb12u1", {
      distro: "debian-12",
      arch: "amd64",
      upstream: "",
    }),
    "pkg:deb/debian/libc6@2.36-9%2Bdeb12u1?arch=amd64&distro=debian-12",
  );
});

Deno.test("CPEs from syft reach CycloneDX (grype CPE matching)", () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [{
      id: "1",
      name: "traefik",
      version: "3.6.25",
      type: "binary",
      cpes: [
        { cpe: "cpe:2.3:a:traefik:traefik:3.6.25:*:*:*:*:*:*:*" },
        { cpe: "cpe:2.3:a:containous:traefik:3.6.25:*:*:*:*:*:*:*" },
      ],
    }],
  });
  const cdx = toCycloneDx(g, { toolVersions: {}, timestamp: "t" });
  const c = (cdx.components as Array<Record<string, unknown>>)[0];
  assertEquals(c.cpe, "cpe:2.3:a:traefik:traefik:3.6.25:*:*:*:*:*:*:*");
  const props = c.properties as Array<{ name: string; value: string }>;
  assert(
    props.some((p) =>
      p.name === "syft:cpe23" && p.value.includes("containous")
    ),
  );
});

Deno.test("attachGrype keeps unrated matches and borrows an alias rating", () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [{
      id: "1",
      name: "golang.org/x/net",
      version: "v0.63.0",
      type: "go-module",
      purl: "pkg:golang/golang.org/x/net@v0.63.0",
    }],
  });
  attachGrype(g, {
    matches: [
      {
        artifact: { purl: "pkg:golang/golang.org/x/net@v0.63.0" },
        vulnerability: {
          id: "GO-2026-7051",
          severity: "Unknown",
          description: "Excessive CPU   in IDNA",
          fix: { versions: ["0.64.0"] },
        },
        relatedVulnerabilities: [{ id: "CVE-2026-97044", severity: "Unknown" }],
      },
      {
        artifact: { purl: "pkg:golang/golang.org/x/net@v0.63.0" },
        vulnerability: { id: "GO-2026-1", severity: "" },
        relatedVulnerabilities: [
          { id: "CVE-1", severity: "High", description: "from nvd" },
        ],
      },
    ],
  });
  const vs = g.nodes.get("pkg:golang/golang.org/x/net@v0.63.0")!.vulns;
  assertEquals(vs[0].severity, "Unknown");
  assertEquals(vs[0].severitySource, "none");
  assertEquals(vs[0].aliases, ["CVE-2026-97044"]);
  assertEquals(vs[0].description, "Excessive CPU in IDNA");
  assertEquals(vs[1].severity, "High");
  assertEquals(vs[1].severitySource, "related");
  assertEquals(vs[1].description, "from nvd");
  attachOrphans(g);
  const cdx = toCycloneDx(g, { toolVersions: {}, timestamp: "t" });
  const v0 = (cdx.vulnerabilities as Array<Record<string, unknown>>)[0];
  assertEquals(v0.ratings, [{ severity: "unknown" }]);
  assertEquals(v0.references, [{
    id: "CVE-2026-97044",
    source: { name: "alias" },
  }]);
  assert(renderTree(g).includes("[vulns H1 U1]"));
});

Deno.test("presentOnly drops declared nodes but bridges their edges", () => {
  const g = newGraph(root());
  const node = (name: string, present: boolean) => ({
    ref: `pkg:npm/${name}@1`,
    name,
    version: "1",
    ecosystem: "npm",
    purl: `pkg:npm/${name}@1`,
    type: "library" as const,
    origin: "scan" as const,
    present,
    licenses: [],
    properties: {},
    vulns: [{
      id: "CVE-X",
      severity: "High",
      severitySource: "advisory" as const,
      fixVersions: [],
      dataSource: "",
      aliases: [],
      description: "",
    }],
  });
  for (
    const [n, p] of [["a", true], ["x", false], ["y", false], [
      "b",
      true,
    ]] as const
  ) {
    addNode(g, node(n, p));
  }
  addEdge(g, "pkg:npm/a@1", "pkg:npm/x@1");
  addEdge(g, "pkg:npm/x@1", "pkg:npm/y@1");
  addEdge(g, "pkg:npm/y@1", "pkg:npm/b@1");
  attachOrphans(g);
  const p = presentOnly(g);
  assertEquals([...p.nodes.keys()].sort(), [
    "pkg:npm/a@1",
    "pkg:npm/b@1",
    "target:t",
  ]);
  assertEquals([...p.edges.get("pkg:npm/a@1")!], ["pkg:npm/b@1"]);
  assertEquals([...p.edges.get(p.root)!], ["pkg:npm/a@1"]);
  assertEquals(g.nodes.get("pkg:npm/a@1")!.vulns.length, 1); // source untouched
  const sbom = toCycloneDx(p, {
    toolVersions: {},
    timestamp: "t",
    includeVulns: false,
  });
  assertEquals(
    "vulnerabilities" in sbom && sbom.vulnerabilities !== undefined,
    false,
  );
  const vdr = toCycloneDx(g, { toolVersions: {}, timestamp: "t" });
  assertEquals((vdr.vulnerabilities as unknown[]).length, 1);
  assertEquals((vdr.components as unknown[]).length, 4);
});

Deno.test("parseAptInstalled: local and upgradable facts", () => {
  const f = parseAptInstalled(
    "Listing...\n" +
      "vector/now 0.46.1-1 amd64 [installed,local]\n" +
      "curl/resolute-updates,now 8.1 amd64 [installed,upgradable to: 8.2]\n" +
      "libc6/resolute,now 2.43 amd64 [installed,automatic]\n",
  );
  assertEquals(f.get("vector"), { local: true, candidate: undefined });
  assertEquals(f.get("curl"), { local: false, candidate: "8.2" });
  assertEquals(f.get("libc6"), { local: false, candidate: undefined });
});

Deno.test("kernelReleaseOf: by name, by version for kernel-source tools, never firmware", () => {
  assertEquals(
    kernelReleaseOf("linux-modules-7.0.0-48-generic", "7.0.0-48.48", "linux"),
    "7.0.0-48",
  );
  assertEquals(
    kernelReleaseOf("linux-headers-6.8.0-155", "6.8.0-155.155", "linux"),
    "6.8.0-155",
  );
  assertEquals(
    kernelReleaseOf("bpftool", "7.7.0+7.0.0-48.48", "linux"),
    "7.0.0-48",
  );
  assertEquals(
    kernelReleaseOf("linux-perf", "7.0.0-48.48", "linux"),
    "7.0.0-48",
  );
  assertEquals(
    kernelReleaseOf(
      "linux-firmware-misc",
      "20260319.git217ca6e4-0ubuntu2.2",
      "linux-firmware",
    ),
    undefined,
  );
  assertEquals(
    kernelReleaseOf("linux-base", "4.15ubuntu5", "linux-base"),
    undefined,
  );
  assertEquals(kernelReleaseOf("bash", "5.2", "bash"), undefined);
  assertEquals(unameRelease("7.0.0-48-generic"), "7.0.0-48");
});

Deno.test("fromCycloneDx round-trips a graph: every CPE, edges, present flags, properties", () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      {
        id: "1",
        name: "ssl_client",
        version: "1.38.0-r9",
        type: "apk",
        purl: "pkg:apk/alpine/ssl_client@1.38.0-r9",
        cpes: [
          { cpe: "cpe:2.3:a:ssl-client:ssl-client:1.38.0-r9:*:*:*:*:*:*:*" },
          { cpe: "cpe:2.3:a:busybox:busybox:1.38.0-r9:*:*:*:*:*:*:*" },
          { cpe: "cpe:2.3:a:ssl_client:ssl_client:1.38.0-r9:*:*:*:*:*:*:*" },
        ],
        metadata: { originPackage: "busybox" },
      },
      {
        id: "2",
        name: "musl",
        version: "1.2.6",
        type: "apk",
        purl: "pkg:apk/alpine/musl@1.2.6",
      },
    ],
    artifactRelationships: [{ parent: "2", child: "1", type: "dependency-of" }],
  });
  addNode(g, {
    ...g.nodes.get("pkg:apk/alpine/musl@1.2.6")!,
    ref: "pkg:npm/x@1",
    name: "x",
    purl: "pkg:npm/x@1",
    ecosystem: "npm",
    present: false,
  });
  attachOrphans(g);
  const back = fromCycloneDx(
    toCycloneDx(g, { toolVersions: {}, timestamp: "t" }),
  );
  const ssl = back.nodes.get("pkg:apk/alpine/ssl_client@1.38.0-r9")!;
  assertEquals(ssl.cpes?.length, 3);
  assertEquals(ssl.properties["apk:origin"], "busybox");
  assertEquals(ssl.ecosystem, "apk");
  assertEquals([...back.edges.get(ssl.ref)!], ["pkg:apk/alpine/musl@1.2.6"]);
  assertEquals(back.nodes.get("pkg:npm/x@1")!.present, false);
  assertEquals(back.nodes.size, g.nodes.size);
  // a second round trip is stable
  const again = toCycloneDx(back, { toolVersions: {}, timestamp: "t" });
  assertEquals(
    JSON.stringify((again.components as unknown[]).length),
    JSON.stringify(
      (toCycloneDx(g, { toolVersions: {}, timestamp: "t" })
        .components as unknown[]).length,
    ),
  );
});
