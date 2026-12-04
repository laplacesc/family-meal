# 小程序构建、上传与体验版

## 构建管线

典型形态：esbuild 把 `src/` 打成单包 `dist/app.js`，同时复制 `app.json`、页面 `json/wxml/wxss` 与静态资源。

关键点：

- 环境相关值用 `define` 内联：`__MP_CLOUD_ENV__`（环境 ID）、`__MP_CLOUD_SERVICE__`（云托管服务名）、`__MP_DEV_API_BASE_URL__`（开发时的本地地址）。构建脚本从环境变量读，默认值必须指向目标环境。
- 构建后**抽查产物**：`grep <env-id> dist/app.js`，确认注入的是线上值而不是占位符。
- `project.config.json` 的 `miniprogramRoot` 指向 `dist/`（或构建产物目录），`appid` 与云托管环境属于同一个小程序。
- 基础库最低版本写进后台：`wx.cloud.callContainer` 需要 **≥2.23.0**。

## 上传

```bash
/Applications/wechatwebdevtools.app/Contents/MacOS/cli upload \
  --project <miniprogram-dir> -v <version> -d "<备注>"
```

- macOS 默认路径如上；Windows 是 `cli.bat`，Linux 需自行确认安装位置。可用环境变量 `WX_CLI` 覆盖。
- 未登录会提示扫码：`cli login` 打开二维码，人工完成。
- 上传成功输出 `✔ upload`，几秒到几十秒。
- **不要用 MCP 的 `wechat_devtools_upload`**：它会等一个不会出现的确认对话框而挂起；读取运行时状态可以用 MCP，上传用 CLI。

## 体验版

1. 后台「版本管理 → 开发版本」→ 选中刚上传的版本 →「选为体验版」。
2. 「成员管理 → 体验成员」加入验收人（需管理员）。
3. 打开体验版二维码扫码验收；体验版与线上版是两套代码，别混。

## 运行时约定

- 调后端：`wx.cloud.callContainer({ config: { env }, path, method, header: { 'X-WX-SERVICE': '<service>' } })`。service 放 `config` 会 404 `INVALID_PATH`。
- `wx.login` 的 code 一次性，登录接口失败要重新取 code，不能重试同一个。
- 上传图片优先 `wx.cloud.uploadFile`，免域名白名单；继续用 `wx.uploadFile` 直传 COS 就必须配服务器域名。
- 开发者工具里 `envVersion` 恒为 `develop`：若代码按它切本地/线上，本地没起服务就会 `request:fail`（`GET http://127.0.0.1:3000/...`）。给开发模式一个可用的远端地址，或在文档里写明需本地起服务。
- 唤醒类请求（`/internal/tick`）是尽力而为：失败不要阻塞用户操作，但要记日志。

## 权限与合规

- 订阅消息只能由用户点击触发授权，一次一条。
- 头像/昵称不要依赖 `getUserProfile` 的旧行为；用 `open-type="chooseAvatar"` 与 `type="nickname"`。
- 图片先过内容安全再展示；审核中状态要在 UI 上可见（否则用户以为上传失败）。
