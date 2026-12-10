/**
 * API キーの代わりに、AWS の IAM ロールで OpenAI / Claude を呼ぶための道具（Workload Identity Federation）。
 *
 * 流れ:
 *   1. STS の `GetWebIdentityToken` で、宛先（audience）つきの短い JWT をもらう（sub＝実行中のロールの ARN）
 *   2. それを各社のトークンエンドポイントで、短いアクセストークンに交換する
 *   3. アクセストークンを `Authorization: Bearer` に入れて API を呼ぶ
 *
 * ここにあるのは 1〜2 と、アクセストークンの使い回しだけ。API の呼び出し（3）は利用側に残す。
 * 公式 SDK を使える場面では SDK の仕組み（Claude の `oidcFederationProvider`、OpenAI の `workloadIdentity`）を使う。
 * これは SDK を入れずに `fetch` で呼ぶ利用側のためのもの。
 *
 * - JWT は使い回さない（Claude は同じ JWT の2回目を `jti_reused` で断る）。交換のたびに新しくもらう
 * - アクセストークンは期限の `refreshMarginMs` 前まで使い回し、同時に来た要求は1回の交換にまとめる
 * - STS が `SessionDurationEscalationException`（ロールのセッションの残りが JWT の寿命より短い）で断ったら、
 *   短い寿命で1回だけ頼み直す
 * - エラーの文には JWT・トークン・応答の本文を入れない
 *
 * AWS SDK には依存しない。`@aws-sdk/client-sts` は利用側が入れて `stsWebIdentityMinter` に渡す
 * （Lambda のランタイムに入っている版には `GetWebIdentityToken` が無いことがあるので、バンドルに含めること）。
 */

export const OPENAI_AUDIENCE = 'https://api.openai.com/v1';
export const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';
export const CLAUDE_AUDIENCE = 'https://api.anthropic.com';
export const CLAUDE_TOKEN_URL = 'https://api.anthropic.com/v1/oauth/token';
/** Claude を Bearer で呼ぶとき、API の要求に付ける `anthropic-beta` の値 */
export const CLAUDE_OAUTH_BETA = 'oauth-2025-04-20';
const CLAUDE_FEDERATION_BETA = 'oidc-federation-2026-04-01';

const DEFAULT_REFRESH_MARGIN_MS = 60_000;
const DEFAULT_EXCHANGE_TIMEOUT_MS = 15_000;

/** 寿命（秒）を受け取り、JWT を返す。返せなければ undefined */
export type MintWebIdentityToken = (durationSeconds: number) => Promise<string | undefined>;

/** `Authorization: Bearer` に入れる値の出どころ。API キーなら `staticBearer(key)` */
export interface BearerTokenSource {
  bearerToken(): Promise<string>;
}

/** STS の `GetWebIdentityToken` が使う、`@aws-sdk/client-sts` の一部 */
export interface StsModule {
  STSClient: new (config: { region?: string }) => { send(command: unknown): Promise<{ WebIdentityToken?: string | undefined }> };
  GetWebIdentityTokenCommand: new (input: { Audience: string[]; DurationSeconds: number; SigningAlgorithm: 'ES384' | 'RS256' }) => unknown;
}

/**
 * STS で JWT をもらう関数を作る。`region` は STS のリージョンのエンドポイントを選ぶため
 * （`GetWebIdentityToken` はグローバルエンドポイントでは使えない）。省くと AWS SDK の既定（Lambda では `AWS_REGION`）。
 */
export function stsWebIdentityMinter(sts: StsModule, options: { audience: string; region?: string }): MintWebIdentityToken {
  if (typeof sts.GetWebIdentityTokenCommand !== 'function') {
    throw new Error('This @aws-sdk/client-sts has no GetWebIdentityToken; bundle a newer version');
  }
  const client = new sts.STSClient(options.region ? { region: options.region } : {});
  return async (durationSeconds) => (await client.send(new sts.GetWebIdentityTokenCommand({
    Audience: [options.audience],
    DurationSeconds: durationSeconds,
    SigningAlgorithm: 'ES384',
  }))).WebIdentityToken;
}

/** API キーを `BearerTokenSource` として扱う（WIF と同じ形で受け取れるように） */
export function staticBearer(key: string): BearerTokenSource {
  if (!key) throw new Error('API key is empty');
  return { bearerToken: () => Promise.resolve(key) };
}

interface ExchangeOptions {
  mint: MintWebIdentityToken;
  /** JWT の寿命（秒）。既定は OpenAI 300・Claude 900 */
  jwtSeconds?: number;
  /** STS が寿命を理由に断ったときの短い寿命（秒）。既定 120 */
  fallbackJwtSeconds?: number;
  fetch?: typeof fetch;
  now?: () => number;
  refreshMarginMs?: number;
  timeoutMs?: number;
  /** テスト用。既定は各社の本番のエンドポイント */
  tokenUrl?: string;
}

export interface OpenAIFederationOptions extends ExchangeOptions {
  /** OpenAI の Workload Identity Provider の ID */
  identityProviderId: string;
  /** マッピングで結びつけたサービスアカウントの ID */
  serviceAccountId: string;
}

export interface ClaudeFederationOptions extends ExchangeOptions {
  organizationId: string;
  /** フェデレーションルールの ID（`fdrl_…`） */
  federationRuleId: string;
  /** 省くと、ルールに結びついたサービスアカウント */
  serviceAccountId?: string;
  /** ルールが複数のワークスペースにまたがるときだけ */
  workspaceId?: string;
}

