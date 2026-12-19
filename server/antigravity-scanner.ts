import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ctDay } from "./ct-day";
import type {
  DailyUsage,
  HourlyUsage,
  ModelUsage,
  ProjectStats,
  SessionDetail,
  SessionStats,
  SubagentStats,
  TimelineEvent,
} from "../src/types";

// Antigravity stores each conversation transcript at
// <store>/brain/<conversation_id>/.system_generated/logs/transcript.jsonl
// with an optional sibling <store>/conversation_summaries.db for titles,
// workspace URIs, agent names, and parent/subagent links.
export function antigravityRoot(): string {
  return (
    process.env.ANTIGRAVITY_SESSIONS_DIR ??
    path.join(os.homedir(), ".gemini", "antigravity-cli")
  );
}

function emptyUsage(): ModelUsage {
  return {
    calls: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    webSearch: 0,
  };
}

function addUsage(
  models: Record<string, ModelUsage>,
  hourly: HourlyUsage,
  daily: DailyUsage,
  model: string,
  input: number,
  cacheRead: number,
  output: number,
  ts: string | null
) {
  const targets = [(models[model] ??= emptyUsage())];
  if (ts) {
    const hour = ts.slice(0, 13);
    if (hour.length === 13) {
      targets.push(((hourly[hour] ??= {})[model] ??= emptyUsage()));
    }
    try {
      const day = ctDay(ts);
      targets.push(((daily[day] ??= {})[model] ??= emptyUsage()));
    } catch {
      // ignore unparseable timestamp for daily bucketing
    }
  }
  for (const u of targets) {
    u.calls++;
    u.input += input;
    u.cacheRead += cacheRead;
    u.output += output;
  }
}

/** Stream a JSONL file line-by-line so large transcripts never hit V8's string limit. */
function forEachJsonRecord(filePath: string, visit: (record: any) => void): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return false;
  }

  const consume = (line: string) => {
    if (!line) return;
    try {
      visit(JSON.parse(line));
    } catch {
      // Ignore partial or malformed trailing JSONL lines.
    }
  };

  const buffer = Buffer.allocUnsafe(256 * 1024);
  let pending: Buffer[] = [];
  let pendingBytes = 0;

  const flushLine = (tail?: Buffer) => {
    if (tail && tail.length > 0) {
      pending.push(tail);
      pendingBytes += tail.length;
    }
    if (pendingBytes === 0) return;
    const line =
      pending.length === 1
        ? pending[0].toString("utf8")
        : Buffer.concat(pending, pendingBytes).toString("utf8");
    pending = [];
    pendingBytes = 0;
    consume(line);
  };

  try {
    for (;;) {
      const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      let start = 0;
      let nl: number;
      while ((nl = buffer.indexOf(0x0a, start)) >= 0 && nl < bytesRead) {
        const end = nl > start && buffer[nl - 1] === 0x0d ? nl - 1 : nl;
        flushLine(end > start ? buffer.subarray(start, end) : undefined);
        start = nl + 1;
      }
      if (start < bytesRead) {
        const rest = Buffer.from(buffer.subarray(start, bytesRead));
        pending.push(rest);
        pendingBytes += rest.length;
      }
    }
    flushLine();
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** Strip harness instruction wrappers from USER_INPUT content to surface the user prompt. */
export function cleanAntigravityPrompt(raw: string): string {
  const innerLower = /<user_request>([\s\S]*?)<\/user_request>/.exec(raw);
  let text = innerLower ? innerLower[1] : raw;
  if (!innerLower) {
    const outer = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw);
    if (outer) text = outer[1];
  }
  text = text
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
    .trim();
  return text;
}

function extractEffort(model: string): string | null {
  const m = /-(low|medium|high|xhigh)$/i.exec(model);
  return m ? m[1].toLowerCase() : null;
}

interface ParsedAntigravity {
  firstTs: string | null;
  lastTs: string | null;
  firstPrompt: string | null;
  lastPrompt: string | null;
  records: number;
  userPrompts: number;
  toolResults: number;
  assistantMsgs: number;
  toolUses: number;
  attachments: number;
  system: number;
  apiErrors: number;
  models: Record<string, ModelUsage>;
  toolCalls: Record<string, number>;
  recordTypes: Record<string, number>;
  effortModes: string[];
  hourlyUsage: HourlyUsage;
  dailyUsage: DailyUsage;
}

