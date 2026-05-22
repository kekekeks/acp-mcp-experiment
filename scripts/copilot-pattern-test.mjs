#!/usr/bin/env node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRIDGE = path.join(ROOT, "dist", "index.js");

function textOf(r) { return r?.content?.[0]?.text ?? ""; }

async function main() {
  console.log("=== Exact Copilot config test ===\n");
  const transport = new StdioClientTransport({
    command: "node",
    args: [
      BRIDGE,
      "--model", "coder:openrouter/openai/gpt-4o-mini",
      "--model", "reviewer:openrouter/deepseek/deepseek-v3.2",
    ],
    cwd: ROOT,
  });
  const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
  await client.connect(transport);
  console.log("Connected\n");

  async function call(label, model) {
    const t0 = Date.now();
    console.log(`  [${label}] model=${model} ...`);
    const r = await client.callTool({
      name: "agent_prompt",
      arguments: { prompt: `Reply with exactly: ${label}`, model },
    });
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`  [${label}] ${textOf(r).split("\n")[0]} (${elapsed}s)\n`);
  }

  await call("CODER", "coder");
  await call("REVIEWER", "reviewer");

  console.log("Both completed!");
  await transport.close();
}

main().catch(e => console.error("FAIL:", e));
