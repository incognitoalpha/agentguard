import { serve } from '@hono/node-server';
import type { Hono } from 'hono';

export type RunningServer = {
  port: number;
  url: string;
  close(): Promise<void>;
};

/** Starts a Hono app on an ephemeral 127.0.0.1 port (or a requested port) for real HTTP tests. */
export async function startAppServer(app: Hono, port = 0): Promise<RunningServer> {
  let resolvePort!: (port: number) => void;
  const portReady = new Promise<number>((resolve) => {
    resolvePort = resolve;
  });
  const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, (info) => {
    resolvePort(info.port);
  });
  const actualPort = await portReady;
  return {
    port: actualPort,
    url: `http://127.0.0.1:${actualPort}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
