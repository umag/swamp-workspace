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

Deno.test("model declares scan, diff, fleet and tools", () => {
  assertEquals(Object.keys(model.methods).sort(), [
    "diff",
    "fleet",
    "scan",
    "tools",
  ]);
  assert(
    model.methods.scan.arguments.safeParse({ targets: [] }).success === false,
  );
});

Deno.test("assets: one timeline per software, versions from each target kind", async () => {
  const { assetOf, imageRepository, imageVersion } = await import("./sbom.ts");
  assertEquals(imageRepository("traefik:v3.6"), "traefik");
  assertEquals(
    imageRepository("registry:docker.io/library/traefik:v3.7.22"),
    "traefik",
  );
  assertEquals(imageRepository("ghcr.io/o/app@sha256:abc"), "ghcr.io/o/app");
  assertEquals(imageRepository("localhost:5000/x:1"), "localhost:5000/x");
  assertEquals(imageVersion("traefik:v3.7.22"), "v3.7.22");
  assertEquals(
    imageVersion("ghcr.io/o/app@sha256:0123456789abcdef"),
    "0123456789ab",
  );
  const r = { name: "x", version: "" };
  assertEquals(assetOf(parseTarget("traefik:v3.6"), r).name, "traefik");
  assertEquals(
    assetOf(parseTarget("traefik:v3.7.22"), r).name,
    assetOf(parseTarget("registry:traefik:v3.6"), r).name,
  );
  assertEquals(assetOf(parseTarget("pkg:npm/express@4.21.2"), r), {
    name: "npm/express",
    version: "4.21.2",
    observed: "artifact",
  });
  assertEquals(
    assetOf(parseTarget("ssh://root@h"), {
      name: "h",
      version: "Ubuntu 26.04.1 LTS",
    }, {
      runningKernel: "7.0.0-48-generic",
    }),
    {
      name: "h",
      version: "Ubuntu 26.04.1 LTS · 7.0.0-48-generic",
      observed: "running",
    },
  );
  const c = parseTarget("container+ssh://root@10.0.0.2/traefik");
  assertEquals(c.kind === "container" && [c.host, c.container], [
    "10.0.0.2",
    "traefik",
  ]);
  assertEquals(
    assetOf(c, { name: "traefik", version: "v3.7.22" }, {
      imageRef: "traefik:v3.7.22",
    }),
    { name: "traefik", version: "v3.7.22", observed: "running" },
  );
});

Deno.test("container target: rejects hostile names; scans the running image by digest", async () => {
  for (
    const bad of [
      "container+ssh://h/a;b",
      "container+ssh://h/",
      "container+ssh://h/$(x)",
    ]
  ) {
    let threw = false;
    try {
      parseTarget(bad);
    } catch {
      threw = true;
    }
    assert(threw, bad);
  }
  const calls: string[][] = [];
  const run: CommandRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === "ssh") {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: 'traefik:v3.7.22\nsha256:img\n["traefik@sha256:aaa"]\n',
      });
    }
    return Promise.resolve({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({ artifacts: [], source: { version: "" } }),
    });
  };
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = fakeContext();
  const target = "container+ssh://root@10.0.0.2/traefik";
  await scanImpl(deps, { targets: [target], vulns: false }, ctx);
  assertEquals(calls[1].slice(0, 3), [
    "/bin/syft",
    "scan",
    "registry:traefik@sha256:aaa",
  ]);
  const s = resources[`sbom/${await targetKey(target)}`];
  assertEquals(s.kind, "container");
  assertEquals(s.asset, {
    name: "traefik",
    version: "v3.7.22",
    observed: "running",
  });
});

