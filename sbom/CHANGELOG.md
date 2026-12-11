# Changelog

## 2026.12.11.2

### Added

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
