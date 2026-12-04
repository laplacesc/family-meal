# Proposal

## Why

图片现在存在自建腾讯云 COS 桶里：要维护 CAM 子账号与永久密钥，还要在小程序后台填上传/下载域名白名单。云托管环境本身自带同源对象存储（底层同为 COS），容器内用开放接口服务换取临时密钥即可读写，可以整套去掉这层独立运维。

## What Changes

- 图片上传改为小程序 `wx.cloud.uploadFile` 直传云托管对象存储，服务端不再签发 COS 表单票据。
- 服务端改用 COS-SDK + 开放接口服务的临时密钥访问环境存储桶，保留签名读取（30 分钟）与删除能力，审核仍用签名 URL 提交。
- 开启「开放接口服务」，微信服务端接口改走容器内 `http://api.weixin.qq.com`；现有 access_token 流程保留，不改成免鉴权调用。
- 环境变量 `COS_BUCKET` / `COS_REGION` / `COS_SECRET_ID` / `COS_SECRET_KEY` 换成 `CLOUD_STORAGE_BUCKET` / `CLOUD_STORAGE_REGION`。
- 既有图片迁移到新桶后，删除自建 COS 桶、CAM 子账号与自定义策略；小程序后台的 uploadFile/downloadFile 白名单退场。
- `docs/deploy.md` 的环境变量表与存储说明同步更新。

## Capabilities

### New Capabilities

- `image-storage`：图片上传入口、complete 校验、签名读取与 24 小时清理的可观察行为。

### Modified Capabilities

无。图片的上传入口、可见性（签名链接）、审核流程与 24 小时清理的对外行为都保持不变。

## Impact

- 代码：`apps/server/src/providers/cloud-storage.ts`（新，COS-SDK + 签名）、`apps/server/src/config.ts`（环境变量）、`apps/server/src/dishes/{images,routes}.ts`（去掉票据签发、加 head 校验）、`apps/server/src/providers/wechat.ts`（基址与 token 获取）、`apps/miniprogram/src/pages/dish/upload.ts`（改用 `wx.cloud.uploadFile`）、相关测试与 `docs/deploy.md`。
- 依赖：新增 `cos-nodejs-sdk-v5`；不再依赖 `apps/server/.env` 里的 `COS_SECRET_*`。
- 系统：云托管对象存储桶 `6661-family-meal-d5gkkxec7d90fd16f-1546543376`（`ap-shanghai`）、开放接口服务及其微信令牌权限（至少 `/_/cos/getauth`）、`Dockerfile` 的证书信任或 HTTP base、删除 CAM 子账号 `family-meal-server` 与策略 `FamilyMealCosObjectAccess`、删除 COS 桶 `family-meal-1546543376`、清理小程序后台存储域名白名单。
- 风险：开放接口服务开启后 `https://api.weixin.qq.com` 会被自签证书接管（上一轮导致登录 503 的根因），新版本必须同时切换到 HTTP 或注入 `/app/cert/certificate.crt`；临时密钥按 `ExpiredTime` 刷新，过期会让上传后的审核提交失败；3 张既有图片要跨桶迁移，迁移失败就得让用户重传。
