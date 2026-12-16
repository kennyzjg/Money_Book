/**
 * 自动记账核心服务：
 *   1. 银行/动账短信解析与自动入账（正则优先，生僻格式兜底 New API 文本模型）
 *   2. iPhone 轻点背面截屏识别与异步自动入账（New API 视觉模型）
 *   3. 智能去重与 `[sms:...]` 升级合并：同日（±1 天）同方向同金额的粗略短信记录，
 *      会被后续更完整的微信/支付宝截屏详情自动升级覆盖，不重复记账。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Transaction, TransactionType } from '../../shared/types.js';
import {
  matchBillCategory,
  matchBillPaymentMethod,
  type BillSource,
  type KeywordRule,
} from '../../shared/billImport.js';
import { configRepository } from '../repositories/configRepository.js';
import { transactionService } from './transactionService.js';
import { notifyService } from './notifyService.js';
import { ValidationError } from '../utils/errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_RULES_FILE = path.resolve(__dirname, '../../shared/billImport.local.ts');

let localRulesPromise: Promise<KeywordRule[]> | null = null;
function loadLocalRules(): Promise<KeywordRule[]> {
  localRulesPromise ??= (async () => {
    if (!fs.existsSync(LOCAL_RULES_FILE)) return [];
    const mod = (await import(pathToFileURL(LOCAL_RULES_FILE).href)) as {
      LOCAL_KEYWORD_RULES?: KeywordRule[];
    };
    return mod.LOCAL_KEYWORD_RULES ?? [];
  })();
  return localRulesPromise;
}

/** 获取北京时间 YYYY-MM-DD */
export function getBeijingDate(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

function shiftDate(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function sha1Short(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 10);
}

/** 剥离推理模型的 <think> 块与 markdown 代码围栏，提取 JSON 对象 */
export function parseLlmJson<T = Record<string, unknown>>(raw: string): T {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```\s*$/i, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1)) as T;
    }
    throw new Error(`LLM 返回内容无法解析为 JSON：${cleaned.slice(0, 160)}`);
  }
}

// ====================================================================
// 1. 银行动账短信正则解析（毫秒级，零 LLM 消耗）
// ====================================================================

export interface ParsedSmsResult {
  matched: boolean;
  skipReason?: string;
  type?: TransactionType;
  amount?: number;
  date?: string;
  bankHint?: string;
  merchant?: string;
  categoryHint?: string;
}

const SMS_NOISE_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /验证码|校验码|动态码|动态密码|确认码|登录密码/, reason: '验证码短信' },
  { pattern: /退订|回[tT]|回复TD|优惠券|满减|活动|积分兑换|额度提升|邀您|免费领|借款|贷款/, reason: '营销推广短信' },
  { pattern: /账单已出|本期账单|最后还款日|最低还款|应还金额|即将到期|温馨提示.*还款/, reason: '账单/还款提醒' },
  { pattern: /余额不足|交易失败|扣款失败|支付失败|已撤销|已取消/, reason: '失败/取消通知' },
];

const EXPENSE_VERBS = /消费|支出|扣款|支取|转出|付款|取现|缴费|网上支付|快捷支付|刷卡|扣除|扣划/;
const INCOME_VERBS = /收入|入账|转入|存入|代发|工资|奖金|退款|返现|收款|到账|退回/;

function detectBankHint(text: string, sender = ''): string {
  const full = `${sender} ${text}`;
  if (/95568|民生/.test(full)) return '民生信用卡';
  if (/95566|中国银行|中行/.test(full)) {
    return /2233/.test(full) ? '中行2233' : '中行信用卡';
  }
  if (/95599|农业银行|农行/.test(full)) return '农行卡';
  if (/96669|安徽农金|农商|农村商业|农信/.test(full)) return '安徽农金';
  if (/花呗/.test(full)) return '花呗';
  if (/微信支付/.test(full)) return '微信';
  if (/支付宝/.test(full)) return '支付宝';
  return '银行卡';
}

function extractDateFromText(text: string, fallbackDate: string): string {
  const full = /(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})/.exec(text);
  if (full) {
    return `${full[1]}-${full[2].padStart(2, '0')}-${full[3].padStart(2, '0')}`;
  }
  const md = /(\d{1,2})月(\d{1,2})日/.exec(text);
  if (md) {
    const year = fallbackDate.slice(0, 4);
    return `${year}-${md[1].padStart(2, '0')}-${md[2].padStart(2, '0')}`;
  }
  return fallbackDate;
}

function extractSmsAmount(text: string): number | null {
  // 先剔除「余额 / 可用额度 / 尾号 / 账户」等非交易金额数字，避免误提取余额
  const stripped = text
    .replace(/(?:当前|可用|活期|账户)?(?:余额|额度)[为是：:\s]*(?:人民币|RMB|CNY|[¥￥])?\s*[\d,]+(?:\.\d{1,2})?\s*元?/gi, ' ')
    .replace(/(?:尾号|卡号|账户)[为是：:\s]*\d{3,6}/g, ' ')
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, ' ')
    .replace(/\d{1,2}月\d{1,2}日/g, ' ')
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, ' ');

  const patterns = [
    /(?:消费|支出|扣款|支取|转出|付款|收入|入账|转入|存入|到账|代发|退款|人民币|RMB|CNY|[¥￥])\s*(?:人民币|RMB|CNY|[¥￥])?\s*([\d,]+(?:\.\d{1,2})?)\s*元?/i,
    /([\d,]+(?:\.\d{1,2})?)\s*元/,
  ];
  for (const re of patterns) {
    const m = re.exec(stripped);
    if (m) {
      const val = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(val) && val > 0 && val < 10_000_000) {
        return Math.round(val * 100) / 100;
      }
    }
  }
  return null;
}

function extractSmsMerchant(text: string): string {
  const m1 = /(?:商户|在|于|对方|收款方|付款方)[为是：:\s]*([^\s，。,；;（(]{2,24})/.exec(text);
  if (m1) return m1[1].trim();
  const m2 = /(?:财付通|支付宝|微信支付|美团|京东|拼多多|淘宝|抖音|滴滴|瑞幸|星巴克|中国移动|中国联通|中国电信)/.exec(text);
  if (m2) return m2[0];
  return '';
}

export function parseBankSms(text: string, sender = '', receivedAt?: string): ParsedSmsResult {
  const raw = text.trim();
  if (!raw) return { matched: false, skipReason: '短信内容为空' };

  for (const rule of SMS_NOISE_PATTERNS) {
    if (rule.pattern.test(raw)) {
      return { matched: false, skipReason: rule.reason };
    }
  }

  const hasExpense = EXPENSE_VERBS.test(raw);
  const hasIncome = INCOME_VERBS.test(raw);
  if (!hasExpense && !hasIncome) {
    return { matched: false };
  }

  // 若同时含消费与收入字样，按靠前者判定；明确「工资/代发/退款」优先收入
  let type: TransactionType;
  if (/工资|代发|退款|退回/.test(raw)) {
    type = 'income';
  } else if (hasExpense && !hasIncome) {
    type = 'expense';
  } else if (hasIncome && !hasExpense) {
    type = 'income';
  } else {
    const expIdx = raw.search(EXPENSE_VERBS);
    const incIdx = raw.search(INCOME_VERBS);
    type = expIdx <= incIdx ? 'expense' : 'income';
  }

  const amount = extractSmsAmount(raw);
  if (amount === null) return { matched: false };

  const fallbackDate =
    receivedAt && /^\d{4}-\d{2}-\d{2}/.test(receivedAt)
      ? receivedAt.slice(0, 10)
      : getBeijingDate();
  const date = extractDateFromText(raw, fallbackDate);
  const bankHint = detectBankHint(raw, sender);
  const merchant = extractSmsMerchant(raw);
  const categoryHint = /工资|代发/.test(raw) ? '工资' : /退款|退回/.test(raw) ? '退款' : undefined;

  return { matched: true, type, amount, date, bankHint, merchant, categoryHint };
}

// ====================================================================
// 2. OpenAI 兼容网关（New API）调用：视觉截屏识别 & 生僻短信兜底
// ====================================================================

interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  textModel: string;
  visionModel: string;
  timeoutMs: number;
}

function getLlmConfig(): LlmConfig {
  return {
    baseUrl: (process.env.LLM_API_BASE ?? 'http://127.0.0.1:3000/v1').trim().replace(/\/+$/, ''),
    apiKey: (process.env.LLM_API_KEY ?? '').trim(),
    textModel: (process.env.LLM_TEXT_MODEL ?? 'qwen4-35b-q8').trim(),
    visionModel: (process.env.LLM_VISION_MODEL ?? 'qwen4-35b-q8-vl').trim(),
    timeoutMs: Math.max(10_000, Number(process.env.LLM_TIMEOUT_MS ?? '60000') || 60_000),
  };
}

async function callChatCompletion(
  model: string,
  messages: Array<Record<string, unknown>>,
): Promise<string> {
  const cfg = getLlmConfig();
  if (!cfg.apiKey) {
    throw new Error('服务端未配置 LLM_API_KEY，无法调用大模型解析');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: 800,
        messages,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`LLM 网关返回 HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = json.choices?.[0]?.message?.content;
    if (!content) throw new Error('LLM 返回空内容');
    return content;
  } finally {
    clearTimeout(timer);
  }
}

