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
export declare const OPENAI_AUDIENCE = "https://api.openai.com/v1";
export declare const OPENAI_TOKEN_URL = "https://auth.openai.com/oauth/token";
export declare const CLAUDE_AUDIENCE = "https://api.anthropic.com";
export declare const CLAUDE_TOKEN_URL = "https://api.anthropic.com/v1/oauth/token";
/** Claude を Bearer で呼ぶとき、API の要求に付ける `anthropic-beta` の値 */
export declare const CLAUDE_OAUTH_BETA = "oauth-2025-04-20";
/** 寿命（秒）を受け取り、JWT を返す。返せなければ undefined */
export type MintWebIdentityToken = (durationSeconds: number) => Promise<string | undefined>;
/** `Authorization: Bearer` に入れる値の出どころ。API キーなら `staticBearer(key)` */
export interface BearerTokenSource {
    bearerToken(): Promise<string>;
}
/** STS の `GetWebIdentityToken` が使う、`@aws-sdk/client-sts` の一部 */
export interface StsModule {
    STSClient: new (config: {
        region?: string;
    }) => {
        send(command: unknown): Promise<{
            WebIdentityToken?: string | undefined;
        }>;
    };
    GetWebIdentityTokenCommand: new (input: {
        Audience: string[];
        DurationSeconds: number;
        SigningAlgorithm: 'ES384' | 'RS256';
    }) => unknown;
}
/**
 * STS で JWT をもらう関数を作る。`region` は STS のリージョンのエンドポイントを選ぶため
 * （`GetWebIdentityToken` はグローバルエンドポイントでは使えない）。省くと AWS SDK の既定（Lambda では `AWS_REGION`）。
 */
export declare function stsWebIdentityMinter(sts: StsModule, options: {
    audience: string;
    region?: string;
}): MintWebIdentityToken;
/** API キーを `BearerTokenSource` として扱う（WIF と同じ形で受け取れるように） */
export declare function staticBearer(key: string): BearerTokenSource;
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
export declare function openAIFederatedToken(options: OpenAIFederationOptions): BearerTokenSource;
/**
 * Claude のアクセストークン。寿命はルールの寿命と「JWT の残り × 2」の短いほう（1時間のルールと 900 秒の JWT なら約 30 分）。
 * API を呼ぶときは `authorization: Bearer <token>` と `anthropic-beta: CLAUDE_OAUTH_BETA` を付け、`x-api-key` は付けない。
 */
export declare function claudeFederatedToken(options: ClaudeFederationOptions): BearerTokenSource;
/** JWT をもらう。寿命を理由に断られたら、短い寿命で1回だけ頼み直す */
export declare function webIdentityToken(mint: MintWebIdentityToken, jwtSeconds: number, fallbackSeconds?: number): Promise<{
    token: string;
    durationSeconds: number;
}>;
export {};
