# Money_Book 接入群晖 Synology SSO（OIDC）指南

Money_Book 已内置零依赖 **OIDC（Authorization Code + PKCE S256）** 客户端，可直接对接群晖 DSM 的 **SSO Server**，实现单点登录与 2FA 保护，且不影响现有 `AGENT_API_TOKEN` 鉴权。

---

## 一、群晖 DSM 侧配置

1. 打开群晖 **套件中心**，安装并启动 **SSO Server**。
2. 左侧进入 **常规设置** → 填写群晖对外访问的 **服务器 URL**（必须为 HTTPS，如 `https://nas.example.com` 或带端口 `https://nas.example.com:5001`）。
3. 左侧进入 **服务** → **OIDC** → 勾选启用 OIDC 服务，记下页面显示的 **Well-Known URL**（形如 `https://nas.example.com/webman/sso/.well-known/openid-configuration`）。
4. 左侧进入 **应用程序列表** → 点击 **新增** → 选择 **OIDC**：
   - **应用程序名称**：`Money_Book`
   - **重定向 URI**：`https://<你的Money_Book公网域名>/api/v1/auth/sso/callback`（若带非标端口请一并写上，须与 `.env` 中 `SSO_REDIRECT_URI` 逐字一致）
   - 保存后复制 **应用程序 ID**（`SSO_CLIENT_ID`）和 **应用程序密钥**（`SSO_CLIENT_SECRET`）。
5. 左侧进入 **权限** → 选择 `Money_Book` → 勾选允许登录的群晖用户。

---

## 二、Money_Book 服务端 `.env` 配置

在服务器 `/www/wwwroot/money_book/src/.env` 中追加：

```bash
SSO_ENABLED=true
# 建议先保持 false 保留密码登录兜底，确认 SSO 稳定后再按需改为 true
SSO_ONLY=false

# 群晖 OIDC 发行者地址（可填到 /webman/sso，也可直接填完整 .well-known URL）
SSO_ISSUER=https://nas.example.com/webman/sso
SSO_CLIENT_ID=<群晖应用程序 ID>
SSO_CLIENT_SECRET=<群晖应用程序密钥>
SSO_REDIRECT_URI=https://money.example.com/api/v1/auth/sso/callback

# 允许登录的群晖用户名白名单（逗号分隔，强烈建议填写自己的群晖账号名）
SSO_ALLOWED_USERS=kenny
```

保存后重启服务生效：

```bash
systemctl restart money-book
```

---

## 三、登录验证与常见问题

1. 打开 Money_Book 登录页，顶部会出现 **「使用群晖 SSO 登录」** 按钮；点击后跳转到群晖登录页，授权通过后自动跳回仪表盘并下发 `mb_session` 滑动会话 Cookie。
2. **自签证书报错**：`money-prod` 后端会直连群晖换取 token，群晖 SSO 域名必须使用受信任的 HTTPS 证书（如 Let's Encrypt）。
3. **回调提示「SSO 状态校验失败」**：检查浏览器是否拦截了 Cookie；若公网已全链路 HTTPS，确认 `.env` 中 `COOKIE_SECURE=true`；若仍在 HTTP 测试，保持 `COOKIE_SECURE=false`。
4. **网络连通性**：确认在 `money-prod` 上执行 `curl -I https://nas.example.com/webman/sso/.well-known/openid-configuration` 返回 `200 OK`。
