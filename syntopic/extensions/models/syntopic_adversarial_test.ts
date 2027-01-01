/** Adversarial: invented quotes, broken references, hostile text. */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  claim,
  coffeeClaim,
  conclusion,
  issue,
  makeCtx,
  studyAt,
} from "../../fixtures/ctx.ts";

Deno.test("an invented quote is rejected while valid claims are kept", async () => {
  const t = await studyAt("claims");
  await t.run("recordClaims", {
    claims: [claim({ quote: "Tea cures every illness." }), coffeeClaim],
  });
  assertEquals(t.store.get("intake"), {
    accepted: ["coffee-fast"],
    rejected: [{
      id: "tea-calm",
      reason: "quote is not verbatim in the source",
    }],
  });
});

Deno.test("a quote from another source does not verify", async () => {
  const t = await studyAt("claims");
  await assertRejects(
    () => t.run("recordClaims", { claims: [claim({ sourceId: "coffee" })] }),
    Error,
    "not verbatim",
  );
});

Deno.test("one id for two claims is refused, not silently merged", async () => {
  const t = await studyAt("claims");
  await assertRejects(
    () => t.run("recordClaims", { claims: [claim(), claim()] }),
    Error,
    "used twice",
  );
});

Deno.test("issues refuse unknown claims, one side and no cause", async () => {
  const t = await studyAt("issues");
  const bad = issue({
    cause: undefined,
    sides: [{ label: "x", claimIds: ["ghost"] }],
  });
  const err = await assertRejects(() =>
    t.run("recordIssues", { issues: [bad] })
  );
  for (const part of ["unknown claim ghost", "two sides", "needs a cause"]) {
    assertStringIncludes((err as Error).message, part);
  }
});

Deno.test("a conclusion without a search for the contrary is refused", async () => {
  const t = await studyAt("synthesis");
  await assertRejects(
    () =>
      t.run("recordSynthesis", {
        conclusions: [conclusion({ skepticQueries: [] })],
      }),
    Error,
    "cite a claim against it",
  );
});

Deno.test("ids cannot leave the data namespace", async () => {
  const t = makeCtx();
  await assertRejects(() =>
    t.run("addSources", {
      sources: [{ id: "../x", title: "X", author: "X", text: "x" }],
    })
  );
});

Deno.test("pipes and newlines in a position do not break the matrix", async () => {
  const t = await studyAt("claims");
  await t.run("recordClaims", {
    claims: [claim({ position: "a | b\n| c" }), coffeeClaim],
  });
  await t.run("render");
  const row = t.store.get("report").markdown.split("\n")
    .find((l: string) => l.startsWith("| How does"));
  assert(row.includes("a \\| b \\| c"));
  assertEquals(row.match(/(?<!\\)\|/g).length, 4);
});
