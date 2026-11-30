# 家常饭

家庭点餐微信小程序：成员按餐次点菜，厨师发布菜品、认领餐次、开饭，吃过的人评价。

```
apps/server       Fastify + Drizzle + PostgreSQL 16 API
apps/miniprogram  原生微信小程序（TypeScript，esbuild 构建到 dist/）
packages/shared   前后端共用的类型、zod schema、错误码
```

## 本地开发

需要 Node.js 24+、pnpm 12（`corepack enable`）、Docker，以及微信开发者工具。

```sh
pnpm install
pnpm db:up                                  # PostgreSQL 16，监听 127.0.0.1:54329
cp apps/server/.env.example apps/server/.env  # 填入下方环境变量
pnpm --filter @family-meal/server db:migrate
pnpm --filter @family-meal/server dev       # http://127.0.0.1:3000/healthz
```

拉取 `postgres:16-alpine` 失败时可以先从镜像源拉取再打本地标签：

```sh
docker pull docker.m.daocloud.io/library/postgres:16-alpine
docker tag docker.m.daocloud.io/library/postgres:16-alpine postgres:16-alpine
```

### 服务端环境变量

`apps/server/.env`（`dev` 和 `db:migrate` 会读取；缺任何一项服务都拒绝启动，并列出缺失的变量名）：

| 变量 | 说明 |
|---|---|
| `HOST` / `PORT` | 监听地址，默认 `127.0.0.1:3000` |
| `DATABASE_URL` | 本地为 `postgres://postgres:postgres@127.0.0.1:54329/family_meal` |
| `WECHAT_APP_ID` / `WECHAT_APP_SECRET` | 小程序后台「开发管理 → 开发设置」 |
| `WECHAT_EVENTS_TOKEN` | 消息推送配置里的 Token，用于校验 `POST /wechat/events` 的签名 |
| `COS_BUCKET` | 私有桶名，带 APPID 后缀，如 `family-meal-1250000000` |
| `COS_REGION` | 如 `ap-shanghai` |
| `COS_SECRET_ID` / `COS_SECRET_KEY` | 只需 `cos:PostObject`、`cos:GetObject` 与 `cos:DeleteObject`（清理未使用图片）权限的子账号密钥 |
| `WECHAT_TEMPLATE_*` | 五个订阅消息模板 ID：拒单、改时间、取消、开饭、认领 |
| `WECHAT_TEMPLATE_FIELDS` | 模板关键词到通知字段的 JSON 映射，格式和可用字段见 `.env.example`；关键词不对时服务拒绝启动 |

COS 桶须为私有读写、**不开启版本控制**，并开启「阻止公共访问」：上传表单带 `x-cos-forbid-overwrite`，版本控制下该字段无效，审核通过的图片就可能被覆盖。

### 小程序

```sh
pnpm --filter @family-meal/miniprogram watch   # 或 build
```

在微信开发者工具中导入 `apps/miniprogram`（项目会从 `dist/` 加载），在「详情 → 本地设置」中勾选「不校验合法域名」。要走登录，需在 `apps/miniprogram/project.private.config.json`（已被 git 忽略）里填真实 AppID，并与服务端 `WECHAT_APP_ID` 一致。

| 构建变量 | 说明 |
|---|---|
| `MP_DEV_API_BASE_URL` | 开发版请求的地址，默认 `http://127.0.0.1:3000` |
| `MP_API_BASE_URL` | 体验版、正式版请求的 HTTPS 域名；未设置或无效时这两个版本的请求直接失败，不会回退到开发地址 |

## 检查

```sh
pnpm typecheck
pnpm test     # 服务端集成测试需要 pnpm db:up；每个测试文件使用独立 schema
pnpm lint
```

`TEST_DATABASE_URL` 可覆盖测试库地址。

修改 `apps/server/src/**/schema.ts` 后运行 `pnpm --filter @family-meal/server db:generate` 生成迁移，不要手改 `apps/server/drizzle/`。

生产部署见 [docs/deploy.md](docs/deploy.md)。