interface LlmBillExtract {
  isBill: boolean;
  reason?: string;
  source?: 'alipay' | 'wechat' | 'bank' | 'other';
  direction?: '支出' | '收入' | '不计收支';
  amount?: number;
  date?: string;
  counterparty?: string;
  description?: string;
  payment?: string;
  orderNo?: string;
  categoryHint?: string;
}

async function extractBillFromScreenshot(imageBase64: string, mimeType: string): Promise<LlmBillExtract> {
  const cfg = configRepository.getAll();
  const expenseCats = cfg.categories.expense.map((c) => c.name).join('、');
  const incomeCats = cfg.categories.income.map((c) => c.name).join('、');
  const pmNames = cfg.paymentMethods.map((p) => p.name).join('、');
  const today = getBeijingDate();

  const prompt = `你是个人记账助手，请识别这张手机截图是否为真实消费/收入/支付成功/账单详情页面，并严格只输出一个 JSON 对象（不要任何解释文字）：
{
  "isBill": true或false,
  "reason": "若不是账单截图，说明原因",
  "source": "alipay" | "wechat" | "bank" | "other",
  "direction": "支出" | "收入" | "不计收支",
  "amount": 数字(正数，如 26.5),
  "date": "YYYY-MM-DD（若截图未显示年份或日期，补全为 ${today}）",
  "counterparty": "商户或交易对方名称",
  "description": "商品说明（可空字符串）",
  "payment": "付款方式原文（参考：${pmNames}）",
  "orderNo": "支付宝订单号或微信交易单号（无则空字符串）",
  "categoryHint": "从以下分类选最贴切的一个：支出[${expenseCats}]；收入[${incomeCats}]"
}
注意：如果是普通聊天、桌面、网页浏览、还款提醒或支付失败页面，请设 isBill=false。`;

  const dataUrl = imageBase64.startsWith('data:')
    ? imageBase64
    : `data:${mimeType};base64,${imageBase64}`;

  const llmCfg = getLlmConfig();
  const content = await callChatCompletion(llmCfg.visionModel, [
    {
      role: 'user',
      content: [
        { type: 'text', text: prompt },
        { type: 'image_url', image_url: { url: dataUrl } },
      ],
    },
  ]);
  return parseLlmJson<LlmBillExtract>(content);
}

