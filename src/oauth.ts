import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response, Express } from 'express';
import express from 'express';
import type {
  OAuthServerProvider,
  AuthorizationParams,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidGrantError,
  InvalidTokenError,
  InvalidRequestError,
  InvalidScopeError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  mcpAuthRouter,
  createOAuthMetadata,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { opaque, digest, type Store } from './store.js';
import { readJson, API_BASE, type Fetch } from './api.js';

export type OAuthConfig = {
  publicUrl: string;
  clientId: string;
  clientSecret?: string;
  scopes: string[];
};
type Transaction = {
  clientId: string;
  params: AuthorizationParams & { resource?: URL | string };
  browser: string;
  verifier: string;
};
type Grant = {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  upstreamToken: string;
  scopes: string[];
};
type Credential = {
  clientId: string;
  upstreamToken: string;
  resource: string;
  expiresAt: number;
  previousExpiry?: number;
  seed: string;
  generation: number;
};
const RETRY_SECONDS = 10;
const CLIENT_TTL = 30 * 24 * 60 * 60;
const REFRESH_TTL = 15 * 24 * 60 * 60;
function refreshToken(family: string, seed: string, generation: number) {
  const payload = family + '.' + generation;
  return payload + '.' + createHmac('sha256', seed).update(payload).digest('base64url');
}
// Domain separation keeps an access token distinct from a signed refresh token.
// Derive the same pair on a short retry without persisting bearer tokens.
function accessToken(family: string, seed: string, generation: number) {
  return (
    family +
    '.' +
    createHmac('sha256', seed)
      .update('access:' + family + '.' + generation)
      .digest('base64url')
  );
}
function accessExpiry(token: string, credential: Credential) {
  const family = token.split('.')[0]!;
  if (matches(token, accessToken(family, credential.seed, credential.generation)))
    return credential.expiresAt;
  if (
    credential.previousExpiry &&
    matches(token, accessToken(family, credential.seed, credential.generation - 1))
  )
    return credential.previousExpiry;
  return 0;
}
function tokenPair(family: string, credential: Credential): OAuthTokens {
  return {
    access_token: accessToken(family, credential.seed, credential.generation),
    refresh_token: refreshToken(family, credential.seed, credential.generation),
    token_type: 'Bearer',
    expires_in: credential.expiresAt - Math.floor(Date.now() / 1000),
    scope: 'wynncraft:read',
  };
}
function matches(a: string, b: string) {
  const actual = Buffer.from(a),
    expected = Buffer.from(b);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
const TOKEN_TTL = 24 * 60 * 60;
const COOKIE = '__Host-wynncraft_oauth';
export const PUBLIC_METADATA_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=60';
const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export class WynncraftOAuthProvider implements OAuthServerProvider {
  readonly resource: string;
  readonly clientsStore;
  constructor(
    readonly config: OAuthConfig,
    readonly store: Store,
    readonly fetcher: Fetch = fetch,
  ) {
    this.resource = new URL('/mcp', config.publicUrl).href;
    this.clientsStore = {
      getClient: (id: string) => store.get<OAuthClientInformationFull>(`client:${digest(id)}`),
      registerClient: async (
        input: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
      ) => {
        // Public MCP clients use PKCE. Never fetch client-supplied URLs.
        if (input.token_endpoint_auth_method && input.token_endpoint_auth_method !== 'none')
          throw new InvalidRequestError(
            'Register as a public client with token_endpoint_auth_method=none',
          );
        if (input.redirect_uris.length > 10)
          throw new InvalidRequestError('Too many redirect URIs');
        for (const redirect of input.redirect_uris) {
          const url = new URL(redirect);
          if (
            url.username ||
            url.password ||
            url.hash ||
            (url.protocol !== 'https:' &&
              !(
                url.protocol === 'http:' &&
                ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
              ))
          )
            throw new InvalidRequestError('Redirect URIs must use HTTPS or HTTP loopback');
        }
        const client: OAuthClientInformationFull = {
          ...input,
          client_id: opaque(),
          client_id_issued_at: Math.floor(Date.now() / 1000),
          token_endpoint_auth_method: 'none',
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
        };
        delete client.client_secret;
        delete client.client_secret_expires_at;
        await store.put(`client:${digest(client.client_id)}`, client, CLIENT_TTL);
        return client;
      },
    };
  }
  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response) {
    if (params.resource?.href !== this.resource)
      throw new InvalidRequestError('resource must identify this MCP endpoint');
    if (params.scopes?.some((s) => s !== 'wynncraft:read'))
      throw new InvalidScopeError('Only wynncraft:read is supported');
    if (!/^[A-Za-z0-9_-]{43}$/u.test(params.codeChallenge))
      throw new InvalidRequestError('Invalid S256 challenge');
    const state = opaque(),
      browser = opaque(),
      verifier = opaque();
    await this.store.put(
      `state:${digest(state)}`,
      { clientId: client.client_id, params, browser: digest(browser), verifier },
      300,
    );
    res.cookie(COOKIE, browser, {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      maxAge: 300_000,
    });
    const url = new URL('https://wynncraft.com/authorize');
    for (const [k, v] of Object.entries({
      client_id: this.config.clientId,
      redirect_uri: new URL('/oauth/callback', this.config.publicUrl).href,
      response_type: 'code',
      scope: this.config.scopes.join(' '),
      state,
      code_challenge: digest(verifier),
      code_challenge_method: 'S256',
      // Wynncraft's current authorization page requires this alias in addition to the documented method.
      code_challenge_type: 'S256',
    }))
      url.searchParams.set(k, v);
    res.redirect(302, url.href);
  }
  async callback(req: Request, res: Response) {
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const transaction = await this.store.get<Transaction>(`state:${digest(state)}`);
    if (!transaction || !this.browserMatches(req, transaction.browser)) {
      res.status(400).send('Login expired or browser state mismatch. Restart login.');
      return;
    }
    // Consume only after browser binding has been checked; GETDEL prevents replay across instances.
    const consumed = await this.store.take<Transaction>(`state:${digest(state)}`);
    if (!consumed) {
      res.status(400).send('Login already used.');
      return;
    }
    const redirectError = (error: string) => {
      const redirect = new URL(consumed.params.redirectUri);
      redirect.searchParams.set('iss', new URL(this.config.publicUrl).href);
      redirect.searchParams.set('error', error);
      if (consumed.params.state !== undefined)
        redirect.searchParams.set('state', consumed.params.state);
      res.clearCookie(COOKIE, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
      res.redirect(302, redirect.href);
    };
    if (req.query.error || typeof req.query.code !== 'string') {
      redirectError(req.query.error ? 'access_denied' : 'server_error');
      return;
    }
    try {
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: req.query.code,
        client_id: this.config.clientId,
        redirect_uri: new URL('/oauth/callback', this.config.publicUrl).href,
        code_verifier: consumed.verifier,
      });
      if (this.config.clientSecret) body.set('client_secret', this.config.clientSecret);
      const response = await this.fetcher(`${API_BASE}/oauth/token`, {
        method: 'POST',
        body,
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error('Wynncraft token exchange failed');
      const token = (await readJson(response)) as { access_token?: unknown; scope?: unknown };
      if (
        typeof token.access_token !== 'string' ||
        typeof token.scope !== 'string' ||
        !token.scope.split(' ').includes('identify')
      )
        throw new Error('Invalid Wynncraft token response');
      // Renew browser binding so consent gets its full five-minute lifetime after login.
      const browser = req.headers.cookie
        ?.split(';')
        .map((c) => c.trim())
        .find((c) => c.startsWith(`${COOKIE}=`))
        ?.slice(COOKIE.length + 1);
      res.cookie(COOKIE, browser!, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 300_000,
      });
      const consent = opaque();
      const grant: Grant = {
        clientId: consumed.clientId,
        redirectUri: consumed.params.redirectUri,
        challenge: consumed.params.codeChallenge,
        resource: this.resource,
        upstreamToken: token.access_token,
        scopes: token.scope.split(' '),
      };
      await this.store.put(
        `consent:${digest(consent)}`,
        { grant, browser: consumed.browser, state: consumed.params.state },
        300,
      );
      const client = await this.clientsStore.getClient(consumed.clientId);
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; form-action 'self' ${new URL(grant.redirectUri).origin}; frame-ancestors 'none'; base-uri 'none'`,
      );
      res
        .type('html')
        .send(
          `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Connect Wynncraft</title><main><h1>Connect your Wynncraft account</h1><p>Allow <strong>${escapeHtml(client?.client_name ?? 'MCP client')}</strong> to read Wynncraft data using your account?</p><p>Client ID: <code>${escapeHtml(consumed.clientId)}</code></p><p>Return address: <code>${escapeHtml(grant.redirectUri)}</code></p><p>Wynncraft permissions: ${escapeHtml(grant.scopes.join(', '))}</p><p>This includes private data allowed by these permissions. Only continue if you started this connection and trust this client.</p><form method="post" action="/oauth/consent"><input type="hidden" name="consent" value="${consent}"><button name="decision" value="allow">Allow connection</button> <button name="decision" value="deny">Cancel</button></form></main></html>`,
        );
    } catch {
      if (!res.headersSent) redirectError('server_error');
    }
  }
  private browserMatches(req: Request, expected: string) {
    const value = req.headers.cookie
      ?.split(';')
      .map((c) => c.trim())
      .find((c) => c.startsWith(`${COOKIE}=`))
      ?.slice(COOKIE.length + 1);
    return !!value && digest(value) === expected;
  }
  async consent(req: Request, res: Response) {
    if (req.get('origin') !== new URL(this.config.publicUrl).origin) {
      res.sendStatus(403);
      return;
    }
    const id = typeof req.body?.consent === 'string' ? req.body.consent : '';
    const pending = await this.store.get<{ grant: Grant; browser: string; state?: string }>(
      `consent:${digest(id)}`,
    );
    if (!pending || !this.browserMatches(req, pending.browser)) {
      res.status(400).send('Consent expired. Restart login.');
      return;
    }
    if (!(await this.store.take(`consent:${digest(id)}`))) {
      res.sendStatus(400);
      return;
    }
    const url = new URL(pending.grant.redirectUri);
    url.searchParams.set('iss', new URL(this.config.publicUrl).href);
    if (pending.state !== undefined) url.searchParams.set('state', pending.state);
    if (req.body.decision === 'allow') {
      const code = opaque();
      await this.store.put(`code:${digest(code)}`, pending.grant, 120);
      url.searchParams.set('code', code);
    } else url.searchParams.set('error', 'access_denied');
    res.clearCookie(COOKIE, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    res.redirect(303, url.href);
  }
  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string) {
    const grant = await this.store.get<Grant>(`code:${digest(code)}`);
    if (!grant || grant.clientId !== client.client_id)
      throw new InvalidGrantError('Invalid authorization code');
    return grant.challenge;
  }
  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const grant = await this.store.get<Grant>(`code:${digest(code)}`);
    if (
      !grant ||
      grant.clientId !== client.client_id ||
      grant.redirectUri !== redirectUri ||
      grant.resource !== resource?.href
    )
      throw new InvalidGrantError('Code binding mismatch');
    if (!(await this.store.take(`code:${digest(code)}`)))
      throw new InvalidGrantError('Authorization code already used');
    return this.issue(client, opaque(), {
      clientId: client.client_id,
      resource: grant.resource,
      upstreamToken: grant.upstreamToken,
      seed: opaque(),
      generation: 0,
    });
  }

  private async issue(
    client: OAuthClientInformationFull,
    family: string,
    grant: Omit<Credential, 'expiresAt'>,
  ): Promise<OAuthTokens> {
    if (!(await this.store.touch(`client:${digest(client.client_id)}`, CLIENT_TTL)))
      throw new InvalidGrantError('Client expired');
    const credential: Credential = {
      ...grant,
      expiresAt: Math.floor(Date.now() / 1000) + TOKEN_TTL,
    };
    const id = 'family:' + digest(family);
    if (grant.generation === 0) await this.store.put(id, credential, REFRESH_TTL);
    else if (!(await this.store.rotate(id, grant.generation - 1, credential, REFRESH_TTL))) {
      // A parallel request may have won. Only return the committed replacement.
      const { value: current, recent } = await this.store.readRotation<Credential>(
        id,
        RETRY_SECONDS,
      );
      if (!current || current.seed !== grant.seed)
        throw new InvalidGrantError('Refresh token revoked');
      return this.retryRefresh(family, current, grant.generation - 1, recent);
    }
    return tokenPair(family, credential);
  }

  private async retryRefresh(
    family: string,
    current: Credential,
    generation: number,
    recent: boolean,
  ) {
    if (generation === current.generation - 1 && recent) return tokenPair(family, current);
    await this.store.delete('family:' + digest(family));
    throw new InvalidGrantError('Refresh token already used');
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    token: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (scopes && (scopes.length !== 1 || scopes[0] !== 'wynncraft:read'))
      throw new InvalidScopeError('Invalid refresh scope');
    const [family = '', version = ''] = token.split('.');
    const id = 'family:' + digest(family);
    const { value: credential, recent } = await this.store.readRotation<Credential>(
      id,
      RETRY_SECONDS,
    );
    const generation = Number(version);
    if (
      !credential ||
      credential.clientId !== client.client_id ||
      credential.resource !== this.resource ||
      (resource && resource.href !== this.resource) ||
      !Number.isSafeInteger(generation) ||
      !matches(token, refreshToken(family, credential.seed, generation))
    )
      throw new InvalidGrantError('Invalid refresh token');
    if (generation !== credential.generation)
      return this.retryRefresh(family, credential, generation, recent);
    return this.issue(client, family, {
      ...credential,
      previousExpiry: credential.expiresAt,
      generation: generation + 1,
    });
  }

  private readonly verified = new WeakMap<AuthInfo, string>();
  upstreamToken(auth: AuthInfo) {
    const token = this.verified.get(auth);
    if (!token) throw new InvalidTokenError('Missing verified credential');
    return token;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const credential = await this.store.get<Credential>('family:' + digest(token.split('.')[0]!));
    if (!credential || credential.resource !== this.resource)
      throw new InvalidTokenError('Token invalid or expired');
    const expiresAt = accessExpiry(token, credential);
    if (expiresAt <= Date.now() / 1000) throw new InvalidTokenError('Token invalid or expired');
    const auth = {
      token,
      clientId: credential.clientId,
      scopes: ['wynncraft:read'],
      expiresAt,
      resource: new URL(credential.resource),
    };
    this.verified.set(auth, credential.upstreamToken);
    return auth;
  }
  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest) {
    const family = request.token.split('.')[0]!;
    const id = 'family:' + digest(family);
    const { value: credential, recent } = await this.store.readRotation<Credential>(
      id,
      RETRY_SECONDS,
    );
    if (
      credential?.clientId === client.client_id &&
      credential.resource === this.resource &&
      (accessExpiry(request.token, credential) > Date.now() / 1000 ||
        matches(request.token, refreshToken(family, credential.seed, credential.generation)) ||
        (credential.generation > 0 &&
          recent &&
          matches(request.token, refreshToken(family, credential.seed, credential.generation - 1))))
    )
      await this.store.delete(id);
  }
}

export function installOAuth(app: Express, provider: WynncraftOAuthProvider) {
  const metadata = createOAuthMetadata({
    provider,
    issuerUrl: new URL(provider.config.publicUrl),
    scopesSupported: ['wynncraft:read'],
  });
  const issuer = new URL(provider.config.publicUrl).href;
  const authorizationMetadata = {
    ...metadata,
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true,
  };
  const resourceMetadata = {
    resource: provider.resource,
    authorization_servers: [issuer],
    scopes_supported: ['wynncraft:read'],
    resource_name: 'Wynncraft MCP',
    resource_documentation: 'https://github.com/Zeryther/wynncraft-mcp',
  };
  const documents = [
    ['/.well-known/oauth-authorization-server', authorizationMetadata],
    ['/.well-known/oauth-protected-resource/mcp', resourceMetadata],
    ['/.well-known/oauth-protected-resource', resourceMetadata],
  ] as const;
  for (const [path, document] of documents) {
    app.get(path, (_req, res) => {
      res
        .set({ 'Cache-Control': PUBLIC_METADATA_CACHE, 'Access-Control-Allow-Origin': '*' })
        .json(document);
    });
  }
  // Add RFC 9207 issuer identification to SDK-generated authorization error redirects.
  // Successful /authorize responses go upstream and must not be rewritten.
  app.use('/authorize', (_req, res, next) => {
    const location = res.location.bind(res);
    res.location = (value: string) => {
      const destination = new URL(value, provider.config.publicUrl);
      if (destination.searchParams.has('error') || destination.searchParams.has('code'))
        destination.searchParams.set('iss', issuer);
      return location(destination.href);
    };
    next();
  });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(provider.config.publicUrl),
      resourceServerUrl: new URL(provider.resource),
      scopesSupported: ['wynncraft:read'],
      resourceName: 'Wynncraft MCP',
    }),
  );
  const browserHeaders = (_req: Request, res: Response, next: () => void) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  };
  app.get('/oauth/callback', browserHeaders, (req, res) => provider.callback(req, res));
  app.post(
    '/oauth/consent',
    browserHeaders,
    express.urlencoded({ extended: false, limit: '4kb' }),
    (req, res) => provider.consent(req, res),
  );
  return requireBearerAuth({
    verifier: provider,
    requiredScopes: ['wynncraft:read'],
    resourceMetadataUrl: new URL(
      '/.well-known/oauth-protected-resource/mcp',
      provider.config.publicUrl,
    ).href,
    expectedResource: new URL(provider.resource),
  });
}
