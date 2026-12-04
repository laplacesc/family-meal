# Design

## Context

图片现在存在自建腾讯云 COS 私有桶 `family-meal-1546543376`（`ap-shanghai`）：服务端用永久密钥（CAM 子账号 `family-meal-server`）签 POST 上传策略、按 30 分钟窗口签 GET 链接、用签名 DELETE 清理；小程序还要在后台维护 uploadFile/downloadFile 域名白名单。

云托管环境 `family-meal-d5gkkxec7d90fd16f` 自带对象存储：桶 `6661-family-meal-d5gkkxec7d90fd16f-1546543376`，地域 `ap-shanghai`，CDN 域名 `6661-…tcb.qcloud.la`（缓存回源 2 分钟）。读取桶参数在控制台「对象存储 → 存储配置」。容器内访问靠「开放接口服务」旁加载：HTTP 调 `api.weixin.qq.com` 自动带鉴权，存储类接口是 `/_/cos/getauth`（临时密钥）与 `/_/cos/metaid/encode|decode`（文件元数据）。

现有服务端接口面：`ObjectStorage.createUpload(key, contentType)`、`signedGet(key)`、`delete(key)`，调用点见 `apps/server/src/dishes/images.ts:45`（审核用图）、`:22`（展示用图）、`:140`（清理）；上传票据在 `apps/server/src/dishes/routes.ts:96-109`。

## Goals / Non-Goals

**Goals:**

- 去掉自建 COS 桶、CAM 子账号与永久密钥、小程序存储域名白名单。
- 保持对外行为不变：上传流程、图片可见性（短时签名链接）、异步审核、24 小时未引用清理。
- 服务端仍能签名读、删除对象。

**Non-Goals:**

- 不改审核机制与重检节奏（`IMAGE_RECHECK_MS` 30 分钟、唤醒时重提）。
- 不把图片暴露成 CDN 永久直链。
- 不改数据库结构；`images.object_key` 继续存对象路径，不引入 `cloud://` 前缀。
- 不迁移已被清理或从未完成的历史上传。

## Decisions

**D1 存储后端：云托管对象存储。**
桶与地域来自控制台，环境变量 `CLOUD_STORAGE_BUCKET` / `CLOUD_STORAGE_REGION`。替代方案自建 COS（现状，多一套 IAM 与轮换）与云开发存储（需要另开云开发环境，且当前环境未开通）都不划算。

**D2 服务端访问：`cos-nodejs-sdk-v5` + `getAuthorization` 回调。**
回调 GET `http://api.weixin.qq.com/_/cos/getauth`，把 `TmpSecretId/TmpSecretKey/Token/ExpiredTime` 交给 SDK，并在 `ExpiredTime - 60s` 前复用缓存。替代方案手写 q-sign 签名（现状 200 行）只在没有 SDK 时才有理由，SDK 顺带处理临时密钥刷新。

**D3 上传：小程序 `wx.cloud.uploadFile` 直传，服务端只发路径。**
`POST /uploads` 返回 `{ imageId, cloudPath }`，路径仍由服务端生成（`households/<id>/dishes/<uuid>`、`users/<id>/avatars/<uuid>`），客户端 `wx.cloud.uploadFile({ cloudPath, filePath, config: { env } })` 后调 `POST /uploads/:id/complete`。
替代方案：服务端用临时密钥继续签 POST 策略 —— 临时密钥只有 2 小时，POST 策略与 `x-cos-meta-fileid` 还要额外处理，且小程序仍要域名白名单，收益为零。

**D4 读取：继续签名 URL。**
`signedGet` 用 SDK `getObjectUrl({ Sign: true, Expires: 1800 })`，保持「30 分钟窗口稳定、签发后 60 分钟内有效」的语义。CDN 直链不做，因为安全规则管不到直链，等于把家庭菜品图变成永久公开。

**D5 微信 API：新增 `WECHAT_API_BASE`，默认 `https://api.weixin.qq.com`，云托管环境设为 `http://api.weixin.qq.com`。**
开放接口服务的旁加载只在「开启后创建的版本」里存在；默认值保证本地、测试与旧版本行为不变。镜像同时设置 `NODE_EXTRA_CA_CERTS=/app/cert/certificate.crt`（容器内实测存在），使默认的 HTTPS 基址也能通过侧车证书校验；若该文件缺失，Node 只打印告警，不影响 HTTP 基址。

**D6 白名单只加存储接口。**
微信令牌权限里配置 `/_/cos/getauth`；其余请求继续携带自己的 `access_token`。实测白名单只影响显式云调用（带 `x-openapi-seqid`），普通 GET/POST 直接透传；为排查顺带加入 `/wxa/media_check_async`、`/cgi-bin/message/subscribe/send`、`/cgi-bin/stable_token`，不影响行为。

