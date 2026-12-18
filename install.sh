#!/usr/bin/env bash
# Offline installer for the Tabby "SSH 快传" plugin (tabby-ssh-transfer).
# Usage: ./install.sh [--force]
#   --force  stop a running Tabby process before installing (otherwise you must quit Tabby manually).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP_SUPPORT="${TABBY_DIR:-$HOME/Library/Application Support/tabby}"
PLUGINS="$APP_SUPPORT/plugins/node_modules"
BACKUP_ROOT="$APP_SUPPORT/plugin-backups"
BACKUP_MARK="$BACKUP_ROOT/last-backup.txt"
NEW_NAME="tabby-ssh-transfer"
FORCE=0

for arg in "$@"; do
    case "$arg" in
        --force) FORCE=1 ;;
        -h|--help)
            sed -n '2,4p' "$0"
            exit 0
            ;;
        *)
            echo "未知参数: $arg（支持 --force、--help）" >&2
            exit 2
            ;;
    esac
done

if [ "$(uname -s)" != "Darwin" ]; then
    echo "本安装脚本目前仅支持 macOS。" >&2
    exit 1
fi

if [ ! -f "$HERE/dist/index.js" ] || [ ! -f "$HERE/package.json" ]; then
    echo "安装包不完整：缺少 dist/index.js 或 package.json。请在解压后的 tabby-ssh-transfer 目录里执行。" >&2
    exit 1
fi

if ! command -v node >/dev/null 2>&1; then
    echo "提示：安装脚本不需要 Node，但检测到系统没有 node 命令；如仅用于本插件可忽略。" >&2
fi

if pgrep -f "Tabby.app/Contents/MacOS/Tabby" >/dev/null 2>&1; then
    if [ "$FORCE" = "1" ]; then
        echo "正在结束 Tabby 进程..."
        pkill -f "Tabby.app/Contents/MacOS/Tabby" || true
        sleep 1.5
    else
        echo "Tabby 正在运行。请先完全退出 Tabby（⌘Q），再重新运行本脚本；或使用 ./install.sh --force 让脚本结束进程。" >&2
        exit 1
    fi
fi

mkdir -p "$PLUGINS"

# Back up any older transfer plugin currently installed (for example an earlier
# tabby-*-transfer build) so rollback.sh can restore it. The old plugin name is not hard-coded.
LEGACY_DIRS=()
for d in "$PLUGINS"/tabby-*-transfer; do
    [ -d "$d" ] || continue
    if [ "$(basename "$d")" = "$NEW_NAME" ]; then
        continue
    fi
    LEGACY_DIRS+=("$d")
done

if [ "${#LEGACY_DIRS[@]}" -gt 0 ]; then
    mkdir -p "$BACKUP_ROOT"
    TS="$(date +%Y%m%d-%H%M%S)"
    for d in "${LEGACY_DIRS[@]}"; do
        base="$(basename "$d")"
        BACKUP_DIR="$BACKUP_ROOT/$base-$TS"
        if [ -e "$BACKUP_DIR" ]; then
            BACKUP_DIR="$BACKUP_DIR-$$"
        fi
        mv "$d" "$BACKUP_DIR"
        printf '%s\n' "$BACKUP_DIR" > "$BACKUP_MARK"
        echo "已备份旧插件: $BACKUP_DIR"
    done
elif [ -f "$BACKUP_MARK" ]; then
    echo "旧插件当前未安装；保留已有回退记录: $(cat "$BACKUP_MARK")"
fi

if [ -d "$PLUGINS/$NEW_NAME" ]; then
    echo "检测到已安装的新版快传插件，将覆盖升级（config.yaml 中的配置保留）。"
fi
rm -rf "$PLUGINS/$NEW_NAME"
mkdir -p "$PLUGINS/$NEW_NAME/dist"
cp "$HERE/package.json" "$PLUGINS/$NEW_NAME/package.json"
cp "$HERE/dist/index.js" "$PLUGINS/$NEW_NAME/dist/index.js"
cp "$HERE/README.md" "$PLUGINS/$NEW_NAME/README.md" 2>/dev/null || true
cp "$HERE/CHANGELOG.md" "$PLUGINS/$NEW_NAME/CHANGELOG.md" 2>/dev/null || true

# Keep a rollback script next to the Tabby data directory so it stays reachable even if
# the extracted installer folder is deleted.
if [ -f "$HERE/rollback.sh" ]; then
    cp "$HERE/rollback.sh" "$APP_SUPPORT/tabby-ssh-transfer-rollback.sh"
    chmod +x "$APP_SUPPORT/tabby-ssh-transfer-rollback.sh"
fi

if [ -d "$PLUGINS/tabby-sftp-panel" ]; then
    echo
    echo "注意：检测到 tabby-sftp-panel。它在堡垒机上自动打开 SFTP 会导致整条 SSH 会话被断开。"
    echo "      如果使用只开放 shell 的堡垒机，请在 tabby-sftp-panel 的配置里排除该主机，或卸载它。"
fi

echo
echo "已安装: $PLUGINS/$NEW_NAME"
echo "下一步：重新启动 Tabby。"
echo "首次使用请在 Tabby「设置 → SSH 快传」里确认已启用并填好目标主机，" 
echo "或直接编辑 config.yaml 的 sshTransfer.hosts。"
echo "回退到旧插件：~/Library/Application\\ Support/tabby/tabby-ssh-transfer-rollback.sh"
