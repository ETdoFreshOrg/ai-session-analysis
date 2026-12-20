import { useEffect, useRef, useState } from "react";
import { dayCT } from "../pricing";
import { kinds, paymentCents, providers, type Charge } from "../wallet";

export default function PaymentEditor({ entry, busy, onSave, onCancel }: {
  entry?: Charge; busy: boolean; onSave: (charge: Charge) => Promise<void>; onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState("");
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog className="panel payment-editor" ref={dialog} onCancel={e => {
    e.preventDefault();
    if (!busy) onCancel();
  }}>
    <form onSubmit={async event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const field = (name: string) => String(form.get(name)).trim();
      try {
        await onSave({
          date: field("date"), provider: field("provider"),
          merchant: field("merchant") || field("provider"),
          hint: entry?.hint ?? "Manual",
          cents: paymentCents(field("amount"), field("type") === "Refund"),
          kind: field("kind") as Charge["kind"],
        });
      } catch (err) { setError(String(err)); }
    }}>
      <h2>{entry ? "Edit transaction" : "Add transaction"}</h2>
      <label>Date<input name="date" type="date" required defaultValue={entry?.date ?? dayCT(new Date().toISOString())} /></label>
      <label>Provider<select name="provider" defaultValue={entry?.provider}>{providers.map(p => <option key={p}>{p}</option>)}</select></label>
      <label>Merchant or plan<input name="merchant" maxLength={250} defaultValue={entry?.merchant} placeholder="Optional, e.g. ChatGPT Pro" /></label>
      <label>Type<select name="type" defaultValue={entry && entry.cents < 0 ? "Refund" : "Payment"}><option>Payment</option><option>Refund</option></select></label>
      <label>Amount in USD<input name="amount" required inputMode="decimal" placeholder="0.00" defaultValue={entry && (Math.abs(entry.cents) / 100).toFixed(2)} /></label>
      <label>Treatment<select name="kind" defaultValue={entry?.kind}>{kinds.map(k => <option key={k}>{k}</option>)}</select></label>
      {error && <p role="alert">{error}</p>}
      <button disabled={busy} className="active">Save transaction</button>{" "}
      <button disabled={busy} type="button" onClick={onCancel}>Cancel</button>
    </form>
  </dialog>;
}
