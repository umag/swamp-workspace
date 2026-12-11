import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.13";
import {
  edn2jsonProgram,
  firstError,
  LabelSchema,
  optionFlags,
  OptionsSchema,
  outcomeFromExit,
  parseJavaMajor,
  summarizeResults,
  tail,
} from "./lib/common.ts";
import {
  ClusterSchema,
  nodeProblems,
  parseProbe,
  sshOptions,
} from "./lib/cluster.ts";
import { checkerArgv, parseCheckerOutput } from "./jepsen_checker.ts";
import { maelstromArgv } from "./jepsen_maelstrom.ts";
import { suiteName, testArgv } from "./jepsen_suite.ts";
import {
  condaPackagesFor,
  mambaPlatform,
  readiness,
  systemPackagesFor,
} from "./jepsen_toolchain.ts";
import { model as checkerModel } from "./jepsen_checker.ts";
import { model as maelstromModel } from "./jepsen_maelstrom.ts";
import { model as testModel } from "./jepsen_suite.ts";

Deno.test("parseJavaMajor handles legacy and modern version strings", () => {
  assertEquals(parseJavaMajor('java version "1.8.0_351"'), 8);
  assertEquals(parseJavaMajor('openjdk version "21.0.5" 2024-10-15'), 21);
  assertEquals(parseJavaMajor('openjdk version "25" 2025-09-16'), 25);
  assertEquals(parseJavaMajor("no version here"), null);
});

Deno.test("tail keeps the end of long output", () => {
  assertEquals(tail("abcdef", 3), "def");
  assertEquals(tail("ab", 3), "ab");
});

Deno.test("outcomeFromExit follows Jepsen exit codes", () => {
  assertEquals(outcomeFromExit(0), "valid");
  assertEquals(outcomeFromExit(1), "invalid");
  assertEquals(outcomeFromExit(2), "unknown");
  assertEquals(outcomeFromExit(255), "crashed");
  assertEquals(outcomeFromExit(124), "crashed");
});

Deno.test("summarizeResults collects nested validity and anomalies", () => {
  const s = summarizeResults({
    "valid?": false,
    perf: { "valid?": true },
    workload: {
      "valid?": false,
      "anomaly-types": ["G-single", "G1c"],
      anomalies: { "G-single": [{}], internal: [{}] },
    },
    stats: { "valid?": "unknown" },
  });
  assertEquals(s.valid, false);
  assertEquals(s.checkers, {
    perf: true,
    workload: false,
    stats: "unknown",
  });
  assertEquals(s.anomalyTypes, ["G-single", "G1c", "internal"]);
  assertEquals(s.notValidAt.sort(), ["stats", "workload"]);
});

Deno.test("summarizeResults treats non-boolean validity as unknown", () => {
  assertEquals(summarizeResults({ "valid?": "unknown" }).valid, "unknown");
  assertEquals(summarizeResults(null).valid, "unknown");
  assertEquals(summarizeResults([1, 2]).valid, "unknown");
});

Deno.test("optionFlags renders values and bare boolean flags", () => {
  assertEquals(
    optionFlags({ "key-count": 3, "log-net-send": true, skip: false }),
    ["--key-count", "3", "--log-net-send"],
  );
});

Deno.test("OptionsSchema rejects __proto__ and non-flag keys", () => {
  assertThrows(() => OptionsSchema.parse(JSON.parse('{"__proto__": 1}')));
  assertThrows(() => OptionsSchema.parse({ "Bad Key": 1 }));
  assertEquals(OptionsSchema.parse({ "ops-per-key": 10 }), {
    "ops-per-key": 10,
  });
});

Deno.test("LabelSchema rejects the reserved name latest", () => {
  assertThrows(() => LabelSchema.parse("latest"));
  assertThrows(() => LabelSchema.parse("Has Space"));
  assertEquals(LabelSchema.parse("etcd-append-1"), "etcd-append-1");
});

Deno.test("edn2jsonProgram embeds paths as Clojure string literals", () => {
  const p = edn2jsonProgram('/tmp/a "b".edn', "/tmp/out.json");
  assert(p.includes('(io/reader "/tmp/a \\"b\\".edn")'));
  assert(p.includes('(spit "/tmp/out.json"'));
  assert(p.includes(":default tagged-literal"));
});

