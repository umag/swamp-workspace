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

## Tools and caches

`tools` (and the first `scan`) downloads the pinned syft and grype releases from
GitHub into `toolsDir` and checks them against the release's `checksums.txt`.
The grype vulnerability database takes about 4 GB. Put `grypeDbDir` on a disk
with room for it. To use binaries you already have, set `syftBinary` and
`grypeBinary`.

Global arguments: `toolsDir`, `grypeDbDir`, `syftVersion`, `grypeVersion`,
`syftBinary`, `grypeBinary`, `depsDevUrl`, `goProxy`, `sshIdentityFile`,
`concurrency`.
