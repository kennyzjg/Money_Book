import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Transaction, TransactionType } from '../../shared/types.js';
import {
  billYears,
  planBillImport,
  type BillImportOptions,
  type BillImportPlan,
  type BillRow,
  type KeywordRule,
} from '../../shared/billImport.js';
import { db } from '../data/db.js';
import { configRepository } from '../repositories/configRepository.js';
import { transactionService } from './transactionService.js';
import { ValidationError } from '../utils/errors.js';

/**
 * 原始账单字段入账（供 Agent 识别支付截图后调用）
 *
 * 调用方只提交从截图读到的原始字段（来源、时间、商户、金额、付款方式、状态、单号），
 * 分类映射、支付方式映射与去重全部复用 `shared/billImport.ts`，与网页 / 命令行账单导入口径一致；
 * 单号写入备注标签 `[alipay:…]` / `[wechat:…]`，月底导入完整账单时会按单号自动跳过。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_RULES_FILE = path.resolve(__dirname, '../../shared/billImport.local.ts');

/** 单次最多提交的条数（截图场景通常 1 条） */
const MAX_ROWS = 50;

let localRulesPromise: Promise<KeywordRule[]> | null = null;

/** 本地补充规则（billImport.local.ts，含隐私不入库；不存在时为空）。首次调用时加载，失败不缓存 */
function loadLocalRules(): Promise<KeywordRule[]> {
  if (!localRulesPromise) {
    localRulesPromise = (async () => {
      if (!fs.existsSync(LOCAL_RULES_FILE)) return [];
      const mod = (await import(pathToFileURL(LOCAL_RULES_FILE).href)) as {
        LOCAL_KEYWORD_RULES?: KeywordRule[];
      };
      return mod.LOCAL_KEYWORD_RULES ?? [];
    })().catch((err) => {
      localRulesPromise = null;
      throw err;
    });
  }
  return localRulesPromise;
}

export interface SerializedKeywordRule {
  source: string;
  flags: string;
  type: TransactionType;
  category: string;
}

const optionalString = (v: unknown): v is string | undefined => v === undefined || typeof v === 'string';

/** 校验并规范化调用方提交的原始字段 */
function normalizeRows(input: unknown): BillRow[] {
  if (!Array.isArray(input) || input.length === 0) {
    throw new ValidationError('rows 必须是非空数组');
  }
  if (input.length > MAX_ROWS) {
    throw new ValidationError(`单次最多提交 ${MAX_ROWS} 条`);
  }
  return input.map((raw, idx) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const at = `第 ${idx + 1} 条`;
    if (r.source !== 'alipay' && r.source !== 'wechat') {
      throw new ValidationError(`${at}：source 只能是 alipay 或 wechat`);
    }
    if (typeof r.time !== 'string' || !/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(r.time.trim())) {
      throw new ValidationError(`${at}：time 必须以 YYYY-MM-DD 开头`);
    }
    if (typeof r.direction !== 'string' || !['支出', '收入', '不计收支'].includes(r.direction.trim())) {
      throw new ValidationError(`${at}：direction 只能是 支出 / 收入 / 不计收支`);
    }
    if (typeof r.amount !== 'number' || !Number.isFinite(r.amount)) {
      throw new ValidationError(`${at}：amount 必须是数字`);
    }
    if (typeof r.orderNo !== 'string' || !/^[0-9A-Za-z_-]{6,64}$/.test(r.orderNo.trim())) {
      throw new ValidationError(`${at}：orderNo 必须是 6–64 位字母数字单号`);
    }
    if (typeof r.status !== 'string' || !r.status.trim()) {
      throw new ValidationError(`${at}：status 不能为空（如 交易成功 / 支付成功）`);
    }
    for (const key of ['counterparty', 'description', 'payment', 'category'] as const) {
      if (!optionalString(r[key])) throw new ValidationError(`${at}：${key} 必须是字符串`);
    }
    const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
    return {
      source: r.source,
      line: idx + 1,
      time: r.time.trim(),
      category: text(r.category),
      counterparty: text(r.counterparty),
      description: text(r.description),
      direction: r.direction.trim(),
      amount: Math.abs(r.amount),
      payment: text(r.payment),
      status: r.status.trim(),
      orderNo: r.orderNo.trim(),
    };
  });
}

function buildPlanSync(
  rows: BillRow[],
  localRules: KeywordRule[],
  options: Pick<BillImportOptions, 'fuzzy' | 'includeRefunds'>,
): BillImportPlan {
  const existing: Transaction[] = billYears(rows).flatMap((year) => transactionService.list({ year }));
  return planBillImport(rows, configRepository.getAll(), existing, {
    ...options,
    localRules,
  });
}

export interface BillRowsCommitResult {
  plan: BillImportPlan;
  created: Transaction[];
  errors: Array<{ orderNo: string; message: string }>;
}

class BillImportService {
  /** 返回序列化后的本地补充规则（仅鉴权后通过 API 提供给前端，避免打包进未鉴权静态 JS） */
  async getSerializedLocalRules(): Promise<SerializedKeywordRule[]> {
    const rules = await loadLocalRules();
    return rules.map((r) => ({
      source: r.pattern.source,
      flags: r.pattern.flags,
      type: r.type,
      category: r.category,
    }));
  }

  /** 预览：返回映射结果与去重判断，不写库 */
  async preview(
    rowsInput: unknown,
    options: Pick<BillImportOptions, 'fuzzy' | 'includeRefunds'> = {},
  ): Promise<BillImportPlan> {
    const rows = normalizeRows(rowsInput);
    const localRules = await loadLocalRules();
    return buildPlanSync(rows, localRules, options);
  }

  /** 写入：在单次 SQLite 事务内同步完成去重与批量写入，消除并发 TOCTOU 竞态 */
  async commit(
    rowsInput: unknown,
    options: Pick<BillImportOptions, 'fuzzy' | 'includeRefunds'> = {},
  ): Promise<BillRowsCommitResult> {
    const rows = normalizeRows(rowsInput);
    const localRules = await loadLocalRules();

    const runCommit = db.transaction((): BillRowsCommitResult => {
      const plan = buildPlanSync(rows, localRules, options);
      const created: Transaction[] = [];
      const errors: BillRowsCommitResult['errors'] = [];
      for (const o of plan.toImport) {
        try {
          created.push(transactionService.create(o.tx));
        } catch (e) {
          errors.push({ orderNo: o.row.orderNo, message: e instanceof Error ? e.message : '写入失败' });
        }
      }
      return { plan, created, errors };
    });

    return runCommit();
  }
}

export const billImportService = new BillImportService();
