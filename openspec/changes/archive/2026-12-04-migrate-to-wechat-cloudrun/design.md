# Design

## Context

动机见 proposal.md - Why。影响方案的约束：

- 云托管只承载无状态 HTTP 容器：单端口、不支持 Docker Compose、不能在容器里跑数据库。最小副本为 0 时，30 分钟没有请求就缩容到 0；进程内的定时器跟着停，而且不算请求。
- 云托管自带数据库只有 MySQL 5.7/8.0，按 CCU·小时计费，10 分钟没有连接就暂停。恢复期间连接会报 `CynosDB serverless instance is resuming`，默认字符集是 `utf8`（3 字节），没有内置备份。
- `wx.cloud.callContainer` 的超时上限是 15 秒，请求体最大 100 KiB，只支持 GET、POST、PUT、DELETE 四种方法。小程序基础库最低要求 2.23.0。
- 云托管的消息推送走内网，不带 `signature`。开启公网访问时，靠 `x-wx-source` 请求头识别微信推送；配置时会先发一个 `{"action":"CheckContainerPath"}`，要求返回 200。
- 现有服务端大量使用 PostgreSQL 写法：2 个带条件的唯一索引、4 处 `ON CONFLICT`、15 处 `RETURNING`、`AT TIME ZONE`、游标里的 `::timestamptz`/`::uuid`、`for('no key update')`、`pg_try_advisory_lock`，以及 43 个 `uuid` 列、9 个 `pgEnum`、3 个 `jsonb`、4 个 `CHECK`。
- 生产库只有约 9 MB，2 个家庭、7 个餐次。

## Goals / Non-Goals

**Goals:**

- 业务规则在 MySQL 上保持不变：餐次唯一、家庭只有一个所有者、并发认领只有一人成功、游标分页、授权额度。
- 没人使用时，容器和数据库都能休眠。
- 冷启动对用户的影响控制在首屏一次加载内，不出现超时失败。

**Non-Goals:**

- 不改成用请求头里的 `X-WX-OPENID` 认证，`wx.login` 换 Bearer token 和 sessions 表保持不变。这会改到 `household-membership` 的需求，另开变更处理。
- 不启用开放接口服务，不改 `providers/wechat.ts` 获取 access_token 的方式。
- 不迁移 COS，图片仍由小程序直传私有桶。
- 不迁移 PostgreSQL 里的数据，不保留旧账号和旧家庭：新环境从空库开始。

## Decisions

### D1 数据库：云托管 MySQL 8.0，字符集 utf8mb4，排序规则 utf8mb4_bin，隔离级别 READ COMMITTED

- **选 8.0：** 4 个 `CHECK` 约束只有 8.0.16 以上才真正执行，5.7 会解析后静默忽略；`SKIP LOCKED` 也需要 8.0。
- **字符集改 `utf8mb4`：** 开通后在控制台把 `character_set_server` 改掉。默认的 `utf8` 存不了 emoji，昵称或菜名里带 emoji 就会写入失败。
- **排序规则选 `utf8mb4_bin`：** PostgreSQL 现在是按字节比较，区分大小写和重音。8.0 默认的 `utf8mb4_0900_ai_ci` 会让 `openid`、`object_key` 这类唯一列按不区分大小写比较，`dish_categories(household_id, name)` 也会把 "Abc" 和 "abc" 当成重名，等于偷偷改了现有行为。菜名搜索原来用 `ilike`，改为 `lower(name) LIKE lower(?)`，保持不区分大小写。
- **隔离级别 READ COMMITTED：** 连接建立时设置，和 PostgreSQL 默认一致。MySQL 默认的可重复读会加间隙锁，并发写入时更容易死锁。3 处显式的只读可重复读事务保留原样。
- **备选：** 在同一个 VPC 里买腾讯云 PostgreSQL，代码不用改，但有一笔固定月费，和按需休眠的目标冲突；把 PostgreSQL 留在原 CVM 上，等于没有下线主机。两者都已否决。

### D2 主键：应用生成 UUID，存 `char(36)`

