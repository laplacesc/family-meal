# 部署

服务端以容器镜像部署在**微信云托管**，数据库用云托管自带的 **MySQL 8.0**。小程序通过 `wx.cloud.callContainer` 走微信内网调用服务，不需要服务器域名、ICP 备案和 HTTPS 证书。

没人使用时，容器缩容到 0、数据库自动暂停，按量计费。没有常驻的定时任务：小程序每次启动时先预热服务和数据库，再调用 `POST /internal/tick`，补做期间积压的工作，包括待认领餐次过期、通知发送、图片重检和清理。由用户操作触发的通知（拒单、改时间、取消、开饭、认领）会在响应发出后立即发送，不等这一次唤醒。

| 项 | 值 |
|---|---|
| 云托管环境 ID | `family-meal-d5gkkxec7d90fd16f` |
| 服务名 | `family-meal` |
| 地域 | 上海（云托管固定） |
| 镜像 | 仓库根目录 `Dockerfile`，监听 3000 端口 |

## 前置条件

- 小程序已完成主体认证，可以使用订阅消息与内容安全接口。
- 云托管对象存储：桶由平台创建（「存储配置」页可查桶名、地域和 CDN 域名），权限保持默认的「仅创建者可读写」。小程序用 `wx.cloud.uploadFile` 直传，服务端用临时密钥签名读取和清理，不经过服务的上传带宽。
- 开放接口服务（[控制台 → 开放接口服务](https://cloud.weixin.qq.com/cloudrun/openapi)）**开启**，并在「微信令牌权限」里加入 `/_/cos/getauth`（拉取存储临时密钥）、`/wxa/media_check_async`、`/cgi-bin/message/subscribe/send`。开启后容器内到微信接口的旁加载只支持 HTTP 和 32 MiB 请求体，所以 `WECHAT_API_BASE` 必须设为 `http://api.weixin.qq.com`；每个版本在开启前后固定，改动后要重新发布版本。旁加载对 `POST /cgi-bin/stable_token` 返回 502，服务端取 token 走 `GET /cgi-bin/token`。
- 本机：Docker（含 buildx）、Node.js 24+、pnpm 12。

## 1. 数据库

在[云托管控制台 → MySQL](https://cloud.weixin.qq.com/cloudrun/mysql) 开通，**版本选 8.0**。5.7 会忽略 schema 里的 `CHECK` 约束。

开通后到「参数设置」修改：

| 参数 | 值 | 原因 |
|---|---|---|
| `character_set_server` | `utf8mb4` | 默认的 `utf8` 存不了 emoji，带 emoji 的昵称、菜名会写入失败 |

然后在「数据库管理」里建库，**排序规则必须是 `utf8mb4_bin`**。默认排序规则不区分大小写，会把 `openid` 这类唯一列、同一家庭的分类名按大小写不敏感比较：

```sql
CREATE DATABASE family_meal CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
```

`db:migrate` 执行前会检查库的字符集和排序规则，不对就拒绝执行。

「自动暂停」保持开启（默认 10 分钟无连接暂停）。服务建立连接时如果遇到数据库正在恢复，会在 10 秒内退避重试。

## 2. 服务

在云托管控制台新建服务 `family-meal`。在「服务设置」中：

- **公网访问：关闭。** 只有授权的小程序能通过 callContainer 调用，消息推送也走内网。
- **实例副本数：最小 0，最大 2。**
- **容器规格：0.25 核 0.5 GB。**
- **环境变量**：按 README 的变量表填写，生产环境的取值如下：

| 变量 | 值 |
|---|---|
| `DATABASE_URL` | `mysql://<用户>:<密码>@<MySQL 内网地址>:3306/family_meal`，内网地址见 MySQL 页「网络信息」 |
| `WECHAT_APP_ID` / `WECHAT_APP_SECRET` | 小程序后台「开发管理 → 开发设置」 |
| `CLOUD_STORAGE_BUCKET` / `CLOUD_STORAGE_REGION` | 云托管「存储配置」 |
| `WECHAT_API_BASE` | `http://api.weixin.qq.com`（开放接口服务开启时） |
| `WECHAT_TEMPLATE_*` / `WECHAT_TEMPLATE_FIELDS` | 见第 4 步 |

不需要设置 `HOST` / `PORT`（镜像里已设为 `0.0.0.0:3000`，控制台的容器端口也填 3000；容器以非 root 运行，绑 80 会报 `EACCES`），也不需要 `WECHAT_EVENTS_TOKEN`（内网推送不带签名）。开放接口服务开启后，HTTPS 会被自签证书接管，所以 `WECHAT_API_BASE` 用 HTTP；镜像已内置 `NODE_EXTRA_CA_CERTS=/app/cert/certificate.crt`（容器内存在），默认 HTTPS 基址也能工作，但旁加载仍是推荐路径。

若临时密钥通道不可用，可成对设置 `CLOUD_STORAGE_SECRET_ID` / `CLOUD_STORAGE_SECRET_KEY`（CAM 子账号，策略需含两个桶的 `cos:PutObject`、`cos:GetObject`、`cos:HeadObject`、`cos:DeleteObject`），适配层会直接用静态密钥签名。

## 3. 构建与发布

云托管用 x86_64 机器运行容器；在 Apple Silicon 上构建时必须指定平台。在仓库根目录执行：

```sh
docker buildx build --platform linux/amd64 -f Dockerfile -t family-meal-server .
```

镜像仓库地址在服务「服务设置 → 镜像仓库」里查看，形如 `ccr.ccs.tencentyun.com/tcb-<APPID>-<环境>:<仓库>`。首次使用要先去 [TCR 个人版](https://console.cloud.tencent.com/tcr/instance?rid=1) 的实例卡片「更多 → 重置登录密码」生成密码（8–16 位）。`docker login` 的用户名是主账号 UIN，不是仓库名。

```sh
docker login --username=<UIN> ccr.ccs.tencentyun.com
docker tag family-meal-server <镜像仓库地址>:$(git rev-parse --short HEAD)
docker push <镜像仓库地址>:$(git rev-parse --short HEAD)
```

**发布新版本前先执行迁移**，不要在容器启动时执行：滚动发布时新旧版本会同时运行，而 MySQL 的建表、改表语句不在事务里。在 MySQL 页临时开启外网地址，用同一个镜像执行：

```sh
docker run --rm --platform linux/amd64 \
  -e DATABASE_URL='mysql://<用户>:<密码>@<MySQL 外网地址>/family_meal' \
  family-meal-server node dist/migrate-cli.js
```

执行完**立即关闭外网地址**。然后在「版本列表 → 新建版本」中选择「镜像拉取」，选择刚推送的镜像，端口填 `3000`，发布并全量切流。这个表单没有环境变量输入，环境变量只在「服务设置」里改，保存会按 `server config change` 自动新建并发布一个版本。

验证：在开发者工具里以体验版运行，或在云托管控制台用「调用服务」请求 `GET /healthz/db`，应返回 `{"status":"ok"}`。冷启动（容器和数据库都在休眠）的实测耗时：**待首次上线后填写**。callContainer 的超时上限是 15 秒，如果冷启动稳定超过 10 秒，就在饭点前后把最小副本临时设为 1。

## 4. 小程序后台

「设置 → 功能设置 → 基础库最低版本设置」：**2.23.0 及以上**，否则 `wx.cloud.callContainer` 不可用。

服务器域名：不需要配置 request 合法域名。`callContainer` 走微信内网；`wx.cloud.uploadFile` 走云托管存储的云调用通道，都不校验域名白名单。之前为 COS 直传加过的 `uploadFile`/`downloadFile` 域名可以删掉。

**消息推送**：在[云托管控制台 → 设置 → 全局设置 → 消息推送](https://cloud.weixin.qq.com/cloudrun/settings/other)中选择环境 `family-meal-d5gkkxec7d90fd16f`、服务 `family-meal`，路径填 `/wechat/events`，数据格式选 **JSON**。保存时微信会发送 `{"action":"CheckContainerPath"}` 检测，服务返回 200 即通过。云托管的推送会覆盖小程序后台原来配置的服务器地址推送。

「设置 → 服务内容声明 → 用户隐私保护指引」：声明以下用途，审核通过前相关接口会报错。小程序未监听 `wx.onNeedPrivacyAuthorization`，首次调用时由微信弹出官方隐私授权窗口，用户拒绝则该操作失败并给出提示，其余功能不受影响。

| 信息 | 接口 | 用途 |
|---|---|---|
| 选中的照片或视频信息 | `wx.chooseMedia` | 上传菜品图片 |
| 头像、昵称 | `<button open-type="chooseAvatar">`、`<input type="nickname">` | 设置家庭成员头像与昵称 |
| 剪切板 | `wx.setClipboardData` | 复制邀请码 |

「订阅消息」：5 类通知复用 3 个一次性订阅模板，把模板 ID 写入 `WECHAT_TEMPLATE_*`：

| 环境变量 | 模板 | 关键字 → 字段 |
|---|---|---|
| `WECHAT_TEMPLATE_ORDER_REJECTED` | 订单取消通知 | `thing2`=reason、`thing6`=dishName |
| `WECHAT_TEMPLATE_MEAL_TIME_CHANGED` | 用餐时间修改提醒 | `thing1`=mealName、`time3`=mealTime |
| `WECHAT_TEMPLATE_MEAL_CANCELLED`、`_MEAL_SERVED`、`_MEAL_CLAIMED` | 停餐状态通知 | `phrase1`=mealSlot、`time2`=mealTime、`thing3`=reason 或 mealName |

关键字 id 只能从模板详情页或 `wxaapi/newtmpl/gettemplate` 读出，不能猜。`WECHAT_TEMPLATE_FIELDS` 用同一个 JSON 描述上表，字段规则见 `apps/server/.env.example`。额度按模板 ID 记录，共用同一个模板的多个事件只共享一份。改完要新建版本，新的环境变量才会生效。

体验版、正式版默认调用上表的环境和服务；要换环境时在构建时设置：

```sh
MP_CLOUD_ENV=<环境 ID> MP_CLOUD_SERVICE=<服务名> pnpm --filter @family-meal/miniprogram build
```

## 5. 备份与恢复

云托管 MySQL 不带备份。到[腾讯云数据库备份 DBS](https://console.cloud.tencent.com/dbs/overview)为这个实例建立每日备份计划，保留 14 天。用小程序账号登录腾讯云控制台（选「小程序公众号」方式扫码），才能看到云托管的实例。图片只在云托管对象存储，不在数据库备份里。

恢复：在 DBS 中把备份恢复到该实例的 `family_meal` 库，或恢复到一个新库后修改服务的 `DATABASE_URL` 再新建版本。

定期把备份恢复到本地 MySQL 演练一次，确认 `/healthz/db` 正常，且能读取家庭和菜品。

## 升级

1. 在 DBS 里手动备份一次。
2. 按第 3 步构建镜像、推送、执行迁移，然后新建版本发布。迁移是增量的，已执行过的不会重复执行。
3. 发布后在体验版里检查登录和首页。

版本列表里的「备注」和镜像标签（git 短哈希）就是当前线上版本。出问题时，在版本列表把流量切回上一个版本。如果新版本做过迁移，先确认旧版本能兼容新的表结构，否则从 DBS 备份恢复。

## 切换与回滚

这次切换是全新部署，不迁移旧数据。新版小程序发布后，老用户会自动重新登录，并进入创建或加入家庭界面，原有的家庭、菜品、餐次和评价都不再可见。

1. 按第 1 到 4 步部署，再发布新版小程序。
2. 在体验版验证：登录、创建家庭、邀请成员、发布菜品、发起和认领餐次、拒单通知、图片检测推送。另用保留了旧 token 和旧家庭 ID 缓存的体验版确认能自动重新登录。
3. 观察一周没有问题后：关闭数据库外网地址，在 DBS 建立备份计划。

回滚：在版本列表把流量切回上一个版本。如果新版本做过迁移，先确认旧版本能兼容新的表结构，否则从 DBS 备份恢复。
