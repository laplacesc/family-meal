## 1. 依赖与配置

- [x] 1.1 `pnpm --filter @family-meal/server add cos-nodejs-sdk-v5`，提交锁文件变更
- [x] 1.2 `apps/server/src/config.ts`：移除 `COS_BUCKET/COS_REGION/COS_SECRET_ID/COS_SECRET_KEY`；新增 `CLOUD_STORAGE_BUCKET`（沿用桶名正则）、`CLOUD_STORAGE_REGION`、`WECHAT_API_BASE`（URL，默认 `https://api.weixin.qq.com`）
- [x] 1.3 `.env.example` 与本地 `apps/server/.env` 同步新键、删除旧键

## 2. 存储适配层

- [x] 2.1 新增 `apps/server/src/providers/cloud-storage.ts`：SDK 客户端工厂 + 自行拉取 `/_/cos/getauth`（缓存到过期前 5 分钟，单飞刷新，失败 30 秒后可重试）
- [x] 2.2 `signedGet` 保持 30 分钟签名窗口、60 分钟有效期；`delete` 对 404 视为成功
- [x] 2.3 `ObjectStorage` 接口去掉 `createUpload`、新增 `headObject`；对象路径仍由 `apps/server/src/dishes/routes.ts` 生成
- [x] 2.4 `POST /uploads/:id/complete` 先 `headObject` 校验存在与 `Content-Length ≤ 5 MiB`（不校验 `Content-Type`，见 D9）；不满足删记录并返回 4xx

## 3. 路由与小程序

- [x] 3.1 `POST /uploads` 返回 `{ imageId, cloudPath }`，不再返回签名上传策略
- [x] 3.2 `apps/miniprogram/src/pages/dish/upload.ts` 改用 `wx.cloud.uploadFile({ cloudPath, filePath, config: { env } })`，成功后调 complete
- [x] 3.3 头像与菜品图共用同一上传封装，失败提示沿用现有错误文案

## 4. 微信接口基址

- [x] 4.1 `providers/wechat.ts`、`dishes/images.ts` 等所有硬编码 `https://api.weixin.qq.com` 改为 `config.wechatApiBase`
- [x] 4.2 单测覆盖默认 https 与自定义 http 两种基址拼接

## 5. 测试

- [x] 5.1 `apps/server/test/providers/cos.test.ts` 改为云托管实现：签名 URL 形状、删除 404、临时密钥缓存与过期刷新
- [x] 5.2 `apps/server/test/fixtures/providers.ts` 假存储同步（去 `createUpload`，加 `headObject`）
- [x] 5.3 `apps/server/test/dishes.test.ts` 等上传断言改为 `cloudPath` 流程
- [x] 5.4 `pnpm --filter @family-meal/server typecheck` 与相关 vitest 全绿（并行跑 9 个建库套件会触发 hook 超时，`--no-file-parallelism` 下 235 passed）

## 6. 部署与迁移

- [x] 6.1 控制台开启开放接口服务，令牌权限加 `/_/cos/getauth`
- [x] 6.2 环境变量加 `CLOUD_STORAGE_BUCKET`、`CLOUD_STORAGE_REGION`、`WECHAT_API_BASE=http://api.weixin.qq.com`，暂时保留 `COS_*`
- [x] 6.3 构建 linux/amd64 镜像推 ccr，发布新版本（必须在开启开放接口服务之后创建）
- [x] 6.4 线上验证：登录探针 401、`wx.cloud.uploadFile` 上传成功、`complete` 200 且写回 `trace_id`、签名 URL 200、审核回调 8 秒落 `pass`（此前 `checking` 不落 `pass` 的根因是 `stable_token` POST 被侧车 502，见 D12）
- [x] 6.5 一次性脚本跨桶复制图片：实际 22 个对象（旧桶缺 23 个未完成上传的空记录），逐个 `getObject`→`putObject`，`images` 表 `pass` 行签名 URL 200；未写 `x-cos-meta-fileid`（展示走服务端签名 URL，不依赖元数据）
- [x] 6.7 `docs/deploy.md` 改为云托管存储，grep 确认无 COS/CAM/白名单残留
- [x] 6.8 控制台删除 `COS_*` 环境变量（保存后自动发布 `family-meal-022`，实测 `/healthz`、`/healthz/db` 200）
- [x] 6.9 小程序后台删除 COS 域名白名单（uploadFile/downloadFile 两项，用户已扫码保存）
- [x] 6.10 已删除旧桶 `family-meal-1546543376`（清空 23 个对象后删桶），策略收紧到只允许新桶的 `PostObject/PutObject/GetObject/HeadObject/DeleteObject`；CAM 子账号 `family-meal-server` 与策略 `FamilyMealCosObjectAccess` **保留**——开放接口服务的临时密钥对 COS 返回 `InvalidAccessKeyId`，静态密钥是当前唯一可用的鉴权通道（见 D11）

## 7. 收尾

- [x] 7.1 提交并推送（`910476c`，已确认无密钥入库）
- [x] 7.2 清理 cloudbase 相关残留：`grep -iE 'cloudbase|@cloudbase|tcb '` 全仓无命中（仅本任务行）
