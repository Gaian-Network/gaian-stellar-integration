import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { after, afterEach, before, beforeEach, describe, it, mock } from 'node:test';

import './support/test-env.js';

import type { OrderRow } from '@gaian-stellar-integration/db';

interface Seen {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly tenant: string | undefined;
  readonly body: string;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => resolve(data));
  });

const listen = (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Server> =>
  new Promise((resolve) => {
    const s = createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });

const portOf = (s: Server): number => (s.address() as { port: number }).port;

const ORDER = {
  orderId: 'ord_pub_1',
  tenantId: 9,
  status: 'completed',
  fiatAmount: '10',
  fiatCurrency: 'VND',
  cryptoAmount: '1',
  cryptoCurrency: 'USDC',
  exchangeRate: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-01-01T00:00:00Z'),
} as unknown as OrderRow;

describe('publishOrderStatusEvent service token', () => {
  let keycloak: Server;
  let webhook: Server;
  let tokenCalls: Seen[];
  let webhookCalls: Seen[];
  let tokenCounter: number;
  let tokenStatus: number;
  let expiresIn: number | undefined;
  let tokenDelayMs: number;
  let webhookScript: number[];
  let publish: typeof import('../src/services/webhook-event-publisher.js').publishOrderStatusEvent;
  let invalidate: () => void;
  let getToken: () => Promise<string>;
  let logger: typeof import('@gaian-stellar-integration/config').logger;

  before(async () => {
    keycloak = await listen((req, res) => {
      void readBody(req).then(async (body) => {
        tokenCalls.push({
          url: req.url ?? '',
          authorization: req.headers['authorization'],
          tenant: undefined,
          body,
        });
        if (tokenStatus !== 200) {
          res.writeHead(tokenStatus).end('{}');
          return;
        }
        tokenCounter += 1;
        const issued = tokenCounter;
        if (tokenDelayMs > 0) await new Promise((r) => setTimeout(r, tokenDelayMs));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: `tok-${String(issued)}`,
            ...(expiresIn !== undefined ? { expires_in: expiresIn } : {}),
          }),
        );
      });
    });
    webhook = await listen((req, res) => {
      void readBody(req).then((body) => {
        webhookCalls.push({
          url: req.url ?? '',
          authorization: req.headers['authorization'],
          tenant: req.headers['x-tenant-id'] as string | undefined,
          body,
        });
        const status = webhookScript.shift() ?? 202;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { status: 'accepted', matchedEndpoints: 1 } }));
      });
    });
    process.env['GAIAN_WEBHOOK_ENABLED'] = 'true';
    process.env['GAIAN_WEBHOOK_URL'] = `http://127.0.0.1:${String(portOf(webhook))}`;
    process.env['GAIAN_WEBHOOK_RETRY_ATTEMPTS'] = '1';
    process.env['KEYCLOAK_URL'] = `http://127.0.0.1:${String(portOf(keycloak))}`;
    process.env['KEYCLOAK_REALM'] = 'gaian';
    process.env['KEYCLOAK_CLIENT_ID'] = 'stellar-integration';
    process.env['KEYCLOAK_CLIENT_SECRET'] = 'shh';

    ({ publishOrderStatusEvent: publish } =
      await import('../src/services/webhook-event-publisher.js'));
    ({ invalidateWebhookToken: invalidate } =
      await import('../src/services/webhook-service-token.js'));
    ({ getWebhookToken: getToken } =
      await import('../src/services/webhook-service-token.js'));
    ({ logger } = await import('@gaian-stellar-integration/config'));
  });

  it('uses a 300s default TTL when expires_in is missing', async () => {
    expiresIn = undefined;
    await publish(ORDER, { id: 1, status: 'completed' });
    await publish(ORDER, { id: 2, status: 'completed' });

    assert.equal(tokenCalls.length, 1);
  });

  it('does not cache a token that was in flight when the cache was invalidated', async () => {
    tokenDelayMs = 100;
    const stale = getToken();
    await new Promise((r) => setTimeout(r, 20));
    invalidate();
    tokenDelayMs = 0;

    assert.equal(await stale, 'tok-1');
    assert.equal(await getToken(), 'tok-2');
    assert.equal(tokenCalls.length, 2);
  });

  after(() => {
    keycloak.close();
    webhook.close();
    keycloak.closeAllConnections();
    webhook.closeAllConnections();
  });

  beforeEach(() => {
    tokenCalls = [];
    webhookCalls = [];
    tokenCounter = 0;
    tokenStatus = 200;
    expiresIn = 300;
    tokenDelayMs = 0;
    webhookScript = [];
    invalidate();
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it('sends the Bearer token to /internal/events and not to Keycloak', async () => {
    await publish(ORDER, { id: 1, status: 'completed' });

    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0]?.url, '/internal/events');
    assert.equal(webhookCalls[0]?.authorization, 'Bearer tok-1');
    assert.equal(webhookCalls[0]?.tenant, '9');
    assert.equal(tokenCalls.length, 1);
    assert.equal(tokenCalls[0]?.url, '/realms/gaian/protocol/openid-connect/token');
    assert.equal(tokenCalls[0]?.authorization, undefined);
    assert.match(tokenCalls[0]?.body ?? '', /grant_type=client_credentials/);
    assert.match(tokenCalls[0]?.body ?? '', /client_id=stellar-integration/);
  });

  it('reuses the cached token for the next event', async () => {
    await publish(ORDER, { id: 1, status: 'completed' });
    await publish(ORDER, { id: 2, status: 'completed' });

    assert.equal(tokenCalls.length, 1);
    assert.deepEqual(
      webhookCalls.map((c) => c.authorization),
      ['Bearer tok-1', 'Bearer tok-1'],
    );
  });

  it('fetches a new token once the cached one is within 30s of expiry', async () => {
    expiresIn = 20;
    await publish(ORDER, { id: 1, status: 'completed' });
    await publish(ORDER, { id: 2, status: 'completed' });

    assert.equal(tokenCalls.length, 2);
    assert.equal(webhookCalls[1]?.authorization, 'Bearer tok-2');
  });

  it('on 401 drops the cached token, gets a new one and resends once', async () => {
    webhookScript = [401];
    await publish(ORDER, { id: 1, status: 'completed' });

    assert.equal(tokenCalls.length, 2);
    assert.deepEqual(
      webhookCalls.map((c) => c.authorization),
      ['Bearer tok-1', 'Bearer tok-2'],
    );
  });

  it('does not loop when the new token is also refused with 401', async () => {
    webhookScript = [401, 401, 401];
    await publish(ORDER, { id: 1, status: 'completed' });

    assert.equal(webhookCalls.length, 2);
    assert.equal(tokenCalls.length, 2);
  });

  it('treats a token fetch failure as retryable and logs the order id', async () => {
    const warn = mock.method(logger, 'warn');
    tokenStatus = 503;
    await publish(ORDER, { id: 1, status: 'completed' });

    assert.equal(tokenCalls.length, 2);
    assert.equal(webhookCalls.length, 0);
    const logged = warn.mock.calls.some(
      (c) => (c.arguments[0] as { orderId?: string } | undefined)?.orderId === 'ord_pub_1',
    );
    assert.ok(logged, 'expected a warn log carrying the order id');
  });

  it('recovers when Keycloak comes back on the retry', async () => {
    tokenStatus = 503;
    const first = publish(ORDER, { id: 1, status: 'completed' });
    setTimeout(() => (tokenStatus = 200), 100);
    await first;

    assert.equal(webhookCalls.length, 1);
    assert.equal(webhookCalls[0]?.authorization, 'Bearer tok-1');
  });
});
