import Papa from "papaparse";
import { hourStartMs, type BucketAgg } from "./aggregate";
import { dayCT } from "./pricing";

export const providers = ["OpenAI", "Anthropic", "Google", "Z.ai", "OpenRouter", "Cursor", "Copilot", "Allmodels", "Refuseless", "Other"];
export const kinds = ["Subscription", "Other AI", "Unclassified AI", "Review", "Exclude"] as const;
type Kind = typeof kinds[number];
export interface Charge {
  date: string;
  merchant: string;
  hint: string;
  cents: number;
  provider: string;
  kind: Kind;
}

function identify(label: string): [string, Kind] | undefined {
  const plan = /\b(subscr\w*|sub|plus|pro|max)\b/i.test(label);
  if (/\b(open\s?ai|chat\s?gpt|codex)\b/i.test(label))
    return ["OpenAI", plan ? "Subscription" : "Unclassified AI"];
  if (/\b(anthropic|claude)\b/i.test(label))
    return ["Anthropic", plan ? "Subscription" : "Unclassified AI"];
  if (/\b(google\s*one|gemini|google ai)\b/i.test(label)) return ["Google", "Review"];
  if (/\bz\.ai\b/i.test(label)) return ["Z.ai", "Unclassified AI"];
  if (/\bopenrouter\b/i.test(label)) return ["OpenRouter", "Unclassified AI"];
  if (/\bgithub copilot\b/i.test(label)) return ["Copilot", "Unclassified AI"];
  if (/\bcursor\b/i.test(label)) return ["Cursor", "Review"];
  if (/\ballmodels\b/i.test(label)) return ["Allmodels", "Review"];
  if (/\brefuseless\b/i.test(label)) return ["Refuseless", "Review"];
}

function parseDate(raw: string) {
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  const date = us ? [us[3], us[1].padStart(2, "0"), us[2].padStart(2, "0")].join("-") : raw;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date) throw Error("Invalid transaction date");
  return date;
}

export function parseMonarch(csv: string) {
  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true, skipEmptyLines: "greedy", delimiter: ",",
    transformHeader: h => h.trim().toLowerCase(), transform: v => v.trim(),
  });
  if (parsed.errors.length || !["date", "merchant", "amount"].every(h => parsed.meta.fields?.includes(h)))
    throw Error("Expected a Monarch CSV with Date, Merchant and Amount columns.");
  const charges: Charge[] = [];
  const seen = new Map<string, string>();
  let pending = 0, duplicates = 0;
  for (const row of parsed.data) {
    const match = identify(row.merchant + " " + (row["original statement"] ?? ""));
    if (!match) continue;
    if (/^(true|yes|1|pending)$/i.test(row.pending || row["is pending"] || row.status)) {
      pending++;
      continue;
    }
    const date = parseDate(row.date);
    const amount = row.amount.replace(/^(-?)\$/, "$1");
    if (!/^-?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(amount) ||
        (row.currency && row.currency !== "USD")) throw Error("Expected signed USD amounts with up to two decimals.");
    const cents = -Math.round(Number(amount.replaceAll(",", "")) * 100);
    if (!Number.isSafeInteger(cents)) throw Error("Invalid transaction amount");
    const [provider, kind] = match;
    // Keep only recognized cues, never account names, notes or raw statements.
    const product = row["original statement"]?.match(/\b(chat\s?gpt|claude|z\.ai)\b/i)?.[0];
    const hint = [product, kind === "Subscription" ? "Subscription label" :
      /subscription/i.test(row.category ?? "") ? "Subscription category" : ""].filter(Boolean).join(" · ");
    const charge = { date, merchant: row.merchant, hint, cents, provider, kind };
    const id = row["transaction id"] || row.id;
    if (id) {
      const key = JSON.stringify(charge);
      if (seen.has(id)) {
        if (seen.get(id) !== key) throw Error("Conflicting rows for one transaction ID.");
        duplicates++;
        continue;
      }
      seen.set(id, key);
    }
    charges.push(charge);
  }
  if (!charges.length) throw Error("No posted AI candidates found. Check the date range and merchant names.");
  return { charges: charges.sort((a,b) => b.date.localeCompare(a.date)), pending, duplicates };
}

function family(model: string) {
  const name = model.toLowerCase().split("/").pop()!;
  if (/^(gpt|chatgpt|codex|o[134](?:-|$))/.test(name)) return "OpenAI";
  if (/^(claude|opus|sonnet|haiku|fable|mythos)/.test(name)) return "Anthropic";
  if (name.startsWith("gemini")) return "Google";
  if (name.startsWith("glm")) return "Z.ai";
  return "Other";
}

