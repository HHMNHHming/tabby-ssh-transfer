#!/usr/bin/env bash
# Build the plugin and assemble the offline zip:
#   dist-offline/tabby-ssh-transfer-<version>.zip
# The zip contains: package.json, dist/index.js, README.md, CHANGELOG.md, install.sh, rollback.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

if [ ! -d node_modules ]; then
    npm install --cache "$HERE/.npmcache" --no-audit --no-fund
fi

npm run typecheck
npm run build

VERSION="$(node -p "require('./package.json').version")"
NAME="tabby-ssh-transfer-$VERSION"
STAGE_ROOT="$HERE/dist-offline"
STAGE="$STAGE_ROOT/$NAME"
ZIP="$STAGE_ROOT/$NAME.zip"

rm -rf "$STAGE"
mkdir -p "$STAGE/dist"
cp package.json README.md CHANGELOG.md install.sh rollback.sh "$STAGE/"
cp dist/index.js "$STAGE/dist/index.js"
chmod +x "$STAGE/install.sh" "$STAGE/rollback.sh"

rm -f "$ZIP"
( cd "$STAGE_ROOT" && zip -qr "$NAME.zip" "$NAME" -x '*.DS_Store' )

echo
echo "离线安装包已生成: $ZIP"
ls -lh "$ZIP"
echo "解压后执行 ./install.sh 安装（需先退出 Tabby）。"
