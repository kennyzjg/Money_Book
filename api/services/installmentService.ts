import type {
  Installment,
  InstallmentInput,
  InstallmentMethod,
  InstallmentPostingIssue,
  InstallmentWithRemaining,
} from '../../shared/types.js';
import { db } from '../data/db.js';
import { installmentRepository } from '../repositories/installmentRepository.js';
import { transactionRepository } from '../repositories/transactionRepository.js';
import { transactionService } from './transactionService.js';
import { configRepository } from '../repositories/configRepository.js';
import { round2 } from '../utils/math.js';
import { ValidationError, NotFoundError } from '../utils/errors.js';
import { isValidDate, isValidMonth } from '../utils/date.js';

/**
 * 等额本息计算
 * - 每月还款额 = 本金 × 月利率 × (1+月利率)^期数 / ((1+月利率)^期数 - 1)
 * - 月利率 = 年利率 / 12 / 100
 */
function calcEqualPayment(
  principal: number,
  annualRate: number,
  termMonths: number,
): { monthlyPayment: number; totalInterest: number; totalPayment: number } {
  const r = annualRate / 100 / 12;
  if (r === 0) {
    // 零利率：每月还本金/期数
    const monthly = principal / termMonths;
    return {
      monthlyPayment: round2(monthly),
      totalInterest: 0,
      totalPayment: round2(principal),
    };
  }
  const pow = Math.pow(1 + r, termMonths);
  const monthly = (principal * r * pow) / (pow - 1);
  const totalPayment = monthly * termMonths;
  const totalInterest = totalPayment - principal;
  return {
    monthlyPayment: round2(monthly),
    totalInterest: round2(totalInterest),
    totalPayment: round2(totalPayment),
  };
}

/**
 * 等额本金��算
 * - 首月还款 = 本金/期数 + 本金 × 月利率（之后每月递减）
 * - 这里以首月还款额作为展示值，实际入账按每月等额（简化为月均还款额）
 */
function calcEqualPrincipal(
  principal: number,
  annualRate: number,
  termMonths: number,
): { monthlyPayment: number; totalInterest: number; totalPayment: number } {
  const r = annualRate / 100 / 12;
  const monthlyPrincipal = principal / termMonths;
  // 总利息 = (期数+1) × 本金 × 月利率 / 2
  const totalInterest = ((termMonths + 1) * principal * r) / 2;
  const totalPayment = principal + totalInterest;
  // 首月还款（展示用）
  const firstMonth = monthlyPrincipal + principal * r;
  return {
    monthlyPayment: round2(firstMonth),
    totalInterest: round2(totalInterest),
    totalPayment: round2(totalPayment),
  };
}

/** 根据还款方式计算，返回标准结果 */
export function calcInstallment(
  principal: number,
  annualRate: number,
  termMonths: number,
  method: InstallmentMethod,
): { monthlyPayment: number; totalInterest: number; totalPayment: number } {
  return method === 'equal_payment'
    ? calcEqualPayment(principal, annualRate, termMonths)
    : calcEqualPrincipal(principal, annualRate, termMonths);
}

function validateInput(input: Partial<InstallmentInput>): string | null {
  if (input.kind !== undefined && !['car', 'house', 'electronics', 'other'].includes(input.kind)) {
    return 'kind 只能是 car / house / electronics / other';
  }
  if (input.method !== undefined && input.method !== 'equal_payment' && input.method !== 'equal_principal') {
    return 'method 只能是 equal_payment 或 equal_principal';
  }
  if (input.status !== undefined && !['active', 'paid_off', 'cancelled'].includes(input.status)) {
    return 'status 只能是 active / paid_off / cancelled';
  }
  if (input.principal !== undefined && (typeof input.principal !== 'number' || input.principal <= 0 || !Number.isFinite(input.principal))) {
    return 'principal 必须大于 0';
  }
  if (input.annualRate !== undefined && (typeof input.annualRate !== 'number' || input.annualRate < 0 || !Number.isFinite(input.annualRate))) {
    return 'annualRate 不能为负';
  }
  if (input.termMonths !== undefined) {
    if (!Number.isInteger(input.termMonths) || input.termMonths <= 0 || input.termMonths > 600) {
      return 'termMonths 必须为 1–600 的正整数';
    }
  }
  if (input.startMonth !== undefined && !isValidMonth(input.startMonth)) {
    return 'startMonth 必须为有效的 YYYY-MM 格式';
  }
  if (input.dueDay !== undefined && (!Number.isInteger(input.dueDay) || input.dueDay < 1 || input.dueDay > 28)) {
    return 'dueDay 必须是 1 到 28 的整数';
  }
  if (input.category !== undefined) {
    const valid = new Set(configRepository.getCategories('expense').map((c) => c.name));
    if (!valid.has(input.category)) return `category "${input.category}" 不是有效的支出分类`;
  }
  if (input.paymentMethod !== undefined) {
    const valid = new Set(configRepository.getPaymentMethods().map((p) => p.name));
    if (!valid.has(input.paymentMethod)) return `paymentMethod "${input.paymentMethod}" 不是有效的支付方式`;
  }
  return null;
}

