# Design

## Context

仓库为空（无提交、无代码），本设计从零确定结构。动机与范围见 proposal.md，行为契约见 `specs/`。

硬约束：
- 终端是微信小程序：只能请求已配置的 HTTPS 服务器域名，该域名必须完成 ICP 备案；`api.weixin.qq.com` 只能由服务端调用，AppSecret 只能留在服务端。
- 后端自建：登录（`code2Session`）、`access_token`、内容安全、订阅消息、定时任务、图片存储都要自己实现，没有云开发托管。
- 当前域名未备案：开发期用开发者工具"不校验合法域名"跑通，体验版与正式版依赖备案完成。
- 用户产生的内容在对他人可见前必须过微信内容安全检测（见 `specs/content-moderation`）。

## Goals / Non-Goals

**Goals:**
- 一个 Node.js 进程 + 一个 PostgreSQL 即可运行全部后端，适合单台国内云主机部署。
- 家庭隔离在数据库层有约束兜底，不只依赖应用代码记得加过滤。
- 餐次唯一性、认领互斥由数据库保证，不靠应用层加锁。
- 微信外部接口全部藏在接口后面，测试中可替换为假实现，不需要真实 AppID 也能跑通全部测试。

**Non-Goals:**
- 水平扩展多实例（设计上不阻止，但首版不做选主与分布式锁以外的工作）。
- 后台管理端、运营统计。
- 实时推送（WebSocket）；页面通过下拉刷新和进入页面时拉取获得最新状态。
- 海外家庭的时区支持：首版所有家庭固定 `Asia/Shanghai`。

## Decisions

### D1. 仓库结构：pnpm workspace monorepo

```
apps/miniprogram   原生微信小程序 + TypeScript
apps/server        Fastify + TypeScript HTTP API 与后台任务
packages/shared    API 请求/响应类型、枚举（餐次状态、时段、订单项状态）、校验 schema
```

- 前后端共享 `packages/shared`，状态枚举只定义一次。
- 备选：Taro / uni-app 跨端框架。不选，因为只有微信一个端，原生框架少一层编译和版本兼容问题；以后要做 H5 再评估。

### D2. 后端：Fastify + Drizzle ORM + PostgreSQL 16

- Fastify：内置 JSON schema 校验与插件化的请求钩子，便于把"当前家庭"作为请求级上下文注入。
- Drizzle：类型安全的 SQL，迁移由 drizzle-kit 生成后人工审阅，可写部分唯一索引和复合外键。
- 备选：Prisma（部分唯一索引与复合外键需要绕开 schema 手写 SQL）、NestJS（对这个规模过重）。
- 请求体用 zod schema 定义在 `packages/shared`，服务端校验，小程序端复用类型。

### D3. 身份与会话

```mermaid
sequenceDiagram
    participant MP as 小程序
    participant S as server
    participant WX as 微信
    MP->>MP: wx.login() 得到 code
    MP->>S: POST /auth/login {code}
    S->>WX: code2Session(appid, secret, code)
    WX-->>S: openid, session_key
    S->>S: upsert users(openid)；生成会话令牌
    S-->>MP: {token, user}
```

- 会话令牌为 32 字节随机值，服务端只存其 SHA-256 摘要，有效期 30 天，使用时滑动续期（每天最多写一次）；过期会话由定时任务删除。
- `session_key` 不落库也不返回前端（首版不需要解密用户数据）。
- 小程序请求统一带 `Authorization: Bearer <token>`；401 时客户端自动重新登录并重放一次请求。

### D4. 家庭上下文与隔离

- 小程序在每个家庭作用域的请求头带 `X-Household-Id`。Fastify `preHandler` 查 `memberships(user_id, household_id)`：不存在则返回 404（`specs/household-membership` 的"表现为资源不存在"），存在则把 `{householdId, roles, isOwner}` 挂到请求上。
- 所有业务表带 `household_id NOT NULL`；所有数据访问函数以 `householdId` 作为第一个参数，不提供不带家庭的查询入口。
- **复合外键兜底**：被引用表建 `UNIQUE (household_id, id)`，引用方用 `(household_id, dish_id) REFERENCES dishes(household_id, id)` 等复合外键。即使应用代码拼错 ID，也无法让家庭 A 的订单项指向家庭 B 的菜。
- 备选：PostgreSQL 行级安全（RLS）。不选，因为需要每个连接设置会话变量，和连接池、迁移工具配合成本高；复合外键加统一的数据访问入口已覆盖首版风险。

