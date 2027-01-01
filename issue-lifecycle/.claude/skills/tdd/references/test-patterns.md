# Deno Test Patterns

## Basic Test

```typescript
import { assertEquals, assertRejects, assertThrows } from "@std/assert";

Deno.test("add returns sum of two numbers", () => {
  assertEquals(add(2, 3), 5);
});
```

## Async Test

```typescript
Deno.test("fetchUser returns user data", async () => {
  const user = await fetchUser("abc-123");
  assertEquals(user.name, "Alice");
});
```

## Sub-tests with t.step()

```typescript
Deno.test("Order lifecycle", async (t) => {
  const order = Order.create(createOrderId("test-1"));

  await t.step("starts in draft status", () => {
    assertEquals(order.status, "draft");
  });

  await t.step("allows adding items when draft", () => {
    order.addItem(sampleItem);
    assertEquals(order.items.length, 1);
  });

  await t.step("can be submitted with items", () => {
    order.submit();
    assertEquals(order.status, "submitted");
  });
});
```

## Asserting Throws

```typescript
// Sync
Deno.test("Money.create throws on negative amount", () => {
  assertThrows(
    () => Money.create(-1, "USD"),
    Error,
    "Amount cannot be negative",
  );
});

// Async
Deno.test("fetchUser rejects when not found", async () => {
  await assertRejects(
    () => fetchUser("nonexistent"),
    Error,
    "User not found",
  );
});
```

## Regex Assertions

```typescript
import { assertMatch } from "@std/assert";

Deno.test("error message includes resource ID", () => {
  assertMatch(errorMsg, /resource-\d+/);
});
```

## Timeout Testing with AbortController

```typescript
Deno.test("operation respects abort signal", async () => {
  const controller = new AbortController();
  const promise = longRunningOp({ signal: controller.signal });
  controller.abort();
  await assertRejects(() => promise, DOMException, "aborted");
});
```

## FakeTime for Time-Dependent Tests

```typescript
import { FakeTime } from "@std/testing/time";

Deno.test("cache expires after TTL", () => {
  using time = new FakeTime();
  const cache = new Cache({ ttl: 60_000 });
  cache.set("key", "value");

  time.tick(59_000);
  assertEquals(cache.get("key"), "value");

  time.tick(2_000);
  assertEquals(cache.get("key"), undefined);
});
```

## Test Filtering

```bash
# Run only tests matching a pattern
deno test --filter "Order"

# Run a specific test file
deno test extensions/models/my_model/my_model.test.ts
```

## Test Permissions

```typescript
Deno.test({
  name: "reads config from filesystem",
  permissions: { read: ["."] },
  fn: async () => {
    const config = await readConfig("./config.json");
    assertEquals(config.version, "1.0");
  },
});
```

## Asserting Logs

Using swamp's `createModelTestContext`:

```typescript
Deno.test("method logs progress", async () => {
  const { context, getLogsByLevel } = createModelTestContext();
  await model.methods.sync.execute({}, context);

  const infoLogs = getLogsByLevel("info");
  assertEquals(infoLogs.length >= 2, true); // entry + completion
  assertMatch(infoLogs[0].message, /syncing/i);
});
```

## Asserting Events

```typescript
Deno.test("method emits domain events", async () => {
  const { context, getEvents } = createModelTestContext();
  await model.methods.create.execute({}, context);

  const events = getEvents();
  assertEquals(events[0].type, "resourceCreated");
});
```

## Inspection Helpers

```typescript
const {
  context, // MethodContext to pass to execute()
  getWrittenResources, // Array<{ specName, name, data, handle }>
  getWrittenFiles, // Array<{ specName, name, content, handle }>
  getLogs, // Array<{ level, message, args }>
  getLogsByLevel, // (level) => filtered logs
  getEvents, // Array<{ type, ...fields }>
} = createModelTestContext();
```

## Injectable Client Pattern

Accept an optional client parameter so tests can inject a stub:

```typescript
// In the model
execute: (async (args, context) => {
  const s3 = args._s3Client ??
    new S3Client({ region: context.globalArgs.region });
  await s3.send(new CreateBucketCommand({ Bucket: context.globalArgs.bucket }));
});

// In the test
const mockS3 = { send: () => Promise.resolve({}) };
const { context } = createModelTestContext({
  globalArgs: { region: "us-east-1", bucket: "my-bucket" },
});
await model.methods.create.execute({ _s3Client: mockS3 }, context);
```

## Alternative: Extract Testable Functions

Extract business logic into separate functions with explicit dependencies:

```typescript
// extensions/models/_lib/vpc_ops.ts
export async function createVpc(
  client: { send: (cmd: unknown) => Promise<unknown> },
  cidr: string,
) {
  const result = await client.send({ CidrBlock: cidr });
  return { vpcId: result.Vpc.VpcId, cidr, status: "available" };
}

// Test directly — no createModelTestContext needed
const mockClient = {
  send: () => Promise.resolve({ Vpc: { VpcId: "vpc-123" } }),
};
const result = await createVpc(mockClient, "10.0.0.0/16");
assertEquals(result.vpcId, "vpc-123");
```
