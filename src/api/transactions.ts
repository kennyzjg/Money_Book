import type {
  Transaction,
  TransactionInput,
  TransactionQuery,
  PaginatedTransactions,
  TransactionType,
} from '@shared/types';
import type { KeywordRule } from '@shared/billImport';
import { request } from './client';

/**
 * 不分页查询：返回数组（向后兼容；Dashboard / 统计等调用方使用）
 *
 * 注意：此调用不会发送 page/pageSize 给后端，所以后端走"非分页"路径返回数组。
 */
export function fetchTransactions(params: TransactionQuery = {}): Promise<Transaction[]> {
  return request<Transaction[]>('/transactions', {
    method: 'GET',
    query: {
      month: params.month,
      year: params.year,
      type: params.type,
      paymentMethod: params.paymentMethod,
      category: params.category,
      noteKeyword: params.noteKeyword,
      code: params.code,
    },
  });
}

/**
 * 分页查询：返回 { items, total, page, pageSize }
 *
 * 内部强制带上 page/pageSize，触发后端的"分页路径"。
 */
export function fetchTransactionsPaginated(
  params: TransactionQuery = {},
  options?: { signal?: AbortSignal },
): Promise<PaginatedTransactions> {
  return request<PaginatedTransactions>('/transactions', {
    method: 'GET',
    signal: options?.signal,
    query: {
      month: params.month,
      year: params.year,
      type: params.type,
      paymentMethod: params.paymentMethod,
      category: params.category,
      noteKeyword: params.noteKeyword,
      code: params.code,
      page: String(params.page ?? 1),
      pageSize: String(params.pageSize ?? 40),
    },
  });
}

export function createTransaction(input: TransactionInput): Promise<Transaction> {
  return request<Transaction>('/transactions', { method: 'POST', body: input });
}

export function updateTransaction(
  id: string,
  patch: Partial<TransactionInput>,
): Promise<Transaction> {
  return request<Transaction>(`/transactions/${id}`, { method: 'PUT', body: patch });
}

export function deleteTransaction(id: string): Promise<null> {
  return request<null>(`/transactions/${id}`, { method: 'DELETE' });
}

/** 批量导入响应 */
export interface BatchImportResult {
  inserted: number;
  errors: Array<{ row: number; message: string }>;
}

/** 批量导入 */
export function batchCreateTransactions(
  transactions: TransactionInput[],
): Promise<BatchImportResult> {
  return request<BatchImportResult>('/transactions/batch', {
    method: 'POST',
    body: { transactions },
  });
}

interface SerializedKeywordRule {
  source: string;
  flags: string;
  type: TransactionType;
  category: string;
}

/** 获取后端鉴权后的本地账单分类补充规则 */
export async function fetchBillImportRules(): Promise<KeywordRule[]> {
  const raw = await request<SerializedKeywordRule[]>('/transactions/bill-import-rules', {
    method: 'GET',
  });
  const rules: KeywordRule[] = [];
  for (const r of raw) {
    try {
      rules.push({ pattern: new RegExp(r.source, r.flags), type: r.type, category: r.category });
    } catch {
      // 忽略非法正则
    }
  }
  return rules;
}