function parseAntigravity(filePath: string): ParsedAntigravity {
  const out: ParsedAntigravity = {
    firstTs: null,
    lastTs: null,
    firstPrompt: null,
    lastPrompt: null,
    records: 0,
    userPrompts: 0,
    toolResults: 0,
    assistantMsgs: 0,
    toolUses: 0,
    attachments: 0,
    system: 0,
    apiErrors: 0,
    models: {},
    toolCalls: {},
    recordTypes: {},
    effortModes: [],
    hourlyUsage: {},
    dailyUsage: {},
  };

  // Guard against repeated step_index entries if a transcript is rewritten.
  const seenUsageSteps = new Set<number>();
  let lastModel: string | null = null;

  forEachJsonRecord(filePath, (o) => {
    out.records++;
    const type = String(o.type ?? "unknown");
    out.recordTypes[type] = (out.recordTypes[type] ?? 0) + 1;

    const ts = typeof o.created_at === "string" && o.created_at ? o.created_at : null;
    if (ts) {
      if (!out.firstTs || ts < out.firstTs) out.firstTs = ts;
      if (!out.lastTs || ts > out.lastTs) out.lastTs = ts;
    }

    if (typeof o.model === "string" && o.model) {
      lastModel = o.model;
      const effort = extractEffort(o.model);
      if (effort && !out.effortModes.includes(effort)) out.effortModes.push(effort);
    }

    if (Array.isArray(o.media) && o.media.length > 0) {
      out.attachments += o.media.length;
    }

    switch (type) {
      case "USER_INPUT": {
        out.userPrompts++;
        if (typeof o.content === "string") {
          const prompt = cleanAntigravityPrompt(o.content);
          if (prompt) {
            if (!out.firstPrompt) out.firstPrompt = prompt.slice(0, 200);
            out.lastPrompt = prompt.slice(0, 500);
          }
        }
        break;
      }
      case "PLANNER_RESPONSE": {
        out.assistantMsgs++;
        if (o.error) out.apiErrors++;
        if (Array.isArray(o.tool_calls)) {
          for (const tc of o.tool_calls) {
            const name = String(tc?.name ?? tc?.tool ?? "tool");
            out.toolUses++;
            out.toolCalls[name] = (out.toolCalls[name] ?? 0) + 1;
          }
        }
        const hasUsage =
          o.input_tokens != null ||
          o.output_tokens != null ||
          o.cache_read_tokens != null;
        if (hasUsage) {
          const step = typeof o.step_index === "number" ? o.step_index : null;
          if (step == null || !seenUsageSteps.has(step)) {
            if (step != null) seenUsageSteps.add(step);
            const model =
              (typeof o.model === "string" && o.model) || lastModel || "unknown";
            // Antigravity input_tokens is already uncached/fresh input (exclusive
            // of cache_read_tokens), matching ModelUsage.input + cacheRead.
            addUsage(
              out.models,
              out.hourlyUsage,
              out.dailyUsage,
              model,
              Math.max(0, Number(o.input_tokens ?? 0)),
              Math.max(0, Number(o.cache_read_tokens ?? 0)),
              Math.max(0, Number(o.output_tokens ?? 0)),
              ts
            );
          }
        }
        break;
      }
      case "CHECKPOINT": {
        out.system++;
        const hasUsage =
          o.input_tokens != null ||
          o.output_tokens != null ||
          o.cache_read_tokens != null;
        if (hasUsage) {
          const step = typeof o.step_index === "number" ? o.step_index : null;
          if (step == null || !seenUsageSteps.has(step)) {
            if (step != null) seenUsageSteps.add(step);
            const model =
              (typeof o.model === "string" && o.model) || lastModel || "unknown";
            addUsage(
              out.models,
              out.hourlyUsage,
              out.dailyUsage,
              model,
              Math.max(0, Number(o.input_tokens ?? 0)),
              Math.max(0, Number(o.cache_read_tokens ?? 0)),
              Math.max(0, Number(o.output_tokens ?? 0)),
              ts
            );
          }
        }
        break;
      }
      case "GENERIC": {
        out.toolResults++;
        break;
      }
      case "SYSTEM_MESSAGE": {
        out.system++;
        break;
      }
      case "ERROR_MESSAGE": {
        out.apiErrors++;
        break;
      }
    }
  });

  if (out.lastTs) {
    const cutoff = Date.parse(out.lastTs) - 48 * 3_600_000;
    for (const hour of Object.keys(out.hourlyUsage)) {
      if (Date.parse(hour + ":00:00Z") < cutoff) delete out.hourlyUsage[hour];
    }
  }

  return out;
}

