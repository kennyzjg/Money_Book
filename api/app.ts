/**
 * Express 应用入口
 */
import 'dotenv/config';
import express, {
  type Request,
  type Response,
  type NextFunction,
} from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import transactionRoutes from './routes/transactions.js';
import statisticsRoutes from './routes/statistics.js';
import configRoutes from './routes/config.js';
import installmentRoutes from './routes/installments.js';
import fixedExpenseRoutes from './routes/fixedExpenses.js';
import shoppingPlanRoutes from './routes/shoppingPlans.js';
import billRoutes from './routes/bills.js';
import ingestRoutes from './routes/ingest.js';
import authRoutes from './routes/auth.js';
import { authenticate } from './middleware/auth.js';
import { securityHeaders, createRateLimiter } from './middleware/security.js';
import { purgeExpiredSessions } from './data/authDb.js';

// 启动时清理过期 session
purgeExpiredSessions();

const app: express.Application = express();

app.disable('x-powered-by');

// 反向代理配置：公网经 Nginx/Caddy 转发时，让 req.ip 获取真实客户端 IP
const trustProxyRaw = (process.env.TRUST_PROXY || '').trim().toLowerCase();
if (trustProxyRaw === 'true') {
  app.set('trust proxy', true);
} else if (trustProxyRaw && /^\d+$/.test(trustProxyRaw) && Number(trustProxyRaw) > 0) {
  app.set('trust proxy', Number(trustProxyRaw));
}

// 安全响应头（CSP / X-Frame-Options / nosniff / HSTS）
app.use(securityHeaders);

// CORS 白名单控制（替换裸奔 cors()）
const corsAllowlist = new Set(
  (process.env.CORS_ALLOWLIST || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
if (process.env.NODE_ENV !== 'production') {
  corsAllowlist.add('http://localhost:5173');
  corsAllowlist.add('http://127.0.0.1:5173');
}
app.use(
  cors({
    origin: (origin, callback) => {
      // 同源请求、curl、AI Agent 无 Origin 头，直接放行
      if (!origin || corsAllowlist.has(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type'],
    maxAge: 86400,
  }),
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.raw({ type: 'image/*', limit: '10mb' }));

// 速率限制：登录严格限速防爆破，通用 API 常规限速防滥用
const loginLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: '登录尝试次数过多，请 15 分钟后再试',
});
const ssoLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  message: 'SSO 登录请求过于频繁，请稍后再试',
});
const apiLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 180,
  message: '请求过于频繁，请稍后再试',
});

app.use('/api/v1/auth/login', loginLimiter);
app.use('/api/v1/auth/sso', ssoLimiter);
app.use('/api/v1', apiLimiter);

/**
 * 认证路由（开放，不需要鉴权）
 * /login /logout /check
 */
app.use('/api/v1/auth', authRoutes);

/**
 * 鉴权中间件：从这一行之后的所有 /api/v1/* 都需要登录
 * 静态资源、SPA、健康检查、/auth 不受影响
 */
app.use('/api/v1', authenticate);

/**
 * API v1 业务路由
 * 所有路径前缀：/api/v1
 */
app.use('/api/v1/transactions', transactionRoutes);
app.use('/api/v1/statistics', statisticsRoutes);
app.use('/api/v1/config', configRoutes);
app.use('/api/v1/installments', installmentRoutes);
app.use('/api/v1/fixed-expenses', fixedExpenseRoutes);
app.use('/api/v1/shopping-plans', shoppingPlanRoutes);
app.use('/api/v1/bills', billRoutes);
app.use('/api/v1/ingest', ingestRoutes);

/** 健康检查 */
app.use('/api/health', (_req: Request, res: Response): void => {
  res.status(200).json({ success: true, message: 'ok' });
});

/**
 * 生产环境：托管前端构建产物（dist/）
 * 这样部署时只需启动后端，前端通过同一端口访问
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * 静态资源：提供导入模板下载
 * 必须在 SPA fallback 之前注册，否则 /templates/*.csv 会被 history fallback 吞掉
 */
const templatesDir = path.resolve(__dirname, '../templates');
if (fs.existsSync(templatesDir)) {
  app.use(
    '/templates',
    express.static(templatesDir, {
      // 强制浏览器下载而不是尝试渲染
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.csv')) {
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', 'attachment; filename="transactions_template.csv"');
        }
      },
    }),
  );
}

const clientDist = path.resolve(__dirname, '../dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  // SPA history fallback：除已注册的 API/模板前缀外，所有路径统一返回 index.html
  // 新增受保护前缀时，只需在此数组中追加即可
  const protectedPrefixes = ['api', 'templates'];
  const fallbackRegex = new RegExp(`^/(?!${protectedPrefixes.join('|')}).*`);
  app.get(fallbackRegex, (_req: Request, res: Response): void => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

/** 404 处理 */
app.use((_req: Request, res: Response): void => {
  res.status(404).json({ success: false, data: null, message: 'API not found' });
});

/** 错误处理中间件 */
app.use((err: Error, _req: Request, res: Response, _next: NextFunction): void => {
  console.error('[server error]', err);
  res.status(500).json({ success: false, data: null, message: '服务器内部错误' });
});

export default app;
