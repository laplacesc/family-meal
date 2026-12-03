# Tasks

## 1. 本地 MySQL 与驱动

- [x] 1.1 `docker-compose.yml` 的 `db` 服务换成 `mysql:8.0`，库级 `utf8mb4` / `utf8mb4_bin`；`pnpm db:up` 后 `SELECT @@character_set_database, @@collation_database` 返回 `utf8mb4` / `utf8mb4_bin`
- [x] 1.2 `apps/server` 依赖 `pg`、`@types/pg` 换成 `mysql2`；`db/client.ts` 改为 `drizzle-orm/mysql2`，连接时设置 `time_zone='+00:00'`、`READ COMMITTED`，驱动设 `timezone: 'Z'`；`config.ts` 的 `DATABASE_URL` 改为接受 `mysql://` 协议，并更新 `test/config.test.ts`；`pnpm --filter @family-meal/server typecheck` 通过
- [x] 1.3 `db/client.ts` 建立连接时，遇到数据库 resuming 错误或连接被拒，按 0.5/1/2/4 秒退避重试，总时长不超过 10 秒，已发出的 SQL 不重试（design D12）；加一个单元测试，模拟前两次建连失败、第三次成功
- [x] 1.4 测试夹具 `test/fixtures/database.ts`、`test/database.test.ts` 由 `CREATE SCHEMA` 加 `search_path` 改为每个测试文件建一个独立数据库，结束时删除；`TEST_DATABASE_URL` 的默认值改为 MySQL 地址

## 2. Schema 与迁移基线

- [x] 2.1 6 个 `schema.ts` 改用 `mysql-core`：`uuid` 改 `char(36)` 并用 `$defaultFn(randomUUID)`；`pgEnum` 改为内联 `mysqlEnum`；`jsonb` 改 `json`；`timestamp` 改 `datetime(3)`；需要建唯一索引或普通索引的 `text` 列改 `varchar`；4 个 `CHECK` 保留（design D2、D4）；typecheck 通过
- [x] 2.2 `meals_active_per_slot`、`memberships_one_owner` 改为"虚拟生成列加唯一索引"；只为查询加的条件索引改为普通组合索引（design D3）；新增测试：直接插入两条有效餐次、两个所有者，均报 1062 重复键错误
- [x] 2.3 删除 `drizzle/` 下的 PostgreSQL 迁移和 `scripts/unqualify-public.mjs`，`drizzle.config.ts` 改成 mysql 方言，用 `db:generate` 生成新基线；`db/migrate-cli.ts` 改用 mysql2 的 migrator，执行前检查数据库字符集和排序规则，不是 `utf8mb4`/`utf8mb4_bin` 就拒绝；对空库执行 `db:migrate` 成功，对字符集不对的库执行失败，并给出明确提示
- [x] 2.4 README 里关于本地数据库、`db:generate` 的说明同步改为 MySQL；验证 README 里的命令能照原样跑通

## 3. 查询方言改造

- [x] 3.1 4 处 `onConflict*` 按 design D4 改写：`users.openid` 的 upsert、带条件的发起餐次、订阅授权累加、评价去重；`households`、`meals`、`notifications`、`reviews` 相关测试通过
- [x] 3.2 去掉或改写 15 处 `.returning()`：新建行用预先生成的 id，更新后需要新值的地方在同一事务里重新查；8 个相关文件的测试通过
- [x] 3.3 `for('no key update')` 改成 `for('update')`；保留 `share` 和 `skipLocked`；并发认领、并发撤回的现有测试在 MySQL 上通过
- [x] 3.4 `meals/queries.ts` 的 `resolveMealTime` 改用 `Intl` 在应用层换算，并保留"本地时间必须真实存在"的校验（design D5）；单元测试覆盖 `Asia/Shanghai` 正常时间、跨日边界，以及一个有夏令时的时区里不存在的本地时间
- [x] 3.5 `pagination.ts` 改为在应用层校验游标格式，`cast` 的类型改成 MySQL 类型，负无穷改用哨兵值；`withCursor` 不再依赖 PostgreSQL 错误码（design D6）；测试：格式错误或类型不符的游标返回 422，按评分和最近点单时间排序的分页结果与改造前一致
- [x] 3.6 菜名搜索的 `ilike` 改为 `lower(name) LIKE lower(?)`，保留通配符转义；测试搜索不区分大小写，`%`、`_` 按字面匹配
- [x] 3.7 `pnpm --filter @family-meal/server test` 在 MySQL 上全部通过
- [x] 3.8 `subscription_grants` 主键改为 `(user_id, template_id)`，订阅与扣额度都按微信模板 ID 记账，共用一个模板的多个事件类型只记一份额度；迁移 `0001_shared_template_grants` 重建表；测试覆盖共享模板只记 1 份、cancel 发出后 serve/claim 跳过

