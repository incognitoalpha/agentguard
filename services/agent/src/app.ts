import { Hono } from 'hono';
import { getErrorMessage } from '../../../packages/guard/src/index.js';
import type { EventLog } from './events.js';
import type { AgentRuntime } from './runtime.js';

export function createAgentApp(options: { events: EventLog; runScripted?: AgentRuntime['runScripted']; runLlm?: AgentRuntime['runLlm'] }): Hono {
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true, service: 'agentguard-agent' }));

  app.get('/events', (c) => c.json(options.events.list()));

  app.post('/run', async (c) => {
    let body: { mode?: string; task?: string } = {};
    try {
      body = (await c.req.json()) as { mode?: string; task?: string };
    } catch {
      // Empty/invalid body defaults to scripted mode.
    }
    const mode = body.mode === 'llm' ? 'llm' : 'scripted';
    try {
      if (mode === 'llm') {
        if (!options.runLlm) return c.json({ error: 'LLM runner is not configured' }, 503);
        return c.json(await options.runLlm(body.task));
      }
      if (!options.runScripted) return c.json({ error: 'Scripted runner is not configured' }, 503);
      return c.json(await options.runScripted());
    } catch (error) {
      return c.json({ error: getErrorMessage(error) }, 500);
    }
  });

  return app;
}
