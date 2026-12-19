// Rebuild usage-only transcripts for Claude Code / Codex sessions whose files
// were deleted from this host but whose per-call token records survive in
// T3 Code's usage scan cache (~/.t3/userdata/usage-scan-cache-v9.json).
//
// Usage: node recover-from-t3-cache.cjs <cache.json> <statev2.sqlite> <outDir> [existingArchiveDir]
// Reads only; writes the rebuilt files under <outDir>/projects and <outDir>/codex,
// mirroring the dashboard archive layout. Prints a JSON summary.
const fs = require("fs"), path = require("path"), os = require("os");
const [cachePath, statePath, outDir, existingArchiveDir] = process.argv.slice(2);
const home = os.homedir();
const MARK = "t3-usage-scan-cache";
const c = JSON.parse(fs.readFileSync(cachePath, "utf8"));
if (![9, 18].includes(c.version)) throw new Error("unsupported cache version " + c.version);

// Best-effort thread title / cwd from T3 state, keyed by provider session or thread id.
const meta = new Map();
try {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(statePath, { readOnly: true });
  const q = (sql) => { try { return db.prepare(sql).all(); } catch { return []; } };
  const threads = new Map();
  for (const r of q("select thread_id, title, worktree_path, project_id from projection_threads"))
    threads.set(r.thread_id, { title: r.title, cwd: r.worktree_path, project: r.project_id });
  for (const r of q("select thread_id, title, project_id from orchestration_v2_projection_threads"))
    threads.set(r.thread_id, { ...(threads.get(r.thread_id) ?? {}), title: r.title, project: r.project_id });
  const roots = new Map(q("select project_id, workspace_root from projection_projects").map(r => [r.project_id, r.workspace_root]));
  const bind = (pid, tid) => { if (!pid || !tid || meta.has(pid)) return; const t = threads.get(tid); if (t) meta.set(pid, { title: t.title, cwd: t.cwd || roots.get(t.project) || null }); };
  for (const r of q("select provider_session_id p, thread_id t from orchestration_v2_projection_provider_session_bindings")) bind(r.p, r.t);
  for (const r of q("select provider_thread_id p, thread_id t from orchestration_v2_projection_provider_threads")) bind(r.p, r.t);
  for (const r of q("select provider_session_id p, thread_id t from orchestration_v2_projection_provider_sessions")) bind(r.p, r.t);
  for (const r of q("select provider_session_id p, provider_thread_id p2, thread_id t from projection_thread_sessions")) { bind(r.p, r.t); bind(r.p2, r.t); }
} catch (e) { console.error("state lookup skipped:", e.message); }

const rowsOf = (e) => [...(e.r ?? []), ...(e.t ?? [])];
const liveExists = (p) =>
  fs.existsSync(p) ||
  (p.endsWith(".jsonl") && fs.existsSync(p + ".zst")) ||
  (p.endsWith(".jsonl.zst") && fs.existsSync(p.slice(0, -4)));
// Keys already counted by transcripts that still exist (and will be synced normally).
const liveKeys = new Set();
for (const [p, e] of Object.entries(c.files))
  if (e.p === "claude" && liveExists(p)) for (const r of rowsOf(e)) if (r[8]) liveKeys.add(r[8]);

const claudeRoot = path.join(home, ".claude", "projects") + "/";
const codexRoots = [[path.join(home, ".codex", "sessions") + "/", "codex/"],
                    [path.join(home, ".codex", "archived_sessions") + "/", "codex/archived/"]];
const iso = (ms) => new Date(ms).toISOString();
const summary = { claude: { files: 0, sessions: new Set(), calls: 0, skippedLive: 0, skippedCrossFile: 0, skippedArchived: 0, titled: 0 },
                  codex: { files: 0, sessions: new Set(), calls: 0, skippedArchived: 0, titled: 0 }, skippedFiles: [] };
