# @magistr/syntopic

Read several sources against one question and keep every conclusion tied to a
verified quote. Based on syntopical reading from Adler and Van Doren's _How to
Read a Book_.

The model makes no LLM calls and needs no API key. You and your agent read and
judge. The model stores the texts, checks quotes and references, and tells you
what is missing. [references/method.md](references/method.md) explains each step
and cites its source.

## Install

```bash
swamp extension pull @magistr/syntopic
swamp behavior create @magistr/syntopic raft-study \
  --global-arg question="When is Raft a worse choice than leaderless replication?"
```

PDF files need `pdftotext` (poppler). EPUB, DOCX and HTML files need `pandoc`.
You can also pass the text inline.

## Use

Create one instance per question, then work through the stages. `status` names
the current stage and the next action.

```bash
swamp behavior run raft-study addSources --stdin --literal-inputs --json <<'JSON'
{"sources": [
  {"id": "ongaro", "title": "In Search of an Understandable Consensus Algorithm",
   "author": "Ongaro, Ousterhout", "year": 2014, "path": "/papers/raft.pdf"}
]}
JSON
swamp behavior run raft-study search --input query="leader election latency" --json
swamp behavior run raft-study status --json
swamp behavior run raft-study render --input lang=en --json
```

| Method            | Writes                | Refuses                                                  |
| ----------------- | --------------------- | -------------------------------------------------------- |
| `addSources`      | `sources`, `source-*` | empty text, unknown file types, relative paths           |
| `search`, `read`  | `passages`            | unknown sources                                          |
| `setFramework`    | `framework`           | duplicate ids                                            |
| `recordClaims`    | `claims`, `intake`    | quotes that are not verbatim, unknown sources, questions |
| `recordIssues`    | `issues`              | unknown claims, one-sided disagreements, missing causes  |
| `recordSynthesis` | `synthesis`           | unknown claims, no search for contrary evidence          |
| `status`          | `status`              |                                                          |
| `render`          | `report`              |                                                          |

Quote matching ignores case, whitespace, hyphens and quote-mark style, so line
breaks in a PDF do not matter. Any other difference rejects the quote.

Source texts are stored in the swamp datastore. Do not publish a study that
holds texts you may not redistribute.