**D7 既有图片迁移：一次性脚本跨桶复制。**
用旧 COS 密钥读旧桶、`putObject` 写新桶，元数据用 `/_/cos/metaid/encode`（`openid` 取图片所有者的 `users.openid`）写进 `x-cos-meta-fileid`；失败就由用户重传，不阻塞切换。当前只有 3 张 `pass` 图片。

**D8 清理不变。**
`deleteUnusedImages` 继续以「24 小时 + 无引用 + 行锁」为准，只把 `storage.delete` 换成 `deleteObject`；对象已不存在（404）视为成功。

**D9 complete 时校验对象存在与大小。**
`headObject` 校验对象存在、`Content-Length ≤ 5 MiB`；不满足就删记录并报错。**不校验 `Content-Type`**：`wx.cloud.uploadFile` 对无扩展名的 cloudPath 写入 `application/octet-stream`，类型判断留给 `media_check_async`（非图片会被判 `blocked`）。

**D10 退场顺序。**
先保留 `COS_*` 环境变量一个观察窗；迁移脚本校验通过后删 CAM 子账号 `family-meal-server`、策略 `FamilyMealCosObjectAccess`、桶 `family-meal-1546543376`，最后清空小程序后台 uploadFile/downloadFile 白名单。

**D11 临时密钥不可用时回退到 CAM 子账号静态密钥（过渡）。**
实测 `GET /_/cos/getauth` 返回的 `TmpSecretId` 被 COS 判为 `InvalidAccessKeyId`（同一 SDK 以 CAM 子账号密钥签名访问同一对象返回 200）。适配层保留 `CLOUD_STORAGE_SECRET_ID/KEY` 成对配置作为过渡通道，线上先用该子账号；策略从「仅旧桶 Post/Get/Delete」扩到「新旧两桶 + `cos:PutObject` + `cos:HeadObject`」（缺 `cos:HeadObject` 时 `headObject` 返回 403）。临时密钥链路留作后续单独排查。

**D12 access_token 走 `GET /cgi-bin/token`，不用 `POST /cgi-bin/stable_token`。**
侧车对 `POST /cgi-bin/stable_token` 返回 **502**（响应体带 `request_id`/`error`，与带不带 `x-openapi-seqid` 无关），而 GET 的 `/cgi-bin/token` 返回 200 与 `expires_in`；`media_check_async`、`subscribe/send` 的普通 POST 均正常（分别返回 `trace_id` 与 `errcode`）。改 GET 后审核链路实测 8 秒从 `checking` 落 `pass`。

## Risks / Trade-offs

- **旁加载故障 = 所有微信 API 失败**：审核、登录、订阅消息同时挂。→ 发布后立刻跑「登录 401 探针 + 上传一张图到 pass」；异常时回滚到 `family-meal-008`（该版本构建于开放接口服务关闭期间，HTTPS 直连仍可用）。
- **回滚窗口内的新图片**：回滚后旧代码读旧桶，切换后上传的图片会 404 且审核失败。→ 观察窗内不催用户使用；确认稳定后再删旧桶。
- **临时密钥过期**：`getauth` 缓存必须在 `ExpiredTime` 前刷新，否则上传后的 complete 会 500。→ 缓存留 60 秒余量并用单飞（single-flight）避免并发刷新；当前线上用静态密钥通道，缓存路径仍被单测覆盖。
- **签名 URL 域名**：SDK 生成的是 `<bucket>.cos.ap-shanghai.myqcloud.com` 域名，微信侧抓取需公网可达；云托管桶默认允许公网签名访问，实测审核回调能回来才算通过。
- **元数据缺失**：服务端迁移的图片若没写 `x-cos-meta-fileid`，小程序 SDK（`wx.cloud.downloadFile`/`fileID`）访问会被拒绝；我们只用签名 URL，展示不受影响，但迁移脚本仍按规范写入。

## Migration Plan

1. 控制台开启开放接口服务，微信令牌权限加 `/_/cos/getauth`。
2. 环境变量增加 `CLOUD_STORAGE_BUCKET`、`CLOUD_STORAGE_REGION`，暂时保留四个 `COS_*`；服务会自动建一个新版本（旧镜像，忽略新键）。
3. 构建并发布新镜像（含 `cos-nodejs-sdk-v5` 与 `WECHAT_API_BASE` 读取），该版本构建于开放接口服务开启之后，带旁加载。
4. 验证：登录探针 401、上传一张图 → `checking` → `pass`；签名 URL 可访问；删除一张未引用图片对象消失。
5. 迁移 3 张 `pass` 图片并核对。
6. 删除四个 `COS_*` 环境变量（自动新版本），删 CAM 子账号/策略/旧桶，清理小程序白名单，更新 `docs/deploy.md`。

**Rollback**：回滚服务到 `family-meal-008`，恢复四个 `COS_*` 环境变量；旧桶在第 6 步之前一直保留。代价是切换后上传的图片要重传。
