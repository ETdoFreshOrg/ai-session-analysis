import { useEffect, useMemo, useState } from "react";
import { fetchOverview, type OverviewResponse } from "../api";
import type { PricingTable } from "../pricing";
import PaymentEditor from "./PaymentEditor";
import { validateLedger, kinds, parseMonarch, providers, reconcile, type Charge } from "../wallet";

const key = "wallet.monarch.v1";
type Import = ReturnType<typeof parseMonarch>;
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const money = (cents: number) => usd.format(cents / 100);
function saved(): Import | null {
  try { return JSON.parse(localStorage.getItem(key) ?? "null"); }
  catch { return null; }
}

export default function Wallet({ tick, pricing }: { tick: number; pricing: PricingTable }) {
  const [data, setData] = useState<Import | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editor, setEditor] = useState<number | null>(null);
  const shared = version !== null && version !== "local";
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/wallet", { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw Error();
        const result = await response.json();
        if (!result.local && !result.version) throw Error();
        setData(result.local ? saved() : result.data);
        setVersion(result.local ? "local" : result.version);
      }).catch(() => {
        if (!controller.signal.aborted) setError("Could not load the wallet. Reload to try again.");
      });
    return () => controller.abort();
  }, []);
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

  async function save(next: Import | null) {
    if (!version || busy) throw Error("Wallet is busy.");
    setBusy(true);
    try {
      if (next) next = validateLedger(next);
      if (shared) {
        const response = await fetch("/api/wallet", {
          method: "PUT", headers: { "Content-Type": "application/json", "If-Match": version },
          body: JSON.stringify({ data: next }),
        });
        if (response.status === 409) throw Error("Another tab changed the ledger. Reload before editing.");
        if (!response.ok) throw Error("Unable to save to the shared wallet.");
        setVersion((await response.json()).version);
      } else if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      setData(next);
      setDraft(null);
      setError("");
    } finally { setBusy(false); }
  }
  function commit(next: Import | null) {
    save(next).catch(err => setError(String(err)));
  }
  function update(i: number, change: Partial<Charge>) {
    if (data) commit({ ...data, charges: data.charges.map((c,j) => i === j ? { ...c, ...change } : c) });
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

  if (!version) return <p role="status">{error || "Loading wallet…"}</p>;
  return <>
    {editor !== null && <PaymentEditor entry={data?.charges[editor]} busy={busy} onCancel={() => setEditor(null)}
      onSave={async charge => {
        const next = data ?? { charges: [], pending: 0, duplicates: 0 };
        const charges = [...next.charges];
        if (editor < 0) charges.push(charge);
        else charges[editor] = charge;
        charges.sort((a,b) => b.date.localeCompare(a.date));
        await save({ ...next, charges });
        setEditor(null);
        setMonth(""); setProvider(""); setReview(false);
      }} />}
    <section className="panel">
      <h2>Out-of-wallet · USD</h2>
      <p>{shared ? "Shared wallet · Everyone with dashboard access can view and edit these payments." : "Private to this browser · Entries are saved on this device."}</p>
      <button className="active" disabled={busy || !!draft} onClick={() => setEditor(-1)}>+ Add transaction</button>
      <p>Or import a Monarch CSV. Replacing the ledger removes existing manual entries and reviews.</p>
      <div className="range-bar">
        <input disabled={busy} type="file" aria-label="Monarch transactions CSV" accept=".csv,text/csv" onChange={async e => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          setDraft(null);
          setError("");
          try { setDraft(parseMonarch(await file.text())); }
          catch (err) { setError(String(err)); }
        }} />
        {data && <button disabled={busy} onClick={() => { if (confirm(shared ? "Clear the entire shared wallet for everyone?" : "Clear all payments in this browser?")) commit(null); }}>Clear saved data</button>}
      </div>
      {draft && <div className="range-bar">
        {draft.charges.length} candidates · {draft.pending} pending and {draft.duplicates} duplicate IDs skipped
        <button disabled={busy} className="active" onClick={() => { commit(draft); setMonth(""); setProvider(""); setReview(false); }}>
          {data ? "Replace entire ledger" : shared ? "Save to shared wallet" : "Save in this browser"}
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
        <p>Cash follows the transaction date. Usage follows the model family and Central Time day, including cache tokens. Gateways and multiple accounts make individual plan attribution uncertain. A dash means no matching records.</p>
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
        <h2>Payment ledger</h2>
        <label><input type="checkbox" checked={review} onChange={e => setReview(e.target.checked)} /> Only rows needing review or classification</label>
        <table className="mini"><thead><tr><th>Date</th><th>Merchant</th><th>Spend</th><th>Provider</th><th>Treatment</th><th>Actions</th></tr></thead>
          <tbody>{data.charges.map((c,i) => matches(c.date.slice(0,7), c.provider) &&
            (!review || c.kind === "Review" || c.kind === "Unclassified AI") &&
            <tr key={i}><td>{c.date}</td><td>{c.merchant}{c.hint && <small> · {c.hint}</small>}</td><td>{money(c.cents)}</td>
              <td><select disabled={busy} aria-label="Provider for payment" value={c.provider} onChange={e => update(i, { provider: e.target.value })}>
                {providers.map(p => <option key={p}>{p}</option>)}
              </select></td>
              <td><select disabled={busy} aria-label="Treatment" value={c.kind} onChange={e => update(i, { kind: e.target.value as Charge["kind"] })}>
                {kinds.map(k => <option key={k}>{k}</option>)}
              </select></td>
              <td><button disabled={busy} onClick={() => setEditor(i)}>Edit</button>{" "}
                <button disabled={busy} onClick={() => {
                  if (confirm("Remove this transaction" + (shared ? " for everyone?" : "?")))
                    commit({ ...data, charges: data.charges.filter((_, j) => j !== i) });
                }}>Remove</button></td>
            </tr>)}</tbody>
        </table>
      </section>
    </>}
  </>;
}
