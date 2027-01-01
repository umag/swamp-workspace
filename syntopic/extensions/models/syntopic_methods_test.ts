/** Methods: a study from first source to report, through the real schemas. */
import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import { claim, makeCtx, studyAt } from "../../fixtures/ctx.ts";

Deno.test("status walks the stages in order", async () => {
  const empty = makeCtx();
  await empty.run("status");
  assertEquals(empty.store.get("status").stage, "sources");
  for (const stage of ["claims", "issues", "synthesis", "complete"] as const) {
    const t = await studyAt(stage);
    await t.run("status");
    assertEquals(t.store.get("status").stage, stage);
    assertEquals(t.store.get("status").problems, []);
  }
});

Deno.test("recordClaims stores the page of a verified quote", async () => {
  const t = await studyAt("issues");
  const [tea, coffee] = t.store.get("claims").claims;
  assertEquals([tea.page, tea.offset], [2, 9]);
  assertEquals([coffee.page, coffee.offset], [null, 0]);
});

Deno.test("a role change keeps the text; rejected sources leave the matrix", async () => {
  const t = await studyAt("claims");
  const before = t.store.get("sources").sources[0];
  await t.run("addSources", {
    sources: [{ id: "tea", role: "rejected", note: "off topic" }],
  });
  const after = t.store.get("sources").sources[0];
  assertEquals(after, { ...before, role: "rejected", note: "off topic" });
  await t.run("status");
  assertEquals(t.store.get("status").stage, "sources");
});

Deno.test("search and read return passages with offsets", async () => {
  const t = await studyAt("claims");
  await t.run("search", { query: "calm" });
  assertEquals(t.store.get("passages").passages.length, 1);
  assertEquals(t.store.get("passages").passages[0].sourceId, "tea");
  await t.run("read", { sourceId: "tea", offset: 9, length: 9 });
  assertEquals(t.store.get("passages").passages[0].text, "Tea keeps");
  assertEquals(t.store.get("passages").passages[0].page, 2);
});

Deno.test("a silence fills a cell until a claim overrules it", async () => {
  const t = await studyAt("claims");
  const silence = { sourceId: "tea", questionId: "effect", queries: ["wake"] };
  await t.run("recordClaims", { silences: [silence] });
  await t.run("status");
  assertEquals(t.store.get("status").missingCells, [
    { sourceId: "coffee", questionId: "effect" },
  ]);
  await t.run("recordClaims", { claims: [claim()] });
  assertEquals(t.store.get("claims").silences, []);
});

Deno.test("setFramework keeps the list that is not given", async () => {
  const t = await studyAt("claims");
  await t.run("setFramework", { questions: [{ id: "new", text: "New?" }] });
  assertEquals(t.store.get("framework").terms.length, 1);
  assertEquals(t.store.get("framework").questions[0].id, "new");
});

Deno.test("render marks a draft, and gives the finished report in Russian", async () => {
  const draft = await studyAt("issues");
  await draft.run("render");
  assertStringIncludes(draft.store.get("report").markdown, "> Draft:");
  assertEquals(draft.store.get("report").complete, false);

  const t = await studyAt("complete");
  await t.run("render", { lang: "ru" });
  const { markdown, complete } = t.store.get("report");
  assertEquals(complete, true);
  assertStringIncludes(markdown, "## Выводы");
  assertStringIncludes(markdown, "(разногласие, условия)");
  assertStringIncludes(
    markdown,
    "«Tea keeps people calm for hours.» (Lu Yu, с. 2)",
  );
});

Deno.test("addSources loads files and explains what it cannot load", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/a.md`, "Some text");
    const t = makeCtx();
    const add = (path: string) =>
      t.run("addSources", {
        sources: [{ id: "a", title: "A", author: "A", path }],
      });
    await add(`${dir}/a.md`);
    assertEquals(t.store.get("source-a").text, "Some text");
    await assertRejects(() => add("a.md"), Error, "not absolute");
    await assertRejects(() => add(`${dir}/a.mobi`), Error, "unsupported");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
