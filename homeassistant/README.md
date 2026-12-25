# @magistr/homeassistant

A swamp model for the [Home Assistant](https://www.home-assistant.io/) REST and
WebSocket APIs. Query entity states, call services, inspect and update
automations, pull historical state data and long-term sensor statistics, read
the registries, repairs, error log and Zigbee network, and organise devices and
entities — all written back as typed, queryable swamp resources.

## Configuration

The model takes six global arguments. Store the long-lived access token in a
vault and reference it; never inline the token.

```yaml
type: "@magistr/homeassistant"
typeVersion: 2026.12.25.2
name: home
globalArguments:
  host: "homeassistant.example.com"
  token: "${{ vault.get(home-assistant, HA_TOKEN) }}"
  protocol: "https"
  wsTimeoutMs: 60000
  httpTimeoutMs: 60000
  serviceTimeoutMs: 600000
methods: {}
```

| Argument           | Required | Description                                                                                          |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------------- |
| `host`             | yes      | Host (e.g. `homeassistant.example.com` or an IP)                                                     |
| `token`            | yes      | Long-lived access token (use a vault reference; marked sensitive)                                    |
| `protocol`         | no       | `http` or `https` (default `https`)                                                                  |
| `wsTimeoutMs`      | no       | Limit in ms for the WebSocket login and for each WebSocket command (default `60000`)                 |
| `httpTimeoutMs`    | no       | Limit in ms for each REST read, `update-automation` and the VictoriaMetrics import (default `60000`) |
| `serviceTimeoutMs` | no       | Limit in ms for `call-service` (default `600000`)                                                    |

Create the vault and store the token:

```bash
swamp vault create local_encryption home-assistant --json
swamp vault put home-assistant HA_TOKEN  # prompts for the value (hidden input)
```

## Methods

| Method                    | Purpose                                                           |
| ------------------------- | ----------------------------------------------------------------- |
| `list-entities`           | List all entities, optionally filtered by domain or search        |
| `get-state`               | Current state and attributes of one entity                        |
| `call-service`            | Call a service (e.g. `light.turn_on`, `switch.toggle`)            |
| `list-services`           | List available services, optionally filtered by domain            |
| `list-automations`        | List automations with state, last-triggered, and id               |
| `get-automation-config`   | Full config of an automation by its id                            |
| `update-automation`       | Write a new config for an existing automation                     |
| `get-history`             | Historical state points for an entity (JSON + CSV resources)      |
| `get-statistics`          | Long-term statistics via the WebSocket recorder API               |
| `backfill-to-vm`          | Bulk-import HA statistics into VictoriaMetrics (`/api/v1/import`) |
| `render-template`         | Render a Jinja2 template in Home Assistant and store the text     |
| `get-error-log`           | Entries of `home-assistant.log`, with counts per level and logger |
| `list-repairs`            | Open issues from Settings > Repairs, with titles                  |
| `list-registry`           | Areas, devices and entities, and which Area each device is in     |
| `zha-network-info`        | Zigbee coordinator radio, channel and firmware                    |
| `zha-devices`             | Zigbee devices with signal, availability and neighbors            |
| `assign-rooms`            | Put devices in Areas and rename them                              |
| `rename-entities`         | Set the friendly names of entities                                |
| `set-integration-polling` | Turn automatic polling of an integration on or off                |

Home Assistant accepts these methods only with an administrator's token:
`get-automation-config`, `update-automation`, `render-template`,
`get-error-log`, `zha-network-info`, `zha-devices`, `assign-rooms`,
`rename-entities` and `set-integration-polling`.

## Usage

```bash
# List all light entities
swamp model method run home list-entities --input domain=light

# Get a single entity's state
swamp model method run home get-state \
  --input entityId=sensor.living_room_temperature

# Turn on a light
swamp model method run home call-service \
  --input domain=light --input service=turn_on \
  --input entityId=light.kitchen_lamp

# Fetch a month of history (JSON + CSV resources)
swamp model method run home get-history \
  --input entityId=sensor.living_room_temperature \
  --input startTime=2026-04-01T00:00:00Z \
  --input endTime=2026-05-01T00:00:00Z
```

Every method writes a typed resource, so results can be inspected with
`swamp data` and referenced from CEL expressions in workflows. For example, the
`get-history` method emits both a structured `history` resource and a
`history-csv` resource ready for export.

## Changing devices, entities and integrations

`assign-rooms`, `rename-entities` and `set-integration-polling` take many
changes in one call and leave correct items alone, so you can run them again.
Preview with `dryRun`, read the report, then apply:

```yaml
# rooms.yaml
mappings:
  - match: SERIAL123
    room: Living Room
    name: Living Room Radiator
dryRun: true
```

```bash
swamp model method run home assign-rooms --input-file rooms.yaml
swamp data query 'modelName == "home" && name == "assign-report"' --json
```

The reports are `assign-report`, `rename-report` and `polling-<domain>`. Each
item has an `action`:

| Action                         | Meaning                                             |
| ------------------------------ | --------------------------------------------------- |
| `unchanged`                    | Already correct                                     |
| `skip`                         | No device or entity matched, or more than one did   |
| `would-update`, `would-rename` | Dry run: this item would change                     |
| `updated`, `renamed`           | Changed                                             |
| `error`                        | Home Assistant rejected the change; `note` says why |
| `unknown`                      | The connection ended during the change: check it    |

The method writes the report first and then fails when an item has `error` or
the connection ended early. `notAttempted` counts the items it never started. A
`skip` does not fail the method; it is logged as a warning. A failure before the
first change writes no report, so check the report's `timestamp`.

`set-integration-polling` also reports the `state` of each entry after the
change. Home Assistant accepts the change even when its own reload of the entry
fails, so check for a state other than `loaded`.

## Stored logs and templates

The model removes its own access token from replies, service data, automation
configs and templates before it stores them. `update-automation` refuses a
config that still contains the `<redacted>` marker. `polling-<domain>` holds
entry titles, which can be account names. A Home Assistant log can contain
secrets of other integrations; `error-log` records expire after 30 days. Network
keys are never stored by `zha-network-info`.

## Time limits

Every request stops at its limit or when the run is cancelled (Ctrl+C,
`--timeout`). The error names the argument to raise.

| Request                                                     | Limit              |
| ----------------------------------------------------------- | ------------------ |
| `call-service`                                              | `serviceTimeoutMs` |
| WebSocket login, and each WebSocket command                 | `wsTimeoutMs`      |
| All other methods, `/states` and import in `backfill-to-vm` | `httpTimeoutMs`    |

These methods use the WebSocket API: `get-statistics`, `backfill-to-vm` (for the
statistics), `list-repairs`, `list-registry`, `zha-network-info`, `zha-devices`,
`assign-rooms`, `rename-entities` and `set-integration-polling`.

Home Assistant answers a service call only when the service ends. For a long
service such as `update.install`, set `serviceTimeoutMs` above its longest
expected time, for example `3600000` (1 hour):

```bash
swamp model method run home call-service \
  --input domain=update --input service=install \
  --input entityId=update.home_assistant_core_update
```

Requests are never retried. After `call-service` or `update-automation` times
out or is cancelled, Home Assistant may still complete the request: check the
state before you run it again.

## Backfill to VictoriaMetrics

`backfill-to-vm` pulls long-term statistics for a list of entities and bulk
imports them into a VictoriaMetrics instance so historical data sits alongside
live scrapes. Point it at your own VM endpoint with the `vmUrl` argument (it
defaults to a documentation-only placeholder such as
`http://203.0.113.10:8428`).

A per-entity statistics fetch failure (bad statistic id, transient WS drop, auth
hiccup) no longer aborts the whole batch: that entity's `backfill-report`
summary carries a redacted `error` string and `0` points, while every other
entity is still imported normally. When the run wrote a `backfill-report`,
inspect `entities[].error` to see which ids need attention and run those again.

An entity whose `/states` read times out is skipped in the same way, because its
friendly name is a VictoriaMetrics label: raise `httpTimeoutMs` and run those
entities again. Limits apply to each request, so an unresponsive server can take
up to twice `wsTimeoutMs` plus `httpTimeoutMs` per entity. Cancelling the run
stops the whole backfill.

A cancelled run, or an import that times out, writes no `backfill-report`. If
the import had already started, VictoriaMetrics may have accepted some or all of
the samples: check it before you run the import again. After a timeout, raise
`httpTimeoutMs`, or import fewer entities or a shorter range.

## License

MIT — see [LICENSE.md](LICENSE.md).
