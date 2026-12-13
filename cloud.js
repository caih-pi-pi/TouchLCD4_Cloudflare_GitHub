import { abortIfRequested, crc32 } from "./serial.js";

const deviceId = /^[0-9a-f]{12}$/;
const hexKey = /^[0-9a-f]{64}$/;
const jobStatuses = new Set(["queued", "processing", "downloading", "playing", "error"]);
const encoder = new TextEncoder();
const failureMessages = {
  connect: "开发板连不上素材服务器。请检查开发板的 Wi-Fi 后重新发布。",
  response: "素材服务器拒绝了下载，或返回的文件长度不符。请重新发布素材。",
  incomplete: "素材下载中断。请检查开发板的 Wi-Fi 后重新发布。",
  memory: "开发板内存不足，无法开始下载。请重启开发板后重试。",
  storage_unavailable: "开发板的素材存储未就绪。请通过 USB 查看设备日志。",
  upload_busy: "开发板正在接收另一份素材。请等当前传输结束后再发布。",
  upload_too_large: "素材超过开发板容量或格式限制。RGB565 图片需要升级固件，也可选择兼容 JPEG。",
  upload_open: "开发板无法打开素材文件。请通过 USB 查看设备日志。",
  upload_write: "开发板写入 Flash 失败。请通过 USB 查看设备日志。",
  upload_crc: "下载的素材未通过完整性校验。请重新发布。",
  upload_jpeg: "开发板无法解码素材的首帧。请重新转换为 480×480 JPEG 或 MJPEG 后发布。",
  upload_rgb565: "开发板收到的 RGB565 图片格式不完整。请重新转换并发布。",
  upload_video_deflate: "开发板无法完整解压视频。请重新转换并发布。",
  upload_backup: "开发板无法备份旧素材。请通过 USB 查看设备日志。",
  upload_commit: "开发板无法替换素材文件。请通过 USB 查看设备日志。",
  upload_display: "素材未能显示到屏幕上。请通过 USB 查看设备日志。",
  upload_playback_timeout: "播放器切换素材超时。请重新发布。",
  no_upload: "设备上的素材接收任务已结束。请重新发布。",
};

export function cloudFailureMessage(reason) {
  if (typeof reason === "string" && Object.hasOwn(failureMessages, reason)) {
    return failureMessages[reason];
  }
  return "设备未提供具体原因。可通过 USB 查看设备日志。";
}

export function cloudAvailable() {
  return globalThis.location?.protocol === "https:";
}

export function validCloudDevice(value) {
  return typeof value === "string" && deviceId.test(value);
}

export function validOperatorKey(value) {
  return typeof value === "string" && hexKey.test(value);
}

function validMqttUri(value) {
  if (typeof value !== "string" || value.length > 159) return false;
  try {
    const url = new URL(value);
    return /^[a-z0-9.-]+$/.test(url.hostname) && value === `wss://${url.hostname}/mqtt`;
  } catch {
    return false;
  }
}

async function requestCloud(id, key, action, { body, signal, headers, status = 200 } = {}) {
  if (!cloudAvailable()) throw new Error("请用本站的 HTTPS 网页进行云端发布和配网。");
  if (!validCloudDevice(id)) throw new Error("请输入 12 位小写十六进制设备 ID。");
  if (!validOperatorKey(key)) throw new Error("请输入 64 位小写十六进制操作密钥。");
  abortIfRequested(signal);
  let response;
  try {
    response = await fetch(`/api/devices/${id}/${action}`, {
      method: action === "status" ? "GET" : "POST",
      headers: { ...headers, Authorization: `Bearer ${key}` },
      body, signal, mode: "same-origin", redirect: "error", credentials: "omit", cache: "no-store",
    });
  } catch (error) {
    abortIfRequested(signal);
    throw new Error("暂时无法连接云端，请检查网页和网络。", { cause: error });
  }
  if (response.status === 401 || response.status === 403) throw new Error("操作密钥无效或没有权限。");
  if (response.status === 404) throw new Error("未找到设备或云端服务，请检查设备 ID 和网页地址。");
  if (response.status === 413) throw new Error("素材超过云端大小限制，请缩短视频或降低画质。");
  if (response.status === 429) throw new Error("提交太频繁，请稍后再试。");
  if (response.status === 503) throw new Error("云端服务暂不可用，请检查部署配置后再试。");
  if (response.status === 409) throw new Error("设备已有发布正在处理，请查询状态后再试。");
  if (response.status !== status) throw new Error(`云端请求失败（HTTP ${response.status}）。`);
  const type = response.headers.get("Content-Type") || "";
  if (!type.toLowerCase().startsWith("application/json")) throw new Error("此网页尚未接入云端 Worker。");
  return response.json().catch(() => { throw new Error("云端返回了无法读取的数据。"); });
}