### D5. 数据模型

```
users(id, openid UNIQUE, nickname, nickname_status, avatar_key, avatar_status, created_at)
sessions(token_hash PK, user_id, expires_at)
households(id, name, created_at)
memberships(household_id, user_id, is_cook, is_owner, joined_at, left_at NULL)  PK(household_id, user_id)
invites(token PK, household_id, inviter_id, expires_at)

dishes(id, household_id, author_id, listing ENUM(listed, unlisted),
       published_revision_id NULL, latest_revision_id)        UNIQUE(household_id, id)
dish_revisions(id, dish_id, name, description, ingredients JSONB, steps JSONB,
               status ENUM(pending, approved, blocked), created_at)
images(id, household_id, owner_id, object_key, check_status, trace_id, submitted_at)
dish_revision_images(revision_id, image_id, position)

meals(id, household_id, date, slot ENUM(breakfast, lunch, dinner), expected_at timestamptz,
      status ENUM(pending_claim, open, locked, served, cancelled, expired),
      initiator_id, cook_id NULL, cancel_reason NULL)          UNIQUE(household_id, id)
order_items(id, household_id, meal_id, dish_id, orderer_id, note,
            status ENUM(submitted, accepted, rejected, withdrawn, completed, void),
            reject_reason NULL)                                UNIQUE(household_id, id)
reviews(id, household_id, order_item_id UNIQUE, dish_id, author_id, rating 1..5, text)

subscription_grants(user_id, template_type, remaining)  PK(user_id, template_type)
notification_outbox(id, user_id, template_type, payload JSONB, page_path, status, attempts)
```

- **餐次唯一**：`CREATE UNIQUE INDEX ON meals(household_id, date, slot) WHERE status NOT IN ('cancelled','expired')`。发起与开放都用 `INSERT ... ON CONFLICT DO NOTHING`，冲突时读出已有餐次返回，实现"重复发起合并"。
- **认领互斥**：`UPDATE meals SET cook_id=$me, status='open' WHERE id=$id AND status='pending_claim'`，影响行数为 0 即"已被认领"。所有状态迁移都写成带前置状态条件的单条 UPDATE，不用"先读后写"。
- **订单项失效**：餐次取消或过期时，同一事务内把 `submitted/accepted` 订单项置为 `void`。`void` 不对用户单独展示为一种状态，而是随餐次状态显示。
- **菜品版本**：编辑创建新的 `dish_revisions` 行并更新 `latest_revision_id`；审核通过时更新 `published_revision_id`。对外展示与点单一律读 `published_revision_id`。spec 中的四种菜品状态由 `listing`、`published_revision_id` 和最新修订的 `status` 推导：

  | 推导结果 | 条件 |
  |---|---|
  | 已下架 | `listing = unlisted` |
  | 已上架 | `listing = listed` 且 `published_revision_id` 非空 |
  | 审核中 | 无已发布版本，且最新修订 `pending` |
  | 被拦截 | 无已发布版本，且最新修订 `blocked` |

  已上架的菜正在审核新修订时，对成员仍是已上架；对厨师额外显示"有修改审核中/被拦截"。
- 用料 `ingredients` 为 `[{name, quantity?, unit?}]`，步骤 `steps` 为 `[{text, imageId?}]`，都用 zod 校验后存 JSONB。首版不对用料做跨菜查询，JSONB 足够；以后做采购清单时再评估拆表。
- 评分聚合在读取时用 `AVG/COUNT ... GROUP BY dish_id` 计算，`reviews(dish_id)` 建索引。家庭规模的数据量下不需要冗余计数列。

### D6. 时间与时段

- 所有家庭固定时区 `Asia/Shanghai`；`date` 是该时区的日历日，`expected_at` 存 `timestamptz`。
- 时段文案统一为早饭、午饭、晚饭；默认开饭时间：早饭 07:30、午饭 12:00、晚饭 18:30。文案与默认值都是 `packages/shared` 常量（`MEAL_SLOT_LABELS`），小程序与服务端不再各自定义。
- 服务端统一校验 `expected_at` 落在 `date` 当天且晚于当前时间。

