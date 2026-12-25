import { Hono } from 'hono';
import { paymentMiddleware } from '@x402/hono';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { ExactAvmScheme } from '@x402/avm/exact/server';
import { ALGORAND_TESTNET_CAIP2, USDC_TESTNET_ASA_ID } from '@x402/avm';
import { loadRepoEnv } from '../../../packages/guard/src/env.js';

loadRepoEnv();

export function createApiApp(options?: { sellerAddress?: string; facilitatorUrl?: string }): Hono {
  const sellerAddress = options?.sellerAddress ?? process.env.SELLER_ADDRESS;
  const facilitatorUrl =
    options?.facilitatorUrl ?? process.env.FACILITATOR_URL ?? 'https://facilitator.goplausible.xyz';
  if (!sellerAddress) throw new Error('Missing required environment variable: SELLER_ADDRESS');

  const facilitatorClient = new HTTPFacilitatorClient({ url: facilitatorUrl });
  const resourceServer = new x402ResourceServer(facilitatorClient);
  resourceServer.register(ALGORAND_TESTNET_CAIP2, new ExactAvmScheme());

  const app = new Hono();

  app.get('/', (c) =>
    c.json({
      name: 'AgentGuard paid API',
      routes: ['GET /weather'],
    }),
  );

  app.use(
    paymentMiddleware(
      {
        'GET /weather': {
          accepts: [
            {
              scheme: 'exact',
              price: '$0.005',
              network: ALGORAND_TESTNET_CAIP2,
              payTo: sellerAddress,
              extra: { asset: USDC_TESTNET_ASA_ID },
            },
          ],
          description: 'Weather data access',
          mimeType: 'application/json',
        },
      },
      resourceServer,
    ),
  );

  app.get('/weather', (c) =>
    c.json({
      report: {
        weather: 'sunny',
        temperature: 70,
        timestamp: new Date().toISOString(),
      },
    }),
  );

  return app;
}
