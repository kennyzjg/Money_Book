#!/usr/bin/env bash
#
# Money Tracker - 数据库定时备份脚本
# 用途：cron 定时执行，VACUUM INTO 不停服生成单文件快照
# 部署到服务器后，注册 cron：crontab -e → 0 3 * * * /www/wwwroot/money_book/scripts/money_db_backup.sh
#

set -euo pipefail

DB_DIR="${DB_DIR:-/www/wwwroot/money_book/src/data}"
BACKUP_DIR="${BACKUP_DIR:-/root/synology/money_db_bak}"
RETENTION_DAYS="${RETENTION_DAYS:-7}"
NAS_MOUNT="${NAS_MOUNT:-/root/synology}"

if ! command -v sqlite3 &>/dev/null; then
  echo "[$(date)] 错误：未安装 sqlite3，无法执行安全热备份" >&2
  exit 1
fi

if [ ! -f "$DB_DIR/money.db" ]; then
  echo "[$(date)] 错误：数据库文件不存在: $DB_DIR/money.db" >&2
  exit 1
fi

# 若备份目标位于 NAS 挂载点下，先校验挂载状态，避免掉挂载时写满本地系统盘
if [[ "$BACKUP_DIR" == "$NAS_MOUNT"* ]] && command -v mountpoint &>/dev/null; then
  if ! mountpoint -q "$NAS_MOUNT"; then
    echo "[$(date)] 错误：NAS 挂载点未就绪 ($NAS_MOUNT)，中止备份" >&2
    exit 1
  fi
fi

mkdir -p "$BACKUP_DIR"

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT_FILE="$BACKUP_DIR/money-${STAMP}.db"
OUT_SQL="${OUT_FILE//\'/\'\'}"

# 生成一个完整单文件快照（VACUUM INTO），含 WAL 中全部已提交数据，不停服
sqlite3 "$DB_DIR/money.db" "VACUUM INTO '${OUT_SQL}';"
chmod 600 "$OUT_FILE"

# 删除超过保留天数的旧备份
find "$BACKUP_DIR" -maxdepth 1 -name 'money-*.db' -mtime "+$RETENTION_DAYS" -delete

echo "[$(date)] 备份完成: $OUT_FILE（保留最近 $RETENTION_DAYS 天）"
