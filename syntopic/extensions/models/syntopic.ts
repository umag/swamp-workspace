/**
 * @magistr/syntopic — syntopical reading (Adler & Van Doren) as a checked
 * ledger. One instance is one study, built around one question.
 *
 * The reading and the judgement belong to the person and the driving agent.
 * This model makes no LLM calls: it keeps the source texts, verifies that
 * every quote is really in its source, refuses issues and conclusions that
 * cite nothing, and reports what is still missing.
 *
 * @module
 */
import { z } from "npm:zod@4";

const Id = z.string().regex(
  /^[a-z0-9][a-z0-9-]{0,63}$/,
  "use lowercase letters, digits and dashes",
);
const Text = z.string().trim().min(1);

const GlobalArgsSchema = z.object({
  question: Text.describe("The question this study answers"),
  purpose: z.string().optional().describe(
    "What the answer is for, such as the decision it feeds",
  ),
});

const SourceMetaSchema = z.object({
  id: Id,
  title: Text,
  author: Text,
  year: z.number().int().optional(),
  url: z.string().optional(),
  role: z.enum(["core", "background", "rejected"]),
  note: z.string().optional(),
  origin: z.string(),
  chars: z.number().int(),
  pages: z.number().int().nullable(),
  sha256: z.string(),
});
const SourcesSchema = z.object({ sources: z.array(SourceMetaSchema) });
const SourceTextSchema = z.object({ id: Id, text: z.string() });

const TermSchema = z.object({
  id: Id,
  label: Text.describe("Neutral name used in this study"),
  definition: Text,
  usages: z.array(z.object({
    sourceId: Id,
    authorTerm: Text.describe("The word this author uses"),
    note: z.string().optional(),
  })).default([]),
});
const QuestionSchema = z.object({
  id: Id,
  text: Text.describe("Neutral wording that every author can answer"),
});
const FrameworkSchema = z.object({
  terms: z.array(TermSchema),
  questions: z.array(QuestionSchema),
});

const ClaimInputSchema = z.object({
  id: Id,
  sourceId: Id,
  questionId: Id.nullable().describe(
    "Question this answers; null when no question in the framework fits",
  ),
  position: Text.describe("The author's answer in the study's neutral terms"),
  scope: Text.describe("Conditions under which the author asserts it"),
  basis: z.enum(["explicit", "interpreted"]).describe(
    "explicit: the author answers this question; interpreted: inferred",
  ),
  quote: Text.describe("Verbatim passage from the source, no ellipsis"),
});
const ClaimSchema = ClaimInputSchema.extend({
  offset: z.number().int(),
  page: z.number().int().nullable(),
});
const SilenceSchema = z.object({
  sourceId: Id,
  questionId: Id,
  queries: z.array(Text).min(1).describe("Searches that found no answer"),
});
const ClaimsSchema = z.object({
  claims: z.array(ClaimSchema),
  silences: z.array(SilenceSchema),
});

const IssueSchema = z.object({
  id: Id,
  questionId: Id,
  type: z.enum(["disagreement", "apparent", "consensus"]).describe(
    "apparent: authors understand the question differently",
  ),
  cause: z.enum(["fact", "definition", "scope", "value"]).optional().describe(
    "Why the answers differ; required unless consensus",
  ),
  statement: Text,
  explanation: Text,
  sides: z.array(z.object({
    label: Text,
    claimIds: z.array(Id).min(1),
  })).min(1),
});
const IssuesSchema = z.object({ issues: z.array(IssueSchema) });

const ConclusionSchema = z.object({
  id: Id,
  text: Text,
  supports: z.array(Id).min(1).describe("Claim ids behind the conclusion"),
  against: z.array(Id).default([]).describe("Claim ids that qualify it"),
  skepticQueries: z.array(Text).default([]).describe(
    "Searches for contrary evidence; required when against is empty",
  ),
  limits: Text.describe("Where the conclusion does not hold"),
});
const SynthesisSchema = z.object({
  conclusions: z.array(ConclusionSchema),
  position: z.object({
    text: Text,
    wouldChangeMind: Text,
  }).optional().describe("The reader's own view, kept apart from the authors'"),
});

const PassagesSchema = z.object({
  query: z.string(),
  passages: z.array(z.object({
    sourceId: z.string(),
    offset: z.number().int(),
    page: z.number().int().nullable(),
    score: z.number(),
    text: z.string(),
  })),
});
const IntakeSchema = z.object({
  accepted: z.array(z.string()),
  rejected: z.array(z.object({ id: z.string(), reason: z.string() })),
});
const StatusSchema = z.object({
  stage: z.enum([
    "sources",
    "framework",
    "claims",
    "issues",
    "synthesis",
    "complete",
  ]),
  next: z.string(),
  problems: z.array(z.string()),
  warnings: z.array(z.string()),
  missingCells: z.array(
    z.object({ sourceId: z.string(), questionId: z.string() }),
  ),
  claimsPerSource: z.record(z.string(), z.number()),
});
const ReportSchema = z.object({ markdown: z.string(), complete: z.boolean() });

