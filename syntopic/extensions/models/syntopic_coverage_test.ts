/** Coverage: guards that protect a finished study from later changes. */
import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import {
  claim,
  coffeeClaim,
  conclusion,
  makeCtx,
  studyAt,
} from "../../fixtures/ctx.ts";

Deno.test("replacing a source text exposes quotes that are gone", async () => {
  const t = await studyAt("complete");
  await t.run("addSources", {
    sources: [{ id: "tea", text: "A different edition." }],
  });
  await t.run("status");
  const { stage, problems } = t.store.get("status");
  assertEquals(stage, "synthesis");
  assertEquals(problems, [
    "claim tea-calm: quote is no longer in its source",
  ]);
});

Deno.test("retracting a claim exposes what cited it", async () => {
  const t = await studyAt("complete");
  await t.run("recordClaims", {
    retract: ["tea-calm"],
    silences: [{ sourceId: "tea", questionId: "effect", queries: ["calm"] }],
  });
  await t.run("status");
  assertEquals(t.store.get("status").problems, [
    "issue speed: unknown claim tea-calm",
    "conclusion depends: unknown claim tea-calm",
  ]);
});

Deno.test("rejecting a source exposes claims that still use it", async () => {
  const t = await studyAt("complete");
  await t.run("addSources", { sources: [{ id: "tea", role: "rejected" }] });
  await t.run("status");
  assertEquals(t.store.get("status").problems, [
    "claim tea-calm: source tea is rejected",
  ]);
});

Deno.test("status warns about single-source conclusions and misfits", async () => {
  const t = await studyAt("synthesis");
  await t.run("recordClaims", {
    claims: [claim({
      id: "misfit",
      questionId: null,
      quote: "It suits long work.",
    })],
  });
  await t.run("recordSynthesis", {
    conclusions: [conclusion({ supports: ["tea-calm", "misfit"] })],
  });
  await t.run("status");
  assertEquals(t.store.get("status").warnings, [
    "1 claim(s) fit no question; consider a new one: misfit",
    "conclusion depends rests on one source: tea",
  ]);
});

Deno.test("a question nobody answers does not block the study", async () => {
  const t = await studyAt("claims");
  await t.run("recordClaims", {
    silences: ["tea", "coffee"].map((sourceId) => ({
      sourceId,
      questionId: "effect",
      queries: ["price"],
    })),
  });
  await t.run("status");
  assertEquals(t.store.get("status").stage, "synthesis");
  assertEquals(t.store.get("status").warnings, [
    "no source answers question effect",
  ]);
});

Deno.test("bad source input is refused before anything is written", async () => {
  const t = makeCtx();
  const base = { id: "a", title: "A", author: "A" };
  const cases: [Record<string, unknown>[], string][] = [
    [[base], "needs path or text"],
    [[{ ...base, text: " \f " }], "no text"],
    [[{ id: "a", text: "x" }], "title"],
    [[{ ...base, text: "x", path: "/x.txt" }], "not both"],
    [[{ ...base, text: "x" }, { ...base, text: "y" }], "listed twice"],
  ];
  for (const [sources, message] of cases) {
    await assertRejects(
      () => t.run("addSources", { sources }),
      Error,
      message,
    );
  }
  assertEquals(t.store.size, 0);
});

Deno.test("read refuses an offset past the end", async () => {
  const t = await studyAt("claims");
  await assertRejects(
    () => t.run("read", { sourceId: "coffee", offset: 9999 }),
    Error,
    "past the end",
  );
});

Deno.test("re-recording a claim updates it without a duplicate", async () => {
  const t = await studyAt("issues");
  await t.run("recordClaims", {
    claims: [{ ...coffeeClaim, scope: "mornings" }],
  });
  const claims = t.store.get("claims").claims;
  assertEquals(claims.length, 2);
  assertEquals(claims[1].scope, "mornings");
});
