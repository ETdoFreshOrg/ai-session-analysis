import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ProjectStats, SessionStats } from "../src/types";
import { remoteStageRoot } from "./hosts";

// The rsync archive keeps transcript files after a host deletes them, but
// some sources are replaced whole on every sync: an OpenCode database that
// drops sessions or is reset would take their usage with it. This store
// keeps every scanned session's stats on the data volume and adds back any
// session that a later scan no longer finds. Swarm rows mirror their ledger
// by design and are not retained.
const NOT_RETAINED = new Set<string>(["swarm"]);

export function sessionStorePath(): string {
  return process.env.AI_SESSION_STORE ?? path.join(remoteStageRoot(), "session-store.sqlite");
}

const keyOf = (s: SessionStats) => `${s.host}\0${s.source}\0${s.id}`;

const calls = (models: SessionStats["models"]) =>
  Object.values(models).reduce((n, u) => n + u.calls, 0);

/** Cheap change marker; the stats are serialized only when it changes. */
function fingerprint(p: ProjectStats, s: SessionStats): string {
  return [p.name, p.displayPath, s.project, s.sizeBytes, s.lastTs, s.title, calls(s.models),
    ...s.subagents.map((a) => `${a.id}:${a.sizeBytes}:${a.lastTs}:${calls(a.models)}`)].join("\0");
}

export interface SessionStore {
  /** Persist this scan and return it plus stored sessions it no longer contains. */
  retain(projects: ProjectStats[]): ProjectStats[];
  close(): void;
}

export function openSessionStore(file = sessionStorePath()): SessionStore {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      key TEXT PRIMARY KEY, host TEXT NOT NULL, source TEXT NOT NULL,
      project TEXT NOT NULL, display_path TEXT, stats TEXT NOT NULL,
      first_seen INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
  const upsert = db.prepare(`INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET project = excluded.project,
      display_path = excluded.display_path, stats = excluded.stats, updated_at = excluded.updated_at`);
  const load = db.prepare("SELECT project, display_path, stats FROM sessions WHERE key = ?");
  const stored = new Set<string>(db.prepare("SELECT key FROM sessions").all().map((r: any) => r.key));
  // Starts empty, so each process re-saves every session once with its parser.
  const written = new Map<string, string>();
  const absent = new Map<string, { project: string; displayPath: string | null; session: SessionStats }>();

  return {
    retain(projects) {
      const seen = new Set<string>();
      const now = Date.now();
      db.exec("BEGIN");
      try {
        for (const p of projects) for (const s of p.sessions) {
          if (NOT_RETAINED.has(s.source)) continue;
          const key = keyOf(s);
          seen.add(key);
          absent.delete(key);
          const fp = fingerprint(p, s);
          if (written.get(key) === fp) continue;
          upsert.run(key, s.host, s.source, p.name, p.displayPath, JSON.stringify(s), now, now);
          written.set(key, fp);
          stored.add(key);
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }

      const out = projects.map((p) => ({ ...p, sessions: [...p.sessions] }));
      const byName = new Map(out.map((p) => [`${p.host}\0${p.name}`, p]));
      for (const key of stored) {
        if (seen.has(key)) continue;
        let kept = absent.get(key);
        if (!kept) {
          const row: any = load.get(key);
          if (!row) continue;
          kept = { project: row.project, displayPath: row.display_path, session: JSON.parse(row.stats) };
          absent.set(key, kept);
        }
        const { session } = kept;
        if (NOT_RETAINED.has(session.source)) continue;
        const pk = `${session.host}\0${kept.project}`;
        let proj = byName.get(pk);
        if (!proj) {
          proj = { name: kept.project, host: session.host, displayPath: kept.displayPath, sessions: [] };
          byName.set(pk, proj);
          out.push(proj);
        }
        proj.sessions.push(session);
      }
      return out;
    },
    close() {
      db.close();
    },
  };
}

let shared: SessionStore | null = null;
let warned = false;

/** scanAll's hook. A store failure never breaks a scan; it is logged once. */
export function retainSessions(projects: ProjectStats[]): ProjectStats[] {
  try {
    shared ??= openSessionStore();
    return shared.retain(projects);
  } catch (e) {
    if (!warned) console.error("session store unavailable:", e);
    warned = true;
    return projects;
  }
}
