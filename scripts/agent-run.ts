/**
 * CLI runner for the AgentGuard agent (Phase 3).
 *
 *   pnpm agent:scripted          # no-LLM scripted backup (simulated compromised agent)
 *   pnpm agent:llm [task...]     # OpenAI-compatible LLM loop with paid_fetch/send_payment tools
 *
 * Requires the paid API to be running (e.g. `pnpm api:dev`) at API_BASE_URL
 * (default http://127.0.0.1:4021). Events are printed and saved to artifacts/.
 */
import { createAgentRuntime } from '../services/agent/src/runtime.js';
import { writeArtifact } from './lib/chain.js';

function replacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0] === '--llm' ? 'llm' : 'scripted';
  const task = args.slice(mode === 'llm' ? 1 : 0).join(' ').trim() || undefined;
  const runtime = createAgentRuntime();
  console.log(`[agent] mode=${mode}, api=${runtime.apiBaseUrl}`);

  if (mode === 'llm') {
    const result = await runtime.runLlm(task);
    writeArtifact('agent-llm-run.json', result);
    console.log(JSON.stringify(result, replacer, 2));
  } else {
    const result = await runtime.runScripted();
    writeArtifact('agent-scripted-run.json', result);
    writeArtifact('agent-events.json', result.events);
    console.log(JSON.stringify(result, replacer, 2));
  }
}

main().catch((error) => {
  console.error('[agent] FAILED', error);
  process.exit(1);
});
