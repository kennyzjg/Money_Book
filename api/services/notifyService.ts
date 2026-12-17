/**
 * 自动记账结果异步通知服务（零第三方依赖）
 *
 * 按环境变量按需启用（未配置时仅记录日志，不影响主流程）：
 *   - NOTIFY_BARK_URL      Bark 推送地址，如 https://api.day.app/<device_key>（走 iOS APNs，国内直连最稳）
 *   - NOTIFY_TG_BOT_TOKEN  Telegram Bot Token
 *   - NOTIFY_TG_CHAT_ID    Telegram 目标 Chat ID
 *   - NOTIFY_TG_API_BASE   可选 Telegram API 反代地址（默认 https://api.telegram.org）
 *   - NOTIFY_WEBHOOK_URL   通用 JSON Webhook（POST { title, body, level, data }）
 *   - NOTIFY_WEBHOOK_TOKEN 可选 Webhook Bearer Token
 */

export interface NotifyPayload {
  title: string;
  body: string;
  level?: 'success' | 'info' | 'warning' | 'error';
  data?: Record<string, unknown>;
}

export interface NotifyChannelResult {
  channel: 'bark' | 'telegram' | 'webhook';
  ok: boolean;
  error?: string;
}

const TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_500;
const MAX_RETRIES = 1;

function formatError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const c = cause as { code?: string; message?: string };
    const detail = [c.code, c.message].filter(Boolean).join(': ');
    if (detail) return `${err.message} (${detail})`;
  }
  return err.message;
}

class HttpStatusError extends Error {
  status: number;
  constructor(status: number, body: string) {
    super(`HTTP ${status} ${body.slice(0, 120)}`.trim());
    this.status = status;
  }
}

function isRetryable(err: unknown): boolean {
  if (err instanceof HttpStatusError) {
    return err.status >= 500 || err.status === 429;
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJsonOnce(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      throw new HttpStatusError(res.status, txt);
    }
  } finally {
    clearTimeout(timer);
  }
}

async function postJson(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      await postJsonOnce(url, body, headers);
      return;
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_RETRIES && isRetryable(err)) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

class NotifyService {
  async send(payload: NotifyPayload): Promise<NotifyChannelResult[]> {
    const barkUrl = (process.env.NOTIFY_BARK_URL ?? '').trim().replace(/\/+$/, '');
    const barkGroup = (process.env.NOTIFY_BARK_GROUP ?? '').trim() || '账单记录';
    const tgToken = (process.env.NOTIFY_TG_BOT_TOKEN ?? '').trim();
    const tgChatId = (process.env.NOTIFY_TG_CHAT_ID ?? '').trim();
    const tgBase = (process.env.NOTIFY_TG_API_BASE ?? 'https://api.telegram.org').trim().replace(/\/+$/, '');
    const webhookUrl = (process.env.NOTIFY_WEBHOOK_URL ?? '').trim();
    const webhookToken = (process.env.NOTIFY_WEBHOOK_TOKEN ?? '').trim();

    const tasks: Array<Promise<NotifyChannelResult>> = [];

    // 各通道并行发送，避免单一通道超时（如 Telegram 代理断开）阻塞 Bark 等其他通道
    if (barkUrl) {
      tasks.push(
        postJson(barkUrl, {
          title: payload.title,
          body: payload.body,
          group: barkGroup,
        })
          .then((): NotifyChannelResult => ({ channel: 'bark', ok: true }))
          .catch((err): NotifyChannelResult => ({ channel: 'bark', ok: false, error: formatError(err) })),
      );
    }

    if (tgToken && tgChatId) {
      tasks.push(
        postJson(`${tgBase}/bot${tgToken}/sendMessage`, {
          chat_id: tgChatId,
          text: `${payload.title}\n${payload.body}`,
          disable_web_page_preview: true,
        })
          .then((): NotifyChannelResult => ({ channel: 'telegram', ok: true }))
          .catch((err): NotifyChannelResult => ({ channel: 'telegram', ok: false, error: formatError(err) })),
      );
    }

    if (webhookUrl) {
      const headers: Record<string, string> = {};
      if (webhookToken) headers.Authorization = `Bearer ${webhookToken}`;
      tasks.push(
        postJson(webhookUrl, { ...payload, timestamp: new Date().toISOString() }, headers)
          .then((): NotifyChannelResult => ({ channel: 'webhook', ok: true }))
          .catch((err): NotifyChannelResult => ({ channel: 'webhook', ok: false, error: formatError(err) })),
      );
    }

    const results = await Promise.all(tasks);
    if (results.some((r) => !r.ok)) {
      console.warn('[auto-ingest notify] partial/failed:', results);
    }
    return results;
  }
}

export const notifyService = new NotifyService();