/** OpenAI のアクセストークン。寿命は JWT の残りと同じ（300 秒の JWT なら約 5 分） */
export function openAIFederatedToken(options: OpenAIFederationOptions): BearerTokenSource {
  if (!options.identityProviderId || !options.serviceAccountId) {
    throw new Error('OpenAI federation needs an identity provider ID and a service account ID');
  }
  return new CachedExchange('OpenAI', options, options.jwtSeconds ?? 300, options.tokenUrl ?? OPENAI_TOKEN_URL, (jwt) => ({
    headers: { 'content-type': 'application/json' },
    body: {
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: jwt,
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
      identity_provider_id: options.identityProviderId,
      service_account_id: options.serviceAccountId,
    },
  }));
}

/**
 * Claude のアクセストークン。寿命はルールの寿命と「JWT の残り × 2」の短いほう（1時間のルールと 900 秒の JWT なら約 30 分）。
 * API を呼ぶときは `authorization: Bearer <token>` と `anthropic-beta: CLAUDE_OAUTH_BETA` を付け、`x-api-key` は付けない。
 */
export function claudeFederatedToken(options: ClaudeFederationOptions): BearerTokenSource {
  if (!options.organizationId || !options.federationRuleId) {
    throw new Error('Claude federation needs an organization ID and a federation rule ID');
  }
  return new CachedExchange('Claude', options, options.jwtSeconds ?? 900, options.tokenUrl ?? CLAUDE_TOKEN_URL, (jwt) => ({
    headers: {
      'content-type': 'application/json',
      'anthropic-beta': `${CLAUDE_OAUTH_BETA},${CLAUDE_FEDERATION_BETA}`,
    },
    body: {
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
      federation_rule_id: options.federationRuleId,
      organization_id: options.organizationId,
      ...(options.serviceAccountId ? { service_account_id: options.serviceAccountId } : {}),
      ...(options.workspaceId ? { workspace_id: options.workspaceId } : {}),
    },
  }));
}

/** JWT をもらう。寿命を理由に断られたら、短い寿命で1回だけ頼み直す */
export async function webIdentityToken(mint: MintWebIdentityToken, jwtSeconds: number, fallbackSeconds = 120): Promise<{ token: string; durationSeconds: number }> {
  let durationSeconds = jwtSeconds;
  let token: string | undefined;
  try {
    token = await mint(durationSeconds);
  } catch (error) {
    if (errorName(error) !== 'SessionDurationEscalationException') throw stsError(error);
    durationSeconds = Math.min(fallbackSeconds, jwtSeconds);
    try {
      token = await mint(durationSeconds);
    } catch (retryError) {
      throw stsError(retryError);
    }
  }
  if (!token) throw new Error('STS returned no web identity token');
  return { token, durationSeconds };
}

class CachedExchange implements BearerTokenSource {
  private cached: { token: string; expiresAtMs: number } | undefined;
  private pending: Promise<string> | undefined;
  private readonly request: typeof fetch;
  private readonly now: () => number;

  constructor(
    private readonly provider: 'OpenAI' | 'Claude',
    private readonly options: ExchangeOptions,
    private readonly jwtSeconds: number,
    private readonly tokenUrl: string,
    private readonly build: (jwt: string) => { headers: Record<string, string>; body: Record<string, string> },
  ) {
    this.request = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
  }

  bearerToken(): Promise<string> {
    const margin = this.options.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
    if (this.cached && this.now() < this.cached.expiresAtMs - margin) return Promise.resolve(this.cached.token);
    this.pending ??= this.exchange().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async exchange(): Promise<string> {
    const startedAtMs = this.now();
    const jwt = await webIdentityToken(this.options.mint, this.jwtSeconds, this.options.fallbackJwtSeconds);
    const { headers, body } = this.build(jwt.token);
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_EXCHANGE_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    let response: Response;
    try {
      response = await this.request(this.tokenUrl, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual', signal });
    } catch (error) {
      if (signal.aborted) throw new Error(`${this.provider} token exchange timed out after ${timeoutMs}ms`);
      throw new Error(`${this.provider} token exchange could not be sent (${errorName(error) ?? 'unknown error'})`);
    }
    const data = await response.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!response.ok) {
      const code = errorCode(data);
      throw new Error(`${this.provider} token exchange failed with status ${response.status}${code ? ` (${code})` : ''}`);
    }
    const token = data?.access_token;
    if (typeof token !== 'string' || !token) throw new Error(`${this.provider} token exchange returned no access token`);
    const expiresIn = typeof data?.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0
      ? data.expires_in
      : jwt.durationSeconds;
    this.cached = { token, expiresAtMs: startedAtMs + expiresIn * 1000 };
    return token;
  }
}

/** 応答の error の短い符号だけを返す（OpenAI は文字列、Claude は `{ type }`）。本文は返さない */
function errorCode(data: Record<string, unknown> | undefined): string | undefined {
  const error = data?.error;
  const code = typeof error === 'string' ? error : typeof error === 'object' && error && typeof (error as { type?: unknown }).type === 'string' ? (error as { type: string }).type : undefined;
  return code && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
}

function errorName(error: unknown): string | undefined {
  return error instanceof Error ? error.name : undefined;
}

function stsError(error: unknown): Error {
  return new Error(`STS GetWebIdentityToken failed (${errorName(error) ?? 'unknown error'})`);
}
