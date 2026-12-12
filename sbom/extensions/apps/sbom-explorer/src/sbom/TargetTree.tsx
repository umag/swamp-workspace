import { useMemo, useState } from "react";
import { useRequest } from "@swamp-club/app-sdk/react";
import { Popover, PopoverContent, PopoverTrigger } from "@swamp-club/ui";
import { type Finding, SEVERITY_COLOR } from "./model.ts";
import { softwareOf, totals, type TreeNode } from "./tree.ts";

const KIND_LABEL: Record<TreeNode["kind"], string> = {
  host: "host",
  group: "group",
  service: "service",
  container: "container",
  software: "software",
};

function Counts({ critical, high }: { critical: number; high: number }) {
  return (
    <span className="ml-auto flex shrink-0 gap-2 pl-3 text-xs tabular-nums">
      {critical > 0 && <span style={{ color: SEVERITY_COLOR.Critical }}>{critical}C</span>}
      {high > 0 && <span style={{ color: SEVERITY_COLOR.High }}>{high}H</span>}
    </span>
  );
}

function matches(n: TreeNode, q: string): boolean {
  if (q === "") return true;
  return `${n.label} ${n.version ?? ""}`.toLowerCase().includes(q) ||
    n.children.some((c) => matches(c, q));
}

/** Software under a container, read from its latest triage file on expand. */
function SoftwareRows(
  { model, scanKey, parentId, depth, selected, onSelect }: {
    model: string;
    scanKey: string;
    parentId: string;
    depth: number;
    selected: string | null;
    onSelect: (id: string) => void;
  },
) {
  const got = useRequest("data.get", {
    modelIdOrName: model,
    dataName: `${scanKey}.triage`,
    includeContent: true,
  });
  const software = useMemo(() => {
    const c = got.data?.data.content;
    if (!c) return null;
    try {
      return softwareOf((JSON.parse(c) as { findings: Finding[] }).findings);
    } catch {
      return [];
    }
  }, [got.data]);
  const pad = { paddingLeft: `${depth * 14 + 22}px` };
  if (got.error) return <div className="py-1 text-xs text-muted-foreground" style={pad}>no triage for this scan</div>;
  if (!software) return <div className="py-1 text-xs text-muted-foreground" style={pad}>loading software…</div>;
  if (software.length === 0) return <div className="py-1 text-xs text-muted-foreground" style={pad}>no findings</div>;
  return (
    <>
      {software.slice(0, 60).map((s) => {
        const id = `sw:${parentId.slice(2)}|${s.name}`;
        return (
          <button
            key={id}
            type="button"
            className={`flex w-full items-center rounded px-1 py-0.5 text-left text-xs hover:bg-muted ${selected === id ? "bg-muted font-medium" : ""}`}
            style={pad}
            onClick={() => onSelect(id)}
          >
            <i className="mr-2 inline-block h-2 w-2 shrink-0 rounded-sm" style={{ background: SEVERITY_COLOR[s.worst] }} />
            <span className="truncate font-mono">{s.name}</span>
            <span className="ml-2 text-muted-foreground">{s.uniqueVulns} vulns</span>
            <Counts critical={s.critical} high={s.high} />
          </button>
        );
      })}
      {software.length > 60 && (
        <div className="py-0.5 text-xs text-muted-foreground" style={pad}>… {software.length - 60} more in the Map tab</div>
      )}
    </>
  );
}

function Rows(
  { model, nodes, depth, open, toggle, selected, onSelect, q }: {
    model: string;
    nodes: TreeNode[];
    depth: number;
    open: Set<string>;
    toggle: (id: string) => void;
    selected: string | null;
    onSelect: (id: string) => void;
    q: string;
  },
) {
  return (
    <>
      {nodes.filter((n) => matches(n, q)).map((n) => {
        const t = totals(n);
        const expandable = n.children.length > 0 || n.kind === "container";
        const isOpen = open.has(n.id) || (q !== "" && n.children.length > 0);
        const latest = n.latest.length === 1 ? n.latest[0] : undefined;
        return (
          <div key={n.id}>
            <div
              className={`flex items-center rounded text-sm hover:bg-muted ${selected === n.id ? "bg-muted font-medium" : ""}`}
              style={{ paddingLeft: `${depth * 14}px` }}
            >
              <button
                type="button"
                aria-label={isOpen ? "collapse" : "expand"}
                className="w-5 shrink-0 text-center text-xs text-muted-foreground"
                onClick={() => expandable && toggle(n.id)}
              >
                {expandable ? (isOpen ? "▾" : "▸") : ""}
              </button>
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center py-0.5 text-left"
                onClick={() => onSelect(n.id)}
              >
                <span className="mr-2 shrink-0 text-[10px] uppercase tracking-wide text-muted-foreground">{KIND_LABEL[n.kind]}</span>
                <span className="truncate">{n.label}</span>
                {n.version && <span className="ml-2 truncate text-xs text-muted-foreground">{n.version}</span>}
                {n.kind !== "container" && n.kind !== "software" && (
                  <span className="ml-2 shrink-0 text-xs text-muted-foreground">{t.targets}</span>
                )}
                <Counts critical={t.bySeverity.Critical ?? 0} high={t.bySeverity.High ?? 0} />
              </button>
            </div>
            {isOpen && (
              <>
                <Rows model={model} nodes={n.children} depth={depth + 1} open={open} toggle={toggle} selected={selected} onSelect={onSelect} q={q} />
                {n.kind === "container" && latest && (
                  <SoftwareRows model={model} scanKey={latest.key} parentId={n.id} depth={depth + 1} selected={selected} onSelect={onSelect} />
                )}
              </>
            )}
          </div>
        );
      })}
    </>
  );
}

/** Drop-down tree: host → group → service → container → software. */
export function TargetTree(
  { model, tree, selected, label, path, onSelect }: {
    model: string;
    tree: TreeNode;
    selected: string | null;
    label: string;
    /** Ids from the root to the selection, opened when the tree opens. */
    path: string[];
    onSelect: (id: string) => void;
  },
) {
  const [isOpen, setOpen] = useState(false);
  const [open, setOpenIds] = useState<Set<string>>(
    () => new Set(tree.children.map((c) => c.id)),
  );
  const [q, setQ] = useState("");
  const toggle = (id: string) =>
    setOpenIds((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  return (
    <Popover
      open={isOpen}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setOpenIds((s) => new Set([...s, ...path.slice(0, -1)]));
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className="flex max-w-xl items-center gap-2 rounded-md border border-border bg-background px-2 py-1 text-sm"
        >
          <span className="truncate">{label}</span>
          <span className="text-xs text-muted-foreground">▾</span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[38rem] max-w-[95vw] p-2">
        <input
          className="mb-2 w-full rounded-md border border-border bg-background px-2 py-1 text-sm"
          placeholder="Filter hosts, projects, containers…"
          value={q}
          onChange={(e) => setQ(e.target.value.toLowerCase())}
        />
        <div className="max-h-[70vh] overflow-auto">
          <Rows
            model={model}
            nodes={tree.children}
            depth={0}
            open={open}
            toggle={toggle}
            selected={selected}
            onSelect={(id) => {
              onSelect(id);
              setOpen(false);
            }}
            q={q}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}
