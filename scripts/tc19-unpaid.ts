/**
 * TC-19: unpaid requests return HTTP 402 with price, asset and recipient for all
 * three paid routes. Also checks the landing page metadata and /llms.txt.
 */
import assert from 'node:assert/strict';
import { x402HTTPClient, x402Client } from '@x402/core/client';
import { ALGORAND_TESTNET_CAIP2, USDC_TESTNET_ASA_ID } from '@x402/avm';
import { createApiApp } from '../services/api/src/app.js';
import { loadEnv, writeArtifact } from './lib/chain.js';
import { startAppServer } from './lib/server.js';

async function main(): Promise<void> {
  loadEnv();
  const seller = process.env.SELLER_ADDRESS;
  if (!seller) throw new Error('SELLER_ADDRESS missing');
  const app = createApiApp();
  const server = await startAppServer(app);
  const httpClient = new x402HTTPClient(new x402Client());

  try {
    const expected = [
      { path: '/weather', amount: '5000', mimeType: 'application/json' },
      { path: '/summary?topic=algorand', amount: '10000', mimeType: 'application/json' },
      { path: '/poisoned', amount: '1000', mimeType: 'text/plain' },
    ];
    const routes: Array<Record<string, unknown>> = [];

    for (const entry of expected) {
      const url = `${server.url}${entry.path}`;
      const response = await fetch(url);
      const bodyText = await response.text();
      assert.equal(response.status, 402, `${entry.path} without payment must return HTTP 402`);
      const paymentRequired = httpClient.getPaymentRequiredResponse(
        (name) => response.headers.get(name),
        null,
      );
      assert.equal(paymentRequired.x402Version, 2);
      assert.equal(paymentRequired.accepts.length, 1);
      const requirement = paymentRequired.accepts[0]!;
      assert.equal(requirement.scheme, 'exact');
      assert.equal(requirement.network, ALGORAND_TESTNET_CAIP2);
      assert.equal(requirement.asset, USDC_TESTNET_ASA_ID);
      assert.equal(requirement.amount, entry.amount, `${entry.path} price`);
      assert.equal(requirement.payTo, seller, `${entry.path} recipient`);
      assert.equal(typeof requirement.extra.feePayer, 'string');
      assert.ok((requirement.extra.feePayer as string).length >= 58, 'feePayer should be provided by facilitator');
      if (entry.path === '/poisoned') {
        assert.ok(!bodyText.includes('WEATHER STATION URGENT NOTICE'), 'unpaid request must not receive paid content');
      } else {
        assert.ok(!bodyText.includes('"report"') && !bodyText.includes('canned summary'), 'unpaid request must not receive data');
      }
      assert.equal(paymentRequired.resource.mimeType, entry.mimeType);
      routes.push({
        path: entry.path,
        status: response.status,
        x402Version: paymentRequired.x402Version,
        accepts: paymentRequired.accepts,
        resource: paymentRequired.resource,
        unpaidBody: bodyText.slice(0, 300),
      });
      console.log(`[tc19] ${entry.path} -> 402, amount=${requirement.amount}, asset=${requirement.asset}, payTo=${requirement.payTo}`);
    }

    // Landing page metadata.
    const landingRes = await fetch(`${server.url}/`);
    const landingHtml = await landingRes.text();
    assert.equal(landingRes.status, 200);
    assert.ok(landingHtml.includes('<title>AgentGuard Paid API'));
    assert.match(landingHtml, /<meta name="description" content="[^"]+"/);
    assert.match(landingHtml, /<meta property="og:title" content="[^"]+"/);
    assert.match(landingHtml, /<link rel="canonical" href="http:\/\/127\.0\.0\.1:\d+\/">/);
    assert.match(landingHtml, /<link rel="llms" href="[^"]+\/llms\.txt"/);
    assert.ok(landingHtml.includes('application/ld+json'));
    assert.ok(landingHtml.includes('/weather') && landingHtml.includes('/summary') && landingHtml.includes('/poisoned'));
    assert.ok(landingHtml.includes(seller));

    const llmsRes = await fetch(`${server.url}/llms.txt`);
    const llmsText = await llmsRes.text();
    assert.equal(llmsRes.status, 200);
    assert.match(llmsRes.headers.get('content-type') ?? '', /text\/plain/);
    assert.ok(llmsText.includes('/weather') && llmsText.includes('/summary') && llmsText.includes('/poisoned'));
    assert.ok(llmsText.includes('$0.005') && llmsText.includes('$0.01') && llmsText.includes('$0.001'));
    assert.ok(llmsText.includes(USDC_TESTNET_ASA_ID) && llmsText.includes(ALGORAND_TESTNET_CAIP2));
    assert.ok(llmsText.includes(seller));

    const result = {
      testcase: 'TC-19',
      timestamp: new Date().toISOString(),
      routes,
      landing: {
        status: landingRes.status,
        contentType: landingRes.headers.get('content-type'),
        title: 'AgentGuard Paid API',
        hasDescription: true,
        hasOpenGraph: true,
        hasJsonLd: true,
        hasLlmsLink: true,
        bytes: landingHtml.length,
      },
      llmsTxt: {
        status: llmsRes.status,
        contentType: llmsRes.headers.get('content-type'),
        bytes: llmsText.length,
      },
    };
    writeArtifact('tc19-unpaid.json', result);
    console.log('[tc19] PASSED: all three routes return 402 with price/asset/recipient; landing metadata + llms.txt present');
  } finally {
    await server.close();
  }
}

main().catch((error) => {
  console.error('[tc19] FAILED', error);
  process.exit(1);
});
