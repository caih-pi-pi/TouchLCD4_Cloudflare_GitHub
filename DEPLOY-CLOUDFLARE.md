# 用 GitHub 部署 TouchLCD4 到 Cloudflare Free

网页、MQTT Broker 和素材 API 在同一个 Worker 域名。Durable Object 接收 MQTT 3.1.1 over WSS，私有 R2 存放图片和视频。设备上线后可跨网络收片，电脑关机后云端服务照常运行。可直接用 Cloudflare 提供的 `workers.dev` HTTPS 地址。

## 1. 创建私有 R2 桶

1. 进入 Cloudflare 控制台，打开 **Storage & databases → R2 → Overview**。如果还没有 R2 订阅，先完成 R2 的开通流程。Workers Free 可配合 R2 Standard 的免费额度使用，超过额度会按用量计费。
2. 点 **Create bucket**，桶名填 `touchlcd4-media`，存储类别选 **Standard**，位置可保留自动选择。
3. 保持桶的公开访问关闭。`wrangler.jsonc` 已把该桶绑定为 `MEDIA`，因此无需创建 R2 API 密钥、开启 `r2.dev` 或配置 CORS。若使用已有桶，请把配置中的 `bucket_name` 改成实际名字。

R2 Standard 每月免费额度为 10 GB-month、100 万次 A 类操作和 1,000 万次 B 类操作。每台设备默认保留当前任务的素材，下一次上传成功后替换。 [R2 开通](https://developers.cloudflare.com/r2/get-started/) · [R2 计费](https://developers.cloudflare.com/r2/pricing/)

## 2. 创建 GitHub 仓库并连接 Worker

1. 在 GitHub 创建一个空的 **私有仓库**。将 `TouchLCD4_WebFlasher` 的源码放在仓库根目录。若使用交付的 GitHub ZIP，请解压后上传里面的文件和目录，保留 `cloud/` 目录及 `firmware.json`。其中包含编译好的 USB 固件，上传到 GitHub 后可直接随网页构建。排除 `node_modules/`、`dist/`、`.wrangler/`、`.dev.vars*` 和临时文件。
2. 在 Cloudflare 打开 **Workers & Pages → Create application**，选择 **导入 GitHub 仓库**，授权刚才的仓库，然后选择创建 **Worker**。如已有 Worker，可在该 Worker 的 **Settings → Build** 连接 GitHub。此前如果建的是 Pages，可继续保留旧站，并新建一个 Worker。
3. 使用下表中的设置，发起部署。

| 配置项 | 值 |
| --- | --- |
| Worker 名称 | `touchlcd4-cloudflare-github`，以 `wrangler.jsonc` 的 `name` 为准 |
| 生产分支 | `main`，或实际存放源码的主分支 |
| Root directory | 源码在仓库根目录时留空，若保留外层目录则填 `TouchLCD4_WebFlasher` |
| Build command | `npm run build:cloud` |
| Deploy command | `npx wrangler deploy` |
| 预览构建 | 可关闭，日常只部署生产分支 |

`wrangler.jsonc` 会自动创建 SQLite Durable Object 命名空间并绑定 R2。部署完成后打开 Worker 的 **Settings → Domains & Routes**，确认 `workers.dev` 地址已启用。后续推送到生产分支会触发自动部署。 [GitHub 集成](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/) · [Workers Builds 设置](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)

也可以用 Git 上传。解压到一个新目录，在该目录内打开 PowerShell，把下面的仓库地址换成 GitHub **Quick Setup** 上的 HTTPS 地址。新仓库请保持为空，首次推送时按 Git 提示登录。

```powershell
git init -b main
git add .
git commit -m "Add TouchLCD4 Cloudflare player"
git remote add origin https://github.com/YOUR-ACCOUNT/YOUR-REPO.git
git push -u origin main
```

## 3. 配置运行时密钥

在 PowerShell 运行下列命令，每次会生成一串 64 位小写十六进制字符。运行两次并把两个值分别存进密码管理器。

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

在 Worker 的 **Settings → Variables and Secrets → Add** 中添加两项，类型都选 **Secret**。

| 名称 | 用途 |
| --- | --- |
| `OPERATOR_KEY` | 网页的操作密钥，供你登录控制台、配对设备和上传素材 |
| `DEVICE_KEY` | Worker 用来派生各台设备独立的连接口令，由 Worker 保管 |

保存或部署设置后访问 `https://你的Worker地址/api/health`，显示 `{"ready":true}` 即可进行 USB 配置。密钥应填在 Worker 运行时设置里，网页只需要 `OPERATOR_KEY`。更换 `DEVICE_KEY` 后，开发板需要重新通过 USB 配置。 [Workers Secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

## 4. 用同一个 Wi-Fi 配网并换片

1. 电脑保持连在当前 Wi-Fi，开发板插 USB。在桌面的 Chrome 或 Edge 打开 Worker 地址，允许网页访问开发板串口。
2. 旧固件先切到 **USB 串口**，点击 **智能连接**。展开 **固件与日志**，对已识别的协议 2 播放器选择升级，会保留原来的素材。首装或修复会初始化素材区。确认板卡为微雪 ESP32-S3-Touch-LCD-4 V4（16 MB Flash）。
3. 打开 **云端 MQTT**，填写 `OPERATOR_KEY`。展开 **USB 首次配网**，点击 **连接 USB 并读取设备 ID**，扫描并选中附近的 Wi-Fi，或手动填写名称。填写 Wi-Fi 密码后点击 **写入云端设置**。ESP32-S3 使用 **2.4 GHz** Wi-Fi，可以和电脑共用双频路由器。Wi-Fi 密码只经 USB 写入设备。
4. 写入云端设置后设备会自动重启。等页面显示设备在线，再选择图片或视频，按预览裁剪到 **480 × 480**，点击 **发布到设备**。显示 **正在播放** 后，可以拔掉电脑数据线，改用独立供电。也可换到手机移动网络验证远程上传。

固件升级使用 USB。云端换片由 MQTT 即时派发，设备确认接单后暂停 MQTT，通过 HTTPS 下载，再重连回报播放结果。配网统一使用 `wrangler.jsonc` 中 `DEVICE_ORIGIN` 指定的设备入口。单个素材转换预算为 **5 MiB**。设备离线时只排队最新一次上传，上线后开始下载。下载完成并通过 CRC32 校验后才更换本机素材。

USB 也可传输素材。如需清除设备的云端配置，可在 USB 串口监视器用 `115200` 波特率发送 `CLOUD_DISABLE` 并以换行结束。设备重启后可从网页重新配网。

## 排查

| 现象 | 检查 |
| --- | --- |
| 首次部署提示桶不存在 | 检查桶和 Worker 是否位于同一 Cloudflare 账户，桶名是否与配置一致 |
| `/api/health` 显示 `ready:false` | 两个运行时 Secret 都应为 64 位小写十六进制字符 |
| 网页显示串口固件不支持配网 | 先烧录当前网页内置的 V4 固件，刷新页面再连接 |
| Wi-Fi 已连但 MQTT 一直离线 | 查串口日志，确认板子可访问 Worker HTTPS、DNS 和用于 TLS 校时的 NTP。若刚更换 Worker 域名或 `DEVICE_KEY`，重新 USB 配置 |
| 素材排队后迟迟未播放 | 确认设备已上线。若提示失败，先用一张小图片测试，再试较短视频 |

用于设备控制的 Broker 实现了本项目所需的 MQTT 3.1.1、QoS 0 和认证主题，由 Durable Object 保存待播任务。浏览器轮询状态，开发板重连后补收待播任务。Workers Free 的请求和 Durable Objects 有用量上限。 [Durable Objects 配额](https://developers.cloudflare.com/durable-objects/platform/pricing/)
