/**
 * 群晖 Synology SSO Server（OIDC / OAuth 2.0 Authorization Code + PKCE）服务
 *
 * 零外部依赖，使用 Node 原生 fetch + crypto：
 * - 自动通过 `${SSO_ISSUER}/.well-known/openid-configuration` 发现授权/令牌/用户信息端点（缓存 1 小时）
 * - 支持手动覆盖端点（SSO_AUTHORIZE_URL / SSO_TOKEN_URL / SSO_USERINFO_URL）
 * - 使用 state + PKCE(S256) + 双重提交 httpOnly Cookie 防 CSRF 与授权码拦截
 * - 支持 SSO_ALLOWED_USERS 白名单限制允许登录的群晖用户名
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Buffer } from 'node:buffer';

export interface SsoPublicConfig {
  ssoEnabled: boolean;
  ssoLabel: string;
  passwordEnabled: boolean;
}

interface OidcDiscoveryDoc {
  authorization_endpoint: string;
  token_endpoint: string;
  userinfo_endpoint?: string;
}

interface PendingAuth {
  txToken: string;
  codeVerifier: string;
  nonce: string;
  redirect: string;
  expiresAt: number;
}

const PENDING_TTL_MS = 10 * 60 * 1000; // 10 分钟
const MAX_PENDING_STATES = 500;
const DISCOVERY_TTL_MS = 60 * 60 * 1000; // 1 小时
const HTTP_TIMEOUT_MS = 15_000;

const pendingStates = new Map<string, PendingAuth>();
let discoveryCache: { issuer: string; doc: OidcDiscoveryDoc; expiresAt: number } | null = null;

function readEnv(key: string): string {
  return (process.env[key] || '').trim();
}

export function isSsoEnabled(): boolean {
  return (
    readEnv('SSO_ENABLED').toLowerCase() === 'true' &&
    Boolean(readEnv('SSO_ISSUER') || (readEnv('SSO_AUTHORIZE_URL') && readEnv('SSO_TOKEN_URL'))) &&
    Boolean(readEnv('SSO_CLIENT_ID')) &&
    Boolean(readEnv('SSO_CLIENT_SECRET')) &&
    Boolean(readEnv('SSO_REDIRECT_URI'))
  );
}

export function isPasswordLoginEnabled(): boolean {
  const ssoOnly = readEnv('SSO_ONLY').toLowerCase() === 'true';
  if (ssoOnly && isSsoEnabled()) return false;
  return true;
}

export function getSsoPublicConfig(): SsoPublicConfig {
  return {
    ssoEnabled: isSsoEnabled(),
    ssoLabel: readEnv('SSO_BUTTON_LABEL') || '使用群晖 SSO 登录',
    passwordEnabled: isPasswordLoginEnabled(),
  };
}

/** 校验回跳路径，防止开放重定向或 /login 死循环 */
export function sanitizeSsoRedirect(raw?: string): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/login')) {
    return '/dashboard';
  }
  return raw;
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function sha256Base64Url(input: string): string {
  return base64Url(createHash('sha256').update(input).digest());
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function purgeExpiredPending(): void {
  const now = Date.now();
  for (const [key, entry] of pendingStates) {
    if (entry.expiresAt <= now) pendingStates.delete(key);
  }
}

/** 获取 OIDC 端点（优先环境变量覆盖，否则走标准 .well-known/openid-configuration 发现） */
async function getOidcEndpoints(): Promise<OidcDiscoveryDoc> {
  const manualAuth = readEnv('SSO_AUTHORIZE_URL');
  const manualToken = readEnv('SSO_TOKEN_URL');
  const manualUserinfo = readEnv('SSO_USERINFO_URL');
  if (manualAuth && manualToken) {
    return {
      authorization_endpoint: manualAuth,
      token_endpoint: manualToken,
      userinfo_endpoint: manualUserinfo || undefined,
    };
  }

  const issuer = readEnv('SSO_ISSUER').replace(/\/+$/, '');
  if (!issuer) {
    throw new Error('未配置 SSO_ISSUER');
  }

  const now = Date.now();
  if (discoveryCache && discoveryCache.issuer === issuer && discoveryCache.expiresAt > now) {
    return discoveryCache.doc;
  }

  const discoveryUrl = issuer.endsWith('/.well-known/openid-configuration')
    ? issuer
    : `${issuer}/.well-known/openid-configuration`;

  const res = await fetch(discoveryUrl, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`群晖 SSO 端点发现失败 (HTTP ${res.status})`);
  }

  const doc = (await res.json()) as Partial<OidcDiscoveryDoc>;
  if (!doc.authorization_endpoint || !doc.token_endpoint) {
    throw new Error('群晖 SSO 发现文档缺少 authorization_endpoint 或 token_endpoint');
  }

  const resolved: OidcDiscoveryDoc = {
    authorization_endpoint: manualAuth || doc.authorization_endpoint,
    token_endpoint: manualToken || doc.token_endpoint,
    userinfo_endpoint: manualUserinfo || doc.userinfo_endpoint,
  };
  discoveryCache = { issuer, doc: resolved, expiresAt: now + DISCOVERY_TTL_MS };
  return resolved;
}