### D7. 后台任务：进程内调度器 + 咨询锁

- 一个每分钟运行的循环，执行三件事：过期待认领餐次、发送通知 outbox、重提超过 30 分钟无结论的图片检测。
- 每轮先 `pg_try_advisory_lock`，拿不到就跳过本轮，以后部署多实例也不会重复执行。
- 过期判定：`UPDATE meals SET status='expired' WHERE status='pending_claim' AND expected_at <= now() RETURNING id`，同一事务作废订单项并写通知 outbox。读取餐次时不做惰性判定，最多 1 分钟的延迟可以接受。
- 备选：系统 cron 或独立 worker 进程。不选，因为多一个部署单元，而任务都很轻。

### D8. 图片：私有桶 + 直传 + 签名读

```mermaid
sequenceDiagram
    participant MP as 小程序
    participant S as server
    participant COS as 对象存储(私有桶)
    participant WX as 微信内容安全
    MP->>S: POST /uploads {purpose}
    S-->>MP: {imageId, POST 表单策略(限 5MB, image/*)}
    MP->>COS: wx.uploadFile 表单直传
    MP->>S: POST /uploads/:id/complete
    S->>WX: media_check_async(签名 GET URL, openid, scene)
    WX-->>S: trace_id
    WX->>S: 消息推送: trace_id 结果
    S->>S: 更新 images.check_status，重算所属修订状态
    MP->>S: GET /uploads/:id 轮询（1/2/3/5 秒递增，上限 60 秒）直到 pass/blocked
```

- 桶为私有；所有读取都由服务端签发 1 小时有效的 GET URL。未通过或未检测的图片只给作者签发 URL。
- 小程序端上传前用 `wx.compressImage` 压缩，服务端策略限制 5MB 和 `image/*`。
- COS 上传域名需配置为小程序 `uploadFile` 合法域名。

### D9. 内容安全接入

- 抽象接口 `ContentChecker { checkText(openid, scene, text); submitImage(openid, url): traceId }`，生产实现调用 `msg_sec_check`（v2）和 `media_check_async`，测试用假实现。
- `access_token` 由服务端缓存，提前 5 分钟刷新；遇到 token 失效错误时强制刷新并重试一次。
- 文本检测结论为"风险"或"需要人工审核"都视为不通过；接口报错视为不通过（`specs/content-moderation` 的"检测服务不可用"）。
- 图片结果通过小程序后台"消息推送"回调到 `POST /wechat/events`，校验签名后按 `trace_id` 更新。

### D10. 通知：授权计数 + outbox

- 小程序在 `specs/meal-notifications` 规定的操作点调用 `wx.requestSubscribeMessage`，把用户接受的模板类型上报 `POST /subscriptions`，服务端对 `subscription_grants.remaining` 加 1。
- 业务状态变化的同一事务内写 `notification_outbox`；调度器发送前 `UPDATE subscription_grants SET remaining = remaining - 1 WHERE remaining > 0` 扣减，扣不到就把该 outbox 标记为跳过。
- 微信返回"用户拒收"类错误时把该类型的 `remaining` 清零；网络错误最多重试 3 次。
- 模板类型：`order_rejected`、`meal_time_changed`、`meal_cancelled`（取消和过期共用）、`meal_served`、`meal_claimed`。具体模板 ID 写在配置中。

### D11. API 风格

- REST + JSON。家庭作用域由请求头决定（D4），路径不带家庭 ID，如 `/dishes`、`/meals/:id/items`；家庭本身的管理接口为 `/households`、`/households/:id/members`。
- 错误统一返回 `{error: {code, message}}`，`code` 是 `packages/shared` 中的枚举（如 `MEAL_LOCKED`、`NOT_MEAL_COOK`、`CONTENT_REJECTED`），小程序据此显示文案。
- 状态冲突（如重复认领、锁定后加菜）返回 409。

### D12. 测试策略