async function extractBillFromSmsLlm(text: string, sender: string, fallbackDate: string): Promise<LlmBillExtract> {
  const cfg = configRepository.getAll();
  const expenseCats = cfg.categories.expense.map((c) => c.name).join('、');
  const incomeCats = cfg.categories.income.map((c) => c.name).join('、');
  const pmNames = cfg.paymentMethods.map((p) => p.name).join('、');

  const prompt = `你是个人记账助手，请判断下面短信是否为真实银行卡/支付动账通知，并严格只输出一个 JSON 对象：
发件人：${sender || '未知'}
短信内容：${text}
默认日期：${fallbackDate}
输出 JSON：
{
  "isBill": true或false,
  "reason": "非动账原因（验证码/广告/提醒等）",
  "source": "bank",
  "direction": "支出" | "收入" | "不计收支",
  "amount": 数字(正数，不要提取余额),
  "date": "YYYY-MM-DD",
  "counterparty": "商户或渠道",
  "description": "简短说明",
  "payment": "参考：${pmNames}",
  "orderNo": "",
  "categoryHint": "从支出[${expenseCats}]或收入[${incomeCats}]选一个"
}`;

  const llmCfg = getLlmConfig();
  const content = await callChatCompletion(llmCfg.textModel, [{ role: 'user', content: prompt }]);
  return parseLlmJson<LlmBillExtract>(content);
}

