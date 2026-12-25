/**
 * Tests for the shared WebSocket session and the methods built on it
 * (registries, repairs, Zigbee, polling), plus get-error-log and
 * render-template. The fake Home Assistant answers each command with a handler
 * per command type, so a test scripts replies, refusals, stalls and drops. Every
 * written resource is parsed with the model's own schema, as swamp does.
 */
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1";
import { model } from "./homeassistant.ts";
import source from "./homeassistant.ts" with { type: "text" };
import readme from "../../README.md" with { type: "text" };
import changelog from "../../CHANGELOG.md" with { type: "text" };
import manifest from "../../manifest.yaml" with { type: "text" };

const TOKEN = "FAKE_HA_TOKEN_never_a_real_jwt";
const GLOBAL_ARGS = {
  host: "ha.example.test",
  token: TOKEN,
  protocol: "https",
  wsTimeoutMs: 1000,
};

type Json = Record<string, unknown>;
type Written = { spec: string; name: string; payload: Json };

function makeCtx(overrides: Json = {}) {
  const written: Written[] = [];
  const warnings: string[] = [];
  const resources = model.resources as unknown as Record<
    string,
    { schema: { parse: (v: unknown) => Json } }
  >;
  const ctx = {
    globalArgs: GLOBAL_ARGS,
    signal: undefined as AbortSignal | undefined,
    writeResource: (spec: string, name: string, payload: unknown) => {
      written.push({
        spec,
        name,
        payload: resources[spec].schema.parse(payload),
      });
      return Promise.resolve({ name });
    },
    logger: { warning: (m: string) => warnings.push(m) },
    ...overrides,
  };
  return { ctx, written, warnings };
}

function run(name: string, args: Json, ctx: unknown) {
  const method = (model.methods as unknown as Record<string, {
    arguments: { parse: (a: unknown) => unknown };
    execute: (a: unknown, c: unknown) => Promise<unknown>;
  }>)[name];
  return method.execute(method.arguments.parse(args), ctx);
}

class Refuse {
  constructor(readonly message: string) {}
}
const STALL = Symbol("stall");

type Handler = (command: Json, socket: FakeHa) => unknown;

/** A Home Assistant WebSocket server that lives in the socket object. */
class FakeHa extends EventTarget {
  static handlers: Record<string, Handler> = {};
  static sockets: FakeHa[] = [];
  readonly commands: Json[] = [];
  closed = 0;

  constructor(readonly url: string) {
    super();
    FakeHa.sockets.push(this);
  }

  // Greet when the model listens, not from the constructor: Deno drains the
  // microtask queue while it lazy-loads `setTimeout`, which the model touches
  // before it attaches its listeners.
  override addEventListener(
    ...args: Parameters<EventTarget["addEventListener"]>
  ) {
    super.addEventListener(...args);
    if (args[0] !== "message") return;
    queueMicrotask(() => {
      if (FakeHa.handlers.login) FakeHa.handlers.login({}, this);
      else this.receive({ type: "auth_required" });
    });
  }

  receive(frame: unknown) {
    this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify(frame) }),
    );
  }

  drop() {
    this.dispatchEvent(new Event("close"));
  }

  send(raw: string) {
    const command = JSON.parse(raw);
    queueMicrotask(() => {
      if (command.type === "auth") return this.receive({ type: "auth_ok" });
      this.commands.push(command);
      const handler = FakeHa.handlers[command.type];
      if (!handler) throw new Error(`no handler for ${command.type}`);
      const result = handler(command, this);
      if (result === STALL) return;
      const { id } = command;
      this.receive(
        result instanceof Refuse
          ? {
            id,
            type: "result",
            success: false,
            error: { code: "refused", message: result.message },
          }
          : { id, type: "result", success: true, result },
      );
    });
  }

  close() {
    this.closed++;
  }
}

async function withHa<T>(
  handlers: Record<string, Handler>,
  fn: (sockets: FakeHa[]) => Promise<T>,
): Promise<T> {
  const original = globalThis.WebSocket;
  FakeHa.handlers = handlers;
  FakeHa.sockets = [];
  globalThis.WebSocket = FakeHa as unknown as typeof WebSocket;
  try {
    return await fn(FakeHa.sockets);
  } finally {
    globalThis.WebSocket = original;
  }
}