- 原来的 43 个 `uuid` 列改成 `char(36)`，用 `utf8mb4_bin`，插入时由应用 `crypto.randomUUID()` 生成，用 drizzle 的 `$defaultFn` 实现。
- 这样写入前就知道主键，15 处 `RETURNING` 里大部分可以去掉，现有的 UUID 格式校验（`z.uuid()`）和游标格式也都不用变。
- **备选：** 用 `binary(16)` 更省空间，但游标和日志都得做编码转换，这个数据量不值得。

### D3 带条件的唯一索引：用生成列加普通唯一索引

- MySQL 没有带条件的索引，但唯一索引里多个 NULL 不算冲突。所以加一个虚拟生成列：条件成立时取某个确定值，否则取 NULL，再在它上面建唯一索引。
  - `meals_active_per_slot`：`active_slot = IF(status NOT IN ('cancelled','expired'), 1, NULL)`，唯一索引建在 `(household_id, date, slot, active_slot)` 上。
  - `memberships_one_owner`：`owner_flag = IF(is_owner AND left_at IS NULL, 1, NULL)`，唯一索引建在 `(household_id, owner_flag)` 上。
- 只是为了查询加的条件索引，如 `images_checking_by_submitted_at`、`notification_outbox_pending`，直接改成普通的组合索引。数据量很小，不用为它们加生成列。
- **备选：** 用触发器检查，或在应用里先加锁再检查。触发器难测试；应用层检查一旦漏掉某条路径就破坏约束。数据库层的约束更可靠。

### D4 写法替换

| PostgreSQL | MySQL |
|---|---|
| `onConflictDoUpdate` | `onDuplicateKeyUpdate`。`users.openid` 的 upsert 改为先插入，冲突后再查出 id |
| `onConflictDoNothing`，带 `where` | 正常插入，捕获错误号 1062（重复键）后按"已存在"处理。不用 `INSERT IGNORE`，因为它会把外键错误和截断错误也降级成警告 |
| `.returning()` | 新建行用 D2 预先生成的 id；更新后需要新值的地方，改为在同一事务里重新查一次 |
| `for('no key update')` | 改成 `for('update')`，锁得更重，在这个数据量下可以接受 |
| `pg_try_advisory_lock` | 改用 `GET_LOCK(name, 0)` 和 `RELEASE_LOCK`，同样按会话加锁，要在同一个连接上加锁和释放 |
| `jsonb` | 改成 `json` |
| `pgEnum` | 改成列上内联的 `mysqlEnum` |
| `timestamptz` | 改成 `datetime(3)`，统一存 UTC；连接时区设为 `+00:00`，驱动设 `timezone: 'Z'` |
| `text` 作唯一列或索引列 | 改成 `varchar(n)`。MySQL 的 TEXT 列不能直接建索引 |

### D5 开饭时间的时区换算改到应用层

- `resolveMealTime` 原本用 PostgreSQL 的 `AT TIME ZONE` 换算，并顺带校验"这个本地时间真实存在"。现在改用 `Intl.DateTimeFormat` 在 JS 里计算：先估算偏移，再反向格式化回本地时间，核对是否和输入一致。
- 不用 MySQL 的 `CONVERT_TZ`，它需要服务端装好时区表，云托管上能不能用无法确认。
- 家庭时区现在固定是 `Asia/Shanghai`，没有夏令时，但这个校验仍要保留。

### D6 分页游标：应用层校验格式

- 游标里的值按排序键的类型在应用层校验，比如 ISO 时间戳、UUID、数字，不合法就返回原来的 422。
- 原因是 MySQL 的 `CAST` 遇到非法值会返回 NULL，只给警告不报错。`withCursor` 原来靠 PostgreSQL 的错误码 `22P02` 等识别坏游标，换库后会静默失效，变成返回错误的分页结果。
- 原来的负无穷时间戳 `'-infinity'::timestamptz` 改为 `'1000-01-01 00:00:00.000'` 哨兵值。

### D7 按需唤醒，取代每分钟调度

