/**
 * Method suite: every behavior's `.execute()` against a fake context and a
 * stubbed `Deno.Command` (no java, ssh, curl, git or swamp is run).
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { model as toolchain } from "./jepsen_toolchain.ts";
import { model as checker } from "./jepsen_checker.ts";
import { model as cluster } from "./jepsen_cluster.ts";
import { model as kv } from "./jepsen_kv.ts";
import { model as suite } from "./jepsen_suite.ts";
import { model as maelstrom } from "./jepsen_maelstrom.ts";
import { model as harness } from "./jepsen_swamp_harness.ts";

// --------------------------------------------------------------- harness

type Call = { cmd: string; args: string[] };
type Reply = { code?: number; stdout?: string; stderr?: string };

/** Replace Deno.Command with a router; returns the recorded calls. */
function stubCommand(router: (c: Call) => Reply | undefined) {
  const calls: Call[] = [];
  const real = Deno.Command;
  class Fake {
    #c: Call;
    constructor(cmd: string, opts: { args?: string[] }) {
      this.#c = { cmd, args: opts.args ?? [] };
    }
    #reply() {
      calls.push(this.#c);
      const r = router(this.#c) ?? { code: 127 };
      const enc = new TextEncoder();
      return {
        code: r.code ?? 0,
        success: (r.code ?? 0) === 0,
        stdout: enc.encode(r.stdout ?? ""),
        stderr: enc.encode(r.stderr ?? ""),
        signal: null,
      };
    }
    spawn() {
      const out = this.#reply();
      return {
        stdin: new WritableStream<Uint8Array>(),
        output: () => Promise.resolve(out),
      };
    }
    output() {
      return Promise.resolve(this.#reply());
    }
  }
  // deno-lint-ignore no-explicit-any
  (Deno as any).Command = Fake;
  return {
    calls,
    restore: () => {
      // deno-lint-ignore no-explicit-any
      (Deno as any).Command = real;
    },
  };
}

function fakeContext(
  globalArgs: Record<string, unknown>,
  stored: Record<string, unknown> = {},
) {
  const written: {
    spec: string;
    name: string;
    data: Record<string, unknown>;
  }[] = [];
  return {
    written,
    context: {
      globalArgs,
      writeResource: (
        spec: string,
        name: string,
        data: Record<string, unknown>,
      ) => {
        written.push({ spec, name, data });
        return Promise.resolve({ spec, name });
      },
      readResource: (name: string) => Promise.resolve(stored[name] ?? null),
      logger: { info: () => {} },
    },
  };
}

const JAVA_21 = 'openjdk version "21.0.5" 2024-10-15';

// --------------------------------------------------------------- toolchain

Deno.test("toolchain.status records what is missing when nothing is installed", async () => {
  const home = await Deno.makeTempDir();
  const s = stubCommand(() => ({ code: 1 }));
  try {
    const { context, written } = fakeContext({
      home,
      javaHome: `${home}/nojdk`,
    });
    await toolchain.methods.status.execute({}, context);
    const t = written[0];
    assertEquals(t.spec, "toolchain");
    assert((t.data.missing as string[]).includes("jdk21"));
    assertEquals(t.data.ready, {
      maelstrom: false,
      checker: false,
      jepsen: false,
    });
  } finally {
    s.restore();
  }
});

Deno.test("toolchain.status finds a JDK 21 and rejects Java 8", async () => {
  const home = await Deno.makeTempDir();
  const s = stubCommand((c) =>
    c.cmd.endsWith("/bin/java") && c.args[0] === "-version"
      ? {
        stderr: c.cmd.startsWith("/old") ? 'java version "1.8.0_351"' : JAVA_21,
      }
      : { code: 1 }
  );
  try {
    const { context, written } = fakeContext({ home, javaHome: "/jdk21" });
    await toolchain.methods.status.execute({}, context);
    assertEquals((written[0].data.java as { major: number }).major, 21);
  } finally {
    s.restore();
  }
});

// --------------------------------------------------------------- checker

async function elleHome() {
  const home = await Deno.makeTempDir();
  await Deno.mkdir(`${home}/elle-cli/0.1.11/target`, { recursive: true });
  await Deno.writeTextFile(
    `${home}/elle-cli/0.1.11/target/elle-cli-0.1.11-standalone.jar`,
    "",
  );
  const history = `${home}/h.json`;
  await Deno.writeTextFile(history, "[]");
  return { home, history };
}

Deno.test("checker.check records an invalid history as data, not a failure", async () => {
  const { home, history } = await elleHome();
  const s = stubCommand((c) => {
    if (c.args[0] === "-version") return { stderr: JAVA_21 };
    if (c.args.includes("-jar")) {
      return {
        code: 1,
        stdout: 'INFO x\n{"valid?": false, "anomaly-types": ["G1c"]}',
      };
    }
    return { code: 1 };
  });
  try {
    const { context, written } = fakeContext({ home, javaHome: "/jdk" });
    await checker.methods.check.execute(
      {
        history,
        model: "list-append",
        consistencyModels: ["serializable"],
        label: "t1",
      },
      context,
    );
    assertEquals(written[0].name, "t1");
    assertEquals(written[0].data.outcome, "invalid");
    assertEquals(written[0].data.anomalyTypes, ["G1c"]);
    const jar = s.calls.find((c) => c.args.includes("-jar"))!;
    assert(jar.args.includes("--consistency-models"));
  } finally {
    s.restore();
  }
});

Deno.test("checker.check fails when elle-cli prints no analysis", async () => {
  const { home, history } = await elleHome();
  const s = stubCommand((c) =>
    c.args[0] === "-version"
      ? { stderr: JAVA_21 }
      : { code: 255, stderr: "boom" }
  );
  try {
    const { context } = fakeContext({ home, javaHome: "/jdk" });
    await assertRejects(
      () => checker.methods.check.execute({ history, model: "set" }, context),
      Error,
      "elle-cli failed",
    );
  } finally {
    s.restore();
  }
});

// --------------------------------------------------------------- cluster

const nodes = { nodes: ["n1", "n2"], sshUser: "admin", sshKeyPath: "/k" };

Deno.test("cluster.register writes the provider-neutral contract", async () => {
  const { context, written } = fakeContext(nodes);
  await cluster.methods.register.execute({}, context);
  assertEquals(written[0].spec, "cluster");
  assertEquals(written[0].data.nodes, ["n1", "n2"]);
  assertEquals((written[0].data.ssh as { user: string }).user, "admin");
});

Deno.test("cluster.check is ready when every node has sudo", async () => {
  const s = stubCommand((c) =>
    c.cmd === "ssh"
      ? { stdout: "KERNEL=Linux 6\nOS=debian 13\nSUDO=1\nIPTABLES=1\n" }
      : { code: 1 }
  );
  try {
    const { context, written } = fakeContext(nodes);
    await cluster.methods.check.execute({}, context);
    assertEquals(written[0].data.ready, true);
    assertEquals(s.calls.filter((c) => c.cmd === "ssh").length, 2);
  } finally {
    s.restore();
  }
});

Deno.test("cluster.check fails closed on an unreachable node", async () => {
  const s = stubCommand(() => ({ code: 255, stderr: "Connection timed out" }));
  try {
    const { context, written } = fakeContext(nodes);
    await assertRejects(
      () => cluster.methods.check.execute({}, context),
      Error,
      "not ready",
    );
    assertEquals(written[0].data.ready, false);
  } finally {
    s.restore();
  }
});

// --------------------------------------------------------------- kv

Deno.test("kv.append extends the stored list", async () => {
  const { context, written } = fakeContext({}, { k1: { values: [1, 2] } });
  await kv.methods.append.execute({ key: "k1", value: 3 }, context);
  assertEquals(written[0].data.values, [1, 2, 3]);
  assertEquals(written[0].name, "k1");
});

Deno.test("kv.put_blob writes exactly the requested size", async () => {
  const { context, written } = fakeContext({});
  await kv.methods.put_blob.execute(
    { key: "b1", bytes: 70_000, marker: 5 },
    context,
  );
  assertEquals((written[0].data.data as string).length, 70_000);
});

Deno.test("kv.put_doc builds a record from the profile in SWAMP_JEPSEN_PROFILE", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/p.json`;
  await Deno.writeTextFile(
    path,
    JSON.stringify({
      description: "t",
      specs: {
        a: {
          weight: 1,
          versionsPerName: 1,
          garbageCollection: 1,
          sizeBytes: { p10: 1, p50: 1, p90: 1, max: 1 },
          shape: { s: "str:4" },
        },
      },
    }),
  );
  Deno.env.set("SWAMP_JEPSEN_PROFILE", path);
  try {
    const { context, written } = fakeContext({});
    await kv.methods.put_doc.execute({
      name: "d1x1n1",
      spec: "a",
      seed: 9,
      marker: 9,
    }, context);
    assertEquals((written[0].data.s as string).length, 4);
    assertEquals(written[0].data._jepsen, { spec: "a", seed: 9, marker: 9 });
  } finally {
    Deno.env.delete("SWAMP_JEPSEN_PROFILE");
  }
});

// --------------------------------------------------------------- suite / maelstrom

async function storeDir(root: string) {
  await Deno.mkdir(`${root}/store/etcd-test/20261210T100000.000Z`, {
    recursive: true,
  });
  await Deno.mkdir(`${root}/store/etcd-test/20261210T110000.000Z`, {
    recursive: true,
  });
}

Deno.test("suite.runs lists store runs newest first", async () => {
  const home = await Deno.makeTempDir();
  await storeDir(`${home}/suites/etcd`);
  const { context, written } = fakeContext({
    home,
    repo: "https://github.com/jepsen-io/etcd",
  });
  await suite.methods.runs.execute({}, context);
  const runs = written[0].data.runs as { timestamp: string }[];
  assertEquals(runs.map((r) => r.timestamp), [
    "20261210T110000.000Z",
    "20261210T100000.000Z",
  ]);
});

Deno.test("suite.run refuses an unprepared suite", async () => {
  const home = await Deno.makeTempDir();
  const { context } = fakeContext({
    home,
    repo: "https://github.com/jepsen-io/etcd",
  });
  await assertRejects(
    () =>
      suite.methods.run.execute({
        cluster: {
          provider: "static",
          nodes: ["n1"],
          ssh: { user: "root", keyPath: null, strictHostKeyChecking: false },
          registeredAt: "x",
        },
      }, context),
    Error,
    "not prepared",
  );
});

Deno.test("maelstrom.runs lists the work dir store", async () => {
  const home = await Deno.makeTempDir();
  await storeDir(`${home}/maelstrom-runs`);
  const { context, written } = fakeContext({ home });
  await maelstrom.methods.runs.execute({ limit: 1 }, context);
  assertEquals(written[0].data.total, 2);
  assertEquals((written[0].data.runs as unknown[]).length, 1);
});

Deno.test("maelstrom.run refuses a relative binary path", async () => {
  const { context } = fakeContext({});
  await assertRejects(
    () =>
      maelstrom.methods.run.execute(
        { workload: "echo", bin: "node.rb" },
        context,
      ),
    Error,
    "absolute path",
  );
});

// --------------------------------------------------------------- harness

Deno.test("swamp-harness.nodes reads readiness and role per node", async () => {
  const s = stubCommand((c) => {
    if (c.cmd === "curl") return { stdout: "200" };
    if (c.cmd === "ssh") {
      const host = c.args.find((a) => a.startsWith("admin@"))!;
      return {
        stdout: host.endsWith(".11")
          ? "This serve node leads the datastore\nactive\n"
          : 'Serve instance "x" leads this datastore at "y"; this node follows it\nactive\n',
      };
    }
    return { code: 1 };
  });
  try {
    const { context, written } = fakeContext({
      servers: [
        { name: "n1", url: "https://10.0.0.11:8443", host: "10.0.0.11" },
        { name: "n2", url: "https://10.0.0.12:8443", host: "10.0.0.12" },
      ],
      vpcCidr: "10.0.0.0/24",
    });
    await harness.methods.nodes.execute({}, context);
    const ns = written[0].data.nodes as {
      name: string;
      role: string;
      ready: boolean;
    }[];
    assertEquals(ns.map((n) => `${n.name}:${n.role}:${n.ready}`), [
      "n1:leader:true",
      "n2:follower:true",
    ]);
  } finally {
    s.restore();
  }
});
