import type { Request, Response } from 'express';
import { billImportService } from '../services/billImportService.js';
import { ValidationError } from '../utils/errors.js';
import { sendOk, sendFail } from '../utils/response.js';

/**
 * POST /api/v1/transactions/import-bill-rows
 *
 * 请求体：
 *  - rows：原始账单字段数组（source / time / counterparty / description / direction /
 *    amount / payment / status / orderNo / category?），字段含义同支付宝、微信账单
 *  - commit：false（默认）只预览；true 写入
 *  - fuzzy：是否跳过同日期 + 同类型 + 同金额的手工记录（默认 true）
 *  - includeRefunds：支付宝退款是否按「收入 / 退款」导入（默认 false）
 */
export async function importBillRows(req: Request, res: Response): Promise<void> {
  const body = (req.body ?? {}) as {
    rows?: unknown;
    commit?: unknown;
    fuzzy?: unknown;
    includeRefunds?: unknown;
  };
  const options = {
    fuzzy: body.fuzzy !== false,
    includeRefunds: body.includeRefunds === true,
  };
  try {
    if (body.commit === true) {
      const result = await billImportService.commit(body.rows, options);
      sendOk(res, result, `成功写入 ${result.created.length} 条`);
    } else {
      const plan = await billImportService.preview(body.rows, options);
      sendOk(res, plan, '预览，未写入');
    }
  } catch (e) {
    const status = e instanceof ValidationError ? 400 : 500;
    sendFail(res, e instanceof Error ? e.message : '账单入账失败', status);
  }
}