```
小程序启动 (App.onLaunch)
   |-- callContainer GET  /healthz?db=1      预热：等容器和数据库都就绪
   +-- callContainer POST /internal/tick     不等待结果
          |- 服务端限频：距离上次成功执行不足 5 分钟则直接返回
          |- GET_LOCK('family-meal:tick', 0)  拿不到锁就返回，说明别的实例正在跑
          |- 按顺序执行：
          |    expire-meals -> send-outbox -> recheck-images -> 每小时一次的清理
          +- 把每个任务的上次执行时间写入数据库的 job_runs 表

用户操作产生通知 (notifyMeal 写 outbox)
   +-- 事务提交后，在同一个请求里尝试发送这批通知（不阻塞响应）
       发送失败的留给下一次 tick 重试
```

- **限频和上次执行时间存在数据库里，不存在进程内存里：** 实例会频繁创建和销毁，内存状态留不住，每小时执行一次的任务也就没法判断该不该跑。
- **通知在请求后顺带发送：** 拒单、改时间、开饭、取消、认领这几类由用户操作触发的通知，不用等下一次 tick（见 `meal-notifications` 的「通知投递时效」）。发送要在响应发出之后进行，不能占用请求时间。云托管建议不要在请求处理范围之外跑后台任务，但这类发送只需几百毫秒，实例在 30 分钟内不会被回收，风险可以接受。
- **tick 接口：** 只接受带 `x-wx-source` 请求头的调用（即经由 callContainer 进来的请求），并且需要登录。它是幂等的，配合限频，重复调用也没有副作用。
- **原来的 scheduler：** `setInterval` 和 `start()`、`stop()` 去掉。`createScheduler` 的任务列表和"每个任务上次执行时间"的逻辑保留，状态改存到 `job_runs` 表。
- **备选：** 用定时触发的云函数或 Cloudflare Cron 定期唤醒。定期唤醒会让数据库无法暂停，成本接近常驻；按饭点精确唤醒又要多维护一个组件。已否决。

### D8 读取时即时判断过期

- 定义一个统一的条件 `effectivelyExpired = status = 'pending_claim' AND expected_at <= now`。
- 所有按状态筛选餐次的地方都要用它：`/meals` 的 upcoming 和 history 分组、`/meals/home`、餐次详情返回的 `status`、`hasActiveMeals`。返回给客户端时，这类餐次的 `status` 直接映射为 `expired`。
- 原来已经按时间判断的写操作保持不变：`claim`、`requireOrdering`、发起餐次时顺带过期旧餐次。真正把状态写成 `expired`、作废订单项、写通知，仍由 tick 里的 `expirePendingMeals` 完成。
- 这样满足 `meal-ordering` 的「待认领餐次过期」：到点即按已过期对待，后续落地动作可以晚一些。

### D9 小程序请求层改用 callContainer

- 在 `services/api.ts` 里注入的 `WxNetwork` 接口中，用 `wx.cloud.callContainer` 替换 `wx.request`，带上 `config.env` 和 `X-WX-SERVICE` 请求头。`wx.login` 换 token、401 重新登录等逻辑都不变。
- 构建变量 `MP_API_BASE_URL` 换成 `MP_CLOUD_ENV` 和 `MP_CLOUD_SERVICE`。开发版仍可通过 `MP_DEV_API_BASE_URL` 走 `wx.request` 访问本地服务，否则本地开发就要依赖云端环境。
- 超时设为 15 秒，即 callContainer 的上限。
- callContainer 失败时返回的是 `errCode`（如 102002 超时），要映射到现有的 `NetworkError`。
- callContainer 免鉴权只覆盖接口请求，头像仍是 `wx.uploadFile` 直传 COS，不受它保护。必须在小程序后台「开发管理 → 开发设置 → 服务器域名」的 uploadFile 和 downloadFile 里加 `https://<bucket>.cos.<region>.myqcloud.com`，否则上传报 `uploadFile:fail url not in domain list`。

### D10 消息推送

