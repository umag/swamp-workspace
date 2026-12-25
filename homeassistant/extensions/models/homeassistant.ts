import { z } from "npm:zod@4";

const DEFAULT_HTTP_TIMEOUT_MS = 60_000;
const DEFAULT_SERVICE_TIMEOUT_MS = 600_000;
const DEFAULT_WS_TIMEOUT_MS = 60_000;
/** `setTimeout` fires at once for a delay above 2^31-1 ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

const InputSchema = z.object({
  host: z.string().describe("Home Assistant host (e.g., homeassistant.local)"),
  token: z.string().meta({ sensitive: true }).describe(
    "Long-lived access token - use vault: ${{ vault.get(my-vault, HA_TOKEN) }}",
  ),
  protocol: z.string().optional().describe(
    "Protocol (http or https, default: https)",
  ),
  wsTimeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS)
    .default(DEFAULT_WS_TIMEOUT_MS).describe(
      "Time limit in ms for the WebSocket login and for each WebSocket " +
        "command (default: 60000)",
    ),
  httpTimeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS)
    .default(DEFAULT_HTTP_TIMEOUT_MS).describe(
      "Time limit in ms for each REST read, update-automation and the " +
        "backfill-to-vm VictoriaMetrics import (default: 60000)",
    ),
  serviceTimeoutMs: z.number().int().positive().max(MAX_TIMEOUT_MS)
    .default(DEFAULT_SERVICE_TIMEOUT_MS).describe(
      "Time limit in ms for call-service. Home Assistant answers only when " +
        "the service ends, so raise it for long services such as " +
        "update.install (default: 600000)",
    ),
});

const REDACTED = "<redacted>";
const DRY_RUN = z.boolean().default(false).describe(
  "Report what would change without changing anything (default: false)",
);
const SCALAR = z.union([z.string(), z.number(), z.boolean()]);
const ACTION_DESCRIPTION =
  "What happened. error: Home Assistant rejected the change. unknown: the " +
  "connection ended while the change was in flight, so it may be applied";

/**
 * Redact the caller's own token from a server-controlled string. Coerces
 * every input shape (an `Error`'s `.message`, or anything else via
 * `String()`) to a string first, then replaces the exact token with
 * `<redacted>`. Strict no-op when `token` is falsy or the text doesn't
 * contain it, so every benign message (no token echo) stays byte-identical —
 * mirrors telegram-send's `redactToken`.
 */
function redactToken(message: unknown, token: string): string {
  const text = typeof message === "string"
    ? message
    : message instanceof Error
    ? message.message
    : String(message);
  return token ? text.split(token).join(REDACTED) : text;
}

/** Copy a JSON value without the token, to store what a caller passed in. */
function redactedCopy(value: unknown, token: string): unknown {
  return value === undefined
    ? undefined
    : JSON.parse(redactToken(JSON.stringify(value), token));
}

/**
 * Build a redacted stand-in for a caught error's cause chain. `cause` must
 * NEVER be the raw caught error: `Deno.inspect()`/console formatting and
 * Deno's uncaught-error printer walk `.cause` (including its `.stack`, whose
 * first line embeds the message), so attaching the original as-is would
 * silently reopen the leak this helper exists to close. Returns a FRESH
 * single-level `Error` preserving `.name` and a redacted `.stack`; any deeper
 * nested cause on the original is intentionally dropped (mirrors
 * telegram-send/headphones precedent).
 */
function redactedCause(err: unknown, token: string): unknown {
  if (err instanceof Error) {
    const redacted = new Error(redactToken(err, token));
    redacted.name = err.name;
    if (typeof err.stack === "string") {
      redacted.stack = redactToken(err.stack, token);
    }
    return redacted;
  }
  return redactToken(err, token);
}

/**
 * Close a WebSocket, swallowing (never re-throwing) a close-time failure so
 * it can never clobber the real rejection reason already in flight. Unlike
 * the former silent `catch {}`, the failure is surfaced via
 * `logger.warning` (redacted) so it's diagnosable without changing behavior.
 */
function closeQuietly(
  ws: WebSocket,
  token: string,
  logger?: { warning: (...args: unknown[]) => void },
) {
  try {
    ws.close();
  } catch (e) {
    logger?.warning(`WebSocket close failed: ${redactToken(e, token)}`);
  }
}

/** A wait that ended at its time limit or because the run was cancelled. */
class DeadlineError extends Error {
  override name = "DeadlineError";
}

type Deadline = { signal?: AbortSignal; timeoutMs: number; setting: string };

/** The limit for REST reads, config writes and the VictoriaMetrics import. */
function httpDeadline(context): Deadline {
  return {
    signal: context.signal,
    timeoutMs: context.globalArgs.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS,
    setting: "httpTimeoutMs",
  };
}

/** The limit for service calls, which answer only when the work ends. */
function serviceDeadline(context): Deadline {
  return {
    signal: context.signal,
    timeoutMs: context.globalArgs.serviceTimeoutMs ??
      DEFAULT_SERVICE_TIMEOUT_MS,
    setting: "serviceTimeoutMs",
  };
}

/**
 * Run `fn` until it settles, the time limit passes or the run is cancelled.
 * `fn` must read the response body too: a server can stall after the headers.
 * The errors carry no cause and no abort reason, because either can contain
 * the token; `label` must already be redacted. `note` describes a side effect
 * that may still happen, so it is left out when `fn` never started.
 */
