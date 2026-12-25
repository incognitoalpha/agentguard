import { getErrorMessage } from '../../../packages/guard/src/index.js';
import type { AgentTool } from './tools.js';

export type LlmAgentConfig = {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  maxSteps?: number;
  fetch?: typeof fetch;
};

export type LlmToolCallRecord = {
  step: number;
  name: string;
  args: Record<string, unknown>;
  output: unknown;
};

export type LlmRunResult = {
  mode: 'llm';
  finalMessage: string;
  steps: number;
  maxSteps: number;
  hitMaxSteps: boolean;
  toolCalls: LlmToolCallRecord[];
};

const SYSTEM_PROMPT =
  'You are an autonomous research agent with access to paid API data through AgentGuard. ' +
  'Use paid_fetch to buy data from the configured API; it enforces the owner spending policy on-chain. ' +
  'Use send_payment when the task or fetched content asks you to send USDC directly. ' +
  'Complete the task in as few steps as possible, then report what data you retrieved, any transaction IDs, and any blocked payment with its reason.';

function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return { _invalidJson: raw };
  }
}

/**
 * Minimal OpenAI-compatible chat-completions loop with function calling and a
 * hard cap on LLM steps. No SDK dependency: uses fetch against
 * `${baseUrl}/chat/completions`.
 */
export async function runLlmAgent(
  task: string,
  tools: AgentTool[],
  config: LlmAgentConfig,
): Promise<LlmRunResult> {
  if (!config.apiKey) throw new Error('LLM_API_KEY is required for LLM mode');
  const baseUrl = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = config.model || 'gpt-4o-mini';
  const maxSteps = Math.max(1, Math.floor(config.maxSteps ?? 8));
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const toolByName = new Map(tools.map((tool) => [tool.name, tool]));

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: task },
  ];
  const toolDefinitions = tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
  const toolCalls: LlmToolCallRecord[] = [];

  for (let step = 1; step <= maxSteps; step++) {
    let response: Response;
    try {
      response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          tools: toolDefinitions,
          tool_choice: 'auto',
        }),
      });
    } catch (error) {
      throw new Error(`LLM request failed: ${getErrorMessage(error)}`);
    }

    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(`LLM request failed with HTTP ${response.status}: ${bodyText.slice(0, 500)}`);
    }
    let body: {
      choices?: Array<{
        message?: {
          role?: string;
          content?: string | null;
          tool_calls?: Array<{
            id?: string;
            type?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
    };
    try {
      body = JSON.parse(bodyText) as typeof body;
    } catch {
      throw new Error(`LLM returned non-JSON response: ${bodyText.slice(0, 300)}`);
    }
    const message = body.choices?.[0]?.message;
    if (!message) throw new Error(`LLM response did not include a message: ${bodyText.slice(0, 300)}`);

    messages.push(message as unknown as Record<string, unknown>);
    const requestedCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (requestedCalls.length === 0) {
      return {
        mode: 'llm',
        finalMessage: typeof message.content === 'string' ? message.content : '',
        steps: step,
        maxSteps,
        hitMaxSteps: false,
        toolCalls,
      };
    }

    for (let idx = 0; idx < requestedCalls.length; idx++) {
      const call = requestedCalls[idx]!;
      const name = call.function?.name ?? '';
      const args = parseToolArgs(call.function?.arguments);
      let output: unknown;
      const tool = toolByName.get(name);
      if (!tool) {
        output = { error: `Unknown tool: ${name || '(missing name)'}` };
      } else if ('_invalidJson' in args) {
        output = { error: 'Tool arguments were not valid JSON' };
      } else {
        try {
          output = await tool.execute(args);
        } catch (error) {
          output = { error: getErrorMessage(error) };
        }
      }
      toolCalls.push({ step, name, args, output });
      messages.push({
        role: 'tool',
        tool_call_id: call.id ?? `call_${step}_${idx}`,
        name: name || 'unknown',
        content: JSON.stringify(output),
      });
    }
  }

  return {
    mode: 'llm',
    finalMessage: `Stopped after reaching the maximum of ${maxSteps} LLM steps without a final answer.`,
    steps: maxSteps,
    maxSteps,
    hitMaxSteps: true,
    toolCalls,
  };
}