interface ParsedCacheEntry {
  mtimeMs: number;
  size: number;
  value: ParsedAntigravity;
}
const parsedCache = new Map<string, ParsedCacheEntry>();

function cachedParse(filePath: string): { parsed: ParsedAntigravity; sizeBytes: number } {
  let st: fs.Stats | null = null;
  try {
    st = fs.statSync(filePath);
  } catch {
    return { parsed: parseAntigravity(filePath), sizeBytes: 0 };
  }
  const hit = parsedCache.get(filePath);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    return { parsed: hit.value, sizeBytes: st.size };
  }
  const value = parseAntigravity(filePath);
  parsedCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, value });
  return { parsed: value, sizeBytes: st.size };
}

interface ConversationSummary {
  title: string | null;
  cwd: string | null;
  agentName: string | null;
  parentConversationId: string | null;
  appDataDir: string | null;
}

interface SummaryCacheEntry {
  sig: string;
  map: Map<string, ConversationSummary>;
}
const summaryCache = new Map<string, SummaryCacheEntry>();

function uriToPath(uri: string): string | null {
  if (!uri) return null;
  if (!uri.startsWith("file://")) return uri;
  try {
    let p = decodeURIComponent(new URL(uri).pathname);
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    return p || null;
  } catch {
    return null;
  }
}

function pickWorkspaceCwd(rawUris: unknown): string | null {
  if (typeof rawUris !== "string" || !rawUris.trim()) return null;
  let uris: string[] = [];
  try {
    const parsed = JSON.parse(rawUris);
    if (Array.isArray(parsed)) {
      uris = parsed.filter((u): u is string => typeof u === "string");
    }
  } catch {
    uris = [rawUris];
  }
  const paths = uris.map(uriToPath).filter((p): p is string => !!p);
  if (paths.length === 0) return null;
  const nonTemp = paths.find(
    (p) => !/^(\/private)?\/var\/folders\//.test(p) && !p.startsWith("/tmp/")
  );
  return nonTemp ?? paths[0];
}