Deno.test("fleet: discovers dpkg + containers per host, excludes, reuses unchanged graphs", async () => {
  const { fleetImpl, parseFleetProbe } = await import("./sbom.ts");
  assertEquals(parseFleetProbe("DPKG=1\nC=traefik\nC=bad;name\nC=immich\n"), {
    dpkg: true,
    containers: ["immich", "traefik"],
  });
  const vdr = {
    metadata: {
      component: {
        "bom-ref": "target:traefik",
        type: "container",
        name: "traefik",
        version: "v3.7.22",
        properties: [{ name: "scan:distro", value: "alpine:3.25.0" }],
      },
    },
    components: [{
      "bom-ref": "pkg:apk/alpine/musl@1.2.6-r7",
      type: "library",
      name: "musl",
      version: "1.2.6-r7",
      purl: "pkg:apk/alpine/musl@1.2.6-r7",
      properties: [{ name: "swamp-sbom:present", value: "true" }],
    }],
    dependencies: [{
      ref: "target:traefik",
      dependsOn: ["pkg:apk/alpine/musl@1.2.6-r7"],
    }],
  };
  const calls: string[][] = [];
  const run: CommandRunner = (cmd, args) => {
    calls.push([cmd, ...args]);
    const last = args[args.length - 1] ?? "";
    if (cmd === "ssh" && last.includes("dpkg-query >/dev/null")) {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: "C=traefik\nC=skipme\n",
      });
    }
    if (cmd === "ssh" && last.includes("docker inspect")) {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: 'traefik:v3.7.22\nsha256:img\n["traefik@sha256:same"]\n',
      });
    }
    if (args[0] === "version") {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: '{"version":"1"}',
      });
    }
    return Promise.resolve({ code: 0, stderr: "", stdout: '{"matches":[]}' });
  };
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = fakeContext();
  const target = "container+ssh://root@h/traefik";
  const key = await targetKey(target);
  const full = {
    ...ctx,
    modelType: "@magistr/sbom",
    modelId: "m1",
    readResource: (name: string) =>
      Promise.resolve(name === key ? { fingerprint: "sha256:same" } : null),
    dataRepository: {
      findByName: () => Promise.resolve(null),
      getContent: (_t: string, _m: string, name: string) =>
        Promise.resolve(
          name === `${key}.vdr`
            ? new TextEncoder().encode(JSON.stringify(vdr))
            : null,
        ),
    },
  };
  await fleetImpl(deps, { hosts: ["ssh://root@h"], exclude: ["skipme"] }, full);
  const f = resources["fleet/fleet"] as {
    hosts: Array<{ targets: string[] }>;
    counts: Record<string, number>;
  };
  assertEquals(f.hosts[0].targets, [target]);
  assertEquals(f.counts, {
    targets: 1,
    rebuilt: 0,
    reused: 1,
    failed: 0,
    hostsFailed: 0,
  });
  assert(!calls.some((c) => c[0] === "/bin/syft"), "reused graph: no syft run");
  const s = resources[`sbom/${key}`];
  assertEquals(s.graph, "reused");
  assertEquals(s.components, 1);
  const grype = calls.find((c) =>
    c[0] === "/bin/grype" && c[1].startsWith("sbom:")
  )!;
  assert(
    grype.includes("alpine:3.25.0"),
    "distro carried through the reused graph",
  );
});

Deno.test("fleet: a changed digest rebuilds; a local image streams through docker save", async () => {
  const { fleetImpl } = await import("./sbom.ts");
  const calls: string[][] = [];
  const run: CommandRunner = (cmd, args, opts) => {
    calls.push([cmd, ...args]);
    const last = args[args.length - 1] ?? "";
    if (cmd === "ssh" && last.includes("dpkg-query >/dev/null")) {
      return Promise.resolve({ code: 0, stderr: "", stdout: "C=local\n" });
    }
    if (cmd === "ssh" && last.includes("docker inspect")) {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: "app:local\nsha256:imgid\n[]\n",
      });
    }
    if (cmd === "sh") {
      assertEquals(last, "docker save sha256:imgid");
      assert(opts?.env?.SBOM_OUT?.endsWith("image.tar"));
      return Promise.resolve({ code: 0, stderr: "", stdout: "" });
    }
    return Promise.resolve({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({ artifacts: [] }),
    });
  };
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = fakeContext();
  await fleetImpl(deps, { hosts: ["ssh://h"], vulns: false }, {
    ...ctx,
    readResource: () => Promise.resolve({ fingerprint: "sha256:older" }),
  });
  const syft = calls.find((c) => c[0] === "/bin/syft")!;
  assert(syft[2].startsWith("docker-archive:"), syft[2]);
  const s = resources[`sbom/${await targetKey("container+ssh://h/local")}`];
  assertEquals([s.graph, s.fingerprint], ["rebuilt", "sha256:imgid"]);
});

Deno.test("containers: docker's own image ref keeps a registry: name", async () => {
  const { imageRepository, imageVersion, parseContainerInspect } = await import(
    "./sbom.ts"
  );
  // Unraid's DockerRegistry runs the Docker Hub image "registry:2.8.2".
  assertEquals(imageRepository("registry:2.8.2", false), "registry");
  assertEquals(imageVersion("registry:2.8.2", false), "2.8.2");
  assertEquals(imageRepository("registry:2.8.2"), "2.8.2");
  const info = parseContainerInspect(
    'registry:2.8.2\nsha256:i\n["registry@sha256:d"]\n{"a":"b"}\nnull\n["X=1"]\n',
  );
  assertEquals(info.labels, { a: "b" });
  assertEquals(info.imageLabels, {});
  assertEquals(info.env, ["X=1"]);
  // Older output (three lines) still parses.
  assertEquals(parseContainerInspect("a:1\nsha256:i\n[]\n").labels, {});
});

Deno.test("containers: placement from compose and Unraid labels", async () => {
  const { containerPlacement } = await import("./sbom.ts");
  assertEquals(
    containerPlacement("h", "immich_server", {
      "com.docker.compose.project": "immich",
      "com.docker.compose.service": "immich-server",
    }),
    {
      host: "h",
      group: "immich",
      groupKind: "compose",
      service: "immich-server",
      container: "immich_server",
    },
  );
  assertEquals(
    containerPlacement("h", "MongoDB", {
      "net.unraid.docker.managed": "dockerman",
    }).groupKind,
    "unraid",
  );
  assertEquals(containerPlacement("h", "x", {}).group, "standalone");
});

