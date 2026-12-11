/**
 * The cluster contract: what a Jepsen test needs to know about its db nodes.
 *
 * Any provider (static host list today; AWS, libvirt, Docker later) writes a
 * `cluster` resource with {@link ClusterSchema}. The test runner reads only
 * this shape, wired in through a CEL expression, so providers plug in
 * without changes to the runner.
 *
 * @module
 */

import { z } from "npm:zod@4";
import type { CommandRunner } from "./common.ts";

/** Host names: DNS names, IPv4 or bracket-free IPv6. No shell metacharacters. */
export const HostSchema = z.string().regex(
  /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/,
  "host must be a DNS name or IP address",
);

/** SSH user names. */
export const UserSchema = z.string().regex(/^[a-z_][a-z0-9_.-]{0,31}$/);

/** The provider-neutral cluster contract. */
export const ClusterSchema = z.object({
  provider: z.string().describe(
    "Who made the nodes: static, aws, libvirt, docker, …",
  ),
  nodes: z.array(HostSchema).min(1).describe(
    "db node host names, as Jepsen will address them (SSH port 22)",
  ),
  ssh: z.object({
    user: UserSchema,
    keyPath: z.string().nullable().describe(
      "Private key file on the control host; null = ssh agent / defaults",
    ),
    strictHostKeyChecking: z.boolean(),
  }),
  registeredAt: z.string(),
});

/** Cluster contract value. */
export type Cluster = z.infer<typeof ClusterSchema>;

/** Result of probing one node over SSH. */
export interface NodeCheck {
  host: string;
  reachable: boolean;
  os: string | null;
  kernel: string | null;
  sudo: boolean;
  iptables: boolean;
  error: string | null;
}

/** Shell script run on each node by `check`. Output is KEY=value lines. */
export const PROBE_SCRIPT = [
  'echo "KERNEL=$(uname -sr)"',
  '[ -r /etc/os-release ] && . /etc/os-release && echo "OS=$ID $VERSION_ID"',
  'if [ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null; then echo SUDO=1; else echo SUDO=0; fi',
  "if command -v iptables >/dev/null 2>&1 || [ -x /usr/sbin/iptables ] || [ -x /sbin/iptables ]; then echo IPTABLES=1; else echo IPTABLES=0; fi",
].join("; ");

/** SSH options common to every connection. */
export function sshOptions(c: Cluster): string[] {
  const o = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    // Not strict: trust a host key on first sight and refuse a changed one
    // (TOFU), never "no" checking.
    `StrictHostKeyChecking=${
      c.ssh.strictHostKeyChecking ? "yes" : "accept-new"
    }`,
    "-o",
    "LogLevel=ERROR",
  ];
  if (c.ssh.keyPath) o.push("-i", c.ssh.keyPath, "-o", "IdentitiesOnly=yes");
  return o;
}

/** Parse the probe script's KEY=value output. */
export function parseProbe(host: string, stdout: string): NodeCheck {
  const kv: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return {
    host,
    reachable: true,
    os: kv.OS ?? null,
    kernel: kv.KERNEL ?? null,
    sudo: kv.SUDO === "1",
    iptables: kv.IPTABLES === "1",
    error: null,
  };
}

/** Probe one node. */
export async function probeNode(
  run: CommandRunner,
  c: Cluster,
  host: string,
): Promise<NodeCheck> {
  const r = await run("ssh", [
    ...sshOptions(c),
    `${c.ssh.user}@${host}`,
    PROBE_SCRIPT,
  ], { timeoutMs: 60_000 });
  if (r.code !== 0) {
    return {
      host,
      reachable: false,
      os: null,
      kernel: null,
      sudo: false,
      iptables: false,
      error: (r.stderr || r.stdout || `ssh exit ${r.code}`).trim().slice(-500),
    };
  }
  return parseProbe(host, r.stdout);
}

/** Problems that would stop a Jepsen test, per node. */
export function nodeProblems(n: NodeCheck): string[] {
  const p: string[] = [];
  if (!n.reachable) return [`${n.host}: unreachable (${n.error})`];
  if (!n.sudo) p.push(`${n.host}: no root and no passwordless sudo`);
  if (!n.iptables) p.push(`${n.host}: iptables missing (partition faults)`);
  if (n.os && !/^(debian|ubuntu)\b/.test(n.os)) {
    p.push(`${n.host}: ${n.os} — most Jepsen suites expect Debian`);
  }
  return p;
}
