import { describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_TOKEN_URL, OPENAI_TOKEN_URL, claudeFederatedToken, openAIFederatedToken, staticBearer, stsWebIdentityMinter, webIdentityToken,
  type MintWebIdentityToken, type StsModule,
} from './index.js';

function escalation(): Error {
  const error = new Error('requested duration exceeds the session');
  error.name = 'SessionDurationEscalationException';
  return error;
}

function tokenEndpoint(responses: Array<{ status?: number; body: unknown }>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift() ?? { status: 500, body: {} };
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function sequenceMint(): { mint: MintWebIdentityToken; durations: number[] } {
  const durations: number[] = [];
  let n = 0;
  return { durations, mint: async (seconds) => { durations.push(seconds); n += 1; return `jwt-${n}`; } };
}

describe('webIdentityToken', () => {
  it('asks once with the requested lifetime', async () => {
    const { mint, durations } = sequenceMint();
    await expect(webIdentityToken(mint, 300)).resolves.toEqual({ token: 'jwt-1', durationSeconds: 300 });
    expect(durations).toEqual([300]);
  });

  it('retries once with a shorter lifetime when the role session is too short', async () => {
    const durations: number[] = [];
    const mint: MintWebIdentityToken = async (seconds) => {
      durations.push(seconds);
      if (seconds > 120) throw escalation();
      return 'short';
    };
    await expect(webIdentityToken(mint, 900)).resolves.toEqual({ token: 'short', durationSeconds: 120 });
    expect(durations).toEqual([900, 120]);
  });

  it('names only the error type when STS fails', async () => {
    const failing: MintWebIdentityToken = async () => {
      const error = new Error('secret details arn:aws:iam::111122223333:role/x');
      error.name = 'AccessDenied';
      throw error;
    };
    await expect(webIdentityToken(failing, 300)).rejects.toThrow(/^STS GetWebIdentityToken failed \(AccessDenied\)$/);
  });

  it('refuses an empty token', async () => {
    await expect(webIdentityToken(async () => undefined, 300)).rejects.toThrow('STS returned no web identity token');
  });
});

describe('openAIFederatedToken', () => {
  it('exchanges a fresh JWT for an access token with the token-exchange grant', async () => {
    const { mint, durations } = sequenceMint();
    const { fetchImpl, calls } = tokenEndpoint([{ body: { access_token: 'oa-1', expires_in: 300 } }]);
    const source = openAIFederatedToken({ identityProviderId: 'idp_x', serviceAccountId: 'user-x', mint, fetch: fetchImpl });
    await expect(source.bearerToken()).resolves.toBe('oa-1');
    expect(durations).toEqual([300]);
    expect(calls[0]?.url).toBe(OPENAI_TOKEN_URL);
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: 'jwt-1',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      identity_provider_id: 'idp_x',
      service_account_id: 'user-x',
    });
  });

  it('reuses the token until the refresh margin, then exchanges a new JWT', async () => {
    let now = 0;
    const { mint } = sequenceMint();
    const { fetchImpl, calls } = tokenEndpoint([
      { body: { access_token: 'oa-1', expires_in: 300 } },
      { body: { access_token: 'oa-2', expires_in: 300 } },
    ]);
    const source = openAIFederatedToken({ identityProviderId: 'idp_x', serviceAccountId: 'user-x', mint, fetch: fetchImpl, now: () => now });
    await source.bearerToken();
    now = 239_000;
    await expect(source.bearerToken()).resolves.toBe('oa-1');
    now = 240_000;
    await expect(source.bearerToken()).resolves.toBe('oa-2');
    expect(calls).toHaveLength(2);
    expect(JSON.parse(String(calls[1]?.init.body)).subject_token).toBe('jwt-2');
  });

  it('shares one exchange between concurrent callers', async () => {
    const { mint, durations } = sequenceMint();
    const { fetchImpl, calls } = tokenEndpoint([{ body: { access_token: 'oa-1', expires_in: 300 } }]);
    const source = openAIFederatedToken({ identityProviderId: 'idp_x', serviceAccountId: 'user-x', mint, fetch: fetchImpl });
    await expect(Promise.all([source.bearerToken(), source.bearerToken()])).resolves.toEqual(['oa-1', 'oa-1']);
    expect(durations).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it('reports the status and error code without the response body', async () => {
    const { mint } = sequenceMint();
    const { fetchImpl } = tokenEndpoint([{ status: 401, body: { error: 'invalid_grant', error_description: 'sub arn:aws:iam::111122223333:role/x has no mapping' } }]);
    const source = openAIFederatedToken({ identityProviderId: 'idp_x', serviceAccountId: 'user-x', mint, fetch: fetchImpl });
    await expect(source.bearerToken()).rejects.toThrow(/^OpenAI token exchange failed with status 401 \(invalid_grant\)$/);
  });

  it('does not cache a failure', async () => {
    const { mint } = sequenceMint();
    const { fetchImpl } = tokenEndpoint([{ status: 503, body: {} }, { body: { access_token: 'oa-2', expires_in: 300 } }]);
    const source = openAIFederatedToken({ identityProviderId: 'idp_x', serviceAccountId: 'user-x', mint, fetch: fetchImpl });
    await expect(source.bearerToken()).rejects.toThrow('status 503');
    await expect(source.bearerToken()).resolves.toBe('oa-2');
  });

  it('needs both IDs', () => {
    expect(() => openAIFederatedToken({ identityProviderId: '', serviceAccountId: 'user-x', mint: async () => 'j' })).toThrow();
  });
});

describe('claudeFederatedToken', () => {
  it('exchanges with the jwt-bearer grant and the federation beta header', async () => {
    const { mint, durations } = sequenceMint();
    const { fetchImpl, calls } = tokenEndpoint([{ body: { access_token: 'cl-1', expires_in: 1799 } }]);
    const source = claudeFederatedToken({ organizationId: 'org', federationRuleId: 'fdrl_x', mint, fetch: fetchImpl });
    await expect(source.bearerToken()).resolves.toBe('cl-1');
    expect(durations).toEqual([900]);
    expect(calls[0]?.url).toBe(CLAUDE_TOKEN_URL);
    expect((calls[0]?.init.headers as Record<string, string>)['anthropic-beta']).toBe('oauth-2025-04-20,oidc-federation-2026-04-01');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: 'jwt-1',
      federation_rule_id: 'fdrl_x',
      organization_id: 'org',
    });
  });

  it('keeps the token for its whole lifetime minus the margin', async () => {
    let now = 0;
    const { mint } = sequenceMint();
    const { fetchImpl, calls } = tokenEndpoint([{ body: { access_token: 'cl-1', expires_in: 1799 } }, { body: { access_token: 'cl-2', expires_in: 1799 } }]);
    const source = claudeFederatedToken({ organizationId: 'org', federationRuleId: 'fdrl_x', mint, fetch: fetchImpl, now: () => now });
    await source.bearerToken();
    now = 1_700_000;
    await expect(source.bearerToken()).resolves.toBe('cl-1');
    now = 1_740_000;
    await expect(source.bearerToken()).resolves.toBe('cl-2');
    expect(calls).toHaveLength(2);
  });

  it('reads the Claude error type', async () => {
    const { mint } = sequenceMint();
    const { fetchImpl } = tokenEndpoint([{ status: 401, body: { type: 'error', error: { type: 'authentication_error', message: 'Authentication failed' } } }]);
    const source = claudeFederatedToken({ organizationId: 'org', federationRuleId: 'fdrl_x', mint, fetch: fetchImpl });
    await expect(source.bearerToken()).rejects.toThrow(/^Claude token exchange failed with status 401 \(authentication_error\)$/);
  });
});