class InstallmentService {
  list(): InstallmentWithRemaining[] {
    return installmentRepository.list().map((inst) => ({
      ...inst,
      remainingPayment: Math.max(0, round2(inst.totalPayment - transactionRepository.totalInstallmentPayments(inst.id))),
    }));
  }

  getById(id: string): Installment | undefined {
    return installmentRepository.findById(id);
  }

  create(input: InstallmentInput): Installment {
    if (!input.name?.trim()) throw new ValidationError('name 不能为空');
    if (!input.kind) throw new ValidationError('kind 不能为空');
    if (!input.method) throw new ValidationError('method 不能为空');
    if (input.principal === undefined) throw new ValidationError('principal 不能为空');
    if (input.annualRate === undefined) throw new ValidationError('annualRate 不能为空');
    if (input.termMonths === undefined) throw new ValidationError('termMonths 不能为空');
    if (!input.startMonth) throw new ValidationError('startMonth 不能为空');
    if (!input.category) throw new ValidationError('category 不能为空');
    if (!input.paymentMethod) throw new ValidationError('paymentMethod 不能为空');
    const normalizedInput: InstallmentInput = {
      ...input,
      dueDay: input.dueDay ?? 15,
      status: input.status ?? 'active',
      note: input.note?.trim() || undefined,
    };
    const err = validateInput(normalizedInput);
    if (err) throw new ValidationError(err);

    const calc = calcInstallment(
      normalizedInput.principal,
      normalizedInput.annualRate,
      normalizedInput.termMonths,
      normalizedInput.method,
    );
    return installmentRepository.create({ ...normalizedInput, ...calc });
  }

  update(id: string, patch: Partial<InstallmentInput>): Installment {
    const existing = installmentRepository.findById(id);
    if (!existing) throw new NotFoundError('分期记录不存在');
    const err = validateInput(patch);
    if (err) throw new ValidationError(err);

    const merged: InstallmentInput = {
      name: patch.name ?? existing.name,
      kind: patch.kind ?? existing.kind,
      method: patch.method ?? existing.method,
      principal: patch.principal ?? existing.principal,
      annualRate: patch.annualRate ?? existing.annualRate,
      termMonths: patch.termMonths ?? existing.termMonths,
      startMonth: patch.startMonth ?? existing.startMonth,
      dueDay: patch.dueDay ?? existing.dueDay,
      category: patch.category ?? existing.category,
      paymentMethod: patch.paymentMethod ?? existing.paymentMethod,
      status: patch.status ?? existing.status,
      note: patch.note !== undefined ? (patch.note.trim() || undefined) : existing.note,
    };
    // 任一计算参数变化时重新计算
    const recalcNeeded =
      patch.principal !== undefined ||
      patch.annualRate !== undefined ||
      patch.termMonths !== undefined ||
      patch.method !== undefined;
    const calc = recalcNeeded
      ? calcInstallment(merged.principal, merged.annualRate, merged.termMonths, merged.method)
      : {
          monthlyPayment: existing.monthlyPayment,
          totalInterest: existing.totalInterest,
          totalPayment: existing.totalPayment,
        };
    return installmentRepository.update(id, { ...merged, ...calc }) as Installment;
  }

  delete(id: string): void {
    const ok = installmentRepository.delete(id);
    if (!ok) throw new NotFoundError('分期记录不存在');
  }

  /** 返回会导致自动入账缺少分类或付款方式的活动分期。 */
  postingIssues(): InstallmentPostingIssue[] {
    const categories = new Set(configRepository.getCategories('expense').map((c) => c.name));
    const payments = new Set(configRepository.getPaymentMethods().map((p) => p.name));
    return installmentRepository.list().flatMap((inst) => {
      if (inst.status !== 'active') return [];
      const fields = [
        ...(categories.has(inst.category) ? [] : ['支出分类']),
        ...(payments.has(inst.paymentMethod) ? [] : ['默认付款方式']),
      ];
      return fields.length ? [{ id: inst.id, name: inst.name, fields }] : [];
    });
  }