## 4. 读取时即时过期

- [x] 4.1 定义统一的 `effectivelyExpired` 条件；`/meals` 的 upcoming 和 history 分组、`/meals/home`、餐次详情、`hasActiveMeals` 都要使用它，返回给客户端时，待认领且已过开饭时间的餐次 `status` 为 `expired`（design D8）；测试：不调用 `expirePendingMeals`，只让时间越过开饭时间，逐个检查这些接口的返回
- [x] 4.2 认领、点单、发起餐次在过期后的行为对照 spec 场景「到点后不能认领」「过期后重新发起」补测试并通过

## 5. 按需唤醒

- [x] 5.1 新增 `job_runs` 表，记录每个任务上次执行的时间；`scheduler/index.ts` 去掉 `setInterval`、`start`、`stop`，改为一次性执行 `runTick(now)`：先用 `GET_LOCK('family-meal:tick', 0)` 加锁，再按 `job_runs` 判断各任务是否到期；`scheduler.test.ts` 改写并通过，包括两个连接并发执行时只有一个能拿到锁
- [x] 5.2 新增 `POST /internal/tick`：需要登录且带 `x-wx-source` 请求头；距离上次成功执行不足 5 分钟直接返回；响应不等待任务完成；测试覆盖缺少请求头时返回 403、限频生效，以及正常执行时过期餐次被落地并写入通知
- [x] 5.3 新增 `GET /healthz?db=1`，执行一次 `SELECT 1` 后返回；测试：数据库不可用时返回 503
- [x] 5.4 由用户操作产生的通知，在事务提交、响应发出之后立即尝试发送这批 outbox；发送失败的留在 pending 状态，等 tick 重试（spec `meal-notifications`「通知投递时效」）；测试：拒单后不调用 tick，sender 也收到一次调用；sender 抛出可重试错误时，消息仍为 pending，授权不会被重复扣减
- [x] 5.5 `main.ts` 去掉 scheduler 的启动和关闭，接入 tick 与 healthz 路由；`HOST` 默认值改为 `0.0.0.0`；`pnpm --filter @family-meal/server test` 和 typecheck 通过

## 6. 消息推送

- [x] 6.1 `dishes/wechat-events.ts`：带 `x-wx-source` 请求头的 POST 跳过签名校验；`{"action":"CheckContainerPath"}` 返回 200 和 `success`；没有该请求头时仍按 `WECHAT_EVENTS_TOKEN` 验签；`WECHAT_EVENTS_TOKEN` 改为可选，同步更新 `config.ts` 和 `.env.example`（design D10）；测试覆盖这三条路径
- [x] 6.2 在云托管「设置 → 全局设置 → 消息推送」添加推送：APPID 选 `wxcde85a03c13c5795`，环境 `family-meal-d5gkkxec7d90fd16f`，服务 `family-meal`，Path `/wechat/events`，数据格式 JSON，管理员扫码后生效；用一次真实上传确认图片在几秒内变成 `pass`

## 7. 小程序

