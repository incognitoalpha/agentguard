import { serve } from '@hono/node-server';
import { createDashboardApp } from './app.js';

const app = createDashboardApp();
const port = Number(process.env.DASHBOARD_PORT || process.env.PORT || 4030);

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`AgentGuard dashboard listening at http://localhost:${info.port}`);
  console.log(`  GET  /                 React dashboard (built assets in apps/dashboard/dist)`);
  console.log(`  GET  /api/status       PolicyApp state, vault balances, caps, expiry, allow-list`);
  console.log(`  GET  /api/events       Payment feed proxied from the agent service (/events)`);
  console.log(`  POST /api/actions/build   Build unsigned owner transactions for a dashboard action`);
  console.log(`  POST /api/actions/submit  Submit wallet-signed owner transactions (+ vault LogicSig legs)`);
});