/** Stub fetch with one reply; returns the requests. */
async function withFetch(
  reply: () => Response,
  fn: () => Promise<unknown>,
): Promise<Request[]> {
  const original = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (input, init) => {
    requests.push(new Request(input as string, init));
    return Promise.resolve(reply());
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = original;
  }
  return requests;
}

const changes = (sockets: FakeHa[]) =>
  sockets.flatMap((s) => s.commands).filter((c) =>
    /\/(create|update)$/.test(String(c.type))
  );

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

const REGISTRY: Record<string, Handler> = {
  "config/area_registry/list": () => [
    { area_id: "living_room", name: "Living Room" },
    { area_id: "kitchen", name: "Kitchen" },
  ],
  "config/device_registry/list": () => [
    { id: "d1", name: "Sensor A", name_by_user: null, area_id: null },
    { id: "d2", name: "Sensor B", name_by_user: "Mine", area_id: "kitchen" },
  ],
  "config/entity_registry/list": () => [
    { entity_id: "sensor.a", name: null, device_id: "d1", platform: "x" },
    { entity_id: "sensor.b", name: "Old", device_id: "d2", platform: "x" },
  ],
};

Deno.test("session: replies that arrive out of order reach their own command; a foreign id is ignored", async () => {
  const { ctx, written } = makeCtx();
  const held: Array<() => void> = [];
  const later = (type: string): Handler => (command, socket) => {
    held.unshift(() =>
      socket.receive({
        id: command.id,
        type: "result",
        success: true,
        result: REGISTRY[type](command, socket),
      })
    );
    if (held.length === 3) {
      socket.receive({ id: 99, type: "result", success: true, result: [] });
      for (const reply of held) reply();
    }
    return STALL;
  };
  await withHa(
    Object.fromEntries(Object.keys(REGISTRY).map((t) => [t, later(t)])),
    () => run("list-registry", {}, ctx),
  );
  const { areas, devices, entities } = written[0].payload as Record<
    string,
    Json[]
  >;
  assertEquals([areas.length, devices.length, entities.length], [2, 2, 2]);
  assertEquals(devices[1].areaName, "Kitchen");
  assertEquals(devices[0].areaName, null);
  assertEquals(entities[0].entityId, "sensor.a");
});

Deno.test({
  name:
    "session: a drop, a stall, a cancel or a malformed frame rejects every pending command at once and closes the socket",
  sanitizeOps: true,
  fn: async () => {
    const ac = new AbortController();
    const endings: Array<[string, Handler, string]> = [
      ["close", (_c, s) => (s.drop(), STALL), "WebSocket closed before result"],
      [
        "error",
        (_c, s) => (s.dispatchEvent(
          new ErrorEvent("error", { message: `boom ${TOKEN}` }),
        ),
          STALL),
        "WS error: boom <redacted>",
      ],
      ["stall", () => STALL, "WebSocket timeout after 0.02s"],
      ["cancel", () => (ac.abort(), STALL), "WebSocket request cancelled"],
      [
        "non-JSON",
        (
          _c,
          s,
        ) => (s.dispatchEvent(new MessageEvent("message", { data: "?" })),
          STALL),
        "WebSocket received a non-JSON frame",
      ],
    ];
    for (const [name, handler, message] of endings) {
      const { ctx, written } = makeCtx({
        globalArgs: {
          ...GLOBAL_ARGS,
          wsTimeoutMs: name === "stall" ? 20 : 60_000,
        },
        signal: name === "cancel" ? ac.signal : undefined,
      });
      await withHa(
        { ...REGISTRY, "config/entity_registry/list": handler },
        async (sockets) => {
          await assertRejects(
            () => run("list-registry", {}, ctx),
            Error,
            message,
          );
          assertEquals(sockets[0].closed, 1, name);
        },
      );
      assertEquals(written.length, 0, name);
    }
  },
});