- [x] 7.1 `services/api.ts` 的传输层改为可注入 `wx.cloud.callContainer`（带 `config.env` 和 `X-WX-SERVICE`）；callContainer 的 `errCode` 映射为 `NetworkError`；登录、401 重新登录逻辑不变（design D9）；现有 `api` 测试用假的 callContainer 跑通，并新增 102002 超时映射的测试
- [x] 7.2 `scripts/build.mjs` 和 `services/base-url.ts`：`MP_API_BASE_URL` 换成 `MP_CLOUD_ENV`、`MP_CLOUD_SERVICE`；开发版仍可通过 `MP_DEV_API_BASE_URL` 走 `wx.request`；体验版和正式版缺少云环境配置时，构建直接失败；`base-url` 测试更新并通过
- [x] 7.3 `app.ts` 在 `onLaunch` 中执行 `wx.cloud.init()`，然后调用 `/healthz?db=1` 预热，失败重试一次，再发起 `/internal/tick` 且不等待结果；在开发者工具里连真实云托管环境，冷启动后首屏能正常加载
- [x] 7.4 README 的小程序构建变量表格同步更新；`pnpm --filter @family-meal/miniprogram typecheck`、`test`、`build` 通过

## 8. 镜像与部署文档

- [x] 8.1 仓库根目录 `Dockerfile`（pnpm workspace 上下文，两阶段构建）加 `.dockerignore`；容器监听 `PORT=3000`（非 root 绑 80 会 `EACCES`）；本地 `docker buildx build --platform linux/amd64` 后连本地 MySQL 跑容器，`curl localhost:3000/healthz/db` 返回 200
- [x] 8.3 重写 `docs/deploy.md`：云托管环境与 MySQL 开通（字符集、排序规则）、环境变量、镜像推送、发布前执行 `db:migrate`、消息推送配置、基础库最低版本、DBS 备份、回滚步骤（按 design 的 Migration Plan：发回旧版小程序并重启旧云主机，新版期间数据不带回）；删除旧主机的反向代理、证书、进程管理和 cron 相关章节；照文档能在一个新环境部署成功
- [x] 8.4 TCR 个人版开通后 `docker login`（用户名为 UIN，密码 8–16 位），把镜像推到 `ccr.ccs.tencentyun.com/tcb-100055857223-mnfv/ca-cnewgjvj_family-meal:<tag>`，控制台「从镜像仓库拉取镜像」能列出 tag
- [x] 8.5 在公众平台创建 3 个订阅消息模板，把模板 ID 和 `WECHAT_TEMPLATE_FIELDS` 写进云托管环境变量；`wxaapi/newtmpl/gettemplate` 返回的关键字与映射一致，发送测试返回 `errcode 0`
- [x] 8.6 小程序后台「服务器域名」的 uploadFile、downloadFile 填 `https://<bucket>.cos.<region>.myqcloud.com`，体验版头像上传不再报 `url not in domain list`
- [x] 8.7 `docs/deploy.md` 与 design D11 对齐：容器端口 3000（不是 80）、TCR 重置登录密码（8–16 位）、开放接口服务必须保持关闭、小程序后台 uploadFile/downloadFile 白名单、订阅消息按 3 个模板填写而不是每个事件一个

## 9. 上线与集成验证

- [ ] 9.1 按 design 的 Migration Plan 第 1 到 3 步在云托管部署；实测冷启动加数据库恢复的耗时，记录在 `docs/deploy.md`；如果稳定超过 10 秒，按 design 的 Risks 处理
- [ ] 9.2 按 Migration Plan 第 4、5 步发布新版并在体验版验证登录、创建家庭、邀请成员、发布菜品、发起和认领餐次、拒单通知、图片检测推送，以及无人使用 30 分钟后再打开小程序时过期餐次的通知能补发；另用保留了旧 token 和旧家庭 ID 缓存的体验版确认能自动重新登录并进入创建或加入家庭界面

## Workflow follow-up

- 实现与上线验证完成后归档本变更，并把三个 spec 的增量同步到主 spec。