Deno.test("containers: a floating tag resolves to the version inside the image", async () => {
  const { containerVersion } = await import("./sbom.ts");
  assertEquals(
    containerVersion("traefik:v3.7.22", "sha256:a", {}, []),
    "v3.7.22",
  );
  assertEquals(
    containerVersion("mongo:7", "sha256:abcdef1234567", {}, [
      "PATH=/bin",
      "MONGO_VERSION=7.0.28",
    ]),
    "7.0.28",
  );
  assertEquals(
    containerVersion("postgres:15", "sha256:a", {}, ["PG_VERSION=15.15-1"]),
    "15.15-1",
  );
  assertEquals(
    containerVersion("ghcr.io/x/app:latest", "sha256:a", {
      "org.opencontainers.image.version": "1.4.0",
    }, []),
    "1.4.0",
  );
  // Real images from the Unraid host (2026-12-12).
  const ubuntu = {
    "org.opencontainers.image.ref.name": "ubuntu",
    "org.opencontainers.image.version": "22.04",
  };
  assertEquals(
    containerVersion("mongo:7", "sha256:a", ubuntu, ["MONGO_VERSION=7.0.50"]),
    "7.0.50",
  );
  assertEquals(
    containerVersion("clickhouse/clickhouse-server:25.8", "sha256:a", {
      ...ubuntu,
      "com.clickhouse.build.version": "25.8.33.6",
    }, []),
    "25.8.33.6",
  );
  assertEquals(
    containerVersion(
      "redis/redis-stack-server:latest",
      "sha256:abcdef1234567",
      ubuntu,
      [],
    ),
    "latest@abcdef123456",
  );
  assertEquals(
    containerVersion("x/app:latest", "sha256:abcdef1234567890", {}, []),
    "latest@abcdef123456",
  );
});

Deno.test("containers: scan records placement and the resolved version", async () => {
  const run: CommandRunner = (cmd) => {
    if (cmd === "ssh") {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: 'mongo:7\nsha256:img\n["mongo@sha256:aaa"]\n' +
          '{"net.unraid.docker.managed":"dockerman"}\n{}\n["MONGO_VERSION=7.0.28"]\n',
      });
    }
    return Promise.resolve({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({ artifacts: [], source: { version: "" } }),
    });
  };
  const { ctx, resources } = fakeContext();
  const target = "container+ssh://root@10.0.0.2/MongoDB";
  await scanImpl(
    { run, fetcher: noFetch, download: () => Promise.resolve() },
    { targets: [target], vulns: false },
    ctx,
  );
  const s = resources[`sbom/${await targetKey(target)}`];
  assertEquals(s.asset, {
    name: "mongo",
    version: "7.0.28",
    observed: "running",
  });
  assertEquals(s.placement, {
    host: "10.0.0.2",
    group: "Unraid templates",
    groupKind: "unraid",
    service: "MongoDB",
    container: "MongoDB",
  });
});

Deno.test("containers: an OCI version equal to the distro release is the base image's, not the software's", async () => {
  const run: CommandRunner = (cmd) => {
    if (cmd === "ssh") {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout:
          'ghcr.io/shokoanime/server:latest\nsha256:img\n["ghcr.io/shokoanime/server@sha256:abcdef1234567"]\n' +
          '{}\n{"org.opencontainers.image.version":"24.04"}\n[]\n',
      });
    }
    return Promise.resolve({
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        artifacts: [],
        source: { version: "" },
        distro: { id: "ubuntu", versionID: "24.04", name: "Ubuntu" },
      }),
    });
  };
  const { ctx, resources } = fakeContext();
  const target = "container+ssh://h/shoko_server";
  await scanImpl(
    { run, fetcher: noFetch, download: () => Promise.resolve() },
    { targets: [target], vulns: false },
    ctx,
  );
  const s = resources[`sbom/${await targetKey(target)}`];
  assertEquals(
    (s.asset as { version: string }).version,
    "latest@abcdef123456",
  );
});

Deno.test("fleet: a container that exits before its scan is reported, not a failure", async () => {
  const { fleetImpl } = await import("./sbom.ts");
  const run: CommandRunner = (cmd, args) => {
    const last = args[args.length - 1] ?? "";
    if (cmd === "ssh" && last.includes("dpkg-query >/dev/null")) {
      return Promise.resolve({
        code: 0,
        stderr: "",
        stdout: "C=kind_thompson\n",
      });
    }
    if (cmd === "ssh" && last.includes("docker inspect")) {
      return Promise.resolve({
        code: 1,
        stderr: "Error: No such object: kind_thompson",
        stdout: "",
      });
    }
    return Promise.resolve({ code: 0, stderr: "", stdout: '{"matches":[]}' });
  };
  const { ctx, resources } = fakeContext();
  await fleetImpl(
    { run, fetcher: noFetch, download: () => Promise.resolve() },
    { hosts: ["ssh://h"], vulns: false },
    ctx,
  );
  const fleet = resources["fleet/fleet"] as {
    counts: { failed: number };
    results: Array<{ gone?: boolean }>;
  };
  assertEquals(fleet.counts.failed, 0);
  assertEquals(fleet.results[0].gone, true);
});
