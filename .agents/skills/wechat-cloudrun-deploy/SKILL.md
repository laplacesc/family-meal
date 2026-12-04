---
name: wechat-cloudrun-deploy
description: 把一个带小程序的 Node 服务首次完整部署到微信云托管，并配好云托管 MySQL、云托管对象存储、环境变量、镜像仓库、开放接口服务、消息推送、订阅消息模板，最后构建并上传小程序代码。用户说“部署到微信云托管/云托管”“用云托管 MySQL/对象存储”“推镜像到 ccr”“上传小程序/发体验版”“容器起不来/端口不对”“登录 503 证书错误”“图片一直审核中”“订阅消息收不到/47003/43101”时都应使用。也用于让 agent 端到端自动部署、排查控制台保存与鉴权问题。
allowed-tools: Bash, Read, Write, Edit, Glob, Grep
---

# 微信云托管 + 小程序：端到端部署

这份技能来自一次真实迁移（Node 24 + pnpm monorepo + Drizzle + 小程序）。它记录的是**已经踩过的坑**和**可自动化的边界**：哪些步骤 agent 能一条命令做完，哪些必须停下来等人工扫码/输验证码，以及每一步如何在不读控制台文字的情况下验证。

## 目标与边界

目标：让一个 agent 从仓库出发，完成「服务端镜像上线 + MySQL 就绪 + 对象存储可用 + 消息推送接通 + 小程序代码上传」，并给出可复现的验收证据。

硬边界（必须人工）：

- 腾讯云/微信控制台的**短信 MFA**。
- 消息推送、域名修改、体验版成员的**管理员扫码**。
- 开发者工具的**登录二维码**（若未登录）。

其余步骤都可以脚本化。**不要用“页面显示成功”当证据**，用接口、数据库、镜像 digest 验证（见阶段 7）。

## 全流程

```
 0 清点项目 ──► 1 资源开通 ──► 2 镜像构建推送 ──► 3 发布版本
   (preflight)     (TCR/服务/MySQL/存储/开放接口/推送/模板)      (控制台或脚本)
                                                          │
 7 验收 ◄── 6 小程序构建上传 ◄── 5 环境变量保存 ◄── 4 数据库迁移
   │            (CLI upload)        (保存即发版)        (手动执行)
   └──► 8 清理与回滚
```

依赖顺序不能颠倒：数据库迁移要在服务启动前完成；环境变量最后一次保存会自动发版，所以它排在发布之后、验收之前。

## 阶段 0：清点项目

先跑 `scripts/preflight.sh`，它会检查工具链、Dockerfile、监听端口、小程序 appid 与环境 ID 的占位符。然后确认：

1. **Dockerfile 在仓库根目录**（workspace 项目必须如此，否则 `COPY pnpm-lock.yaml` 拿不到）。
2. **服务监听 3000**：容器非 root，绑 80 会 `listen EACCES` 并无限重启。
3. **配置 fail-fast**：DB/密钥缺失时启动即失败，不要等到第一个请求。
4. **小程序 appid 与云托管环境 ID**：`project.config.json` 的 `appid`、构建时注入的 `env`/`service`、服务端 `WECHAT_APP_ID` 必须三者一致。
5. **构建脚本**：`scripts/build.mjs` 之类通过 `define` 注入 `__MP_CLOUD_ENV__`、`__MP_CLOUD_SERVICE__`；确认默认值指向目标环境。

把清点结果写成一张表给用户过目，再开始动控制台。

## 阶段 1：资源开通

按这个顺序，前一步不通不要往下走。

1. **TCR 个人版**：`console.cloud.tencent.com/tcr/instance?rid=1` → 开通（要 MFA）→ 卡片「更多」→ 重置登录密码（**8–16 位**，用户名是 UIN）。
2. **云托管服务**：新建或复用，记下**环境 ID** 与服务名。
3. **MySQL**：开通后拿内网 `10.x.x.x:3306`（容器用）与外网 `*.sql.tencentcdb.com:port`（迁移用）；库必须 `utf8mb4` + `utf8mb4_bin`。
4. **对象存储**：云托管自带桶，控制台「存储管理/配置」可见桶名与地域（在 COS 控制台看不到）。
5. **开放接口服务**：只有服务端需要读微信接口时才开；开启后**必须重建版本**才带侧车，且 `WECHAT_API_BASE` 要改 `http://api.weixin.qq.com`（见阶段 5）。
6. **消息推送**：`/cloudrun/settings/other` →「添加消息推送」→ APPID + Path（如 `/wechat/events`）+ JSON → 管理员扫码。没有它，内容审核回调与订阅消息事件都进不来。
7. **订阅消息模板**：小程序后台建模板，从「详情」读关键字 id（`{{thingN.DATA}}`），记成映射表，后面写进环境变量。

对象存储的两条鉴权通道、CAM 策略、内容安全回调与订阅额度模型，细节见 `references/storage-and-notifications.md`；小程序构建与上传细节见 `references/miniprogram.md`。

## 阶段 2：镜像构建与推送

```bash
scripts/deploy-server.sh <registry>/<namespace>/<repo> <tag>
```

脚本做三件事：`buildx --platform linux/amd64`、`docker login`（密码从 stdin）、`docker push`，最后打印**镜像 digest**。digest 是后面验证“发的是不是新代码”的唯一可靠凭据。

必须 `--platform linux/amd64`：Apple Silicon 默认构建出 arm64 镜像，云托管拉起来会直接退出。

## 阶段 3：发布版本

控制台：服务页 →「部署发布」→「从镜像仓库拉取镜像」→ 选 tag → 端口 **3000** → 发布。等 60–90 秒出现「服务正常 / 1 个实例 / 镜像拉取」。

