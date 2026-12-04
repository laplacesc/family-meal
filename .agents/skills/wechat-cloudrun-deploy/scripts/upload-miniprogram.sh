#!/usr/bin/env bash
# 构建并上传小程序代码。
# 用法: upload-miniprogram.sh <小程序目录> <版本号> "<备注>"
#   WX_CLI  开发者工具 CLI 路径（默认 macOS 安装路径）
#   SKIP_BUILD=1 跳过构建
set -euo pipefail

PROJ="${1:?用法: upload-miniprogram.sh <小程序目录> <版本号> \"<备注>\"}"
VERSION="${2:?缺少版本号}"
DESC="${3:-deploy}"

CLI="${WX_CLI:-/Applications/wechatwebdevtools.app/Contents/MacOS/cli}"
if [[ ! -x "$CLI" ]]; then
  echo "找不到开发者工具 CLI: $CLI（用 WX_CLI 指定路径）" >&2
  exit 1
fi

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  ( cd "$PROJ" && pnpm build )
fi

echo "== 产物抽查 =="
if [[ -f "$PROJ/dist/app.js" ]]; then
  grep -qE 'cloud://|family-meal-|env: *"|env:"' "$PROJ/dist/app.js" 2>/dev/null \
    && echo "dist/app.js 含云环境标识" \
    || echo "提示: dist/app.js 未见云环境标识，确认 define 注入生效"
fi

"$CLI" upload --project "$PROJ" -v "$VERSION" -d "$DESC"

echo
echo "上传完成: v$VERSION"
echo "下一步: 小程序后台 → 版本管理 → 选为体验版 → 加体验成员"