// ====================================================================
// 3. 去重、升级合并与入库
// ====================================================================

export interface IngestOutcome {
  action: 'created' | 'upgraded' | 'skipped';
  reason?: string;
  transaction?: Transaction;
  summary: string;
}

function findRecentMatchingTransactions(
  date: string,
  type: TransactionType,
  amount: number,
  windowDays = 1,
): Transaction[] {
  const dates = new Set<string>([date]);
  for (let d = 1; d <= windowDays; d++) {
    dates.add(shiftDate(date, -d));
    dates.add(shiftDate(date, d));
  }
  const years = new Set([...dates].map((s) => s.slice(0, 4)));
  const all = [...years].flatMap((year) => transactionService.list({ year, type }));
  const targetAmt = Math.round(amount * 100);
  return all.filter((tx) => dates.has(tx.date) && Math.round(tx.amount * 100) === targetAmt);
}

function buildTag(source: BillSource | 'sms', id: string): string {
  return `[${source}:${id}]`;
}

function formatSummary(action: IngestOutcome['action'], tx?: Transaction, reason?: string): string {
  if (!tx) return `⏭️ 已跳过：${reason ?? '未入账'}`;
  const sign = tx.type === 'expense' ? '-' : '+';
  const prefix = action === 'upgraded' ? '🔄 已合并短信账单' : '✅ 已自动记账';
  const cleanNote = (tx.note ?? '').replace(/\s*\[(alipay|wechat|sms|wb|installment):[^\]]+\]/g, '').trim();
  return `${prefix}：${tx.category} ${sign}¥${tx.amount.toFixed(2)}（${tx.paymentMethod}）${cleanNote ? ` · ${cleanNote}` : ''}`;
}

export interface SmsIngestInput {
  text: string;
  sender?: string;
  receivedAt?: string;
  async?: boolean;
  notify?: boolean;
}

export interface ScreenshotIngestInput {
  imageBase64: string;
  mimeType?: string;
  note?: string;
  async?: boolean;
  notify?: boolean;
}

export interface IngestJob {
  jobId: string;
  kind: 'sms' | 'screenshot';
  status: 'queued' | 'running' | 'done' | 'failed';
  createdAt: string;
  finishedAt?: string;
  result?: IngestOutcome;
  error?: string;
}

const MAX_JOBS = 100;

class AutoIngestService {
  private readonly jobs = new Map<string, IngestJob>();
  private readonly jobOrder: string[] = [];

