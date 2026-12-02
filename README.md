# TouchLCD4 素材播放器

用 Cloudflare MQTT、蓝牙、同一局域网或 USB 给微雪 **ESP32-S3-Touch-LCD-4 V4** 换图片和视频。页面在浏览器里裁剪和转换素材，开发板收到完整素材并校验后显示图片或循环播放视频。

![TouchLCD4 网页烧录器界面](./assets/preview.png)

## 使用

1. 用支持 Web Bluetooth 的 Chrome 或 Edge 打开网页，选择 **蓝牙 → 连接蓝牙**，在浏览器或系统弹窗中选择 TouchLCD4 并完成配对。
2. 选择或拖入图片或视频。拖动方框并调整缩放，右侧画面预览输出的 **480 × 480** 区域。视频可另设开始时间和时长并播放预览。
3. 点击 **上传并播放**。图片保持显示，视频以 15 fps 无声循环。默认从开头截取最多 30 秒。

支持浏览器可解码的 JPG、PNG、WebP、MP4、WebM、MOV 和 MJPEG AVI。图片以 JPEG 保存。视频以 MJPEG 保存，转换预算最多 5 MiB，同时受设备剩余空间限制。

### 传输方式

- **云端 MQTT** 适合远程换片。先通过 USB 配网一次，再通过网页上传素材到私有 R2。MQTT 通知设备下载并回报播放状态。请按 [Cloudflare Free 部署指南](./DEPLOY-CLOUDFLARE.md) 发布网页和 MQTT 服务。
- **蓝牙**是默认入口。蓝牙发送素材可能比 Wi-Fi 花更久，适合图片和短片。在 Windows、macOS 或 Android 上使用支持 Web Bluetooth 的 Chrome 或 Edge。iPhone Safari 没有这个网页蓝牙入口。
- **Wi-Fi 极速**由蓝牙读取设备的 Wi-Fi 状态。板子尚未联网时，在 **让开发板加入 Wi-Fi** 中填写支持 2.4 GHz 的 Wi-Fi 名称和密码。让手机或电脑留在同一局域网，然后点击 **检测并启用**。浏览器要求本地网络权限时选择允许。访客 Wi-Fi 的设备隔离可能阻止同网通信，此时可切回蓝牙或 USB。
- **USB 串口**适用于桌面 Chrome 或 Edge。打开对应标签，点击 **智能连接** 授权串口。多台设备匹配时，可展开 **串口设置** 指定一台。

### 安装或升级硬件固件

蓝牙与 Wi-Fi 需要无线版固件。用随项目单独提供的内置固件 HTML 连接 USB，打开 **固件与日志**。识别到现有协议 2 播放器时，**升级播放器固件**只写应用分区，保留旧素材。全新安装或修复会重建素材分区。固件适用于使用 CH32V003 的微雪 V4 板卡（16 MB Flash）。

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
| `app.js`、`ports.js` | 页面流程与串口选择 |
| `ble.js`、`lan.js`、`serial.js` | 蓝牙、Wi-Fi 和 USB 传输 |
| `crop.js`、`video.js` | 裁剪、预览和编码 |
| `build.mjs`、`serve.mjs` | 离线 HTML 构建与本地预览 |

## 发布

以此目录作为 GitHub 仓库的根目录。从干净的检出运行 `npm ci` 和 `npm run build`，将 `dist/index.html` 和 `THIRD_PARTY_NOTICES.txt` 随网页发布包提供。公开分发内置固件版时，请同时准备对应固件源码、构建说明和依赖许可材料。

网页依赖的许可文本见 [第三方许可说明](./THIRD_PARTY_NOTICES.txt)。

## 发布本地传输版

若仅使用蓝牙、局域网和 USB 传素材，可用 `npm run build:web` 生成静态网页并把 `dist/` 上传到 Pages。这个产物省略内置固件。部署完整网页、USB 固件烧录和 MQTT 服务时，使用 [Cloudflare Free 部署指南](./DEPLOY-CLOUDFLARE.md)。
