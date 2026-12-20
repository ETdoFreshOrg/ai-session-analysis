import assert from "node:assert/strict";
import { build } from "esbuild";

const out = await build({
  stdin: { contents: 'export * from "./src/wallet"; export { byDay } from "./src/aggregate"; export { DEFAULT_PRICING } from "./src/pricing";', resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { parseMonarch, reconcile, byDay, DEFAULT_PRICING } = await import(
  "data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64")
);
const csv = `Date,Merchant,Original Statement,Amount,Status,Transaction ID
2026-01-10,OpenAI,"ChatGPT Subscription, CA",-21.95,posted,a
2026-01-10,OpenAI,"ChatGPT Subscription, CA",-21.95,posted,a
2026-01-10,OpenAI,"ChatGPT Subscription, CA",-21.95,posted,b
2026-01-11,OpenAI,,5.13,posted,c
2026-01-12,Anthropic,, -100,pending,d
2026-01-12,Groceries,, -100,posted,e
2/1/2026,Google One,, -50,posted,f
2026-03-05,Claude.ai Subscription,,12.10,posted,g`;
const { charges, pending, duplicates } = parseMonarch(csv);
assert.equal(charges.length, 5);
assert.equal(pending, 1);
assert.equal(duplicates, 1);
assert.ok(!JSON.stringify(charges).includes(", CA"));
const usage = { input: 100, output: 20, cacheRead: 3, cacheWrite5m: 2, cacheWrite1h: 1, calls: 1, webSearch: 0 };
const days = byDay([{
  dailyUsage: { "2026-01-31": { "cx/gpt-6-astra": usage }, "2026-02-01": { "claude-opus-5": usage } },
  subagents: [{ dailyUsage: { "2026-01-31": { "gpt-6-astra": usage } } }],
}], DEFAULT_PRICING);
const groups = reconcile(charges, days);
const jan = groups.find(g => g.month === "2026-01");
assert.equal(jan.count, 3);
assert.equal(jan.paid - jan.refunds, 3877);
assert.equal(jan.subscriptions, 4390);
assert.equal(jan.unclassified, 1);
assert.equal(jan.tokens, 252);
assert.equal(jan.estimate, days[0].cost);
assert.equal(groups.find(g => g.provider === "Google").review, 1);
assert.equal(groups.find(g => g.month === "2026-02" && g.provider === "Anthropic").count, 0);
assert.equal(groups[0].refunds, 1210);
assert.equal(groups[0].tokens, 0);
assert.equal(reconcile(charges, [])[0].subscriptions, -1210);
const two = parseMonarch("Date,Merchant,Amount\n2026-01-01,OpenAI,-20\n2026-01-01,OpenAI,-20");
assert.equal(two.charges.length, 2);
two.charges[0].kind = "Exclude";
assert.equal(reconcile(two.charges, [])[0].paid, 2000);
assert.throws(() => parseMonarch(csv.replace("2026-03-05", "2026-02-30")));
assert.throws(() => parseMonarch(csv.replace("12.10", "invalid")));
assert.throws(() => parseMonarch(csv.replace("posted,b", "posted,c")));
console.log("Wallet import and reconciliation passed");