  private recordJob(job: IngestJob): void {
    this.jobs.set(job.jobId, job);
    this.jobOrder.push(job.jobId);
    while (this.jobOrder.length > MAX_JOBS) {
      const oldest = this.jobOrder.shift();
      if (oldest) this.jobs.delete(oldest);
    }
  }

  getJob(jobId: string): IngestJob | undefined {
    return this.jobs.get(jobId);
  }

  listJobs(limit = 30): IngestJob[] {
    const n = Math.min(MAX_JOBS, Math.max(1, limit));
    return this.jobOrder
      .slice(-n)
      .reverse()
      .map((id) => this.jobs.get(id))
      .filter((j): j is IngestJob => Boolean(j));
  }

  async ingestSms(input: SmsIngestInput): Promise<IngestOutcome> {
    const text = (input.text ?? '').trim();
    const sender = (input.sender ?? '').trim();
    if (!text) throw new ValidationError('text 不能为空');

    const fallbackDate =
      input.receivedAt && /^\d{4}-\d{2}-\d{2}/.test(input.receivedAt)
        ? input.receivedAt.slice(0, 10)
        : getBeijingDate();

    const smsHash = sha1Short(`${sender}|${text}`);
    const smsTag = buildTag('sms', smsHash);

    // 1. 精确去重：同一条短信已入账
    const yearList = transactionService.list({ year: fallbackDate.slice(0, 4) });
    const dupByHash = yearList.find((tx) => tx.note?.includes(smsTag));
    if (dupByHash) {
      return {
        action: 'skipped',
        reason: '该短信已入账',
        transaction: dupByHash,
        summary: `⏭️ 已跳过：该短信已入账（${dupByHash.code ?? dupByHash.id}）`,
      };
    }

    // 2. 先走零延迟正则
    const parsed = parseBankSms(text, sender, input.receivedAt);
    if (!parsed.matched && parsed.skipReason) {
      return {
        action: 'skipped',
        reason: parsed.skipReason,
        summary: `⏭️ 已跳过：${parsed.skipReason}`,
      };
    }

    let type: TransactionType;
    let amount: number;
    let date: string;
    let paymentText: string;
    let merchant: string;
    let categoryHint: string | undefined;

    if (parsed.matched && parsed.type && parsed.amount && parsed.date) {
      type = parsed.type;
      amount = parsed.amount;
      date = parsed.date;
      paymentText = parsed.bankHint ?? '银行卡';
      merchant = parsed.merchant ?? '';
      categoryHint = parsed.categoryHint;
    } else {
      // 3. 正则无法识别，且配置了 LLM_API_KEY 时自动兜底
      if (!getLlmConfig().apiKey) {
        return {
          action: 'skipped',
          reason: '未识别为动账短信',
          summary: '⏭️ 已跳过：未识别为动账短信',
        };
      }
      const llm = await extractBillFromSmsLlm(text, sender, fallbackDate);
      if (!llm.isBill || !llm.amount || llm.amount <= 0 || llm.direction === '不计收支') {
        const reason = llm.reason || '非动账短信';
        return { action: 'skipped', reason, summary: `⏭️ 已跳过：${reason}` };
      }
      type = llm.direction === '收入' ? 'income' : 'expense';
      amount = Math.round(llm.amount * 100) / 100;
      date = llm.date && /^\d{4}-\d{2}-\d{2}$/.test(llm.date) ? llm.date : fallbackDate;
      paymentText = llm.payment || detectBankHint(text, sender);
      merchant = [llm.counterparty, llm.description].filter(Boolean).join(' · ');
      categoryHint = llm.categoryHint;
    }

    // 4. 若同日（±1 天）已有微信/支付宝完整记录且同金额同方向，跳过短信粗略记录
    const nearby = findRecentMatchingTransactions(date, type, amount, 1);
    if (nearby.length > 0) {
      return {
        action: 'skipped',
        reason: '同日同金额记录已存在',
        transaction: nearby[0],
        summary: `⏭️ 已跳过：同日同金额记录已存在（¥${amount.toFixed(2)}）`,
      };
    }

    const config = configRepository.getAll();
    const localRules = await loadLocalRules();
    const catMatch = matchBillCategory({
      text: `${merchant} ${text}`,
      type,
      config,
      hintCategory: categoryHint,
      localRules,
    });
    const paymentMethod = matchBillPaymentMethod({
      paymentText,
      config,
      fallbackPaymentMethod: detectBankHint(text, sender),
    });

    if (!catMatch || !paymentMethod) {
      throw new ValidationError('系统缺少可用分类或支付方式配置');
    }

    const notePrefix = merchant ? `${merchant}（短信自动）` : `${paymentMethod}短信动账`;
    const tx = transactionService.create({
      date,
      amount,
      type,
      category: catMatch.category,
      paymentMethod,
      note: `${notePrefix} ${smsTag}`,
    });

    return {
      action: 'created',
      transaction: tx,
      summary: formatSummary('created', tx),
    };
  }

