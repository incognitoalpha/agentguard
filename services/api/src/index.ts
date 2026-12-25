import { serve } from '@hono/node-server';
import { createApiApp } from './app.js';

const app = createApiApp();
const port = Number(process.env.API_PORT || process.env.PORT || 4021);
serve({ fetch: app.fetch, port }, (info) => {
  console.log(`x402 resource server listening at http://localhost:${info.port}`);
});
