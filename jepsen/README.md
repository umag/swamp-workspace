# @magistr/jepsen

Set up and run the [Jepsen](https://jepsen.io) safety-testing toolkit from
swamp: Maelstrom for toy distributed systems, elle-cli (Elle, Knossos and Jepsen
checkers) for any operation history, and full Jepsen suites against a cluster of
db nodes.

## Behaviors

| Type                        | Methods                  | What it does                                                                       |
| --------------------------- | ------------------------ | ---------------------------------------------------------------------------------- |
| `@magistr/jepsen/toolchain` | `status`, `install`      | JDK 21+, Leiningen, graphviz, gnuplot, Maelstrom, elle-cli under `~/.jepsen-swamp` |
| `@magistr/jepsen/maelstrom` | `run`, `runs`            | Run a Maelstrom workload against your node binary                                  |
| `@magistr/jepsen/checker`   | `check`                  | Check an EDN/JSON history with elle-cli                                            |
| `@magistr/jepsen/cluster`   | `register`, `check`      | Static-host provider; writes the `cluster` contract; SSH preflight                 |
| `@magistr/jepsen/test`      | `prepare`, `run`, `runs` | Clone a Jepsen suite, `lein deps`, `lein run test` against a cluster               |

## Install the toolchain

```bash
swamp behavior create @magistr/jepsen/toolchain jepsen-tools
swamp behavior run jepsen-tools status
swamp behavior run jepsen-tools install   # idempotent
```

`install` gets a missing JDK 21, graphviz and gnuplot from conda-forge through a
standalone micromamba in `~/.jepsen-swamp/env` (no sudo, prebuilt for macOS and
Linux on x86_64 and arm64; `packageSource: system` uses Homebrew or apt
instead), then downloads Leiningen, the Maelstrom release and the elle-cli
release into the toolkit root. Pin other releases with the `maelstromVersion`
and `elleCliVersion` global arguments.

## Maelstrom

```bash
swamp behavior create @magistr/jepsen/maelstrom maelstrom
swamp behavior run maelstrom run \
  --input workload=lin-kv --input bin=/abs/path/node \
  --input nodeCount=3 --input timeLimit=20 \
  --input 'nemesis=["partition"]' --input label=lin-kv-partition
```

The `run` data records `outcome`, every checker's validity, anomaly types,
operation and network statistics, and `storePath` (with `history.edn`,
`messages.svg` and `timeline.html`).

## Check a history

```bash
swamp behavior create @magistr/jepsen/checker checker
swamp behavior run checker check \
  --input history=/abs/path/history.edn --input model=list-append \
  --input 'consistencyModels=["serializable"]' --input label=append
```

Models: `list-append`, `rw-register` (Elle), `cas-register`, `mutex` (Knossos),
`bank`, `long-fork`, `counter`, `set`, `set-full`, `comments`, `sequential`.

## Jepsen suites against a cluster

The cluster is a contract, not a runtime: any provider writes a `cluster`
resource with `provider`, `nodes`, `ssh.user`, `ssh.keyPath` and
`ssh.strictHostKeyChecking`. This package ships the static provider; AWS,
libvirt or Docker providers can write the same shape later.

```yaml
# models/@magistr/jepsen/cluster/jepsen-nodes.yaml (globalArguments)
nodes: [n1, n2, n3, n4, n5]
sshUser: root
sshPrivateKey: ${{ vault.get("jepsen", "ssh-key") }}
```

```bash
swamp behavior run jepsen-nodes register
swamp behavior run jepsen-nodes check        # preflight: ssh, sudo, iptables
swamp behavior run etcd-suite prepare        # repo: https://github.com/jepsen-io/etcd
```

Then run the suite from a workflow, wiring the contract with CEL:

```yaml
inputs:
  cluster: ${{ data.query('modelName == "jepsen-nodes" && specName == "cluster"')[0].attributes }}
  workload: append
  nemesis: [partition, kill]
  timeLimit: 300
```

An invalid result is recorded as data (`outcome: invalid`); a crash fails the
method.

## Notes

- Jepsen 0.3.x and elle-cli need Java 21 or later.
- EDN results are converted to JSON with the elle-cli jar's Clojure runtime;
  results above 512 KiB are summarised and left on disk (`resultsTruncated`).
- The bundled `jepsen` skill explains the method and how to pick a checker.

## Testing a swamp v3 datastore

`@magistr/jepsen/swamp-harness` runs on a control node next to a team-mode swamp
(serve nodes reachable over SSH with sudo; member checkouts with one token each
under `~/member-tokens`). Member checkouts use the `@magistr/jepsen/kv` behavior
as their workload.

```yaml
# models/@magistr/jepsen/swamp-harness/swamp-jepsen.yaml (globalArguments)
servers:
  - { name: n1, url: "https://192.0.2.11:8443", host: 192.0.2.11 }
  - { name: n2, url: "https://192.0.2.12:8443", host: 192.0.2.12 }
  - { name: n3, url: "https://192.0.2.13:8443", host: 192.0.2.13 }
remote: {
  host: control,
  repo: ~/harness,
} # optional: run on the control node over SSH
```

```bash
swamp behavior run swamp-jepsen setup --input members=6
swamp behavior run swamp-jepsen run --input seconds=600 --input docRatio=0.3 \
  --input 'nemesis=["kill-leader","pause-leader","partition-leader-bucket","compact-history"]'
swamp behavior run swamp-jepsen bench --input 'sizesKiB=[0.1,8,9,45,1024]'
```

- **Exit codes are completion types:** 0 → ok, 75 → fail (nothing landed),
  anything else → info.
- **Checks:** Elle `list-append`, every acknowledged append present and every
  exit-75 append absent, no duplicates, synthetic documents byte-identical
  across members, and an optional fresh checkout that joins after the run
  (`freshReader`).
- **Faults:** kill or pause the leader or a follower, cut the leader off from
  the bucket or its peers, +30 s clock skew, history compaction through serve.
- **`migrate`** creates a fresh v2 bucket datastore, keeps writers on other
  machines appending, and runs `migrate-v3` rehearse, cutover and finish under
  that load.
- **`bench`** measures one client by payload size via leader and follower
  (interleaved rounds, p50/p95, CLI and read baseline), then N clients on one
  behavior vs one behavior each; with an OTLP endpoint and Jaeger it adds the
  slowest spans per cell.
- Every result is stored as two records: the summary, and `<label>-artifacts`
  with the raw history, fault log and samples.
