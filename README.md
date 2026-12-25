# Family Meal _(family-meal)_

<p align="center">
  <img src="docs/design/avatar/avatar.svg" alt="Family Meal" width="128" height="128" />
</p>

[![standard-readme compliant](https://img.shields.io/badge/readme%20style-standard-brightgreen.svg)](https://github.com/RichardLitt/standard-readme)

WeChat mini program for family meals: order dishes, claim the cooking and leave reviews

English | [简体中文](README.zh.md)

A WeChat mini program for family meal ordering: members order dishes per meal, the cook publishes dishes, claims meals and serves them, and those who ate leave reviews.

```
apps/server       Fastify + Drizzle + MySQL 8.0 API, deployed on WeChat Cloud Run
apps/miniprogram  Native WeChat mini program (TypeScript, built to dist/ with esbuild)
packages/shared   Types, zod schemas and error codes shared by frontend and backend
```

## Table of Contents

- [Install](#install)
- [Usage](#usage)
- [Screenshots](#screenshots)
- [Checks](#checks)
- [Releasing](#releasing)
- [Maintainers](#maintainers)
- [Contributing](#contributing)
- [License](#license)

## Install

### Dependencies

Requires Node.js 24+, pnpm 12 (`corepack enable`), Docker, and WeChat DevTools.

### Local development

```sh
pnpm install
pnpm db:up                                  # MySQL 8.0 (utf8mb4 / utf8mb4_bin), listening on 127.0.0.1:33069
cp apps/server/.env.example apps/server/.env  # Fill in the environment variables below
pnpm --filter @family-meal/server db:migrate
pnpm --filter @family-meal/server dev       # http://127.0.0.1:3000/healthz
```

If pulling `mysql:8.0` fails, you can pull it from a mirror first and then tag it locally:

```sh
docker pull docker.m.daocloud.io/library/mysql:8.0
docker tag docker.m.daocloud.io/library/mysql:8.0 mysql:8.0
```

### Server environment variables

`apps/server/.env` (read by `dev` and `db:migrate`; if any entry is missing the service refuses to start and lists the missing variable names):

| Variable | Description |
|---|---|
| `HOST` / `PORT` | Listen address, default `0.0.0.0:3000`; for local development put `HOST=127.0.0.1` in `.env` |
| `DATABASE_URL` | Locally `mysql://root:mysql@127.0.0.1:33069/family_meal`; the database character set must be `utf8mb4` and the collation `utf8mb4_bin`, otherwise `db:migrate` refuses to run |
| `WECHAT_APP_ID` / `WECHAT_APP_SECRET` | Mini program admin console, "Development Management → Development Settings" (开发管理 → 开发设置) |
| `WECHAT_EVENTS_TOKEN` | Optional. Used only to verify signatures when messages are pushed to a public address; Cloud Run internal-network pushes are unsigned and do not need it |
| `CLOUD_STORAGE_BUCKET` | Bucket name from the Cloud Run "Storage Configuration" (存储配置) page, of the form `6661-family-meal-d5gkkxec7d90fd16f-1250000000` |
| `CLOUD_STORAGE_REGION` | Region from the same page, such as `ap-shanghai` |
| `CLOUD_STORAGE_SECRET_ID` / `CLOUD_STORAGE_SECRET_KEY` | Optional; when provided as a pair, this key is used to sign directly and the open API is no longer called; if omitted, temporary credentials issued by the open API are used |
| `WECHAT_API_BASE` | Optional, default `https://api.weixin.qq.com`; must be set to `http://api.weixin.qq.com` once the "Open API Service" (开放接口服务) is enabled |
| `WECHAT_TEMPLATE_*` | Five subscription message template IDs: order rejected, time changed, cancelled, meal served, claimed |
| `WECHAT_TEMPLATE_FIELDS` | JSON mapping from template keywords to notification fields; see `.env.example` for the format and available fields; the service refuses to start if the keywords are wrong |

Storage uses the object storage built into Cloud Run (backed by COS, private read/write, bucket created by the platform). By default the open API `/_/cos/getauth` is used to obtain temporary credentials, renewed automatically before expiry; if `CLOUD_STORAGE_SECRET_ID`/`_KEY` are configured as a pair in production, that CAM sub-account signs directly (the current transitional solution). In local development, uploads are unavailable when neither is present; all other features work normally.

## Usage

### Mini program

```sh
pnpm --filter @family-meal/miniprogram watch   # or build
```

Import `apps/miniprogram` into WeChat DevTools (the project loads from `dist/`), and under "Details → Local Settings" (详情 → 本地设置) check "Do not verify valid domain names" (不校验合法域名). To use login, fill in a real AppID in `apps/miniprogram/project.private.config.json` (ignored by git), matching the server's `WECHAT_APP_ID`. The development version calls the local server with `wx.request`; the trial and release versions call Cloud Run with `wx.cloud.callContainer`.

| Build variable | Description |
|---|---|
| `MP_DEV_API_BASE_URL` | Address the development version calls, default `http://127.0.0.1:3000` |
| `MP_CLOUD_ENV` | Cloud Run environment ID called by the trial and release versions, default `family-meal-d5gkkxec7d90fd16f` |
| `MP_CLOUD_SERVICE` | Cloud Run service name, default `family-meal` |

For production deployment, see [docs/deploy.md](docs/deploy.md).

## Screenshots

| Home (首页) | Dish library (菜品库) | Dish details (菜品详情) |
| :---: | :---: | :---: |
| <img src="docs/screenshots/home.png" alt="Home" width="240" /> | <img src="docs/screenshots/dish-list.png" alt="Dish library" width="240" /> | <img src="docs/screenshots/dish-detail.png" alt="Dish details" width="240" /> |

| Family meals (家庭餐次) | Order dishes (我要点菜) | Meal details (餐次详情) |
| :---: | :---: | :---: |
| <img src="docs/screenshots/meal-list.png" alt="Family meals" width="240" /> | <img src="docs/screenshots/meal-order.png" alt="Order dishes" width="240" /> | <img src="docs/screenshots/meal-detail.png" alt="Meal details" width="240" /> |

## Checks

```sh
pnpm typecheck
pnpm test     # Server integration tests require pnpm db:up; each test file uses its own database
pnpm lint
```

`TEST_DATABASE_URL` overrides the test database address.

After modifying `apps/server/src/**/schema.ts`, run `pnpm --filter @family-meal/server db:generate` to generate a migration; do not edit `apps/server/drizzle/` by hand.

## Releasing

1. Set the same `version` in the `package.json` of `apps/server`, `apps/miniprogram` and `packages/shared`.
2. Write `docs/releases/v<version>.md` following the [release notes template](https://githubstart.com/zh-Hans/guides/github-release-notes-template/); the release title is `<tag> — <publish date>`, so start the file with a `##` section.
3. Commit to `main`, then push the tag `v<version>`. The [Release workflow](.github/workflows/release.yml) runs the checks and builds, then publishes the GitHub Release.

Running the workflow manually on a branch only runs the checks. It does not deploy: see [docs/deploy.md](docs/deploy.md) for the server and mini program.

## Maintainers

[@laplacesc](https://github.com/laplacesc)

## Contributing

Questions are welcome in the [issues](https://github.com/laplacesc/family-meal/issues). Pull requests are accepted; please run `pnpm typecheck`, `pnpm test` and `pnpm lint` before submitting.

## License

MIT © laplacesc — see [LICENSE](LICENSE).