Deno.test("session: a command sent after the connection ended fails at once, not at its time limit", async () => {
  const { ctx } = makeCtx({ globalArgs: { ...GLOBAL_ARGS, wsTimeoutMs: 50 } });
  await withHa({
    "repairs/list_issues": (c, socket) => {
      socket.receive({
        id: c.id,
        type: "result",
        success: true,
        result: { issues: [{ domain: "demo" }] },
      });
      socket.drop();
      return STALL;
    },
    "frontend/get_translations": () => STALL,
  }, () =>
    assertRejects(
      () => run("list-repairs", {}, ctx),
      Error,
      "WebSocket closed before result",
    ));
});

Deno.test("session: a frame that is valid JSON but no object ends the session instead of throwing in the listener", async () => {
  for (const frame of [null, 1, "text"]) {
    const { ctx } = makeCtx();
    await withHa(
      { "zha/devices": (_c, socket) => (socket.receive(frame), STALL) },
      () =>
        assertRejects(
          () => run("zha-devices", {}, ctx),
          Error,
          "WebSocket received a non-JSON frame",
        ),
    );
  }
});

Deno.test("session: a refused login is reported without the token", async () => {
  const { ctx } = makeCtx();
  await withHa({
    login: (_c, s) =>
      s.receive({ type: "auth_invalid", message: `bad ${TOKEN}` }),
  }, () =>
    assertRejects(
      () => run("zha-devices", {}, ctx),
      Error,
      "Auth invalid: bad <redacted>",
    ));
});

// ---------------------------------------------------------------------------
// Read methods
// ---------------------------------------------------------------------------

Deno.test("list-registry: nameFilter matches device names, entity names and entity ids", async () => {
  const { ctx, written } = makeCtx();
  await withHa(
    REGISTRY,
    () => run("list-registry", { nameFilter: "MINE" }, ctx),
  );
  assertEquals((written[0].payload.devices as Json[]).map((d) => d.id), ["d2"]);
  assertEquals(written[0].payload.entities, []);
  await withHa(
    REGISTRY,
    () => run("list-registry", { nameFilter: "sensor.b" }, ctx),
  );
  assertEquals(
    (written[1].payload.entities as Json[]).map((e) => e.entityId),
    ["sensor.b"],
  );
});

Deno.test("zha-network-info: no key in the reply reaches the resource, wherever it is", async () => {
  const { ctx, written } = makeCtx();
  const KEY = "PLANTED_NETWORK_KEY";
  await withHa({
    "zha/network/settings": () => ({
      radio_type: "deconz",
      device: {
        path: "/dev/ttyACM0",
        baudrate: 38400,
        flow_control: null,
        key: KEY,
      },
      settings: {
        network_info: {
          channel: 15,
          network_key: { key: KEY },
          tc_link_key: { key: KEY },
          metadata: {
            deconz: { version: "0x26780700", key: KEY, nested: { key: KEY } },
          },
        },
        node_info: { version: null, ieee: "00:00" },
      },
    }),
  }, () => run("zha-network-info", {}, ctx));
  const { timestamp: _, ...payload } = written[0].payload;
  assertEquals(payload, {
    radioType: "deconz",
    device: { path: "/dev/ttyACM0", baudrate: 38400 },
    firmwareVersion: "0x26780700",
    metadata: { deconz: { version: "0x26780700" } },
    channel: 15,
  });
});

Deno.test("zha-devices: nwk selects the device and the neighbor entries that mention it, in any notation", async () => {
  const devices = [
    { ieee: "1", nwk: "0x1A2B", name: "Plug", neighbors: [{ nwk: "0x00FF" }] },
    {
      ieee: "2",
      nwk: "0x00ff",
      name: "Bulb",
      user_given_name: "Desk",
      neighbors: [{ nwk: "0x1a2b" }],
    },
    { ieee: "3", nwk: "0x3333", name: "Button" },
  ];
  for (const nwk of ["0x1a2b", "1A2B"]) {
    const { ctx, written } = makeCtx();
    await withHa(
      { "zha/devices": () => devices },
      () => run("zha-devices", { nwk }, ctx),
    );
    const { payload } = written[0];
    assertEquals(payload.totalDevices, 3);
    assertEquals((payload.devices as Json[]).map((d) => d.ieee), ["1"]);
    assertEquals(payload.neighborMentions, [
      { seenBy: "Desk", seenByIeee: "2", neighbor: { nwk: "0x1a2b" } },
    ]);
  }
  const { ctx, written } = makeCtx();
  await withHa(
    { "zha/devices": () => devices },
    () => run("zha-devices", { nwk: "" }, ctx),
  );
  assertEquals(written[0].payload.nwkFilter, null);
  assertEquals(
    (written[0].payload.devices as Json[]).map((d) => d.neighborCount),
    [1, 1, null],
  );
  assertEquals(written[0].payload.neighborMentions, []);
  await assertRejects(async () => {
    await run("zha-devices", { nwk: "plug" }, ctx);
  });
});

