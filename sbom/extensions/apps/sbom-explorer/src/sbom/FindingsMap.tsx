import { useMemo, useState } from "react";
import { hierarchy, partition } from "d3-hierarchy";
import { useChartWidth } from "../charts/chart_parts.tsx";
import {
  BUCKET_COLOR,
  type Finding,
  buildMap,
  type MapNode,
  SEVERITY_COLOR,
} from "./model.ts";

const HEIGHT = 420;

/**
 * Icicle map of the findings: bucket → direct dependency (what you would
 * change) → component. Width = unique vulnerabilities. The bucket band is
 * coloured by bucket, deeper bands by their worst severity. Click a band to
 * zoom into it; click the top band to zoom out.
 */
export function FindingsMap(
  { findings, onPick }: {
    findings: Finding[];
    onPick: (name: string, depth: number) => void;
  },
) {
  const { ref, width } = useChartWidth(900);
  const [focus, setFocus] = useState<string[]>([]);
  const root = useMemo(() => buildMap(findings), [findings]);

  let node: MapNode = root;
  for (const name of focus) {
    node = node.children?.find((c) => c.name === name) ?? node;
  }
  const h = hierarchy(node).sum((d) => d.value ?? 0).sort((a, b) =>
    (b.value ?? 0) - (a.value ?? 0)
  );
  const laid = partition<MapNode>().size([width, HEIGHT]).padding(1)(h);
  const levels = Math.max(1, laid.height + 1);
  const band = HEIGHT / levels;

  return (
    <div ref={ref}>
      <div className="mb-2 flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
        <button type="button" className="underline" onClick={() => setFocus([])}>all findings</button>
        {focus.map((f, i) => (
          <span key={f}>
            {" › "}
            <button type="button" className="underline" onClick={() => setFocus(focus.slice(0, i + 1))}>
              {f}
            </button>
          </span>
        ))}
      </div>
      <svg width={width} height={HEIGHT} role="img" aria-label="Findings map">
        {laid.descendants().map((d) => {
          const w = d.x1 - d.x0;
          const y0 = d.depth * band;
          const isBucket = focus.length === 0 && d.depth === 1;
          const fill = d.depth === 0
            ? "var(--muted)"
            : isBucket && d.data.bucket
            ? BUCKET_COLOR[d.data.bucket]
            : SEVERITY_COLOR[d.data.worst ?? "Unknown"];
          return (
            <g
              key={`${d.depth}-${d.data.name}-${d.x0}`}
              className="cursor-pointer"
              onClick={() => {
                if (d.depth === 0) setFocus(focus.slice(0, -1));
                else if (d.children) {
                  setFocus([...focus, ...d.ancestors().reverse().slice(1).map((a) => a.data.name)]);
                } else onPick(d.data.name, d.depth + focus.length);
              }}
            >
              <title>
                {`${d.data.name}\n${(d.value ?? 0).toLocaleString()} unique vulns${d.data.worst ? ` · worst ${d.data.worst}` : ""}`}
              </title>
              <rect x={d.x0} y={y0} width={Math.max(0, w)} height={band - 1} fill={fill} fillOpacity={d.depth === 0 ? 1 : 0.85} rx={2} />
              {w > 46 && (
                <text x={d.x0 + 4} y={y0 + 14} fontSize={11} fill="white" style={{ pointerEvents: "none" }}>
                  {truncate(d.depth === 0 ? (focus.at(-1) ?? "all findings") : d.data.name, w / 6.5)}
                  {w > 120 && ` · ${(d.value ?? 0).toLocaleString()}`}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function truncate(s: string, n: number): string {
  const k = Math.max(3, Math.floor(n));
  return s.length > k ? `${s.slice(0, k - 1)}…` : s;
}
