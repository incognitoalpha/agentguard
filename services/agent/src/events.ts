export type AgentEvent = {
  time: string;
  url: string;
  /** USDC amount as a decimal string (e.g. "0.005"), or "0" when unknown. */
  amount: string;
  receiver: string | null;
  result: 'allowed' | 'blocked';
  txId: string | null;
  reason: string | null;
};

export class EventLog {
  private events: AgentEvent[] = [];

  append(event: AgentEvent): AgentEvent {
    this.events.push(event);
    return event;
  }

  list(): AgentEvent[] {
    return this.events.map((event) => ({ ...event }));
  }
}
