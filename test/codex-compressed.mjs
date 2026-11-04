// Codex compresses older rollouts to rollout-*.jsonl.zst. A thread found only
// compressed is scanned; when an uncompressed copy exists it wins, even if
// the compressed copy is newer.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { build } from "esbuild";

const out = await build({ entryPoints: ["server/codex-scanner.ts"], bundle: true, platform: "node", format: "esm", write: false });
const { scanCodexAll, codexSessionDetail } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-compressed-"));
try {
  const rollout = (model, prompt, tokens) => [
    { type: "session_meta", payload: { cwd: "/w/proj" } },
    { type: "turn_context", payload: { model } },
    { type: "event_msg", payload: { type: "user_message", message: prompt } },
    { type: "event_msg", payload: { type: "token_count", info: { last_token_usage: {
      input_tokens: tokens, cached_input_tokens: 0, output_tokens: 1, total_tokens: tokens + 1 } } } },
  ].map((r, i) => JSON.stringify({ timestamp: new Date(Date.UTC(2026, 9, 1, 12, i)).toISOString(), ...r })).join("\n") + "\n";
  const write = (rel, text, mtime, compress) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, compress ? zlib.zstdCompressSync(Buffer.from(text)) : text);
    fs.utimesSync(file, mtime, mtime);
  };
  const a = "rollout-2026-10-01T12-00-00-aaaaaaaa-0000-0000-0000-000000000000.jsonl";
  const b = "rollout-2026-10-01T13-00-00-bbbbbbbb-0000-0000-0000-000000000000.jsonl";
  write(`2026/10/01/${a}`, rollout("gpt-original", "plain copy", 10), 1000, false);
  write(`2026/10/01/${a}.zst`, rollout("rewritten", "rewritten copy", 99), 2000, true);
  write(`2026/10/01/${b}.zst`, rollout("gpt-z", "only compressed", 20), 1500, true);

  const sessions = scanCodexAll(root, "h").flatMap((p) => p.sessions);
  assert.deepEqual(sessions.map((s) => [s.id.slice(0, 8), s.title, Object.keys(s.models)[0], s.models[Object.keys(s.models)[0]].input]).sort(),
    [["aaaaaaaa", "plain copy", "gpt-original", 10], ["bbbbbbbb", "only compressed", "gpt-z", 20]]);

  const detail = codexSessionDetail("bbbbbbbb-0000-0000-0000-000000000000", root, "h");
  assert.equal(detail.timeline.find((e) => e.kind === "user").text, "only compressed");
  console.log("ok - compressed Codex rollouts");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
