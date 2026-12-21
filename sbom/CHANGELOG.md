# Changelog

## 2026.12.21.1

### Changed

- Default syft 1.57.2 -> 1.58.0 and grype 0.122.1 -> 0.124.0 (release-watch
  #318). Not exercised against the new binaries. Worth watching: syft 1.58.0
  lowercases Swift purl names (purl matching of grype results), and grype
  0.124.0 changes distro matching, so results for a given `--distro` may shift.

## 2026.12.12.3

### Fixed

- `fleet` failed when a short-lived container (`docker run --rm`) exited between
  discovery and its scan. Such a container is now reported with `gone: true` and
  does not fail the run.
- A container whose only version label is the distro release (Ubuntu 24.04
  images set `org.opencontainers.image.version` to "24.04") no longer shows that
  as its version; it falls back to the tag with the short digest.

## 2026.12.12.2

### Fixed

- Containers built on Ubuntu showed "22.04" as their version: the OCI version
  label came from the base image. The version now comes from the
  `<NAME>_VERSION` env first, then a vendor label named after the image
  (`com.clickhouse.build.version`), and the OCI label only when the base image
  did not set it.

## 2026.12.12.1

### Added

- Container scans record `placement`: host, group (compose project from the
  `com.docker.compose.*` labels, Unraid template, or standalone), service and
  container.
- SBOM Explorer: the target picker is a drop-down tree, host → group → service →
  container → software. A host, project or service shows totals over the latest
  scans of everything under it; a software node opens its container with the
  findings map narrowed to it.

### Fixed

- A container on a floating tag (`mongo:7`, `latest`) showed the tag as its
  version, so upgrades were invisible. The version now comes from the image's
  OCI version label, then its `<NAME>_VERSION` env, else the tag with the short
  digest.
- A container running the Docker Hub image `registry:2.8.2` was named "2.8.2":
  the `registry:` scheme is stripped only from scan targets now, not from the
  image reference docker reports.

## 2026.12.11.2

### Added

- `fleet`: scan all software on hosts in one run: the OS packages of each host
  that has dpkg, and every running Docker container. Excludes and per-host
  failures are reported in a `fleet` record.
- A dependency graph is rebuilt only when its fingerprint changes: the image
  digest, or the local image id. When it is unchanged, the graph is read back
  from the previous VDR and only vulnerabilities and triage are refreshed, so
  new CVEs still appear. Locally built images, which have no registry digest,
  are streamed with `docker save` and scanned as an archive.
- App `@magistr/sbom-explorer`: one timeline per asset with version-change
  markers and what each change fixed, triage buckets, action list, findings map,
  scan-to-scan changes and host facts.
- Assets: every scan records `asset` (name, version, and whether it was observed
  running or is an image/artifact). Image tags of one repository, a host's
  scans, or a package's versions share one asset, so a timeline shows each
  version change and what it fixed.
- Container targets, `container+ssh://user@host/<container>`: read the running
  container's image and repo digest with `docker inspect`, then scan that exact
  digest. The version on the timeline is the one actually running.
- Triage: `scan` puts every finding in one bucket, using only facts from the
  scan, and records why. The buckets are `not-applicable`, `remove`, `fix-now`,
  `mitigated`, `mitigate` and `wait`. For each finding it also records the
  direct dependency it comes through, and it suggests actions ranked by how many
  critical and high vulnerabilities they clear. A component gets one upgrade
  action, set to the highest fix any of its findings needs, and the next fix
  above the installed version, never a lower release line.
- SSH hosts also record kernel-module facts: loaded, disabled (blacklist,
  `install … /bin/false`, `module_blacklist=`), built-in and available. A kernel
  CVE whose subsystem matches a module name exactly is reported as mitigated
  (module disabled), mitigable (module loadable) or wait (built in).
- A Debian package whose source package is already at the fixed version is not
  applicable. Ubuntu fixes are versioned by source package, so this removes the
  false positive on transitional packages. Go advisories that only affect other
  operating systems (Go vulnerability database) are not applicable either.
- A `<key>.snap` snapshot per scan, kept for 3650 versions, for the timeline; a
  `<key>.triage` file with every finding; and the `diff` method, which compares
  two snapshots: components added and removed, vulnerabilities new and gone,
  bucket moves, kernel changes.

## 2026.12.11.1

### Added

- First release. The `scan` method builds a closed dependency graph for each
  target: a container image, a directory, a git repository, a registry package
  (purl) or a Debian/Ubuntu host reached over SSH. It fills gaps in the graph
  from deps.dev and from go.mod files, runs grype, and records a summary, an
  SBOM, a vulnerability report and a text tree for each target.
- The SBOM (`<key>.cdx`, present components only, no vulnerability data) and the
  vulnerability report (`<key>.vdr`, full graph with vulnerabilities) are
  written as separate files.
- The summary lists every match without a severity rating in `vulns.unrated`,
  with its aliases and description. The `top` limit never drops them.
- For an SSH host, the summary records facts read from the host: the running
  kernel (`uname -r`, `uname -v`), every installed kernel release with its
  packages, whether it is running and its CVE counts, the packages no repository
  offers any more, and the packages that have a newer version.
- The `tools` method downloads pinned syft and grype binaries, checks their
  checksums, and reports the status of the grype database.
