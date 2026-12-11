/**
 * `@magistr/jepsen/toolchain` — install and verify the tools the Jepsen
 * toolkit needs on the control host.
 *
 * - `status`  — read-only: JDK 21+, Leiningen, graphviz, gnuplot, git, ssh,
 *   Maelstrom jar, elle-cli jar. Records what each part of the toolkit is
 *   ready to do.
 * - `install` — idempotent: installs missing system packages (Homebrew on
 *   macOS, apt on Debian/Ubuntu), downloads Leiningen, the Maelstrom release
 *   and the elle-cli release into the toolkit root, then records `status`.
 *
 * @module
 */

import { z } from "npm:zod@4";
import {
  type CommandRunner,
  defaultRunner,
  type ExecContext,
  findElleJar,
  findLein,
  isFile,
  javaEnv,
  type JavaInfo,
  MIN_JAVA,
  resolveJava,
  tail,
  ToolGlobals,
  ToolGlobalsSchema,
  type ToolGlobalsT,
  toolkitHome,
  toolPaths,
} from "./lib/common.ts";

const GlobalArgsSchema = ToolGlobalsSchema;

const ToolSchema = z.object({
  path: z.string().nullable(),
  version: z.string().nullable(),
});

const StatusSchema = z.object({
  home: z.string(),
  platform: z.string(),
  java: z.object({
    home: z.string(),
    bin: z.string(),
    major: z.number(),
  }).nullable(),
  javaTooOld: z.array(z.string()),
  lein: ToolSchema,
  graphviz: ToolSchema,
  gnuplot: ToolSchema,
  git: ToolSchema,
  ssh: ToolSchema,
  maelstrom: ToolSchema,
  elleCli: ToolSchema,
  ready: z.object({
    maelstrom: z.boolean(),
    checker: z.boolean(),
    jepsen: z.boolean(),
  }),
  missing: z.array(z.string()),
  timestamp: z.string(),
});

/** Toolchain status as recorded in the `toolchain` resource. */
export type ToolchainStatus = z.infer<typeof StatusSchema>;

const InstallArgsSchema = z.object({
  packageSource: z.enum(["conda", "system", "none"]).default("conda").describe(
    "Where missing JDK 21, graphviz and gnuplot come from. conda: prebuilt " +
      "conda-forge packages in <home>/env through a standalone micromamba " +
      "(no sudo). system: Homebrew (macOS) or apt (Linux). none: skip",
  ),
});

