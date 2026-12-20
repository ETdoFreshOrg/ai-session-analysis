import assert from "node:assert/strict";
import { build } from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";

const out = await build({
  stdin: { contents: 'export { sessionApiPlugin } from "./server/api"; export { paymentCents } from "./src/wallet";', resolveDir: process.cwd() },
  bundle: true, platform: "node", format: "esm", write: false,
});
const { sessionApiPlugin, paymentCents } = await import(
  "data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64")
);
let middleware;
sessionApiPlugin().configureServer({ middlewares: { use(fn) { middleware = fn; } } });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wallet-test-"));
process.env.AI_WALLET_DIR = dir;
delete process.env.DASHBOARD_PASSWORD;
delete process.env.DASHBOARD_BASIC_AUTH;
const auth = randomUUID();
const headers = { authorization: "Basic " + Buffer.from(auth).toString("base64"),
  "content-type": "application/json", "sec-fetch-site": "same-origin" };
function request(method, data, version, extra = {}) {
  return new Promise((resolve, reject) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ data }))]), {
      url: "/api/wallet", method, headers: { ...headers, "if-match": version, ...extra },
    });
    middleware(req, { setHeader() {}, end(body) {
      resolve({ status: this.statusCode, body: body.startsWith("{") ? JSON.parse(body) : null });
    } }, () => reject(Error("Unhandled")));
  });
}
try {
  assert.equal(paymentCents("21.95", false), 2195);
  assert.equal(paymentCents("0.01", true), -1);
  for (const invalid of ["0", "-1", "1.001", "1e5", ""]) assert.throws(() => paymentCents(invalid, false));
  assert.equal((await request("GET")).body.local, true);
  assert.equal((await request("PUT", null, "empty")).status, 403);
  process.env.DASHBOARD_BASIC_AUTH = auth;
  assert.equal((await request("GET", null, "", { authorization: "" })).status, 401);
  const initial = (await request("GET")).body;
  assert.equal(initial.data, null);
  const entry = { date: "2026-02-10", provider: "OpenAI", merchant: "Plan", hint: "Manual", cents: 100, kind: "Subscription" };
  const data = { charges: [entry, entry], pending: 0, duplicates: 0 };
  assert.equal((await request("PUT", data, initial.version, { "sec-fetch-site": "cross-site" })).status, 403);
  const saved = await request("PUT", data, initial.version);
  assert.equal(saved.status, 200);
  assert.equal(fs.statSync(path.join(dir, "wallet.json")).mode & 0o777, 0o600);
  assert.deepEqual((await request("GET")).body.data, data);
  assert.equal((await request("PUT", null, initial.version)).status, 409);
  entry.date = "2026-02-30";
  assert.equal((await request("PUT", data, saved.body.version)).status, 400);
  assert.equal((await request("GET")).body.data.charges.length, 2);
  assert.equal((await request("PUT", null, saved.body.version)).body.data, null);
  assert.equal((await request("GET")).body.data, null);
  console.log("Wallet entry, access, persistence, validation and conflict tests passed");
} finally {
  fs.rmSync(path.join(dir, "wallet.json"), { force: true });
  fs.rmdirSync(dir);
}