Deno.test("list-repairs: resolves titles, hides ignored issues by default and redacts the token", async () => {
  const issue = (over: Json) => ({
    domain: "demo",
    issue_id: "i",
    severity: "warning",
    translation_key: "old",
    translation_placeholders: { name: `X ${TOKEN}` },
    ignored: false,
    ...over,
  });
  const handlers: Record<string, Handler> = {
    "repairs/list_issues": () => ({
      issues: [
        issue({}),
        issue({ ignored: true, severity: "error" }),
        issue({ translation_key: "untranslated" }),
      ],
    }),
    "frontend/get_translations": () => ({
      resources: { "component.demo.issues.old.title": "Update {name} {other}" },
    }),
  };
  const { ctx, written } = makeCtx();
  await withHa(handlers, () => run("list-repairs", {}, ctx));
  const { payload } = written[0];
  assertEquals(payload.totalIssues, 2);
  assertEquals(payload.bySeverity, { warning: 2 });
  assertEquals((payload.issues as Json[]).map((i) => i.title), [
    "Update X <redacted> {other}",
    "untranslated",
  ]);
  assert(!JSON.stringify(payload).includes(TOKEN));
  await withHa(
    handlers,
    () => run("list-repairs", { includeIgnored: true }, ctx),
  );
  assertEquals(written[1].payload.totalIssues, 3);
  // No issues: no translation request (its handler is missing).
  await withHa(
    { "repairs/list_issues": () => ({ issues: [] }) },
    () => run("list-repairs", {}, ctx),
  );
  assertEquals(written[2].payload.totalIssues, 0);
});

Deno.test("get-error-log: folds tracebacks, filters, limits to the newest entries and redacts the token", async () => {
  const log = [
    "orphan line",
    "2026-01-01 00:00:01.000 ERROR (MainThread) [homeassistant.core] first",
    "Traceback:",
    `  token ${TOKEN}`,
    "2026-01-01 00:00:02.000 WARNING (MainThread) [custom.demo] second",
    "2026-01-01 00:00:03.000 ERROR (Thread-1) [custom.demo] third",
  ].join("\n");
  const { ctx, written } = makeCtx();
  const read = (args: Json) =>
    withFetch(() => new Response(log), () => run("get-error-log", args, ctx));
  const [request] = await read({});
  assertEquals(new URL(request.url).pathname, "/api/error_log");
  const all = written[0].payload;
  assertEquals(all.totalEntries, 3);
  assertEquals(all.byLevel, { ERROR: 2, WARNING: 1 });
  assertEquals(all.byLogger, [
    { logger: "custom.demo", count: 2 },
    { logger: "homeassistant.core", count: 1 },
  ]);
  assertEquals(
    (all.entries as Json[])[0].message,
    "first\nTraceback:\n  token <redacted>",
  );
  await read({ level: "ERROR", filter: "DEMO" });
  assertEquals(written[1].payload.matchedEntries, 1);
  await read({ limit: 1 });
  assertEquals(
    (written[2].payload.entries as Json[]).map((e) => e.message),
    ["third"],
  );
  assertEquals(written[2].payload.matchedEntries, 3);
  for (const bad of [{ limit: 0 }, { level: "WARN" }]) {
    await assertRejects(async () => {
      await run("get-error-log", bad, ctx);
    });
  }
  await withFetch(() => new Response(""), () => run("get-error-log", {}, ctx));
  assertEquals(written[3].payload.firstTimestamp, null);
});

