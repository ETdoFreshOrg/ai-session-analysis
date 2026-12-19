import path from "node:path";
import os from "node:os";
import fs from "node:fs";

// Keep existing installations readable while moving dashboard-wide settings
// to provider-neutral names. CLAUDE_PROJECTS_DIR remains provider-specific.
export function dashboardEnv(name: string): string | undefined {
  return process.env[`AI_${name}`] ?? process.env[`CLAUDE_${name}`];
}

export interface AntigravitySource {
  /** Subdirectory under `<host>/antigravity/` where this store is staged. */
  sub: string;
  /** rsync source path (home-relative for SSH remotes, absolute for local/mounted). */
  src: string;
}

// A "host" is a machine whose AI-agent transcripts we scan. The local
// machine is always included; remote machines are pulled into a staging dir
// via rsync (see sync.ts) and then scanned from that local copy.
export interface HostSpec {
  id: string;
  label: string;
  /** SSH target ("user@host") for remotes; null for the local machine. */
  ssh: string | null;
  /** Local path to the Claude projects dir to scan. */
  projectsDir: string;
  /** Local path to the Codex sessions dir to scan. */
  codexDir: string;
  /** Local path to the Pi agent sessions dir to scan. */
  piDir: string;
  /** Local path to the OpenCode SQLite database to scan. */
  opencodeDb: string;
  /** Local path to staged Antigravity stores (desktop/cli/t3). */
  antigravityDir: string;
  /** Explicitly configured read-only swarm ledger on the source host. */
  swarmDatabase?: string;
  /** Compact usage snapshot staged in the dashboard's durable archive. */
  swarmSnapshot?: string;
  /**
   * rsync SOURCE for Claude projects. For SSH remotes this is an SSH-side,
   * home-relative path (e.g. ".claude/projects/"); for the local host it is an
   * ABSOLUTE local path (e.g. "/Users/you/.claude/projects/"). A trailing slash
   * is REQUIRED so rsync copies the directory CONTENTS (not a nested subdir).
   * Empty string means "this host is scanned in place; do not rsync".
   */
  remoteProjects: string;
  /** rsync SOURCE for Codex sessions; same conventions as remoteProjects. */
  remoteCodex: string;
  /** rsync SOURCE for Pi sessions; same conventions as remoteProjects. */
  remotePi: string;
  /** rsync SOURCE directory containing opencode.db and its WAL files. */
  remoteOpenCode: string;
  /** rsync SOURCE directories for Antigravity stores (desktop, CLI, T3 ACP). */
  remoteAntigravity: AntigravitySource[];
  /**
   * --rsync-path override: the command to run on the remote to invoke rsync.
   * Used for Windows hosts that have no native rsync but can reach one through
   * WSL (e.g. "wsl -d Ubuntu rsync", reading Windows files under /mnt/c).
   */
  rsyncPath: string | null;
}

/** Where remote transcripts are staged locally before scanning. */
export function remoteStageRoot(): string {
  const configured = dashboardEnv("REMOTE_CACHE");
  if (configured !== undefined) return configured;
  const legacy = path.join(os.homedir(), ".claude-remotes");
  // Never silently abandon an existing durable archive after an upgrade.
  return fs.existsSync(legacy) ? legacy : path.join(os.homedir(), ".ai-remotes");
}

interface RemoteDef {
  id: string;
  /** null: retired host, scanned from its archive but never synced. */
  ssh: string | null;
  remoteProjects?: string;
  remoteCodex?: string;
  remotePi?: string;
  remoteOpenCode?: string;
  remoteAntigravity?: AntigravitySource[];
  rsyncPath?: string;
}

const DEFAULT_REMOTE_ANTIGRAVITY: AntigravitySource[] = [
  { sub: "desktop", src: ".gemini/antigravity/" },
  { sub: "cli", src: ".gemini/antigravity-cli/" },
  { sub: "t3", src: ".t3/userdata/providers/antigravity/" },
];

interface MountedHostDef {
  projectsDir?: string;
  codexDir?: string;
  piDir?: string;
  opencodeDir?: string;
  antigravityDirs?: Record<string, string>;
}

function withTrailingSlash(dir?: string): string {
  if (!dir) return "";
  return dir.endsWith("/") ? dir : dir + "/";
}

function parseMountedHosts(): Record<string, MountedHostDef> {
  const raw = dashboardEnv("MOUNTED_HOSTS");
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    throw new Error("AI_MOUNTED_HOSTS must be a JSON object mapping host labels to source directories");
  }
  return parsed as Record<string, MountedHostDef>;
}

