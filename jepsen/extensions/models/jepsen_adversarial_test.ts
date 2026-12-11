/**
 * Adversarial suite: hostile or malformed input must be refused before it
 * reaches a shell, a file path or another node.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import { ClusterSchema, HostSchema, parseProbe } from "./lib/cluster.ts";
import { LabelSchema, OptionsSchema, summarizeResults } from "./lib/common.ts";
import { parseReadValues, swampErrorCode } from "./lib/swamp_harness.ts";
import { model as suite } from "./jepsen_suite.ts";
import { model as kv, valuesOf } from "./jepsen_kv.ts";
import { model as checker } from "./jepsen_checker.ts";
import { model as harness } from "./jepsen_swamp_harness.ts";
import { materializeKey } from "./jepsen_cluster.ts";
import { parseProfile } from "./lib/synth.ts";

Deno.test("hosts with shell metacharacters are refused", () => {
  for (
    const h of ["a;rm -rf /", "$(id)", "a b", "`x`", "-oProxyCommand=x", ""]
  ) {
    assertThrows(() => HostSchema.parse(h), Error, undefined, h);
  }
});

Deno.test("an SSH user that looks like an option is refused", () => {
  assertThrows(() =>
    ClusterSchema.parse({
      provider: "static",
      nodes: ["n1"],
      ssh: {
        user: "-oProxyCommand=x",
        keyPath: null,
        strictHostKeyChecking: false,
      },
      registeredAt: "x",
    })
  );
});

Deno.test("suite repo URLs, refs and subdirs cannot inject or escape", () => {
  const g = suite.globalArguments;
  assertThrows(() => g.parse({ repo: "https://x/y; rm -rf /" }));
  assertThrows(() => g.parse({ repo: "https://x/y", ref: "main;id" }));
  assertThrows(() => g.parse({ repo: "https://x/y", subdir: "a/../../etc" }));
  assertThrows(() => g.parse({ repo: "-uploadpack=x" }));
});

Deno.test("suite option keys must be flag-shaped; __proto__ is refused", () => {
  assertThrows(() => OptionsSchema.parse({ "--x y": 1 }));
  assertThrows(() =>
    OptionsSchema.parse(JSON.parse('{"__proto__": {"a": 1}}'))
  );
});

Deno.test("labels cannot traverse paths or use the reserved latest", () => {
  for (const l of ["../x", "a/b", "latest", "", "A"]) {
    assertThrows(() => LabelSchema.parse(l));
  }
});

Deno.test("kv keys and blob sizes are bounded", () => {
  assertThrows(() =>
    kv.methods.append.arguments.parse({ key: "../k", value: 1 })
  );
  assertThrows(() =>
    kv.methods.put_blob.arguments.parse({
      key: "b1",
      bytes: 64 * 1024 * 1024,
      marker: 1,
    })
  );
  assertThrows(() =>
    kv.methods.put_doc.arguments.parse({
      name: "d1;x",
      spec: "a",
      seed: 1,
      marker: 1,
    })
  );
});

Deno.test("checker refuses a relative or missing history path", async () => {
  const ctx = { globalArgs: {}, writeResource: () => Promise.resolve() };
  await assertRejects(
    () =>
      checker.methods.check.execute({ history: "h.edn", model: "set" }, ctx),
    Error,
    "absolute",
  );
  await assertRejects(
    () =>
      checker.methods.check.execute(
        { history: "/nope/h.edn", model: "set" },
        ctx,
      ),
    Error,
    "not found",
  );
});

Deno.test("harness server URLs must be https and hosts plain", () => {
  const g = harness.globalArguments;
  assertThrows(() =>
    g.parse({ servers: [{ name: "n1", url: "http://x:1", host: "x" }] })
  );
  assertThrows(() =>
    g.parse({ servers: [{ name: "n1", url: "https://x:1", host: "x;id" }] })
  );
});

Deno.test("spec-violating serve or checker output does not crash the parsers", () => {
  assertEquals(parseReadValues('{"results": "nope"}'), null);
  assertEquals(parseReadValues('{"results":[{"values":["1", null, 2]}]}'), [2]);
  assertEquals(valuesOf({ values: "not-an-array" }), []);
  assertEquals(swampErrorCode('{"code": "$(id)"}'), null);
  const s = summarizeResults({
    "valid?": "true",
    anomalies: "x",
    "anomaly-types": [1, "G0"],
  });
  assertEquals(s.valid, "unknown");
  assertEquals(s.anomalyTypes, ["G0"]);
});

Deno.test("a probe cannot claim sudo with a lookalike line", () => {
  const n = parseProbe("n1", "SUDO=1x\nIPTABLES=yes\n");
  assert(!n.sudo && !n.iptables);
});

Deno.test("a vault-supplied SSH key is written 0600 under the toolkit", async () => {
  const home = await Deno.makeTempDir();
  const path = await materializeKey(
    home,
    "-----BEGIN KEY-----\nabc\n-----END KEY-----",
  );
  assert(path.startsWith(`${home}/keys/`));
  assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
});

Deno.test("harness behavior and remote fields cannot reach a shell or option parser", () => {
  const base = {
    servers: [{
      name: "n1",
      url: "https://192.0.2.11:8443",
      host: "192.0.2.11",
    }],
    vpcCidr: "192.0.2.0/24",
  };
  const g = harness.globalArguments;
  assertThrows(() => g.parse({ ...base, behavior: "kv; rm -rf ~" }));
  assertThrows(() => g.parse({ ...base, behavior: "--help" }));
  assertThrows(() =>
    g.parse({ ...base, remote: { host: "-oProxyCommand=id" } })
  );
  assertThrows(() =>
    g.parse({ ...base, remote: { host: "c1", repo: "~/h; id" } })
  );
  assertThrows(() =>
    g.parse({ ...base, remote: { host: "c1", repo: "~/../etc" } })
  );
  assertThrows(() =>
    g.parse({ ...base, remote: { host: "c1", instance: "x y" } })
  );
  assertThrows(() => g.parse({ ...base, vpcCidr: "0.0.0.0/0; id" }));
  assertEquals(g.parse(base).behavior, "kv");
});

Deno.test("a suite ref cannot start with a dash", () => {
  assertThrows(() =>
    suite.globalArguments.parse({ repo: "https://x/y", ref: "--upload-pack=x" })
  );
  assertEquals(
    suite.globalArguments.parse({ repo: "https://x/y", ref: "v1.2" }).ref,
    "v1.2",
  );
});

Deno.test("labels cannot take a fixed record name or the -artifacts suffix", () => {
  for (
    const l of ["nodes", "members", "runs", "suite", "preflight", "x-artifacts"]
  ) {
    assertThrows(() => LabelSchema.parse(l), Error, undefined, l);
  }
  assertEquals(LabelSchema.parse("compaction-2"), "compaction-2");
});

Deno.test("kv.append fails on a read error instead of starting a new list", async () => {
  const written: unknown[] = [];
  const ctx = {
    globalArgs: {},
    writeResource: (_s: string, _n: string, d: unknown) => {
      written.push(d);
      return Promise.resolve();
    },
    readResource: () =>
      Promise.reject(new Error("datastore_v3_record_unreadable")),
  };
  await assertRejects(
    () => kv.methods.append.execute({ key: "k1", value: 1 }, ctx),
    Error,
    "unreadable",
  );
  assertEquals(written.length, 0);
});

Deno.test("kv.append starts a new list only when the key does not exist", async () => {
  const written: Record<string, unknown>[] = [];
  const ctx = {
    globalArgs: {},
    writeResource: (_s: string, _n: string, d: Record<string, unknown>) => {
      written.push(d);
      return Promise.resolve();
    },
    readResource: () => Promise.reject(new Error("Data not found: k1")),
  };
  await kv.methods.append.execute({ key: "k1", value: 7 }, ctx);
  assertEquals(written[0].values, [7]);
});

Deno.test("a profile without usable specs is refused", () => {
  assertThrows(() => parseProfile('{"specs": {}}'), Error, "no specs");
  assertThrows(
    () => parseProfile('{"specs": {"a": {"weight": 0, "shape": {}}}}'),
    Error,
    "positive weight",
  );
  assertThrows(() => parseProfile("not json"));
});
