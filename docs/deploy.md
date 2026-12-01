# 部署

单台中国大陆云主机：nginx 终止 TLS，反向代理到本机 `127.0.0.1:3000` 的 Node 服务；PostgreSQL 同机运行。服务进程内每分钟跑一次调度（图片重检、待认领过期、通知发送、过期会话与未使用图片清理），多实例部署时由 PostgreSQL advisory lock 保证同一轮只有一个实例执行。

当前生产环境：

| 项 | 值 |
|---|---|
| 主机 | `111.231.20.159`，Ubuntu 26.04 |
| 域名 | `family-meal.laplacesc.cn` |
| 软件 | Node.js 24、pnpm 12、PostgreSQL 18（系统自带）、nginx 1.28、certbot |
| 代码 | `/srv/family-meal`，git 工作副本，跟踪 `main` |
| 服务用户 | `family-meal`，主目录 `/var/lib/family-meal` |

## 前置条件

- 域名已完成 ICP 备案。小程序只允许请求已备案的 HTTPS 域名。
- 小程序已完成主体认证，可以使用订阅消息与内容安全接口。
- 腾讯云 COS 私有桶：**不开启版本控制**，开启「阻止公共访问」；子账号只授予该桶的 `cos:PostObject`、`cos:GetObject` 与 `cos:DeleteObject`（定时清理 24 小时内未被引用的上传）。
- 主机：Node.js 24+、pnpm 12（`corepack enable`）、PostgreSQL 16 及以上、nginx、git、certbot。

## 1. 数据库

```sh
sudo -u postgres createuser --pwprompt family_meal
sudo -u postgres createdb --owner family_meal family_meal
```

PostgreSQL 只监听本机（`listen_addresses = 'localhost'`）。

## 2. 服务

创建服务用户，代码目录归它所有：

```sh
sudo useradd --system --home-dir /var/lib/family-meal --create-home --shell /usr/sbin/nologin family-meal
sudo install -d -o family-meal -g family-meal /srv/family-meal
```

大陆主机访问 `github.com:22` 与 HTTPS 常超时，改走 `ssh.github.com:443`。给服务用户生成只读 deploy key：

```sh
sudo -u family-meal -H ssh-keygen -t ed25519 -N "" -f /var/lib/family-meal/.ssh/id_ed25519
sudo -u family-meal -H tee /var/lib/family-meal/.ssh/config <<'EOF'
Host github.com
  HostName ssh.github.com
  Port 443
  User git
EOF
sudo -u family-meal -H sh -c 'ssh-keyscan -p 443 ssh.github.com >> ~/.ssh/known_hosts'
```

把 `id_ed25519.pub` 加到仓库的 Settings → Deploy keys（不勾选写权限），或 `gh repo deploy-key add id_ed25519.pub --repo laplacesc/family-meal --title <主机名>`。

以下命令都以 `family-meal` 用户执行（`sudo -u family-meal -H …`）：

```sh
git clone git@github.com:laplacesc/family-meal.git /srv/family-meal && cd /srv/family-meal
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

## 3. nginx 与证书

证书用 certbot 以 DNS-01 方式签发（主机 80 端口在备案前可能被拦截，不依赖 HTTP 校验）。DNS 托管在 DNSPod，certbot 的 manual hook `/usr/local/lib/family-meal/acme-dnspod` 调用 DNSPod API 增删 `_acme-challenge` TXT 记录，凭据在 `/etc/letsencrypt/dnspod.env`（`DNSPOD_SECRET_ID`、`DNSPOD_SECRET_KEY`、`DNSPOD_ZONE`，权限 600）。

```sh
sudo certbot certonly --manual --preferred-challenges dns-01 --key-type ecdsa \
  --manual-auth-hook '/usr/local/lib/family-meal/acme-dnspod auth' \
  --manual-cleanup-hook '/usr/local/lib/family-meal/acme-dnspod cleanup' \
  --deploy-hook 'systemctl reload nginx' -d api.example.com
```

`certbot.timer` 自动续期，续期后 reload nginx。

`/etc/nginx/sites-enabled/family-meal`：

```nginx
server {
  listen 443 ssl;
  listen [::]:443 ssl;
  http2 on;
  server_name api.example.com;
  ssl_certificate     /etc/letsencrypt/live/api.example.com/fullchain.pem;
  ssl_certificate_key /etc/letsencrypt/live/api.example.com/privkey.pem;
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_session_cache shared:SSL:10m;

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
  listen [::]:80;
  server_name api.example.com;
  return 301 https://$host$request_uri;
}
```

备案完成前，生产主机另有一个 `listen 80 default_server` 的 IP 直连 server 块，配置与上面的 `location /` 相同，供打开调试模式的真机联调。它走明文 HTTP，会话令牌可被截获；真机联调（任务 8.3）完成后删除。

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

```sh
sudo install -d -o family-meal -g family-meal /var/backups/family-meal
sudo -u family-meal -H sh -c 'echo "127.0.0.1:5432:family_meal:family_meal:<密码>" > ~/.pgpass && chmod 600 ~/.pgpass'
```

`pg_dump` 的主版本不能低于服务端，用主机自带的即可。备份目录另行同步到异地（如另一个 COS 桶）。图片只存在 COS，不在数据库备份内。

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

先备份，再以 `family-meal` 用户拉代码、构建、迁移：

```sh
sudo -u family-meal -H pg_dump --format=custom --dbname=postgres://family_meal@127.0.0.1/family_meal --file=/var/backups/family-meal/predeploy-$(date +%F-%H%M).dump
cd /srv/family-meal
sudo -u family-meal -H git pull --ff-only
sudo -u family-meal -H pnpm install --frozen-lockfile
sudo -u family-meal -H pnpm --filter @family-meal/server build
sudo -u family-meal -H pnpm --filter @family-meal/server db:migrate
sudo systemctl restart family-meal
curl -fsS https://api.example.com/healthz
```

`git -C /srv/family-meal log -1 --oneline` 即当前线上版本。
