/**
 * 认证路由（单账号场景）
 *
 * POST /api/v1/auth/login   { password } → set-cookie + 200
 * POST /api/v1/auth/logout  → clear-cookie + 200
 * GET  /api/v1/auth/check   → 200 if logged in, 401 otherwise
 *
 * 密码哈希来自环境变量 APP_PASSWORD_HASH（bcrypt），不存在则禁止登录并打印告警
 */
import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { sendOk, sendFail } from '../utils/response.js';
import { createSession, destroySession, purgeExpiredSessions } from '../data/authDb.js';
import { authenticate, cookieOptions, getCookie, SESSION_COOKIE_NAME } from '../middleware/auth.js';
import {
  buildAuthorizeUrl,
  getSsoPublicConfig,
  handleSsoCallback,
  isPasswordLoginEnabled,
  isSsoEnabled,
} from '../services/ssoService.js';

const router = Router();
const SSO_TX_COOKIE_NAME = 'mb_sso_tx';

/** OIDC 回调跨站 302 必须用 sameSite=lax，否则浏览器不会携带状态 Cookie */
function ssoTxCookieOptions(maxAgeMs?: number) {
  const secure = process.env.COOKIE_SECURE === 'true';
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure,
    path: '/api/v1/auth/sso',
    ...(maxAgeMs !== undefined ? { maxAge: maxAgeMs } : {}),
  };
}

function redirectLoginWithError(res: import('express').Response, message: string): void {
  res.redirect(`/login?sso_error=${encodeURIComponent(message)}`);
}

/** 读取密码哈希；未配置时给出明确提示 */
function getPasswordHash(): string | null {
  const h = process.env.APP_PASSWORD_HASH;
  if (!h) {
    console.error('[auth] 未配置 APP_PASSWORD_HASH，无法登录。请用 `npm run gen-password` 生成。');
    return null;
  }
  return h;
}

/** 获取可用的登录方式（前端登录页启动时调用，免鉴权） */
router.get('/providers', (_req, res) => {
  return sendOk(res, getSsoPublicConfig());
});

/** 登录：校验密码，成功后下发 session Cookie */
router.post('/login', async (req, res) => {
  try {
    if (!isPasswordLoginEnabled()) {
      return sendFail(res, '已启用仅限群晖 SSO 登录，请使用 SSO 登录', 403);
    }
    const hash = getPasswordHash();
    if (!hash) {
      return sendFail(res, '服务器未配置登录密码，请联系管理员', 503);
    }
    const { password } = (req.body ?? {}) as { password?: string };
    if (!password || typeof password !== 'string') {
      return sendFail(res, '请输入密码', 400);
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
      return sendFail(res, '密码错误', 401);
    }

    // 异步 bcrypt.compare：恒定时间比较且不阻塞事件循环
    const ok = await bcrypt.compare(password, hash);
    if (!ok) {
      return sendFail(res, '密码错误', 401);
    }

    // 启动后首次成功登录时清一波过期 session
    purgeExpiredSessions();

    const { token, expiresAt } = createSession();
    res.cookie(SESSION_COOKIE_NAME, token, cookieOptions(new Date(expiresAt)));
    return sendOk(res, { ok: true }, '登录成功');
  } catch (e) {
    console.error('[auth] login error:', e);
    return sendFail(res, '登录失败，请稍后重试', 500);
  }
});

/** 登出：清 Cookie + 注销 session */
router.post('/logout', (req, res) => {
  const token = getCookie(req, SESSION_COOKIE_NAME);
  if (token) {
    destroySession(token);
  }
  res.clearCookie(SESSION_COOKIE_NAME, cookieOptions());
  return sendOk(res, { ok: true }, '已登出');
});

/** 群晖 SSO：发起 OIDC 授权跳转 */
router.get('/sso/login', async (req, res) => {
  if (!isSsoEnabled()) {
    redirectLoginWithError(res, '服务器未启用或未完整配置群晖 SSO');
    return;
  }
  try {
    const redirect = typeof req.query.redirect === 'string' ? req.query.redirect : undefined;
    const { url, txToken } = await buildAuthorizeUrl(redirect);
    res.cookie(SSO_TX_COOKIE_NAME, txToken, ssoTxCookieOptions(10 * 60 * 1000));
    res.redirect(url);
  } catch (e) {
    console.error('[sso] authorize init failed:', e);
    redirectLoginWithError(res, e instanceof Error ? e.message : '发起群晖 SSO 登录失败');
  }
});

/** 群晖 SSO：OIDC 授权回调，换取用户信息后签发本地 session Cookie */
router.get('/sso/callback', async (req, res) => {
  const txToken = getCookie(req, SSO_TX_COOKIE_NAME);
  res.clearCookie(SSO_TX_COOKIE_NAME, ssoTxCookieOptions());

  const oauthError = typeof req.query.error === 'string' ? req.query.error : '';
  if (oauthError) {
    const desc = typeof req.query.error_description === 'string' ? req.query.error_description : oauthError;
    redirectLoginWithError(res, `群晖 SSO 授权取消或失败：${desc}`);
    return;
  }

  try {
    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    const state = typeof req.query.state === 'string' ? req.query.state : undefined;
    const { username, redirect } = await handleSsoCallback({ code, state, txToken });

    purgeExpiredSessions();
    const { token, expiresAt } = createSession();
    res.cookie(SESSION_COOKIE_NAME, token, cookieOptions(new Date(expiresAt)));
    console.log(`[sso] 群晖用户登录成功: ${username}`);
    res.redirect(redirect);
  } catch (e) {
    console.error('[sso] callback failed:', e);
    redirectLoginWithError(res, e instanceof Error ? e.message : '群晖 SSO 登录失败');
  }
});

/** 检查登录状态：前端启动时调，决定是否跳登录页 */
router.get('/check', authenticate, (_req, res) => {
  sendOk(res, { authenticated: true }, '已登录');
});

export default router;
