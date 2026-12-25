# 家常饭 _(family-meal)_

<p align="center">
  <img src="docs/design/avatar/avatar.svg" alt="家常饭" width="128" height="128" />
</p>

[![standard-readme compliant](https://img.shields.io/badge/readme%20style-standard-brightgreen.svg)](https://github.com/RichardLitt/standard-readme)

家庭用餐微信小程序：点菜、认领做饭、写评价

[English](README.md) | 简体中文

家庭点餐微信小程序：成员按餐次点菜，厨师发布菜品、认领餐次、开饭，吃过的人评价。

```
apps/server       Fastify + Drizzle + MySQL 8.0 API，部署在微信云托管
apps/miniprogram  原生微信小程序（TypeScript，esbuild 构建到 dist/）
packages/shared   前后端共用的类型、zod schema、错误码
```

## 目录

- [安装](#安装)
- [使用](#使用)
- [应用截图](#应用截图)
- [检查](#检查)
- [发版](#发版)
- [维护者](#维护者)
- [贡献](#贡献)
- [许可证](#许可证)

## 安装

### 依赖

需要 Node.js 24+、pnpm 12（`corepack enable`）、Docker，以及微信开发者工具。

### 本地开发

```sh
pnpm install
pnpm db:up                                  # MySQL 8.0（utf8mb4 / utf8mb4_bin），监听 127.0.0.1:33069
cp apps/server/.env.example apps/server/.env  # 填入下方环境变量
pnpm --filter @family-meal/server db:migrate
pnpm --filter @family-meal/server dev       # http://127.0.0.1:3000/healthz
```

拉取 `mysql:8.0` 失败时可以先从镜像源拉取再打本地标签：

```sh
docker pull docker.m.daocloud.io/library/mysql:8.0
docker tag docker.m.daocloud.io/library/mysql:8.0 mysql:8.0
```

### 服务端环境变量

`apps/server/.env`（`dev` 和 `db:migrate` 会读取；缺任何一项服务都拒绝启动，并列出缺失的变量名）：

| 变量 | 说明 |
|---|---|
| `HOST` / `PORT` | 监听地址，默认 `0.0.0.0:3000`；本地开发在 `.env` 里写 `HOST=127.0.0.1` |
| `DATABASE_URL` | 本地为 `mysql://root:mysql@127.0.0.1:33069/family_meal`；库的字符集必须是 `utf8mb4`、排序规则 `utf8mb4_bin`，否则 `db:migrate` 拒绝执行 |
| `WECHAT_APP_ID` / `WECHAT_APP_SECRET` | 小程序后台「开发管理 → 开发设置」 |
| `WECHAT_EVENTS_TOKEN` | 可选。只在消息推送到公网地址时用于校验签名；云托管内网推送不带签名，不需要它 |
| `CLOUD_STORAGE_BUCKET` | 云托管「存储配置」里的桶名，形如 `6661-family-meal-d5gkkxec7d90fd16f-1250000000` |
| `CLOUD_STORAGE_REGION` | 同一页的地域，如 `ap-shanghai` |
| `CLOUD_STORAGE_SECRET_ID` / `CLOUD_STORAGE_SECRET_KEY` | 可选，成对提供时直接用这对密钥签名，不再调开放接口；不填则用开放接口下发的临时密钥 |
| `WECHAT_API_BASE` | 可选，默认 `https://api.weixin.qq.com`；开启「开放接口服务」后必须设为 `http://api.weixin.qq.com` |
| `WECHAT_TEMPLATE_*` | 五个订阅消息模板 ID：拒单、改时间、取消、开饭、认领 |
| `WECHAT_TEMPLATE_FIELDS` | 模板关键词到通知字段的 JSON 映射，格式和可用字段见 `.env.example`；关键词不对时服务拒绝启动 |

存储用云托管自带的对象存储（底层 COS，私有读写，桶由平台创建）。默认用开放接口 `/_/cos/getauth` 取临时密钥，过期前自动续；线上若成对配置 `CLOUD_STORAGE_SECRET_ID`/`_KEY`，则直接用该 CAM 子账号签名（当前过渡方案）。本地开发两者都没有时上传不可用，其余功能正常。

## 使用

### 小程序

```sh
pnpm --filter @family-meal/miniprogram watch   # 或 build
```

在微信开发者工具中导入 `apps/miniprogram`（项目会从 `dist/` 加载），在「详情 → 本地设置」中勾选「不校验合法域名」。要走登录，需在 `apps/miniprogram/project.private.config.json`（已被 git 忽略）里填真实 AppID，并与服务端 `WECHAT_APP_ID` 一致。开发版用 `wx.request` 请求本地服务，体验版和正式版用 `wx.cloud.callContainer` 请求云托管。

| 构建变量 | 说明 |
|---|---|
| `MP_DEV_API_BASE_URL` | 开发版请求的地址，默认 `http://127.0.0.1:3000` |
| `MP_CLOUD_ENV` | 体验版、正式版调用的云托管环境 ID，默认 `family-meal-d5gkkxec7d90fd16f` |
| `MP_CLOUD_SERVICE` | 云托管服务名，默认 `family-meal` |

生产部署见 [docs/deploy.md](docs/deploy.md)。

## 应用截图

| 首页 | 菜品库 | 菜品详情 |
| :---: | :---: | :---: |
| <img src="docs/screenshots/home.png" alt="首页" width="240" /> | <img src="docs/screenshots/dish-list.png" alt="菜品库" width="240" /> | <img src="docs/screenshots/dish-detail.png" alt="菜品详情" width="240" /> |

| 家庭餐次 | 我要点菜 | 餐次详情 |
| :---: | :---: | :---: |
| <img src="docs/screenshots/meal-list.png" alt="家庭餐次" width="240" /> | <img src="docs/screenshots/meal-order.png" alt="我要点菜" width="240" /> | <img src="docs/screenshots/meal-detail.png" alt="餐次详情" width="240" /> |

## 检查

```sh
pnpm typecheck
pnpm test     # 服务端集成测试需要 pnpm db:up；每个测试文件使用独立数据库
pnpm lint
```

`TEST_DATABASE_URL` 可覆盖测试库地址。

修改 `apps/server/src/**/schema.ts` 后运行 `pnpm --filter @family-meal/server db:generate` 生成迁移，不要手改 `apps/server/drizzle/`。

## 发版

1. 把 `apps/server`、`apps/miniprogram`、`packages/shared` 三个 `package.json` 的 `version` 改成同一个新版本号。
2. 按 [Release Notes 模板](https://githubstart.com/zh-Hans/guides/github-release-notes-template/)编写 `docs/releases/v<版本号>.md`，正文从二级标题开始；Release 标题自动写成 `<tag> — <发布日期>`。
3. 提交到 `main`，再推送 tag `v<版本号>`。[Release 工作流](.github/workflows/release.yml)会先跑检查和构建，通过后发布 GitHub Release。

在分支上手动运行该工作流只做检查。它不负责部署，服务端和小程序的部署见 [docs/deploy.md](docs/deploy.md)。

## 维护者

[@laplacesc](https://github.com/laplacesc)

## 贡献

有问题请到 [issues](https://github.com/laplacesc/family-meal/issues) 提出。欢迎提交 PR；提交前请运行 `pnpm typecheck`、`pnpm test` 和 `pnpm lint`。

## 许可证

MIT © laplacesc — 见 [LICENSE](LICENSE)。
