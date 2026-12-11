# Changelog

## 2026.12.11.1

- First release.
- `toolchain`, `maelstrom`, `checker`, `cluster`, `test`: set up and run the
  Jepsen toolkit (JDK 21 and gnuplot/graphviz from conda-forge or the system
  package manager, Leiningen, Maelstrom, elle-cli), check histories with Elle
  and Knossos, and run Jepsen suites against a provider-neutral cluster
  contract.
- `kv` and `swamp-harness`: test a swamp v3 team-mode datastore — clients
  through serve with the exit-code contract recorded as ok/fail/info, SSH faults
  (kill, pause, partitions, clock skew, history compaction), Elle list-append
  plus acknowledged-write and document checks, a `migrate-v3` check under
  concurrent writers, and a write benchmark with OTel span breakdown. Synthetic
  documents follow the bundled shape profile `references/move-profile.json`.