async function which(
  run: CommandRunner,
  name: string,
  envBin?: string,
): Promise<string | null> {
  if (envBin && await isFile(`${envBin}/${name}`)) return `${envBin}/${name}`;
  const r = await run("/bin/sh", ["-c", `command -v ${name}`]);
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

async function versionOf(
  run: CommandRunner,
  bin: string | null,
  args: string[],
  re: RegExp,
  env?: Record<string, string>,
): Promise<string | null> {
  if (!bin) return null;
  const r = await run(bin, args, { env, timeoutMs: 120_000 });
  const m = `${r.stdout}\n${r.stderr}`.match(re);
  return m ? m[1] : null;
}

/** Compute which toolkit parts can run and what is missing. */
export function readiness(
  s: Omit<ToolchainStatus, "ready" | "missing" | "timestamp">,
): {
  ready: ToolchainStatus["ready"];
  missing: string[];
} {
  const missing: string[] = [];
  if (!s.java) missing.push(`jdk${MIN_JAVA}`);
  if (!s.lein.path) missing.push("leiningen");
  if (!s.graphviz.path) missing.push("graphviz");
  if (!s.gnuplot.path) missing.push("gnuplot");
  if (!s.git.path) missing.push("git");
  if (!s.ssh.path) missing.push("ssh");
  if (!s.maelstrom.path) missing.push("maelstrom");
  if (!s.elleCli.path) missing.push("elle-cli");
  const java = s.java !== null;
  return {
    ready: {
      maelstrom: java && !!s.maelstrom.path && !!s.gnuplot.path &&
        !!s.graphviz.path,
      checker: java && !!s.elleCli.path,
      jepsen: java && !!s.lein.path && !!s.git.path && !!s.ssh.path &&
        !!s.gnuplot.path && !!s.elleCli.path,
    },
    missing,
  };
}

/** Probe every tool. Read-only. */
export async function collectStatus(
  run: CommandRunner,
  g: ToolGlobalsT,
): Promise<ToolchainStatus> {
  const home = toolkitHome(g.home);
  const paths = toolPaths(home, g);
  const { found, rejected } = await resolveJava(run, g.javaHome, home);
  const env = found ? javaEnv(found, home) : undefined;
  const leinPath = await findLein(run, home, g);
  const dot = await which(run, "dot", paths.envBin);
  const gnuplot = await which(run, "gnuplot", paths.envBin);
  const git = await which(run, "git");
  const ssh = await which(run, "ssh");
  const maelstromJar = await isFile(paths.maelstromJar)
    ? paths.maelstromJar
    : null;
  const elleJar = await findElleJar(paths.elleCliDir);
  const base = {
    home,
    platform: `${Deno.build.os}-${Deno.build.arch}`,
    java: found,
    javaTooOld: rejected.map((j: JavaInfo) => `${j.home} (Java ${j.major})`),
    lein: {
      path: leinPath,
      version: found
        ? await versionOf(
          run,
          leinPath,
          ["version"],
          /Leiningen (\S+)/,
          env,
        )
        : null,
    },
    graphviz: {
      path: dot,
      version: await versionOf(run, dot, ["-V"], /version (\S+)/),
    },
    gnuplot: {
      path: gnuplot,
      version: await versionOf(run, gnuplot, ["--version"], /gnuplot (\S+)/),
    },
    git: {
      path: git,
      version: await versionOf(run, git, ["--version"], /version (\S+)/),
    },
    ssh: {
      path: ssh,
      version: await versionOf(run, ssh, ["-V"], /(OpenSSH_[^,\s]+)/),
    },
    maelstrom: {
      path: maelstromJar,
      version: maelstromJar ? g.maelstromVersion : null,
    },
    elleCli: { path: elleJar, version: elleJar ? g.elleCliVersion : null },
  };
  return {
    ...base,
    ...readiness(base),
    timestamp: new Date().toISOString(),
  };
}

/** Package names per package manager for each missing system tool. */
export function systemPackagesFor(
  missing: string[],
  os: string,
): { manager: "brew" | "apt"; packages: string[] } | null {
  const brew: Record<string, string> = {
    [`jdk${MIN_JAVA}`]: "openjdk@21",
    graphviz: "graphviz",
    gnuplot: "gnuplot",
    git: "git",
  };
  const apt: Record<string, string> = {
    [`jdk${MIN_JAVA}`]: "openjdk-21-jdk-headless",
    graphviz: "graphviz",
    gnuplot: "gnuplot-nox",
    git: "git",
    ssh: "openssh-client",
  };
  const table = os === "darwin" ? brew : os === "linux" ? apt : null;
  if (!table) return null;
  const packages = missing.map((m) => table[m]).filter((p): p is string => !!p);
  return { manager: os === "darwin" ? "brew" : "apt", packages };
}

async function download(url: string, dest: string): Promise<void> {
  const res = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(15 * 60_000),
  });
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new Error(`download ${url} failed: HTTP ${res.status}`);
  }
  const tmp = `${dest}.part`;
  const f = await Deno.open(tmp, { write: true, create: true, truncate: true });
  try {
    await res.body.pipeTo(f.writable);
  } catch (e) {
    await Deno.remove(tmp).catch(() => {});
    throw e;
  }
  await Deno.rename(tmp, dest);
}

/**
 * Unpacking micromamba and Maelstrom needs bzip2, elle-cli needs unzip.
 * Minimal Linux images lack both: install them with apt (root or
 * passwordless sudo) or fail with the command to run.
 */
async function ensureArchivers(run: CommandRunner): Promise<void> {
  const missing: string[] = [];
  for (const t of ["bzip2", "unzip"]) {
    if (!(await which(run, t))) missing.push(t);
  }
  if (missing.length === 0) return;
  if (Deno.build.os === "linux") {
    const isRoot = Deno.uid?.() === 0;
    const r = await run(
      isRoot ? "apt-get" : "sudo",
      [...(isRoot ? [] : ["-n", "apt-get"]), "install", "-y", ...missing],
      {
        timeoutMs: 10 * 60_000,
        env: { ...Deno.env.toObject(), DEBIAN_FRONTEND: "noninteractive" },
      },
    );
    if (r.code === 0) return;
  }
  throw new Error(
    `install needs ${missing.join(" and ")} to unpack downloads; ` +
      `install them first (e.g. apt-get install ${missing.join(" ")})`,
  );
}

