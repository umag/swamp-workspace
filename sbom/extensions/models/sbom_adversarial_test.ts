/**
 * Adversarial tests for @magistr/sbom: hostile targets, hostile tool output,
 * hostile upstream responses and tampered downloads. Every case asserts the
 * model fails closed or degrades to a recorded `unresolved` entry, and never
 * hands attacker text to a shell.
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  type CommandRunner,
  type Deps,
  ensureTool,
  parseTarget,
  scanImpl,
} from "./sbom.ts";
import {
  attachGrype,
  type Fetcher,
  gapFill,
  ingestSyft,
  newGraph,
  parseDependsField,
  parseDpkgQuery,
  parseGoModRequires,
  renderTree,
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

const globals = (toolsDir: string) => ({
  toolsDir,
  syftVersion: "1.0.0",
  grypeVersion: "1.0.0",
  depsDevUrl: "https://dd",
  goProxy: "https://gp",
  concurrency: 2,
});

function ctxFor(globalArgs: Record<string, unknown>) {
  const resources: Record<string, Record<string, unknown>> = {};
  return {
    resources,
    ctx: {
      globalArgs,
      writeResource: (s: string, n: string, d: Record<string, unknown>) => {
        resources[`${s}/${n}`] = d;
        return Promise.resolve({ name: n });
      },
      createFileWriter: (_s: string, n: string) => ({
        writeText: () => Promise.resolve({ name: n }),
      }),
    },
  };
}

Deno.test("git target: an option-looking URL is passed after `--`, never as a flag", async () => {
  const calls: string[][] = [];
  const run: CommandRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    return Promise.resolve({ code: 1, stdout: "", stderr: "clone refused" });
  };
  const deps: Deps = {
    run,
    fetcher: () => Promise.reject(new Error("no fetch")),
    download: () => Promise.resolve(),
  };
  const { ctx } = ctxFor({ ...globals("/x"), syftBinary: "/bin/syft" });
  await assertRejects(() =>
    scanImpl(
      deps,
      { targets: ["git+--upload-pack=touch /tmp/pwn#main"], vulns: false },
      ctx,
    )
  );
  const clone = calls.find((c) => c[0] === "git" && c[1] === "clone")!;
  const dash = clone.indexOf("--");
  assert(dash > 0, "clone argv carries `--`");
  assertEquals(clone[dash + 1], "--upload-pack=touch /tmp/pwn");
});

Deno.test("ssh target: hostile host strings are rejected or stay one argv element", () => {
  let threw = false;
  try {
    parseTarget("ssh://;rm -rf /");
  } catch {
    threw = true;
  }
  assert(threw, "a host with shell syntax does not parse");
  const t = parseTarget("ssh://root@host-1.example:2222");
  assertEquals(t.kind === "host" && t.host, "host-1.example");
});

Deno.test("image target with whitespace is refused", () => {
  let threw = false;
  try {
    parseTarget("nginx:1.27 && curl evil");
  } catch {
    threw = true;
  }
  assert(threw);
});

Deno.test("ensureTool: a tampered download fails closed and is deleted", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const want = "0".repeat(64);
    const os = Deno.build.os === "darwin" ? "darwin" : "linux";
    const arch = Deno.build.arch === "aarch64" ? "arm64" : "amd64";
    const asset = `syft_1.0.0_${os}_${arch}.tar.gz`;
    const deps: Deps = {
      run: () => Promise.reject(new Error("tar must not run")),
      fetcher: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(`${want}  ${asset}\n`),
        }),
      download: (_u, path) => Deno.writeTextFile(path, "evil"),
    };
    const err = await assertRejects(() =>
      ensureTool(deps, globals(dir), "syft")
    );
    assert(String(err).includes("checksum mismatch"));
    const left = [...Deno.readDirSync(`${dir}/syft-1.0.0`)].map((e) => e.name);
    assertEquals(left, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("ensureTool: a release without our asset in checksums.txt is refused", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const deps: Deps = {
      run: () => Promise.reject(new Error("no")),
      fetcher: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve("abc  something_else.tar.gz\n"),
        }),
      download: () => Promise.reject(new Error("must not download")),
    };
    const err = await assertRejects(() =>
      ensureTool(deps, globals(dir), "grype")
    );
    assert(String(err).includes("no checksum"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("deps.dev returning HTML or garbage becomes an unresolved entry, not a crash", async () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      { id: "1", name: "a", version: "1", type: "npm", purl: "pkg:npm/a@1" },
    ],
  });
  const fetcher: Fetcher = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve("<html>rate limited</html>"),
    });
  const r = await gapFill(g, {
    fetcher,
    depsDevUrl: "https://dd",
    goProxy: "https://gp",
    maxLookups: 10,
    concurrency: 2,
  });
  assertEquals(r.unresolved.length, 1);
  assertEquals(r.unresolved[0].ref, "pkg:npm/a@1");
});

Deno.test("a network error during gap fill is recorded per node", async () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      {
        id: "1",
        name: "x/y",
        version: "v1.0.0",
        type: "go-module",
        purl: "pkg:golang/x/y@v1.0.0",
      },
    ],
  });
  const r = await gapFill(g, {
    fetcher: () => Promise.reject(new Error("ECONNRESET")),
    depsDevUrl: "https://dd",
    goProxy: "https://gp",
    maxLookups: 10,
    concurrency: 2,
  });
  assertEquals(r.unresolved, [{
    ref: "pkg:golang/x/y@v1.0.0",
    reason: "ECONNRESET",
  }]);
});

Deno.test("malformed dpkg-query lines are skipped, never thrown on", () => {
  const out = "garbage\n\t\t\t\n" +
    "ok\t1\tamd64\t\t\t\t\tii \n" +
    "short\t1\n";
  assertEquals(parseDpkgQuery(out).map((p) => p.name), ["ok"]);
  assertEquals(parseDependsField(" , | ,"), []);
});

Deno.test("go.mod with comments, replace and exclude blocks yields only requires", () => {
  const mod = `module m
// require fake v9
replace a => b v1
exclude (
\tc v1
)
require (
\td v1.0.0
)
`;
  assertEquals(parseGoModRequires(mod), [{ path: "d", version: "v1.0.0" }]);
});

Deno.test("grype matches for unknown artifacts are ignored; duplicate ids collapse", () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      { id: "1", name: "a", version: "1", type: "npm", purl: "pkg:npm/a@1" },
    ],
  });
  const n = attachGrype(g, {
    matches: [
      { artifact: { purl: "pkg:npm/zzz@9" }, vulnerability: { id: "X" } },
      { artifact: { purl: "pkg:npm/a@1" }, vulnerability: { id: "Y" } },
      { artifact: { purl: "pkg:npm/a@1" }, vulnerability: { id: "Y" } },
      { artifact: {}, vulnerability: {} },
    ],
  });
  assertEquals(n, 1);
});

Deno.test("renderTree terminates on dependency cycles", () => {
  const g = newGraph(root());
  ingestSyft(g, {
    artifacts: [
      { id: "1", name: "a", version: "1", type: "npm", purl: "pkg:npm/a@1" },
      { id: "2", name: "b", version: "1", type: "npm", purl: "pkg:npm/b@1" },
    ],
    artifactRelationships: [
      { parent: "1", child: "2", type: "dependency-of" },
      { parent: "2", child: "1", type: "dependency-of" },
    ],
  });
  g.edges.get(g.root)!.add("pkg:npm/a@1");
  const tree = renderTree(g);
  assert(tree.includes("(see above)"));
  assert(tree.split("\n").length < 10);
});

Deno.test("syft output that is not JSON fails the target with the parse error", async () => {
  const run: CommandRunner = () =>
    Promise.resolve({ code: 0, stdout: "not json", stderr: "" });
  const deps: Deps = {
    run,
    fetcher: () => Promise.reject(new Error("no")),
    download: () => Promise.resolve(),
  };
  const { ctx } = ctxFor({ ...globals("/x"), syftBinary: "/bin/syft" });
  const err = await assertRejects(() =>
    scanImpl(deps, { targets: ["alpine:3"], vulns: false }, ctx)
  );
  assert(String(err).includes("1/1 target(s) failed"));
});
