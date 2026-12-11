import { useState } from "react";
import { scaleLinear, scaleTime } from "d3-scale";
import { area, stack } from "d3-shape";
import { max } from "d3-array";
import { timeFormat } from "d3-time-format";
import {
  AXIS_GRID,
  AXIS_TEXT,
  ChartTooltip,
  Legend,
  useChartWidth,
} from "../charts/chart_parts.tsx";
import {
  assetOfPoint,
  type ScanPoint,
  SEVERITIES,
  SEVERITY_COLOR,
  total,
  type VersionChange,
} from "./model.ts";

export interface RunMark {
  runId: string;
  workflowName: string;
  startedAt: string;
  status: string;
}

const HEIGHT = 240;
const M = { top: 30, right: 12, bottom: 22, left: 52 };
const fmt = timeFormat("%b %d %H:%M");

/**
 * Stacked severity counts per scan over time. Workflow runs that touched
 * the system are ticks along the top; clicking a scan selects it (time
 * travel) and every panel below follows.
 */
export function Timeline(
  { points, runs, changes, selected, onSelect }: {
    points: ScanPoint[];
    runs: RunMark[];
    changes: VersionChange[];
    selected: number;
    onSelect: (i: number) => void;
  },
) {
  const { ref, width } = useChartWidth();
  const [hover, setHover] = useState<
    { x: number; label: string; lines: string[] } | null
  >(null);
  if (points.length === 0) return null;
  const t = points.map((p) => Date.parse(p.createdAt));
  const lo = Math.min(...t, ...runs.map((r) => Date.parse(r.startedAt)));
  const hi = Math.max(...t);
  const pad = Math.max((hi - lo) * 0.04, 30 * 60_000);
  const x = scaleTime()
    .domain([new Date(lo - pad), new Date(hi + pad)])
    .range([M.left, width - M.right]);
  const y = scaleLinear()
    .domain([0, (max(points, total) ?? 1) * 1.08])
    .nice()
    .range([HEIGHT - M.bottom, M.top]);
  const keys = [...SEVERITIES].reverse();
  const rows = points.map((p) => {
    const r: Record<string, number> = { t: Date.parse(p.createdAt) };
    for (const s of SEVERITIES) r[s] = p.bySeverity[s] ?? 0;
    return r;
  });
  const series = stack<Record<string, number>>().keys(keys)(rows);
  const shape = area<[number, number] & { data: Record<string, number> }>()
    .x((d) => x(new Date(d.data.t)))
    .y0((d) => y(d[0]))
    .y1((d) => y(d[1]));
  const ticks = x.ticks(Math.max(2, Math.floor(width / 140)));

  return (
    <div ref={ref} className="relative">
      <Legend
        items={[
          ...SEVERITIES.map((s) => ({ label: s, color: SEVERITY_COLOR[s] })),
          { label: "workflow run", color: "var(--swamp-chart-label)" },
          { label: "version change", color: "var(--swamp-success)" },
        ]}
      />
      <svg width={width} height={HEIGHT} role="img" aria-label="Vulnerabilities over time">
        {y.ticks(4).map((v) => (
          <g key={v}>
            <line x1={M.left} x2={width - M.right} y1={y(v)} y2={y(v)} stroke={AXIS_GRID} />
            <text x={M.left - 6} y={y(v)} dy="0.32em" textAnchor="end" fontSize={10} fill={AXIS_TEXT}>
              {v.toLocaleString()}
            </text>
          </g>
        ))}
        {ticks.map((d) => (
          <text key={d.toISOString()} x={x(d)} y={HEIGHT - 6} textAnchor="middle" fontSize={10} fill={AXIS_TEXT}>
            {fmt(d)}
          </text>
        ))}
        {series.map((s) => (
          <path
            key={s.key}
            d={shape(s as never) ?? ""}
            fill={SEVERITY_COLOR[s.key]}
            fillOpacity={0.75}
          />
        ))}
        {runs.map((r) => {
          const rx = x(new Date(r.startedAt));
          return (
            <g
              key={r.runId}
              onMouseEnter={() =>
                setHover({
                  x: rx,
                  label: r.workflowName,
                  lines: [fmt(new Date(r.startedAt)), r.status],
                })}
              onMouseLeave={() => setHover(null)}
            >
              <line x1={rx} x2={rx} y1={M.top - 10} y2={HEIGHT - M.bottom} stroke={AXIS_TEXT} strokeDasharray="2 3" strokeOpacity={0.5} />
              <circle cx={rx} cy={M.top - 8} r={4} fill={r.status === "failed" ? "var(--swamp-danger)" : AXIS_TEXT} />
            </g>
          );
        })}
        {changes.map((c) => {
          const cx = x(new Date(c.after.createdAt));
          const fixed = Object.entries(c.delta).filter(([, d]) => d < 0)
            .map(([s, d]) => `${-d} ${s}`);
          const added = Object.entries(c.delta).filter(([, d]) => d > 0)
            .map(([s, d]) => `+${d} ${s}`);
          return (
            <g
              key={`chg-${c.index}`}
              onMouseEnter={() =>
                setHover({
                  x: cx,
                  label: `version ${c.from || "?"} → ${c.to || "?"}${c.kind === "baseline" ? " (vs earlier image scan)" : ""}`,
                  lines: [
                    fixed.length ? `fixed: ${fixed.join(", ")}` : "",
                    added.length ? `new: ${added.join(", ")}` : "",
                    `${total(c.before).toLocaleString()} → ${total(c.after).toLocaleString()} matches`,
                  ].filter((l) => l !== ""),
                })}
              onMouseLeave={() => setHover(null)}
            >
              <line x1={cx} x2={cx} y1={M.top - 22} y2={HEIGHT - M.bottom} stroke="var(--swamp-success)" strokeWidth={2} strokeOpacity={0.7} />
              <rect x={cx - 4} y={M.top - 28} width={Math.max(60, (c.to.length + 2) * 6.5)} height={16} rx={3} fill="var(--swamp-success)" />
              <text x={cx} y={M.top - 16} fontSize={10} fill="white">{`→ ${c.to || "?"}`}</text>
            </g>
          );
        })}
        {points.map((p, i) => {
          const px = x(new Date(p.createdAt));
          const on = i === selected;
          return (
            <g
              key={`${p.key}-${p.version}`}
              className="cursor-pointer"
              onClick={() => onSelect(i)}
              onMouseEnter={() =>
                setHover({
                  x: px,
                  label: `${assetOfPoint(p).version || p.target} · ${fmt(new Date(p.createdAt))}`,
                  lines: [
                    `${total(p).toLocaleString()} matches · ${p.components} components`,
                    ...(p.runningKernel ? [`kernel ${p.runningKernel}`] : []),
                    assetOfPoint(p).observed === "running"
                      ? "observed running"
                      : `image/artifact: ${p.target}`,
                    p.workflowName ? `from ${p.workflowName}` : "",
                  ].filter((l) => l !== ""),
                })}
              onMouseLeave={() => setHover(null)}
            >
              <rect x={px - 8} y={M.top} width={16} height={HEIGHT - M.top - M.bottom} fill="transparent" />
              <line x1={px} x2={px} y1={y(total(p))} y2={HEIGHT - M.bottom} stroke="currentColor" strokeOpacity={on ? 0.9 : 0.15} strokeWidth={on ? 2 : 1} />
              <circle cx={px} cy={y(total(p))} r={on ? 6 : 4} fill={assetOfPoint(p).observed === "running" ? "currentColor" : "var(--background)"} stroke="currentColor" strokeWidth={2} />
              <text x={px} y={y(total(p)) - 9} textAnchor="middle" fontSize={9} fill={AXIS_TEXT}>{assetOfPoint(p).version.slice(0, 18)}</text>
            </g>
          );
        })}
      </svg>
      {hover && (
        <ChartTooltip x={Math.min(hover.x + 8, width - 220)}>
          <div className="font-medium">{hover.label}</div>
          {hover.lines.map((l) => <div key={l}>{l}</div>)}
        </ChartTooltip>
      )}
    </div>
  );
}
