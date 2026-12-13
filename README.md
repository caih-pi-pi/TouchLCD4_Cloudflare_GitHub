# TouchLCD4 素材播放器

用 Cloudflare MQTT 给微雪 **ESP32-S3-Touch-LCD-4 V4** 换图片和视频。USB 串口用于烧录固件、首次配网和本地测试。页面在浏览器里裁剪和转换素材，开发板收到完整素材并校验后显示图片或循环播放视频。

## 使用

1. 用桌面 Chrome 或 Edge 打开已部署的 HTTPS 网页。首次使用时通过 USB 连接设备，在 **云端 MQTT → USB 首次配网** 中扫描附近的 2.4 GHz Wi-Fi，或手动输入网络名称和密码。
2. 选择或拖入图片或视频。拖动方框并调整缩放，右侧画面预览输出的 **480 × 480** 区域。视频可另设开始时间和时长并播放预览。
3. 设备上线后点击 **发布到设备**。图片保持显示，视频无声循环。网页可选 5–24 fps，默认 15 fps，默认从开头截取最多 30 秒。自选帧率需要新版设备固件。

支持浏览器可解码的 JPG、PNG、WebP、MP4、WebM、MOV 和 MJPEG AVI。图片默认以屏幕原生 RGB565 传输，480×480 原图可逐像素显示。确认设备支持后，网页会在压缩更小时自动使用无损 DEFLATE。旧版固件可选 JPEG。视频以 MJPEG 保存，转换预算最多 5 MiB，同时受设备剩余空间限制。

设备支持时，网页会试压缩 MJPEG。带上压缩文件头后至少节省 5% 且至少节省 1 KiB，才在 MQTT 与 USB 传输中使用 DEFLATE。设备解压校验后保存原 MJPEG，保留所选帧率和画质。

### 传输方式

- **云端 MQTT** 适合远程换片。先通过 USB 配网一次，再通过网页上传素材到私有 R2。MQTT 通知设备下载并回报播放状态。请按 [Cloudflare Free 部署指南](./DEPLOY-CLOUDFLARE.md) 发布网页和 MQTT 服务。
- **USB 串口**适用于桌面 Chrome 或 Edge。打开对应标签，点击 **智能连接** 授权串口，即可烧录和测试素材。多台设备匹配时，可展开 **串口设置** 指定一台。

云端发布时可选设备下载画面，包括关闭背光、角落进度条和角落速度。角落模式在内存足够时先接收进 PSRAM，再关闭背光写入 Flash。内存不足时使用关闭背光模式。

### 安装或升级硬件固件

用内置固件的 HTML 连接 USB，打开 **固件与日志**。识别到现有协议 2 播放器时，**升级播放器固件**校验分区表后只写应用分区，并验证写入结果。升级保留配网和素材。全新安装或修复会重建素材分区。固件适用于使用 CH32V003 的微雪 V4 板卡（16 MB Flash）。

## 本地构建

在项目目录中运行以下命令。

```sh
npm ci
npm run build
npm run dev
```

构建产物位于 `dist/index.html`，可直接用浏览器打开。`npm run dev` 提供预览地址 `http://127.0.0.1:8785`。如果项目目录中有本地 `firmware.json`，构建时会自动嵌入固件。修改源码后重新构建即可刷新 HTML。

| 文件 | 用途 |
| --- | --- |
| `index.template.html`、`styles.css` | 布局与样式 |
| `app.js`、`ports.js`、`flash.js` | 页面流程、串口选择与固件烧录 |
| `cloud.js`、`serial.js`、`wifi-scan.js` | 云端发布、USB 串口和 Wi-Fi 扫描 |
| `crop.js`、`video.js` | 裁剪、预览和编码 |
| `build.mjs`、`serve.mjs` | 离线 HTML 构建与本地预览 |

## 发布

以此目录作为 GitHub 仓库的根目录。从干净的检出运行 `npm ci` 和 `npm run build`，将 `dist/index.html` 和 `THIRD_PARTY_NOTICES.txt` 随网页发布包提供。公开分发内置固件版时，请同时准备对应固件源码、构建说明和依赖许可材料。

网页依赖的许可文本见 [第三方许可说明](./THIRD_PARTY_NOTICES.txt)。

## 发布本地传输版

仅做 USB 素材测试时，可用 `npm run build:web` 生成静态网页。需要在网页里烧录固件和通过 MQTT 换片时，请按 [Cloudflare Free 部署指南](./DEPLOY-CLOUDFLARE.md) 构建并部署。