- 配置入口在云托管控制台「设置 → 全局设置 → 消息推送 → 添加消息推送」：选小程序 APPID，环境 ID 和服务名随之带出，Path 填 `/wechat/events`，数据格式选 JSON。提交后弹管理员扫码，扫码通过才生效。小程序后台「开发管理」里那个「启用」弹窗走不通，不要用。
- 带 `x-wx-source` 请求头的 POST 视为可信，跳过签名校验；收到 `{"action":"CheckContainerPath"}` 时直接返回 `success`。
- 本地开发和测试仍需验签，所以保留 `WECHAT_EVENTS_TOKEN` 签名分支，但改成可选。服务关闭公网访问后，不带 `x-wx-source` 的请求进不来。

### D11 镜像与配置

- 新增 `Dockerfile`，放在**仓库根目录**而不是 `apps/server/`：构建要跑 pnpm workspace 安装，构建上下文必须是整个仓库。
- 分两阶段：
  - 第一阶段用 `node:24-slim` 加 pnpm，执行 `pnpm install --frozen-lockfile` 和 build，再用 `pnpm deploy --prod --legacy` 生成只含运行依赖的目录。
  - 第二阶段复制 `dist/main.js`、`drizzle/` 和 `node_modules`。
- 设置 `HOST=0.0.0.0`、`PORT=3000`。**不能用 80**：云托管以非 root 用户运行容器，绑 80 会在启动时抛 `EACCES: permission denied 0.0.0.0:80` 进入崩溃循环。云托管控制台的容器端口同样填 3000。
- 发布方式选本地构建镜像再推送，不产生云托管的构建费用：
  - 在 TCR 个人版共享实例里使用云托管预置的私有仓库，地址形如 `ccr.ccs.tencentyun.com/<命名空间>/<仓库名>`；`docker login` 的用户名是主账号 UIN，密码在 TCR 控制台「重置登录密码」生成（8 到 16 位）。
  - 本机 `docker buildx build --platform linux/amd64 -f Dockerfile -t <仓库地址>:<tag> --load .` 构建，再 `docker push`。
  - 控制台「部署发布 → 从镜像仓库拉取镜像」选 tag 和端口；这个表单没有环境变量输入，环境变量只能改服务级配置。
- **开放接口服务必须保持关闭**：开启后它会劫持容器内到 `api.weixin.qq.com` 的流量并替换成自签证书，Node 校验证书失败，`jscode2session` 抛 `DEPTH_ZERO_SELF_SIGNED_CERT`，登录接口返回 503。关闭后要重新发布一个版本才生效。
- 环境变量在「服务设置」里以 JSON 编辑，保存即按 `server config change` 备注新建并发布一个版本。
- 迁移不在容器启动时执行：滚动发布时新旧版本会同时运行，而 MySQL 的建表改表语句不在事务里。改为由发布者在发布新版本前手动执行一次 `db:migrate`，连接数据库的外网地址，执行完立即关闭外网访问。
- 配置项：
  - `DATABASE_URL` 改为 `mysql://` 协议。
  - `COS_*`、`WECHAT_*` 等其余配置原样放到云托管服务的环境变量里。
  - `WECHAT_EVENTS_TOKEN` 改为可选，见 D10。

### D12 数据库恢复期间的重试

- 连接池在建立连接时，如果遇到 `resuming` 错误或连接被拒，按 0.5、1、2、4 秒退避重试，总时长不超过 10 秒，留出余量给 callContainer 的 15 秒上限。
- 只在建立连接这一步重试，不重试已经发出的 SQL，避免重复写入。

### D13 订阅消息模板

- 订阅消息模板在公众平台按事件逐个创建，模板 ID 和关键字 id 由平台分配，写进环境变量。5 类通知复用 3 个模板：

| 环境变量 | 模板 | 关键字 → 字段 |
|---|---|---|
| `WECHAT_TEMPLATE_ORDER_REJECTED` | 订单取消通知 | `thing2`=reason、`thing6`=dishName |
| `WECHAT_TEMPLATE_MEAL_TIME_CHANGED` | 用餐时间修改提醒 | `thing1`=mealName、`time3`=mealTime |
| `WECHAT_TEMPLATE_MEAL_CANCELLED`、`_MEAL_SERVED`、`_MEAL_CLAIMED` | 停餐状态通知 | `phrase1`=mealSlot、`time2`=mealTime、`thing3`=reason 或 mealName |