/** Verified claim with its location in the source. */
export type Claim = z.infer<typeof ClaimSchema>;
type Sources = z.infer<typeof SourcesSchema>;
type Framework = z.infer<typeof FrameworkSchema>;
type Claims = z.infer<typeof ClaimsSchema>;
type Issues = z.infer<typeof IssuesSchema>;
type Synthesis = z.infer<typeof SynthesisSchema>;
/** Result of the deterministic completeness check. */
export type Status = z.infer<typeof StatusSchema>;

/** Everything recorded for a study, as the pure functions consume it. */
export interface Study {
  sources: Sources["sources"];
  framework: Framework;
  claims: Claims;
  issues: Issues["issues"];
  synthesis: Synthesis;
}

interface Context {
  globalArgs: z.infer<typeof GlobalArgsSchema>;
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
}

/**
 * Reduce text to comparable characters and keep each one's original offset.
 * Whitespace and hyphens are dropped so that PDF line breaks and hyphenation
 * do not break a match; quote marks and ligatures are unified.
 */
export function squash(text: string): { chars: string; offsets: number[] } {
  const out: string[] = [];
  const offsets: number[] = [];
  let at = 0;
  for (const ch of text) {
    const folded = ch.normalize("NFKC").toLowerCase()
      .replace(/[\u2018\u2019\u201a\u201b]/g, "'")
      .replace(/[\u201c\u201d\u201e\u00ab\u00bb]/g, '"')
      .replace(/[\s\p{Pd}\u00ad\u200b\ufeff]/gu, "");
    for (let i = 0; i < folded.length; i++) {
      out.push(folded[i]);
      offsets.push(at);
    }
    at += ch.length;
  }
  return { chars: out.join(""), offsets };
}

/** Shortest quote, in comparable characters, that identifies a passage. */
export const MIN_QUOTE = 12;

/** Offset of a verbatim quote in the squashed source, or null if absent. */
export function locate(
  source: ReturnType<typeof squash>,
  quote: string,
): number | null {
  const needle = squash(quote).chars;
  if (needle.length < MIN_QUOTE) return null;
  const hit = source.chars.indexOf(needle);
  return hit < 0 ? null : source.offsets[hit];
}

/** 1-based page of an offset, or null when the text has no page breaks. */
export function pageAt(text: string, offset: number): number | null {
  if (!text.includes("\f")) return null;
  return text.slice(0, offset).split("\f").length;
}

const words = (s: string): string[] =>
  s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** Rank fixed-size passages by rarity-weighted count of query words. */
export function searchPassages(
  texts: { id: string; text: string }[],
  query: string,
  limit: number,
  size = 1200,
): z.infer<typeof PassagesSchema>["passages"] {
  const terms = [...new Set(words(query))];
  const passages = texts.flatMap(({ id, text }) => {
    const out: {
      id: string;
      text: string;
      at: number;
      body: string;
      bag: string[];
    }[] = [];
    // Half-overlapping windows keep a hit near an edge in context.
    for (let at = 0; at < text.length; at += size / 2) {
      const body = text.slice(at, at + size);
      out.push({ id, text, at, body, bag: words(body) });
      if (at + size >= text.length) break;
    }
    return out;
  });
  const weight = new Map(terms.map((t) => {
    const df = passages.filter((p) => p.bag.some((w) => w.startsWith(t)));
    return [t, Math.log(1 + passages.length / (1 + df.length))];
  }));
  const ranked = passages.map((p) => {
    let score = 0;
    for (const t of terms) {
      const tf = p.bag.filter((w) => w.startsWith(t)).length;
      score += weight.get(t)! * tf / (tf + 1);
    }
    return { ...p, score };
  }).filter((p) => p.score > 0).sort((a, b) => b.score - a.score);
  const kept: typeof ranked = [];
  for (const p of ranked) {
    if (kept.length >= limit) break;
    if (kept.some((k) => k.id === p.id && Math.abs(k.at - p.at) < size)) {
      continue;
    }
    kept.push(p);
  }
  return kept.map((p) => ({
    sourceId: p.id,
    offset: p.at,
    page: pageAt(p.text, p.at),
    score: Math.round(p.score * 1000) / 1000,
    text: p.body,
  }));
}