Deno.test("render-template: stores the text reply redacted; a timeout claims no side effect", async () => {
  const { ctx, written } = makeCtx();
  const [request] = await withFetch(
    () => new Response(`[1] ${TOKEN}`),
    () => run("render-template", { template: `{{ ${TOKEN} }}` }, ctx),
  );
  assertEquals(request.method, "POST");
  assertEquals(await request.json(), { template: `{{ ${TOKEN} }}` });
  assertEquals(written[0].payload.template, "{{ <redacted> }}");
  assertEquals(written[0].payload.rendered, "[1] <redacted>");

  const original = globalThis.fetch;
  globalThis.fetch = (_input, init) =>
    new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("stop")));
    });
  try {
    const e = await assertRejects(
      () =>
        run("render-template", { template: "x" }, {
          ...ctx,
          globalArgs: { ...GLOBAL_ARGS, httpTimeoutMs: 20 },
        }),
      Error,
    );
    assert(e.message.endsWith("(limit: httpTimeoutMs=20)"), e.message);
  } finally {
    globalThis.fetch = original;
  }
});

Deno.test("REST replies: the token is removed before anything is stored", async () => {
  const { ctx, written } = makeCtx();
  await withFetch(
    () =>
      Response.json([{
        entity_id: "sensor.x",
        state: TOKEN,
        attributes: { note: `a ${TOKEN}` },
      }]),
    () => run("list-entities", {}, ctx),
  );
  const [entity] = written[0].payload.entities as Json[];
  assertEquals(entity.state, "<redacted>");
  assertEquals(entity.attributes, { note: "a <redacted>" });
});

Deno.test("call-service and update-automation: send the token a caller passed in, but store it redacted", async () => {
  const { ctx, written } = makeCtx();
  const secret = { auth: `Bearer ${TOKEN}` };
  const requests = await withFetch(() => Response.json([]), async () => {
    await run(
      "call-service",
      { domain: "rest_command", service: "x", data: secret },
      ctx,
    );
    await run("update-automation", { automationId: "1", config: secret }, ctx);
    await run("call-service", { domain: "light", service: "turn_on" }, ctx);
  });
  for (const request of requests.slice(0, 2)) {
    assertEquals(await request.json(), secret);
  }
  assert(!JSON.stringify(written).includes(TOKEN));
  assertEquals(written[0].payload.data, { auth: "Bearer <redacted>" });
  assertEquals(written[2].payload.data, undefined);
});

Deno.test("update-automation: refuses a config that get-automation-config redacted", async () => {
  const { ctx, written } = makeCtx();
  const requests = await withFetch(
    () => Response.json({ headers: { auth: `Bearer ${TOKEN}` } }),
    async () => {
      await run("get-automation-config", { automationId: "1" }, ctx);
      const config = written[0].payload.data;
      await assertRejects(
        () => run("update-automation", { automationId: "1", config }, ctx),
        Error,
        "restore the real value",
      );
    },
  );
  assertEquals(requests.map((r) => r.method), ["GET"]);
});

// ---------------------------------------------------------------------------
// Change methods
// ---------------------------------------------------------------------------

const ok: Handler = () => ({});
const createArea: Handler = (c) => ({ area_id: "new", name: c.name });

Deno.test("assign-rooms: creates a missing Area, keeps the device name when omitted and is idempotent", async () => {
  const { ctx, written } = makeCtx();
  await withHa({
    ...REGISTRY,
    "config/area_registry/create": createArea,
    "config/device_registry/update": ok,
  }, async (sockets) => {
    await run("assign-rooms", {
      mappings: [
        { match: "sensor a", room: "Office" },
        { match: "SENSOR A", room: "office" },
        { deviceId: "d2", room: "LivingRoom", name: "Radiator" },
        { deviceId: "d2", room: "Living Room" },
      ],
    }, ctx);
    assertEquals(changes(sockets).map(({ id: _, ...c }) => c), [
      { type: "config/area_registry/create", name: "Office" },
      {
        type: "config/device_registry/update",
        device_id: "d1",
        area_id: "new",
      },
      {
        type: "config/device_registry/update",
        device_id: "d2",
        area_id: "living_room",
        name_by_user: "Radiator",
      },
    ]);
  });
  const { payload } = written[0];
  assertEquals(payload.areasCreated, ["Office"]);
  assertEquals((payload.results as Json[]).map((r) => r.action), [
    "updated",
    "unchanged",
    "updated",
    "unchanged",
  ]);
  assertEquals((payload.results as Json[])[0].nameByUser, undefined);
  assertEquals((payload.results as Json[])[3].nameByUser, "Radiator");
});

