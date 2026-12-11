# @magistr/sbom

This extension does an SBOM + vulnerability scan (software composition analysis,
SCA). It builds a full software bill of materials (SBOM) with recursive
dependencies, then scans it for vulnerabilities. A target can be a container
image, a directory, a git repository, a registry package or a live Debian/Ubuntu
host. The result is a closed dependency graph. Every component is linked to the
components it depends on, down to the leaves, and every node carries its known
vulnerabilities.

## Why gap filling

On their own, scanners such as syft produce a list of components with few
dependency edges. For example, the npm packages bundled in `node:22-alpine` come
back with no edges at all, and every Go module in a binary hangs directly off
the binary. `scan` closes the tree:

| Ecosystem                      | Where the edges come from                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| deb, apk, rpm                  | the package database (syft), or `dpkg-query` Depends/Pre-Depends over SSH                   |
| npm, PyPI, Cargo, Maven, NuGet | deps.dev: the direct dependencies of the exact installed version                            |
| Go                             | the module's `go.mod` from the Go module proxy, linked to the version built into the binary |

A dependency that the target does not contain is added with `present: false`
("declared"), and it is resolved in turn, so the tree is complete. A Go
requirement that is not in the binary was pruned by the build, so it is left
out.

Debian and Ubuntu nodes keep their **source package**, in the same way as
debsbom. Debian files CVEs against source packages, so this lets grype match
them.

## Targets

| Form                                                                                                                  | Kind                                    |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `nginx:1.27`, `image:…`, `docker:…` (local daemon), `registry:…`                                                      | container image                         |
| `/abs/path`, `./rel`, `~/x`, `dir:…`                                                                                  | directory or file (lockfiles, binaries) |
| `https://github.com/o/r.git#v1.2`, `git+https://…`, `git@…`                                                           | git repo (shallow clone of the ref)     |
| `pkg:npm/express@4.21.2`, `pkg:pypi/requests@2.32.3`, `pkg:maven/g/a@v`, `pkg:cargo/…`, `pkg:nuget/…`, `pkg:golang/…` | registry package                        |
| `ssh://root@host:22`                                                                                                  | live Debian/Ubuntu host (dpkg)          |
| `container+ssh://root@host/<container>`                                                                               | running container (exact image digest)  |

## Usage

```bash
swamp model create @magistr/sbom sbom
swamp workflow run sbom-scan \
  --input 'targets=["traefik:v3.6","pkg:npm/express@4.21.2","ssh://root@droplet"]'
```

Each target writes four records. Their data name is a slug of the target plus a
short hash, `<key>`:

- `sbom` (`<key>`): a summary with component, edge and depth counts, counts per
  ecosystem, the gap-fill statistics, the unresolved nodes, and vulnerabilities
  by severity: the worst 50 in `top`, and every not-yet-rated match in `unrated`
- `cyclonedx` (`<key>.cdx`): **the SBOM**. CycloneDX 1.6 JSON with the
  components present in the target and their `dependencies`, and no
  vulnerability data, so it stays true for the artifact. A dependency path that
  ran through a declared-only component becomes a direct edge.
- `vdr` (`<key>.vdr`): **the vulnerability report**. CycloneDX 1.6 JSON with the
  full graph, declared-only components included, and a `vulnerabilities`
  section. Vulnerability data changes every day, so re-run `scan` to refresh it.
  Not written with `vulns: false`.
- `tree` (`<key>.tree`): a text tree. A subtree is printed once; later
  references say `(see above)`

For an `ssh://` host, the summary also has a `host` section. Every value in it
is read from the host, none is inferred:

- `runningKernel` and `kernelBuild`: from `uname -r` and `uname -v`
- `kernels[]`: each installed kernel release with its packages, `running`, and
  its unique CVE, critical and high counts
- `obsolete[]`: installed packages that no configured repository offers any more
  (`apt list --installed` marks them `local`)
- `upgradable[]`: the installed version and the candidate for each package that
  has a newer version

```bash
swamp data query 'behavior("sbom") && specName == "sbom"' \
  --select 'attributes.vulns.bySeverity'
```

## Assets and running containers

Every scan records `asset`: what the timeline groups by, and the version the
scan saw.