  private createTransaction(inst: Installment, paymentMethod: string, date: string): void {
    const amount = inst.method === 'equal_payment'
      ? inst.monthlyPayment
      : round2(inst.totalPayment / inst.termMonths);
    transactionService.create({
      date,
      amount,
      type: 'expense',
      category: inst.category,
      paymentMethod,
      note: `${inst.name} · ${date.slice(0, 7)} 还款 [installment:${inst.id}:${date.slice(0, 7)}]`,
    });
  }

  /** 提前还款：按实际付款方式和当天日期手动入账，同月不会重复。 */
  postEarlyTransaction(id: string, paymentMethod: string, today: string): { inserted: boolean } {
    const inst = installmentRepository.findById(id);
    if (!inst || inst.status !== 'active') throw new NotFoundError('进行中的分期记录不存在');
    if (!isValidDate(today)) throw new ValidationError('today 必须为有效的 YYYY-MM-DD 格式');
    const month = today.slice(0, 7);
    const activeThisMonth = installmentRepository.listActiveByMonth(month).some((i) => i.id === id);
    if (!activeThisMonth) {
      throw new ValidationError('该分期本月不在还款周期内，无法提前入账');
    }
    const tag = `[installment:${id}:${month}]`;
    if (transactionRepository.list({ month, type: 'expense' }).some((t) => t.note?.includes(tag))) {
      return { inserted: false };
    }
    this.createTransaction(inst, paymentMethod, today);
    return { inserted: true };
  }

  /**
   * 将某个月的分期还款写入交易记录（自动计入当月支出）
   * - 对每个 active 且在该月还款周期内的分期生成一笔支出交易
   * - 日期使用该分期配置的 dueDay（1–28），与自动到期入账口径一致
   * - 幂等：通过 note 中的 [installment:<id>:<month>] 标记避免重复
   */
  postMonthlyTransactions(month: string): { inserted: number; skipped: number } {
    if (!isValidMonth(month)) throw new ValidationError('month 必须为有效的 YYYY-MM 格式');
    const run = db.transaction(() => {
      const active = installmentRepository.listActiveByMonth(month);
      if (active.length === 0) return { inserted: 0, skipped: 0 };

      // 查询该月已存在的分期交易，避免重复入账
      const existing = transactionRepository.list({
        month,
        type: 'expense',
      });
      const tagSet = new Set(
        existing.map((t) => t.note ?? '').filter((n) => n.includes('[installment:')),
      );

      let inserted = 0;
      let skipped = 0;
      const invalidIds = new Set(this.postingIssues().map((issue) => issue.id));
      for (const inst of active) {
        const tag = `[installment:${inst.id}:${month}]`;
        if (tagSet.has(tag) || existing.some((t) => t.note?.includes(tag))) {
          skipped += 1;
          continue;
        }
        if (invalidIds.has(inst.id)) {
          skipped += 1;
          continue;
        }
        // 等额本息按每月还款额；等额本金简化为月均（总还款/期数）
        this.createTransaction(inst, inst.paymentMethod, `${month}-${String(inst.dueDay).padStart(2, '0')}`);
        inserted += 1;
      }
      return { inserted, skipped };
    });
    return run();
  }

  /**
   * 将已到还款日的当月分期写入账单；补跑时保留实际还款日，幂等标签沿用月度入账。
   */
  postDueTransactions(today: string): { inserted: number; skipped: number } {
    if (!isValidDate(today)) throw new ValidationError('today 必须为有效的 YYYY-MM-DD 格式');
    const month = today.slice(0, 7);
    const day = Number(today.slice(8, 10));
    const run = db.transaction(() => {
      const active = installmentRepository.listActiveByMonth(month);
      const existing = transactionRepository.list({ month, type: 'expense' });
      let inserted = 0;
      let skipped = 0;
      const invalidIds = new Set(this.postingIssues().map((issue) => issue.id));

      for (const inst of active) {
        if (inst.dueDay > day) continue;
        const tag = `[installment:${inst.id}:${month}]`;
        if (existing.some((t) => t.note?.includes(tag))) {
          skipped += 1;
          continue;
        }
        if (invalidIds.has(inst.id)) {
          skipped += 1;
          continue;
        }
        this.createTransaction(inst, inst.paymentMethod, `${month}-${String(inst.dueDay).padStart(2, '0')}`);
        inserted += 1;
      }
      return { inserted, skipped };
    });
    return run();
  }
}

export const installmentService = new InstallmentService();
