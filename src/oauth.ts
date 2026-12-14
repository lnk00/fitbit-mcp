// OAuth for Claude, backed by Google sign-in.
//
// Claude talks OAuth 2.1 to this server (dynamic client registration + PKCE).
// When Claude sends you to /authorize, this server sends you on to Google's
// consent screen with offline access, so it gets a Google refresh token. It
// then hands Claude its own tokens, which are the Google tokens sealed
// (AES-256-GCM) with SERVER_SECRET. Nothing is stored server-side.

import { randomBytes, randomUUID, createHash } from 'node:crypto';
import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
  ServerError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { GOOGLE_SCOPES, type Config } from './config.js';
import type { FetchFn } from './health-api.js';
import { Sealer } from './seal.js';

export const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
export const CONNECTOR_SCOPE = 'health.read';
export const GOOGLE_CALLBACK_PATH = '/oauth/google/callback';

const PENDING_TTL_S = 10 * 60;
const CODE_TTL_S = 5 * 60;

interface PendingPayload {
  c: string; // client_id
  r: string; // client's redirect_uri
  cc: string; // client's PKCE code_challenge
  s?: string; // client's state
  gv: string; // our PKCE verifier toward Google
  exp: number;
}

interface CodePayload {
  c: string;
  r: string;
  cc: string;
  ga: string; // Google access token
  gx: number; // Google access token expiry, epoch seconds
  gr: string; // Google refresh token
  jti: string;
  exp: number;
}

interface AccessPayload {
  c: string;
  ga: string;
  exp: number;
}

interface RefreshPayload {
  c: string;
  gr: string;
}

interface GoogleTokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
  error?: string;
  error_description?: string;
}

const nowS = () => Math.floor(Date.now() / 1000);

function isAllowedRedirect(candidate: string, allowed: string[]): boolean {
  let c: URL;
  try {
    c = new URL(candidate);
  } catch {
    return false;
  }
  return allowed.some((a) => {
    const r = new URL(a);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(r.hostname) && r.protocol === 'http:';
    if (loopback) {
      // RFC 8252: any port is fine for loopback redirects.
      return c.protocol === r.protocol && c.hostname === r.hostname && c.pathname === r.pathname && !c.search;
    }
    return c.href === r.href;
  });
}

/** Reads the email claim of an ID token received directly from Google's token endpoint over TLS. */
function emailFromIdToken(idToken: string | undefined): { email?: string; verified: boolean } {
  if (!idToken) return { verified: false };
  try {
    const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
    return { email: typeof payload.email === 'string' ? payload.email.toLowerCase() : undefined, verified: payload.email_verified === true };
  } catch {
    return { verified: false };
  }
}

export class GoogleBackedOAuthProvider implements OAuthServerProvider {
  private readonly sealer: Sealer;
  private readonly fetchFn: FetchFn;
  /** Used authorization codes, kept until they expire, so a code works once. */
  private readonly usedCodes = new Map<string, number>();

  constructor(
    private readonly config: Config,
    fetchFn?: FetchFn,
  ) {
    this.sealer = new Sealer(config.serverSecret);
    this.fetchFn = fetchFn ?? fetch;
  }

  get googleRedirectUri(): string {
    return new URL(GOOGLE_CALLBACK_PATH, this.config.publicUrl).href;
  }

