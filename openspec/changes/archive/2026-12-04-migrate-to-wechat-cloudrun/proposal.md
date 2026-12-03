# Proposal

## Why

生产环境是一台自维护的云主机：反向代理、TLS 证书、同机数据库、手动发布与备份都要自己维护，而实际负载只有两个家庭在饭点前后使用。迁到微信云托管可以去掉这些运维，并让容器和数据库在没人使用时休眠，按量计费。

## What Changes

- 服务端数据库从 PostgreSQL 换成云托管 MySQL 8.0（`utf8mb4`）。云托管不支持部署数据库这类有状态服务，自带数据库只有 MySQL。schema、迁移、查询和锁全部按 MySQL 重写，旧的 `drizzle/` 迁移废弃并重建基线。不迁移旧数据，新环境从空库开始。
- 服务端打包为容器镜像部署到云托管：监听 `0.0.0.0`，最小副本 0，关闭公网访问。
- 小程序请求从 `wx.request` 改为 `wx.cloud.callContainer`，不再需要服务器域名、备案和 HTTPS 证书。登录流程不变（仍用 `wx.login` 换取 Bearer token）。
- 微信消息推送改为云托管内网推送（不再带签名）。
- 去掉进程内每分钟的定时调度，改为按需唤醒：小程序启动时预热服务，并触发一次受限频、受数据库锁保护的后台任务（过期餐次、发送通知、图片重检、清理）。
- 待认领餐次的过期状态在读取时即时判断；过期通知延迟到下一次有人打开小程序时才发送。
- `docs/deploy.md` 重写。
- **BREAKING**：过期通知和图片重检不再保证"到点后一分钟内"完成，见下方 Modified Capabilities。
- **BREAKING**：现有家庭、菜品、餐次、评价和头像全部不保留，用户需重新创建家庭、重新邀请成员。COS 中原有图片不再被任何记录引用，不会再显示，也不会被清理任务删除。

## Capabilities

### New Capabilities

无。部署形态不属于系统对用户的行为，不单独成 spec。

### Modified Capabilities

- `meal-ordering`：「待认领餐次过期」——过期状态以期望开饭时间为准，在读取时即时生效；订单项失效和通知的落地可以晚于该时间，但不得早于它。
- `meal-notifications`：新增通知投递时效——通知在事件之后的下一次服务唤醒时发送，不保证即时；授权额度改按微信模板 ID 记录，共用一个模板的多个事件类型只共享一份额度，仍保持「一次授权只发一条、无授权则跳过」。
- `content-moderation`：「图片异步检测」——超过 30 分钟未得到结论的图片在下一次服务唤醒时重新提交，不再保证 30 分钟整。

## Impact

- 代码：`apps/server/src` 下 6 个 `schema.ts`、`db/`、`pagination.ts`、`meals/queries.ts`（`resolveMealTime`）、4 处 `ON CONFLICT`、15 处 `RETURNING`、行锁、`scheduler/`、`main.ts`、`config.ts`、`dishes/wechat-events.ts`；`apps/miniprogram/src/services/api.ts`、`base-url.ts`、`scripts/build.mjs`、`pages/dish/upload.ts` 附近的上传路径保持直传 COS 不变。
- 依赖：`pg` 换成 `mysql2`；新增 `Dockerfile`；`docker-compose.yml` 的 `postgres:16-alpine` 换成 `mysql:8.0`；12 个测试文件的隔离方式由 `CREATE SCHEMA` 改为每个文件一个独立数据库。
- 系统：云托管环境（服务 + MySQL）、云托管「全局设置 → 消息推送」配置、小程序基础库最低版本 2.23.0、TCR 个人版镜像仓库；COS 不变但需在小程序后台「服务器域名」白名单 uploadFile/downloadFile；公众平台新增 3 个订阅消息模板；微信接口继续用 appsecret，开放接口服务保持关闭。
- 成本（刊例价估算，非账单）：按需唤醒约 10 到 12 元/月，前 3 个月免费额度内约 0 元。
- 风险：冷启动加数据库恢复需在 `callContainer` 15 秒超时内完成，未实测；条件唯一索引、分页游标的非法值处理和 `utf8mb4` 字符集是数据正确性的关键点；老用户本地缓存的 token 和家庭 ID 会失效，见 design。
