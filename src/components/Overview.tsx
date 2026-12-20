import { useEffect, useMemo, useState } from "react";
import {
  ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip,
  PieChart, Pie, Cell, CartesianGrid,
} from "recharts";
import type { RangeKey, HourRangeKey, Granularity } from "../aggregate";
import { modelColor, RANGES, HOUR_RANGES } from "../aggregate";
import { allocateWallet } from "../wallet";
import { fetchWallet, fetchOverview, type OverviewResponse } from "../api";
import type { PricingTable } from "../pricing";
import { fmtTokens, fmtUsd } from "../pricing";
import { useViewSetting } from "../useViewSetting";

type ModelViewMode = "simple" | "broken-out";

export default function Overview({
  tick, pricing,
}: {
  /** Changes on every refresh. */
  tick: number;
  pricing: PricingTable;
}) {
  // Time granularity for the trend chart, plus a remembered range per mode.
  const [gran, setGran] = useViewSetting<Granularity>(
    "overviewGranularity", "granularity", ["day", "hour"], "day"
  );
  const [dayRange, setDayRange] = useViewSetting<RangeKey>(
    "overviewDayRange", "range", RANGES.map((r) => r.key), "1m"
  );
  const [hourRange, setHourRange] = useViewSetting<HourRangeKey>(
    "overviewHourRange", "range", HOUR_RANGES.map((r) => r.key), "24h"
  );
  const [modelView, setModelView] = useViewSetting<ModelViewMode>(
    "overviewModelView", "modelView", ["simple", "broken-out"], "broken-out"
  );

  const [basis, setBasis] = useViewSetting<"api" | "wallet">(
    "overviewCostBasis", "costBasis", ["api", "wallet"], "api"
  );
  const wallet = basis === "wallet";
  const resetView = () => {
    const url = new URL(window.location.href);
    for (const key of ["granularity", "range", "modelView", "costBasis"]) url.searchParams.delete(key);
    window.history.replaceState(window.history.state, "", url);
    localStorage.removeItem("overviewGranularity");
    localStorage.removeItem("overviewDayRange");
    localStorage.removeItem("overviewHourRange");
    localStorage.removeItem("overviewModelView");
    localStorage.removeItem("overviewCostBasis");
    setBasis("api");
    setGran("day");
    setDayRange("1m");
    setHourRange("24h");
    setModelView("broken-out");
  };

  const activeRange =
    gran === "hour"
      ? HOUR_RANGES.find((r) => r.key === hourRange)!
      : RANGES.find((r) => r.key === dayRange)!;
  // Suffix appended to windowed card/chart labels (blank only for daily all-time).
  const suffix =
    gran === "day" && dayRange === "all" ? "" : ` (${activeRange.label})`;

  // Totals, buckets and tables are computed server-side for exactly this view.
  const [result, setResult] = useState<{
    key: string; data: OverviewResponse; allocation: ReturnType<typeof allocateWallet> | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const viewKey = [basis, gran, activeRange.key].join("/");
  useEffect(() => {
    const ctl = new AbortController();
    const visible = fetchOverview({ granularity: gran, range: activeRange.key }, pricing, ctl.signal);
    const history = wallet && activeRange.key !== "all"
      ? fetchOverview({ granularity: "day", range: "all" }, pricing, ctl.signal) : visible;
    Promise.all([visible, history, wallet ? fetchWallet(ctl.signal) : null])
      .then(([data, all, ledger]) => {
        if (ctl.signal.aborted) return;
        const allocation = ledger ? allocateWallet(ledger.data?.charges ?? [], all.buckets, data.buckets) : null;
        setResult({ key: viewKey, data, allocation });
        setError(null);
      })
      .catch((e) => {
        if (!ctl.signal.aborted) { setResult(null); setError(String(e?.message ?? e)); }
      });
    return () => ctl.abort();
  }, [gran, activeRange.key, pricing, tick, wallet, viewKey]);

  const current = result?.key === viewKey ? result : null;
  const data = current?.data;
  const allocation = current?.allocation;
  const buckets = allocation?.buckets ?? data?.buckets ?? EMPTY;
  const models = allocation?.models ?? data?.models ?? EMPTY;
  const matched = allocation?.models.some(m => m.matched);
  const projects = data?.projects ?? EMPTY;
  const tools = data?.tools ?? EMPTY;

  // Only models that actually cost something feed the donut.
  const pieModels = useMemo(() => models.filter((m) => m.cost > 0), [models]);
  const pieSegments = useMemo(
    () =>
      pieModels.flatMap((m) => [
        { key: `${m.model}:cache`, model: m.model, kind: "Cached input" as const, cost: m.cacheCost },
        { key: `${m.model}:input`, model: m.model, kind: "Input" as const, cost: m.inputCost },
        { key: `${m.model}:output`, model: m.model, kind: "Output" as const, cost: m.outputCost },
      ]).filter((part) => part.cost > 0),
    [pieModels]
  );

  const totals = data?.totals ?? ZERO_TOTALS;
  const costLastHour = data?.costLastHour ?? 0;

  const modelNames = useMemo(() => {
    const set = new Set<string>();
    for (const d of buckets) Object.keys(d.byModel).forEach((m) => set.add(m));
    return [...set];
  }, [buckets]);

  // One name->color map shared by the trend bars, the bar tooltip (via bar fill),
  // the donut, and the table — so a model is the same color everywhere. Assign
  // each model a color exactly once; modelColor uses MODEL_COLORS by name when
  // known, else a fallback by this single global index (cost-desc, then any
  // bucket-only models), avoiding the per-chart index drift that gave the same
  // fallback model different colors in different charts.
  const colorOf = useMemo(() => {
    const map: Record<string, string> = {};
    let i = 0;
    for (const m of models) if (!(m.model in map)) map[m.model] = modelColor(m.model, i++);
    for (const m of modelNames) if (!(m in map)) map[m] = modelColor(m, i++);
    return map;
  }, [models, modelNames]);

  const chartData = useMemo(
    () =>
      buckets.map((d) => ({
        label: d.label,
        // Sparse rows: only the models active in this bucket. Recharts stacks a
        // missing key as 0, and each bar copies its row, so dense rows made
        // the "All" chart (65 models x 177 days) use gigabytes of memory.
        ...Object.fromEntries(
          Object.entries(d.byModel).flatMap(([m, c]) => [
            [m, c.cache + c.input + c.output],
            [`${m}:cache`, c.cache],
            [`${m}:input`, c.input],
            [`${m}:output`, c.output],
          ])
        ),
      })),
    [buckets]
  );
  // Recharts keeps per-bar animation state; on big charts (e.g. "All", broken
  // out) that costs hundreds of MB, which is too much for a phone.
  const animate = chartData.length * modelNames.length < 2000;
  // Thin x-axis ticks when there are many buckets (e.g. up to 168 hourly bars).
  const tickInterval = chartData.length > 24 ? Math.ceil(chartData.length / 16) : 0;
  // A week is readable horizontally. Longer daily ranges need rotation so the
  // month/year labels remain legible instead of colliding or being mistaken
  // for hourly timestamps.
  const rotateDailyLabels = gran === "day" && dayRange !== "1w";
  const xAxisAngle = gran === "hour" || rotateDailyLabels ? -35 : 0;
  const xAxisHeight = xAxisAngle === 0 ? 30 : 64;

  return (
    <div className="page">
      <div className="range-bar">
        <button className={gran === "day" ? "active" : ""} onClick={() => setGran("day")}>Daily</button>
        <button className={gran === "hour" ? "active" : ""} onClick={() => setGran("hour")}>Hourly</button>
        <span className="range-sep" />
        {(gran === "hour" ? HOUR_RANGES : RANGES).map((r) => {
          const selected = gran === "hour" ? hourRange === r.key : dayRange === r.key;
          return (
            <button
              key={r.key}
              className={selected ? "active" : ""}
              onClick={() =>
                gran === "hour"
                  ? setHourRange(r.key as HourRangeKey)
                  : setDayRange(r.key as RangeKey)
              }
            >
              {r.label}
            </button>
          );
        })}
        <span className="range-sep" />
        <span className="range-label">Model view</span>
        <button
          type="button"
          className={modelView === "simple" ? "active" : ""}
          aria-pressed={modelView === "simple"}
          onClick={() => setModelView("simple")}
        >
          Simple
        </button>
        <button
          type="button"
          className={modelView === "broken-out" ? "active" : ""}
          aria-pressed={modelView === "broken-out"}
          onClick={() => setModelView("broken-out")}
        >
          Broken out
        </button>
        <span className="range-sep" />
        <span className="range-label">Model cost</span>
        <button aria-pressed={!wallet} className={!wallet ? "active" : ""} onClick={() => setBasis("api")}>API prices</button>
        <button aria-pressed={wallet} className={wallet ? "active" : ""} onClick={() => setBasis("wallet")}>Wallet estimate</button>
        <button className="reset-view" type="button" onClick={resetView}>Reset view</button>
      </div>

      {error && <div className="error-banner">Failed to load overview: {error}</div>}
      <div className="cards">
        {wallet && <Card label={`Est. out-of-wallet${suffix}`} value={!allocation ? "…" : matched ? walletUsd(allocation.total) : "—"} />}
        <Card label={`Est. API cost${suffix}`} value={data ? fmtUsd(totals.cost) : "…"} />
        <Card label="Est. API cost (last 1h)" value={data ? fmtUsd(costLastHour) : "…"} />
        <Card label={`Total tokens (incl. cache)${suffix}`} value={data ? fmtTokens(totals.allTok) : "…"} />
        <Card label={`User prompts${suffix}`} value={data ? totals.prompts.toLocaleString() : "…"} />
        <Card label={`Assistant messages${suffix}`} value={data ? totals.asst.toLocaleString() : "…"} />
        <Card label={`Tool calls${suffix}`} value={data ? totals.toolUses.toLocaleString() : "…"} />
        <Card label={`Subagent runs${suffix}`} value={data ? totals.subagents.toLocaleString() : "…"} />
        <Card label={`API errors${suffix}`} value={data ? totals.errors.toLocaleString() : "…"} />
      </div>

      <div className="panel">
        <h2>Estimated {wallet ? "out-of-wallet " : ""}cost per {gran === "hour" ? "hour" : "day"} (by model){suffix}</h2>
        {wallet && <p className="wallet-note">
          Each provider’s net payments are split by each model’s share of monthly API cost (Central Time).
          Short ranges show only their share. Estimates can change as usage and payments arrive.
          {" "}<a href="#/wallet">View payments</a>
          {allocation && !matched && <strong> No matching payments and priced usage in this range.</strong>}
          {allocation?.models.some(m => m.missing) && <> A dash means no allocation. * marks partial coverage. Unmatched payments and net credits stay in the ledger.</>}
        </p>}
        {modelView === "broken-out" && <ShadeLegend />}
        <ResponsiveContainer width="100%" height={gran === "hour" ? 310 : 280}>
          <BarChart data={chartData}>
            <CartesianGrid strokeDasharray="3 3" stroke="#333" />
            <XAxis
              dataKey="label"
              stroke="#888"
              fontSize={11}
              interval={tickInterval}
              angle={xAxisAngle}
              textAnchor={xAxisAngle === 0 ? "middle" : "end"}
              height={xAxisHeight}
            />
            <YAxis stroke="#888" fontSize={11} tickFormatter={(v) => "$" + v} />
            <Tooltip
              content={<BucketTooltip format={wallet ? walletUsd : fmtUsd} />}
              cursor={{ fill: "rgba(255,255,255,0.04)" }}
            />
            {modelView === "simple"
              ? modelNames.map((m) => (
                  <Bar key={m} dataKey={m} name={m} stackId="cost" isAnimationActive={animate} fill={colorOf[m]} />
                ))
              : modelNames.flatMap((m) => [
                  <Bar
                    key={`${m}:cache`}
                    dataKey={`${m}:cache`}
                    name={`${m} · Cached input`}
                    stackId="cost" isAnimationActive={animate}
                    fill={tokenShade(colorOf[m], "cache")}
                  />,
                  <Bar
                    key={`${m}:input`}
                    dataKey={`${m}:input`}
                    name={`${m} · Input`}
                    stackId="cost" isAnimationActive={animate}
                    fill={tokenShade(colorOf[m], "input")}
                  />,
                  <Bar
                    key={`${m}:output`}
                    dataKey={`${m}:output`}
                    name={`${m} · Output`}
                    stackId="cost" isAnimationActive={animate}
                    fill={tokenShade(colorOf[m], "output")}
                  />,
                ])}
          </BarChart>
        </ResponsiveContainer>
      </div>

      <div className="panel-row">
        <div className="panel half">
          <h2>{wallet ? "Estimated out-of-wallet cost" : "Cost"} by model{suffix}</h2>
          {modelView === "broken-out" && <ShadeLegend />}
          <ResponsiveContainer width="100%" height={260}>
            <PieChart>
              {modelView === "simple" ? (
                <Pie
                  data={pieModels}
                  dataKey="cost"
                  nameKey="model"
                  innerRadius={55}
                  outerRadius={95}
                  paddingAngle={2}
                >
                  {pieModels.map((model) => (
                    <Cell key={model.model} fill={colorOf[model.model]} />
                  ))}
                </Pie>
              ) : (
                <Pie
                  data={pieSegments}
                  dataKey="cost"
                  nameKey="key"
                  innerRadius={55}
                  outerRadius={95}
                  paddingAngle={2}
                >
                  {pieSegments.map((part) => (
                    <Cell
                      key={part.key}
                      fill={tokenShade(
                        colorOf[part.model],
                        part.kind === "Cached input" ? "cache" : part.kind.toLowerCase() as "input" | "output"
                      )}
                    />
                  ))}
                </Pie>
              )}
              <Tooltip
                contentStyle={{ background: "#1c1f26", border: "1px solid #333" }}
                formatter={(v: any, _name: any, item: any) => [
                  (wallet ? walletUsd : fmtUsd)(Number(v)),
                  item.payload.kind
                    ? `${item.payload.model} · ${item.payload.kind}`
                    : item.payload.model,
                ]}
              />
            </PieChart>
          </ResponsiveContainer>
          <table className="mini">
            <thead>
              <tr><th>Model</th><th>API calls</th><th>Tokens</th><th>{wallet ? "Wallet estimate" : "Est. cost"}</th></tr>
            </thead>
            <tbody>
              {models.map((m) => (
                <tr key={m.model}>
                  <td>
                    {modelView === "simple" ? (
                      <span
                        className="legend-swatch"
                        style={{ background: colorOf[m.model] }}
                        aria-hidden="true"
                      />
                    ) : (
                      <ModelShadeSwatch color={colorOf[m.model]} />
                    )}
                    {m.model}
                  </td>
                  <td>{m.calls.toLocaleString()}</td>
                  <td>{fmtTokens(m.tokens)}</td>
                  <td>{"matched" in m
                    ? m.matched ? walletUsd(m.cost) + ("missing" in m && m.missing ? " *" : "") : "—"
                    : fmtUsd(m.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="panel half">
          <h2>API cost by project (top 12){suffix}</h2>
          <ResponsiveContainer width="100%" height={Math.max(260, projects.length * 30)}>
            <BarChart data={projects} layout="vertical" margin={{ left: 30 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="#333" />
              <XAxis type="number" stroke="#888" fontSize={11} tickFormatter={(v) => "$" + v} />
              <YAxis type="category" dataKey="project" stroke="#888" fontSize={11} width={170} />
              <Tooltip
                contentStyle={{ background: "#1c1f26", border: "1px solid #333" }}
                formatter={(v: any) => fmtUsd(Number(v))}
              />
              <Bar dataKey="cost" fill="#e8714a" radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </div>

      <div className="panel">
        <h2>Most used tools{suffix}</h2>
        <ResponsiveContainer width="100%" height={260}>
          <BarChart data={tools}>
            <CartesianGrid strokeDasharray="3 3" stroke="#333" />
            <XAxis dataKey="tool" stroke="#888" fontSize={11} angle={-30} textAnchor="end" height={70} />
            <YAxis stroke="#888" fontSize={11} />
            <Tooltip contentStyle={{ background: "#1c1f26", border: "1px solid #333" }} />
            <Bar dataKey="count" fill="#4aa3e8" radius={[4, 4, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

const walletUsd = (cost: number) => cost > 0 && cost < 0.01 ? "<$0.01" : "$" + cost.toFixed(2);
const EMPTY: never[] = [];
const ZERO_TOTALS = {
  cost: 0, allTok: 0, prompts: 0, asst: 0, subagents: 0, errors: 0, toolUses: 0, sessions: 0,
};

// Tooltip for the per-bucket cost chart (daily or hourly). In broken-out mode,
// keep the three token-cost lines together in one stable group per model instead of
// independently sorting cache/input/output values and scattering a model across
// the tooltip. Simple mode keeps the compact value-sorted list.
function BucketTooltip({ active, payload, label, format }: any) {
  if (!active || !Array.isArray(payload)) return null;

  const grouped = new Map<string, {
    model: string;
    cache: number;
    input: number;
    output: number;
    color: string;
  }>();
  for (const item of payload) {
    const match = typeof item?.dataKey === "string"
      ? item.dataKey.match(/^(.*):(cache|input|output)$/)
      : null;
    if (!match) continue;
    const [, model, kind] = match;
    const row = grouped.get(model) ?? {
      model, cache: 0, input: 0, output: 0, color: item.color || item.fill || "#777777",
    };
    row[kind as TokenShadeKind] = Number(item.value) || 0;
    if (kind === "input") row.color = item.color || item.fill || row.color;
    grouped.set(model, row);
  }

  if (grouped.size > 0) {
    const modelRows = [...grouped.values()].filter(
      (row) => row.cache + row.input + row.output > 0
    );
    if (modelRows.length === 0) return null;
    const total = modelRows.reduce(
      (sum, row) => sum + row.cache + row.input + row.output,
      0
    );
    const value = (cost: number) => cost > 0 ? format(cost) : "—";
    return (
      <div className="chart-tooltip chart-tooltip-breakdown">
        <div className="tt-head">{label}</div>
        {modelRows.map((row) => (
          <div className="tt-model-group" key={row.model}>
            <div className="tt-row tt-model-heading">
              <span className="tt-name">
                <ModelShadeSwatch color={row.color} />
                {row.model}
              </span>
              <span className="tt-val">{format(row.cache + row.input + row.output)}</span>
            </div>
            {(["cache", "input", "output"] as const).map((kind) => (
              <div className="tt-row tt-token-line" key={kind}>
                <span className="tt-name">
                  <span className="legend-swatch" style={{ background: tokenShade(row.color, kind) }} />
                  {kind === "cache" ? "Cached input" : kind === "input" ? "Input" : "Output"}
                </span>
                <span className="tt-val">{value(row[kind])}</span>
              </div>
            ))}
          </div>
        ))}
        <div className="tt-row tt-total">
          <span>All models</span>
          <span className="tt-val">{format(total)}</span>
        </div>
      </div>
    );
  }

  const rows = payload
    .filter((p: any) => (p?.value ?? 0) > 0)
    .sort((a: any, b: any) => b.value - a.value);
  if (rows.length === 0) return null;
  const total = rows.reduce((s: number, p: any) => s + p.value, 0);
  return (
    <div className="chart-tooltip">
      <div className="tt-head">{label}</div>
      {rows.map((p: any) => (
        <div className="tt-row" key={p.name}>
          <span className="tt-name">
            <span className="legend-swatch" style={{ background: p.color || p.fill }} />
            {p.name}
          </span>
          <span className="tt-val">{format(p.value)}</span>
        </div>
      ))}
      {rows.length > 1 && (
        <div className="tt-row tt-total">
          <span className="tt-name">total</span>
          <span className="tt-val">{format(total)}</span>
        </div>
      )}
    </div>
  );
}

function mixHex(color: string, target: "#000000" | "#ffffff", amount: number): string {
  const value = color.replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(value)) return color;
  const to = target === "#ffffff" ? 255 : 0;
  const channels = [0, 2, 4].map((offset) => {
    const from = Number.parseInt(value.slice(offset, offset + 2), 16);
    return Math.round(from + (to - from) * amount).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

type TokenShadeKind = "cache" | "input" | "output";

function tokenShade(color: string, kind: TokenShadeKind): string {
  if (kind === "cache") return mixHex(color, "#000000", 0.38);
  if (kind === "output") return mixHex(color, "#ffffff", 0.34);
  return color;
}

function ModelShadeSwatch({ color }: { color: string }) {
  return (
    <span className="model-shade-swatch" aria-hidden="true">
      <span style={{ background: tokenShade(color, "cache") }} />
      <span style={{ background: tokenShade(color, "input") }} />
      <span style={{ background: tokenShade(color, "output") }} />
    </span>
  );
}

function ShadeLegend() {
  return (
    <div className="shade-legend" aria-label="Token cost shade legend">
      <span><span className="shade-key shade-key-cache" />Cached input</span>
      <span><span className="shade-key shade-key-input" />Input</span>
      <span><span className="shade-key shade-key-output" />Output</span>
    </div>
  );
}

function Card({ label, value }: { label: string; value: string }) {
  return (
    <div className="card">
      <div className="card-value">{value}</div>
      <div className="card-label">{label}</div>
    </div>
  );
}