- 服务端集成测试：Vitest + 真实 PostgreSQL（`docker compose` 提供；部分唯一索引与并发认领必须在真库上验证），每个测试文件独立 schema。
- 微信接口（`code2Session`、内容安全、订阅消息）与对象存储都有假实现，测试中注入。
- 小程序端：`packages/shared` 与页面逻辑中的纯函数用 Vitest 测；页面交互在开发者工具中按 tasks 列出的路径手工验证。

### D13. 界面基准：Stitch 设计稿

- `docs/design/stitch/<screen>.html` 与同名 `.png` 是小程序界面的视觉基准。页面对照：`home`→`index/index`，`invite`→`household/invite`，`dish_list`/`dish_detail`/`dish_edit`→`dish/*`，`meals`→`meal/list`，`meal_form`→`meal/form`，`meal_detail`→`meal/detail`，`order_pick`/`order_notes`→`meal/order` 的两步，`review`→`review/form`。
- 尺寸换算 1px = 2rpx。设计稿中的示例数据（人名、天数、菜名）不是需求。
- 冲突时按下面的规则裁决：行为和文案以 spec 与代码为准，设计稿随之更新；尺寸、颜色、间距、布局等纯视觉以设计稿为准，代码随之修改。
- 以代码为准、需要补进设计稿的内容：
  - 快捷备注（少辣、不要香菜、少油、多放葱）。
  - 首页的加入其他家、邀请预览、我负责的餐次、我的被拒单。
  - 评价表单的编辑态文案。
  - 餐次详情中截单与开饭按状态只出现一个：开放点单时显示截单，已锁定时显示开饭。
  - 点单卡片文案「一次选好几道菜，再按需加备注。」
- 设计稿中不采纳的部分：
  - 自绘导航栏：使用原生导航栏。
  - 菜品描述 200 字上限：保持 `DISH_DESCRIPTION_MAX = 2000`。
  - 步骤标题字段：步骤只有文字和可选图片。
  - 发起餐次页的「自动同步至微信家庭群」：此功能不存在，改为说明真实规则（同一时段只有一顿饭，无人认领时到点过期）。
- 为满足设计稿新增的接口字段：`InvitePreview.memberCount`（邀请预览中的成员人数），`HouseholdSummary.createdAt`（首页「第 N 天」）。

## Risks / Trade-offs

- [域名未备案，体验版与正式版无法访问自建服务器] → 立即启动 ICP 备案（需中国大陆服务器）；开发期用开发者工具跳过校验；备案受阻时可将同一容器部署到微信云托管，通过 `callContainer` 调用，无需改业务代码。
- [小程序主体类型可能限制 UGC 类目，导致提审不过] → 提审前核实所选类目对主体的要求；内容安全接入是任何主体都必须的，已在设计内。
- [`<image>` 组件加载 COS 签名 URL 是否受合法域名限制] → [INFERENCE] 预计不受 `downloadFile` 域名限制；在任务 1 的联调中用真机验证，若受限则把 COS 域名加入 `downloadFile` 合法域名。
- [一次性订阅授权很快耗尽，用户收不到通知] → spec 已规定通知只是补充；餐次详情页始终展示最新状态，首页突出"我负责的餐次"和"我的被拒单"。
- [图片检测回调丢失，菜品长期审核中] → 调度器对 30 分钟无结论的图片重提检测。
- [单实例部署，主机故障即停服] → 家庭工具可接受；每日 `pg_dump` 备份到对象存储，恢复流程写入部署文档。
- [固定 `Asia/Shanghai` 时区] → 海外家庭的时段与默认时间会偏；`households` 预留 `timezone` 列（默认 `Asia/Shanghai`），首版不开放修改。

## Migration Plan

全新系统，无数据迁移。上线步骤：
1. 中国大陆云主机部署 PostgreSQL、Node 服务、nginx（TLS 证书），完成 ICP 备案。
2. 小程序后台配置 request/uploadFile 合法域名、消息推送 URL、订阅消息模板。
3. 运行数据库迁移，启动服务，上传体验版给家人试用。
回滚：服务与迁移按版本发布；迁移均为新增表与索引，回滚即部署上一版本镜像。

## Open Questions

- 小程序注册主体（个人或企业）与类目：影响能否提审，不影响本设计与任务拆分。
- 订阅消息具体模板的选用与字段映射：需在小程序后台申请后确定，代码中以配置项承载。