/** Insert or replace items by key, keeping first-seen order. */
export function upsert<T>(
  old: T[],
  fresh: T[],
  key: (item: T) => string,
): T[] {
  const merged = new Map(old.map((item) => [key(item), item]));
  for (const item of fresh) merged.set(key(item), item);
  return [...merged.values()];
}

function duplicates(ids: string[]): string[] {
  return [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
}

/** Structural faults in issues: unknown references and missing sides. */
export function issueProblems(
  issues: Issues["issues"],
  claims: Claim[],
  questionIds: string[],
): string[] {
  const byId = new Map(claims.map((c) => [c.id, c]));
  const out: string[] = [];
  for (const issue of issues) {
    const say = (m: string) => out.push(`issue ${issue.id}: ${m}`);
    if (!questionIds.includes(issue.questionId)) {
      say(`unknown question ${issue.questionId}`);
    }
    for (const id of issue.sides.flatMap((s) => s.claimIds)) {
      const claim = byId.get(id);
      if (!claim) say(`unknown claim ${id}`);
      else if (claim.questionId !== issue.questionId) {
        say(`claim ${id} does not answer ${issue.questionId}`);
      }
    }
    for (const id of duplicates(issue.sides.flatMap((s) => s.claimIds))) {
      say(`claim ${id} is listed more than once`);
    }
    if (issue.type === "consensus") {
      const authors = new Set(
        issue.sides.flatMap((s) => s.claimIds).map((id) =>
          byId.get(id)?.sourceId
        ),
      );
      if (authors.size < 2) say("consensus needs claims from two sources");
    } else {
      if (issue.sides.length < 2) say(`${issue.type} needs two sides`);
      if (!issue.cause) say(`${issue.type} needs a cause`);
    }
  }
  return out;
}

/** Structural faults in conclusions: unknown claims, no search for contrary. */
export function synthesisProblems(
  synthesis: Synthesis,
  claims: Claim[],
): string[] {
  const known = new Set(claims.map((c) => c.id));
  const out: string[] = [];
  for (const c of synthesis.conclusions) {
    const say = (m: string) => out.push(`conclusion ${c.id}: ${m}`);
    for (const id of [...c.supports, ...c.against]) {
      if (!known.has(id)) say(`unknown claim ${id}`);
    }
    for (const id of c.supports.filter((id) => c.against.includes(id))) {
      say(`claim ${id} is both for and against`);
    }
    if (!c.against.length && !c.skepticQueries.length) {
      say("cite a claim against it, or the searches that found none");
    }
  }
  return out;
}

/** What is missing, what is broken, and what rests on too little. */
export function assess(study: Study, unverified: string[] = []): Status {
  const { sources, framework, claims, issues, synthesis } = study;
  const core = sources.filter((s) => s.role === "core");
  const questionIds = framework.questions.map((q) => q.id);
  const roles = new Map(sources.map((s) => [s.id, s.role]));
  const problems = unverified.map((id) =>
    `claim ${id}: quote is no longer in its source`
  );
  for (const c of claims.claims) {
    if (roles.get(c.sourceId) === "rejected") {
      problems.push(`claim ${c.id}: source ${c.sourceId} is rejected`);
    }
    if (c.questionId && !questionIds.includes(c.questionId)) {
      problems.push(`claim ${c.id}: unknown question ${c.questionId}`);
    }
  }
  problems.push(
    ...issueProblems(issues, claims.claims, questionIds),
    ...synthesisProblems(synthesis, claims.claims),
  );

  const filled = new Set(
    [...claims.claims, ...claims.silences].map((c) =>
      `${c.sourceId}/${c.questionId}`
    ),
  );
  const missingCells = core.flatMap((s) =>
    questionIds.filter((q) => !filled.has(`${s.id}/${q}`))
      .map((q) => ({ sourceId: s.id, questionId: q }))
  );
  const answered = new Set(claims.claims.map((c) => c.questionId));
  const undecided = questionIds.filter((q) =>
    answered.has(q) && !issues.some((i) => i.questionId === q)
  );

  const warnings: string[] = [];
  const unplaced = claims.claims.filter((c) => c.questionId === null);
  if (unplaced.length) {
    warnings.push(
      `${unplaced.length} claim(s) fit no question; consider a new one: ` +
        unplaced.map((c) => c.id).join(", "),
    );
  }
  for (const q of questionIds.filter((q) => !answered.has(q))) {
    warnings.push(`no source answers question ${q}`);
  }
  for (const t of framework.terms) {
    for (const u of t.usages.filter((u) => !roles.has(u.sourceId))) {
      warnings.push(`term ${t.id}: unknown source ${u.sourceId}`);
    }
  }
  const sourceOf = new Map(claims.claims.map((c) => [c.id, c.sourceId]));
  for (const c of synthesis.conclusions) {
    const behind = new Set(c.supports.map((id) => sourceOf.get(id)));
    if (behind.size === 1) {
      warnings.push(
        `conclusion ${c.id} rests on one source: ${[...behind][0]}`,
      );
    }
  }
  const claimsPerSource = Object.fromEntries(
    core.map((s) => [
      s.id,
      claims.claims.filter((c) => c.sourceId === s.id).length,
    ]),
  );

  let stage: Status["stage"] = "complete";
  let next = "Render the report.";
  if (core.length < 2) {
    stage = "sources";
    next = "Add at least two core sources.";
  } else if (!questionIds.length || !framework.terms.length) {
    stage = "framework";
    next = "Set the neutral terms and questions.";
  } else if (missingCells.length) {
    stage = "claims";
    next = `Record a claim or a silence for ${missingCells.length} cell(s).`;
  } else if (undecided.length) {
    stage = "issues";
    next = `Define an issue or consensus for: ${undecided.join(", ")}.`;
  } else if (!synthesis.conclusions.length) {
    stage = "synthesis";
    next = "Record the conclusions.";
  } else if (problems.length) {
    stage = "synthesis";
    next = "Fix the listed problems.";
  }
  return { stage, next, problems, warnings, missingCells, claimsPerSource };
}

const LABELS = {
  en: {
    purpose: "Purpose",
    draft: "Draft",
    conclusions: "Conclusions",
    limits: "Limits",
    against: "Against",
    searched: "No contrary claim found; searched",
    position: "My position",
    change: "What would change it",
    issues: "Issues",
    matrix: "Who says what",
    question: "Question",
    silent: "silent",
    terms: "Terms",
    evidence: "Evidence",
    interpreted: "interpreted",
    scope: "Scope",
    page: "p.",
    sources: "Sources",
    warnings: "Weak points",
    disagreement: "disagreement",
    apparent: "apparent disagreement",
    consensus: "consensus",
    fact: "facts",
    definition: "definitions",
    scopeCause: "scope",
    value: "values",
  },
  ru: {
    purpose: "Цель",
    draft: "Черновик",
    conclusions: "Выводы",
    limits: "Ограничения",
    against: "Против",
    searched: "Возражений не найдено; искали",
    position: "Моя позиция",
    change: "Что её изменит",
    issues: "Предметы спора",
    matrix: "Кто что утверждает",
    question: "Вопрос",
    silent: "не отвечает",
    terms: "Термины",
    evidence: "Цитаты",
    interpreted: "интерпретация",
    scope: "Условия",
    page: "с.",
    sources: "Источники",
    warnings: "Слабые места",
    disagreement: "разногласие",
    apparent: "мнимое разногласие",
    consensus: "согласие",
    fact: "факты",
    definition: "определения",
    scopeCause: "условия",
    value: "ценности",
  },
};

const line = (s: string) => s.replace(/\s+/g, " ").trim();
const cell = (s: string) =>
  line(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|");

/** Render the study as Markdown: conclusions first, evidence last. */
export function renderReport(
  question: string,
  purpose: string | undefined,
  study: Study,
  status: Status,
  lang: keyof typeof LABELS,
): string {
  const t = LABELS[lang];
  const { sources, framework, claims, issues, synthesis } = study;
  const used = sources.filter((s) => s.role !== "rejected");
  const core = sources.filter((s) => s.role === "core");
  const out = [`# ${line(question)}`, ""];
  if (purpose) out.push(`${t.purpose}: ${line(purpose)}`, "");
  if (status.stage !== "complete") {
    out.push(`> ${t.draft}: ${status.next}`, "");
  }
  const refs = (ids: string[]) => ids.map((id) => `[${id}]`).join(" ");

  if (synthesis.conclusions.length) {
    out.push(`## ${t.conclusions}`, "");
    for (const c of synthesis.conclusions) {
      out.push(`- ${line(c.text)} ${refs(c.supports)}`);
      out.push(`  - ${t.limits}: ${line(c.limits)}`);
      out.push(
        c.against.length
          ? `  - ${t.against}: ${refs(c.against)}`
          : `  - ${t.searched}: ${c.skepticQueries.map(line).join("; ")}`,
      );
    }
    out.push("");
  }
  if (synthesis.position) {
    out.push(`## ${t.position}`, "", line(synthesis.position.text), "");
    out.push(`${t.change}: ${line(synthesis.position.wouldChangeMind)}`, "");
  }
  if (issues.length) {
    out.push(`## ${t.issues}`, "");
    // Framework order carries the reader's general-to-specific ordering.
    const order = framework.questions.map((q) => q.id);
    const sorted = [...issues].sort((a, b) =>
      order.indexOf(a.questionId) - order.indexOf(b.questionId)
    );
    for (const i of sorted) {
      const cause = i.cause === "scope" ? t.scopeCause : i.cause && t[i.cause];
      const kind = [t[i.type], cause].filter(Boolean).join(", ");
      out.push(`### ${line(i.statement)} (${kind})`, "");
      for (const s of i.sides) {
        out.push(`- ${line(s.label)} ${refs(s.claimIds)}`);
      }
      out.push("", line(i.explanation), "");
    }
  }
  if (core.length && framework.questions.length) {
    out.push(`## ${t.matrix}`, "");
    out.push(
      `| ${t.question} | ${core.map((s) => cell(s.author)).join(" | ")} |`,
    );
    out.push(`|${" --- |".repeat(core.length + 1)}`);
    for (const q of framework.questions) {
      const row = core.map((s) => {
        const mine = claims.claims.filter((c) =>
          c.sourceId === s.id && c.questionId === q.id
        );
        if (mine.length) {
          return mine.map((c) => `${cell(c.position)} [${c.id}]`).join("<br>");
        }
        const silent = claims.silences.some((x) =>
          x.sourceId === s.id && x.questionId === q.id
        );
        return silent ? t.silent : "?";
      });
      out.push(`| ${cell(q.text)} | ${row.join(" | ")} |`);
    }
    out.push("");
  }
  if (framework.terms.length) {
    out.push(`## ${t.terms}`, "");
    for (const term of framework.terms) {
      const usages = term.usages.map((u) =>
        `${u.sourceId}: «${line(u.authorTerm)}»`
      );
      out.push(
        `- **${line(term.label)}**: ${line(term.definition)}` +
          (usages.length ? ` (${usages.join("; ")})` : ""),
      );
    }
    out.push("");
  }
  if (claims.claims.length) {
    const titles = new Map(sources.map((s) => [s.id, s]));
    out.push(`## ${t.evidence}`, "");
    for (const c of claims.claims) {
      const s = titles.get(c.sourceId);
      const where = [
        s ? line(s.author) : c.sourceId,
        c.page ? `${t.page} ${c.page}` : "",
        c.basis === "interpreted" ? t.interpreted : "",
      ].filter(Boolean).join(", ");
      out.push(
        `- [${c.id}] «${line(c.quote)}» (${where}). ${t.scope}: ${
          line(c.scope)
        }`,
      );
    }
    out.push("");
  }
  const weak = [...status.problems, ...status.warnings];
  if (weak.length) {
    out.push(`## ${t.warnings}`, "", ...weak.map((w) => `- ${w}`), "");
  }
  if (used.length) {
    out.push(`## ${t.sources}`, "");
    for (const s of used) {
      const year = s.year ? ` (${s.year})` : "";
      out.push(
        `- ${s.id}: ${line(s.author)}${year}. ${line(s.title)}.` +
          (s.url ? ` ${s.url}` : ""),
      );
    }
    out.push("");
  }
  return out.join("\n");
}

async function convert(bin: string, args: string[]): Promise<string> {
  let result: Deno.CommandOutput;
  try {
    // swamp-quality-ignore deno-command: fixed local converters, no shell
    result = await new Deno.Command(bin, {
      args,
      stdout: "piped",
      stderr: "piped",
    }).output();
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw new Error(`${bin} is not installed; pass the text inline instead`);
    }
    throw err;
  }
  if (!result.success) {
    const detail = new TextDecoder().decode(result.stderr).slice(0, 300);
    throw new Error(`${bin} failed: ${detail}`);
  }
  return new TextDecoder().decode(result.stdout);
}

async function loadText(path: string): Promise<string> {
  if (!path.startsWith("/")) throw new Error(`path is not absolute: ${path}`);
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "txt" || ext === "md") return await Deno.readTextFile(path);
  if (ext === "pdf") return await convert("pdftotext", [path, "-"]);
  if (["epub", "docx", "html", "htm"].includes(ext)) {
    return await convert("pandoc", ["--to=plain", "--wrap=none", path]);
  }
  throw new Error(`unsupported file type .${ext}: ${path}`);
}

