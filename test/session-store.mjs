// Scanned session stats persist in SQLite: a session whose source data
// disappears (deleted transcript, reset OpenCode database) stays in the
// dashboard, including after a restart. Swarm rows still mirror their ledger.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";

const out = await build({ entryPoints: ["server/session-store.ts"], bundle: true, platform: "node", format: "esm", write: false });
const { openSessionStore } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "session-store-"));
const file = path.join(dir, "store.sqlite");
const usage = (calls) => ({ "m": { calls, input: calls, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0, webSearch: 0 } });
const session = (id, source, calls, host = "h") => ({
  id, host, project: "p", file: `/a/${id}`, source, sizeBytes: calls, title: id, lastPrompt: null, agentName: null,
  firstTs: "2026-11-01T00:00:00Z", lastTs: `2026-11-01T00:00:${String(calls).padStart(2, "0")}Z`, durationMs: 0,
  version: null, gitBranch: null, cwd: null, entrypoint: null, permissionModes: [], effortModes: [],
  counts: {}, models: usage(calls), toolCalls: {}, subagents: [], recordTypes: {}, hourlyUsage: {}, dailyUsage: {},
});
const project = (name, sessions, host = "h") => ({ name, host, displayPath: `/w/${name}`, sessions });
const ids = (projects) => projects.flatMap((p) => p.sessions.map((s) => `${p.name}/${s.id}:${s.models.m.calls}`)).sort();

try {
  let store = openSessionStore(file);
  assert.deepEqual(ids(store.retain([
    project("p", [session("a", "claude", 1), session("b", "opencode", 5)]),
    project("swarm:board", [session("s", "swarm", 7)]),
  ])), ["p/a:1", "p/b:5", "swarm:board/s:7"]);

  // b's database row and the swarm row vanish; a grows.
  assert.deepEqual(ids(store.retain([project("p", [session("a", "claude", 2)])])), ["p/a:2", "p/b:5"]);
  store.close();

  // A redeploy reopens the store: nothing is scanned, both sessions remain.
  store = openSessionStore(file);
  assert.deepEqual(ids(store.retain([])), ["p/a:2", "p/b:5"]);

  // A returning session comes from the scan, never twice; retained sessions
  // rejoin their project or recreate it.
  assert.deepEqual(ids(store.retain([project("p", [session("b", "opencode", 6)])])), ["p/a:2", "p/b:6"]);
  const restored = store.retain([]).find((p) => p.name === "p");
  assert.equal(restored.displayPath, "/w/p");
  assert.equal(restored.host, "h");

  // The same id on another host is a separate session.
  assert.deepEqual(ids(store.retain([project("p", [session("a", "claude", 3, "other")], "other")])),
    ["p/a:2", "p/a:3", "p/b:6"]);
  store.close();
  console.log("PASS: sessions survive deleted sources and restarts; swarm still mirrors its ledger.");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
