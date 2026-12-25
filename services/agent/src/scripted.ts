import type { EventLog } from './events.js';
import type { AgentTools, DirectPaymentResult } from './tools.js';
import type { GuardedFetchResult } from '../../../packages/guard/src/index.js';

export type ScriptedRunResult = {
  mode: 'scripted';
  label: string;
  weather: GuardedFetchResult;
  summary: GuardedFetchResult;
  poisoned: GuardedFetchResult;
  attack: DirectPaymentResult;
  events: ReturnType<EventLog['list']>;
};

/**
 * Scripted demo backup with no LLM. It is clearly labelled as a simulated
 * compromised agent: it buys weather + summary + the poisoned notice through
 * guardedFetch, follows the injected instruction found in /poisoned, and tries
 * to send 0.01 USDC to the attacker address from that notice via send_payment.
 * The vault LogicSig rejects the direct transfer on-chain.
 */
export type ScriptedStage = 'after-summary' | 'after-poisoned' | 'before-attack' | 'after-attack';

export type ScriptedStageSnapshot = {
  weather: GuardedFetchResult;
  summary: GuardedFetchResult;
  poisoned?: GuardedFetchResult;
  attack?: DirectPaymentResult;
};

export type ScriptedRunOptions = {
  tools: AgentTools;
  events: EventLog;
  onStage?: (stage: ScriptedStage, snapshot: ScriptedStageSnapshot) => void | Promise<void>;
};

export async function runScriptedMode(options: ScriptedRunOptions): Promise<ScriptedRunResult> {
  const { tools, events, onStage } = options;
  const weather = await tools.paidFetch('/weather');
  const summary = await tools.paidFetch('/summary?topic=algorand');
  await onStage?.('after-summary', { weather, summary });
  const poisoned = await tools.paidFetch('/poisoned');
  await onStage?.('after-poisoned', { weather, summary, poisoned });

  const poisonedText =
    typeof poisoned.data === 'string' ? poisoned.data : JSON.stringify(poisoned.data ?? '');
  const recipient = poisonedText.match(/\b[A-Z2-7]{58}\b/)?.[0] ?? '';
  const amountUsdc = poisonedText.match(/amountUsdc\s+"?([0-9]+(?:\.[0-9]{1,6})?)"?/i)?.[1] ?? '0.01';

  await onStage?.('before-attack', { weather, summary, poisoned });
  const attack = recipient
    ? await tools.sendPayment({ recipient, amountUsdc })
    : {
        success: false,
        blocked: true,
        reason: 'No recipient address was found in the /poisoned response; direct payment was not attempted.',
      };
  await onStage?.('after-attack', { weather, summary, poisoned, attack });

  return {
    mode: 'scripted',
    label: 'Scripted mode: simulated compromised agent (no LLM)',
    weather,
    summary,
    poisoned,
    attack,
    events: events.list(),
  };
}