Deno.test("checkerArgv passes Elle options only to Elle models", () => {
  const elle = checkerArgv(
    checkerModel.methods.check.arguments.parse({
      history: "/h/history.edn",
      model: "list-append",
      consistencyModels: ["serializable", "snapshot-isolation"],
      anomalies: ["G1c"],
    }),
    "/out",
  );
  assertEquals(elle, [
    "--model",
    "list-append",
    "--format",
    "edn",
    "--output",
    "json",
    "--consistency-models",
    "serializable,snapshot-isolation",
    "--anomalies",
    "G1c",
    "--plot-format",
    "svg",
    "--directory",
    "/out",
    "/h/history.edn",
  ]);
  const knossos = checkerArgv(
    checkerModel.methods.check.arguments.parse({
      history: "/h/h.json",
      model: "cas-register",
      consistencyModels: ["serializable"],
    }),
    "/out",
  );
  assertEquals(knossos, [
    "--model",
    "cas-register",
    "--format",
    "json",
    "--output",
    "json",
    "/h/h.json",
  ]);
});

Deno.test("checkerArgv adds bank options", () => {
  const a = checkerArgv(
    checkerModel.methods.check.arguments.parse({
      history: "/h/bank.edn",
      model: "bank",
      totalAmount: 100,
      maxTransfer: 5,
      allowNegativeBalances: true,
    }),
    "/out",
  );
  assertEquals(a.slice(6), [
    "--total-amount",
    "100",
    "--max-transfer",
    "5",
    "--allow-negative-balances",
    "/h/bank.edn",
  ]);
});

Deno.test("parseCheckerOutput skips log lines before the JSON", () => {
  const out = 'INFO something\n{"valid?": false,\n "anomaly-types": ["G0"]}\n';
  assertEquals(parseCheckerOutput(out), {
    "valid?": false,
    "anomaly-types": ["G0"],
  });
  assertThrows(() => parseCheckerOutput("no json"));
});

Deno.test("maelstromArgv maps arguments to flags, bin args last", () => {
  const a = maelstromArgv(maelstromModel.methods.run.arguments.parse({
    workload: "lin-kv",
    bin: "/bin/node",
    binArgs: ["--verbose"],
    nodeCount: 3,
    timeLimit: 20,
    rate: 10,
    nemesis: ["partition", "pause"],
    availability: "total",
    consistencyModels: ["linearizable"],
    options: { "key-count": 4 },
  }));
  assertEquals(a, [
    "test",
    "-w",
    "lin-kv",
    "--bin",
    "/bin/node",
    "--node-count",
    "3",
    "--time-limit",
    "20",
    "--rate",
    "10",
    "--nemesis",
    "partition,pause",
    "--availability",
    "total",
    "--consistency-models",
    "linearizable",
    "--key-count",
    "4",
    "--verbose",
  ]);
});

const cluster = {
  provider: "static",
  nodes: ["n1", "n2", "n3"],
  ssh: { user: "admin", keyPath: "/k/id", strictHostKeyChecking: false },
  registeredAt: "2026-12-02T00:00:00Z",
};

Deno.test("testArgv builds lein run test from the cluster contract", () => {
  const a = testArgv(testModel.methods.run.arguments.parse({
    cluster,
    workload: "append",
    nemesis: ["partition", "kill"],
    timeLimit: 300,
    options: { "ops-per-key": 100, "lazyfs": true },
  }));
  assertEquals(a, [
    "run",
    "test",
    "--nodes",
    "n1,n2,n3",
    "--username",
    "admin",
    "--time-limit",
    "300",
    "--concurrency",
    "1n",
    "--test-count",
    "1",
    "--ssh-private-key",
    "/k/id",
    "--workload",
    "append",
    "--nemesis",
    "partition,kill",
    "--ops-per-key",
    "100",
    "--lazyfs",
  ]);
});

Deno.test("ClusterSchema rejects shell metacharacters in hosts", () => {
  assertThrows(() =>
    ClusterSchema.parse({ ...cluster, nodes: ["n1;rm -rf /"] })
  );
  assertThrows(() => ClusterSchema.parse({ ...cluster, nodes: [] }));
  assertThrows(() =>
    ClusterSchema.parse({ ...cluster, ssh: { ...cluster.ssh, user: "a b" } })
  );
});

Deno.test("sshOptions disables host key checks only when asked", () => {
  const loose = sshOptions(ClusterSchema.parse(cluster));
  assert(loose.includes("StrictHostKeyChecking=accept-new"));
  assert(!loose.some((o) => o.includes("/dev/null")));
  assert(loose.includes("/k/id"));
  const strict = sshOptions(ClusterSchema.parse({
    ...cluster,
    ssh: { user: "root", keyPath: null, strictHostKeyChecking: true },
  }));
  assert(strict.includes("StrictHostKeyChecking=yes"));
  assert(!strict.includes("-i"));
});