镜像方式的「高级设置」**没有环境变量**；环境变量是服务级的，在「服务设置」里，新版本自动继承。

控制台是 React + Chakra + react-select，合成事件大多无效，具体脚本见 `references/console-automation.md`。若是首次给服务灌环境变量，先走阶段 5 再回头确认版本。

## 阶段 4：数据库迁移

迁移**手动执行**，不要塞进容器启动（冷启动放大故障面、回滚困难）：

```bash
DATABASE_URL='mysql://user:pass@<外网地址>:<port>/<db>' pnpm --filter <svc> db:migrate
```

跑完核对：`SHOW COLUMNS`、`SELECT COUNT(*) FROM __drizzle_migrations`。如果迁移会重建表，先备份数据并在迁移后回填（本次就因重建丢过两行额度）。

## 阶段 5：环境变量

位置：服务页 →「服务设置」→「环境变量」，**行模式**逐条增删，再点该卡片内的「保存」→ 确认框「确定」。

- 保存成功会**自动创建一个版本**（备注 `server config change`），约 1 分钟上线；因此这是整个流程里最后一个需要改配置的步骤。
- JSON 模式用脚本注入文本不会进 React state，保存后仍是旧值；页面里还有别的「保存」按钮，点错会静默无效。
- 上一个发布未结束时保存会报 `ResourceInUse`，等它上线再改。

典型 13–16 个键：`HOST`、`PORT`、`DATABASE_URL`（内网）、`WECHAT_APP_ID`、`WECHAT_APP_SECRET`、`WECHAT_API_BASE`、`CLOUD_STORAGE_BUCKET`、`CLOUD_STORAGE_REGION`、`CLOUD_STORAGE_SECRET_ID/KEY`（临时密钥不可用时）、5 个模板 ID、`WECHAT_TEMPLATE_FIELDS`。

密钥只放环境变量，不进仓库；保存后**重新加载页面**确认值真的落库。

## 阶段 6：小程序构建与上传

```bash
scripts/upload-miniprogram.sh <miniprogram-dir> <version> "<备注>"
```

内部逻辑：按需 `pnpm build`（esbuild 打包到 `dist/`，把环境 ID 与 service 通过 `define` 内联）→ 调开发者工具 CLI：

```bash
/Applications/wechatwebdevtools.app/Contents/MacOS/cli upload \
  --project <miniprogram-dir> -v <version> -d "<备注>"
```

要点：

- CLI 需要开发者工具已登录；未登录时用 `cli login` 出二维码，人工扫。
- MCP 的 `wechat_devtools_upload` 会等一个不出现的确认对话框而挂起，**优先用 CLI**。
- `project.config.json` 的 `miniprogramRoot` 要指向构建产物目录，否则上传的是源码。
- 基础库最低版本（`callContainer` 需要 ≥2.23.0）写进后台「设置 → 基本设置」。
- 上传成功后到后台「版本管理」设为体验版，并把验收人加为体验成员（需管理员）。
- 体验版不等于线上版；验收必须用体验版或开发版，别用本地调试结果冒充。

## 阶段 7：验收

服务端（每条都有明确期望，失败就停）：

1. `GET /healthz` → 200；`GET /healthz/db` → 200。
2. `POST /auth/login {"code":"invalid"}` → **401**（微信 40029）。503 说明出网/证书/token 有问题。
3. 上传一张图：`POST /uploads` 201 → 客户端直传 → `complete` 200 `checking` → 数秒内回调落 `pass`。
4. 签名 URL `curl -I` → 200（不是 403 `SignatureDoesNotMatch`）。
5. 触发一次内部定时任务，确认“按需唤醒”链路可用。

小程序端：

6. 体验版打不开登录页 = appid 不匹配或域名/环境 ID 错。
7. `wx.cloud.callContainer` 404 `INVALID_PATH` = 少了 `header: {'X-WX-SERVICE': ...}`。
8. 上传图片报 `url not in domain list` = 仍在用 `wx.uploadFile` 直传但没配服务器域名；改用 `wx.cloud.uploadFile` 或补白名单。
9. 订阅消息点一次只到一条属预期；第二条 43101 说明额度模型没按模板 ID 记。

## 阶段 8：清理与回滚

- 旧镜像 tag、debug 版本、探针路由：确认最终镜像里没有 `/internal/*-probe`。
- 旧桶、旧 CAM 子账号、旧域名白名单：观察一周无异常再删；静态密钥是临时密钥失效时的唯一通道，删之前必须确认新通道可用。
- 回滚：历史版本页选上一个版本「发布」即可；数据库迁移不可逆时，回滚前先确认旧代码能读新 schema。

## Agent 执行协议

1. **先 preflight，再动控制台**。清点结果写成表给用户看。
2. **每次控制台写操作后立刻验证**：读接口/数据库，而不是读页面文本。
3. **遇到 MFA/扫码，打印二维码并停止**，说明需要用户完成什么；用户说“好了”后先验证结果再继续，不要假设成功。
4. **每个阶段结束运行一次验收子集**，不要攒到最后。
5. **所有临时探针、debug 镜像在最终提交前清除**，并用 digest 证明发出去的是干净镜像。
6. 不把密钥写进命令历史或日志；用文件/stdin 传递。

## 参考

- `references/troubleshooting.md`：错误串 → 根因 → 修法。
- `references/console-automation.md`：react-select、chakra-switch、环境变量行模式保存、Monaco、扫码与 MFA、临时探针。
- `references/storage-and-notifications.md`：对象存储两条鉴权通道、CAM 策略、内容安全回调、订阅消息额度。
- `references/miniprogram.md`：小程序构建管线、开发者工具 CLI 与 MCP、体验版与运行时常量。
- `scripts/preflight.sh`、`scripts/deploy-server.sh`、`scripts/upload-miniprogram.sh`。
