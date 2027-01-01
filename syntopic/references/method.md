# Method

What the extension does at each stage, and the source for it.

| Stage | Practice | Enforced by |
| --- | --- | --- |
| Sources | Collect widely, inspect, keep what is relevant [A] | `addSources` roles: core, background, rejected |
| Framework | Build neutral terms; frame questions every author can be read as answering [A] | `setFramework`; questions go from general to specific |
| Claims | Record each author's answer with an actual quotation [A] | `recordClaims` rejects a quote that is not in the source |
| Silence | Show which source does not answer, instead of skipping it [B] | a silence needs the searches that found nothing |
| Misfits | Evidence outside the framework becomes new themes [C] | a claim with `questionId: null`; `status` lists them |
| Issues | Range opposing answers; check that authors understand the question the same way [A] | `recordIssues` types: disagreement, apparent, consensus |
| Skeptic pass | Search for evidence that qualifies a conclusion, as well as for support [D] | a conclusion needs claims against it or the searches made |
| Limits | Keep the scope and conditions of the evidence [D] | `scope` on each claim, `limits` on each conclusion |
| Sensitivity | Test how much the result depends on single studies [C] | `status` warns when a conclusion rests on one source |
| Objectivity | Look at all sides and take none [A] | the reader's `position` is stored and rendered apart |

## Why the model does not call an LLM

- In a 2026 benchmark of four LLM systems, performance fell most on
  interpretation and cross-source synthesis, where expert judgement remained
  essential [E].
- LLM research reports often state conclusions more firmly than the cited
  documents allow. Giving the model the full documents and an instruction to
  calibrate cut materially overstated claims from 29% to 12% for one system and
  from 61% to 25% for another [D]. So full texts are stored and searchable, and
  limits are mandatory.
- Pieter Maes read across 100 books with Claude Code and got better results from
  an agent with search tools than from a fixed pipeline of LLM modules [F].
  Readers of that work criticised weak links between books, so here a link
  between authors has to go through a shared question.

## What the checks do not prove

- A verified quote shows that the passage exists. It does not show that the
  claim interprets it correctly. Read the passage in context.
- `search` matches words by prefix. It misses synonyms and other languages, so
  search each author's own terms before you record a silence.
- The searches recorded with a silence or a conclusion are self-reported. The
  model does not run them again.

## Sources

- [A] M. Adler, C. Van Doren, *How to Read a Book* (1972), ch. 20. Consulted
  through [reader](https://www.rasulkireev.com/how-to-read-a-book)
  [summaries](https://pabloernesto.github.io/2022/03/28/summary-adler-book.html),
  not the book itself.
- [B] Skarlinski et al., [PaperQA2](https://arxiv.org/abs/2409.13740). It
  reports that inaccessible papers were skipped silently; recording silences is
  this extension's response.
- [C] Carroll et al.,
  ["Best fit" framework synthesis](https://eprints.whiterose.ac.uk/84284/)
  (2013).
- [D] Singha Roy, Wadhwa, Durrett,
  [Quantifying Claim Smoothing](https://arxiv.org/abs/2610.35793) (2026).
- [E] Shafqat, Patterson, Liss,
  [Knowledge Synthesis Review Framework](https://arxiv.org/abs/2608.12741)
  (2026).
- [F] P. Maes,
  [Reading across books with Claude Code](https://pieterma.es/syntopic-reading-claude)
  (2026).