  async ingestScreenshot(input: ScreenshotIngestInput): Promise<IngestOutcome> {
    const rawImage = (input.imageBase64 ?? '').trim();
    if (!rawImage) throw new ValidationError('imageBase64 不能为空');
    const mimeType = (input.mimeType ?? 'image/jpeg').trim() || 'image/jpeg';

    const extracted = await extractBillFromScreenshot(rawImage, mimeType);
    if (!extracted.isBill) {
      const reason = extracted.reason || '非支付/账单截图';
      return { action: 'skipped', reason, summary: `⏭️ 已跳过：${reason}` };
    }
    if (extracted.direction === '不计收支') {
      return { action: 'skipped', reason: '不计收支', summary: '⏭️ 已跳过：不计收支' };
    }
    const amount = Number(extracted.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return { action: 'skipped', reason: '未识别到有效金额', summary: '⏭️ 已跳过：未识别到有效金额' };
    }

    const type: TransactionType = extracted.direction === '收入' ? 'income' : 'expense';
    const today = getBeijingDate();
    const date = extracted.date && /^\d{4}-\d{2}-\d{2}$/.test(extracted.date) ? extracted.date : today;
    const source: BillSource | undefined =
      extracted.source === 'alipay' || extracted.source === 'wechat' ? extracted.source : undefined;
    const orderNo = (extracted.orderNo ?? '').trim().replace(/\s+/g, '');
    const orderTag = source && /^[0-9A-Za-z_-]{6,64}$/.test(orderNo) ? buildTag(source, orderNo) : '';

    // 1. 若有官方单号，先做精确去重
    if (orderTag) {
      const yearTxs = transactionService.list({ year: date.slice(0, 4) });
      const exact = yearTxs.find((tx) => tx.note?.includes(orderTag));
      if (exact) {
        return {
          action: 'skipped',
          reason: '该单号已入账',
          transaction: exact,
          summary: `⏭️ 已跳过：该单号已入账（¥${exact.amount.toFixed(2)}）`,
        };
      }
    }

    const config = configRepository.getAll();
    const localRules = await loadLocalRules();
    const counterparty = (extracted.counterparty ?? '').trim();
    const description = (extracted.description ?? '').trim();
    const textForRule = `${counterparty} ${description} ${input.note ?? ''}`.trim();

    const catMatch = matchBillCategory({
      text: textForRule,
      type,
      config,
      source,
      hintCategory: extracted.categoryHint,
      localRules,
    });
    const paymentMethod = matchBillPaymentMethod({
      paymentText: extracted.payment ?? '',
      config,
      source,
    });

    if (!catMatch || !paymentMethod) {
      throw new ValidationError('系统缺少可用分类或支付方式配置');
    }

    const baseDesc = [counterparty, description, input.note?.trim()].filter(Boolean).join(' · ') || '截屏记账';
    const fullNote = orderTag ? `${baseDesc} ${orderTag}` : `${baseDesc} [shot:${sha1Short(`${date}|${amount}|${baseDesc}`)}]`;

    // 2. 智能合并：若 ±1 天内存在同方向同金额的 [sms:...] 粗略记录，直接升级覆盖该记录
    const nearby = findRecentMatchingTransactions(date, type, Math.round(amount * 100) / 100, 1);
    const smsRecord = nearby.find((tx) => tx.note?.includes('[sms:'));
    if (smsRecord) {
      const smsTagMatch = /\[sms:[0-9a-f]+\]/.exec(smsRecord.note ?? '');
      const mergedNote = smsTagMatch && !fullNote.includes(smsTagMatch[0])
        ? `${fullNote} ${smsTagMatch[0]}`
        : fullNote;
      const updated = transactionService.update(smsRecord.id, {
        date,
        category: catMatch.category,
        paymentMethod,
        note: mergedNote,
      });
      return {
        action: 'upgraded',
        transaction: updated,
        summary: formatSummary('upgraded', updated),
      };
    }

    // 3. 若已有其他同日同金额记录（避免重复敲背面）
    if (nearby.length > 0) {
      return {
        action: 'skipped',
        reason: '同日同金额记录已存在',
        transaction: nearby[0],
        summary: `⏭️ 已跳过：同日同金额记录已存在（¥${amount.toFixed(2)}）`,
      };
    }

    // 4. 正常入库
    const created = transactionService.create({
      date,
      amount: Math.round(amount * 100) / 100,
      type,
      category: catMatch.category,
      paymentMethod,
      note: fullNote,
    });

    return {
      action: 'created',
      transaction: created,
      summary: formatSummary('created', created),
    };
  }

