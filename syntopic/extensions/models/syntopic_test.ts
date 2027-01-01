/** Contract: pure functions against fixed inputs. */
import { assertEquals } from "jsr:@std/assert@1";
import {
  issueProblems,
  locate,
  pageAt,
  searchPassages,
  squash,
  upsert,
} from "./syntopic.ts";

Deno.test("locate survives PDF line breaks, hyphenation and typography", () => {
  const text = "Intro. The “repli-\ncated log” is the ﬁrst\n  step.";
  const at = locate(squash(text), '"replicated log" is the first step');
  assertEquals(at, text.indexOf("“"));
});

Deno.test("locate rejects altered, elided and very short quotes", () => {
  const source = squash("The leader handles all client requests in order.");
  assertEquals(locate(source, "The leader handles most client requests"), null);
  assertEquals(locate(source, "The leader … requests in order"), null);
  assertEquals(locate(source, "The leader"), null);
});

Deno.test("locate maps offsets past characters that expand or are astral", () => {
  const text = "😀 ﬃ … then the quoted sentence follows";
  assertEquals(
    locate(squash(text), "the quoted sentence"),
    text.indexOf("the quoted"),
  );
});

Deno.test("pageAt counts form feeds, and is null without them", () => {
  assertEquals(pageAt("a\fb\fc", 0), 1);
  assertEquals(pageAt("a\fb\fc", 4), 3);
  assertEquals(pageAt("abc", 2), null);
});

Deno.test("search ranks the rare word first and matches Cyrillic prefixes", () => {
  const texts = [
    { id: "a", text: "common common common" },
    { id: "b", text: "common репликация" },
    { id: "c", text: "common" },
  ];
  assertEquals(searchPassages(texts, "common реплика", 5)[0].sourceId, "b");
  assertEquals(searchPassages(texts, "absent", 5), []);
});

Deno.test("upsert replaces in place and appends new items", () => {
  const old = [{ id: "a", v: 1 }, { id: "b", v: 1 }];
  assertEquals(
    upsert(old, [{ id: "a", v: 2 }, { id: "c", v: 1 }], (x) => x.id),
    [{ id: "a", v: 2 }, { id: "b", v: 1 }, { id: "c", v: 1 }],
  );
});

Deno.test("consensus needs two different sources", () => {
  const claims = ["x", "y"].map((id) => ({
    id,
    sourceId: "one",
    questionId: "q",
    position: "p",
    scope: "s",
    basis: "explicit" as const,
    quote: "q",
    offset: 0,
    page: null,
  }));
  const problems = issueProblems(
    [{
      id: "i",
      questionId: "q",
      type: "consensus",
      statement: "s",
      explanation: "e",
      sides: [{ label: "all", claimIds: ["x", "y"] }],
    }],
    claims,
    ["q"],
  );
  assertEquals(problems, ["issue i: consensus needs claims from two sources"]);
});
