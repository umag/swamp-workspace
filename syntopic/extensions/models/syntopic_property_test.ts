/**
 * Properties (fast-check). Honors `FC_NUM_RUNS` for the nightly soak.
 *  (a) locate finds any long enough slice, however it is re-wrapped, at an
 *      offset whose text matches the quote.
 *  (b) search returns real slices of the sources, best first, within limit.
 *  (c) upsert is idempotent and keeps keys unique.
 */
import { assert, assertEquals } from "jsr:@std/assert@1";
import fc from "npm:fast-check@4.8.0";
import {
  locate,
  MIN_QUOTE,
  searchPassages,
  squash,
  upsert,
} from "./syntopic.ts";

const numRuns = Number(Deno.env.get("FC_NUM_RUNS") ?? 200);
const word = fc.stringMatching(/^[a-zа-яﬁ’“0-9]{1,9}$/u);
const prose = fc.array(word, { minLength: 1, maxLength: 60 });

Deno.test("(a) locate finds re-wrapped slices", () => {
  fc.assert(
    fc.property(
      prose,
      fc.nat(),
      fc.nat(),
      fc.constantFrom("\n", "  ", "-\n", "\f"),
      (ws, from, len, glue) => {
        const start = from % ws.length;
        const part = ws.slice(start, start + 1 + len % (ws.length - start));
        const text = ws.join(" ");
        const at = locate(squash(text), part.join(glue));
        const needle = squash(part.join("")).chars;
        if (needle.length < MIN_QUOTE) return assertEquals(at, null);
        assert(at !== null);
        assert(squash(text.slice(at)).chars.startsWith(needle));
      },
    ),
    { numRuns },
  );
});

Deno.test("(b) search returns real slices, best first", () => {
  fc.assert(
    fc.property(
      fc.array(prose, { minLength: 1, maxLength: 4 }),
      word,
      fc.integer({ min: 1, max: 5 }),
      (docs, query, limit) => {
        const texts = docs.map((d, i) => ({ id: `s${i}`, text: d.join(" ") }));
        const hits = searchPassages(texts, query, limit, 40);
        assert(hits.length <= limit);
        hits.forEach((h, i) => {
          const source = texts.find((t) => t.id === h.sourceId)!;
          assert(source.text.startsWith(h.text, h.offset));
          assert(h.score > 0);
          if (i) assert(hits[i - 1].score >= h.score);
        });
      },
    ),
    { numRuns },
  );
});

Deno.test("(c) upsert is idempotent with unique keys", () => {
  const items = fc.array(
    fc.record({ id: fc.constantFrom("a", "b", "c", "d"), v: fc.nat() }),
  );
  fc.assert(
    fc.property(items, items, (old, fresh) => {
      const once = upsert(old, fresh, (x) => x.id);
      assertEquals(upsert(once, fresh, (x) => x.id), once);
      assertEquals(new Set(once.map((x) => x.id)).size, once.length);
    }),
    { numRuns },
  );
});
