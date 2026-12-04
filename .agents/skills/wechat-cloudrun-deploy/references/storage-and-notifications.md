# 云托管对象存储与订阅消息

## 对象存储

云托管自带 COS 桶，**COS 控制台看不到**，只能在云托管「存储管理 / 存储配置」查看桶名与地域。

- 桶名形如 `6661-<env-id>-<appid>`。
- 客户端上传：`wx.cloud.uploadFile({ cloudPath, filePath, config: { env } })` → `cloud://...` 的 fileID；`<image>` 可直接用 fileID。
- 服务端只在需要签名读/删除时介入。

### 两条鉴权通道

**A. 开放接口服务临时密钥（官方推荐）**

1. 开启开放接口服务；白名单加 `/_/cos/getauth`。
2. 容器内 `GET http://api.weixin.qq.com/_/cos/getauth` → `TmpSecretId / TmpSecretKey / Token / ExpiredTime`。
3. 用 `cos-nodejs-sdk-v5` 的 `getAuthorization` 回调注入临时密钥。
4. 开启后必须**重建版本**才带侧车；请求微信接口用 http（https 会撞上自签证书 `DEPTH_ZERO_SELF_SIGNED_CERT`）。要 https 就设 `NODE_EXTRA_CA_CERTS=/app/cert/certificate.crt`。

**B. CAM 静态密钥（兜底）**

临时密钥对 COS 报 `InvalidAccessKeyId` 时改用 CAM 子账号：

```json
{"version":"2.0","statement":[{"effect":"allow",
 "action":["cos:PostObject","cos:PutObject","cos:GetObject","cos:HeadObject","cos:DeleteObject"],
 "resource":["qcs::cos:<region>:uid/<uin>:<bucket>/*"]}]}
```

`cos:HeadObject` 必须显式写，否则 `headObject` 403；`cos:DeleteMultipleObject` 在策略编辑器里不存在，只能逐对象删。

### 实现约定

- 读：`cos.getObjectUrl({ Sign: true, Expires })` **同步返回字符串**，有效期 ≤60 分钟。
- 写：客户端直传，服务端只发 cloudPath，不下发凭证。
- 完成上传：`headObject` 校验**存在与 ≤5 MiB**。云托管存储对无扩展名路径返回 `application/octet-stream`，**不要按 Content-Type 判图**，内容真伪交给内容安全。
- 删除：404 当成功，403 才是配置错。
- 域名白名单只在用 `wx.uploadFile` 直传时需要：`https://<bucket>.cos.<region>.myqcloud.com` 加到 uploadFile + downloadFile。

## 订阅消息

- 模板 ID 和关键字 id 只能从「我的模板 → 详情」读（`{{thing2.DATA}}`），不要猜。
- 一次授权只能发一条；同一模板被多个事件复用时要**按模板 ID 记额度**（主键 `(user, templateId)`），按事件类型记会导致第二条必然 43101。
- 关键字不匹配 → 47003，通常视为不可重试，消息失败且额度已扣。
- 服务端取 token 用 `GET /cgi-bin/token`；开启开放接口服务后 `POST /cgi-bin/stable_token` 会稳定 502。
- `message/subscribe/send` 的 `page` 必须是已存在的小程序页面。
- 用户点“允许”的时机要靠近业务动作，别在启动时批量弹。

## 内容安全（图片）

- 提交 `POST /wxa/media_check_async` 拿 `trace_id`，结果通过**消息推送**的 `wxa_media_check` 事件回来。
- 没有消息推送，图片会一直 `checking`；重提任务只对 `submittedAt` 早于 30 分钟的行生效，等于“重复提交但永远没有结果”。
- 回调按 `x-wx-source` 判定平台内调用，跳过验签；`appid` 不匹配要 403。
- 提交失败不要静默 catch，否则 `trace_id` 为 null、问题被隐藏到用户侧。
