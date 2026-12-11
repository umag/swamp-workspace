---
name: jepsen
description: Test databases and distributed systems for safety the Jepsen way through the @magistr/jepsen swamp behaviors — install the toolchain (JDK 21, Leiningen, Maelstrom, elle-cli), run Maelstrom workloads against your own node binary, check EDN/JSON histories with Elle or Knossos, register a cluster and run a Jepsen suite such as jepsen-io/etcd with partition, kill, pause or clock faults. Triggers on "jepsen", "maelstrom", "elle", "knossos", "elle-cli", "linearizability check", "isolation anomaly", "check this history", "consistency test", "fault injection test", "partition test", "@magistr/jepsen". Not for load or performance benchmarks.
---

# Jepsen toolkit in swamp

Black-box safety testing: run real concurrent clients against a system, inject
faults, record every operation (invoke, then ok / fail / info), and afterwards
check whether any execution allowed by the claimed consistency model could
produce that history. A valid result is evidence, not proof.

## Principles (Kingsbury)

1. Test the documented claims. Write down the exact guarantee first:
   linearizable, strict serializable, snapshot isolation, …
2. Black box. Use only what clients see.
3. `info` means unknown. A timeout is not a failure; the operation may have
   taken effect. Most real bugs live here.
4. Generative workloads over many single-threaded logical processes; the checker
   verifies a property of the whole history.
5. Real faults: partitions, kills, pauses, clock skew, one class at a time, then
   combined.
6. Choose operations whose reads reveal order: unique values, append-only lists
   (Elle list-append), CAS registers (Knossos).
7. A result must be a minimal counterexample a person can verify.

## Behaviors

| Type                        | Methods                  | Purpose                                                    |
| --------------------------- | ------------------------ | ---------------------------------------------------------- |
| `@magistr/jepsen/toolchain` | `status`, `install`      | JDK 21+, Leiningen, graphviz, gnuplot, Maelstrom, elle-cli |
| `@magistr/jepsen/maelstrom` | `run`, `runs`            | Maelstrom workload against a node binary                   |
| `@magistr/jepsen/checker`   | `check`                  | elle-cli over any EDN/JSON history                         |
| `@magistr/jepsen/cluster`   | `register`, `check`      | static nodes → `cluster` contract, SSH preflight           |
| `@magistr/jepsen/test`      | `prepare`, `run`, `runs` | Jepsen suite against a `cluster` contract                  |

Run `swamp behavior type describe <type> --json` for every argument.

## Order of work

1. `toolchain.status`; if `missing` is not empty, `toolchain.install`
   (idempotent; Homebrew on macOS, apt on Linux).
2. Pick the part:
   - Learning or prototyping an algorithm → `maelstrom.run`.
   - A history from your own harness → `checker.check`.
   - A real cluster → `cluster.register`, `cluster.check` (must be `ready`),
     `test.prepare`, then `test.run` with `cluster` wired from the provider's
     `cluster` data.
3. Read the result data: `outcome`, `checkers`, `anomalyTypes`, `storePath`.
   Re-check a stored history with `checker.check` and
   `history: <storePath>/history.edn`.

## Choosing a checker (`checker.check` `model`)

| System claim                   | Workload shape                          | model                                      |
| ------------------------------ | --------------------------------------- | ------------------------------------------ |
| Serializable / SI transactions | append unique ints to lists, read lists | `list-append` + `consistencyModels`        |
| Transactions over registers    | write unique values, read               | `rw-register`                              |
| Linearizable key or register   | read / write / cas                      | `cas-register` (Knossos, ~hundreds of ops) |
| Lock service                   | acquire / release                       | `mutex`                                    |
| Conserved total                | transfers + full reads                  | `bank`                                     |
| No lost inserts                | adds + final read                       | `set` (`set-full` for timing)              |
| Monotonic counter              | add + read                              | `counter`                                  |
| Parallel SI                    | inserts + small group reads             | `long-fork`                                |

Knossos is exponential in concurrency; prefer Elle workloads for long histories.

## Cluster contract

Any provider writes a `cluster` resource with this shape; `test.run` takes it as
its `cluster` argument:

```json
{
  "provider": "static",
  "nodes": ["n1", "n2", "n3", "n4", "n5"],
  "ssh": {
    "user": "root",
    "keyPath": "/abs/key",
    "strictHostKeyChecking": false
  },
  "registeredAt": "2026-12-02T00:00:00Z"
}
```

Wire it in a workflow step input with CEL, newest record of the provider:

```yaml
cluster: ${{ data.query('modelName == "jepsen-nodes" && specName == "cluster"')[0].attributes }}
```

Nodes must be Debian (most suites install packages with apt), reachable on SSH
port 22 with root or passwordless sudo, and have iptables for partition faults.

## Results

- `outcome`: `valid`, `invalid`, `unknown` (checker could not decide) or
  `crashed` (the method fails). An invalid history is data, not a method
  failure; assert on `outcome` in a workflow when a gate is needed.
- `checkers`: dotted path → validity for each nested checker.
- `anomalyTypes`: e.g. `G0`, `G1c`, `G-single`, `G2-item`, `lost-update`,
  `internal`, `incompatible-order`.
- `storePath`: `history.edn`, `jepsen.log`, `timeline.html`, `messages.svg`
  (Maelstrom), Elle cycle plots.

## Testing swamp's own v3 datastore

`@magistr/jepsen/swamp-harness` (with `@magistr/jepsen/kv` in each member
checkout) applies the method above to a swamp v3 team-mode datastore: `setup`
creates members, `run` records a history under SSH faults and checks it,
`migrate` checks `migrate-v3` under concurrent writers, `bench` measures write
latency by size and contention. Map swamp exit codes 0/75/other to ok/fail/info.
Writers on one behavior share one lock: give each client its own behavior when
measuring throughput. Read results with
`swamp data query 'modelName == "<harness>" && specName == "run"' --select content`.
