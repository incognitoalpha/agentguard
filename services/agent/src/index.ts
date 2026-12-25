import { serve } from '@hono/node-server';
import { createAgentApp } from './app.js';
import { createAgentRuntime, DEFAULT_LLM_TASK } from './runtime.js';

const runtime = createAgentRuntime();
const app = createAgentApp({
  events: runtime.events,
  runScripted: runtime.runScripted,
  runLlm: runtime.runLlm,
});
const port = Number(process.env.AGENT_PORT || 4022);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`AgentGuard agent service listening at http://localhost:${info.port}`);
  console.log(`  GET  /events                    list allowed/blocked payment attempts`);
  console.log(`  POST /run {"mode":"scripted"}    run the no-LLM simulated compromised agent`);
  console.log(`  POST /run {"mode":"llm","task":"..."} run the LLM tool loop (uses ${DEFAULT_LLM_TASK.slice(0, 30)}... by default)`);
});