async function withDeadline<T>(
  label: string,
  { signal, timeoutMs, setting }: Deadline,
  fn: (signal: AbortSignal) => Promise<T>,
  note = "",
): Promise<T> {
  if (signal?.aborted) throw new DeadlineError(`${label} cancelled`);
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), timeoutMs);
  try {
    return await fn(
      signal ? AbortSignal.any([limit.signal, signal]) : limit.signal,
    );
  } catch (e) {
    if (signal?.aborted) throw new DeadlineError(`${label} cancelled${note}`);
    if (limit.signal.aborted) {
      throw new DeadlineError(
        `${label} timed out after ${
          timeoutMs / 1000
        }s (limit: ${setting}=${timeoutMs})${note}`,
      );
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Home Assistant refused one command; the session is still usable. */
class CommandRejectedError extends Error {
  override name = "CommandRejectedError";
}

interface Session {
  /** Send one command and resolve with its result. */
  // deno-lint-ignore no-explicit-any
  send(type: string, payload?: Record<string, unknown>): Promise<any>;
  /** The first error that ended the session, if any. */
  failure(): Error | undefined;
  close(): void;
}

/**
 * Open an authenticated WebSocket session. `wsTimeoutMs` limits the login and
 * each command. A timeout, a cancelled run, a socket error, a close or a
 * malformed frame ends the whole session: the login and every pending command
 * reject with that first error, and so does every later `send`. (A closed
 * socket drops frames silently, so a later command would otherwise wait for
 * its full limit.)
 */
async function openSession(context): Promise<Session> {
  const { host, token, protocol } = context.globalArgs;
  const { logger, signal } = context;
  const timeoutMs = context.globalArgs.wsTimeoutMs ?? DEFAULT_WS_TIMEOUT_MS;
  // An abort listener never fires on a signal that is already aborted.
  if (signal?.aborted) throw new DeadlineError("WebSocket request cancelled");

  const wsProto = (protocol || "https") === "https" ? "wss" : "ws";
  const ws = new WebSocket(`${wsProto}://${host}/api/websocket`);
  const waits = new Map<
    number | "login",
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let nextId = 1;
  let ended: Error | undefined;

  const end = (error: Error) => {
    if (ended) return;
    ended = error;
    signal?.removeEventListener("abort", onAbort);
    for (const wait of waits.values()) {
      clearTimeout(wait.timer);
      wait.reject(error);
    }
    waits.clear();
    closeQuietly(ws, token, logger);
  };
  const onAbort = () => end(new DeadlineError("WebSocket request cancelled"));
  const waitFor = (id: number | "login") =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() =>
        end(
          new DeadlineError(
            `WebSocket timeout after ${
              timeoutMs / 1000
            }s (limit: wsTimeoutMs=${timeoutMs})`,
          ),
        ), timeoutMs);
      waits.set(id, { resolve, reject, timer });
    });
  const settle = (id: number | "login") => {
    const wait = waits.get(id);
    if (!wait) return undefined;
    waits.delete(id);
    clearTimeout(wait.timer);
    return wait;
  };

  signal?.addEventListener("abort", onAbort);
  const login = waitFor("login");
  ws.addEventListener("message", (ev) => {
    if (ended) return;
    let msg;
    try {
      // Redact the whole frame, so no reply text can carry the token on.
      msg = JSON.parse(redactToken(ev.data, token));
    } catch {
      msg = null;
    }
    if (msg === null || typeof msg !== "object") {
      // Such a frame can never become an expected result — fail fast. The
      // message is static: `ev.data` is server-controlled.
      end(new Error("WebSocket received a non-JSON frame"));
      return;
    }
    if (msg.type === "auth_required") {
      ws.send(JSON.stringify({ type: "auth", access_token: token }));
    } else if (msg.type === "auth_ok") {
      settle("login")?.resolve(undefined);
    } else if (msg.type === "auth_invalid") {
      end(new Error(`Auth invalid: ${msg.message}`));
    } else if (msg.type === "result" && typeof msg.id === "number") {
      // A foreign or stale id has no waiting command and is ignored.
      const wait = settle(msg.id);
      if (msg.success) wait?.resolve(msg.result);
      else {
        wait?.reject(
          new CommandRejectedError(`WS error: ${JSON.stringify(msg.error)}`),
        );
      }
    }
  });
  ws.addEventListener("error", (e) => {
    const { message, type } = e as Event & { message?: string };
    end(new Error(redactToken(`WS error: ${message || type}`, token)));
  });
  ws.addEventListener(
    "close",
    () => end(new Error("WebSocket closed before result")),
  );
  await login;

  return {
    send(type, payload = {}) {
      if (ended) return Promise.reject(ended);
      const id = nextId++;
      const reply = waitFor(id);
      ws.send(JSON.stringify({ id, type, ...payload }));
      return reply;
    },
    failure: () => ended,
    close: () => end(new Error("WebSocket session closed")),
  };
}

/** Open a session, run `fn` and always close the session. */
async function withSession<T>(
  context,
  fn: (session: Session) => Promise<T>,
): Promise<T> {
  const session = await openSession(context);
  try {
    return await fn(session);
  } finally {
    session.close();
  }
}

async function fetchStatistics(
  context,
  statisticId: string,
  startTime: string,
  endTime: string,
  period: string,
): Promise<Record<string, unknown>[]> {
  const result = await withSession(
    context,
    (session) =>
      session.send("recorder/statistics_during_period", {
        start_time: startTime,
        end_time: endTime,
        statistic_ids: [statisticId],
        period,
      }),
  );
  if (!result || typeof result !== "object") {
    throw new Error("Statistics response missing result payload");
  }
  // Present key (including an explicitly empty array) — pass through verbatim.
  if (statisticId in result) return result[statisticId] || [];
  // HA omits the key entirely for a legitimately empty range — an empty
  // object is NOT malformed.
  if (Object.keys(result).length === 0) return [];
  // The frame has OTHER keys but not ours — we only ever request one
  // statistic id, so this is anomalous, not a legit empty range.
  throw new Error(
    `Statistics response omitted requested statistic '${statisticId}'`,
  );
}

/** One line of a change report; `action` says what happened. */
type ChangeResult = Record<string, unknown> & {
  action: string;
  note?: string;
};

interface ChangeOutcome {
  results: ChangeResult[];
  /** Items the run never started, because the session ended first. */
  notAttempted: number;
  /** Why the run stopped early. */
  failure?: Error;
}

/**
 * Apply changes one by one. Home Assistant refusing one change is recorded as
 * `error` and the run goes on. When the session ends, the change in flight is
 * recorded as `unknown` — it may still have been applied — and the run stops.
 * `apply` fills in the result it is given. The first field of `describe` names
 * the item in warnings.
 */
async function applyChanges(
  context,
  session: Session,
  items,
  describe: (item) => Record<string, unknown>,
  apply: (item, result: ChangeResult) => Promise<void>,
): Promise<ChangeOutcome> {
  const results: ChangeResult[] = [];
  for (const [index, item] of items.entries()) {
    const ended = session.failure();
    if (ended) {
      return { results, notAttempted: items.length - index, failure: ended };
    }
    const result: ChangeResult = { ...describe(item), action: "unchanged" };
    results.push(result);
    try {
      await apply(item, result);
    } catch (e) {
      const message = redactToken(e, context.globalArgs.token);
      // `apply` may leave the name of the step that failed in `note`.
      result.note = result.note ? `${result.note}: ${message}` : message;
      if (!(e instanceof CommandRejectedError)) {
        result.action = "unknown";
        return {
          results,
          notAttempted: items.length - index - 1,
          failure: e as Error,
        };
      }
      result.action = "error";
    }
    if (result.action === "error" || result.action === "skip") {
      context.logger?.warning?.(
        `${result.action}: ${Object.values(describe(item))[0]}: ${result.note}`,
      );
    }
  }
  return { results, notAttempted: 0 };
}

/**
 * Write the report first — it is the only record of what was changed — then
 * fail the method if the session ended early or any change was refused.
 */
async function finishChanges(
  context,
  spec: string,
  name: string,
  { results, notAttempted, failure }: ChangeOutcome,
  report: Record<string, unknown>,
) {
  const errors = results.filter((r) => r.action === "error").length;
  const total = results.length + notAttempted;
  const allSent = notAttempted === 0 &&
    results.every((r) => r.action !== "unknown");
  const error = failure
    ? new Error(
      `${redactToken(failure, context.globalArgs.token)}; ${
        allSent
          ? `every change was sent (${errors} rejected) but the result could ` +
            "not be checked"
          : `${notAttempted} of ${total} items not attempted`
      }, see the '${name}' report`,
    )
    : errors > 0
    ? new Error(
      `Home Assistant rejected changes to ${errors} of ${total} items, ` +
        `see the '${name}' report`,
    )
    : undefined;
  try {
    const handle = await context.writeResource(spec, name, {
      ...report,
      notAttempted,
      timestamp: new Date().toISOString(),
    });
    if (!error) return { dataHandles: [handle] };
  } catch (e) {
    if (!error) throw e;
    context.logger?.warning?.(
      `could not write the '${name}' report: ${
        redactToken(e, context.globalArgs.token)
      }`,
    );
  }
  throw error;
}