function validJob(id) {
  return typeof id === "string" && /^[\w-]{1,96}$/.test(id);
}

export async function getCloudStatus(id, key, signal) {
  const value = await requestCloud(id, key, "status", { signal });
  if (typeof value?.online !== "boolean" ||
      (value.status === "idle" ? value.jobId !== null : !validJob(value.jobId) || !jobStatuses.has(value.status))) {
    throw new Error("云端返回了未知设备状态。");
  }
  return value;
}

export async function uploadCloudMedia(id, key, { kind, frames, total, downloadDisplay }, signal) {
  if (!["image", "video"].includes(kind) || !frames.length || !total) throw new Error("请先转换要发布的素材。");
  let checksum = 0;
  for (const frame of frames) checksum = crc32(frame, checksum);
  const checksumHex = checksum.toString(16).padStart(8, "0");
  const body = new Blob(frames, { type: "application/octet-stream" });
  if (body.size !== total) throw new Error("素材长度校验失败，请重新转换。");
  const headers = { "Content-Type": "application/octet-stream", "X-Media-Kind": kind, "X-Media-CRC32": checksumHex };
  if (downloadDisplay) headers["X-Download-Display"] = downloadDisplay;
  const value = await requestCloud(id, key, "media", {
    body, signal, status: 202, headers,
  });
  if (!validJob(value?.jobId) || !jobStatuses.has(value.status)) throw new Error("云端未返回有效的发布任务。");
  return value;
}

export async function getSerialCloudDevice(session, signal) {
  const line = await session.command("CLOUD_INFO", value => value.startsWith("CLOUD_INFO "), {
    timeout: 3000, signal,
  }).catch(error => {
    if (error.deviceError || error.name === "TimeoutError") throw new Error("设备未响应云端命令，请先通过 USB 升级播放器固件。");
    throw error;
  });
  const id = line.slice("CLOUD_INFO ".length);
  if (!validCloudDevice(id)) throw new Error("开发板返回了无效的设备 ID。");
  return id;
}

function base64(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

export function encodeWifi(name, password, scannedSsid) {
  const ssid = scannedSsid ? Uint8Array.from(atob(scannedSsid), (char) => char.charCodeAt(0)) : encoder.encode(name);
  const key = encoder.encode(password);
  if (ssid.length < 1 || ssid.length > 32 || ssid.includes(0)) throw new Error("Wi‑Fi 名称须为 1 至 32 字节。");
  if (password.includes("\0") ||
      (key.length !== 0 && !(key.length >= 8 && key.length <= 63) && !/^[a-f0-9]{64}$/i.test(password))) {
    throw new Error("Wi‑Fi 密码须为 8 至 63 个 UTF‑8 字节或 64 位十六进制。开放网络请留空。");
  }
  return `${base64(ssid)} ${key.length ? base64(key) : "-"}`;
}

export async function provisionCloudDevice(session, id, operatorKey, wifi, signal) {
  const provision = await requestCloud(id, operatorKey, "provision", { signal });
  if (!hexKey.test(provision?.token || "") || !validMqttUri(provision.mqttUri)) {
    throw new Error("云端返回的设备凭据或 MQTT 地址无效。");
  }
  await session.command(`CLOUD_CONFIG ${wifi} ${provision.mqttUri} ${provision.token}`, line => line === "CLOUD_CONFIG_OK", {
    timeout: 10000, signal,
  }).catch(error => {
    const errors = {
      "ERROR cloud_ssid": "设备拒绝了 Wi‑Fi 名称。",
      "ERROR cloud_password": "设备拒绝了 Wi‑Fi 密码。",
      "ERROR cloud_busy": "开发板正在处理另一个操作，请稍后再试。",
      "ERROR cloud_storage": "设备无法保存云端设置。",
    };
    if (error.deviceError) throw new Error(errors[error.message] || "设备无法应用云端设置，请确认已升级固件。");
    throw error;
  });
}