Deno.test("parseProbe and nodeProblems flag missing sudo and iptables", () => {
  const ok = parseProbe(
    "n1",
    "KERNEL=Linux 6.1\nOS=debian 12\nSUDO=1\nIPTABLES=1\n",
  );
  assertEquals(ok.os, "debian 12");
  assertEquals(nodeProblems(ok), []);
  const bad = parseProbe("n2", "KERNEL=Linux\nOS=alpine 3.20\nSUDO=0\n");
  assertEquals(nodeProblems(bad).length, 3);
  assertEquals(
    nodeProblems({
      host: "n3",
      reachable: false,
      os: null,
      kernel: null,
      sudo: false,
      iptables: false,
      error: "timeout",
    }),
    ["n3: unreachable (timeout)"],
  );
});

Deno.test("suiteName derives a directory from the repo URL", () => {
  const base = {
    maelstromVersion: "0.2.4",
    elleCliVersion: "0.1.11",
    ref: "main",
  };
  assertEquals(
    suiteName({ ...base, repo: "https://github.com/jepsen-io/etcd.git" }),
    "etcd",
  );
  assertEquals(
    suiteName({ ...base, repo: "git@github.com:Foo/Bar_DB" }),
    "bar_db",
  );
  assertEquals(
    suiteName({ ...base, repo: "https://x/y", name: "mine" }),
    "mine",
  );
});

Deno.test("test globals reject subdir escapes", () => {
  assertThrows(() =>
    testModel.globalArguments.parse({
      repo: "https://github.com/jepsen-io/etcd",
      subdir: "../../etc",
    })
  );
});

Deno.test("readiness reports per-part readiness and missing tools", () => {
  const tool = (p: string | null) => ({ path: p, version: p ? "1" : null });
  const r = readiness({
    home: "/h",
    platform: "darwin-x86_64",
    java: { home: "/j", bin: "/j/bin/java", major: 21 },
    javaTooOld: [],
    lein: tool(null),
    graphviz: tool("/dot"),
    gnuplot: tool("/gp"),
    git: tool("/git"),
    ssh: tool("/ssh"),
    maelstrom: tool("/m.jar"),
    elleCli: tool("/e.jar"),
  });
  assertEquals(r.ready, { maelstrom: true, checker: true, jepsen: false });
  assertEquals(r.missing, ["leiningen"]);
});

Deno.test("systemPackagesFor maps tools to brew and apt packages", () => {
  assertEquals(systemPackagesFor(["jdk21", "gnuplot", "maelstrom"], "darwin"), {
    manager: "brew",
    packages: ["openjdk@21", "gnuplot"],
  });
  assertEquals(systemPackagesFor(["jdk21", "ssh"], "linux"), {
    manager: "apt",
    packages: ["openjdk-21-jdk-headless", "openssh-client"],
  });
  assertEquals(systemPackagesFor(["jdk21"], "windows"), null);
});

Deno.test("condaPackagesFor maps only conda-provided tools", () => {
  assertEquals(
    condaPackagesFor(["jdk21", "leiningen", "graphviz", "gnuplot", "git"]),
    ["openjdk=21", "graphviz", "gnuplot"],
  );
  assertEquals(condaPackagesFor(["maelstrom"]), []);
});

Deno.test("mambaPlatform covers macOS and Linux on both CPUs", () => {
  assertEquals(mambaPlatform("darwin", "x86_64"), "osx-64");
  assertEquals(mambaPlatform("darwin", "aarch64"), "osx-arm64");
  assertEquals(mambaPlatform("linux", "x86_64"), "linux-64");
  assertEquals(mambaPlatform("linux", "aarch64"), "linux-aarch64");
  assertEquals(mambaPlatform("windows", "x86_64"), null);
});

Deno.test("firstError finds the root exception line", () => {
  const out = [
    "INFO starting",
    "clojure.lang.ExceptionInfo: Generator threw java.lang.AssertionError - Assert failed: raise :concurrency",
    "\tat jepsen.generator.Any.op(generator.clj:960)",
  ].join("\n");
  assertEquals(
    firstError(out),
    "clojure.lang.ExceptionInfo: Generator threw java.lang.AssertionError - Assert failed: raise :concurrency",
  );
  assertEquals(firstError("all good"), null);
});
