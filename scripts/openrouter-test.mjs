#!/usr/bin/env node
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BRIDGE = path.join(ROOT, "dist", "index.js");

function textOf(r) { return r?.content?.[0]?.text ?? ""; }

async function main() {
  console.log("=== OpenRouter model test ===\n");

  const transport = new StdioClientTransport({
    command: "node",
    args: [
      BRIDGE,
      "--model", "coder:openrouter/openai/gpt-4o-mini",
    ],
    cwd: ROOT,
  });

  const client = new Client({ name: "test", version: "1" }, { capabilities: {} });
  await client.connect(transport);
  console.log("Connected, listing models...\n");

  const models = await client.callTool({ name: "agent_list_models", arguments: {} });
  console.log(textOf(models).slice(0, 300));

  console.log("\n  [1] Starting first OpenRouter prompt...");
  const t0 = Date.now();
  const r1 = await client.callTool({
    name: "agent_prompt",
    arguments: { prompt: "Say: OK-1 and nothing else", model: "coder" },
  });
  console.log(`  [1] ${textOf(r1).split("\n")[0]} (${((Date.now()-t0)/1000).toFixed(1)}s)\n`);

  console.log("  [2] Starting second prompt (same model)...");
  const t1 = Date.now();
  const r2 = await client.callTool({
    name: "agent_prompt",
    arguments: { prompt: "Say: OK-2 and nothing else", model: "coder" },
  });
  console.log(`  [2] ${textOf(r2).split("\n")[0]} (${((Date.now()-t1)/1000).toFixed(1)}s)\n`);

  console.log("Done");
  await transport.close();
}

main().catch(e => { console.error("Fatal:", e); process.exit(1); });
