import * as fs from "node:fs";
import * as path from "node:path";

const MAX_SESSIONS = 20;

interface SessionMeta {
  agentName: string;
  model: string | null;
  createdAt: string;
  lastActiveAt: string;
  turnCount: number;
  title: string | null;
}

interface SessionStoreData {
  workspace: string;
  sessions: Record<string, SessionMeta>;
}

export class SessionStore {
  private data: SessionStoreData;
  private filePath: string;
  private outputDir: string;

  constructor(cwd: string, sessionsFile?: string) {
    if (sessionsFile) {
      this.filePath = fs.statSync(sessionsFile).isDirectory()
        ? path.join(sessionsFile, "agent-sessions.json")
        : sessionsFile;
    } else {
      const dir = path.join(cwd, ".acp-as-mcp");
      this.filePath = path.join(dir, "agent-sessions.json");
    }
    this.outputDir = path.join(path.dirname(this.filePath), "outputs");
    fs.mkdirSync(this.outputDir, { recursive: true });
    this.data = { workspace: cwd, sessions: {} };
    this.load();
  }

  private load() {
    try {
      const raw = fs.readFileSync(this.filePath, "utf-8");
      const loaded = JSON.parse(raw) as SessionStoreData;
      if (loaded.workspace === this.data.workspace) {
        this.data = loaded;
      }
    } catch {
      // File doesn't exist or is invalid — start fresh
    }
  }

  private save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = this.filePath + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    fs.renameSync(tmp, this.filePath);
  }

  private prune() {
    const entries = Object.entries(this.data.sessions);
    if (entries.length <= MAX_SESSIONS) return;
    entries.sort((a, b) => b[1].lastActiveAt.localeCompare(a[1].lastActiveAt));
    this.data.sessions = Object.fromEntries(entries.slice(0, MAX_SESSIONS));
  }

  add(sessionId: string, agentName: string, model?: string | null) {
    const now = new Date().toISOString();
    this.data.sessions[sessionId] = {
      agentName,
      model: model ?? null,
      createdAt: now,
      lastActiveAt: now,
      turnCount: 0,
      title: null,
    };
    this.prune();
    this.save();
  }

  update(sessionId: string, updates: { title?: string | null; turnCount?: number }) {
    const entry = this.data.sessions[sessionId];
    if (!entry) return;
    entry.lastActiveAt = new Date().toISOString();
    if (updates.title !== undefined) entry.title = updates.title;
    if (updates.turnCount !== undefined) entry.turnCount = updates.turnCount;
    this.save();
  }

  remove(sessionId: string) {
    delete this.data.sessions[sessionId];
    this.save();
  }

  get(sessionId: string): SessionMeta | undefined {
    return this.data.sessions[sessionId];
  }

  exists(sessionId: string): boolean {
    return sessionId in this.data.sessions;
  }

  list() {
    return Object.entries(this.data.sessions)
      .map(([sessionId, meta]) => ({
        sessionId,
        model: meta.model,
        title: meta.title,
        createdAt: meta.createdAt,
        lastActiveAt: meta.lastActiveAt,
      }))
      .sort((a, b) => b.lastActiveAt.localeCompare(a.lastActiveAt));
  }

  getOutputDir(): string {
    return this.outputDir;
  }
}