async function sha256(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function read<T>(ctx: Context, name: string, empty: T): Promise<T> {
  return (await ctx.readResource!(name) as T | null) ?? empty;
}

const textName = (id: string) => `source-${id}`;

async function readText(ctx: Context, id: string): Promise<string> {
  const stored = await ctx.readResource!(textName(id));
  if (!stored) throw new Error(`no stored text for source ${id}`);
  return stored.text as string;
}

async function readStudy(ctx: Context): Promise<Study> {
  const [sources, framework, claims, issues, synthesis] = await Promise.all([
    read<Sources>(ctx, "sources", { sources: [] }),
    read<Framework>(ctx, "framework", { terms: [], questions: [] }),
    read<Claims>(ctx, "claims", { claims: [], silences: [] }),
    read<Issues>(ctx, "issues", { issues: [] }),
    read<Synthesis>(ctx, "synthesis", { conclusions: [] }),
  ]);
  return {
    sources: sources.sources,
    framework,
    claims,
    issues: issues.issues,
    synthesis,
  };
}

async function assessStored(ctx: Context) {
  const study = await readStudy(ctx);
  const unverified: string[] = [];
  for (const id of new Set(study.claims.claims.map((c) => c.sourceId))) {
    const source = squash(await readText(ctx, id));
    for (const c of study.claims.claims.filter((c) => c.sourceId === id)) {
      if (locate(source, c.quote) === null) unverified.push(c.id);
    }
  }
  return { study, status: assess(study, unverified) };
}

function refuse(problems: string[]): void {
  if (problems.length) throw new Error(problems.join("\n"));
}

const AddSourcesArgs = z.object({
  sources: z.array(z.object({
    id: Id,
    title: Text.optional(),
    author: Text.optional(),
    year: z.number().int().optional(),
    url: z.string().optional(),
    role: z.enum(["core", "background", "rejected"]).optional(),
    note: z.string().optional().describe("Inspection note or reject reason"),
    path: z.string().optional().describe(
      "Absolute path: txt, md, pdf, epub, docx or html",
    ),
    text: z.string().optional().describe("Full text, instead of path"),
  })).min(1),
});
const SearchArgs = z.object({
  query: Text,
  sourceIds: z.array(Id).optional(),
  limit: z.number().int().min(1).max(50).default(8),
});
const ReadArgs = z.object({
  sourceId: Id,
  offset: z.number().int().min(0).default(0),
  length: z.number().int().min(1).max(60000).default(12000),
});
const FrameworkArgs = z.object({
  terms: z.array(TermSchema).optional(),
  questions: z.array(QuestionSchema).optional(),
});
const ClaimsArgs = z.object({
  claims: z.array(ClaimInputSchema).default([]),
  silences: z.array(SilenceSchema).default([]),
  retract: z.array(Id).default([]).describe("Claim ids to delete"),
});
const IssuesArgs = z.object({
  issues: z.array(IssueSchema).min(1).describe("The full list of issues"),
});
const RenderArgs = z.object({ lang: z.enum(["en", "ru"]).default("en") });

/** Syntopical reading ledger: one instance per question. */
export const model = {
  type: "@magistr/syntopic",
  version: "2027.01.01.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    sources: {
      description: "Bibliography with inspection roles (instance: sources)",
      schema: SourcesSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    sourceText: {
      description: "Full text of one source (instance: source-<id>)",
      schema: SourceTextSchema,
      lifetime: "infinite",
      garbageCollection: 2,
    },
    framework: {
      description: "Neutral terms and ordered questions",
      schema: FrameworkSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    claims: {
      description: "Claims with verified quotes, and recorded silences",
      schema: ClaimsSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    issues: {
      description: "Disagreements and agreements per question",
      schema: IssuesSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    synthesis: {
      description: "Conclusions and the reader's own position",
      schema: SynthesisSchema,
      lifetime: "infinite",
      garbageCollection: 20,
    },
    passages: {
      description: "Passages returned by the last search or read",
      schema: PassagesSchema,
      lifetime: "1d",
      garbageCollection: 3,
    },
    intake: {
      description: "Claims accepted and rejected by the last recordClaims",
      schema: IntakeSchema,
      lifetime: "30d",
      garbageCollection: 10,
    },
    status: {
      description: "Current stage, next action, gaps and weak points",
      schema: StatusSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
    report: {
      description: "Rendered Markdown report",
      schema: ReportSchema,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    addSources: {
      description:
        "Add or update sources by id. A new source needs title, author and " +
        "path or text; an existing one can change only its metadata or role.",
      arguments: AddSourcesArgs,
      execute: async (args: z.infer<typeof AddSourcesArgs>, ctx: Context) => {
        refuse(
          duplicates(args.sources.map((s) => s.id)).map((id) =>
            `source ${id} is listed twice`
          ),
        );
        const old = (await read<Sources>(ctx, "sources", { sources: [] }))
          .sources;
        const fresh: Sources["sources"] = [];
        const texts: { id: string; text: string }[] = [];
        for (const s of args.sources) {
          const { path, text: inline, ...meta } = s;
          const prior = old.find((o) => o.id === s.id);
          if (path !== undefined && inline !== undefined) {
            throw new Error(`source ${s.id}: give path or text, not both`);
          }
          let content: Partial<Sources["sources"][number]> = {};
          if (path !== undefined || inline !== undefined) {
            const text = inline ?? await loadText(path!);
            if (!text.trim()) {
              throw new Error(
                `source ${s.id}: no text (a scanned PDF needs OCR first)`,
              );
            }
            content = {
              origin: path ?? "inline",
              chars: text.length,
              pages: text.includes("\f")
                ? text.replace(/\f$/, "").split("\f").length
                : null,
              sha256: await sha256(text),
            };
            if (content.sha256 !== prior?.sha256) {
              texts.push({ id: s.id, text });
            }
          } else if (!prior) {
            throw new Error(`source ${s.id}: new source needs path or text`);
          }
          const merged = SourceMetaSchema.safeParse({
            role: "core",
            ...prior,
            ...JSON.parse(JSON.stringify(meta)),
            ...content,
          });
          if (!merged.success) {
            const fields = merged.error.issues.map((i) => i.path.join("."));
            throw new Error(
              `source ${s.id}: missing or invalid ${fields.join(", ")}`,
            );
          }
          fresh.push(merged.data);
        }
        const handles: unknown[] = [];
        for (const t of texts) {
          handles.push(
            await ctx.writeResource("sourceText", textName(t.id), t),
          );
        }
        handles.push(
          await ctx.writeResource("sources", "sources", {
            sources: upsert(old, fresh, (s) => s.id),
          }),
        );
        return { dataHandles: handles };
      },
    },
    search: {
      description: "Find the passages that best match a query, by word, " +
        "across all sources that are not rejected.",
      arguments: SearchArgs,
      execute: async (args: z.infer<typeof SearchArgs>, ctx: Context) => {
        const { sources } = await read<Sources>(ctx, "sources", {
          sources: [],
        });
        const ids = args.sourceIds ??
          sources.filter((s) => s.role !== "rejected").map((s) => s.id);
        const texts = await Promise.all(
          ids.map(async (id) => ({ id, text: await readText(ctx, id) })),
        );
        const handle = await ctx.writeResource("passages", "passages", {
          query: args.query,
          passages: searchPassages(texts, args.query, args.limit),
        });
        return { dataHandles: [handle] };
      },
    },
    read: {
      description: "Return a stretch of one source by character offset.",
      arguments: ReadArgs,
      execute: async (args: z.infer<typeof ReadArgs>, ctx: Context) => {
        const text = await readText(ctx, args.sourceId);
        if (args.offset >= text.length) {
          throw new Error(`offset is past the end (${text.length} characters)`);
        }
        const handle = await ctx.writeResource("passages", "passages", {
          query: "",
          passages: [{
            sourceId: args.sourceId,
            offset: args.offset,
            page: pageAt(text, args.offset),
            score: 0,
            text: text.slice(args.offset, args.offset + args.length),
          }],
        });
        return { dataHandles: [handle] };
      },
    },
    setFramework: {
      description:
        "Set the neutral terms and the questions, general before specific. " +
        "A list that is given replaces the stored one.",
      arguments: FrameworkArgs,
      execute: async (args: z.infer<typeof FrameworkArgs>, ctx: Context) => {
        const old = await read<Framework>(ctx, "framework", {
          terms: [],
          questions: [],
        });
        const framework = {
          terms: args.terms ?? old.terms,
          questions: args.questions ?? old.questions,
        };
        refuse([
          ...duplicates(framework.terms.map((t) => t.id)).map((id) =>
            `term ${id} is listed twice`
          ),
          ...duplicates(framework.questions.map((q) => q.id)).map((id) =>
            `question ${id} is listed twice`
          ),
        ]);
        const handle = await ctx.writeResource(
          "framework",
          "framework",
          framework,
        );
        return { dataHandles: [handle] };
      },
    },
    recordClaims: {
      description:
        "Record claims by id. A claim is accepted only when its quote is " +
        "verbatim in the source; rejected claims are listed in intake.",
      arguments: ClaimsArgs,
      execute: async (args: z.infer<typeof ClaimsArgs>, ctx: Context) => {
        const study = await readStudy(ctx);
        const questions = new Set(study.framework.questions.map((q) => q.id));
        const usable = new Set(
          study.sources.filter((s) => s.role !== "rejected").map((s) => s.id),
        );
        const cache = new Map<
          string,
          { text: string; squashed: ReturnType<typeof squash> }
        >();
        const accepted: Claim[] = [];
        const rejected: { id: string; reason: string }[] = [];
        const repeated = duplicates(args.claims.map((c) => c.id));
        for (const c of args.claims) {
          const reject = (reason: string) =>
            rejected.push({ id: c.id, reason });
          if (repeated.includes(c.id)) {
            reject("id is used twice in this call");
            continue;
          }
          if (!usable.has(c.sourceId)) {
            reject(`unknown or rejected source ${c.sourceId}`);
            continue;
          }
          if (c.questionId !== null && !questions.has(c.questionId)) {
            reject(`unknown question ${c.questionId}`);
            continue;
          }
          if (!cache.has(c.sourceId)) {
            const text = await readText(ctx, c.sourceId);
            cache.set(c.sourceId, { text, squashed: squash(text) });
          }
          const { text, squashed } = cache.get(c.sourceId)!;
          const offset = locate(squashed, c.quote);
          if (offset === null) {
            reject(
              squash(c.quote).chars.length < MIN_QUOTE
                ? "quote is too short to identify a passage"
                : "quote is not verbatim in the source",
            );
            continue;
          }
          accepted.push({ ...c, offset, page: pageAt(text, offset) });
        }
        const silences: Claims["silences"] = [];
        for (const s of args.silences) {
          if (usable.has(s.sourceId) && questions.has(s.questionId)) {
            silences.push(s);
          } else {
            rejected.push({
              id: `${s.sourceId}/${s.questionId}`,
              reason: "silence names an unknown source or question",
            });
          }
        }
        if (
          rejected.length && !accepted.length && !silences.length &&
          !args.retract.length
        ) {
          throw new Error(
            rejected.map((r) => `${r.id}: ${r.reason}`).join("\n"),
          );
        }
        const claims = upsert(
          study.claims.claims.filter((c) => !args.retract.includes(c.id)),
          accepted,
          (c) => c.id,
        );
        const pair = (x: { sourceId: string; questionId: string | null }) =>
          `${x.sourceId}/${x.questionId}`;
        const spoken = new Set(claims.map(pair));
        const claimsHandle = await ctx.writeResource("claims", "claims", {
          claims,
          // A claim found later overrules an earlier silence.
          silences: upsert(study.claims.silences, silences, pair)
            .filter((s) => !spoken.has(pair(s))),
        });
        const intakeHandle = await ctx.writeResource("intake", "intake", {
          accepted: accepted.map((c) => c.id),
          rejected,
        });
        return { dataHandles: [claimsHandle, intakeHandle] };
      },
    },
    recordIssues: {
      description:
        "Replace the list of issues. Each ranges recorded claims on sides " +
        "of one question and names why the answers differ.",
      arguments: IssuesArgs,
      execute: async (args: z.infer<typeof IssuesArgs>, ctx: Context) => {
        const study = await readStudy(ctx);
        refuse([
          ...duplicates(args.issues.map((i) => i.id)).map((id) =>
            `issue ${id} is listed twice`
          ),
          ...issueProblems(
            args.issues,
            study.claims.claims,
            study.framework.questions.map((q) => q.id),
          ),
        ]);
        const handle = await ctx.writeResource("issues", "issues", {
          issues: args.issues,
        });
        return { dataHandles: [handle] };
      },
    },
    recordSynthesis: {
      description:
        "Replace the conclusions. Each cites claims for it, claims against " +
        "it or the searches that found none, and its limits.",
      arguments: SynthesisSchema,
      execute: async (args: z.infer<typeof SynthesisSchema>, ctx: Context) => {
        const study = await readStudy(ctx);
        refuse([
          ...duplicates(args.conclusions.map((c) => c.id)).map((id) =>
            `conclusion ${id} is listed twice`
          ),
          ...synthesisProblems(args, study.claims.claims),
        ]);
        const handle = await ctx.writeResource("synthesis", "synthesis", args);
        return { dataHandles: [handle] };
      },
    },
    status: {
      description:
        "Re-verify every quote and report the stage, the next action, empty " +
        "cells, broken references and conclusions that rest on one source.",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: Context) => {
        const { status } = await assessStored(ctx);
        const handle = await ctx.writeResource("status", "status", status);
        return { dataHandles: [handle] };
      },
    },
    render: {
      description: "Render the study as Markdown; marked draft until complete.",
      arguments: RenderArgs,
      execute: async (args: z.infer<typeof RenderArgs>, ctx: Context) => {
        const { study, status } = await assessStored(ctx);
        const handle = await ctx.writeResource("report", "report", {
          markdown: renderReport(
            ctx.globalArgs.question,
            ctx.globalArgs.purpose,
            study,
            status,
            args.lang,
          ),
          complete: status.stage === "complete",
        });
        return { dataHandles: [handle] };
      },
    },
  },
};