Deno.test("assign-rooms: no match, an ambiguous match and a dry run change nothing — no Area is created", async () => {
  const { ctx, written, warnings } = makeCtx();
  await withHa(REGISTRY, async (sockets) => {
    await run("assign-rooms", {
      mappings: [
        { match: "nothing", room: "Typo" },
        { match: "sensor", room: "Typo" },
      ],
    }, ctx);
    await run("assign-rooms", {
      mappings: [{ match: "Sensor A", room: "Office" }],
      dryRun: true,
    }, ctx);
    assertEquals(changes(sockets), []);
  });
  const actions = written.map((w) =>
    (w.payload.results as Json[]).map((r) => r.action)
  );
  assertEquals(actions, [["skip", "skip"], ["would-update"]]);
  assertEquals(warnings.length, 2);
  assert(warnings[1].includes("ambiguous: 2 devices matched (Sensor A; Mine)"));
});

Deno.test("assign-rooms: a refused change does not stop the others; the report is written and the method fails with the count", async () => {
  const { ctx, written, warnings } = makeCtx();
  await withHa({
    ...REGISTRY,
    "config/area_registry/create": () => new Refuse("name in use"),
    "config/device_registry/update": ok,
  }, () =>
    assertRejects(
      () =>
        run("assign-rooms", {
          mappings: [
            { deviceId: "d1", room: "Office" },
            { deviceId: "d2", room: "Living Room" },
          ],
        }, ctx),
      Error,
      "Home Assistant rejected changes to 1 of 2 items, see the 'assign-report' report",
    ));
  const [refused, applied] = written[0].payload.results as Json[];
  assertEquals(refused.action, "error");
  assert(String(refused.note).startsWith("creating the Area: WS error:"));
  assertEquals(applied.action, "updated");
  assertEquals(written[0].payload.notAttempted, 0);
  assertEquals(warnings.length, 1);
});

const RENAMES = {
  renames: [
    { entityId: "sensor.a", name: "A" },
    { entityId: "sensor.b", name: "B" },
    { entityId: "sensor.b", name: "C" },
  ],
};

Deno.test("rename-entities: renames, clears, skips unknown entities and leaves correct names alone", async () => {
  const { ctx, written } = makeCtx();
  await withHa(
    { ...REGISTRY, "config/entity_registry/update": ok },
    async (sockets) => {
      const renames = [
        { entityId: "sensor.a", name: "" },
        { entityId: "sensor.b", name: "" },
        { entityId: "sensor.b", name: "" },
        { entityId: "sensor.missing", name: "X" },
      ];
      await run("rename-entities", { renames, dryRun: true }, ctx);
      assertEquals(changes(sockets), []);
      await run("rename-entities", { renames }, ctx);
      assertEquals(changes(sockets).map((c) => [c.entity_id, c.name]), [
        ["sensor.b", null],
      ]);
    },
  );
  const actions = written.map((w) =>
    (w.payload.results as Json[]).map((r) => r.action)
  );
  assertEquals(actions, [
    ["unchanged", "would-rename", "would-rename", "skip"],
    ["unchanged", "renamed", "unchanged", "skip"],
  ]);
});

Deno.test("rename-entities: a drop or a cancel mid-way writes the partial report, then fails with the session error", async () => {
  for (const ending of ["drop", "cancel"]) {
    const ac = new AbortController();
    const { ctx, written } = makeCtx({ signal: ac.signal });
    let calls = 0;
    await withHa({
      ...REGISTRY,
      "config/entity_registry/update": (_c, socket) => {
        if (++calls === 1) return {};
        if (ending === "drop") socket.drop();
        else ac.abort();
        return STALL;
      },
    }, () =>
      assertRejects(
        () => run("rename-entities", RENAMES, ctx),
        Error,
        `${
          ending === "drop"
            ? "WebSocket closed before result"
            : "WebSocket request cancelled"
        }; 1 of 3 items not attempted, see the 'rename-report' report`,
      ));
    const { payload } = written[0];
    assertEquals(
      (payload.results as Json[]).map((r) => r.action),
      ["renamed", "unknown"],
    );
    assertEquals(payload.notAttempted, 1);
    assertEquals(calls, 2);
  }
});