  submitScreenshotJob(input: ScreenshotIngestInput): IngestJob {
    const job: IngestJob = {
      jobId: crypto.randomUUID(),
      kind: 'screenshot',
      status: 'queued',
      createdAt: new Date().toISOString(),
    };
    this.recordJob(job);

    void (async () => {
      job.status = 'running';
      try {
        const result = await this.ingestScreenshot(input);
        job.status = 'done';
        job.result = result;
        job.finishedAt = new Date().toISOString();
        if (input.notify !== false) {
          await notifyService.send({
            title: 'Money Book 自动记账',
            body: result.summary,
            level: result.action === 'skipped' ? 'info' : 'success',
            data: { jobId: job.jobId, action: result.action, transactionId: result.transaction?.id },
          });
        }
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.finishedAt = new Date().toISOString();
        console.error('[auto-ingest screenshot] job failed:', job.jobId, job.error);
        if (input.notify !== false) {
          await notifyService.send({
            title: 'Money Book 截屏记账失败',
            body: job.error,
            level: 'error',
            data: { jobId: job.jobId },
          });
        }
      }
    })();

    return job;
  }

  submitSmsJob(input: SmsIngestInput): IngestJob {
    const job: IngestJob = {
      jobId: crypto.randomUUID(),
      kind: 'sms',
      status: 'queued',
      createdAt: new Date().toISOString(),
    };
    this.recordJob(job);

    void (async () => {
      job.status = 'running';
      try {
        const result = await this.ingestSms(input);
        job.status = 'done';
        job.result = result;
        job.finishedAt = new Date().toISOString();
        if (input.notify !== false && result.action !== 'skipped') {
          await notifyService.send({
            title: 'Money Book 短信自动记账',
            body: result.summary,
            level: 'success',
            data: { jobId: job.jobId, action: result.action, transactionId: result.transaction?.id },
          });
        }
      } catch (err) {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.finishedAt = new Date().toISOString();
        console.error('[auto-ingest sms] job failed:', job.jobId, job.error);
      }
    })();

    return job;
  }
}

export const autoIngestService = new AutoIngestService();
