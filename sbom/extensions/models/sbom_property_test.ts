/**
 * Property-based tests (fast-check) for @magistr/sbom's graph logic.
 * Named invariants:
 *
 *  (a) renderTree terminates on any graph (cycles included), prints every
 *      node reachable from the root, and prints at most 1 + (reachable edges)
 *      lines — linear, never exponential.
 *  (b) presentOnly preserves reachability: for present nodes a != b, b is
 *      reachable from a in the full graph iff it is in the projection, and
 *      the projection holds no declared-only node.
 *  (c) parseDependsField returns exactly the package names of any Depends
 *      field built from names, version constraints, arch qualifiers and
 *      alternatives.
 *  (d) pep503 is idempotent and nameKey ignores PyPI separator/case noise.
 *  (e) parseTarget round-trips npm and PyPI purls, scoped names included.
 */
import fc from "npm:fast-check@4.8.0";
import { assert, assertEquals } from "jsr:@std/assert@1.0.13";
import { parseTarget } from "./sbom.ts";
import {
  addEdge,
  addNode,
  type Graph,
  type GraphNode,
  nameKey,
  newGraph,
  parseDependsField,
  pep503,
  presentOnly,
  reachable,
  renderTree,
} from "./sbom_graph.ts";

const numRuns = Number(Deno.env.get("FC_NUM_RUNS") ?? 200);

function node(i: number, present: boolean): GraphNode {
  return {
    ref: `pkg:npm/n${i}@1`,
    name: `n${i}`,
    version: "1",
    ecosystem: "npm",
    purl: `pkg:npm/n${i}@1`,
    type: "library",
    origin: "scan",
    present,
    licenses: [],
    properties: {},
    vulns: [],
  };
}

const graphArb = fc.integer({ min: 1, max: 14 }).chain((n) =>
  fc.record({
    present: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
    edges: fc.array(
      fc.tuple(fc.nat({ max: n - 1 }), fc.nat({ max: n - 1 })),
      { maxLength: n * 3 },
    ),
    rootKids: fc.array(fc.nat({ max: n - 1 }), { maxLength: 3 }),
  }).map(({ present, edges, rootKids }) => {
    const g: Graph = newGraph({
      ref: "target:t",
      name: "t",
      version: "",
      ecosystem: "target",
      type: "container",
      origin: "target",
      present: true,
      licenses: [],
      properties: {},
      vulns: [],
    });
    present.forEach((p, i) => addNode(g, node(i, p)));
    for (const [a, b] of edges) {
      addEdge(g, `pkg:npm/n${a}@1`, `pkg:npm/n${b}@1`);
    }
    for (const k of rootKids) addEdge(g, g.root, `pkg:npm/n${k}@1`);
    return g;
  })
);

Deno.test("(a) renderTree is total, complete and linear", () => {
  fc.assert(
    fc.property(graphArb, (g) => {
      const tree = renderTree(g);
      const reach = reachable(g, [g.root]);
      let edges = 0;
      for (const r of reach) edges += g.edges.get(r)!.size;
      const lines = tree.trimEnd().split("\n");
      assert(lines.length <= 1 + edges, `${lines.length} > 1 + ${edges}`);
      for (const r of reach) {
        const n = g.nodes.get(r)!;
        assert(tree.includes(`${n.name}@${n.version}`), `missing ${r}`);
      }
    }),
    { numRuns },
  );
});

Deno.test("(b) presentOnly preserves reachability between present nodes", () => {
  fc.assert(
    fc.property(graphArb, (g) => {
      const p = presentOnly(g);
      for (const n of p.nodes.values()) assert(n.present);
      const present = [...g.nodes.values()]
        .filter((n) => n.present && n.ref !== g.root)
        .map((n) => n.ref);
      for (const a of present) {
        // reachable() includes the start; compare strictly-after-start sets.
        const full = new Set(
          [...reachable(g, [...g.edges.get(a)!])].filter((r) =>
            p.nodes.has(r) && r !== g.root && r !== a
          ),
        );
        const proj = new Set(
          [...reachable(p, [...p.edges.get(a)!])].filter((r) =>
            r !== p.root && r !== a
          ),
        );
        assertEquals([...proj].sort(), [...full].sort(), `from ${a}`);
      }
    }),
    { numRuns },
  );
});

const pkgName = fc.stringMatching(/^[a-z0-9][a-z0-9+.-]{0,12}$/);
const constraint = fc.constantFrom(
  "",
  " (>= 1.0)",
  " (<< 2:3.4-1)",
  " (= 1.2.3~rc1)",
);
const arch = fc.constantFrom("", ":any", ":amd64");

Deno.test("(c) parseDependsField extracts exactly the names", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.array(fc.tuple(pkgName, arch, constraint), {
          minLength: 1,
          maxLength: 3,
        }),
        { maxLength: 6 },
      ),
      (groups) => {
        const field = groups.map((alts) =>
          alts.map(([n, a, c]) => `${n}${a}${c}`).join(" | ")
        ).join(", ");
        assertEquals(
          parseDependsField(field),
          groups.map((alts) => alts.map(([n]) => n)),
        );
      },
    ),
    { numRuns },
  );
});

Deno.test("(d) pep503 is idempotent; nameKey folds PyPI noise", () => {
  fc.assert(
    fc.property(
      fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]{0,20}$/),
      (name) => {
        assertEquals(pep503(pep503(name)), pep503(name));
        const noisy = name.replace(/-/g, "_").toUpperCase();
        assertEquals(nameKey("pypi", noisy), nameKey("pypi", name));
      },
    ),
    { numRuns },
  );
});

Deno.test("(e) parseTarget round-trips npm and PyPI purls", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("npm", "pypi"),
      fc.option(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), { nil: undefined }),
      fc.stringMatching(/^[a-z][a-z0-9._-]{0,15}$/),
      fc.stringMatching(/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/),
      (eco, scope, name, version) => {
        const full = eco === "npm" && scope ? `@${scope}/${name}` : name;
        const purlName = eco === "npm" && scope ? `%40${scope}/${name}` : name;
        const t = parseTarget(`pkg:${eco}/${purlName}@${version}`);
        assertEquals(t.kind, "package");
        if (t.kind !== "package") return;
        assertEquals([t.ecosystem, t.name, t.version], [eco, full, version]);
      },
    ),
    { numRuns },
  );
});
