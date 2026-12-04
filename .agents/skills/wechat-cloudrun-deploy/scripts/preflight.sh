#!/usr/bin/env bash
# 部署前清点：工具链、Dockerfile、端口、小程序配置。
# 用法: preflight.sh [项目根目录]   （默认当前目录）
set -euo pipefail

ROOT="${1:-.}"
cd "$ROOT"

fail=0
ok()   { printf '  \033[32mok\033[0m    %s\n' "$1"; }
warn() { printf '  \033[33mwarn\033[0m  %s\n' "$1"; }
bad()  { printf '  \033[31mFAIL\033[0m  %s\n' "$1"; fail=$((fail + 1)); }

echo "== 工具链 =="
for cmd in docker node pnpm git; do
  if command -v "$cmd" >/dev/null 2>&1; then ok "$cmd: $($cmd --version 2>/dev/null | head -1)"
  else bad "缺少 $cmd"; fi
done
if docker buildx version >/dev/null 2>&1; then ok "docker buildx 可用"; else warn "docker buildx 不可用，无法交叉构建 linux/amd64"; fi

echo "== 服务端 =="
if [[ -f Dockerfile ]]; then ok "Dockerfile 在仓库根目录"; else bad "根目录没有 Dockerfile"; fi
if [[ -f Dockerfile ]] && grep -qE '\bEXPOSE[[:space:]]+80\b|\bPORT=80\b' Dockerfile; then
  warn "Dockerfile 仍暴露 80：容器非 root 会 EACCES，改为 3000"
fi
if [[ -f docker-compose.yml || -f compose.yml ]]; then ok "检测到 compose 文件"; fi
grep -rqs --include='*.ts' --include='*.js' '0\.0\.0\.0' apps/server/src 2>/dev/null \
  && ok "服务默认绑定 0.0.0.0" || warn "未在 apps/server/src 找到 0.0.0.0，确认监听地址"

echo "== 小程序 =="
MP_CFG="$(find . -maxdepth 3 -name project.config.json -not -path '*/node_modules/*' | head -1 || true)"
if [[ -z "$MP_CFG" ]]; then
  warn "未找到 project.config.json"
else
  appid="$(sed -n 's/.*"appid"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$MP_CFG" | head -1)"
  if [[ -n "$appid" && "$appid" != "touristappid" ]]; then ok "appid: $appid"; else bad "appid 未配置或为 touristappid"; fi
  root="$(sed -n 's/.*"miniprogramRoot"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$MP_CFG" | head -1)"
  [[ -n "$root" ]] && ok "miniprogramRoot: $root" || warn "未设置 miniprogramRoot（确认上传的是构建产物）"
fi
if grep -rqs 'family-meal-\|your-env-id\|TODO_ENV' apps/miniprogram/scripts 2>/dev/null; then
  warn "构建脚本里可能有写死的环境 ID，核对是否为目标环境"
fi

echo "== 环境变量 =="
if [[ -f .env || -f apps/server/.env ]]; then warn "存在 .env：确认它不会被打进镜像或提交"; fi
grep -rqs 'COS_SECRET_KEY\|WECHAT_APP_SECRET' .env apps/server/.env 2>/dev/null \
  && warn "本地 .env 含密钥，提交前检查 .gitignore"

echo
if [[ "$fail" -gt 0 ]]; then
  echo "预检失败：$fail 项必须修复"
  exit 1
fi
echo "预检通过"
