// Runtime configuration, read once from environment variables.

export const HEALTH_SCOPES = [
  'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
  'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
  'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
] as const;

// openid + email let the server check who signed in (ALLOWED_GOOGLE_EMAILS).
export const GOOGLE_SCOPES = ['openid', 'email', ...HEALTH_SCOPES];

// Redirect URIs a client may register by default: Claude's hosted apps, and
// Claude Code's loopback callback (any port is accepted for loopback hosts).
export const DEFAULT_ALLOWED_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'http://localhost/callback',
  'http://127.0.0.1/callback',
];

export interface Config {
  port: number;
  /** Public HTTPS origin of this server, e.g. https://fitbit-mcp-xyz.a.run.app */
  publicUrl: URL;
  googleClientId: string;
  googleClientSecret: string;
  /** At least 32 characters. Encrypts every token this server issues. */
  serverSecret: string;
  /** Lower-case emails allowed to sign in. Empty means any Google account the Google app lets in. */
  allowedEmails: string[];
  allowedRedirectUris: string[];
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable ${name}`);
  return value;
}

function list(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const publicUrl = new URL(required(env, 'PUBLIC_URL'));
  if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
    throw new Error('PUBLIC_URL must be an origin only, like https://example.com');
  }
  const serverSecret = required(env, 'SERVER_SECRET');
  if (serverSecret.length < 32) throw new Error('SERVER_SECRET must be at least 32 characters');
  const redirects = list(env.ALLOWED_REDIRECT_URIS);
  return {
    port: Number(env.PORT ?? 8080),
    publicUrl,
    googleClientId: required(env, 'GOOGLE_CLIENT_ID'),
    googleClientSecret: required(env, 'GOOGLE_CLIENT_SECRET'),
    serverSecret,
    allowedEmails: list(env.ALLOWED_GOOGLE_EMAILS).map((e) => e.toLowerCase()),
    allowedRedirectUris: redirects.length ? redirects : DEFAULT_ALLOWED_REDIRECT_URIS,
  };
}