export function reconcile(charges: Charge[], days: BucketAgg[]) {
  const groups = new Map<string, {
    month: string; provider: string; paid: number; refunds: number; subscriptions: number;
    count: number; tokens: number; estimate: number; review: number; unclassified: number;
  }>();
  function group(month: string, provider: string) {
    const key = month + provider;
    if (!groups.has(key)) groups.set(key, { month, provider, paid: 0, refunds: 0, subscriptions: 0,
      count: 0, tokens: 0, estimate: 0, review: 0, unclassified: 0 });
    return groups.get(key)!;
  }
  for (const c of charges) {
    if (c.kind === "Exclude") continue;
    const g = group(c.date.slice(0,7), c.provider);
    if (c.kind === "Review") { g.review++; continue; }
    if (c.kind === "Subscription") g.subscriptions += c.cents;
    if (c.kind === "Unclassified AI") g.unclassified++;
    g.count++;
    g.paid += Math.max(c.cents, 0);
    g.refunds += Math.max(-c.cents, 0);
  }
  for (const day of days) {
    for (const [model, usage] of Object.entries(day.byModel)) {
      const g = group(day.key.slice(0,7), family(model));
      g.tokens += usage.tokens;
      g.estimate += usage.cache + usage.input + usage.output;
    }
  }
  return [...groups.values()].sort((a,b) => b.month.localeCompare(a.month) || a.provider.localeCompare(b.provider));
}

export type Ledger = ReturnType<typeof parseMonarch>;

export function validateLedger(value: Ledger): Ledger {
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!value || !Array.isArray(value.charges) || value.charges.length > 10000 ||
      !count(value.pending) || !count(value.duplicates)) throw Error("Invalid ledger");
  const charges = value.charges.map(({ date, merchant, hint, cents, provider, kind }) => {
    if (typeof date !== "string" || parseDate(date) !== date ||
        typeof merchant !== "string" || merchant.length > 250 ||
        typeof hint !== "string" || hint.length > 100 ||
        !Number.isSafeInteger(cents) || Math.abs(cents) > 999999999 ||
        !providers.includes(provider) || !kinds.includes(kind)) throw Error("Invalid payment");
    return { date, merchant, hint, cents, provider, kind };
  });
  return { charges, pending: value.pending, duplicates: value.duplicates };
}

export function paymentCents(amount: string, refund: boolean) {
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(amount) || Number(amount) <= 0)
    throw Error("Enter a positive USD amount with up to two decimals.");
  return Math.round(Number(amount) * 100) * (refund ? -1 : 1);
}

// The denominator always includes the full recorded month, even for a one-hour chart.
export function allocateWallet(charges: Charge[], allDays: BucketAgg[], visible: BucketAgg[]) {
  const rates = new Map<string, number>();
  for (const g of reconcile(charges, allDays)) {
    if (g.provider === "Other" || !g.count || g.estimate <= 0 || g.refunds > g.paid) continue;
    rates.set(g.month + g.provider, (g.paid - g.refunds) / 100 / g.estimate);
  }
  const totals = new Map<string, {
    model: string; cost: number; cacheCost: number; inputCost: number; outputCost: number;
    tokens: number; calls: number; matched: boolean; missing: boolean;
  }>();
  const buckets = visible.map(bucket => {
    const day = bucket.key.includes("T") ? dayCT(new Date(hourStartMs(bucket.key)).toISOString()) : bucket.key;
    const byModel: BucketAgg["byModel"] = Object.create(null);
    let cost = 0;
    for (const [model, usage] of Object.entries(bucket.byModel)) {
      const rate = rates.get(day.slice(0, 7) + family(model));
      const row = totals.get(model) ?? {
        model, cost: 0, cacheCost: 0, inputCost: 0, outputCost: 0,
        tokens: 0, calls: 0, matched: false, missing: false,
      };
      totals.set(model, row);
      row.tokens += usage.tokens;
      row.calls += usage.calls;
      if (rate === undefined || usage.cache + usage.input + usage.output <= 0) {
        row.missing = true;
        continue;
      }
      row.matched = true;
      const cache = usage.cache * rate, input = usage.input * rate, output = usage.output * rate;
      byModel[model] = { ...usage, cache, input, output };
      cost += cache + input + output;
      row.cost += cache + input + output;
      row.cacheCost += cache;
      row.inputCost += input;
      row.outputCost += output;
    }
    return { ...bucket, cost, byModel };
  });
  const models = [...totals.values()].sort((a,b) => b.cost - a.cost);
  return { buckets, models, total: models.reduce((sum, m) => sum + m.cost, 0) };
}