/** 生成群晖 OIDC 授权跳转 URL 与一次性防 CSRF Cookie 令牌 */
export async function buildAuthorizeUrl(redirect?: string): Promise<{ url: string; txToken: string }> {
  if (!isSsoEnabled()) {
    throw new Error('尚未启用或未完整配置群晖 SSO');
  }

  purgeExpiredPending();
  if (pendingStates.size >= MAX_PENDING_STATES) {
    // 淘汰最旧的一批，防内存耗尽
    const oldestKey = pendingStates.keys().next().value;
    if (oldestKey) pendingStates.delete(oldestKey);
  }

  const endpoints = await getOidcEndpoints();
  const state = randomBytes(24).toString('hex');
  const txToken = randomBytes(24).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = sha256Base64Url(codeVerifier);

  pendingStates.set(state, {
    txToken,
    codeVerifier,
    nonce,
    redirect: sanitizeSsoRedirect(redirect),
    expiresAt: Date.now() + PENDING_TTL_MS,
  });

  const url = new URL(endpoints.authorization_endpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', readEnv('SSO_CLIENT_ID'));
  url.searchParams.set('redirect_uri', readEnv('SSO_REDIRECT_URI'));
  url.searchParams.set('scope', readEnv('SSO_SCOPE') || 'openid profile email');
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');

  return { url: url.toString(), txToken };
}

/** 从 id_token JWT 中解码 payload（服务端直连 token 端点拿到，无需验证外网传递） */
function decodeJwtPayload(jwt?: string): Record<string, unknown> | null {
  if (!jwt || typeof jwt !== 'string') return null;
  const parts = jwt.split('.');
  if (parts.length < 2) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractUsername(claims: Record<string, unknown>): string {
  for (const key of ['preferred_username', 'username', 'nickname', 'name', 'email', 'sub']) {
    const val = claims[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

function isUserAllowed(username: string): boolean {
  const raw = readEnv('SSO_ALLOWED_USERS');
  if (!raw || raw === '*') return true;
  const allowlist = raw
    .split(',')
    .map((u) => u.trim().toLowerCase())
    .filter(Boolean);
  if (allowlist.length === 0) return true;
  return allowlist.includes(username.toLowerCase());
}

/** 处理群晖 OIDC 回调：校验 state/txToken → 换 token → 拉 userinfo → 校验白名单 */
export async function handleSsoCallback(params: {
  code?: string;
  state?: string;
  txToken?: string;
}): Promise<{ username: string; redirect: string }> {
  if (!isSsoEnabled()) {
    throw new Error('群晖 SSO 未启用');
  }
  const { code, state, txToken } = params;
  if (!code || !state) {
    throw new Error('SSO 回调缺少 code 或 state 参数');
  }

  const pending = pendingStates.get(state);
  pendingStates.delete(state); // 一次性消费，防重放
  if (!pending || pending.expiresAt <= Date.now()) {
    throw new Error('SSO 登录已过期，请重新发起登录');
  }
  if (!txToken || !safeEqual(pending.txToken, txToken)) {
    throw new Error('SSO 状态校验失败，请重试');
  }

  const endpoints = await getOidcEndpoints();
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: readEnv('SSO_REDIRECT_URI'),
    client_id: readEnv('SSO_CLIENT_ID'),
    client_secret: readEnv('SSO_CLIENT_SECRET'),
    code_verifier: pending.codeVerifier,
  });

  const tokenRes = await fetch(endpoints.token_endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });

  const tokenJson = (await tokenRes.json().catch(() => null)) as {
    access_token?: string;
    id_token?: string;
    error?: string;
    error_description?: string;
  } | null;

  if (!tokenRes.ok || !tokenJson?.access_token) {
    const detail = tokenJson?.error_description || tokenJson?.error || `HTTP ${tokenRes.status}`;
    throw new Error(`群晖 SSO 令牌交换失败：${detail}`);
  }

  // 校验 id_token 中的 nonce（如果群晖返回了 id_token）
  const idClaims = decodeJwtPayload(tokenJson.id_token);
  if (idClaims && typeof idClaims.nonce === 'string' && !safeEqual(idClaims.nonce, pending.nonce)) {
    throw new Error('SSO 令牌 nonce 校验失败');
  }

  // 优先调用 userinfo 端点获取最新用户信息，不可用时回退 id_token claims
  let claims: Record<string, unknown> = idClaims ?? {};
  if (endpoints.userinfo_endpoint) {
    try {
      const uiRes = await fetch(endpoints.userinfo_endpoint, {
        headers: {
          Authorization: `Bearer ${tokenJson.access_token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      if (uiRes.ok) {
        const uiJson = (await uiRes.json()) as Record<string, unknown>;
        claims = { ...claims, ...uiJson };
      }
    } catch (e) {
      console.warn('[sso] userinfo request failed, falling back to id_token:', e);
    }
  }

  const username = extractUsername(claims);
  if (!username) {
    throw new Error('群晖 SSO 未返回有效的用户标识');
  }

  if (!isUserAllowed(username)) {
    console.warn(`[sso] 拒绝未授权群晖用户登录: ${username}`);
    throw new Error(`账号「${username}」未被授权访问 Money Book`);
  }

  return { username, redirect: pending.redirect };
}
