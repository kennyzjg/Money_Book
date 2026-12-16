/**
 * Web 安全中间件（零外部依赖，适配公网部署）
 *
 * 1. securityHeaders：安全响应头（CSP / X-Frame-Options / nosniff / Referrer-Policy / HSTS）
 * 2. createRateLimiter：按 IP 限速（防登录爆破与接口滥用，带内存上限防 OOM）
 */
import type { Request, Response, NextFunction } from 'express';

const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/** 统一安全响应头（Helmet 等价基线） */
export function securityHeaders(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', CSP_POLICY);

  const isHttps =
    process.env.COOKIE_SECURE === 'true' ||
    req.secure ||
    req.headers['x-forwarded-proto'] === 'https';
  if (isHttps) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
}

export interface RateLimiterOptions {
  /** 时间窗口（毫秒） */
  windowMs: number;
  /** 窗口内最大请求数 */
  max: number;
  /** 超限提示文案 */
  message: string;
  /** 最大追踪 IP 桶数量（防内存泄露） */
  maxBuckets?: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/** 按客户端 IP 限速中间件 */
export function createRateLimiter(options: RateLimiterOptions) {
  const { windowMs, max, message, maxBuckets = 10_000 } = options;
  const buckets = new Map<string, Bucket>();

  // 定期清理过期桶，.unref() 避免阻止进程优雅退出
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }, Math.max(windowMs, 60_000));
  cleanupTimer.unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    let bucket = buckets.get(key);

    if (!bucket || bucket.resetAt <= now) {
      // 超出桶上限时清理最旧的一批，防止伪造 IP 耗尽内存
      if (buckets.size >= maxBuckets) {
        for (const [oldKey, oldBucket] of buckets) {
          if (oldBucket.resetAt <= now || buckets.size >= maxBuckets) {
            buckets.delete(oldKey);
            if (buckets.size < maxBuckets * 0.9) break;
          }
        }
      }
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }

    bucket.count += 1;
    const remaining = Math.max(0, max - bucket.count);
    const resetSeconds = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));

    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(remaining));
    res.setHeader('RateLimit-Reset', String(resetSeconds));

    if (bucket.count > max) {
      res.setHeader('Retry-After', String(resetSeconds));
      res.status(429).json({
        success: false,
        data: null,
        message,
      });
      return;
    }

    next();
  };
}
