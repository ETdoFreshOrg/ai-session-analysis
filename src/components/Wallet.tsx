import { useEffect, useMemo, useState } from "react";
import { fetchOverview, type OverviewResponse } from "../api";
import type { PricingTable } from "../pricing";
import { kinds, parseMonarch, providers, reconcile, type Charge } from "../wallet";

const key = "wallet.monarch.v1";
type Import = ReturnType<typeof parseMonarch>;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (cents: number) => usd.format(cents / 100);
function saved(): Import | null {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); }
  catch { return null; }
}

export default function Wallet({ tick, pricing }: { tick: number; pricing: PricingTable }) {
  const [data, setData] = useState(saved);
  const [days, setDays] = useState<OverviewResponse["buckets"]>([]);
  const [error, setError] = useState("");
  const [usageError, setUsageError] = useState("");
  const [month, setMonth] = useState("");
  const [provider, setProvider] = useState("");
  const [combined, setCombined] = useState(false);
  const [review, setReview] = useState(false);
  const [draft, setDraft] = useState<Import | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetchOverview({ granularity: "day", range: "all" }, pricing, controller.signal)
      .then(result => { setDays(result.buckets); setUsageError(""); })
      .catch(() => {
        if (!controller.signal.aborted) {
          setDays([]);
          setUsageError("Usage unavailable. Your imported transactions are still available.");
        }
      });
    return () => controller.abort();
  }, [tick, pricing]);

  function save(next: Import | null) {
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      setData(next);
      setDraft(null);
      setError("");
    } catch { setError("Unable to save changes in this browser."); }
  }
  function update(i: number, change: Partial<Charge>) {
    if (data) save({ ...data, charges: data.charges.map((c,j) => i === j ? { ...c, ...change } : c) });
  }

  const groups = useMemo(() => reconcile(data?.charges ?? [], days), [data, days]);
  const months = [...new Set([...groups.map(g => g.month), ...(data?.charges.map(c => c.date.slice(0,7)) ?? [])])].sort().reverse();
  const matches = (m: string, p: string) => (!month || month === m) && (!provider || provider === p);
  const rows = groups.filter(g => matches(g.month, g.provider));
  const monthly = new Map<string, typeof rows[number]>();
  for (const g of rows) {
    const total = monthly.get(g.month);
    if (!total) monthly.set(g.month, { ...g, provider: "All providers" });
    else {
      for (const field of ["paid", "refunds", "subscriptions", "count", "tokens", "estimate", "review", "unclassified"] as const)
        total[field] += g[field];
    }
  }
  const sum = (field: "paid" | "refunds" | "subscriptions" | "unclassified" | "review" | "count") =>
    rows.reduce((n, g) => n + g[field], 0);

  return <>
    <section className="panel">
      <h2>Out-of-wallet · USD</h2>
      <p>Import one Monarch transactions CSV with all the months you want. Only recognized candidates and edits stay in this browser. A new import replaces your previous reviews.</p>
      <div className="range-bar">
        <input type="file" aria-label="Monarch transactions CSV" accept=".csv,text/csv" onChange={async e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setDraft(null);
          setError("");
          try { setDraft(parseMonarch(await file.text())); }
          catch (err) { setError(String(err)); }
        }} />
        {data && <button onClick={() => { if (confirm("Remove saved charges and reviews from this browser?")) save(null); }}>Clear saved data</button>}
      </div>
      {draft && <div className="range-bar">
        {draft.charges.length} candidates · {draft.pending} pending and {draft.duplicates} duplicate IDs skipped
        <button className="active" onClick={() => { save(draft); setMonth(""); setProvider(""); setReview(false); }}>
          {data ? "Replace charges and reviews" : "Save in this browser"}
        </button>
        <button onClick={() => setDraft(null)}>Cancel</button>
      </div>}
      {error && <div className="error-banner" role="alert">{error}</div>}
      {usageError && <div className="error-banner">{usageError}</div>}
    </section>
    {data && <>
      <div className="range-bar">
        <select aria-label="Month" value={month} onChange={e => setMonth(e.target.value)}>
          <option value="">All months</option>{months.map(m => <option key={m}>{m}</option>)}
        </select>
        <select aria-label="Provider" value={provider} onChange={e => setProvider(e.target.value)}>
          <option value="">All providers</option>{providers.map(p => <option key={p}>{p}</option>)}
        </select>
      </div>
      <div className="cards">
        {[
          ["Net AI spend", sum("count") ? money(sum("paid") - sum("refunds")) : "—"],
          ["Subscriptions included · net", money(sum("subscriptions"))],
          ["Refunds included", money(sum("refunds"))],
          ["AI payments to classify · included", sum("unclassified")],
          ["Awaiting review · excluded", sum("review")],
        ].map(([label, value]) => <div className="card" key={label}><div className="card-value">{value}</div><div className="card-label">{label}</div></div>)}
      </div>
      <section className="panel wallet">
        <h2>Monthly spending and usage</h2>
        {!provider && <label><input type="checkbox" checked={combined} onChange={e => setCombined(e.target.checked)} /> Combine providers by month</label>}
        <p>Cash follows the Monarch date. Usage follows the model family and Central Time day, including cache tokens. Gateways and multiple accounts make individual plan attribution uncertain. A dash means no matching records.</p>
        <table className="mini"><thead><tr>
          {["Month","Provider","Payments & credits","Net spend","Of which subscriptions","Tokens","API estimate"].map(h => <th key={h}>{h}</th>)}
        </tr></thead><tbody>
          {(combined && !provider ? [...monthly.values()] : rows).map(g => <tr key={g.month + g.provider}>
            <td>{g.month}</td><td>{g.provider}</td><td>{g.count || "—"}{g.review > 0 && " (+" + g.review + " to review)"}</td>
            <td>{g.count ? money(g.paid - g.refunds) : "—"}</td>
            <td>{g.count ? money(g.subscriptions) : "—"}{g.unclassified > 0 && " *"}</td>
            <td>{g.tokens ? g.tokens.toLocaleString() : "—"}</td>
            <td>{g.tokens || g.estimate ? usd.format(g.estimate) : "—"}</td>
          </tr>)}
        </tbody></table>
        <p>* Some included payments may be subscriptions or API purchases. Check the ledger below.</p>
      </section>
      <section className="panel wallet">
        <h2>Monarch ledger</h2>
        <label><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} /> Only rows needing review or classification</label>
        <table className="mini"><thead><tr><th>Date</th><th>Merchant</th><th>Spend</th><th>Provider</th><th>Treatment</th></tr></thead>
          <tbody>{data.charges.map((c,i) => matches(c.date.slice(0,7), c.provider) &&
            (!review || c.kind === "Review" || c.kind === "Unclassified AI") &&
            <tr key={i}><td>{c.date}</td><td>{c.merchant}{c.hint && <small> · {c.hint}</small>}</td><td>{money(c.cents)}</td>
              <td><select aria-label="Provider for payment" value={c.provider} onChange={e => update(i, { provider: e.target.value })}>
                {providers.map(p => <option key={p}>{p}</option>)}
              </select></td>
              <td><select aria-label="Treatment" value={c.kind} onChange={e => update(i, { kind: e.target.value as Charge["kind"] })}>
                {kinds.map(k => <option key={k}>{k}</option>)}
              </select></td>
            </tr>)}</tbody>
        </table>
      </section>
    </>}
  </>;
}