/** conda-forge package specs for each missing tool. */
export function condaPackagesFor(missing: string[]): string[] {
  const table: Record<string, string> = {
    [`jdk${MIN_JAVA}`]: "openjdk=21",
    graphviz: "graphviz",
    gnuplot: "gnuplot",
  };
  return missing.map((m) => table[m]).filter((p): p is string => !!p);
}

/** micromamba platform name for this OS and CPU, or null. */
export function mambaPlatform(os: string, arch: string): string | null {
  const t: Record<string, string> = {
    "darwin-x86_64": "osx-64",
    "darwin-aarch64": "osx-arm64",
    "linux-x86_64": "linux-64",
    "linux-aarch64": "linux-aarch64",
  };
  return t[`${os}-${arch}`] ?? null;
}

/** Install missing JDK/graphviz/gnuplot from conda-forge into <home>/env. */
async function installConda(
  run: CommandRunner,
  home: string,
  paths: ReturnType<typeof toolPaths>,
  missing: string[],
  dl: (url: string, dest: string) => Promise<void>,
): Promise<string[]> {
  const pkgs = condaPackagesFor(missing);
  if (pkgs.length === 0) return [];
  if (!(await isFile(paths.micromamba))) {
    const plat = mambaPlatform(Deno.build.os, Deno.build.arch);
    if (!plat) {
      throw new Error(
        `no micromamba build for ${Deno.build.os}-${Deno.build.arch}; ` +
          "use packageSource: system",
      );
    }
    const archive = `${home}/micromamba.tar.bz2`;
    await dl(`https://micro.mamba.pm/api/micromamba/${plat}/latest`, archive);
    const r = await run("tar", ["-xjf", archive, "-C", home, "bin/micromamba"]);
    await Deno.remove(archive).catch(() => {});
    if (r.code !== 0) {
      throw new Error(`unpacking micromamba failed: ${tail(r.stderr, 2000)}`);
    }
  }
  const exists = await isFile(`${paths.env}/conda-meta/history`);
  const verb = exists ? "install" : "create";
  const r = await run(paths.micromamba, [
    verb,
    "-y",
    "-r",
    paths.mambaRoot,
    "-p",
    paths.env,
    "-c",
    "conda-forge",
    "--override-channels",
    ...pkgs,
  ], { timeoutMs: 60 * 60_000 });
  if (r.code !== 0) {
    throw new Error(
      `micromamba ${verb} ${pkgs.join(" ")} failed (exit ${r.code}): ` +
        tail(r.stderr || r.stdout, 2000),
    );
  }
  return pkgs.map((p) => `conda:${p}`);
}

/** Release URLs for the downloaded tools. */
export function releaseUrls(g: ToolGlobalsT) {
  return {
    maelstrom:
      `https://github.com/jepsen-io/maelstrom/releases/download/v${g.maelstromVersion}/maelstrom.tar.bz2`,
    elleCli:
      `https://github.com/ligurio/elle-cli/releases/download/${g.elleCliVersion}/elle-cli-bin-${g.elleCliVersion}.zip`,
    lein: [
      "https://codeberg.org/leiningen/leiningen/raw/branch/stable/bin/lein",
      "https://raw.githubusercontent.com/technomancy/leiningen/stable/bin/lein",
    ],
  };
}

async function installSystemPackages(
  run: CommandRunner,
  missing: string[],
): Promise<string[]> {
  const plan = systemPackagesFor(missing, Deno.build.os);
  if (!plan || plan.packages.length === 0) return [];
  let r;
  if (plan.manager === "brew") {
    const brew = await which(run, "brew");
    if (!brew) {
      throw new Error(
        `Homebrew not found; install ${plan.packages.join(" ")} yourself ` +
          "or use packageSource: conda",
      );
    }
    r = await run(brew, ["install", ...plan.packages], {
      timeoutMs: 60 * 60_000,
      env: { ...Deno.env.toObject(), HOMEBREW_NO_AUTO_UPDATE: "1" },
    });
  } else {
    const isRoot = Deno.uid?.() === 0;
    const cmd = isRoot ? "apt-get" : "sudo";
    const pre = isRoot ? [] : ["-n", "apt-get"];
    r = await run(cmd, [...pre, "install", "-y", ...plan.packages], {
      timeoutMs: 60 * 60_000,
      env: { ...Deno.env.toObject(), DEBIAN_FRONTEND: "noninteractive" },
    });
  }
  if (r.code !== 0) {
    throw new Error(
      `${plan.manager} install ${plan.packages.join(" ")} failed ` +
        `(exit ${r.code}): ${tail(r.stderr || r.stdout, 2000)}`,
    );
  }
  return plan.packages;
}

