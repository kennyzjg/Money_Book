import { useEffect, useState, type FormEvent } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { Lock, ShieldCheck } from 'lucide-react';
import { useAuthStore } from '@/lib/auth';
import BrandLogo from '@/components/BrandLogo';

interface AuthProviders {
  ssoEnabled: boolean;
  ssoLabel: string;
  passwordEnabled: boolean;
}

/** 校验回跳路径，防止开放重定向（//evil.com）或 /login 死循环 */
function sanitizeRedirect(raw: string | null): string {
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/login')) {
    return '/dashboard';
  }
  return raw;
}

export default function Login() {
  const [password, setPassword] = useState('');
  const [searchParams] = useSearchParams();
  const ssoError = searchParams.get('sso_error');
  const [error, setError] = useState<string | null>(ssoError);
  const [submitting, setSubmitting] = useState(false);
  const [ssoRedirecting, setSsoRedirecting] = useState(false);
  const [providers, setProviders] = useState<AuthProviders>({
    ssoEnabled: false,
    ssoLabel: '使用群晖 SSO 登录',
    passwordEnabled: true,
  });

  const status = useAuthStore((s) => s.status);
  const login = useAuthStore((s) => s.login);
  const navigate = useNavigate();
  const redirect = sanitizeRedirect(searchParams.get('redirect'));

  useEffect(() => {
    if (ssoError) setError(ssoError);
  }, [ssoError]);

  useEffect(() => {
    let active = true;
    fetch('/api/v1/auth/providers', { credentials: 'include' })
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: { success?: boolean; data?: Partial<AuthProviders> } | null) => {
        if (!active || !payload?.success || !payload.data) return;
        setProviders({
          ssoEnabled: Boolean(payload.data.ssoEnabled),
          ssoLabel: payload.data.ssoLabel || '使用群晖 SSO 登录',
          passwordEnabled: payload.data.passwordEnabled !== false,
        });
      })
      .catch(() => {
        // 查询失败时保持默认密码登录可用
      });
    return () => {
      active = false;
    };
  }, []);

  if (status === 'authenticated') {
    return <Navigate to={redirect} replace />;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await login(password);
      // 登录成功后跳回原页面
      navigate(redirect, { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : '登录失败');
    } finally {
      setSubmitting(false);
    }
  }

  function handleSsoLogin() {
    setError(null);
    setSsoRedirecting(true);
    window.location.href = `/api/v1/auth/sso/login?redirect=${encodeURIComponent(redirect)}`;
  }

  const subtitle = providers.ssoEnabled
    ? providers.passwordEnabled
      ? '支持群晖 SSO 或密码登录'
      : '请使用群晖 SSO 登录'
    : '请输入密码登录';

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-slate-50 to-slate-200 px-4">
      <div className="w-full max-w-sm">
        <div className="mb-6 flex flex-col items-center gap-3">
          <BrandLogo className="h-14 w-14" symbolSize={30} />
          <div className="text-center">
            <h1 className="text-xl font-semibold text-slate-900">Money Book</h1>
            <p className="text-sm text-slate-500">{subtitle}</p>
          </div>
        </div>

        <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
          {providers.ssoEnabled && (
            <button
              type="button"
              onClick={handleSsoLogin}
              disabled={ssoRedirecting || submitting}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <ShieldCheck size={18} />
              <span>{ssoRedirecting ? '正在跳转群晖 SSO…' : providers.ssoLabel}</span>
            </button>
          )}

          {providers.ssoEnabled && providers.passwordEnabled && (
            <div className="my-4 flex items-center gap-3">
              <div className="h-px flex-1 bg-slate-200" />
              <span className="text-xs text-slate-400">或使用密码登录</span>
              <div className="h-px flex-1 bg-slate-200" />
            </div>
          )}

          {providers.passwordEnabled && (
            <form onSubmit={onSubmit}>
              <div className="relative">
                <Lock
                  size={18}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
                />
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoFocus={!providers.ssoEnabled}
                  autoComplete="current-password"
                  placeholder="密码"
                  disabled={submitting || ssoRedirecting}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2.5 pl-10 pr-3 text-sm text-slate-900 outline-none transition-colors placeholder:text-slate-400 focus:border-blue-400 focus:bg-white focus:ring-2 focus:ring-blue-100 disabled:opacity-60"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || ssoRedirecting || !password}
                className={
                  providers.ssoEnabled
                    ? 'mt-3 w-full rounded-xl border border-slate-200 bg-slate-50 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-50'
                    : 'mt-4 w-full rounded-xl bg-blue-600 py-2.5 text-sm font-medium text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:bg-slate-300'
                }
              >
                {submitting ? '登录中…' : '登录'}
              </button>
            </form>
          )}

          {error && (
            <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>
          )}
        </div>

        <p className="mt-6 text-center text-xs text-slate-400">
          {providers.ssoEnabled ? '群晖 SSO · 仅限授权访问' : '单账号模式 · 仅限授权访问'}
        </p>
      </div>
    </div>
  );
}
