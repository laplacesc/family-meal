# WeChat Cloud Run image for the API (apps/server). The pipeline builds it from the repository root, which it needs
# for the pnpm workspace; locally: `docker build -t family-meal-server .`
# Serves on $PORT (3000). `node dist/migrate-cli.js` with DATABASE_URL set applies drizzle/ migrations; run them before
# releasing a version, never at container start (design D11).

FROM node:24-slim AS build
# The cloud build runs in mainland China: fetch pnpm and packages from Tencent's npm mirror.
ENV COREPACK_NPM_REGISTRY=https://mirrors.tencent.com/npm/ \
    npm_config_registry=https://mirrors.tencent.com/npm/
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile --filter @family-meal/server...
COPY packages/shared packages/shared
COPY apps/server apps/server
RUN pnpm --filter @family-meal/server build \
  && pnpm --filter @family-meal/server deploy --prod --legacy /out \
  && cp -r apps/server/dist apps/server/drizzle /out/

FROM node:24-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 TZ=UTC NODE_EXTRA_CA_CERTS=/app/cert/certificate.crt
WORKDIR /app
COPY --from=build /out/node_modules node_modules
COPY --from=build /out/package.json package.json
COPY --from=build /out/dist dist
COPY --from=build /out/drizzle drizzle
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
