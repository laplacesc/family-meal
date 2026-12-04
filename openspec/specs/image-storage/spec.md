# image-storage Specification

## Purpose

把用户上传的头像与菜品图片存入微信云托管对象存储，并负责上传校验、签名读取、内容安全检测与未引用图片的清理。

## Requirements

### Requirement: 图片写入云托管对象存储
客户端 SHALL 通过 `wx.cloud.uploadFile` 把头像与菜品图片写入云托管对象存储。`POST /uploads` MUST 只返回 `{ imageId, cloudPath }`，不得下发 COS 临时上传凭证或签名表单。

#### Scenario: 申请头像上传
- **WHEN** 已登录用户请求上传头像
- **THEN** 服务端返回新的 `imageId` 与该用户命名空间下的 `cloudPath`，客户端据此直传

#### Scenario: 未登录
- **WHEN** 未携带令牌调用 `POST /uploads`
- **THEN** 返回 401，且不创建图片记录

### Requirement: 完成上传时校验对象
`POST /uploads/:id/complete` SHALL 仅在上传者为所有者、对象已存在且大小不超过 5 MiB 时把图片置为审核中；不满足时 MUST 删除该记录并返回 422。

#### Scenario: 对象缺失
- **WHEN** 客户端未真正上传就调用 complete
- **THEN** 返回 422「图片尚未上传」，随后读取该图片返回 404

#### Scenario: 对象过大
- **WHEN** 对象大小为 6 MiB
- **THEN** 返回 422「图片超过 5 MB」，且记录被删除

### Requirement: 图片读取与清理
服务端 SHALL 用账号密钥生成有效期不超过 60 分钟的签名 URL 供审核与展示读取；删除对象时 MUST 把 404 视为成功；超过 24 小时未被任何菜品、步骤或头像引用的图片 MUST 被删除。

#### Scenario: 审核回调前可读
- **WHEN** 图片进入审核中
- **THEN** 服务端返回的签名 URL 可被微信内容安全服务与小程序直接读取

#### Scenario: 清理未引用图片
- **WHEN** 图片超过 24 小时且无任何引用
- **THEN** 调度任务删除对象与记录，对象已不存在时不报错