describe('stsWebIdentityMinter', () => {
  it('asks STS for an ES384 token for the audience', async () => {
    const sent: unknown[] = [];
    const sts: StsModule = {
      STSClient: class { constructor(public config: { region?: string }) {} async send(command: unknown) { sent.push(command); return { WebIdentityToken: 'jwt' }; } },
      GetWebIdentityTokenCommand: class { constructor(public input: unknown) {} },
    };
    const mint = stsWebIdentityMinter(sts, { audience: 'https://api.openai.com/v1', region: 'us-east-1' });
    await expect(mint(300)).resolves.toBe('jwt');
    expect((sent[0] as { input: unknown }).input).toEqual({ Audience: ['https://api.openai.com/v1'], DurationSeconds: 300, SigningAlgorithm: 'ES384' });
  });

  it('refuses an SDK without GetWebIdentityToken', () => {
    const sts = { STSClient: class {}, GetWebIdentityTokenCommand: undefined } as unknown as StsModule;
    expect(() => stsWebIdentityMinter(sts, { audience: 'a' })).toThrow(/no GetWebIdentityToken/);
  });
});

describe('staticBearer', () => {
  it('wraps an API key', async () => {
    await expect(staticBearer('k').bearerToken()).resolves.toBe('k');
    expect(() => staticBearer('')).toThrow();
  });
});
