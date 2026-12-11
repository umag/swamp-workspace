/**
 * Coverage tests for @magistr/sbom: every method and every target kind is
 * driven through `scanImpl` / `toolsImpl` / `ensureTool` with an injected
 * runner, fetcher and downloader, so each branch runs without a network or
 * the real scanners.
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import {
  type CommandRunner,
  type Deps,
  ensureTool,
  scanImpl,
  targetKey,
  toolsImpl,
} from "./sbom.ts";
import type { Fetcher } from "./sbom_graph.ts";

const SYFT_DOC = JSON.stringify({
  artifacts: [
    {
      id: "a",
      name: "musl",
      version: "1.2.5-r0",
      type: "apk",
      purl: "pkg:apk/alpine/musl@1.2.5-r0?distro=alpine-3.20",
      metadata: { originPackage: "musl" },
    },
  ],
  artifactRelationships: [],
  distro: { id: "alpine", versionID: "3.20", prettyName: "Alpine 3.20" },
  source: { name: "alpine", version: "3.20" },
});

function ctxFor(extra: Record<string, unknown> = {}) {
  const resources: Record<string, Record<string, unknown>> = {};
  const files: Record<string, string> = {};
  return {
    resources,
    files,
    ctx: {
      globalArgs: {
        toolsDir: "/nonexistent",
        syftBinary: "/bin/syft",
        grypeBinary: "/bin/grype",
        depsDevUrl: "https://dd",
        goProxy: "https://gp",
        concurrency: 2,
        ...extra,
      },
      writeResource: (s: string, n: string, d: Record<string, unknown>) => {
        resources[`${s}/${n}`] = d;
        return Promise.resolve({ name: n });
      },
      createFileWriter: (s: string, n: string) => ({
        writeText: (t: string) => {
          files[`${s}/${n}`] = t;
          return Promise.resolve({ name: n });
        },
      }),
    },
  };
}

function recordingRunner(
  answer: (cmd: string, args: string[]) => string,
): CommandRunner & { calls: string[][] } {
  const calls: string[][] = [];
  const r = ((cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return Promise.resolve({ code: 0, stdout: answer(cmd, args), stderr: "" });
  }) as CommandRunner & { calls: string[][] };
  r.calls = calls;
  return r;
}

const noFetch: Fetcher = () =>
  Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve("") });

Deno.test("image target: syft argv carries the platform; root version from source", async () => {
  const run = recordingRunner(() => SYFT_DOC);
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = ctxFor();
  await scanImpl(
    deps,
    { targets: ["alpine:3.20"], platform: "linux/arm64", vulns: false },
    ctx,
  );
  assertEquals(run.calls[0], [
    "/bin/syft",
    "scan",
    "alpine:3.20",
    "-o",
    "syft-json",
    "-q",
    "--platform",
    "linux/arm64",
  ]);
  const s = resources[`sbom/${await targetKey("alpine:3.20")}`];
  assertEquals(s.root, { name: "alpine:3.20", version: "3.20" });
  assertEquals(s.distro, "alpine 3.20");
  assertEquals(s.tools, { syft: "custom" });
});

Deno.test("path target: directories scan as dir:, files as file:, missing paths fail", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const file = `${dir}/go.sum`;
    await Deno.writeTextFile(file, "");
    const run = recordingRunner(() => SYFT_DOC);
    const deps: Deps = {
      run,
      fetcher: noFetch,
      download: () => Promise.resolve(),
    };
    const { ctx } = ctxFor();
    await scanImpl(deps, { targets: [dir, file], vulns: false }, ctx);
    assertEquals(run.calls[0][2], `dir:${dir}`);
    assertEquals(run.calls[1][2], `file:${file}`);
    const err = await assertRejects(() =>
      scanImpl(deps, { targets: [`${dir}/nope`], vulns: false }, ctx)
    );
    assert(String(err).includes("path not found"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("repo target: shallow clone of the ref, HEAD recorded as root version", async () => {
  const run = recordingRunner((cmd, args) => {
    if (cmd === "git" && args.includes("rev-parse")) return "abc123\n";
    if (cmd === "git") return "";
    return SYFT_DOC;
  });
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = ctxFor();
  const target = "https://github.com/o/r.git#v1.2";
  await scanImpl(deps, { targets: [target], vulns: false }, ctx);
  const clone = run.calls[0];
  assertEquals(clone.slice(0, 7), [
    "git",
    "clone",
    "--depth",
    "1",
    "--quiet",
    "--branch",
    "v1.2",
  ]);
  const s = resources[`sbom/${await targetKey(target)}`];
  assertEquals(s.root, {
    name: "https://github.com/o/r.git",
    version: "v1.2@abc123",
  });
});

Deno.test("package target, Go: go.mod requirements are added and expanded", async () => {
  const fetcher: Fetcher = (url) => {
    const table: Record<string, string> = {
      "https://gp/github.com/a/b/@v/v1.0.0.mod":
        "module github.com/a/b\nrequire github.com/c/d v0.1.0\n",
      "https://gp/github.com/c/d/@v/v0.1.0.mod": "module github.com/c/d\n",
    };
    const body = table[url];
    return Promise.resolve({
      ok: body !== undefined,
      status: body ? 200 : 404,
      text: () => Promise.resolve(body ?? ""),
    });
  };
  const deps: Deps = {
    run: () => Promise.reject(new Error("no process")),
    fetcher,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = ctxFor();
  const target = "pkg:golang/github.com/a/b@v1.0.0";
  await scanImpl(deps, { targets: [target], vulns: false }, ctx);
  const s = resources[`sbom/${await targetKey(target)}`];
  assertEquals(s.components, 1);
  assertEquals(s.declaredOnly, 1);
  assertEquals(s.depth, 1);
  assertEquals((s.gapFill as { lookups: number }).lookups, 2);
});

Deno.test("package target: a deps.dev error fails the target with its status", async () => {
  const deps: Deps = {
    run: () => Promise.reject(new Error("no process")),
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx } = ctxFor();
  const err = await assertRejects(() =>
    scanImpl(deps, { targets: ["pkg:npm/missing@0.0.0"], vulns: false }, ctx)
  );
  assert(String(err).includes("deps.dev 404"));
});

Deno.test("host target: a host without dpkg output is reported, not parsed as empty", async () => {
  const run = recordingRunner(() => "6.1.0\n#1\n");
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx } = ctxFor({ sshIdentityFile: "/k" });
  const err = await assertRejects(() =>
    scanImpl(deps, { targets: ["ssh://h:2200"], vulns: false }, ctx)
  );
  assert(String(err).includes("not Debian/Ubuntu"));
  const ssh = run.calls[0];
  assert(ssh.includes("-i") && ssh.includes("/k"));
  assertEquals(ssh[ssh.indexOf("-p") + 1], "2200");
  assertEquals(ssh[ssh.length - 2], "h");
});

Deno.test("gapFill false skips every lookup", async () => {
  const doc = JSON.stringify({
    artifacts: [{
      id: "1",
      name: "x",
      version: "1",
      type: "npm",
      purl: "pkg:npm/x@1",
    }],
  });
  const run = recordingRunner(() => doc);
  let fetched = 0;
  const deps: Deps = {
    run,
    fetcher: () => {
      fetched++;
      return noFetch("");
    },
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = ctxFor();
  await scanImpl(
    deps,
    { targets: ["node:22"], gapFill: false, vulns: false },
    ctx,
  );
  assertEquals(fetched, 0);
  const s = resources[`sbom/${await targetKey("node:22")}`];
  assertEquals((s.gapFill as { enabled: boolean }).enabled, false);
});

Deno.test("tools: versions and grype DB status are recorded; updateDb runs db update", async () => {
  const run = recordingRunner((_cmd, args) => {
    if (args[0] === "version") return '{"version":"9.9.9"}';
    if (args[0] === "db" && args[1] === "status") {
      return '{"valid":true,"built":"2026-12-10T06:26:23Z","schemaVersion":"v6.1.10"}';
    }
    return "";
  });
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = ctxFor({ grypeDbDir: "/db" });
  await toolsImpl(deps, { updateDb: true }, ctx);
  assert(run.calls.some((c) => c[1] === "db" && c[2] === "update"));
  const t = resources["tools/tools"];
  assertEquals(t.syft, { path: "/bin/syft", version: "9.9.9" });
  assertEquals(t.grypeDb, {
    dir: "/db",
    valid: true,
    built: "2026-12-10T06:26:23Z",
    schemaVersion: "v6.1.10",
  });
});

Deno.test("tools: an unreadable grype DB status is recorded as invalid", async () => {
  const run = recordingRunner(() => "not json");
  const deps: Deps = {
    run,
    fetcher: noFetch,
    download: () => Promise.resolve(),
  };
  const { ctx, resources } = ctxFor();
  await toolsImpl(deps, {}, ctx);
  const t = resources["tools/tools"] as { grypeDb: { valid: boolean } };
  assertEquals(t.grypeDb.valid, false);
});

Deno.test("ensureTool: a verified download is extracted, made executable and reused", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const payload = new TextEncoder().encode("tarball");
    const d = await crypto.subtle.digest("SHA-256", payload);
    const sum = [...new Uint8Array(d)].map((b) =>
      b.toString(16).padStart(2, "0")
    ).join("");
    const os = Deno.build.os === "darwin" ? "darwin" : "linux";
    const arch = Deno.build.arch === "aarch64" ? "arm64" : "amd64";
    const asset = `grype_2.0.0_${os}_${arch}.tar.gz`;
    let downloads = 0;
    const deps: Deps = {
      run: (cmd, args) => {
        assertEquals(cmd, "tar");
        Deno.writeTextFileSync(`${args[3]}/grype`, "#!/bin/sh\n");
        return Promise.resolve({ code: 0, stdout: "", stderr: "" });
      },
      fetcher: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          text: () => Promise.resolve(`${sum}  ${asset}\n`),
        }),
      download: (_u, path) => {
        downloads++;
        return Deno.writeFile(path, payload);
      },
    };
    const g = {
      toolsDir: dir,
      syftVersion: "1.0.0",
      grypeVersion: "2.0.0",
      depsDevUrl: "",
      goProxy: "",
      concurrency: 1,
    };
    const bin = await ensureTool(deps, g, "grype");
    assertEquals(bin, `${dir}/grype-2.0.0/grype`);
    assertEquals((Deno.statSync(bin).mode ?? 0) & 0o111, 0o111);
    assertEquals(await ensureTool(deps, g, "grype"), bin);
    assertEquals(downloads, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