// Built-in remotes — macOS hosts pulled over plain rsync with home-relative
// paths. The machine running this dashboard is etzmacminim2 itself, so it's
// scanned directly as the local host (below) rather than pulled over SSH.
const BUILTIN_REMOTES: RemoteDef[] = [
  { id: "etzmacstudiom4max", ssh: "etgarcia@etzmacstudiom4max.lan" },
  { id: "etzmacbookprom1", ssh: "etgarcia@etzmacbookprom1.lan" },
];

// Optional env override: comma-separated "id=user@host" pairs (unix defaults).
// A bare "id" (or "id=") keeps a retired host's archived sessions without
// syncing it. When set, it replaces the built-in remote list.
function envRemotes(): RemoteDef[] | null {
  const spec = dashboardEnv("REMOTE_HOSTS");
  if (!spec) return null;
  const out: RemoteDef[] = [];
  for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    const id = (eq < 0 ? part : part.slice(0, eq)).trim();
    const ssh = eq < 0 ? "" : part.slice(eq + 1).trim();
    if (id) out.push({ id, ssh: ssh || null });
  }
  return out;
}

export const CLOUD_HOSTS = ["cloud", "dot"] as const;

/**
 * Which cloud machine a cloud-exported thread belongs to. Dot and its
 * Heartbeat Dreamer threads run in Codex's hosted /workspace/scratch
 * sandboxes; other cloud tasks run against a connected workspace.
 */
export function cloudMachine(cwd: string | null): (typeof CLOUD_HOSTS)[number] {
  return cwd?.startsWith("/workspace/scratch/") ? "dot" : "cloud";
}

let cached: HostSpec[] | null = null;

