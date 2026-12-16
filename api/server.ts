/**
 * 本地开发服务器入口
 */
import 'dotenv/config';
import app from './app.js';
import { installmentService } from './services/installmentService.js';
import { getBeijingDate } from './utils/date.js';

const PORT = Number(process.env.PORT || 3001);
// HOST 不配则监听所有网卡（0.0.0.0）；
// 反代公网部署建议设为 127.0.0.1，内网直连建议设为内网 IP
const HOST = process.env.HOST || '0.0.0.0';

function postDueInstallments(): void {
  try {
    const result = installmentService.postDueTransactions(getBeijingDate());
    if (result.inserted) console.log(`[installments] 自动入账 ${result.inserted} 笔`);
  } catch (error) {
    console.error('[installments] 自动入账失败', error);
  }
}

const server = app.listen(PORT, HOST, () => {
  const display = HOST === '0.0.0.0' ? `所有网卡 :${PORT}` : `${HOST}:${PORT}`;
  console.log(`Server ready on ${display}`);
});

postDueInstallments();
const installmentTimer = setInterval(postDueInstallments, 60 * 60 * 1000);
installmentTimer.unref();

function shutdown(signal: string): void {
  console.log(`${signal} signal received`);
  clearInterval(installmentTimer);
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

export default app;
