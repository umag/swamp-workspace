import { useEffect, useMemo, useState } from "react";
import { useRequest, useSwamp } from "@swamp-club/app-sdk/react";
import {
  Badge,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@swamp-club/ui";
import { Timeline } from "./sbom/Timeline.tsx";
import { FindingsMap } from "./sbom/FindingsMap.tsx";
import { TargetTree } from "./sbom/TargetTree.tsx";
import {
  buildTargetTree,
  findNode,
  pathTo,
  totals,
  type TreeNode,
} from "./sbom/tree.ts";
import {
  assetOfPoint,
  BUCKET_COLOR,
  BUCKET_LABEL,
  BUCKETS,
  diffSnapshots,
  type Finding,
  type ScanPoint,
  SEVERITY_COLOR,
  severityParts,
  type Snapshot,
  toScanPoints,
  total,
  versionAt,
  versionChanges,
} from "./sbom/model.ts";

const MODEL = "sbom";

const POINTS_SELECT =
  '{"name": name, "version": version, "createdAt": createdAt, "runId": workflowRunId, "workflowName": workflowName, "target": attributes.target, "components": attributes.present, "bySeverity": attributes.vulns.bySeverity, "buckets": has(attributes.triage) ? attributes.triage.buckets : null, "runningKernel": has(attributes.host) ? attributes.host.runningKernel : null, "asset": has(attributes.asset) ? attributes.asset : null, "placement": has(attributes.placement) ? attributes.placement : null}';

interface ActionRow {
  bucket: string;
  action: string;
  findings: number;
  uniqueVulns: number;
  critical: number;
  high: number;
}

function parseContent<T>(content: string | undefined): T | null {
  if (!content) return null;
  try {
    return JSON.parse(content) as T;
  } catch {
    return null;
  }
}

/** Content of the version of `dataName` written by the scan at `at`. */
function useVersionedContent<T>(dataName: string | null, at: string | null) {
  const versions = useRequest(
    "data.versions",
    { modelIdOrName: MODEL, dataName: dataName ?? "" },
    { enabled: dataName !== null },
  );
  const v = dataName && at && versions.data
    ? versionAt(versions.data.data.versions, at)
    : undefined;
  const got = useRequest(
    "data.get",
    {
      modelIdOrName: MODEL,
      dataName: dataName ?? "",
      version: v,
      includeContent: true,
    },
    { enabled: v !== undefined },
  );
  return {
    version: v,
    loading: dataName !== null && v !== undefined && got.data === null,
    value: v !== undefined ? parseContent<T>(got.data?.data.content) : null,
    missing: versions.data !== null && v === undefined,
  };
}

export function App() {
  const { app, connected } = useSwamp();
  const pointsQ = useRequest("data.query", {
    predicate: `modelName == "${MODEL}" && specName == "sbom" && version >= 0`,
    select: POINTS_SELECT,
    limit: 5000,
  });
  const allPoints = useMemo(() => {
    const p = pointsQ.data?.data.projected;
    return [
      ...toScanPoints(p && p.shape === "map" ? p.rows : []).values(),
    ].flat();
  }, [pointsQ.data]);
  const tree = useMemo(() => buildTargetTree(allPoints), [allPoints]);
  const [nodeId, setNodeId] = useState<string | null>(null);
  // A software node is "sw:<target>|<name>": its container, with the map
  // narrowed to that software.
  const sw = nodeId?.startsWith("sw:")
    ? /^sw:(.*)\|([^|]*)$/.exec(nodeId)
    : null;
  const nodeKey = sw ? `c:${sw[1]}` : nodeId ?? tree.children[0]?.id ?? "";
  const node: TreeNode | undefined = findNode(tree, nodeKey);
  const nodePath = pathTo(tree, nodeKey);
  const label = nodePath.length > 0
    ? [...nodePath.map((id) => findNode(tree, id)!.label), ...(sw ? [sw[2]] : [])]
      .join(" / ")
    : "Select a host, project or container";
  const detailTarget = node?.target;
  const points: ScanPoint[] = useMemo(() => {
    if (!detailTarget) return [];
    const mine = allPoints.filter((p) => p.target === detailTarget);
    const names = new Set(mine.map((p) => assetOfPoint(p).name));
    // This target's scans, plus image scans of the same software as the
    // baseline before it was observed running.
    return allPoints
      .filter((p) =>
        p.target === detailTarget ||
        (assetOfPoint(p).observed !== "running" &&
          names.has(assetOfPoint(p).name))
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [allPoints, detailTarget]);
  const [sel, setSel] = useState<number | null>(null);
  const selected = sel === null || sel >= points.length
    ? points.length - 1
    : sel;
  useEffect(() => setSel(null), [detailTarget]);
  const [tab, setTab] = useState("actions");
  const point = points[selected];
  const changes = versionChanges(points);
  const upgrade = changes.find((c) => c.index === selected);
  // Compare with the scan the version change is measured against, else
  // the previous scan in time.
  const prev = upgrade?.before ??
    (selected > 0 ? points[selected - 1] : undefined);

  const since = points[0]
    ? new Date(Date.parse(points[0].createdAt) - 86_400_000).toISOString()
    : "30d";
  const runsQ = useRequest("workflow.run.search", { since, limit: 500 });
  const runs = (runsQ.data?.data.results ?? [])
    .filter((r) =>
      r.startedAt && r.triggerSource !== "schedule" &&
      !["sbom-scan", "sbom-diff", "traefik-status"].includes(r.workflowName)
    )
    .map((r) => ({
      runId: r.runId,
      workflowName: r.workflowName,
      startedAt: r.startedAt!,
      status: r.status,
    }));

  const summaryQ = useRequest(
    "data.query",
    {
      predicate: point
        ? `modelName == "${MODEL}" && specName == "sbom" && name == "${point.key}" && version == ${point.version}`
        : "false",
    },
    { enabled: point !== undefined },
  );
  const summary = summaryQ.data?.data.results[0]?.attributes as
    | Record<string, unknown>
    | undefined;
  const triage = summary?.triage as
    | { actions: ActionRow[] }
    | undefined;
  const host = summary?.host as
    | {
      runningKernel: string;
      kernelBuild: string;
      kernels: Array<
        { release: string; running: boolean; uniqueVulns: number; critical: number; high: number }
      >;
      obsolete: string[];
      upgradable: Array<{ name: string; installed: string; candidate: string }>;
      modules?: { loaded: string[]; disabled: string[] };
    }
    | undefined;

  const triageFile = useVersionedContent<{ findings: Finding[] }>(
    point ? `${point.key}.triage` : null,
    point?.createdAt ?? null,
  );
  const snapNow = useVersionedContent<Snapshot>(
    point ? `${point.key}.snap` : null,
    point?.createdAt ?? null,
  );
  const snapPrev = useVersionedContent<Snapshot>(
    prev ? `${prev.key}.snap` : null,
    prev?.createdAt ?? null,
  );
  const diff = snapNow.value && snapPrev.value
    ? diffSnapshots(snapPrev.value, snapNow.value)
    : null;

  const [pick, setPick] = useState<string | null>(null);
  useEffect(() => {
    if (sw) {
      setPick(sw[2]);
      setTab("map");
    } else setPick(null);
  }, [nodeId]);
  const picked = (triageFile.value?.findings ?? []).filter((f) =>
    pick !== null && (f.component === pick || f.via === pick)
  );

  return (
    <main className="flex flex-col gap-4 p-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-bold">{app.title}</h1>
          <TargetTree
            model={MODEL}
            tree={tree}
            selected={nodeId ?? nodeKey}
            label={label}
            path={nodePath}
            onSelect={setNodeId}
          />
        </div>
        <Badge>{connected ? "Connected" : "Reconnecting"}</Badge>
      </header>

      {pointsQ.error && <p className="text-sm">{pointsQ.error}</p>}
      {pointsQ.data && allPoints.length === 0 && (
        <p className="text-sm text-muted-foreground">
          No scans yet. Run the sbom-scan workflow.
        </p>
      )}

      {node && node.children.length > 0 && (
        <Overview node={node} onSelect={setNodeId} />
      )}

      {point && (
        <Card>
          <CardHeader>
            <CardTitle>
              Timeline · {points.length} scans · {changes.length} version changes · click a scan to travel back
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Timeline
              points={points}
              runs={runs}
              changes={changes}
              selected={selected}
              onSelect={setSel}
            />
            <p className="mt-2 text-xs text-muted-foreground">
              Showing {assetOfPoint(point).version || "scan"} ({assetOfPoint(point).observed === "running" ? "observed running" : point.target}) of {point.createdAt.replace("T", " ").slice(0, 19)}Z
              {selected === points.length - 1 ? " (latest)" : ""} ·{" "}
              {total(point).toLocaleString()} matches ·{" "}
              {severityParts(point).map(([s, n]) => (
                <span key={s} className="mr-2">
                  <i className="mr-1 inline-block h-2 w-2 rounded-sm" style={{ background: SEVERITY_COLOR[s] }} />
                  {s} {n.toLocaleString()}
                </span>
              ))}
            </p>
          </CardContent>
        </Card>
      )}

      {point && (
        <section className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
          {BUCKETS.map((b) => (
            <Card key={b}>
              <CardHeader>
                <CardTitle className="flex items-center gap-2 font-medium text-muted-foreground">
                  <i className="inline-block h-2 w-2 rounded-sm" style={{ background: BUCKET_COLOR[b] }} />
                  {BUCKET_LABEL[b]}
                </CardTitle>
                <div className="text-2xl font-bold tabular-nums">
                  {point.buckets ? (point.buckets[b]?.uniqueVulns ?? 0).toLocaleString() : "–"}
                </div>
                <div className="text-xs text-muted-foreground">
                  {point.buckets ? `${(point.buckets[b]?.findings ?? 0).toLocaleString()} findings` : "not triaged (older scan)"}
                </div>
              </CardHeader>
            </Card>
          ))}
        </section>
      )}

      {point && (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="actions">Actions</TabsTrigger>
            <TabsTrigger value="map">Map</TabsTrigger>
            <TabsTrigger value="changes">Changes</TabsTrigger>
            {host && <TabsTrigger value="host">Host</TabsTrigger>}
          </TabsList>

          <TabsContent value="actions">
            <Card>
              <CardContent className="pt-4">
                {!triage && <p className="text-sm text-muted-foreground">This scan predates triage.</p>}
                {triage && (
                  <table className="w-full text-sm">
                    <thead className="text-left text-xs text-muted-foreground">
                      <tr>
                        <th className="py-1">Bucket</th>
                        <th>Action</th>
                        <th className="text-right">Critical</th>
                        <th className="text-right">High</th>
                        <th className="text-right">Unique vulns</th>
                      </tr>
                    </thead>
                    <tbody>
                      {triage.actions.map((a) => (
                        <tr key={`${a.bucket}-${a.action}`} className="border-t border-border">
                          <td className="py-1">
                            <span className="inline-flex items-center gap-1">
                              <i className="inline-block h-2 w-2 rounded-sm" style={{ background: BUCKET_COLOR[a.bucket as keyof typeof BUCKET_COLOR] }} />
                              {BUCKET_LABEL[a.bucket as keyof typeof BUCKET_LABEL] ?? a.bucket}
                            </span>
                          </td>
                          <td className="font-mono text-xs">{a.action}</td>
                          <td className="text-right tabular-nums">{a.critical || ""}</td>
                          <td className="text-right tabular-nums">{a.high || ""}</td>
                          <td className="text-right tabular-nums">{a.uniqueVulns.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="map">
            <Card>
              <CardContent className="pt-4">
                {triageFile.loading && <p className="text-sm text-muted-foreground">Loading findings…</p>}
                {triageFile.missing && <p className="text-sm text-muted-foreground">This scan predates triage.</p>}
                {triageFile.value && (
                  <FindingsMap findings={triageFile.value.findings} onPick={(n) => setPick(n)} />
                )}
                {pick && (
                  <div className="mt-3">
                    <div className="mb-1 text-sm font-medium">
                      {pick} · {picked.length} findings{" "}
                      <button type="button" className="text-xs underline" onClick={() => setPick(null)}>clear</button>
                    </div>
                    <table className="w-full text-xs">
                      <tbody>
                        {picked.slice(0, 200).map((f) => (
                          <tr key={`${f.id}-${f.ref}`} className="border-t border-border align-top">
                            <td className="py-1 pr-2">
                              <i className="mr-1 inline-block h-2 w-2 rounded-sm" style={{ background: SEVERITY_COLOR[f.severity] }} />
                              {f.id}
                            </td>
                            <td className="pr-2">{f.component}</td>
                            <td className="pr-2 font-mono">{f.action}</td>
                            <td className="text-muted-foreground">{f.evidence.join(" · ")}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          <TabsContent value="changes">
            <Card>
              <CardContent className="pt-4 text-sm">
                {upgrade && (
                  <div className="mb-3 rounded-md border border-border p-3">
                    <div className="font-medium">
                      Version change {upgrade.from || "?"} → {upgrade.to || "?"}
                      {upgrade.kind === "baseline" && (
                        <span className="ml-2 text-xs font-normal text-muted-foreground">
                          compared with the last image scan before it was first observed running
                        </span>
                      )}
                    </div>
                    <div className="text-xs">
                      {total(upgrade.before).toLocaleString()} → {total(upgrade.after).toLocaleString()} matches ·{" "}
                      {Object.entries(upgrade.delta).map(([s, d]) => (
                        <span key={s} className="mr-2">
                          <i className="mr-1 inline-block h-2 w-2 rounded-sm" style={{ background: SEVERITY_COLOR[s] }} />
                          {s} {d > 0 ? `+${d}` : d}
                        </span>
                      ))}
                    </div>
                    {diff && (
                      <div className="text-xs text-muted-foreground">
                        fixed by this change: {diff.vulnsGone.length} vulnerabilities ({diff.vulnsGone.filter((v) => v.severity === "Critical").length} critical, {diff.vulnsGone.filter((v) => v.severity === "High").length} high); new: {diff.vulnsNew.length}
                      </div>
                    )}
                  </div>
                )}
                {!prev && <p className="text-muted-foreground">First scan of this target: nothing to compare.</p>}
                {prev && !diff && !snapNow.loading && !snapPrev.loading && (
                  <p className="text-muted-foreground">
                    No snapshot for {snapPrev.missing ? `the scan before (v${prev.version})` : `this scan (v${point.version})`}: snapshots started with triage.
                    Totals moved {total(prev).toLocaleString()} → {total(point).toLocaleString()}.
                  </p>
                )}
                {diff && (
                  <div className="grid gap-3 md:grid-cols-2">
                    <Change title="Host" items={diff.hostChanges} />
                    <Change title={`New vulnerabilities (${diff.vulnsNew.length})`} items={diff.vulnsNew.map((v) => `${v.severity} ${v.id} → ${BUCKET_LABEL[v.bucket]}`)} />
                    <Change title={`Gone (${diff.vulnsGone.length})`} items={diff.vulnsGone.map((v) => `${v.severity} ${v.id}`)} />
                    <Change title={`Moved bucket (${diff.bucketMoves.length})`} items={diff.bucketMoves.map((m) => `${m.severity} ${m.id}: ${BUCKET_LABEL[m.from]} → ${BUCKET_LABEL[m.to]}`)} />
                    <Change title={`Components added (${diff.componentsAdded.length})`} items={diff.componentsAdded} />
                    <Change title={`Components removed (${diff.componentsRemoved.length})`} items={diff.componentsRemoved} />
                  </div>
                )}
              </CardContent>
            </Card>
          </TabsContent>

          {host && (
            <TabsContent value="host">
              <Card>
                <CardContent className="grid gap-4 pt-4 text-sm md:grid-cols-2">
                  <div>
                    <div className="font-medium">Running kernel</div>
                    <div className="font-mono text-xs">{host.runningKernel}</div>
                    <div className="text-xs text-muted-foreground">{host.kernelBuild}</div>
                    <div className="mt-3 font-medium">Installed kernels</div>
                    {host.kernels.map((k) => (
                      <div key={k.release} className="font-mono text-xs">
                        {k.release} {k.running ? "(running)" : "(not running)"} · {k.uniqueVulns} CVEs, {k.critical} critical, {k.high} high
                      </div>
                    ))}
                    {host.modules && (
                      <>
                        <div className="mt-3 font-medium">Kernel modules</div>
                        <div className="text-xs">{host.modules.loaded.length} loaded · {host.modules.disabled.length} disabled</div>
                      </>
                    )}
                  </div>
                  <div>
                    <Change title={`Upgradable (${host.upgradable.length})`} items={host.upgradable.map((u) => `${u.name} ${u.installed} → ${u.candidate}`)} />
                    <Change title={`No repository offers (${host.obsolete.length})`} items={host.obsolete} />
                  </div>
                </CardContent>
              </Card>
            </TabsContent>
          )}
        </Tabs>
      )}
    </main>
  );
}

/** Totals and children of a host, project or service: latest scans only. */
function Overview(
  { node, onSelect }: { node: TreeNode; onSelect: (id: string) => void },
) {
  const t = totals(node);
  const rows = node.children.map((c) => ({ c, t: totals(c) }));
  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {node.label} · {t.targets} scanned targets ·{" "}
          {Object.values(t.bySeverity).reduce((a, b) => a + b, 0).toLocaleString()} matches
        </CardTitle>
        <div className="flex flex-wrap gap-3 text-xs">
          {BUCKETS.map((b) => (
            <span key={b} className="inline-flex items-center gap-1">
              <i className="inline-block h-2 w-2 rounded-sm" style={{ background: BUCKET_COLOR[b] }} />
              {BUCKET_LABEL[b]} {(t.buckets[b]?.uniqueVulns ?? 0).toLocaleString()}
            </span>
          ))}
        </div>
      </CardHeader>
      <CardContent>
        <table className="w-full text-sm">
          <thead className="text-left text-xs text-muted-foreground">
            <tr>
              <th className="py-1">Name</th>
              <th>Version</th>
              <th className="text-right">Targets</th>
              <th className="text-right">Critical</th>
              <th className="text-right">High</th>
              <th className="text-right">Fix now</th>
              <th className="text-right">Matches</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ c, t }) => (
              <tr
                key={c.id}
                className="cursor-pointer border-t border-border hover:bg-muted"
                onClick={() => onSelect(c.id)}
              >
                <td className="py-1">
                  <span className="mr-2 text-[10px] uppercase tracking-wide text-muted-foreground">{c.kind}</span>
                  {c.label}
                </td>
                <td className="text-xs text-muted-foreground">{c.version ?? ""}</td>
                <td className="text-right tabular-nums">{t.targets}</td>
                <td className="text-right tabular-nums">{t.bySeverity.Critical || ""}</td>
                <td className="text-right tabular-nums">{t.bySeverity.High || ""}</td>
                <td className="text-right tabular-nums">{t.buckets["fix-now"]?.uniqueVulns || ""}</td>
                <td className="text-right tabular-nums">
                  {Object.values(t.bySeverity).reduce((a, b) => a + b, 0).toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  );
}

function Change({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <div className="font-medium">{title}</div>
      {items.length === 0
        ? <div className="text-xs text-muted-foreground">none</div>
        : (
          <ul className="max-h-48 overflow-auto font-mono text-xs">
            {items.slice(0, 300).map((i) => <li key={i}>{i}</li>)}
            {items.length > 300 && <li>… {items.length - 300} more</li>}
          </ul>
        )}
    </div>
  );
}