/** Run `install`: system packages, Leiningen, Maelstrom, elle-cli. */
export async function installImpl(
  run: CommandRunner,
  g: ToolGlobalsT,
  args: z.infer<typeof InstallArgsSchema>,
  dl: (url: string, dest: string) => Promise<void> = download,
): Promise<{ status: ToolchainStatus; installed: string[] }> {
  const installed: string[] = [];
  const before = await collectStatus(run, g);
  const home = before.home;
  const paths = toolPaths(home, g);
  const urls = releaseUrls(g);
  await Deno.mkdir(paths.bin, { recursive: true });
  await ensureArchivers(run);
  if (args.packageSource === "system") {
    installed.push(...await installSystemPackages(run, before.missing));
  } else if (args.packageSource === "conda") {
    installed.push(...await installConda(run, home, paths, before.missing, dl));
  }

  if (!before.maelstrom.path) {
    await Deno.mkdir(paths.maelstromDir, { recursive: true });
    const archive = `${paths.maelstromDir}/maelstrom.tar.bz2`;
    await dl(urls.maelstrom, archive);
    const r = await run("tar", ["-xjf", archive, "-C", paths.maelstromDir]);
    if (r.code !== 0) {
      throw new Error(`unpacking Maelstrom failed: ${tail(r.stderr, 2000)}`);
    }
    await Deno.remove(archive).catch(() => {});
    installed.push(`maelstrom ${g.maelstromVersion}`);
  }

  if (!before.elleCli.path) {
    await Deno.mkdir(paths.elleCliDir, { recursive: true });
    const archive = `${paths.elleCliDir}/elle-cli.zip`;
    await dl(urls.elleCli, archive);
    const r = await run("unzip", ["-o", "-q", archive, "-d", paths.elleCliDir]);
    if (r.code !== 0) {
      throw new Error(`unpacking elle-cli failed: ${tail(r.stderr, 2000)}`);
    }
    await Deno.remove(archive).catch(() => {});
    installed.push(`elle-cli ${g.elleCliVersion}`);
  }

  if (!before.lein.path) {
    let last: unknown = null;
    for (const url of urls.lein) {
      try {
        await dl(url, paths.lein);
        last = null;
        break;
      } catch (e) {
        last = e;
      }
    }
    if (last) throw last;
    await Deno.chmod(paths.lein, 0o755);
    installed.push("leiningen");
  }

  // Leiningen downloads its own jar on first run; do it now, with the JDK.
  const { found } = await resolveJava(run, g.javaHome, home);
  const lein = await findLein(run, home, g);
  if (found && lein) {
    const r = await run(lein, ["version"], {
      env: javaEnv(found, home),
      timeoutMs: 15 * 60_000,
    });
    if (r.code !== 0) {
      throw new Error(
        `lein self-install failed (exit ${r.code}): ` +
          tail(r.stderr || r.stdout, 2000),
      );
    }
  }
  return { status: await collectStatus(run, g), installed };
}

/** Swamp behavior definition. */
export const model = {
  type: "@magistr/jepsen/toolchain",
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
    toolchain: {
      description: "Tool versions, paths and what each toolkit part can run",
      schema: StatusSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
  },
  methods: {
    status: {
      description: "Read-only check of JDK 21+, Leiningen, graphviz, " +
        "gnuplot, git, ssh, Maelstrom and elle-cli",
      arguments: z.object({}),
      execute: async (_raw: Record<string, unknown>, context: ExecContext) => {
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const s = await collectStatus(defaultRunner, g);
        await context.writeResource("toolchain", "toolchain", s);
        context.logger?.info("toolchain status", {
          ready: s.ready,
          missing: s.missing,
        });
        return {};
      },
    },
    install: {
      description: "Install what is missing (idempotent): system packages, " +
        "Leiningen, the Maelstrom and elle-cli releases",
      arguments: InstallArgsSchema,
      execute: async (raw: Record<string, unknown>, context: ExecContext) => {
        const args = InstallArgsSchema.parse(raw);
        const g = GlobalArgsSchema.parse(context.globalArgs);
        const { status, installed } = await installImpl(
          defaultRunner,
          g,
          args,
        );
        await context.writeResource("toolchain", "toolchain", status);
        context.logger?.info("toolchain install", {
          installed,
          missing: status.missing,
        });
        return {};
      },
    },
  },
};

/** Re-exported for the tests and the README. */
export { ToolGlobals };
