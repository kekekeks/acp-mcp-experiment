#!/usr/bin/env node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRIDGE = path.join(ROOT, "dist", "index.js");

function textOf(r) { return r?.content?.[0]?.text ?? ""; }

async function main() {
  console.log("=== Model-switch freeze test ===\n");

  const transport = new StdioClientTransport({
    command: "node",
    args: [
      BRIDGE,
      "--model", "coder:opencode/gpt-5-nano",
      "--model", "reviewer:opencode/gpt-5-nano",
    ],
    cwd: ROOT,
  });

  const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
  await client.connect(transport);
  console.log("Connected\n");

  async function prompt(label, model) {
    const t0 = Date.now();
    console.log(`  [${label}] Starting (model=${model})...`);
    const r = await client.callTool({
      name: "agent_prompt",
      arguments: { prompt: `Reply with exactly: ${label}_OK`, model },
    });
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    const firstLine = textOf(r).split("\n")[0];
    console.log(`  [${label}] ${firstLine} (${elapsed}s)`);
    return firstLine.includes("end_turn");
  }

  const ok1 = await prompt("CODER", "coder");
  console.log(ok1 ? "  PASS #1\n" : "  FAIL #1\n");

  console.log("  Sleeping 2s between calls...\n");
  await new Promise(r => setTimeout(r, 2000));

  const ok2 = await prompt("REVIEWER", "reviewer");
  console.log(ok2 ? "  PASS #2\n" : "  FAIL #2\n");

  console.log("Done");
  await transport.close();
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
