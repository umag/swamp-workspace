# Changelog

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