/**
 * Read the state of every changed config entry again. Home Assistant answers
 * an update with success even when its own reload of the entry failed, so only
 * the state shows it. It can also save the setting and then answer with an
 * error, so the setting read back decides. A failed read never loses the
 * changes already made.
 */
async function readStates(
  context,
  session: Session,
  outcome: ChangeOutcome,
  disablePolling: boolean,
) {
  const changed = outcome.results.filter((r) => r.state === null);
  if (changed.length === 0 || outcome.failure) return;
  let entries;
  try {
    entries = await session.send("config_entries/get");
  } catch (e) {
    if (e instanceof CommandRejectedError) {
      context.logger?.warning?.(`could not read entry states: ${e.message}`);
    } else outcome.failure = e as Error;
    return;
  }
  for (const result of changed) {
    const entry = Array.isArray(entries)
      ? entries.find((e) => e.entry_id === result.entryId)
      : undefined;
    result.state = entry?.state ?? null;
    if (
      result.action === "error" &&
      entry?.pref_disable_polling === disablePolling
    ) {
      result.action = "updated";
      result.note = `saved, but Home Assistant answered: ${result.note}`;
    } else if (result.action === "updated" && result.state !== "loaded") {
      result.note = entry
        ? `the entry is in state '${entry.state}'; the setting applies when ` +
          "it loads"
        : "the entry was not found after the change";
    } else continue;
    context.logger?.warning?.(`${result.entryId}: ${result.note}`);
  }
}

/** Copy only the named scalar fields of a server object. */
function pickScalars(source: unknown, keys: string[]) {
  const picked: Record<string, string | number | boolean> = {};
  for (const key of keys) {
    const value = (source as Record<string, unknown> | null)?.[key];
    if (["string", "number", "boolean"].includes(typeof value)) {
      picked[key] = value as string | number | boolean;
    }
  }
  return picked;
}

/** Home Assistant compares Area names without case and spaces. */
function areaKey(name: unknown): string {
  return String(name).toLowerCase().replaceAll(" ", "");
}

/** `0xEF13`, `ef13` and `EF13` are the same Zigbee network address. */
function networkAddress(value: unknown): string {
  return String(value ?? "").toLowerCase().replace(/^0x/, "").padStart(4, "0");
}

// "2026-07-17 07:45:12.345 ERROR (MainThread) [homeassistant.core] message"
const LOG_LINE_RE =
  /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+)\s+(\w+)\s+\(([^)]*)\)\s+\[([^\]]+)\]\s*(.*)$/;

/**
 * Parse home-assistant.log. Tracebacks and other continuation lines have no
 * timestamp, so they fold into the entry above them.
 */
function parseHaLog(text: string) {
  const entries: Array<{
    timestamp: string;
    level: string;
    thread: string;
    logger: string;
    message: string;
  }> = [];
  for (const line of text.split("\n")) {
    const m = line.match(LOG_LINE_RE);
    if (m) {
      const [, timestamp, level, thread, logger, message] = m;
      entries.push({ timestamp, level, thread, logger, message });
    } else if (entries.length > 0 && line.trim()) {
      entries[entries.length - 1].message += "\n" + line;
    }
  }
  return entries;
}

function countBy(values: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const v of values) counts[v] = (counts[v] || 0) + 1;
  return counts;
}

type HaRequestInit = RequestInit & {
  /** How to read the response body (default: json). */
  reply?: "json" | "text";
  /** Set for a POST that changes nothing in Home Assistant. */
  readOnly?: boolean;
};

function haFetch(
  host,
  token,
  path,
  protocol,
  deadline: Deadline,
  { readOnly, ...options }: HaRequestInit = {},
) {
  const method = options.method || "GET";
  return withDeadline(
    redactToken(`HA API ${method} ${path}`, token),
    deadline,
    (signal) => haRequest(host, token, path, protocol, { ...options, signal }),
    method === "GET" || readOnly ? "" : ". Home Assistant may still " +
      "complete the request; check the state before you run it again",
  );
}

