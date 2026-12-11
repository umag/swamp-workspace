import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  assetName,
  checksumFor,
  type CommandRunner,
  type Deps,
  model,
  parseTarget,
  scanImpl,
  targetKey,
} from "./sbom.ts";
import type { Fetcher } from "./sbom_graph.ts";

Deno.test("parseTarget recognises every target kind", () => {
  assertEquals(parseTarget("pkg:npm/express@4.21.2"), {
    kind: "package",
    ecosystem: "npm",
    name: "express",
    version: "4.21.2",
    raw: "pkg:npm/express@4.21.2",
  });
  assertEquals(
    (parseTarget("pkg:maven/org.x/core@1.0") as { name: string }).name,
    "org.x:core",
  );
  assertEquals(
    (parseTarget("pkg:npm/%40types/node@22.0.0") as { name: string }).name,
    "@types/node",
  );
  const h = parseTarget("ssh://root@10.0.0.5:2222");
  assertEquals(h.kind === "host" && [h.user, h.host, h.port], [
    "root",
    "10.0.0.5",
    2222,
  ]);
  const r = parseTarget("https://github.com/a/b.git#v1.2");
  assertEquals(r.kind === "repo" && [r.url, r.ref], [
    "https://github.com/a/b.git",
    "v1.2",
  ]);
  assertEquals(parseTarget("git+https://x/y").kind, "repo");
  assertEquals(parseTarget("./src").kind, "path");
  assertEquals(parseTarget("dir:/x").kind, "path");
  assertEquals(parseTarget("nginx:1.27"), {
    kind: "image",
    ref: "nginx:1.27",
    raw: "nginx:1.27",
  });
  assertEquals(
    (parseTarget("registry:ghcr.io/a/b:1") as { ref: string }).ref,
    "registry:ghcr.io/a/b:1",
  );
  assertEquals((parseTarget("image:alpine") as { ref: string }).ref, "alpine");
});

Deno.test("parseTarget rejects bad input", () => {
  for (const bad of ["", "pkg:npm/x", "pkg:deb/debian/x@1", "a b"]) {
    let threw = false;
    try {
      parseTarget(bad);
    } catch {
      threw = true;
    }
    assert(threw, bad);
  }
});

Deno.test("targetKey is stable and slug-safe", async () => {
  const k = await targetKey("ghcr.io/Foo/bar:1.0");
  assertEquals(k, await targetKey(" ghcr.io/Foo/bar:1.0 "));
  assert(/^[a-z0-9.-]+$/.test(k), k);
  assert(k !== await targetKey("ghcr.io/foo/bar:1.1"));
});

Deno.test("assetName and checksumFor", () => {
  assertEquals(
    assetName("syft", "1.57.2", "linux", "aarch64"),
    "syft_1.57.2_linux_arm64.tar.gz",
  );
  assertEquals(
    checksumFor("abc  syft_1_linux_amd64.tar.gz\nDEF  other\n", "other"),
    "def",
  );
});

function fakeContext() {
  const resources: Record<string, Record<string, unknown>> = {};
  const files: Record<string, string> = {};
  return {
    resources,
    files,
    ctx: {
      globalArgs: {
        toolsDir: "/nonexistent",
        grypeBinary: "/bin/grype",
        syftBinary: "/bin/syft",
        depsDevUrl: "https://dd",
        goProxy: "https://gp",
        concurrency: 2,
      },
      writeResource: (
        spec: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        resources[`${spec}/${name}`] = data;
        return Promise.resolve({ name });
      },
      createFileWriter: (spec: string, name: string) => ({
        writeText: (t: string) => {
          files[`${spec}/${name}`] = t;
          return Promise.resolve({ name });
        },
      }),
    },
  };
}

const noFetch: Fetcher = () =>
  Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("") });

