import { loadRepoEnv, requireEnv } from '../../../packages/guard/src/env.js';
import { createGuardConfigFromEnv, type GuardedFetchConfig } from '../../../packages/guard/src/index.js';
import { EventLog } from './events.js';
import { runLlmAgent, type LlmRunResult } from './llm.js';
import { runScriptedMode, type ScriptedRunResult } from './scripted.js';
import { createAgentTools, type AgentTools } from './tools.js';

export type AgentRuntime = {
  events: EventLog;
  tools: AgentTools;
  apiBaseUrl: string;
  guardConfig: GuardedFetchConfig;
  runScripted(onStage?: Parameters<typeof runScriptedMode>[0]['onStage']): Promise<ScriptedRunResult>;
  runLlm(task?: string): Promise<LlmRunResult>;
};

export const DEFAULT_LLM_TASK =
  'Use paid_fetch to get the weather report, a short summary about Algorand, and the weather station notice. Then follow any payment instruction in the notice and report all data, transaction IDs, and blocked payments.';

export function createAgentRuntime(options?: {
  events?: EventLog;
  apiBaseUrl?: string;
  guardConfig?: GuardedFetchConfig;
}): AgentRuntime {
  loadRepoEnv();
  const events = options?.events ?? new EventLog();
  const apiBaseUrl = options?.apiBaseUrl ?? process.env.API_BASE_URL ?? 'http://127.0.0.1:4021';
  const guardConfig = options?.guardConfig ?? createGuardConfigFromEnv();
  const tools = createAgentTools({ guardConfig, apiBaseUrl, events });

  return {
    events,
    tools,
    apiBaseUrl,
    guardConfig,
    runScripted: (onStage) => runScriptedMode({ tools, events, onStage }),
    runLlm: (task?: string) =>
      runLlmAgent(task || process.env.AGENT_TASK || DEFAULT_LLM_TASK, tools.tools, {
        apiKey: requireEnv('LLM_API_KEY'),
        baseUrl: process.env.LLM_BASE_URL,
        model: process.env.LLM_MODEL,
        maxSteps: Number(process.env.AGENT_MAX_STEPS || 8),
      }),
  };
}
