import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const bundle = await build({
  stdin: {
    contents: `
      export * from "./server/antigravity-scanner.ts";
      export * from "./server/hosts.ts";
      export * from "./server/session-store.ts";
      export { DEFAULT_PRICING, pricingFor, usageCost } from "./src/pricing.ts";
      export { modelColor, SEMANTIC_MODEL_COLORS } from "./src/aggregate.ts";
    `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const m = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ag-scanner-test-"));

function writeTranscript(storeDir, convId, records) {
  const dir = path.join(storeDir, "brain", convId, ".system_generated", "logs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "transcript.jsonl"),
    records.map((r) => JSON.stringify(r)).join("\n") + "\n"
  );
}

function writeSummaries(storeDir, rows) {
  fs.mkdirSync(storeDir, { recursive: true });
  const db = new DatabaseSync(path.join(storeDir, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    workspace_uris TEXT NOT NULL DEFAULT '[]',
    agent_name TEXT NOT NULL DEFAULT '',
    parent_conversation_id TEXT NOT NULL DEFAULT '',
    app_data_dir TEXT NOT NULL DEFAULT ''
  )`);
  const ins = db.prepare(
    `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)`
  );
  for (const r of rows) {
    ins.run(
      r.id,
      r.title ?? "",
      JSON.stringify(r.uris ?? []),
      r.agent ?? "",
      r.parent ?? "",
      r.app ?? "antigravity-acp"
    );
  }
  db.close();
}

try {
  // 1. Multi-root layout: desktop, cli, and nested t3/<hash>/antigravity-acp.
  const desktop = path.join(root, "desktop");
  const cli = path.join(root, "cli");
  const t3 = path.join(root, "t3", "abc123hash", "antigravity-acp");

  // Parent session with prompt wrappers, multi-turn tokens, duplicate step_index
  // guard, tool calls, checkpoint compaction, and one subagent.
  writeTranscript(t3, "conv-parent", [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-19T15:00:00Z",
      content:
        "<USER_REQUEST>\n<t3_code_instructions>\nIgnore me\n</t3_code_instructions>\n<user_request>\nBuild the Antigravity scanner\n</user_request><runtime_info>info</runtime_info>\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-19T15:00:02Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 400,
      tool_calls: [{ name: "read_file" }, { name: "run_command" }],
      content: "Reading files.",
    },
    // Duplicate step_index must not be double-counted.
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-19T15:00:02Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 10000,
      cache_read_tokens: 0,
      output_tokens: 400,
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      created_at: "2026-12-19T15:00:04Z",
      error: "file does not exist",
      content: "tool output",
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-19T15:00:10Z",
      model: "gemini-4-neon-xhigh",
      input_tokens: 2000,
      cache_read_tokens: 10000,
      output_tokens: 600,
      content: "Done.",
    },
    // Compaction checkpoint inherits last active model instead of "unknown".
    {
      step_index: 4,
      source: "SYSTEM",
      type: "CHECKPOINT",
      created_at: "2026-12-19T15:01:00Z",
      input_tokens: 1000,
      cache_read_tokens: 50000,
      output_tokens: 500,
      content: "# Resuming from a compaction",
    },
    {
      step_index: 5,
      source: "SYSTEM",
      type: "ERROR_MESSAGE",
      created_at: "2026-12-19T15:01:05Z",
      content: "transient backend error",
    },
  ]);

  // Subagent linked via parent_conversation_id -> rolled into parent.subagents.
  writeTranscript(t3, "conv-child", [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-19T15:00:05Z",
      content: "Inspect repo",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-19T15:00:08Z",
      model: "gemini-helium-high",
      input_tokens: 5000,
      cache_read_tokens: 20000,
      output_tokens: 300,
      tool_calls: [{ name: "read_file" }],
      content: "Inspected.",
    },
  ]);

  // Orphan child (parent missing) must remain a top-level session so usage isn't lost.
  writeTranscript(t3, "conv-orphan", [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-18T10:00:00Z",
      content: "<USER_REQUEST>\nOrphan prompt\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-18T10:00:05Z",
      model: "claude-opus-5-5-medium",
      input_tokens: 100,
      cache_read_tokens: 4000,
      output_tokens: 50,
      content: "Hi",
    },
  ]);

  writeSummaries(t3, [
    {
      id: "conv-parent",
      title: "Antigravity Dashboard Integration",
      uris: ["file:///Users/etgarcia/workspace/ai-session-analysis"],
      app: "antigravity-acp",
    },
    {
      id: "conv-child",
      title: "Research Helper",
      agent: "Codebase Researcher",
      parent: "conv-parent",
      uris: ["file:///Users/etgarcia/workspace/ai-session-analysis"],
      app: "antigravity-acp",
    },
    {
      id: "conv-orphan",
      title: "",
      parent: "missing-parent-id",
      uris: ["file:///Users/etgarcia/workspace/other-repo"],
      app: "antigravity-acp",
    },
  ]);

  // CLI session (no summary DB) and Desktop session.
  writeTranscript(cli, "conv-cli", [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-17T08:00:00Z",
      content: "<USER_REQUEST>\nQuick CLI question\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-17T08:00:02Z",
      model: "gemini-4-neon-medium",
      input_tokens: 500,
      cache_read_tokens: 0,
      output_tokens: 80,
      content: "Answer.",
    },
  ]);

  writeTranscript(desktop, "conv-desktop", [
    {
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      created_at: "2026-12-16T08:00:00Z",
      content: "<USER_REQUEST>\nDesktop chat\n</USER_REQUEST>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-16T08:00:03Z",
      model: "gemini-4-neon-high",
      input_tokens: 700,
      cache_read_tokens: 1000,
      output_tokens: 90,
      content: "Desktop answer.",
    },
  ]);

  const projects = m.scanAntigravityAll(root, "etzmacstudiom5ultra");
  const sessions = projects.flatMap((p) => p.sessions);
  assert.equal(sessions.length, 4, "4 top-level sessions (child rolled into parent)");

  const parent = sessions.find((s) => s.id === "conv-parent");
  assert.ok(parent);
  assert.equal(parent.source, "antigravity");
  assert.equal(parent.host, "etzmacstudiom5ultra");
  assert.equal(parent.title, "Antigravity Dashboard Integration");
  assert.equal(parent.lastPrompt, "Build the Antigravity scanner");
  assert.equal(parent.cwd, "/Users/etgarcia/workspace/ai-session-analysis");
  assert.equal(parent.project, "ai-session-analysis");
  assert.deepEqual(parent.effortModes, ["xhigh"]);
  // 2 planner responses + 1 checkpoint = 3 calls; duplicate step_index 1 skipped.
  assert.deepEqual(parent.models["gemini-4-neon-xhigh"], {
    calls: 3,
    input: 13000,
    output: 1500,
    cacheRead: 60000,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    webSearch: 0,
  });
  assert.equal(parent.counts.userPrompts, 1);
  assert.equal(parent.counts.toolUses, 2);
  assert.equal(parent.counts.toolResults, 1);
  // GENERIC tool error is not counted as an API error; ERROR_MESSAGE is.
  assert.equal(parent.counts.apiErrors, 1);
  assert.equal(parent.subagents.length, 1);
  assert.equal(parent.subagents[0].id, "conv-child");
  assert.equal(parent.subagents[0].agentName, "Codebase Researcher");
  assert.deepEqual(parent.subagents[0].models["gemini-helium-high"], {
    calls: 1,
    input: 5000,
    output: 300,
    cacheRead: 20000,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    webSearch: 0,
  });

  // Orphan falls back to cleaned first prompt as title.
  const orphan = sessions.find((s) => s.id === "conv-orphan");
  assert.ok(orphan);
  assert.equal(orphan.title, "Orphan prompt");
  assert.equal(orphan.project, "other-repo");

  // Drill-down timeline merges parent and subagent chronologically.
  const detail = m.antigravitySessionDetail("conv-parent", root, "etzmacstudiom5ultra");
  assert.ok(detail);
  assert.ok(detail.timeline.some((e) => e.agent === "Codebase Researcher"));
  assert.ok(detail.timeline.some((e) => e.kind === "user" && e.text === "Build the Antigravity scanner"));
  assert.ok(detail.timeline.some((e) => e.kind === "system" && e.text === "Context compaction checkpoint"));

  // 2. Pricing & semantic colors for Gemini 4 Neon / Gemini Helium / Claude via Antigravity.
  const neonRate = m.pricingFor("gemini-4-neon-xhigh", m.DEFAULT_PRICING);
  assert.deepEqual(neonRate, { input: 3, output: 15, cacheRead: 0.15, cacheWrite5m: 0, cacheWrite1h: 0 });
  const heliumRate = m.pricingFor("gemini-helium-high", m.DEFAULT_PRICING);
  assert.deepEqual(heliumRate, { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite5m: 0, cacheWrite1h: 0 });
  assert.deepEqual(
    m.pricingFor("claude-opus-5-5-medium", m.DEFAULT_PRICING),
    m.DEFAULT_PRICING["claude-opus-5-5"]
  );
  assert.equal(m.modelColor("gemini-4-neon-xhigh"), m.SEMANTIC_MODEL_COLORS.neon);
  assert.equal(m.modelColor("gemini-helium-high"), m.SEMANTIC_MODEL_COLORS.helium);

  // Exact cost calculation on parent: (13000*3 + 60000*0.15 + 1500*15)/1e6 = 0.0705
  const parentCost = m.usageCost("gemini-4-neon-xhigh", parent.models["gemini-4-neon-xhigh"], m.DEFAULT_PRICING);
  assert.ok(Math.abs(parentCost - 0.0705) < 1e-12, `unexpected cost ${parentCost}`);

  // 3. Session store retains Antigravity sessions after source disappears.
  const storePath = path.join(root, "session-store.sqlite");
  let store = m.openSessionStore(storePath);
  const first = store.retain(projects);
  assert.equal(first.flatMap((p) => p.sessions).length, 4);
  store.close();
  store = m.openSessionStore(storePath);
  const afterDelete = store.retain([]);
  assert.equal(afterDelete.flatMap((p) => p.sessions).length, 4);
  store.close();

  console.log("PASS: Antigravity multi-root scan, tokens, checkpoints, subagents, pricing, timeline, and persistence.");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