Deno.test("rename-entities: a connection that dies between two changes leaves the next one not attempted, not unknown", async () => {
  const { ctx, written } = makeCtx();
  await withHa(
    {
      ...REGISTRY,
      "config/entity_registry/update": (c, socket) => {
        socket.receive({ id: c.id, type: "result", success: true, result: {} });
        socket.drop();
        return STALL;
      },
    },
    () =>
      assertRejects(
        () => run("rename-entities", RENAMES, ctx),
        Error,
        "2 of 3",
      ),
  );
  assertEquals(
    (written[0].payload.results as Json[]).map((r) => r.action),
    ["renamed"],
  );
});

Deno.test("change methods: a report that cannot be written does not hide the first error", async () => {
  const { ctx, warnings } = makeCtx({
    writeResource: () => Promise.reject(new Error(`disk ${TOKEN}`)),
  });
  await withHa({
    ...REGISTRY,
    "config/entity_registry/update": () => new Refuse("no"),
  }, async () => {
    await assertRejects(
      () => run("rename-entities", RENAMES, ctx),
      Error,
      "Home Assistant rejected changes to 3 of 3 items",
    );
    assert(warnings.at(-1)!.includes("disk <redacted>"));
    // With nothing else wrong, the write error is the error.
    await assertRejects(
      () => run("rename-entities", { ...RENAMES, dryRun: true }, ctx),
      Error,
      "disk",
    );
  });
});

/** Scripts a successful reply without a result. */
class Null {}

/** Config entries whose state after an update is scripted. */
function pollingHandlers(
  after: Json | Refuse | Null | typeof STALL,
  update: Handler = () => ({ require_restart: false }),
): Record<string, Handler> {
  let updated = false;
  return {
    "config_entries/get": () => {
      if (updated && after instanceof Null) return null;
      if (updated && !("state" in Object(after))) return after;
      return [
        {
          entry_id: "e1",
          domain: "demo",
          title: "One",
          state: "loaded",
          pref_disable_polling: false,
          ...(updated ? after as Json : {}),
        },
        {
          entry_id: "e2",
          domain: "demo",
          title: "Two",
          state: "loaded",
          pref_disable_polling: true,
        },
        { entry_id: "e3", domain: "other", title: "Three", state: "loaded" },
      ];
    },
    "config_entries/update": (c, s) => {
      updated = true;
      return update(c, s);
    },
  };
}

const POLLING = { domain: "demo", disablePolling: true };

Deno.test("set-integration-polling: updates only entries that differ, without a REST reload, and reports the state read back", async () => {
  const { ctx, written, warnings } = makeCtx();
  const requests = await withFetch(
    () => new Response("{}"),
    () =>
      withHa(pollingHandlers({ state: "setup_error" }), async (sockets) => {
        await run("set-integration-polling", { ...POLLING, dryRun: true }, ctx);
        assertEquals(changes(sockets), []);
        await run("set-integration-polling", POLLING, ctx);
        assertEquals(changes(sockets).map((c) => c.entry_id), ["e1"]);
      }),
  );
  assertEquals(requests.length, 0);
  assertEquals(written[0].payload.changedCount, 0);
  assertEquals(
    (written[0].payload.entries as Json[]).map((e) => e.action),
    ["would-update", "unchanged"],
  );
  assertEquals(written[1].name, "polling-demo");
  assertEquals(written[1].payload.changedCount, 1);
  const [one] = written[1].payload.entries as Json[];
  assertEquals([one.action, one.state], ["updated", "setup_error"]);
  assertEquals(one.requireRestart, false);
  assertEquals(warnings.length, 1);
});