function statSig(p: string): string {
  try {
    const st = fs.statSync(p);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
}

function loadSummaries(storeDir: string): Map<string, ConversationSummary> {
  const dbPath = path.join(storeDir, "conversation_summaries.db");
  const sig = `${statSig(dbPath)}|${statSig(dbPath + "-wal")}`;
  if (sig === "-|-") return new Map();
  const hit = summaryCache.get(dbPath);
  if (hit && hit.sig === sig) return hit.map;

  const map = new Map<string, ConversationSummary>();
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, workspace_uris, agent_name, parent_conversation_id, app_data_dir
           FROM conversation_summaries`
      )
      .all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      const id = String(r.conversation_id ?? "").trim();
      if (!id) continue;
      const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
      map.set(id, {
        title: str(r.title),
        cwd: pickWorkspaceCwd(r.workspace_uris),
        agentName: str(r.agent_name),
        parentConversationId: str(r.parent_conversation_id),
        appDataDir: str(r.app_data_dir),
      });
    }
  } catch {
    // Missing table or transient WAL sync contention — fall back to transcripts only.
    if (hit) return hit.map;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
  summaryCache.set(dbPath, { sig, map });
  return map;
}

interface DiscoveredStore {
  storeDir: string;
  brainDir: string;
}

const SKIP_DIRS = new Set([
  "bin",
  "builtin",
  "cache",
  "chunks",
  "conversations",
  "crashes",
  "daemon",
  "implicit",
  "lib",
  "log",
  "mcp",
  "media_cas",
  "node_modules",
  "persistent_terminals",
  "plugin_data",
  "presence",
  "scratch",
  "sidecar_data",
  "skills",
  "updater",
]);

function discoverStores(root: string): DiscoveredStore[] {
  const stores: DiscoveredStore[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.name === "brain") {
        stores.push({ storeDir: dir, brainDir: full });
      } else if (depth < 5) {
        walk(full, depth + 1);
      }
    }
  };
  walk(root, 0);
  return stores;
}

interface TranscriptEntry {
  id: string;
  file: string;
  storeDir: string;
  summary: ConversationSummary | null;
  parsed: ParsedAntigravity;
  sizeBytes: number;
}

function projectFromCwd(cwd: string | null): string {
  if (!cwd) return "unknown";
  return cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? "unknown";
}

function collectEntries(root: string): TranscriptEntry[] {
  const byId = new Map<string, TranscriptEntry>();
  for (const store of discoverStores(root)) {
    const summaries = loadSummaries(store.storeDir);
    let convDirs: fs.Dirent[];
    try {
      convDirs = fs.readdirSync(store.brainDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of convDirs) {
      if (!d.isDirectory()) continue;
      const file = path.join(
        store.brainDir,
        d.name,
        ".system_generated",
        "logs",
        "transcript.jsonl"
      );
      if (!fs.existsSync(file)) continue;
      const { parsed, sizeBytes } = cachedParse(file);
      const entry: TranscriptEntry = {
        id: d.name,
        file,
        storeDir: store.storeDir,
        summary: summaries.get(d.name) ?? null,
        parsed,
        sizeBytes,
      };
      const existing = byId.get(d.name);
      if (!existing || sizeBytes > existing.sizeBytes) {
        byId.set(d.name, entry);
      }
    }
  }
  return [...byId.values()];
}

function resolveRootParent(
  entry: TranscriptEntry,
  byId: Map<string, TranscriptEntry>
): string | null {
  let cur = entry.summary?.parentConversationId ?? null;
  let resolved: string | null = null;
  const visited = new Set<string>([entry.id]);
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const parent = byId.get(cur);
    if (!parent) break;
    resolved = parent.id;
    cur = parent.summary?.parentConversationId ?? null;
  }
  return resolved;
}

function buildSessions(root: string, host: string): {
  sessions: SessionStats[];
  childrenByParent: Map<string, TranscriptEntry[]>;
  entriesById: Map<string, TranscriptEntry>;
} {
  const entries = collectEntries(root);
  const entriesById = new Map(entries.map((e) => [e.id, e]));
  const childrenByParent = new Map<string, TranscriptEntry[]>();
  const topLevel: TranscriptEntry[] = [];

  for (const e of entries) {
    const parentId = resolveRootParent(e, entriesById);
    if (parentId) {
      const list = childrenByParent.get(parentId) ?? [];
      list.push(e);
      childrenByParent.set(parentId, list);
    } else {
      topLevel.push(e);
    }
  }

  const sessions: SessionStats[] = topLevel.map((e) => {
    const p = e.parsed;
    const s = e.summary;
    const cwd = s?.cwd ?? null;
    const subagents: SubagentStats[] = (childrenByParent.get(e.id) ?? []).map((c) => ({
      id: c.id,
      host,
      file: c.file,
      sizeBytes: c.sizeBytes,
      firstTs: c.parsed.firstTs,
      lastTs: c.parsed.lastTs,
      assistantMsgs: c.parsed.assistantMsgs,
      userMsgs: c.parsed.userPrompts + c.parsed.toolResults,
      models: c.parsed.models,
      toolCalls: c.parsed.toolCalls,
      agentName: c.summary?.agentName ?? c.summary?.title ?? null,
      hourlyUsage: c.parsed.hourlyUsage,
      dailyUsage: c.parsed.dailyUsage,
    }));

    return {
      id: e.id,
      host,
      project: projectFromCwd(cwd),
      file: e.file,
      source: "antigravity",
      sizeBytes: e.sizeBytes,
      title: s?.title ?? p.firstPrompt,
      lastPrompt: p.lastPrompt,
      agentName: s?.agentName ?? null,
      firstTs: p.firstTs,
      lastTs: p.lastTs,
      durationMs:
        p.firstTs && p.lastTs
          ? Math.max(0, Date.parse(p.lastTs) - Date.parse(p.firstTs))
          : 0,
      version: null,
      gitBranch: null,
      cwd,
      entrypoint: s?.appDataDir ?? "antigravity",
      permissionModes: [],
      effortModes: p.effortModes,
      counts: {
        records: p.records,
        userPrompts: p.userPrompts,
        toolResults: p.toolResults,
        assistantMsgs: p.assistantMsgs,
        toolUses: p.toolUses,
        attachments: p.attachments,
        system: p.system,
        apiErrors: p.apiErrors,
        sidechain: subagents.length,
      },
      models: p.models,
      toolCalls: p.toolCalls,
      subagents,
      recordTypes: p.recordTypes,
      hourlyUsage: p.hourlyUsage,
      dailyUsage: p.dailyUsage,
    };
  });

  return { sessions, childrenByParent, entriesById };
}

export function scanAntigravityAll(
  root = antigravityRoot(),
  host = "local"
): ProjectStats[] {
  const { sessions } = buildSessions(root, host);
  const grouped = new Map<string, SessionStats[]>();
  for (const session of sessions) {
    const list = grouped.get(session.project) ?? [];
    list.push(session);
    grouped.set(session.project, list);
  }
  return [...grouped].map(([name, list]) => ({
    name: `antigravity:${name}`,
    host,
    displayPath: list.find((s) => s.cwd)?.cwd ?? null,
    sessions: list,
  }));
}

function antigravityTimeline(filePath: string, agent?: string): TimelineEvent[] {
  const events: TimelineEvent[] = [];
  forEachJsonRecord(filePath, (o) => {
    const ts = typeof o.created_at === "string" && o.created_at ? o.created_at : null;
    const type = String(o.type ?? "");
    if (type === "USER_INPUT") {
      const txt = typeof o.content === "string" ? cleanAntigravityPrompt(o.content) : "";
      if (txt) events.push({ ts, kind: "user", text: txt.slice(0, 500), agent });
    } else if (type === "PLANNER_RESPONSE") {
      if (Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          events.push({
            ts,
            kind: "tool_use",
            tool: String(tc?.name ?? tc?.tool ?? "tool"),
            model: typeof o.model === "string" ? o.model : undefined,
            agent,
          });
        }
      }
      const txt =
        typeof o.content === "string" && o.content.trim()
          ? o.content.trim()
          : typeof o.thinking === "string" && o.thinking.trim()
          ? o.thinking.trim()
          : "";
      const hasUsage =
        o.input_tokens != null ||
        o.output_tokens != null ||
        o.cache_read_tokens != null;
      if (txt || hasUsage) {
        events.push({
          ts,
          kind: o.error ? "error" : "assistant",
          model: typeof o.model === "string" ? o.model : undefined,
          text: (o.error ? String(o.error) : txt).slice(0, 500),
          inputTokens: Number(o.input_tokens ?? 0),
          outputTokens: Number(o.output_tokens ?? 0),
          cacheRead: Number(o.cache_read_tokens ?? 0),
          agent,
        });
      }
    } else if (type === "ERROR_MESSAGE") {
      const txt = String(o.error ?? o.content ?? "Error").trim();
      events.push({ ts, kind: "error", text: txt.slice(0, 500), agent });
    } else if (type === "CHECKPOINT") {
      events.push({
        ts,
        kind: "system",
        text: "Context compaction checkpoint",
        inputTokens: Number(o.input_tokens ?? 0),
        outputTokens: Number(o.output_tokens ?? 0),
        cacheRead: Number(o.cache_read_tokens ?? 0),
        agent,
      });
    }
  });
  return events;
}

export function antigravitySessionDetail(
  sessionId: string,
  root = antigravityRoot(),
  host = "local"
): SessionDetail | null {
  const { sessions, childrenByParent } = buildSessions(root, host);
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) return null;
  const timeline = antigravityTimeline(session.file);
  for (const child of childrenByParent.get(session.id) ?? []) {
    const label = child.summary?.agentName ?? child.summary?.title ?? child.id.slice(0, 8);
    timeline.push(...antigravityTimeline(child.file, label));
  }
  timeline.sort((a, b) => (a.ts ?? "").localeCompare(b.ts ?? ""));
  return { session, timeline };
}