| Target                              | Asset                        | Version                                   |
| ----------------------------------- | ---------------------------- | ----------------------------------------- |
| image `traefik:v3.6`                | image repository (`traefik`) | tag or short digest                       |
| `container+ssh://root@host/traefik` | the image repository it runs | the running tag (scanned by exact digest) |
| `ssh://root@host`                   | the host                     | OS release · running kernel               |
| `pkg:npm/express@4.21.2`            | `npm/express`                | `4.21.2`                                  |
| git repo / directory                | URL / path                   | ref@commit / scanned version              |

`observed` is `running` for containers and hosts. Add a container scan after
each upgrade, so every version change shows up on the timeline:

```bash
swamp workflow run sbom-scan --input 'targets=["container+ssh://root@host/traefik"]'
```

## Fleet: all software on your hosts

`fleet` discovers what runs on each host and scans all of it in one run:

- the host's OS packages, when it has dpkg (`ssh://user@host`)
- every running Docker container (`container+ssh://user@host/<name>`)

```bash
swamp behavior run sbom fleet \
  --input 'hosts=["ssh://root@unraid","ssh://root@droplet"]' \
  --input 'exclude=["some-container"]'
```

A dependency graph is rebuilt only when its **fingerprint** changes: the
container's image digest, or the local image id for an image built on the host.
When the fingerprint is unchanged, the graph comes back from the previous VDR
and only vulnerabilities and triage are refreshed, so new CVEs still show up
without pulling the image again. Images without a registry digest are streamed
from the host with `docker save`. Hosts are always re-read (dpkg-query is
cheap). Each scan's summary says `graph: rebuilt` or `graph: reused`, and the
`fleet` record lists every target with its result.

## App: SBOM Explorer

`@magistr/sbom-explorer` ships with the extension. It shows one timeline per
asset, marks each version change with what it fixed, and has the triage buckets,
the action list, a findings map, scan-to-scan changes and host facts. Approve it
on the serve that holds the scan data:

```bash
swamp app approve @magistr/sbom-explorer --server https://<your-serve>
```

## Triage

Every finding (one vulnerability on one component) goes into exactly one bucket.
Each decision is based only on facts from the scan, and records them in
`evidence`:

| Bucket           | When                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not-applicable` | the component is only declared, not in the target; the Debian source package is already at the fix; or a Go advisory affects only other operating systems |
| `remove`         | a kernel release that is not running, or a package no configured repository offers                                                                        |
| `fix-now`        | a fixed version exists and is available: the apt candidate reaches the fix (hosts), or a fix is published (images, directories, packages)                 |
| `mitigated`      | the kernel subsystem the advisory names is a module that is disabled                                                                                      |
| `mitigate`       | no fix, but that subsystem is a loadable module that can be disabled                                                                                      |
| `wait`           | no fix upstream, the fix is not in your repositories yet, or the code is built into the kernel                                                            |

A kernel CVE is linked to a module only when the advisory's subsystem prefix
(`... resolved: ksmbd: ...`) exactly matches a module name. No alias table is
used.

`triage.actions` in the summary groups findings by suggested action, ranked by
critical, then high, then unique vulnerabilities cleared. `<key>.triage` holds
every finding with its bucket, action, evidence and the direct dependency it
comes through.

## Timeline

Each scan also writes `<key>.snap`, a compact snapshot kept for 3650 versions:
the components present, each vulnerability with its bucket, and the host's
kernels. `diff` compares two snapshots. By default it compares the latest with
the one before it:

```bash
swamp workflow run sbom-diff --input target=ssh://root@host
swamp workflow run sbom-diff --input target=nginx:1.27 --input fromVersion=3 --input toVersion=9
```

## Tools and caches

`tools` (and the first `scan`) downloads the pinned syft and grype releases from
GitHub into `toolsDir` and checks them against the release's `checksums.txt`.
The grype vulnerability database takes about 4 GB. Put `grypeDbDir` on a disk
with room for it. To use binaries you already have, set `syftBinary` and
`grypeBinary`.

Global arguments: `toolsDir`, `grypeDbDir`, `syftVersion`, `grypeVersion`,
`syftBinary`, `grypeBinary`, `depsDevUrl`, `goProxy`, `sshIdentityFile`,
`concurrency`.
