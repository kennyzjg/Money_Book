/**
 * 自动记账结果异步通知服务（零第三方依赖）
 *
 * 按环境变量按需启用（未配置时仅记录日志，不影响主流程）：
 *   - NOTIFY_BARK_URL      Bark 推送地址，如 https://api.day.app/<device_key>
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

async function postJson(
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
      throw new Error(`HTTP ${res.status} ${txt.slice(0, 120)}`);
    }
  } finally {
    clearTimeout(timer);
  }
}

class NotifyService {
  async send(payload: NotifyPayload): Promise<NotifyChannelResult[]> {
    const results: NotifyChannelResult[] = [];
    const barkUrl = (process.env.NOTIFY_BARK_URL ?? '').trim().replace(/\/+$/, '');
    const tgToken = (process.env.NOTIFY_TG_BOT_TOKEN ?? '').trim();
    const tgChatId = (process.env.NOTIFY_TG_CHAT_ID ?? '').trim();
    const tgBase = (process.env.NOTIFY_TG_API_BASE ?? 'https://api.telegram.org').trim().replace(/\/+$/, '');
    const webhookUrl = (process.env.NOTIFY_WEBHOOK_URL ?? '').trim();
    const webhookToken = (process.env.NOTIFY_WEBHOOK_TOKEN ?? '').trim();

    if (barkUrl) {
      try {
        await postJson(barkUrl, {
          title: payload.title,
          body: payload.body,
          group: 'MoneyBook',
        });
        results.push({ channel: 'bark', ok: true });
      } catch (err) {
        results.push({ channel: 'bark', ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (tgToken && tgChatId) {
      try {
        await postJson(`${tgBase}/bot${tgToken}/sendMessage`, {
          chat_id: tgChatId,
          text: `${payload.title}\n${payload.body}`,
          disable_web_page_preview: true,
        });
        results.push({ channel: 'telegram', ok: true });
      } catch (err) {
        results.push({ channel: 'telegram', ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (webhookUrl) {
      try {
        const headers: Record<string, string> = {};
        if (webhookToken) headers.Authorization = `Bearer ${webhookToken}`;
        await postJson(webhookUrl, { ...payload, timestamp: new Date().toISOString() }, headers);
        results.push({ channel: 'webhook', ok: true });
      } catch (err) {
        results.push({ channel: 'webhook', ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (results.some((r) => !r.ok)) {
      console.warn('[auto-ingest notify] partial/failed:', results);
    }
    return results;
  }
}

export const notifyService = new NotifyService();
