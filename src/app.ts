import express, { type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { getOAuthProtectedResourceMetadataUrl, mcpAuthRouter } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { Config } from './config.js';
import { HealthClient, type FetchFn } from './health-api.js';
import { CONNECTOR_SCOPE, GOOGLE_CALLBACK_PATH, GoogleBackedOAuthProvider } from './oauth.js';
import { registerTools } from './tools.js';

export interface AppDeps {
  /** Replaces global fetch for Google calls (tests). */
  fetchFn?: FetchFn;
  healthBaseUrl?: string;
  retryDelaysMs?: number[];
  log?: (line: string) => void;
}

export function createMcpServer(deps: AppDeps = {}): McpServer {
  const server = new McpServer(
    { name: 'fitbit-health', version: '0.1.0' },
    {
      instructions:
        'Read-only access to the user\'s Fitbit data through the Google Health API: sleep, daily activity, heart and recovery metrics, intraday heart rate and workouts. Dates are YYYY-MM-DD in the user\'s local calendar. Start with get_day_summary for a single day.',
    },
  );
  registerTools(server, (authExtra) => {
    const accessToken = authExtra?.googleAccessToken;
    if (typeof accessToken !== 'string') throw new Error('Not signed in to Google. Reconnect the connector.');
    return new HealthClient({ accessToken, fetchFn: deps.fetchFn, baseUrl: deps.healthBaseUrl, retryDelaysMs: deps.retryDelaysMs });
  });
  return server;
}

export function createApp(config: Config, deps: AppDeps = {}) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const provider = new GoogleBackedOAuthProvider(config, deps.fetchFn);
  const mcpUrl = new URL('/mcp', config.publicUrl);

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Access log without query strings: OAuth codes and state travel there.
  app.use((req, res, next) => {
    const started = Date.now();
    const path = req.originalUrl.split('?')[0];
    res.on('finish', () => log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms`));
    next();
  });

  app.get('/healthz', (_req, res) => {
    res.json({ ok: true });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.publicUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: [CONNECTOR_SCOPE],
      resourceName: 'Fitbit (Google Health)',
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );

  app.get(GOOGLE_CALLBACK_PATH, async (req: Request, res: Response) => {
    try {
      const result = await provider.handleGoogleCallback(req.query as Record<string, unknown>);
      if ('redirect' in result) return res.redirect(302, result.redirect);
      res.status(result.status).type('text/plain').send(result.message);
    } catch {
      res.status(500).type('text/plain').send('Sign-in failed. Try connecting again from Claude.');
    }
  });

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });

  // Stateless Streamable HTTP: a fresh MCP server per request, no sessions.
  app.post('/mcp', bearer, express.json({ limit: '1mb' }), async (req: Request, res: Response) => {
    const server = createMcpServer(deps);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
      }
    }
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set('allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', bearer, methodNotAllowed);
  app.delete('/mcp', bearer, methodNotAllowed);

  return { app, provider };
}