async function haRequest(
  host,
  token,
  path,
  protocol,
  { reply = "json", ...options }: HaRequestInit,
) {
  const proto = protocol || "https";
  const url = `${proto}://${host}/api${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        ...options.headers,
      },
    });
  } catch (e) {
    throw new Error(redactToken(e, token), { cause: redactedCause(e, token) });
  }

  if (!response.ok) {
    const body = await response.text();
    throw new Error(
      redactToken(
        `HA API ${
          options.method || "GET"
        } ${path} failed: ${response.status} - ${body}`,
        token,
      ),
    );
  }

  // Redact before parsing, so nothing a method stores can carry the token on.
  const text = redactToken(await response.text(), token);
  return reply === "text" ? text : JSON.parse(text);
}

/**
 * Home Assistant REST + WebSocket integration. Query entity states, call
 * services, list automations, pull history/long-term statistics (with
 * optional VictoriaMetrics backfill), read the registries, repairs, error log
 * and Zigbee network, and organise devices and entities.
 */
export const model = {
  type: "@magistr/homeassistant",
  version: "2026.12.25.2",
  globalArguments: InputSchema,
  upgrades: [
    {
      fromVersion: "2026.07.16.2",
      toVersion: "2026.08.01.1",
      description:
        "Lineage-repair bridge for the LB1/LB2 WS-hardening release (no data migration).",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      fromVersion: "2026.08.01.1",
      toVersion: "2026.08.02.1",
      description: "Real-fix LB3-LB9: non-JSON-frame error, token redaction, " +
        "encodeURIComponent REST paths, sensitive token meta, symmetric " +
        "backfill fan-out (+ optional backfill-report.error), statistics " +
        "missing-key/empty distinction, defaulted wsTimeoutMs global arg + " +
        "surfaced close errors. Additive schema + defaulted global arg " +
        "only; no data migration.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.08.19.1",
      description: "Version bump and smoke test",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.17.1",
      description:
        "Version bump — republish (soak-hardening cycle); no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.09.19.2",
      description:
        "Version bump — repo-wide maintenance release; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.14.2",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.1",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.2",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.3",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.4",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.5",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.6",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.7",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.8",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.15.9",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.25.1",
      description:
        "Docs: vault secrets are prompted for instead of typed on the command line; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.10.25.10",
      description: "Version bump — repo-wide republish; no schema change",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.25.1",
      description: "Time limits and cancellation for all requests: defaulted " +
        "httpTimeoutMs and serviceTimeoutMs global args; wsTimeoutMs gains " +
        "a maximum of 2147483647. No data migration.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.25.2",
      description:
        "Nine new methods (registry, repairs, error log, templates, " +
        "Zigbee, polling). wsTimeoutMs limits each WebSocket wait. No data " +
        "migration.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    "states": {
      schema: z.object({
        entities: z.array(z.any()),
        count: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "service-result": {
      schema: z.object({
        domain: z.string(),
        service: z.string(),
        entityId: z.string().optional(),
        entityIds: z.array(z.string()).optional(),
        data: z.any().optional(),
        result: z.any().optional(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "services": {
      schema: z.object({
        domains: z.array(z.any()),
        count: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "entity-state": {
      schema: z.object({
        entityId: z.string(),
        state: z.string(),
        attributes: z.any(),
        lastChanged: z.string().optional(),
        lastUpdated: z.string().optional(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "automations": {
      schema: z.object({
        automations: z.array(z.any()),
        count: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "history": {
      schema: z.object({
        entityId: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        points: z.array(z.object({
          t: z.string(),
          state: z.string(),
        })),
        count: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "history-csv": {
      schema: z.object({
        entityId: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        csv: z.string(),
        count: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "statistics": {
      schema: z.object({
        statisticId: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        period: z.string(),
        points: z.array(z.any()),
        count: z.number(),
        csv: z.string(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "backfill-report": {
      schema: z.object({
        vmUrl: z.string(),
        startTime: z.string(),
        endTime: z.string(),
        period: z.string(),
        aggregator: z.string(),
        entities: z.array(z.object({
          entityId: z.string(),
          metricName: z.string(),
          points: z.number(),
          firstTs: z.string().optional(),
          lastTs: z.string().optional(),
          error: z.string().optional().describe(
            "Set when this entity's statistics fetch failed or its /states " +
              "read timed out; its samples are skipped but the fan-out " +
              "continues for the rest",
          ),
        })),
        totalSamples: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "template-result": {
      schema: z.object({
        template: z.string(),
        rendered: z.string(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "registry": {
      schema: z.object({
        areas: z.array(z.any()),
        devices: z.array(z.any()),
        entities: z.array(z.any()),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "assign-report": {
      schema: z.object({
        dryRun: z.boolean(),
        results: z.array(z.object({
          match: z.string(),
          room: z.string(),
          deviceId: z.string().optional(),
          deviceName: z.string().optional(),
          nameByUser: z.string().optional(),
          areaId: z.string().optional(),
          action: z.enum([
            "unchanged",
            "skip",
            "would-update",
            "updated",
            "error",
            "unknown",
          ]).describe(ACTION_DESCRIPTION),
          note: z.string().optional(),
        })),
        areasCreated: z.array(z.string()),
        notAttempted: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "rename-report": {
      schema: z.object({
        dryRun: z.boolean(),
        results: z.array(z.object({
          entityId: z.string(),
          name: z.string(),
          action: z.enum([
            "unchanged",
            "skip",
            "would-rename",
            "renamed",
            "error",
            "unknown",
          ]).describe(ACTION_DESCRIPTION),
          note: z.string().optional(),
        })),
        notAttempted: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "error-log": {
      schema: z.object({
        filter: z.string().nullable(),
        level: z.string().nullable(),
        totalEntries: z.number(),
        matchedEntries: z.number(),
        byLevel: z.record(z.string(), z.number()),
        byLogger: z.array(z.object({ logger: z.string(), count: z.number() })),
        entries: z.array(z.any()),
        firstTimestamp: z.string().nullable(),
        lastTimestamp: z.string().nullable(),
        timestamp: z.string(),
      }),
      // Logs can hold secrets of other integrations.
      lifetime: "30d",
      garbageCollection: 10,
    },
    "repairs": {
      schema: z.object({
        includeIgnored: z.boolean(),
        totalIssues: z.number(),
        bySeverity: z.record(z.string(), z.number()),
        issues: z.array(z.any()),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "zha-network": {
      schema: z.object({
        radioType: z.string().nullable(),
        device: z.record(z.string(), SCALAR),
        firmwareVersion: z.union([z.string(), z.number()]).nullable(),
        metadata: z.record(z.string(), z.record(z.string(), SCALAR)),
        channel: z.number().nullable(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "zha-devices": {
      schema: z.object({
        nwkFilter: z.string().nullable(),
        totalDevices: z.number(),
        devices: z.array(z.any()),
        neighborMentions: z.array(z.any()),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    "polling-report": {
      schema: z.object({
        domain: z.string(),
        disablePolling: z.boolean(),
        dryRun: z.boolean(),
        entries: z.array(z.object({
          entryId: z.string(),
          title: z.string(),
          state: z.string().nullable().describe(
            "Entry state after the change; null when it could not be read",
          ),
          pollingDisabledBefore: z.boolean(),
          action: z.enum([
            "unchanged",
            "would-update",
            "updated",
            "error",
            "unknown",
          ]).describe(ACTION_DESCRIPTION),
          requireRestart: z.boolean().optional(),
          note: z.string().optional(),
        })),
        matchedCount: z.number(),
        changedCount: z.number().describe("Entries with action 'updated'"),
        notAttempted: z.number(),
        timestamp: z.string(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    "list-entities": {
      description:
        "List all entities, optionally filtered by domain (e.g., light, switch, automation)",
      arguments: z.object({
        domain: z.string().optional().describe(
          "Filter by domain (e.g., light, switch, automation, input_boolean)",
        ),
        search: z.string().optional().describe(
          "Filter by name/entity_id substring",
        ),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;

        const states = await haFetch(
          host,
          token,
          "/states",
          protocol,
          httpDeadline(context),
        );

        let entities = states.map((s) => ({
          entityId: s.entity_id,
          state: s.state,
          friendlyName: s.attributes?.friendly_name || "",
          domain: s.entity_id.split(".")[0],
          attributes: s.attributes,
        }));

        if (args.domain) {
          entities = entities.filter((e) => e.domain === args.domain);
        }

        if (args.search) {
          const q = args.search.toLowerCase();
          entities = entities.filter(
            (e) =>
              e.entityId.toLowerCase().includes(q) ||
              e.friendlyName.toLowerCase().includes(q),
          );
        }

        await context.writeResource("states", "entities", {
          entities,
          count: entities.length,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "get-state": {
      description: "Get the current state and attributes of a single entity",
      arguments: z.object({
        entityId: z.string().describe("Entity ID (e.g., light.kitchen_lamp)"),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const { entityId } = args;

        const state = await haFetch(
          host,
          token,
          `/states/${encodeURIComponent(entityId)}`,
          protocol,
          httpDeadline(context),
        );

        await context.writeResource("entity-state", "entity-state", {
          entityId: state.entity_id,
          state: state.state,
          attributes: state.attributes,
          lastChanged: state.last_changed,
          lastUpdated: state.last_updated,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "call-service": {
      description:
        "Call a Home Assistant service (e.g., light.turn_on, switch.toggle). " +
        "Waits up to serviceTimeoutMs (global argument, default 600000); " +
        "raise it for long services such as update.install.",
      arguments: z.object({
        domain: z.string().describe(
          "Service domain (e.g., light, switch, automation, input_boolean)",
        ),
        service: z.string().describe(
          "Service name (e.g., turn_on, turn_off, toggle)",
        ),
        entityId: z.string().optional().describe("Single entity ID to target"),
        entityIds: z.array(z.string()).optional().describe(
          "Multiple entity IDs to target",
        ),
        data: z.object({}).passthrough().optional().describe(
          "Additional service data (e.g., brightness, color_temp_kelvin)",
        ),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const { domain, service, entityId, entityIds, data } = args;

        const serviceData = { ...data };
        if (entityId) {
          serviceData.entity_id = entityId;
        } else if (entityIds && entityIds.length > 0) {
          serviceData.entity_id = entityIds;
        }

        const result = await haFetch(
          host,
          token,
          `/services/${encodeURIComponent(domain)}/${
            encodeURIComponent(service)
          }`,
          protocol,
          serviceDeadline(context),
          {
            method: "POST",
            body: JSON.stringify(serviceData),
          },
        );

        await context.writeResource("service-result", "service-result", {
          domain,
          service,
          entityId,
          entityIds,
          data: redactedCopy(data, token),
          result,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "list-services": {
      description: "List available services in Home Assistant",
      arguments: z.object({
        domain: z.string().optional().describe("Filter by domain"),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;

        const services = await haFetch(
          host,
          token,
          "/services",
          protocol,
          httpDeadline(context),
        );

        let domains = services.map((s) => ({
          domain: s.domain,
          services: Object.keys(s.services),
        }));

        if (args.domain) {
          domains = domains.filter((d) => d.domain === args.domain);
        }

        await context.writeResource("services", "services", {
          domains,
          count: domains.length,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "list-automations": {
      description: "List all automations with their state and configuration",
      arguments: z.object({
        search: z.string().optional().describe("Filter automations by name"),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;

        const states = await haFetch(
          host,
          token,
          "/states",
          protocol,
          httpDeadline(context),
        );
        let automations = states
          .filter((s) => s.entity_id.startsWith("automation."))
          .map((s) => ({
            entityId: s.entity_id,
            state: s.state,
            friendlyName: s.attributes?.friendly_name || "",
            lastTriggered: s.attributes?.last_triggered,
            id: s.attributes?.id,
          }));

        if (args.search) {
          const q = args.search.toLowerCase();
          automations = automations.filter(
            (a) =>
              a.entityId.toLowerCase().includes(q) ||
              a.friendlyName.toLowerCase().includes(q),
          );
        }

        await context.writeResource("automations", "automations", {
          automations,
          count: automations.length,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "get-automation-config": {
      description:
        "Get the full YAML/JSON config of an existing automation by its ID",
      arguments: z.object({
        automationId: z.string().describe(
          "Automation ID (from attributes.id, e.g., 1700954455641)",
        ),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const { automationId } = args;

        const config = await haFetch(
          host,
          token,
          `/config/automation/config/${encodeURIComponent(automationId)}`,
          protocol,
          httpDeadline(context),
        );

        await context.writeResource("service-result", "automation-config", {
          domain: "automation",
          service: "get-config",
          data: config,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "get-history": {
      description:
        "Fetch historical state points for one entity between startTime and endTime (ISO 8601). Writes JSON resource and CSV resource.",
      arguments: z.object({
        entityId: z.string().describe(
          "Entity ID (e.g., sensor.living_room_temperature)",
        ),
        startTime: z.string().describe(
          "ISO 8601 start timestamp (e.g., 2025-12-01T00:00:00Z)",
        ),
        endTime: z.string().describe(
          "ISO 8601 end timestamp (e.g., 2026-02-01T00:00:00Z)",
        ),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const { entityId, startTime, endTime } = args;

        const path = `/history/period/${
          encodeURIComponent(startTime)
        }?filter_entity_id=${encodeURIComponent(entityId)}&end_time=${
          encodeURIComponent(endTime)
        }&minimal_response&no_attributes`;
        const result = await haFetch(
          host,
          token,
          path,
          protocol,
          httpDeadline(context),
        );

        const series = Array.isArray(result) && result.length > 0
          ? result[0]
          : [];
        const points = series.map((s) => ({
          t: s.last_changed || s.last_updated,
          state: String(s.state),
        }));

        const header = "timestamp,state";
        const rows = points.map((p) => `${p.t},${p.state.replace(/"/g, '""')}`);
        const csv = [header, ...rows].join("\n") + "\n";

        const now = new Date().toISOString();

        await context.writeResource("history", "history", {
          entityId,
          startTime,
          endTime,
          points,
          count: points.length,
          timestamp: now,
        });

        await context.writeResource("history-csv", "history-csv", {
          entityId,
          startTime,
          endTime,
          csv,
          count: points.length,
          timestamp: now,
        });

        return {};
      },
    },

    "get-statistics": {
      description:
        "Fetch long-term statistics (hourly/daily/etc aggregates) for an entity via the HA WebSocket API. Use for data older than the recorder retention window.",
      arguments: z.object({
        statisticId: z.string().describe(
          "Statistic ID, usually the entity_id (e.g., sensor.living_room_temperature)",
        ),
        startTime: z.string().describe("ISO 8601 start timestamp"),
        endTime: z.string().describe("ISO 8601 end timestamp"),
        period: z.enum(["5minute", "hour", "day", "week", "month"]).optional()
          .describe("Aggregation period (default: hour)"),
      }),
      execute: async (args, context) => {
        const { statisticId, startTime, endTime } = args;
        const period = args.period || "hour";

        const points = await fetchStatistics(
          context,
          statisticId,
          startTime,
          endTime,
          period,
        );

        const header = "start,end,mean,min,max,last_reset,state,sum";
        const rows = points.map((p) => {
          const start = p.start
            ? new Date(p.start as string | number).toISOString()
            : "";
          const end = p.end
            ? new Date(p.end as string | number).toISOString()
            : "";
          return [
            start,
            end,
            p.mean ?? "",
            p.min ?? "",
            p.max ?? "",
            p.last_reset ?? "",
            p.state ?? "",
            p.sum ?? "",
          ].join(",");
        });
        const csv = [header, ...rows].join("\n") + "\n";

        await context.writeResource("statistics", "statistics", {
          statisticId,
          startTime,
          endTime,
          period,
          points,
          count: points.length,
          csv,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "backfill-to-vm": {
      description:
        "Pull HA long-term statistics for a list of entities and bulk-import them to VictoriaMetrics via /api/v1/import (JSONL), so historical data is queryable alongside live scrapes.",
      arguments: z.object({
        entities: z.array(z.object({
          entityId: z.string(),
          metricName: z.string(),
          extraLabels: z.record(z.string(), z.string()).optional(),
        })).min(1),
        startTime: z.string(),
        endTime: z.string(),
        period: z.enum(["5minute", "hour", "day", "week", "month"]).optional(),
        aggregator: z.enum(["mean", "min", "max", "sum", "state"]).optional(),
        vmUrl: z.string().optional(),
        instance: z.string().optional(),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const period = args.period || "hour";
        const aggregator = args.aggregator || "mean";
        const vmUrl = args.vmUrl || "http://203.0.113.10:8428";
        const instance = args.instance || "203.0.113.10:8123";

        const lines: string[] = [];
        const summaries: Array<Record<string, unknown>> = [];
        let total = 0;

        for (const ent of args.entities) {
          // One entity's statistics fetch failing (auth hiccup, a bad
          // statistic id, a WS drop) must not tear down the whole fan-out —
          // record a per-entity `error` (redacted) and move on to the next
          // entity, mirroring the existing `/states` swallow-to-`{}` guard
          // just below (headphones onboard-artists / seadex summary.errors
          // precedent).
          let points: Record<string, unknown>[];
          try {
            points = await fetchStatistics(
              context,
              ent.entityId,
              args.startTime,
              args.endTime,
              period,
            );
          } catch (e) {
            if (context.signal?.aborted) {
              throw new DeadlineError("backfill-to-vm cancelled");
            }
            const message = redactToken(e, token);
            context.logger?.warning?.(
              `backfill-to-vm: statistics fetch failed for ${ent.entityId}: ${message}`,
            );
            summaries.push({
              entityId: ent.entityId,
              metricName: ent.metricName,
              points: 0,
              error: message,
            });
            continue;
          }

          let stateResp: Record<string, unknown> = {};
          try {
            stateResp = await haFetch(
              host,
              token,
              `/states/${encodeURIComponent(ent.entityId)}`,
              protocol,
              httpDeadline(context),
            );
          } catch (e) {
            if (context.signal?.aborted) {
              throw new DeadlineError("backfill-to-vm cancelled");
            }
            if (e instanceof DeadlineError) {
              // friendly_name is a VictoriaMetrics label: importing without
              // it would write this history to a different series.
              context.logger?.warning?.(
                `backfill-to-vm: skipped ${ent.entityId}: ${e.message}`,
              );
              summaries.push({
                entityId: ent.entityId,
                metricName: ent.metricName,
                points: 0,
                error: e.message,
              });
              continue;
            }
            stateResp = {};
          }
          const stateAttrs =
            (stateResp.attributes as Record<string, unknown>) || {};
          const friendlyName = String(stateAttrs.friendly_name || ent.entityId);
          const domain = ent.entityId.split(".")[0];

          const labels: Record<string, string> = {
            __name__: ent.metricName,
            domain,
            entity: ent.entityId,
            friendly_name: friendlyName,
            instance,
            job: "homeassistant",
            ...(ent.extraLabels || {}),
          };

          const values: number[] = [];
          const timestamps: number[] = [];
          for (const p of points) {
            const v = (p as Record<string, unknown>)[aggregator];
            if (v === null || v === undefined) continue;
            const ts = (p as Record<string, unknown>).start as number;
            if (typeof ts !== "number") continue;
            values.push(Number(v));
            timestamps.push(ts);
          }

          if (values.length > 0) {
            lines.push(JSON.stringify({ metric: labels, values, timestamps }));
            total += values.length;
          }

          summaries.push({
            entityId: ent.entityId,
            metricName: ent.metricName,
            points: values.length,
            firstTs: timestamps.length
              ? new Date(timestamps[0]).toISOString()
              : undefined,
            lastTs: timestamps.length
              ? new Date(timestamps[timestamps.length - 1]).toISOString()
              : undefined,
          });
        }

        if (lines.length > 0) {
          const body = lines.join("\n") + "\n";
          await withDeadline(
            "VM import",
            httpDeadline(context),
            async (signal) => {
              const resp = await fetch(`${vmUrl}/api/v1/import`, {
                method: "POST",
                headers: { "Content-Type": "application/x-ndjson" },
                body,
                signal,
              });
              if (!resp.ok) {
                const text = await resp.text();
                throw new Error(
                  redactToken(
                    `VM import failed: ${resp.status} - ${text}`,
                    token,
                  ),
                );
              }
            },
            ". VictoriaMetrics may have accepted some or all samples; check " +
              "it before you run the import again",
          );
        }

        await context.writeResource("backfill-report", "backfill", {
          vmUrl,
          startTime: args.startTime,
          endTime: args.endTime,
          period,
          aggregator,
          entities: summaries,
          totalSamples: total,
          timestamp: new Date().toISOString(),
        });

        return {};
      },
    },

    "update-automation": {
      description:
        "Update an existing Home Assistant automation config by its ID",
      arguments: z.object({
        automationId: z.string().describe("Automation ID to update"),
        config: z.object({}).passthrough().describe(
          "Full automation config object to write",
        ),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const { automationId, config } = args;
        if (JSON.stringify(config).includes(REDACTED)) {
          throw new Error(
            `The config contains '${REDACTED}', which get-automation-config ` +
              "puts in place of the access token; restore the real value " +
              "before you update the automation",
          );
        }

        const result = await haFetch(
          host,
          token,
          `/config/automation/config/${encodeURIComponent(automationId)}`,
          protocol,
          httpDeadline(context),
          {
            method: "POST",
            body: JSON.stringify(config),
          },
        );

        await context.writeResource(
          "service-result",
          "update-automation-result",
          {
            domain: "automation",
            service: "update",
            data: { automationId, config: redactedCopy(config, token) },
            result,
            timestamp: new Date().toISOString(),
          },
        );

        return {};
      },
    },

    "render-template": {
      description:
        "Render a Jinja2 template in Home Assistant (POST /api/template) and store the text. Use it to read data that is not an entity attribute, e.g. area_name(entity_id), device_id(entity_id) or areas(). For structured output, end the template with the tojson filter.",
      arguments: z.object({
        template: z.string().describe(
          "Jinja2 template, e.g. {{ area_name('sensor.living_room_temperature') }}",
        ),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const rendered = await haFetch(
          host,
          token,
          "/template",
          protocol,
          httpDeadline(context),
          {
            method: "POST",
            body: JSON.stringify({ template: args.template }),
            reply: "text",
            readOnly: true,
          },
        );
        const handle = await context.writeResource(
          "template-result",
          "template-result",
          {
            template: redactToken(args.template, token),
            rendered,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    "get-error-log": {
      description:
        "Read home-assistant.log (GET /api/error_log) and count entries per level and logger. Fails with 404 when Home Assistant does not write a log file. The access token is redacted, but a log can hold other secrets.",
      arguments: z.object({
        filter: z.string().optional().describe(
          "Case-insensitive substring of the logger or message (e.g. an integration name)",
        ),
        level: z.enum(["CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"])
          .optional().describe("Only entries at this level"),
        limit: z.number().int().positive().default(50).describe(
          "Return the newest N matching entries (default: 50)",
        ),
      }),
      execute: async (args, context) => {
        const { host, token, protocol } = context.globalArgs;
        const text = await haFetch(
          host,
          token,
          "/error_log",
          protocol,
          httpDeadline(context),
          { reply: "text" },
        );
        const all = parseHaLog(text);
        const needle = args.filter?.toLowerCase();
        const matched = all.filter((e) =>
          (!args.level || e.level === args.level) &&
          (!needle || e.logger.toLowerCase().includes(needle) ||
            e.message.toLowerCase().includes(needle))
        );
        const handle = await context.writeResource("error-log", "error-log", {
          filter: args.filter ?? null,
          level: args.level ?? null,
          totalEntries: all.length,
          matchedEntries: matched.length,
          byLevel: countBy(matched.map((e) => e.level)),
          byLogger: Object.entries(countBy(matched.map((e) => e.logger)))
            .map(([logger, count]) => ({ logger, count }))
            .sort((a, b) => b.count - a.count),
          entries: matched.slice(-args.limit),
          firstTimestamp: all.at(0)?.timestamp ?? null,
          lastTimestamp: all.at(-1)?.timestamp ?? null,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    "list-repairs": {
      description:
        "List open issues from Settings > Repairs over the WebSocket API, with English titles from each integration's translations.",
      arguments: z.object({
        includeIgnored: z.boolean().default(false).describe(
          "Include issues the user has ignored (default: false)",
        ),
      }),
      execute: async (args, context) => {
        const { raw, resources } = await withSession(
          context,
          async (session) => {
            const raw = (await session.send("repairs/list_issues"))?.issues ||
              [];
            if (raw.length === 0) return { raw, resources: {} };
            const translations = await session.send(
              "frontend/get_translations",
              {
                language: "en",
                category: "issues",
                integration: [...new Set(raw.map((i) => i.domain))],
              },
            );
            return { raw, resources: translations?.resources || {} };
          },
        );
        const fill = (text, values) =>
          text
            ? text.replace(
              /\{(\w+)\}/g,
              (placeholder, key) => String(values?.[key] ?? placeholder),
            )
            : null;
        const issues = raw
          .filter((i) => args.includeIgnored || !i.ignored)
          .map((i) => {
            const key = `component.${i.domain}.issues.${i.translation_key}`;
            const values = i.translation_placeholders;
            return {
              domain: i.domain,
              issueId: i.issue_id,
              severity: i.severity,
              title: fill(resources[`${key}.title`], values) ||
                i.translation_key,
              description: fill(resources[`${key}.description`], values),
              placeholders: values || null,
              isFixable: i.is_fixable,
              ignored: i.ignored,
              created: i.created,
              breaksInHaVersion: i.breaks_in_ha_version || null,
              learnMoreUrl: i.learn_more_url || null,
            };
          });
        const handle = await context.writeResource("repairs", "repairs", {
          includeIgnored: args.includeIgnored,
          totalIssues: issues.length,
          bySeverity: countBy(issues.map((i) => String(i.severity))),
          issues,
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    "zha-network-info": {
      description:
        "Read the Zigbee (ZHA) coordinator's radio type, serial device, channel and firmware version over the WebSocket API. Network keys are never stored.",
      arguments: z.object({}),
      execute: async (_args, context) => {
        const reply = await withSession(
          context,
          (session) => session.send("zha/network/settings"),
        );
        // The reply also holds the network keys, so copy named fields only.
        const network = reply?.settings?.network_info;
        const metadata: Record<string, Record<string, unknown>> = {};
        for (const [library, info] of Object.entries(network?.metadata || {})) {
          metadata[library] = pickScalars(info, [
            "version",
            "firmware_version",
            "stack_version",
            "manufacturer",
            "board",
          ]);
        }
        const firmware = [
          pickScalars(reply?.settings?.node_info, ["version"]).version,
          ...Object.values(metadata).map((m) =>
            m.firmware_version || m.version
          ),
        ].find((v) => typeof v === "string" || typeof v === "number");
        const handle = await context.writeResource(
          "zha-network",
          "zha-network",
          {
            radioType: reply?.radio_type || null,
            device: pickScalars(reply?.device, [
              "path",
              "baudrate",
              "flow_control",
            ]),
            firmwareVersion: firmware ?? null,
            metadata,
            channel: network?.channel ?? null,
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    "zha-devices": {
      description:
        "List Zigbee (ZHA) devices over the WebSocket API: address, name, model, availability, last seen, signal and power source. With nwk set, return only that device and every neighbor-table entry that mentions the address, which finds unknown devices that still send frames.",
      arguments: z.object({
        nwk: z.string().regex(/^((0x)?[0-9a-fA-F]{1,4})?$/).optional().describe(
          "Zigbee network address to look for, e.g. 0x1A2B; empty lists all",
        ),
      }),
      execute: async (args, context) => {
        const reply = await withSession(
          context,
          (session) => session.send("zha/devices"),
        );
        const list = Array.isArray(reply) ? reply : [];
        const wanted = args.nwk && networkAddress(args.nwk);
        const isWanted = (nwk) => !wanted || networkAddress(nwk) === wanted;
        const handle = await context.writeResource(
          "zha-devices",
          "zha-devices",
          {
            nwkFilter: args.nwk || null,
            totalDevices: list.length,
            devices: list.filter((d) => isWanted(d.nwk)).map((d) => ({
              ieee: d.ieee,
              nwk: d.nwk,
              name: d.user_given_name || d.name,
              manufacturer: d.manufacturer,
              model: d.model,
              deviceType: d.device_type,
              powerSource: d.power_source,
              available: d.available,
              lastSeen: d.last_seen,
              lqi: d.lqi,
              rssi: d.rssi,
              quirkApplied: d.quirk_applied,
              neighborCount: d.neighbors?.length ?? null,
            })),
            neighborMentions: !wanted
              ? []
              : list.flatMap((d) =>
                (d.neighbors || []).filter((n) => isWanted(n.nwk)).map((n) => ({
                  seenBy: d.user_given_name || d.name,
                  seenByIeee: d.ieee,
                  neighbor: n,
                }))
              ),
            timestamp: new Date().toISOString(),
          },
        );
        return { dataHandles: [handle] };
      },
    },

    "list-registry": {
      description:
        "Read the area, device and entity registries over the WebSocket API. Use it to see which Area a device is in and to find device ids before assign-rooms or rename-entities.",
      arguments: z.object({
        nameFilter: z.string().optional().describe(
          "Case-insensitive substring of a device name, entity name or entity ID",
        ),
      }),
      execute: async (args, context) => {
        const [areas, devices, entities] = await withSession(
          context,
          (session) =>
            Promise.all([
              session.send("config/area_registry/list"),
              session.send("config/device_registry/list"),
              session.send("config/entity_registry/list"),
            ]),
        );
        const areaNames = new Map(areas.map((a) => [a.area_id, a.name]));
        const needle = args.nameFilter?.toLowerCase();
        const matches = (...names) =>
          !needle ||
          names.some((n) => String(n ?? "").toLowerCase().includes(needle));
        const handle = await context.writeResource("registry", "registry", {
          areas,
          devices: devices
            .filter((d) => matches(d.name, d.name_by_user))
            .map((d) => ({
              id: d.id,
              name: d.name,
              nameByUser: d.name_by_user,
              areaId: d.area_id,
              areaName: areaNames.get(d.area_id) ?? null,
              manufacturer: d.manufacturer,
              model: d.model,
              swVersion: d.sw_version,
              hwVersion: d.hw_version,
            })),
          entities: entities
            .filter((e) => matches(e.entity_id, e.name))
            .map((e) => ({
              entityId: e.entity_id,
              name: e.name,
              deviceId: e.device_id,
              areaId: e.area_id,
              platform: e.platform,
            })),
          timestamp: new Date().toISOString(),
        });
        return { dataHandles: [handle] };
      },
    },

    "assign-rooms": {
      description:
        "Put devices in rooms (Areas) and optionally rename them, many in one call. Creates a missing Area once its device is found. Devices that are already correct are left unchanged. Writes assign-report, then fails if Home Assistant rejected any change. Use dryRun to preview.",
      arguments: z.object({
        mappings: z.array(
          z.object({
            deviceId: z.string().optional().describe(
              "Exact device id from list-registry; use it when a name is ambiguous",
            ),
            match: z.string().min(1).optional().describe(
              "Case-insensitive substring of the device name (e.g. 'SERIAL123'). Ignored when deviceId is set",
            ),
            room: z.string().min(1).describe(
              "Area to put the device in; created when it does not exist",
            ),
            name: z.string().min(1).optional().describe(
              "New device name. The current name is kept when omitted",
            ),
          }).refine((m) => m.deviceId || m.match, {
            message: "each mapping needs deviceId or match",
          }),
        ).min(1).describe("Devices to put in rooms"),
        dryRun: DRY_RUN,
      }),
      execute: async (args, context) => {
        const areasCreated: string[] = [];
        const outcome = await withSession(context, async (session) => {
          const [areas, devices] = await Promise.all([
            session.send("config/area_registry/list"),
            session.send("config/device_registry/list"),
          ]);
          const areaIds = new Map<string, string>(
            areas.map((a) => [areaKey(a.name), a.area_id]),
          );
          return applyChanges(
            context,
            session,
            args.mappings,
            (m) => ({ match: m.deviceId || m.match, room: m.room }),
            async (m, result) => {
              const needle = m.match?.toLowerCase();
              const found = devices.filter((d) =>
                m.deviceId
                  ? d.id === m.deviceId
                  : [d.name, d.name_by_user].some((n) =>
                    String(n ?? "").toLowerCase().includes(needle)
                  )
              );
              if (found.length !== 1) {
                result.action = "skip";
                result.note = found.length === 0
                  ? "no device matched"
                  : `ambiguous: ${found.length} devices matched (${
                    found.map((d) => d.name_by_user || d.name).join("; ")
                  })`;
                return;
              }
              const [device] = found;
              const name = m.name ?? device.name_by_user ?? undefined;
              let areaId = areaIds.get(areaKey(m.room));
              Object.assign(result, {
                deviceId: device.id,
                deviceName: device.name ?? undefined,
                nameByUser: name,
                areaId,
              });
              if (
                areaId && device.area_id === areaId &&
                (device.name_by_user ?? undefined) === name
              ) return;
              if (args.dryRun) {
                result.action = "would-update";
                if (!areaId) result.note = "creates the Area";
                return;
              }
              if (!areaId) {
                result.note = "creating the Area";
                const area = await session.send("config/area_registry/create", {
                  name: m.room,
                });
                delete result.note;
                areaId = area.area_id as string;
                areaIds.set(areaKey(m.room), areaId);
                areasCreated.push(m.room);
                result.areaId = areaId;
              }
              await session.send("config/device_registry/update", {
                device_id: device.id,
                area_id: areaId,
                ...(m.name ? { name_by_user: m.name } : {}),
              });
              device.area_id = areaId;
              device.name_by_user = name;
              result.action = "updated";
            },
          );
        });
        return finishChanges(
          context,
          "assign-report",
          "assign-report",
          outcome,
          { dryRun: args.dryRun, results: outcome.results, areasCreated },
        );
      },
    },

    "rename-entities": {
      description:
        "Set the friendly name of entities in the entity registry, many in one call. The name replaces the whole friendly_name, which also works for entities that do not inherit the device name. Writes rename-report, then fails if Home Assistant rejected any change. Use dryRun to preview.",
      arguments: z.object({
        renames: z.array(z.object({
          entityId: z.string().describe(
            "Entity ID (e.g., sensor.living_room_temperature)",
          ),
          name: z.string().describe(
            "New friendly name; an empty string restores the default name",
          ),
        })).min(1).describe("Entities to rename"),
        dryRun: DRY_RUN,
      }),
      execute: async (args, context) => {
        const outcome = await withSession(context, async (session) => {
          const entities = await session.send("config/entity_registry/list");
          const byId = new Map<string, Record<string, unknown>>(
            entities.map((e) => [e.entity_id, e]),
          );
          return applyChanges(
            context,
            session,
            args.renames,
            (r) => ({ entityId: r.entityId, name: r.name }),
            async (r, result) => {
              const entity = byId.get(r.entityId);
              if (!entity) {
                result.action = "skip";
                result.note = "entity not found";
                return;
              }
              if ((entity.name ?? "") === r.name) return;
              if (args.dryRun) {
                result.action = "would-rename";
                result.note = `from ${JSON.stringify(entity.name ?? null)}`;
                return;
              }
              await session.send("config/entity_registry/update", {
                entity_id: r.entityId,
                name: r.name || null,
              });
              entity.name = r.name;
              result.action = "renamed";
            },
          );
        });
        return finishChanges(
          context,
          "rename-report",
          "rename-report",
          outcome,
          { dryRun: args.dryRun, results: outcome.results },
        );
      },
    },

    "set-integration-polling": {
      description:
        "Turn Home Assistant's automatic polling on or off for every config entry of an integration (Enable polling for updates in the System options). Use it to save a rate-limited cloud quota, then refresh with homeassistant.update_entity on your own schedule. Home Assistant reloads a loaded entry itself; the report shows its state afterwards. Writes polling-report, then fails if Home Assistant rejected any change. Use dryRun to preview.",
      arguments: z.object({
        domain: z.string().describe("Integration domain, e.g. 'met'"),
        disablePolling: z.boolean().describe(
          "true turns automatic polling off, false turns it on",
        ),
        dryRun: DRY_RUN,
      }),
      execute: async (args, context) => {
        const { domain, disablePolling, dryRun } = args;
        const outcome = await withSession(context, async (session) => {
          const all = await session.send("config_entries/get");
          const matched = all.filter((e) => e.domain === domain);
          if (matched.length === 0) {
            const known = [...new Set(all.map((e) => e.domain))].sort();
            throw new Error(
              `No config entry found for integration domain '${domain}'. ` +
                `Known domains: ${known.join(", ")}`,
            );
          }
          const outcome = await applyChanges(
            context,
            session,
            matched,
            (e) => ({
              entryId: e.entry_id,
              title: e.title,
              state: e.state,
              pollingDisabledBefore: e.pref_disable_polling === true,
            }),
            async (e, result) => {
              if (result.pollingDisabledBefore === disablePolling) return;
              if (dryRun) {
                result.action = "would-update";
                return;
              }
              // The old state is stale from here on; readStates fills it in.
              result.state = null;
              const reply = await session.send("config_entries/update", {
                entry_id: e.entry_id,
                pref_disable_polling: disablePolling,
              });
              result.action = "updated";
              result.requireRestart = reply?.require_restart === true;
            },
          );
          await readStates(context, session, outcome, disablePolling);
          return outcome;
        });
        return finishChanges(
          context,
          "polling-report",
          `polling-${domain}`,
          outcome,
          {
            domain,
            disablePolling,
            dryRun,
            entries: outcome.results,
            matchedCount: outcome.results.length + outcome.notAttempted,
            changedCount:
              outcome.results.filter((r) => r.action === "updated").length,
          },
        );
      },
    },
  },
};
