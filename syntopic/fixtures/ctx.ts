// Shared in-memory swamp context and a small complete study for the tests.
import { model } from "../extensions/models/syntopic.ts";

// deno-lint-ignore no-explicit-any
type Any = any;

/** Context whose writes are validated against the model's own schemas. */
export function makeCtx(question = "Is tea better than coffee?") {
  const store = new Map<string, Any>();
  const ctx: Any = {
    globalArgs: { question },
    readResource: (name: string) =>
      Promise.resolve(
        store.has(name) ? JSON.parse(JSON.stringify(store.get(name))) : null,
      ),
    writeResource: (spec: string, name: string, data: unknown) => {
      const schema = (model.resources as Any)[spec].schema;
      store.set(name, schema.parse(JSON.parse(JSON.stringify(data))));
      return Promise.resolve({ name });
    },
  };
  /** Parse arguments as swamp does, then run the method. */
  const run = async (method: string, args: unknown = {}) => {
    const m = (model.methods as Any)[method];
    return await m.execute(m.arguments.parse(args), ctx);
  };
  return { ctx, store, run };
}

export const TEXTS = {
  tea: "Preface.\fTea keeps people calm for hours. It suits long work.",
  coffee: "Coffee wakes people faster than tea does. Nothing else matters.",
};

export const claim = (over: Record<string, unknown> = {}) => ({
  id: "tea-calm",
  sourceId: "tea",
  questionId: "effect",
  position: "Tea gives steady attention",
  scope: "long work",
  basis: "explicit",
  quote: "Tea keeps people calm for hours.",
  ...over,
});

export const coffeeClaim = claim({
  id: "coffee-fast",
  sourceId: "coffee",
  position: "Coffee acts faster",
  scope: "waking up",
  quote: "Coffee wakes people faster than tea does.",
});

export const issue = (over: Record<string, unknown> = {}) => ({
  id: "speed",
  questionId: "effect",
  type: "disagreement",
  cause: "scope",
  statement: "Which drink helps more",
  explanation: "They measure different tasks",
  sides: [
    { label: "Tea", claimIds: ["tea-calm"] },
    { label: "Coffee", claimIds: ["coffee-fast"] },
  ],
  ...over,
});

export const conclusion = (over: Record<string, unknown> = {}) => ({
  id: "depends",
  text: "The better drink depends on the task",
  supports: ["tea-calm", "coffee-fast"],
  skepticQueries: ["same effect"],
  limits: "Two sources only",
  ...over,
});

/** A study advanced to the named stage. */
export async function studyAt(
  stage: "claims" | "issues" | "synthesis" | "complete",
) {
  const t = makeCtx();
  await t.run("addSources", {
    sources: [
      { id: "tea", title: "On Tea", author: "Lu Yu", text: TEXTS.tea },
      { id: "coffee", title: "On Coffee", author: "Bach", text: TEXTS.coffee },
    ],
  });
  await t.run("setFramework", {
    terms: [{
      id: "effect",
      label: "effect",
      definition: "change in attention",
      usages: [{ sourceId: "tea", authorTerm: "calm" }],
    }],
    questions: [{ id: "effect", text: "How does the drink change attention?" }],
  });
  if (stage === "claims") return t;
  await t.run("recordClaims", { claims: [claim(), coffeeClaim] });
  if (stage === "issues") return t;
  await t.run("recordIssues", { issues: [issue()] });
  if (stage === "synthesis") return t;
  await t.run("recordSynthesis", { conclusions: [conclusion()] });
  return t;
}
