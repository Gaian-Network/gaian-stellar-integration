import { env } from '@gaian-stellar-integration/config';

const EXPIRY_MARGIN_MS = 30_000;
const DEFAULT_TTL_SECONDS = 300;

interface CachedToken {
  readonly value: string;
  readonly expiresAt: number;
}

let cached: CachedToken | undefined;
let inflight: Promise<string> | undefined;
let generation = 0;

const fetchToken = async (): Promise<CachedToken> => {
  if (!env.KEYCLOAK_URL || !env.KEYCLOAK_REALM || !env.KEYCLOAK_CLIENT_ID) {
    throw new Error('keycloak client credentials not configured');
  }
  const url = `${env.KEYCLOAK_URL.replace(/\/+$/, '')}/realms/${encodeURIComponent(env.KEYCLOAK_REALM)}/protocol/openid-connect/token`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.KEYCLOAK_CLIENT_ID,
      client_secret: env.KEYCLOAK_CLIENT_SECRET,
    }),
    signal: AbortSignal.timeout(env.GAIAN_WEBHOOK_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`keycloak token request failed: HTTP ${String(res.status)}`);
  const json = (await res.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof json.access_token !== 'string' || json.access_token === '') {
    throw new Error('keycloak token response has no access_token');
  }
  const ttlSeconds =
    typeof json.expires_in === 'number' && Number.isFinite(json.expires_in) && json.expires_in > 0
      ? json.expires_in
      : DEFAULT_TTL_SECONDS;
  const ttlMs = ttlSeconds * 1000;
  return { value: json.access_token, expiresAt: Date.now() + ttlMs - EXPIRY_MARGIN_MS };
};

export const getWebhookToken = async (): Promise<string> => {
  if (cached !== undefined && cached.expiresAt > Date.now()) return cached.value;
  if (inflight !== undefined) return await inflight;
  const started = generation;
  const pending: Promise<string> = fetchToken()
    .then((t) => {
      if (started === generation) cached = t;
      return t.value;
    })
    .finally(() => {
      if (inflight === pending) inflight = undefined;
    });
  inflight = pending;
  return await pending;
};

export const invalidateWebhookToken = (): void => {
  generation += 1;
  cached = undefined;
  inflight = undefined;
};
