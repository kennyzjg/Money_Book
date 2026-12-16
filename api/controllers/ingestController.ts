import type { Request, Response } from 'express';
import { autoIngestService } from '../services/autoIngestService.js';
import { notifyService } from '../services/notifyService.js';
import { sendOk, sendFail } from '../utils/response.js';
import { ValidationError, NotFoundError } from '../utils/errors.js';

/** POST /api/v1/ingest/sms */
export async function ingestSms(req: Request, res: Response): Promise<void> {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof body.text === 'string' ? body.text : '';
    const sender = typeof body.sender === 'string' ? body.sender : '';
    const receivedAt = typeof body.receivedAt === 'string' ? body.receivedAt : undefined;
    const isAsync = body.async === true;
    const notify = body.notify !== false;

    if (!text.trim()) {
      sendFail(res, 'text 不能为空', 400);
      return;
    }

    if (isAsync) {
      const job = autoIngestService.submitSmsJob({ text, sender, receivedAt, async: true, notify });
      sendOk(res, job, '已接收短信，正在后台处理', 202);
      return;
    }

    const result = await autoIngestService.ingestSms({ text, sender, receivedAt, notify });
    if (notify && result.action !== 'skipped') {
      void notifyService.send({
        title: 'Money Book 短信自动记账',
        body: result.summary,
        level: 'success',
        data: { action: result.action, transactionId: result.transaction?.id },
      });
    }
    sendOk(res, result, result.summary, result.action === 'created' ? 201 : 200);
  } catch (err) {
    if (err instanceof ValidationError) {
      sendFail(res, err.message, 400);
      return;
    }
    if (err instanceof NotFoundError) {
      sendFail(res, err.message, 404);
      return;
    }
    console.error('[ingest] ingestSms failed:', err);
    sendFail(res, '短信入账失败', 500);
  }
}

/**
 * POST /api/v1/ingest/screenshot
 *
 * 支持两种上传方式（方便 iPhone 快捷指令零门槛接入）：
 *   1. JSON：{ imageBase64: "...", mimeType?: "image/jpeg", note?: "...", async?: true }
 *   2. 原始图片二进制：Content-Type: image/jpeg | image/png | image/webp，Body 直接放截图文件
 *      可选 query 参数：?async=true&note=...
 */
export async function ingestScreenshot(req: Request, res: Response): Promise<void> {
  try {
    let imageBase64 = '';
    let mimeType = 'image/jpeg';
    let note: string | undefined;
    let isAsync = true;
    let notify = true;

    if (Buffer.isBuffer(req.body)) {
      if (req.body.length === 0) {
        sendFail(res, '图片内容不能为空', 400);
        return;
      }
      imageBase64 = req.body.toString('base64');
      mimeType = (req.headers['content-type'] ?? 'image/jpeg').split(';')[0].trim();
      if (typeof req.query.note === 'string') note = req.query.note;
      if (req.query.async === 'false') isAsync = false;
      if (req.query.notify === 'false') notify = false;
    } else {
      const body = (req.body ?? {}) as Record<string, unknown>;
      imageBase64 = typeof body.imageBase64 === 'string' ? body.imageBase64 : '';
      if (typeof body.mimeType === 'string' && body.mimeType.trim()) mimeType = body.mimeType.trim();
      if (typeof body.note === 'string') note = body.note;
      if (body.async === false) isAsync = false;
      if (body.notify === false) notify = false;
    }

    if (!imageBase64.trim()) {
      sendFail(res, '请提供 imageBase64 或以 image/* 二进制上传截图', 400);
      return;
    }

    if (isAsync) {
      const job = autoIngestService.submitScreenshotJob({
        imageBase64,
        mimeType,
        note,
        async: true,
        notify,
      });
      sendOk(res, job, '已收到截图，后台识别记账中', 202);
      return;
    }

    const result = await autoIngestService.ingestScreenshot({ imageBase64, mimeType, note, notify });
    if (notify) {
      void notifyService.send({
        title: 'Money Book 自动记账',
        body: result.summary,
        level: result.action === 'skipped' ? 'info' : 'success',
        data: { action: result.action, transactionId: result.transaction?.id },
      });
    }
    sendOk(res, result, result.summary, result.action === 'created' ? 201 : 200);
  } catch (err) {
    if (err instanceof ValidationError) {
      sendFail(res, err.message, 400);
      return;
    }
    if (err instanceof NotFoundError) {
      sendFail(res, err.message, 404);
      return;
    }
    console.error('[ingest] ingestScreenshot failed:', err);
    sendFail(res, '截屏记账失败', 500);
  }
}

/** GET /api/v1/ingest/jobs */
export function listIngestJobs(req: Request, res: Response): void {
  const limit = Number(req.query.limit ?? 30) || 30;
  sendOk(res, autoIngestService.listJobs(limit));
}

/** GET /api/v1/ingest/jobs/:jobId */
export function getIngestJob(req: Request, res: Response): void {
  const job = autoIngestService.getJob(req.params.jobId);
  if (!job) {
    sendFail(res, '任务不存在或已过期', 404);
    return;
  }
  sendOk(res, job);
}
