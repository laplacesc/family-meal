# 部署

单台中国大陆云主机：nginx 终止 TLS，反向代理到本机 `127.0.0.1:3000` 的 Node 服务；PostgreSQL 16 同机运行。服务进程内每分钟跑一次调度（图片重检、待认领过期、通知发送、过期会话与未使用图片清理），多实例部署时由 PostgreSQL advisory lock 保证同一轮只有一个实例执行。

## 前置条件

- 域名已完成 ICP 备案，并有该域名的 TLS 证书。小程序只允许请求已备案的 HTTPS 域名。
- 小程序已完成主体认证，可以使用订阅消息与内容安全接口。
- 腾讯云 COS 私有桶：**不开启版本控制**，开启「阻止公共访问」；子账号只授予该桶的 `cos:PostObject`、`cos:GetObject` 与 `cos:DeleteObject`（定时清理 24 小时内未被引用的上传）。
- 主机：Node.js 24+、pnpm 12（`corepack enable`）、PostgreSQL 16、nginx。

## 1. 数据库

```sh
sudo -u postgres createuser --pwprompt family_meal
sudo -u postgres createdb --owner family_meal family_meal
```

PostgreSQL 只监听本机（`listen_addresses = 'localhost'`）。

## 2. 服务

```sh
git clone <仓库地址> /srv/family-meal && cd /srv/family-meal
pnpm install --frozen-lockfile
pnpm --filter @family-meal/server build        # 输出 apps/server/dist/main.js
cp apps/server/.env.example apps/server/.env    # 按 README 的变量表填写，chmod 600
pnpm --filter @family-meal/server db:migrate     # 每次升级代码后都要执行
```

生产 `.env` 要点：

- `HOST=127.0.0.1`，只让 nginx 访问。
- `DATABASE_URL=postgres://family_meal:<密码>@127.0.0.1:5432/family_meal`
- `WECHAT_TEMPLATE_*` 与 `WECHAT_TEMPLATE_FIELDS` 按第 4 步小程序后台申请到的模板填写。

systemd 单元 `/etc/systemd/system/family-meal.service`：

```ini
[Unit]
Description=family-meal API
After=network-online.target postgresql.service

[Service]
User=family-meal
WorkingDirectory=/srv/family-meal/apps/server
EnvironmentFile=/srv/family-meal/apps/server/.env
ExecStart=/usr/bin/node dist/main.js
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo systemctl daemon-reload && sudo systemctl enable --now family-meal
curl -fsS http://127.0.0.1:3000/healthz   # {"status":"ok"}
```

环境变量缺失或无效时进程立即退出，`journalctl -u family-meal` 中列出变量名（不打印取值）。

## 3. nginx

```nginx
server {
  listen 443 ssl http2;
  server_name api.example.com;
  ssl_certificate     /etc/nginx/certs/api.example.com.pem;
  ssl_certificate_key /etc/nginx/certs/api.example.com.key;

  client_max_body_size 64k;   # 图片直传 COS，不经过本服务
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
server {
  listen 80;
  server_name api.example.com;
  return 301 https://$host$request_uri;
}
```

验证：`curl -fsS https://api.example.com/healthz`。

## 4. 小程序后台

「开发管理 → 开发设置 → 服务器域名」：

| 类型 | 域名 |
|---|---|
| request 合法域名 | `https://api.example.com` |
| uploadFile 合法域名 | `https://<COS_BUCKET>.cos.<COS_REGION>.myqcloud.com` |
| downloadFile 合法域名 | 同上（`<image>` 加载签名 URL） |

「开发管理 → 开发设置 → 消息推送」：URL 填 `https://api.example.com/wechat/events`，Token 与 `WECHAT_EVENTS_TOKEN` 一致，消息加密方式选**明文模式**，数据格式选 **JSON**。保存时微信会以 GET 请求校验签名。

「设置 → 服务内容声明 → 用户隐私保护指引」：声明以下用途，审核通过前相关接口会报错。小程序未监听 `wx.onNeedPrivacyAuthorization`，首次调用时由微信弹出官方隐私授权窗口，用户拒绝则该操作失败并给出提示，其余功能不受影响。

| 信息 | 接口 | 用途 |
|---|---|---|
| 选中的照片或视频信息 | `wx.chooseMedia` | 上传菜品图片 |
| 头像、昵称 | `<button open-type="chooseAvatar">`、`<input type="nickname">` | 设置家庭成员头像与昵称 |
| 剪切板 | `wx.setClipboardData` | 复制邀请码 |

「订阅消息」：为拒单、改时间、取消/过期、开饭、认领各选一个一次性订阅模板，把模板 ID 写入 `WECHAT_TEMPLATE_*`，再按模板详情里的关键词填写 `WECHAT_TEMPLATE_FIELDS`。字段规则见 `apps/server/.env.example`。改完重启服务。

小程序构建体验版/正式版时设置 `MP_API_BASE_URL=https://api.example.com`：

```sh
MP_API_BASE_URL=https://api.example.com pnpm --filter @family-meal/miniprogram build
```

## 5. 备份与恢复

每日备份，保留 14 天（`/etc/cron.d/family-meal-backup`）：

```cron
30 3 * * * family-meal pg_dump --format=custom --dbname=postgres://family_meal@127.0.0.1/family_meal --file=/var/backups/family-meal/$(date +\%F).dump && find /var/backups/family-meal -name '*.dump' -mtime +14 -delete
```

密码放在 `family-meal` 用户的 `~/.pgpass`（权限 600）。备份目录另行同步到异地（如另一个 COS 桶）。图片只存在 COS，不在数据库备份内。

恢复：

```sh
sudo systemctl stop family-meal
sudo -u postgres dropdb family_meal
sudo -u postgres createdb --owner family_meal family_meal
pg_restore --no-owner --role=family_meal --dbname=postgres://family_meal@127.0.0.1/family_meal /var/backups/family-meal/<日期>.dump
sudo systemctl start family-meal
```

定期在另一台机器上做一次恢复演练，确认 `/healthz` 正常并能读取家庭与菜品。

## 升级

```sh
cd /srv/family-meal && git pull
pnpm install --frozen-lockfile
pnpm --filter @family-meal/server build
pnpm --filter @family-meal/server db:migrate
sudo systemctl restart family-meal
```
