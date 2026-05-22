import * as fs from "node:fs";
import * as path from "node:path";

const MAX_ONESHOT = 10;

export class OutputManager {
  constructor(private dir: string) {
    fs.mkdirSync(dir, { recursive: true });
  }

  writeOneShot(
    prompt: string,
    model: string,
    text: string,
    stopReason: string,
    elapsed: number
  ): string {
    const ts = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
    const filePath = path.join(this.dir, `oneshot-${ts}.md`);
    this.writeOutput(filePath, prompt, model, text, stopReason, elapsed);
    this.pruneOneShots();
    return filePath;
  }

  writeSessionTurn(
    sessionId: string,
    turn: number,
    prompt: string,
    model: string,
    text: string,
    stopReason: string,
    elapsed: number
  ): string {
    const filePath = path.join(this.dir, `${sessionId}-turn-${String(turn).padStart(3, "0")}.md`);
    this.writeOutput(filePath, prompt, model, text, stopReason, elapsed);
    return filePath;
  }

  deleteSessionOutputs(sessionId: string) {
    const prefix = `${sessionId}-turn-`;
    for (const file of fs.readdirSync(this.dir)) {
      if (file.startsWith(prefix)) {
        fs.unlinkSync(path.join(this.dir, file));
      }
    }
  }

  private writeOutput(
    filePath: string,
    prompt: string,
    model: string,
    text: string,
    stopReason: string,
    elapsed: number
  ) {
    const promptShort = prompt.length > 200 ? prompt.slice(0, 200) + "..." : prompt;
    const content = `# Agent Response
**Prompt:** ${promptShort}
**Model:** ${model}
**Stop reason:** ${stopReason}
**Duration:** ${elapsed.toFixed(1)}s

---

${text}
`;
    fs.writeFileSync(filePath, content);
  }

  private pruneOneShots() {
    const files = fs.readdirSync(this.dir)
      .filter(f => f.startsWith("oneshot-") && f.endsWith(".md"))
      .map(f => ({
        name: f,
        mtime: fs.statSync(path.join(this.dir, f)).mtimeMs,
      }))
      .sort((a, b) => b.mtime - a.mtime);
    for (const file of files.slice(MAX_ONESHOT)) {
      fs.unlinkSync(path.join(this.dir, file.name));
    }
  }
}
