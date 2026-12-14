// End-to-end over real HTTP: Claude-style OAuth (DCR + PKCE), the Google
// hand-off (faked), then MCP calls with the SDK client.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import type { Config } from '../src/config.js';
import { createFakeGoogle } from './fake-google.js';

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

async function startServer(overrides: Partial<Config> = {}, fakeOpts = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config: Config = {
    port,
    publicUrl: new URL(base),
    googleClientId: 'fake-client-id.apps.googleusercontent.com',
    googleClientSecret: 'fake-secret',
    serverSecret: 'e2e-secret-that-is-at-least-32-characters',
    allowedEmails: ['owner@example.com'],
    allowedRedirectUris: ['https://claude.ai/api/mcp/auth_callback', 'http://localhost/callback'],
    ...overrides,
  };
  const google = createFakeGoogle(fakeOpts);
  const logs: string[] = [];
  const { app } = createApp(config, { fetchFn: google.fetchFn, retryDelaysMs: [1], log: (l) => logs.push(l) });
  const server: Server = await new Promise((r) => {
    const s = app.listen(port, '127.0.0.1', () => r(s));
  });
  return { base, server, google, logs };
}

const noRedirect = { redirect: 'manual' as const };

async function register(base: string, redirect = CLAUDE_CALLBACK) {
  return fetch(`${base}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Claude', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  });
}

/** Runs register → authorize → Google callback → token, like Claude does. */
async function connect(base: string) {
  const reg = await register(base);
  assert.equal(reg.status, 201);
  const { client_id } = (await reg.json()) as any;

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authUrl = new URL(`${base}/authorize`);
  authUrl.search = new URLSearchParams({
    response_type: 'code',
    client_id,
    redirect_uri: CLAUDE_CALLBACK,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'claude-state-123',
    resource: `${base}/mcp`,
  }).toString();
  const auth = await fetch(authUrl, noRedirect);
  assert.equal(auth.status, 302);
  const toGoogle = new URL(auth.headers.get('location')!);
  assert.equal(toGoogle.origin + toGoogle.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(toGoogle.searchParams.get('access_type'), 'offline');
  assert.equal(toGoogle.searchParams.get('redirect_uri'), `${base}/oauth/google/callback`);
  assert.match(toGoogle.searchParams.get('scope')!, /googlehealth\.sleep\.readonly/);
  assert.equal(toGoogle.searchParams.get('code_challenge_method'), 'S256');

  const cb = await fetch(`${base}/oauth/google/callback?code=google-code&state=${encodeURIComponent(toGoogle.searchParams.get('state')!)}`, noRedirect);
  assert.equal(cb.status, 302);
  const back = new URL(cb.headers.get('location')!);
  return { client_id, verifier, back };
}

async function token(base: string, params: Record<string, string>) {
  const res = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });
  return { status: res.status, body: (await res.json()) as any };
}

let ctx: Awaited<ReturnType<typeof startServer>>;
before(async () => {
  ctx = await startServer();
});
after(() => {
  ctx.server.close();
});

test('discovery metadata matches what Claude expects', async () => {
  const prm = (await (await fetch(`${ctx.base}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
  assert.equal(prm.resource, `${ctx.base}/mcp`);
  assert.deepEqual(prm.authorization_servers, [`${ctx.base}/`]);
  const as = (await (await fetch(`${ctx.base}/.well-known/oauth-authorization-server`)).json()) as any;
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.registration_endpoint);
  const unauth = await fetch(`${ctx.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate')!, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);
});

test('registration refuses redirect URIs outside the allowlist', async () => {
  const res = await register(ctx.base, 'https://evil.example/callback');
  assert.equal(res.status, 400);
  const loopback = await register(ctx.base, 'http://localhost:53682/callback');
  assert.equal(loopback.status, 201, 'loopback on any port is allowed');
});

test('full OAuth flow, then MCP tools over Streamable HTTP, then refresh', async () => {
  const { client_id, verifier, back } = await connect(ctx.base);
  assert.equal(back.origin + back.pathname, CLAUDE_CALLBACK);
  assert.equal(back.searchParams.get('state'), 'claude-state-123');
  const code = back.searchParams.get('code')!;
  assert.ok(code);

  // Wrong PKCE verifier is refused.
  const wrong = await token(ctx.base, { grant_type: 'authorization_code', client_id, code, code_verifier: 'x'.repeat(43), redirect_uri: CLAUDE_CALLBACK });
  assert.equal(wrong.status, 400);

  const t = await token(ctx.base, { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK });
  assert.equal(t.status, 200, JSON.stringify(t.body));
  assert.equal(t.body.token_type.toLowerCase(), 'bearer');
  assert.ok(t.body.refresh_token);
  assert.ok(t.body.expires_in > 3000);
  assert.ok(!t.body.access_token.includes('g-access'), 'Google token is not exposed in clear');

  // A code works once.
  const again = await token(ctx.base, { grant_type: 'authorization_code', client_id, code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK });
  assert.equal(again.status, 400);
  assert.equal(again.body.error, 'invalid_grant');

  // MCP with the SDK client.
  const transport = new StreamableHTTPClientTransport(new URL(`${ctx.base}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${t.body.access_token}` } },
  });
  const mcp = new Client({ name: 'e2e', version: '0' });
  await mcp.connect(transport);
  const { tools } = await mcp.listTools();
  assert.deepEqual(tools.map((x) => x.name).sort(), [
    'get_daily_activity',
    'get_daily_vitals',
    'get_day_summary',
    'get_exercises',
    'get_heart_rate_intraday',
    'get_sleep',
  ]);
  assert.ok(tools.every((x) => x.annotations?.readOnlyHint === true));

  const summary = (await mcp.callTool({ name: 'get_day_summary', arguments: { date: '2026-01-05' } })) as any;
  assert.ok(!summary.isError, summary.content?.[0]?.text);
  const data = JSON.parse(summary.content[0].text);
  assert.equal(data.sleep[0].minutes_asleep, 432);
  assert.equal(data.activity.steps, 8000);
  assert.equal(data.vitals.resting_heart_rate_bpm, 58);
  assert.equal(data.exercises[0].name, 'Run');

  const badRange = (await mcp.callTool({ name: 'get_sleep', arguments: { start_date: '2026-01-01', end_date: '2026-03-01' } })) as any;
  assert.equal(badRange.isError, true);
  assert.match(badRange.content[0].text, /maximum is 31/);
  await mcp.close();

  // Refresh gives a new working access token.
  const r = await token(ctx.base, { grant_type: 'refresh_token', client_id, refresh_token: t.body.refresh_token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.notEqual(r.body.access_token, t.body.access_token);
  const lastGoogle = ctx.google.calls.filter((c) => c.url.hostname === 'oauth2.googleapis.com').at(-1)!;
  assert.equal(lastGoogle.body.grant_type, 'refresh_token');
  assert.equal(lastGoogle.body.refresh_token, 'g-refresh-1');

  // Logs never contain codes, tokens or query strings.
  const joined = ctx.logs.join('\n');
  assert.ok(!joined.includes('?'), 'no query strings in logs');
  assert.ok(!joined.includes(t.body.access_token));
});

test('a Google account outside ALLOWED_GOOGLE_EMAILS is refused and its grant revoked', async () => {
  const other = await startServer({}, { email: 'stranger@example.com' });
  try {
    const { back } = await connect(other.base);
    assert.equal(back.searchParams.get('error'), 'access_denied');
    assert.equal(back.searchParams.get('code'), null);
    assert.ok(other.google.calls.some((c) => c.url.href === 'https://oauth2.googleapis.com/revoke'));
  } finally {
    other.server.close();
  }
});

test('an invalid Google refresh token surfaces as invalid_grant so Claude re-asks', async () => {
  const s = await startServer({}, { refreshInvalid: true });
  try {
    const { client_id, verifier, back } = await connect(s.base);
    const t = await token(s.base, { grant_type: 'authorization_code', client_id, code: back.searchParams.get('code')!, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK });
    const r = await token(s.base, { grant_type: 'refresh_token', client_id, refresh_token: t.body.refresh_token });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, 'invalid_grant');
  } finally {
    s.server.close();
  }
});

test('a tampered access token is refused', async () => {
  const res = await fetch(`${ctx.base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer v1.AAAA' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(res.status, 401);
});
