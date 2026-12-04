# 云托管错误速查

按“看到的错误 / 现象”查。每条都来自实盘，修法是验证过的。

## 容器起不来

| 现象 | 根因 | 修法 |
|---|---|---|
| `Error: listen EACCES: permission denied 0.0.0.0:80`，版本循环重启 | 容器非 root，绑不了 80 | 应用改 `PORT=3000`，控制台端口填 3000 |
| 部署 3 分钟仍「部署中」，日志无输出 | 镜像平台不对（arm64 本机默认） | `docker buildx build --platform linux/amd64` |
| 服务正常但所有请求 500 | 启动未校验依赖；DB/密钥在首个请求才暴露 | 启动时 fail-fast 校验配置，先看 `/healthz/db` |

## 鉴权与出网

| 现象 | 根因 | 修法 |
|---|---|---|
| 微信登录接口 503「微信登录暂不可用」，请求 0.1s 返回 | 容器到 `api.weixin.qq.com` 的 https 被开放接口服务侧车换成自签证书，Node 报 `DEPTH_ZERO_SELF_SIGNED_CERT` | 用不到开放接口服务就关掉并重新发布；必须要就改 `WECHAT_API_BASE=http://api.weixin.qq.com`，或 `NODE_EXTRA_CA_CERTS=/app/cert/certificate.crt` |
| `POST /cgi-bin/stable_token` 恒 502 | 侧车不代理该接口 | 改 `GET /cgi-bin/token?grant_type=client_credential&appid=…&secret=…` |
| 公网访问内部接口 403「仅限小程序调用」 | 外部请求不带 `x-wx-source`，平台也不注入 | 从开发者工具 `wx.cloud.callContainer` 触发 |
| `wx.cloud.callContainer` 404 `INVALID_PATH` | service 放在了 `config.service` | 放 `header: { 'X-WX-SERVICE': '<service>' }` |

## 对象存储

| 现象 | 根因 | 修法 |
|---|---|---|
| getauth 的 TmpSecretId 对 COS 报 `InvalidAccessKeyId` | 临时密钥通道不可用 | 切 CAM 静态密钥（策略见 SKILL.md 阶段 4） |
| `headObject` 403，complete 返回 500 INTERNAL | 策略缺 `cos:HeadObject` | 策略 action 显式补上并保存 |
| 签名 URL 403 `SignatureDoesNotMatch` | 环境变量里的 SecretKey 带了空格/换行/引号，或复制 URL 时截断 | 重新粘贴密钥；URL 从程序输出原样取 |
| `deleteObject` 404 | 对象已不存在 | 视为成功，不要重试 |
| 图片 complete 报「上传的不是图片」 | 按 Content-Type 校验，而云托管存储返回 `application/octet-stream` | 只校验存在与 ≤5 MiB |
| `uploadFile:fail url not in domain list` | 用了 `wx.uploadFile` 直传但没配服务器域名 | 小程序后台加 `https://<bucket>.cos.<region>.myqcloud.com` 到 uploadFile/downloadFile；或改用 `wx.cloud.uploadFile` |
| 迁移后老图 404 | 老对象还在旧桶 | 一次性 `getObject`→`putObject` 跨桶复制，再删旧桶 |

## 图片审核

| 现象 | 根因 | 修法 |
|---|---|---|
| 上传后一直 `checking`，30 分钟重提也不 pass | 消息推送没配，`wxa_media_check` 回调进不来 | 云托管「全局设置 → 消息推送」加 `/wechat/events`，管理员扫码；服务端按 `x-wx-source` 跳过验签 |
| 回调来了但落库失败 | appid 不匹配被 403；或 trace_id 对不上 | 校验 appid；用 trace_id 匹配图片行 |
| 重提任务没有效果 | 只挑 `submittedAt <= now-30min` 的 `checking` 行，且提交失败被静默 catch | 提交失败要记日志，否则永远查不到原因 |

## 订阅消息

| 现象 | 根因 | 修法 |
|---|---|---|
| 返回 47003 | 模板关键字与发送数据不匹配（常见：关键字 id 猜错，如把 `thing6` 写成 `thing3`） | 从模板详情页读 `{{thingN.DATA}}`，按它写映射 |
| 返回 43101 | 用户没订阅，或该模板额度已用 | 一次性授权只能发一条；共享模板按模板 ID 记额度 |
| 第一条成功、第二条必失败 | 额度按事件类型记，而微信按模板授权 | 额度主键改成 `(user, templateId)` |
| 通知静默丢失 | 发送失败只记 errorType，errcode 不落日志 | 把 errcode/errmsg 写进日志与 outbox 行 |

## 控制台操作

| 现象 | 根因 | 修法 |
|---|---|---|
| 环境变量保存后重载没变 | 点到了页面里另一个「保存」（公网出口等区块同名） | 保存按钮限定在环境变量卡片内（见 console-automation.md） |
| 保存报 `ResourceInUse` | 有发布任务在跑 | 等新版本上线后再改配置 |
| 环境变量区块看起来是空的 | 服务设置页面异步渲染，body 文本里看不到 | 等页面加载完再读 `input[placeholder=key]` |
| 停用的版本还在刷日志 | 旧版本容器仍在重启 | 历史版本页删除旧版本 |
| 登录态过期 | 控制台会话过期 | 重新扫码登录；写操作（MFA/管理员扫码）必须人工 |

## 小程序

| 现象 | 根因 | 修法 |
|---|---|---|
| 开发者工具 `request:fail`，network 里是 `http://127.0.0.1:3000/...` | `envVersion === 'develop'` 走了本地基址，本地没起服务 | 起本地服务，或构建时把开发基址指向远端；文档写清楚 |
| `wx.login` 换登录 40029 | code 一次性，重复使用或过期 | 每次登录重新 `wx.login`，不要缓存 code |
| CLI 上传报未登录 | 开发者工具未登录 | `cli login` 出二维码，人工扫码后重试 |
| MCP `wechat_devtools_upload` 无响应 | 等一个不出现的确认弹窗 | 改用 CLI `upload` |
| 体验版打不开或白屏 | 基础库 <2.23.0、appid 与环境不匹配、版本未设为体验版 | 后台设最低基础库；核对 appid/环境 ID；重新选为体验版 |
| 体验版报“无权限” | 验收人不是体验成员 | 后台「成员管理 → 体验成员」添加（需管理员） |