Deno.test("set-integration-polling: a failed state read keeps the applied change and stores a null state", async () => {
  const refused = makeCtx();
  await withHa(
    pollingHandlers(new Refuse("no")),
    () => run("set-integration-polling", POLLING, refused.ctx),
  );
  const stalled = makeCtx({
    globalArgs: { ...GLOBAL_ARGS, wsTimeoutMs: 20 },
  });
  await withHa(pollingHandlers(STALL), () =>
    assertRejects(
      () => run("set-integration-polling", POLLING, stalled.ctx),
      Error,
      "every change was sent (0 rejected) but the result could not be checked",
    ));
  const empty = makeCtx();
  await withHa(
    pollingHandlers(new Null()),
    () => run("set-integration-polling", POLLING, empty.ctx),
  );
  for (const { written } of [refused, stalled, empty]) {
    const [one] = written[0].payload.entries as Json[];
    assertEquals([one.action, one.state], ["updated", null]);
  }
});

Deno.test("set-integration-polling: an error reply counts as updated only when the setting was saved", async () => {
  const saved = makeCtx();
  await withHa(
    pollingHandlers(
      { state: "setup_error", pref_disable_polling: true },
      () => new Refuse("reload failed"),
    ),
    () => run("set-integration-polling", POLLING, saved.ctx),
  );
  const [one] = saved.written[0].payload.entries as Json[];
  assertEquals([one.action, one.state], ["updated", "setup_error"]);
  assert(String(one.note).includes("reload failed"));
  assert(!saved.warnings.join().includes("One"), "titles stay out of the log");

  const refused = makeCtx();
  await withHa(
    pollingHandlers({ state: "loaded" }, () => new Refuse("no")),
    () =>
      assertRejects(
        () => run("set-integration-polling", POLLING, refused.ctx),
        Error,
        "rejected changes to 1 of 2 items",
      ),
  );
  assertEquals(
    (refused.written[0].payload.entries as Json[])[0].action,
    "error",
  );
});

Deno.test("set-integration-polling: a connection lost during the update reports unknown and no stale state", async () => {
  const { ctx, written } = makeCtx();
  await withHa(
    pollingHandlers({ state: "loaded" }, (_c, s) => (s.drop(), STALL)),
    () =>
      assertRejects(() => run("set-integration-polling", POLLING, ctx), Error),
  );
  const { payload } = written[0];
  const [one] = payload.entries as Json[];
  assertEquals([one.action, one.state], ["unknown", null]);
  assertEquals([payload.matchedCount, payload.changedCount], [2, 0]);
});

Deno.test("set-integration-polling: an unknown domain names the known ones", async () => {
  const { ctx } = makeCtx();
  await withHa(pollingHandlers({ state: "loaded" }), () =>
    assertRejects(
      () => run("set-integration-polling", { ...POLLING, domain: "x" }, ctx),
      Error,
      "Known domains: demo, other",
    ));
});

// ---------------------------------------------------------------------------
// Published text
// ---------------------------------------------------------------------------

/** Generic shapes only: listing real household values here would publish them. */
const PRIVATE_SHAPES: Record<string, RegExp> = {
  "private address":
    /\b(10\.\d{1,3}|172\.(1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/g,
  "device serial": /\b[A-Z]{2}\d{8,}\b/g,
  "MAC or IEEE address": /\b([0-9a-f]{2}:){5,7}[0-9a-f]{2}\b/gi,
  "host name":
    /\bhttps?:\/\/(?!203\.0\.113\.|www\.home-assistant\.io|github\.com|\$\{)[\w.-]+/g,
};

const privateValues = (text: string) =>
  Object.entries(PRIVATE_SHAPES).flatMap(([name, shape]) =>
    (text.match(shape) ?? []).map((value) => `${name}: ${value}`)
  );

Deno.test("published text holds no serial, private address or host name", () => {
  for (const text of [source, readme, changelog, manifest]) {
    assertEquals(privateValues(text), []);
  }
  // The scan must be able to fail.
  for (
    const planted of [
      "192.168.1.20",
      "AB1234567890",
      "00:11:22:33:44:55:66:77",
      "http://nas.home.lan",
    ]
  ) assertEquals(privateValues(`x ${planted} x`).length, 1, planted);
});
