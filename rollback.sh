#!/usr/bin/env bash
# Roll back from tabby-ssh-transfer to the previously backed-up transfer plugin.
# Usage: ./rollback.sh [--force]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
# When this script is copied to ~/Library/Application Support/tabby, HERE is that directory.
# When run from the extracted package, allow overriding the data directory via TABBY_DIR.
APP_SUPPORT="${TABBY_DIR:-$HERE}"
# If running from the extracted package (contains dist/index.js), fall back to the default Tabby dir.
if [ -f "$HERE/dist/index.js" ]; then
    APP_SUPPORT="${TABBY_DIR:-$HOME/Library/Application Support/tabby}"
fi
PLUGINS="$APP_SUPPORT/plugins/node_modules"
BACKUP_ROOT="$APP_SUPPORT/plugin-backups"
BACKUP_MARK="$BACKUP_ROOT/last-backup.txt"
NEW_NAME="tabby-ssh-transfer"
FORCE=0

for arg in "$@"; do
    case "$arg" in
        --force) FORCE=1 ;;
        -h|--help)
            sed -n '2,3p' "$0"
            exit 0
            ;;
        *)
            echo "未知参数: $arg（支持 --force、--help）" >&2
            exit 2
            ;;
    esac
done

if [ "$(uname -s)" != "Darwin" ]; then
    echo "本回退脚本目前仅支持 macOS。" >&2
    exit 1
fi

if pgrep -f "Tabby.app/Contents/MacOS/Tabby" >/dev/null 2>&1; then
    if [ "$FORCE" = "1" ]; then
        echo "正在结束 Tabby 进程..."
        pkill -f "Tabby.app/Contents/MacOS/Tabby" || true
        sleep 1.5
    else
        echo "Tabby 正在运行。请先完全退出 Tabby（⌘Q），再重新运行本脚本；或使用 ./rollback.sh --force。" >&2
        exit 1
    fi
fi

rm -rf "$PLUGINS/$NEW_NAME"

if [ -f "$BACKUP_MARK" ]; then
    BACKUP_DIR="$(cat "$BACKUP_MARK")"
    if [ -d "$BACKUP_DIR" ]; then
        BACKUP_BASE="$(basename "$BACKUP_DIR")"
        # Backups are named <plugin>-<YYYYMMDD-HHMMSS>[-<pid>]; strip the timestamp suffix.
        RESTORE_NAME="$(printf '%s' "$BACKUP_BASE" | sed -E 's/-[0-9]{8}-[0-9]{6}(-[0-9]+)?$//')"
        if [ -z "$RESTORE_NAME" ] || [ "$RESTORE_NAME" = "$BACKUP_BASE" ]; then
            echo "无法从备份目录名解析旧插件名: $BACKUP_DIR" >&2
            echo "新插件已删除；未恢复旧插件。请手动检查 $BACKUP_ROOT。" >&2
            exit 1
        fi
        rm -rf "$PLUGINS/$RESTORE_NAME"
        mv "$BACKUP_DIR" "$PLUGINS/$RESTORE_NAME"
        rm -f "$BACKUP_MARK"
        echo "已恢复旧插件: $PLUGINS/$RESTORE_NAME"
    else
        echo "备份目录不存在: $BACKUP_DIR" >&2
        echo "新插件已删除；未恢复旧插件。请手动检查 $BACKUP_ROOT。" >&2
    fi
else
    echo "没有找到旧插件备份记录（$BACKUP_MARK）；新插件已删除，未恢复旧插件。" >&2
fi

echo "回退完成，请重新启动 Tabby。"