const archivedExists = (rel) => {
  if (!existingArchiveDir) return false;
  const plain = rel.replace(/\.zst$/, "");
  return fs.existsSync(path.join(existingArchiveDir, plain)) ||
    fs.existsSync(path.join(existingArchiveDir, plain + ".zst"));
};
const seenKeys = new Set();
const write = (rel, lines, mtimeMs) => {
  const dest = path.join(outDir, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  fs.utimesSync(dest, new Date(mtimeMs), new Date(mtimeMs));
};

// Deterministic order so "first copy wins" matches T3's cache order.
for (const [p, e] of Object.entries(c.files)) {
  if (liveExists(p)) continue;
  const rows = rowsOf(e).slice().sort((a, b) => a[0] - b[0]);
  if (!rows.length) continue;
  if (e.p === "claude" && p.startsWith(claudeRoot)) {
    const rel = "projects/" + p.slice(claudeRoot.length);
    if (archivedExists(rel)) { summary.claude.skippedArchived++; continue; }
    const isSub = rel.includes("/subagents/");
    const sid = c.sessions[rows[0][2]] || path.basename(p, ".jsonl");
    const lines = [];
    const m = meta.get(sid);
    if (!isSub) {
      lines.push({ type: "custom-title", sessionId: sid, recovered: MARK,
        customTitle: m?.title ? `${m.title} (usage recovered; transcript deleted)` : "Usage recovered from T3 cache (transcript deleted)" });
      if (m) summary.claude.titled++;
    }
    let n = 0;
    rows.forEach((r, i) => {
      const key = r[8];
      if (key && liveKeys.has(key)) { summary.claude.skippedLive++; return; }
      if (key && seenKeys.has(key)) { summary.claude.skippedCrossFile++; return; }
      if (key) seenKeys.add(key);
      const [msgId, reqId] = key ? key.split(":") : [null, null];
      lines.push({ type: "assistant", timestamp: iso(r[0]), sessionId: c.sessions[r[2]] || sid,
        ...(m?.cwd && !isSub ? { cwd: m.cwd } : {}), ...(isSub ? { isSidechain: true } : {}),
        ...(reqId ? { requestId: reqId } : {}), recovered: MARK,
        message: { id: msgId || `recovered_${path.basename(p, ".jsonl")}_${i}`, role: "assistant", model: c.models[r[1]],
          usage: { input_tokens: r[3], cache_read_input_tokens: r[4], cache_creation_input_tokens: r[5], output_tokens: r[6],
            ...(r[10] === 1 ? { speed: "fast" } : {}) } } });
      n++;
    });
    if (!n && isSub) continue;
    write(rel, lines, e.m);
    summary.claude.files++; summary.claude.calls += n; summary.claude.sessions.add(sid);
  } else if (e.p === "codex") {
    const root = codexRoots.find(([abs]) => p.startsWith(abs));
    if (!root) { summary.skippedFiles.push(p); continue; }
    const rel = (root[1] + p.slice(root[0].length)).replace(/\.zst$/, "");
    if (archivedExists(rel)) { summary.codex.skippedArchived++; continue; }
    const sid = c.sessions[rows[0][2]] || (p.match(/([0-9a-f-]{36})\.jsonl(?:\.zst)?$/) ?? [])[1];
    const m = meta.get(sid);
    if (m) summary.codex.titled++;
    // cloud_title is the parser's only title field that adds no prompt count.
    const lines = [{ timestamp: iso(rows[0][0]), type: "session_meta", recovered: MARK,
      payload: { id: sid, timestamp: iso(rows[0][0]), cwd: m?.cwd ?? null, originator: "recovered", source: "recovered",
        cloud_title: m?.title ? `${m.title} (usage recovered; transcript deleted)` : "Usage recovered from T3 cache (transcript deleted)" } }];
    let model = null;
    for (const r of rows) {
      const mdl = c.models[r[1]];
      if (mdl !== model) { model = mdl; lines.push({ timestamp: iso(r[0]), type: "turn_context", recovered: MARK, payload: { model } }); }
      const input = r[3] + r[4] + r[5];
      lines.push({ timestamp: iso(r[0]), type: "event_msg", recovered: MARK, payload: { type: "token_count", info: { last_token_usage: {
        input_tokens: input, cached_input_tokens: r[4], output_tokens: r[6], reasoning_output_tokens: r[7], total_tokens: input + r[6] } } } });
    }
    write(rel, lines, e.m);
    summary.codex.files++; summary.codex.calls += rows.length; summary.codex.sessions.add(sid);
  } else summary.skippedFiles.push(p);
}
for (const k of ["claude", "codex"]) summary[k].sessions = summary[k].sessions.size;
console.log(JSON.stringify(summary, null, 1));
