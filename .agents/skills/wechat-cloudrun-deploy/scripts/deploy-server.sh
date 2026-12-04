#!/usr/bin/env bash
# 构建并推送 linux/amd64 镜像，输出 digest。
# 用法: deploy-server.sh <镜像地址> <tag>
#   镜像地址: ccr.ccs.tencentyun.com/<namespace>/<repo>
#   CCR_USER / CCR_PASS 提供时自动 docker login
set -euo pipefail

IMAGE="${1:?用法: deploy-server.sh <镜像地址> <tag>}"
TAG="${2:?缺少 tag}"
REF="${IMAGE}:${TAG}"
DOCKERFILE="${DOCKERFILE:-Dockerfile}"

if [[ -n "${CCR_USER:-}" && -n "${CCR_PASS:-}" ]]; then
  printf '%s' "$CCR_PASS" | docker login "$(cut -d/ -f1 <<<"$IMAGE")" -u "$CCR_USER" --password-stdin
fi

docker buildx build --platform linux/amd64 -f "$DOCKERFILE" -t "$REF" --load .
docker push "$REF"

digest="$(docker inspect --format '{{index .RepoDigests 0}}' "$REF" 2>/dev/null || true)"
echo
echo "image:  $REF"
echo "digest: ${digest:-<未取得，检查是否已推送>}"
echo "下一步: 控制台部署发布 → 选择该 tag → 端口 3000"
