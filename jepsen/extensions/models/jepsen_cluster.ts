/**
 * `@magistr/jepsen/cluster` — the static-host cluster provider and SSH
 * preflight for Jepsen db nodes.
 *
 * - `register` — validate the node list and SSH settings and write the
 *   provider-neutral `cluster` resource (see `lib/cluster.ts`). A private
 *   key given from a vault is written to `<home>/keys/` with mode 0600,
 *   because Jepsen reads keys from a file.
 * - `check`    — SSH to every node in parallel: reachability, OS, root or
 *   passwordless sudo, iptables. Records `preflight` with a `ready` flag.
 *
 * Other providers (AWS, libvirt, Docker) write the same `cluster` resource;
 * the test runner needs nothing else.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  type CommandRunner,
  defaultRunner,
  type ExecContext,
  toolkitHome,
} from "./lib/common.ts";
import {
  type Cluster,
  ClusterSchema,
  HostSchema,
  nodeProblems,
  probeNode,
  UserSchema,
} from "./lib/cluster.ts";

const GlobalArgsSchema = z.object({
  home: z.string().optional().describe(
    "Toolkit root (keys are written under <home>/keys). " +
      "Default: ~/.jepsen-swamp",
  ),
  nodes: z.array(HostSchema).min(1).describe("db node host names"),
  sshUser: UserSchema.default("root"),
  sshKeyPath: z.string().optional().describe(
    "Private key file on the control host",
  ),
  sshPrivateKey: z.string().optional().meta({ sensitive: true }).describe(
    "Private key text (use a vault expression). Written to " +
      "<home>/keys/<sha256-prefix>.key with mode 0600",
  ),
  strictHostKeyChecking: z.boolean().default(false),
});

type GlobalArgs = z.infer<typeof GlobalArgsSchema>;

const CheckArgsSchema = z.object({
  requireReady: z.boolean().default(true).describe(
    "Fail the method when any node is unreachable or lacks root/sudo",
  ),
});

const PreflightSchema = z.object({
  provider: z.string(),
  nodes: z.array(z.object({
    host: z.string(),
    reachable: z.boolean(),
    os: z.string().nullable(),
    kernel: z.string().nullable(),
    sudo: z.boolean(),
    iptables: z.boolean(),
    error: z.string().nullable(),
  })),
  problems: z.array(z.string()),
  ready: z.boolean(),
  timestamp: z.string(),
});

async function sha256Hex(s: string): Promise<string> {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(s),
  );
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Write a vault-supplied key to a 0600 file; idempotent by content hash. */
export async function materializeKey(
  home: string,
  key: string,
): Promise<string> {
  const text = key.endsWith("\n") ? key : `${key}\n`;
  const dir = `${home}/keys`;
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  const path = `${dir}/${(await sha256Hex(text)).slice(0, 16)}.key`;
  await Deno.writeTextFile(path, text, { mode: 0o600 });
  await Deno.chmod(path, 0o600);
  return path;
}

/** Build the cluster contract from the globals. */
export async function registerImpl(g: GlobalArgs): Promise<Cluster> {
  if (g.sshKeyPath && g.sshPrivateKey) {
    throw new Error("give sshKeyPath or sshPrivateKey, not both");
  }
  let keyPath: string | null = g.sshKeyPath ?? null;
  if (g.sshPrivateKey) {
    keyPath = await materializeKey(toolkitHome(g.home), g.sshPrivateKey);
  }
  if (keyPath && !keyPath.startsWith("/")) {
    throw new Error(`sshKeyPath must be absolute: ${keyPath}`);
  }
  const dupes = g.nodes.filter((n, i) => g.nodes.indexOf(n) !== i);
  if (dupes.length > 0) {
    throw new Error(`duplicate nodes: ${[...new Set(dupes)].join(", ")}`);
  }
  return ClusterSchema.parse({
    provider: "static",
    nodes: g.nodes,
    ssh: {
      user: g.sshUser,
      keyPath,
      strictHostKeyChecking: g.strictHostKeyChecking,
    },
    registeredAt: new Date().toISOString(),
  });
}

/** Probe every node in parallel. */
export async function checkImpl(run: CommandRunner, c: Cluster) {
  const nodes = await Promise.all(c.nodes.map((h) => probeNode(run, c, h)));
  const problems = nodes.flatMap(nodeProblems);
  const blocking = nodes.some((n) => !n.reachable || !n.sudo);
  return {
    provider: c.provider,
    nodes,
    problems,
    ready: !blocking,
    timestamp: new Date().toISOString(),
  };
}

/** Swamp behavior definition. */
export const model = {
  type: "@magistr/jepsen/cluster",
  version: "2026.12.11.1",
  upgrades: [
    {
      toVersion: "2026.12.11.1",
      description: "First published release; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  globalArguments: GlobalArgsSchema,
  resources: {
    cluster: {
      description: "Provider-neutral node list and SSH access for Jepsen",
      schema: ClusterSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    preflight: {
      description: "Per-node SSH reachability, OS, sudo and iptables",
      schema: PreflightSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    register: {
      description: "Validate the static node list and write the `cluster` " +
        "contract resource",
      arguments: z.object({}),
      execute: async (_raw: Record<string, unknown>, context: ExecContext) => {
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const c = await registerImpl(g);
        await context.writeResource("cluster", "cluster", c);
        context.logger?.info("cluster registered", { nodes: c.nodes });
        return {};
      },
    },
    check: {
      description: "SSH preflight of every node (read-only). Records " +
        "`preflight`; ready = all nodes reachable with root or sudo. " +
        "Fails when not ready unless requireReady is false",
      arguments: CheckArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = CheckArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const c = await registerImpl(g);
        const res = await checkImpl(defaultRunner, c);
        await context.writeResource("preflight", "preflight", res);
        context.logger?.info("cluster preflight", {
          ready: res.ready,
          problems: res.problems,
        });
        if (args.requireReady && !res.ready) {
          throw new Error(`cluster not ready: ${res.problems.join("; ")}`);
        }
        return {};
      },
    },
  },
};