- `WECHAT_TEMPLATE_FIELDS` 用同一个 JSON 描述上表。关键字 id 只能从模板详情页或 `wxaapi/newtmpl/gettemplate` 读出，不能猜；`time*` 只接受 mealTime、`date*` 只接受 mealDate、`phrase*` 只接受 mealSlot，其余字段用 `thing*`。
- 只发送映射里出现的关键字：模板里多出来的关键字留空会触发 47003。
- 额度记录按模板 ID 而不是通知类型：三个停餐类事件共用一个模板，用户点一次订阅只拿到一份额度，所以 `subscription_grants` 的主键是 `(user_id, template_id)`（迁移 `0001_shared_template_grants`）。按类型分键会让三个事件各领一份，第二条起必然被微信以 43101 拒绝。

## Risks / Trade-offs

- [冷启动加数据库恢复可能超过 15 秒，首个请求失败] → 小程序启动时先调一次 `/healthz?db=1` 预热，失败后自动重试一次；镜像尽量精简以缩短启动时间。上线前在真实环境实测冷启动耗时；如果稳定超过 10 秒，就在饭点前后把最小副本临时设为 1，或改回常驻。
- [生成列和唯一索引写错，导致同一时段出现两个有效餐次，或一个家庭有两个所有者] → 用现有的并发测试（并发认领、重复发起）在 MySQL 上覆盖这两条约束，并新增直接插入冲突行的测试。
- [忘了在某处读取路径应用 D8，用户看到早已过期的"待认领"餐次] → 统一用 `effectivelyExpired` 一个条件，并加一个测试：不跑 tick，只让时间越过开饭时间，然后调用每个读取接口检查结果。
- [MySQL 不支持事务内的建表改表，迁移中途失败会留下一半的结构] → 首次部署是空库，失败可直接删库重来；之后每次升级前先用 DBS 备份，迁移文件拆小，每个文件只做一件事。
- [字符集或排序规则配置错误] → `db:migrate` 启动时检查数据库的 `character_set_database` 和 `collation_database`，不是 `utf8mb4`/`utf8mb4_bin` 就拒绝执行。
- [通知在请求后顺带发送时，实例恰好被回收，通知没发出去] → 通知仍留在 outbox 里，状态是 pending，下一次 tick 会补发，不会丢。
- [tick 由客户端触发，可能被滥用] → 需要登录、需要 `x-wx-source`，服务端限频且加锁，最坏情况也只是每 5 分钟多跑一次。
- [老用户打开新版后，本地缓存的 token 和家庭 ID 失效] → 服务端返回 401 时小程序自动重新 `wx.login`；所选家庭不存在时 `HouseholdCache.current()` 返回 null，进入创建或加入家庭界面。上线前在体验版用旧缓存验证一次。

## Migration Plan

全新部署，不迁移数据。

1. 开通云托管环境和 MySQL 8.0，改字符集为 `utf8mb4`、排序规则为 `utf8mb4_bin`；在云托管服务里配置环境变量；暂时开启数据库外网地址。
2. 在 MySQL 上执行 `db:migrate`，建立基线 schema。
3. 推送镜像，部署服务（最小副本 0，关闭公网访问）；配置消息推送；在小程序后台把基础库最低版本设为 2.23.0。
4. 上传并发布新版小程序。旧版小程序请求旧域名，新版发布后旧数据对用户不再可见。
5. 验证：登录、创建家庭、邀请成员、发布菜品、发起和认领餐次、拒单（检查通知）、图片上传及检测结果推送。

**回滚：** 发布回旧版小程序、重新启动旧云主机上的服务即可，旧库中的数据原样未动。新版期间在 MySQL 中产生的数据不会带回旧版，回滚即接受这部分丢失。

## Open Questions

- 冷启动加数据库恢复的实际耗时。只能部署后实测，结果只影响是否要临时把最小副本设为 1，不改变设计。
