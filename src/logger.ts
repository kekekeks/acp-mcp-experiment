import * as fs from "node:fs";
import * as path from "node:path";

const MAX_LOGS = 20;

/**
 * File logger that writes to .acp-as-mcp/logs/ with rotation.
 */
export class Logger {
  private stream: fs.WriteStream | null = null;
  private logPath: string;
  private logDir: string;

  constructor(outputDir: string, private tag: string) {
    this.logDir = path.join(outputDir, "..", "logs");
    fs.mkdirSync(this.logDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    this.logPath = path.join(this.logDir, `bridge-${ts}-${process.pid}.log`);
    this.stream = fs.createWriteStream(this.logPath, { flags: "a" });
    this.prune();
  }

  log(level: string, msg: string, ...args: unknown[]) {
    const ts = new Date().toISOString();
    const extra = args.length ? " " + args.map(a => JSON.stringify(a)).join(" ") : "";
    const line = `${ts} [${level}] [${this.tag}] ${msg}${extra}\n`;

    // Always stderr for visibility
    process.stderr.write(line);

    // File
    if (this.stream) {
      this.stream.write(line);
    }
  }

  info(msg: string, ...args: unknown[])  { this.log("INFO", msg, ...args); }
  warn(msg: string, ...args: unknown[])  { this.log("WARN", msg, ...args); }
  error(msg: string, ...args: unknown[]) { this.log("ERROR", msg, ...args); }
  debug(msg: string, ...args: unknown[]) { this.log("DEBUG", msg, ...args); }

  private prune() {
    const files = fs.readdirSync(this.logDir)
      .filter(f => f.startsWith("bridge-") && f.endsWith(".log"))
      .map(f => ({
        name: f,
        mtime: fs.statSync(path.join(this.logDir, f)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const f of files.slice(MAX_LOGS)) {
      fs.unlinkSync(path.join(this.logDir, f.name));
    }
  }
}
