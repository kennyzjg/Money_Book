import type { Request, Response } from 'express';
import type { IconItem, TransactionType } from '../../shared/types.js';
import { configService } from '../services/configService.js';
import { ValidationError, NotFoundError } from '../utils/errors.js';
import { sendOk, sendFail } from '../utils/response.js';

/** GET /api/v1/config */
export function getConfig(_req: Request, res: Response): void {
  sendOk(res, configService.getAll());
}

/** POST /api/v1/config/categories  body: { type, name, icon } */
export function addCategory(req: Request, res: Response): void {
  try {
    const body = (req.body ?? {}) as Partial<IconItem> & { type?: TransactionType };
    const { type } = body;
    if (type !== 'income' && type !== 'expense') {
      sendFail(res, 'type 必须为 income 或 expense', 400);
      return;
    }
    const created = configService.addCategory(type, body as IconItem);
    sendOk(res, created, '创建成功', 201);
  } catch (e) {
    if (e instanceof ValidationError) {
      sendFail(res, e.message, 400);
      return;
    }
    console.error('[config] addCategory failed:', e);
    sendFail(res, '创建失败', 500);
  }
}

/** DELETE /api/v1/config/categories/:type/:name */
export function removeCategory(req: Request, res: Response): void {
  try {
    const { type } = req.params as { type: TransactionType };
    if (type !== 'income' && type !== 'expense') {
      sendFail(res, 'type 必须为 income 或 expense', 400);
      return;
    }
    configService.removeCategory(type, req.params.name);
    sendOk(res, null, '删除成功');
  } catch (e) {
    if (e instanceof ValidationError) {
      sendFail(res, e.message, 400);
      return;
    }
    if (e instanceof NotFoundError) {
      sendFail(res, e.message, 404);
      return;
    }
    console.error('[config] removeCategory failed:', e);
    sendFail(res, '删除失败', 500);
  }
}

/** POST /api/v1/config/payment-methods  body: { name, icon } */
export function addPaymentMethod(req: Request, res: Response): void {
  try {
    const item = (req.body ?? {}) as IconItem;
    const created = configService.addPaymentMethod(item);
    sendOk(res, created, '创建成功', 201);
  } catch (e) {
    if (e instanceof ValidationError) {
      sendFail(res, e.message, 400);
      return;
    }
    console.error('[config] addPaymentMethod failed:', e);
    sendFail(res, '创建失败', 500);
  }
}

/** DELETE /api/v1/config/payment-methods/:name */
export function removePaymentMethod(req: Request, res: Response): void {
  try {
    configService.removePaymentMethod(req.params.name);
    sendOk(res, null, '删除成功');
  } catch (e) {
    if (e instanceof ValidationError) {
      sendFail(res, e.message, 400);
      return;
    }
    if (e instanceof NotFoundError) {
      sendFail(res, e.message, 404);
      return;
    }
    console.error('[config] removePaymentMethod failed:', e);
    sendFail(res, '删除失败', 500);
  }
}