export function hosts(): HostSpec[] {
  if (cached) return cached;
  const list: HostSpec[] = [];
  const swarmDatabases = JSON.parse(process.env.AI_SWARM_DATABASES ?? "{}");
  if (!swarmDatabases || Array.isArray(swarmDatabases) || typeof swarmDatabases !== "object" ||
      !Object.values(swarmDatabases).every(v => typeof v === "string" && v.length > 0))
    throw new Error("AI_SWARM_DATABASES must map host labels to database paths");

  const localLabel = dashboardEnv("LOCAL_LABEL") ?? "etzmacminim2";
  const localStage = path.join(remoteStageRoot(), localLabel);
  // A containerized deployment has no meaningful local archive. In that mode
  // every source host is declared through AI_REMOTE_HOSTS and staged in the
  // persistent cache volume.
  if (dashboardEnv("DISABLE_LOCAL") !== "1") list.push({
    id: "local",
    label: localLabel,
    ssh: null,
    // Scan the durable staging archive, NOT the live dir, so a deleted live
    // session survives in the dashboard (the local rsync below is append/update
    // only — no --delete).
    projectsDir: path.join(localStage, "projects"),
    codexDir: path.join(localStage, "codex"),
    piDir: path.join(localStage, "pi"),
    opencodeDb: path.join(localStage, "opencode", "opencode.db"),
    antigravityDir: path.join(localStage, "antigravity"),
    // COPY SOURCE for the local self-archive rsync: the LIVE dirs. Absolute
    // paths, trailing slash mandatory (copies contents into the stage dir).
    // The CLAUDE_PROJECTS_DIR / CODEX_SESSIONS_DIR env overrides now select the
    // SOURCE that gets archived (was: the scan target).
    remoteProjects:
      (process.env.CLAUDE_PROJECTS_DIR ??
        path.join(os.homedir(), ".claude", "projects")) + "/",
    remoteCodex:
      (process.env.CODEX_SESSIONS_DIR ??
        path.join(os.homedir(), ".codex", "sessions")) + "/",
    remotePi:
      (process.env.PI_SESSIONS_DIR ??
        path.join(os.homedir(), ".pi", "agent", "sessions")) + "/",
    remoteOpenCode:
      (process.env.OPENCODE_DATA_DIR ??
        path.join(os.homedir(), ".local", "share", "opencode")) + "/",
    remoteAntigravity: [
      {
        sub: "desktop",
        src: withTrailingSlash(
          process.env.ANTIGRAVITY_DESKTOP_DIR ??
            path.join(os.homedir(), ".gemini", "antigravity")
        ),
      },
      {
        sub: "cli",
        src: withTrailingSlash(
          process.env.ANTIGRAVITY_CLI_DIR ??
            path.join(os.homedir(), ".gemini", "antigravity-cli")
        ),
      },
      {
        sub: "t3",
        src: withTrailingSlash(
          process.env.ANTIGRAVITY_T3_DIR ??
            path.join(os.homedir(), ".t3", "userdata", "providers", "antigravity")
        ),
      },
    ],
    rsyncPath: null,
  });

  for (const r of envRemotes() ?? BUILTIN_REMOTES) {
    const base = path.join(remoteStageRoot(), r.id);
    const live = r.ssh !== null;
    list.push({
      id: r.id,
      label: r.id,
      ssh: r.ssh,
      projectsDir: path.join(base, "projects"),
      codexDir: path.join(base, "codex"),
      piDir: path.join(base, "pi"),
      opencodeDb: path.join(base, "opencode", "opencode.db"),
      antigravityDir: path.join(base, "antigravity"),
      remoteProjects: live ? r.remoteProjects ?? ".claude/projects/" : "",
      remoteCodex: live ? r.remoteCodex ?? ".codex/sessions/" : "",
      remotePi: live ? r.remotePi ?? ".pi/agent/sessions/" : "",
      remoteOpenCode: live ? r.remoteOpenCode ?? ".local/share/opencode/" : "",
      remoteAntigravity: live
        ? r.remoteAntigravity ?? DEFAULT_REMOTE_ANTIGRAVITY
        : [],
      rsyncPath: r.rsyncPath ?? null,
    });
  }

  // Locally mounted container/volume hosts (e.g. hosted t3-code-server data
  // volume). Synced append-only into the archive volume via local rsync.
  for (const [id, def] of Object.entries(parseMountedHosts())) {
    if (!id || !def || typeof def !== "object") continue;
    const base = path.join(remoteStageRoot(), id);
    const agDirs = def.antigravityDirs && typeof def.antigravityDirs === "object"
      ? Object.entries(def.antigravityDirs)
          .filter(([sub, src]) => sub && typeof src === "string" && src.length > 0)
          .map(([sub, src]) => ({ sub, src: withTrailingSlash(src) }))
      : [];
    list.push({
      id,
      label: id,
      ssh: null,
      projectsDir: path.join(base, "projects"),
      codexDir: path.join(base, "codex"),
      piDir: path.join(base, "pi"),
      opencodeDb: path.join(base, "opencode", "opencode.db"),
      antigravityDir: path.join(base, "antigravity"),
      remoteProjects: withTrailingSlash(def.projectsDir),
      remoteCodex: withTrailingSlash(def.codexDir),
      remotePi: withTrailingSlash(def.piDir),
      remoteOpenCode: withTrailingSlash(def.opencodeDir),
      remoteAntigravity: agDirs,
      rsyncPath: null,
    });
  }

  // Codex cloud exports appear as two machines: "dot" for Dot's hosted
  // threads and "cloud" for other cloud tasks (see cloudMachine).
  const cloudDir = process.env.AI_CLOUD_CODEX_DIR;
  if (cloudDir) for (const id of CLOUD_HOSTS) list.push({
    id, label: id, ssh: null,
    projectsDir: path.join(cloudDir, "no-claude"),
    codexDir: cloudDir, piDir: path.join(cloudDir, "no-pi"),
    opencodeDb: path.join(cloudDir, "no-opencode.db"),
    antigravityDir: path.join(cloudDir, "no-antigravity"),
    remoteProjects: "", remoteCodex: "", remotePi: "", remoteOpenCode: "",
    remoteAntigravity: [], rsyncPath: null,
  });

  // A saved swarm snapshot stays scannable after its database is dropped
  // from AI_SWARM_DATABASES; only configured databases are re-exported.
  for (const host of list) {
    const snapshot = path.join(remoteStageRoot(), host.label, "swarm-usage.json");
    if (fs.existsSync(snapshot)) host.swarmSnapshot = snapshot;
  }
  for (const [label, database] of Object.entries(swarmDatabases)) {
    const host = list.find(h => h.label === label || h.id === label);
    if (!host) throw new Error(`Unknown swarm source host: ${label}`);
    host.swarmDatabase = database as string;
    host.swarmSnapshot = path.join(remoteStageRoot(), host.label, "swarm-usage.json");
  }
  cached = list;
  return list;
}

export function hostById(idOrLabel: string): HostSpec | undefined {
  return hosts().find((h) => h.id === idOrLabel || h.label === idOrLabel);
}