Deno.test("scan ssh host: dpkg graph, grype attached, files written", async () => {
  const calls: string[][] = [];
  const run: CommandRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "ssh") {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: "6.12.0-9-amd64\n#1 SMP Debian 6.12.0-9\n---SWAMP-SBOM---\n" +
          'ID=debian\nVERSION_ID="13"\nPRETTY_NAME="Debian 13"\n' +
          "---SWAMP-SBOM---\n" +
          "bash\t5.2\tamd64\t\tlibc6\t\t\tii \n" +
          "libc6\t2.41\tamd64\tglibc\t\t\t\tii \n" +
          "linux-image-6.12.0-9-amd64\t6.12.0-9\tamd64\tlinux-signed-amd64 (6.12.0+9)\t\t\t\tii \n" +
          "linux-image-6.1.0-30-amd64\t6.1.0-30\tamd64\tlinux-signed-amd64 (6.1.0+30)\t\t\t\tii \n" +
          "---SWAMP-SBOM---\n" +
          "bash/trixie,now 5.2 amd64 [installed,upgradable to: 5.2.1]\n" +
          "libc6/trixie,now 2.41 amd64 [installed]\n" +
          "linux-image-6.1.0-30-amd64/now 6.1.0-30 amd64 [installed,local]\n",
      });
    }
    if (args[0] === "version") {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: '{"version":"0.1"}',
      });
    }
    // grype
    return Promise.resolve({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        matches: [{
          artifact: { name: "libc6", version: "2.41" },
          vulnerability: { id: "CVE-9", severity: "Critical" },
        }, {
          artifact: { name: "bash", version: "5.2" },
          vulnerability: {
            id: "CVE-NEW",
            severity: "Unknown",
            description: "fresh",
          },
        }],
      }),
    });
  };
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources, files } = fakeContext();
  await scanImpl(deps, { targets: ["ssh://root@h1"] }, ctx);
  const key = await targetKey("ssh://root@h1");
  const s = resources[`sbom/${key}`];
  assertEquals(s.kind, "host");
  assertEquals(s.distro, "debian 13");
  assertEquals(s.components, 4);
  assertEquals(s.edges, 4); // root→bash, root→2 images, bash→libc6
  const host = s.host as {
    runningKernel: string;
    kernels: Array<{ release: string; running: boolean }>;
    obsolete: string[];
    upgradable: Array<{ name: string; installed: string; candidate: string }>;
  };
  assertEquals(host.runningKernel, "6.12.0-9-amd64");
  assertEquals(
    host.kernels.map((k) => [k.release, k.running]),
    [["6.1.0-30", false], ["6.12.0-9", true]],
  );
  assertEquals(host.obsolete, ["linux-image-6.1.0-30-amd64@6.1.0-30"]);
  assertEquals(host.upgradable, [{
    name: "bash",
    installed: "5.2",
    candidate: "5.2.1",
  }]);
  const vulns = s.vulns as {
    total: number;
    top: Array<{ id: string }>;
    unrated: Array<{ id: string; description: string }>;
  };
  assertEquals(vulns.total, 2);
  assertEquals(vulns.top.map((v) => v.id), ["CVE-9", "CVE-NEW"]);
  assertEquals(vulns.unrated, [{
    ...vulns.unrated[0],
    id: "CVE-NEW",
    description: "fresh",
  }]);
  assert(files[`tree/${key}.tree`].includes("libc6@2.41 (deb) [vulns C1]"));
  const sbomDoc = JSON.parse(files[`cyclonedx/${key}.cdx`]);
  assertEquals(sbomDoc.vulnerabilities, undefined);
  assertEquals(sbomDoc.components.length, 4);
  const vdr = JSON.parse(files[`vdr/${key}.vdr`]);
  assertEquals(vdr.vulnerabilities.length, 2);
  assertEquals((s.files as { vdr: string }).vdr, `${key}.vdr`);
  const grypeCall = calls.find((c) =>
    c[0] === "/bin/grype" && c[1].startsWith("sbom:")
  )!;
  assert(grypeCall.includes("debian:13"));
  assertEquals(calls[0].slice(-2)[0], "root@h1");
});

Deno.test("scan package: deps.dev graph, vulns off", async () => {
  const fetcher: Fetcher = (url) => {
    const ok = url ===
      "https://dd/v3/systems/pypi/packages/req/versions/2.0:dependencies";
    return Promise.resolve({
      ok,
      status: ok ? 200 : 404,
      text: () =>
        Promise.resolve(JSON.stringify({
          nodes: [
            { versionKey: { name: "req", version: "2.0" }, relation: "SELF" },
            {
              versionKey: { name: "idna", version: "3.7" },
              relation: "DIRECT",
            },
            { versionKey: { name: "x", version: "1" }, relation: "INDIRECT" },
          ],
          edges: [{ fromNode: 0, toNode: 1 }, { fromNode: 1, toNode: 2 }],
        })),
    });
  };
  const deps: Deps = {
    run: () => Promise.reject(new Error("no process expected")),
    fetcher,
    download: () => Promise.resolve(),
  };
  const { ctx, resources, files } = fakeContext();
  await scanImpl(deps, { targets: ["pkg:pypi/req@2.0"], vulns: false }, ctx);
  assertEquals(
    Object.keys(files).filter((f) => f.startsWith("vdr/")),
    [],
  );
  const s = resources[`sbom/${await targetKey("pkg:pypi/req@2.0")}`];
  assertEquals(s.components, 2);
  assertEquals(s.depth, 2);
  assertEquals(s.unresolvedCount, 0);
  assertEquals((s.files as { vdr?: string }).vdr, undefined);
});

Deno.test("scan reports every failed target after writing the good ones", async () => {
  const deps: Deps = {
    run: () =>
      Promise.resolve({ code: 255, stdout: "", stderr: "Permission denied" }),
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx } = fakeContext();
  const err = await assertRejects(() =>
    scanImpl(deps, { targets: ["ssh://h", "pkg:npm/a@1"], vulns: false }, ctx)
  );
  assert(String(err).includes("2/2 target(s) failed"));
  assert(String(err).includes("Permission denied"));
});

Deno.test("model declares scan, diff and tools", () => {
  assertEquals(Object.keys(model.methods).sort(), ["diff", "scan", "tools"]);
  assert(
    model.methods.scan.arguments.safeParse({ targets: [] }).success === false,
  );
});