  // ----- dynamic client registration (stateless: the client id is the sealed registration) -----

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId: string) => {
        const info = this.sealer.open<Omit<OAuthClientInformationFull, 'client_id'>>('client', clientId);
        return info ? ({ ...info, client_id: clientId } as OAuthClientInformationFull) : undefined;
      },
      registerClient: (client) => {
        const bad = client.redirect_uris.filter((u) => !isAllowedRedirect(String(u), this.config.allowedRedirectUris));
        if (bad.length) throw new InvalidClientMetadataError(`redirect_uri not allowed on this server: ${bad.join(', ')}`);
        const { client_id: _ignored, ...rest } = client as OAuthClientInformationFull;
        const clientId = this.sealer.seal('client', rest);
        return { ...rest, client_id: clientId } as OAuthClientInformationFull;
      },
    };
  }

  // ----- authorization: hand off to Google -----

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const googleVerifier = randomBytes(32).toString('base64url');
    const pending: PendingPayload = {
      c: client.client_id,
      r: params.redirectUri,
      cc: params.codeChallenge,
      s: params.state,
      gv: googleVerifier,
      exp: nowS() + PENDING_TTL_S,
    };
    const url = new URL(GOOGLE_AUTH_URL);
    url.searchParams.set('client_id', this.config.googleClientId);
    url.searchParams.set('redirect_uri', this.googleRedirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', GOOGLE_SCOPES.join(' '));
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', 'consent');
    url.searchParams.set('include_granted_scopes', 'true');
    url.searchParams.set('state', this.sealer.seal('pending', pending));
    url.searchParams.set('code_challenge', createHash('sha256').update(googleVerifier).digest('base64url'));
    url.searchParams.set('code_challenge_method', 'S256');
    if (this.config.allowedEmails.length === 1) url.searchParams.set('login_hint', this.config.allowedEmails[0]);
    res.redirect(302, url.href);
  }

  /**
   * Handles Google's redirect back. Returns where to send the browser: the
   * client's redirect_uri with a code (or an OAuth error), or null with an
   * HTTP error when the request can't be tied to a client.
   */
  async handleGoogleCallback(query: Record<string, unknown>): Promise<{ redirect: string } | { status: number; message: string }> {
    const pending = typeof query.state === 'string' ? this.sealer.open<PendingPayload>('pending', query.state) : null;
    if (!pending) return { status: 400, message: 'This sign-in link expired or is invalid. Start the connection again from Claude.' };

    const back = (params: Record<string, string>) => {
      const u = new URL(pending.r);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      if (pending.s) u.searchParams.set('state', pending.s);
      return { redirect: u.href };
    };

    if (typeof query.error === 'string' || typeof query.code !== 'string') {
      return back({ error: 'access_denied', error_description: 'Google sign-in was cancelled or refused.' });
    }

    const tokens = await this.googleToken({
      grant_type: 'authorization_code',
      code: query.code,
      redirect_uri: this.googleRedirectUri,
      code_verifier: pending.gv,
    });
    if (!tokens.access_token || tokens.error) {
      return back({ error: 'server_error', error_description: 'Google did not accept the sign-in.' });
    }
    if (!tokens.refresh_token) {
      return back({ error: 'server_error', error_description: 'Google returned no refresh token. Remove the app from your Google account permissions and connect again.' });
    }

    if (this.config.allowedEmails.length) {
      const { email, verified } = emailFromIdToken(tokens.id_token);
      if (!email || !verified || !this.config.allowedEmails.includes(email)) {
        await this.revokeGoogle(tokens.refresh_token);
        return back({ error: 'access_denied', error_description: 'This Google account is not allowed on this connector.' });
      }
    }

    const code: CodePayload = {
      c: pending.c,
      r: pending.r,
      cc: pending.cc,
      ga: tokens.access_token,
      gx: nowS() + (tokens.expires_in ?? 3600),
      gr: tokens.refresh_token,
      jti: randomUUID(),
      exp: nowS() + CODE_TTL_S,
    };
    return back({ code: this.sealer.seal('code', code) });
  }

  // ----- token endpoint -----

  private openCode(client: OAuthClientInformationFull, authorizationCode: string): CodePayload {
    const code = this.sealer.open<CodePayload>('code', authorizationCode);
    if (!code || code.c !== client.client_id) throw new InvalidGrantError('Invalid or expired authorization code');
    return code;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    return this.openCode(client, authorizationCode).cc;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const code = this.openCode(client, authorizationCode);
    if (redirectUri && redirectUri !== code.r) throw new InvalidGrantError('redirect_uri does not match');
    this.pruneUsedCodes();
    if (this.usedCodes.has(code.jti)) throw new InvalidGrantError('Authorization code already used');
    this.usedCodes.set(code.jti, code.exp);
    return this.issue(client.client_id, code.ga, code.gx, code.gr);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const rt = this.sealer.open<RefreshPayload>('refresh', refreshToken);
    if (!rt || rt.c !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
    const tokens = await this.googleToken({ grant_type: 'refresh_token', refresh_token: rt.gr });
    if (tokens.error === 'invalid_grant') throw new InvalidGrantError('Google sign-in expired or was revoked. Reconnect the connector.');
    if (!tokens.access_token) throw new ServerError('Google token refresh failed');
    return this.issue(client.client_id, tokens.access_token, nowS() + (tokens.expires_in ?? 3600), tokens.refresh_token ?? rt.gr);
  }

  private issue(clientId: string, googleAccess: string, googleExpiry: number, googleRefresh: string): OAuthTokens {
    // Expire our token a minute before Google's, so Claude refreshes in time.
    const exp = Math.max(nowS() + 60, googleExpiry - 60);
    const access: AccessPayload = { c: clientId, ga: googleAccess, exp };
    const refresh: RefreshPayload = { c: clientId, gr: googleRefresh };
    return {
      access_token: this.sealer.seal('access', access),
      token_type: 'Bearer',
      expires_in: exp - nowS(),
      refresh_token: this.sealer.seal('refresh', refresh),
      scope: CONNECTOR_SCOPE,
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const access = this.sealer.open<AccessPayload>('access', token);
    if (!access) throw new InvalidTokenError('Invalid or expired access token');
    return {
      token,
      clientId: access.c,
      scopes: [CONNECTOR_SCOPE],
      expiresAt: access.exp,
      extra: { googleAccessToken: access.ga },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const rt = this.sealer.open<RefreshPayload>('refresh', request.token);
    if (rt && rt.c === client.client_id) return this.revokeGoogle(rt.gr);
    const at = this.sealer.open<AccessPayload>('access', request.token);
    if (at && at.c === client.client_id) return this.revokeGoogle(at.ga);
  }

  // ----- Google calls -----

  private async googleToken(params: Record<string, string>): Promise<GoogleTokenResponse> {
    const body = new URLSearchParams({
      ...params,
      client_id: this.config.googleClientId,
      client_secret: this.config.googleClientSecret,
    });
    const res = await this.fetchFn(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body,
    });
    try {
      return (await res.json()) as GoogleTokenResponse;
    } catch {
      return { error: `http_${res.status}` };
    }
  }

  private async revokeGoogle(token: string): Promise<void> {
    try {
      await this.fetchFn(GOOGLE_REVOKE_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }),
      });
    } catch {
      // Best effort.
    }
  }

  private pruneUsedCodes() {
    const now = nowS();
    for (const [jti, exp] of this.usedCodes) if (exp <= now) this.usedCodes.delete(jti);
  }
}
