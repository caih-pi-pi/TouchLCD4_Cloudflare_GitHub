import { ESPLoader, Transport } from "esptool-js";
import SparkMD5 from "spark-md5";
import { SerialSession, probePlayer, uploadVideo, delay, abortIfRequested } from "./serial.js";
import { BleSession } from "./ble.js";
import { probeLan, uploadLan } from "./lan.js";
import {
  cloudAvailable, encodeWifi, getCloudStatus, getSerialCloudDevice, provisionCloudDevice,
  uploadCloudMedia, validCloudDevice, validOperatorKey,
} from "./cloud.js";
import { prepareVideo, DEFAULT_VIDEO_BUDGET } from "./video.js";
import { createCropEditor } from "./crop.js";
import { PORT_FILTERS, candidatePorts, portKey, portLabel } from "./ports.js";

const $ = (id) => document.getElementById(id);
const firmware = __EMBEDDED_FIRMWARE__;
const supported = Boolean(window.isSecureContext && navigator.serial);
const supportsBle = Boolean(window.isSecureContext && navigator.bluetooth?.requestDevice);
const state = {
  ports: [], port: null, session: null, info: null, source: null,
  prepared: null, busy: "", controller: null,
  selectedPort: null, portResults: new Map(), autoSuppressed: false,
  mode: "ble", ble: null, bleInfo: null, lanPeer: null, lanInfo: null,
};
let discovery;
let autoTimer;
let autoPending = false;
let portScanVersion = 0;
let cloudMonitor;
function savedPreference(key, fallback = "") {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function savePreference(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
let rememberedPort = savedPreference("touchlcd4.verifiedUsb");
const logLines = [];
const cropEditor = createCropEditor($, { onChange: invalidateMedia, onError: showError });

function log(text) {
  const line = String(text).trim();
  if (!line) return;
  logLines.push(`[${new Date().toLocaleTimeString("zh-CN", { hour12: false })}] ${line}`);
  if (logLines.length > 160) logLines.shift();
  $("log").textContent = logLines.join("\n");
  $("log").scrollTop = $("log").scrollHeight;
}

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function progress(fraction, label) {
  $("progress").value = Math.max(0, Math.min(1, fraction));
  $("progressLabel").textContent = `${Math.round(fraction * 100)}%`;
  $("stageLabel").textContent = label;
}

function showError(error) {
  const text = error?.message || String(error);
  $("errorMessage").textContent = text;
  $("errorMessage").hidden = false;
  log(text);
}

function clearError() {
  $("errorMessage").hidden = true;
  $("errorMessage").textContent = "";
}

function settings() {
  return { start: Number($("startInput").value), duration: Number($("durationInput").value),
    quality: Number($("qualityInput").value) };
}

function activeInfo() {
  if (state.mode === "ble") return state.ble?.connected ? state.bleInfo : null;
  if (state.mode === "lan") return state.lanInfo;
  return state.mode === "usb" && isConnected() ? state.info : null;
}

function cloudKey() {
  return $("cloudOperatorKey").value.trim();
}

function cloudCredentials() {
  const id = $("cloudDeviceId").value.trim();
  const key = cloudKey();
  return cloudAvailable() && validCloudDevice(id) && validOperatorKey(key) ? { id, key } : null;
}

function refreshControls() {
  const busy = Boolean(state.busy);
  const connected = isConnected();
  const info = activeInfo();
  const canUpload = state.mode === "cloud" ? Boolean(cloudCredentials()) : info?.display && info?.storage;
  for (const id of ["connectButton", "scanButton", "manualPortButton", "portSelect"]) {
    $(id).disabled = !supported || busy || connected;
  }
  $("connectButton").hidden = Boolean(state.port) && state.portResults.get(state.port) !== "unavailable";
  $("disconnectButton").disabled = busy || !state.port;
  $("disconnectButton").hidden = !state.port;
  $("autoConnectInput").disabled = !supported;
  $("connectButton").textContent = state.selectedPort ? "连接所选设备" : "智能连接";
  $("installButton").disabled = !firmware || !supported || busy || !state.port || state.mode !== "usb";
  $("installButton").textContent = state.info?.protocol === 2 ? "升级播放器固件" : "安装／修复播放器固件";
  $("videoInput").disabled = busy;
  $("chooseVideoButton").disabled = busy;
  cropEditor.setBusy(busy);
  for (const id of ["startInput", "durationInput", "qualityInput"]) $(id).disabled = busy;
  $("prepareButton").disabled = busy || !state.source;
  $("uploadButton").disabled = busy || !state.source || !canUpload;
  $("uploadButton").textContent = state.mode === "cloud" ? "发布到设备" : "上传并播放";
  $("downloadButton").disabled = busy || !state.prepared;
  $("cancelButton").disabled = !["prepare", "upload"].includes(state.busy);
  $("cancelButton").hidden = $("cancelButton").disabled;
  $("connectionDot").className = `status-dot ${busy ? "busy" : connected ? "connected" : ""}`;
  refreshWirelessControls(busy);
  refreshCloudControls(busy, connected);
}

function refreshCloudControls(busy, connected) {
  const available = cloudAvailable();
  $("cloudContext").hidden = available;
  for (const id of ["cloudDeviceId", "cloudOperatorKey"]) $(id).disabled = busy || !available;
  for (const id of ["cloudWifiSsid", "cloudWifiKey"]) $(id).disabled = busy || !available || !supported;
  $("cloudCheck").disabled = busy || !cloudCredentials();
  $("cloudUsbConnect").disabled = busy || !available || !supported;
  $("cloudUsbConnect").textContent = connected ? "读取 USB 设备 ID" : "连接 USB 并读取设备 ID";
  $("cloudProvision").disabled = busy || !available || !connected || !validOperatorKey(cloudKey());
  $("usbCloudGuide").hidden = !available;
  $("usbCloudGuide").disabled = busy;
}

function refreshWirelessControls(busy) {
  const hasBle = Boolean(state.ble?.connected);
  for (const button of document.querySelectorAll("[data-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === state.mode));
    button.disabled = busy;
    $(`${button.dataset.mode}Panel`).hidden = button.dataset.mode !== state.mode;
  }
  $("bleConnect").hidden = hasBle;
  $("bleConnect").disabled = busy || !supportsBle;
  $("bleDisconnect").hidden = !hasBle;
  $("bleDisconnect").disabled = busy;
  $("bleDot").classList.toggle("connected", hasBle);
  $("lanDot").classList.toggle("connected", Boolean(state.lanInfo));
  $("wifiGuide").hidden = !hasBle;
  $("wifiGuide").disabled = busy;
  $("guideConnect").hidden = hasBle;
  $("guideConnect").disabled = busy || !supportsBle;
  $("wifiSetup").hidden = !hasBle;
  $("wifiRefresh").hidden = !hasBle;
  $("wifiRefresh").disabled = busy;
  for (const id of ["wifiSsid", "wifiPassword", "wifiJoin"]) $(id).disabled = busy;
  $("lanVerify").hidden = !state.lanPeer;
  $("lanVerify").disabled = busy;
  $("lanVerify").textContent = state.lanInfo ? "重新检测" : "检测并启用";
}

function selectMode(mode) {
  if (state.busy) return;
  if (mode !== "cloud") stopCloudMonitor();
  state.mode = mode;
  clearError();
  refreshControls();
  if (mode === "usb") scheduleAutoDetect(0);
}

function renderCloudStatus({ online, jobId, status } = {}) {
  const titles = { idle: "暂无发布任务", queued: "已排队", processing: "设备处理中",
    downloading: "设备正在下载", playing: "正在播放", error: "设备处理失败" };
  const device = typeof online === "boolean" ? (online ? "设备在线" : "设备离线") : "等待查询设备";
  let job = titles[status] || "填写设备 ID 和操作密钥后查询。";
  if (status === "queued" && online === false) job = "已排队，设备上线后处理";
  if (jobId) job += ` · 任务 ${jobId}`;
  if ($("cloudState").textContent !== device) $("cloudState").textContent = device;
  if ($("cloudJob").textContent !== job) $("cloudJob").textContent = job;
  $("cloudDot").classList.toggle("connected", online === true);
}

function stopCloudMonitor() {
  if (!cloudMonitor) return;
  cloudMonitor.controller.abort();
  clearTimeout(cloudMonitor.timer);
  cloudMonitor = null;
}

function monitorCloud({ id, key }) {
  stopCloudMonitor();
  const monitor = { controller: new AbortController(), timer: null };
  cloudMonitor = monitor;
  const { signal } = monitor.controller;
  async function tick() {
    try {
      const update = await getCloudStatus(id, key, signal);
      if (signal.aborted) return;
      renderCloudStatus(update);
      monitor.timer = setTimeout(tick, document.hidden ? 12000 : 4000);
    } catch (error) {
      if (signal.aborted) return;
      stopCloudMonitor();
      $("cloudDot").classList.remove("connected");
      $("cloudState").textContent = "状态查询中断";
      $("cloudJob").textContent = error.message;
    }
  }
  monitor.timer = setTimeout(tick, 1500);
}

async function checkCloud() {
  const credentials = cloudCredentials();
  if (!credentials) return;
  await runAction("cloud-status", async (signal) => {
    stopCloudMonitor();
    $("cloudState").textContent = "正在查询…";
    try {
      renderCloudStatus(await getCloudStatus(credentials.id, credentials.key, signal));
      monitorCloud(credentials);
    } catch (error) {
      renderCloudStatus();
      throw error;
    }
  });
}

function setCloudDevice(id) {
  if ($("cloudDeviceId").value === id) return;
  $("cloudDeviceId").value = id;
  stopCloudMonitor();
  renderCloudStatus();
}

async function connectCloudUsb() {
  if (state.busy || !cloudAvailable() || !supported) return;
  if (!isConnected()) await connectDevice("manual");
  if (!isConnected()) return;
  await runAction("cloud-usb", async (signal) => {
    setCloudDevice(await getSerialCloudDevice(state.session, signal));
    $("cloudSetupHint").textContent = "已读取设备 ID。填写操作密钥和 2.4 GHz Wi‑Fi 后写入设置。";
    progress(0, "已读取 USB 设备 ID");
  });
}

async function configureCloudUsb(event) {
  event.preventDefault();
  if (state.busy || !cloudAvailable() || !isConnected()) return;
  const key = cloudKey();
  if (!validOperatorKey(key)) return;
  await runAction("cloud-usb", async (signal) => {
    try {
      const wifi = encodeWifi($("cloudWifiSsid").value, $("cloudWifiKey").value);
      progress(0, "正在读取 USB 设备并写入云端设置…");
      const id = await getSerialCloudDevice(state.session, signal);
      setCloudDevice(id);
      await provisionCloudDevice(state.session, id, key, wifi, signal);
      $("cloudSetupHint").textContent = "设置已写入，设备正在连接 Wi‑Fi 和云端。";
      progress(1, "已写入云端设置，等待设备上线");
      monitorCloud({ id, key });
    } finally {
      $("cloudWifiKey").value = "";
    }
  });
}

function setLanPeer(peer) {
  state.lanPeer = peer?.ip && peer.token ? { ip: peer.ip, token: peer.token } : null;
  state.lanInfo = null;
  const online = Boolean(state.lanPeer);
  $("lanStatus").textContent = online ? "板子已连接 Wi-Fi" :
    state.ble?.connected ? "板子还未加入 Wi-Fi" : "等待蓝牙引导";
  $("lanDetails").textContent = online ? `${peer.ip} · 请让手机或电脑保持在同一局域网。` :
    state.ble?.connected ? "输入当前 Wi-Fi 的名称和密码。" : "通过蓝牙获取板子的 Wi-Fi 状态。";
  $("wifiSetup").open = state.ble?.connected && !online;
}

function clearBle() {
  state.ble = state.bleInfo = null;
  $("bleStatus").textContent = "等待蓝牙连接";
  $("bleDetails").textContent = "选择 TouchLCD4 播放器。";
  $("wifiPassword").value = "";
  setLanPeer(null);
  refreshControls();
}

async function connectBluetooth() {
  if (state.busy || !supportsBle || state.ble?.connected) return;
  await runAction("ble-connect", async (signal) => {
    $("bleStatus").textContent = "等待选择设备";
    let session;
    try {
      session = await BleSession.connect({
        signal,
        onStage: (stage) => {
          $("bleStatus").textContent = stage === "reconnecting" ? "正在重新连接" : "正在验证系统配对";
          $("bleDetails").textContent = "若系统弹出 TouchLCD4 配对提示，请完成配对。";
        },
        onDisconnect: () => {
          if (state.ble !== session) return;
          if (["ble", "lan"].includes(state.mode)) state.controller?.abort();
          clearBle();
          log("蓝牙已断开");
        },
      });
      state.ble = session;
      state.bleInfo = session.initialInfo;
      $("bleStatus").textContent = "蓝牙已连接";
      $("bleDetails").textContent = state.bleInfo.display && state.bleInfo.storage
        ? `${session.device.name || "TouchLCD4"} · 可上传 ${formatBytes(state.bleInfo.upload_max)}`
        : "开发板显示或存储未就绪";
      if (state.bleInfo.wireless === 1) {
        try {
          setLanPeer(await session.wifiStatus({ signal }));
          if (state.lanPeer) $("bleDetails").textContent += " · 可启用 Wi-Fi 极速";
        } catch (error) {
          setLanPeer(null);
          if (error.name !== "AbortError") log("暂未读取到开发板的 Wi-Fi 状态");
        }
      }
      abortIfRequested(signal);
      progress(0, "蓝牙设备已就绪");
    } catch (error) {
      clearBle();
      await session?.close();
      if (error.name === "NotFoundError") {
        progress(0, "已取消蓝牙设备选择");
        return;
      }
      throw error;
    }
  });
}

async function joinWifi(event) {
  event.preventDefault();
  if (state.busy || !state.ble?.connected) return;
  const ssid = $("wifiSsid").value;
  const password = $("wifiPassword").value;
  await runAction("wifi", async (signal) => {
    setLanPeer(null);
    $("lanStatus").textContent = "正在连接 Wi-Fi";
    progress(0, "正在通过蓝牙给开发板配网…");
    try {
      setLanPeer(await state.ble.joinWifi(ssid, password, { signal }));
      if (!state.lanPeer) throw new Error("开发板未取得 Wi-Fi 地址");
      progress(0, "配网成功，点击“检测并启用”测试局域网");
    } catch (error) {
      setLanPeer(null);
      throw error;
    } finally {
      $("wifiPassword").value = "";
    }
  });
}

async function verifyLan() {
  if (!state.lanPeer) return;
  await runAction("lan-check", async (signal) => {
    state.lanInfo = null;
    $("lanStatus").textContent = "正在检测局域网";
    progress(0, "请按浏览器提示允许访问本地网络");
    try {
      const info = await probeLan(state.lanPeer, signal);
      if (!info.display || !info.storage) throw new Error("开发板显示或存储未就绪");
      state.lanInfo = info;
      $("lanStatus").textContent = "Wi-Fi 极速已启用";
      $("lanDetails").textContent = `${state.lanPeer.ip} · 可上传 ${formatBytes(info.upload_max)}`;
      progress(0, "同一局域网已验证");
    } catch (error) {
      $("lanStatus").textContent = "局域网暂不可达";
      $("lanDetails").textContent = "请检查 Wi-Fi 和本地网络权限，也可切回蓝牙或串口上传。";
      throw error;
    }
  });
}

function isConnected() {
  const { session } = state;
  return Boolean(session && !session.failure && !session.closing);
}

function showConnection(title, details, hint = "") {
  $("deviceStatus").textContent = title;
  $("deviceDetails").textContent = details;
  $("portHint").textContent = hint;
}

function showDevice() {
  if (!state.info) return;
  const info = state.info;
  const capacity = info.protocol === 2 ? `可上传 ${formatBytes(info.upload_max)}` : "旧版播放器";
  showConnection(info.display && info.storage ? "播放器已连接" : "设备需要初始化",
    `微雪 V${info.revision} · 480×480 · ${capacity}`);
}

function renderPorts() {
  const select = $("portSelect");
  select.replaceChildren(new Option("智能匹配配套播放器", ""));
  state.ports.forEach((port, index) => {
    select.add(new Option(portLabel(port, index, state.portResults.get(port)), String(index)));
  });
  const selected = state.ports.indexOf(state.selectedPort || state.port);
  select.value = selected < 0 ? "" : String(selected);
}

async function scanPorts() {
  if (!supported) return;
  const version = ++portScanVersion;
  const ports = await navigator.serial.getPorts();
  if (version !== portScanVersion) return;
  state.ports = ports.filter((port) => port.connected !== false);
  if (state.selectedPort && !state.ports.includes(state.selectedPort)) state.selectedPort = null;
  for (const port of state.portResults.keys()) {
    if (!state.ports.includes(port)) state.portResults.delete(port);
  }
  renderPorts();
}

function serialLog(line) {
  if (!line.startsWith("ACK ") && !line.startsWith("PLAY_STATS") &&
      !line.startsWith("TIMING ") && !line.startsWith("CLOUD_CONFIG ") && !line.startsWith("{")) log(line);
}

async function inspectPort(port, options) {
  const session = new SerialSession(port);
  try {
    await session.open();
    const info = await probePlayer(session, options);
    if (session.failure) throw session.failure;
    state.portResults.set(port, "verified");
    return { port, session, info };
  } catch (error) {
    if (error.name !== "AbortError") {
      state.portResults.set(port, session.writer ? "unmatched" : "unavailable");
    }
    await session.close();
    throw error;
  }
}

function usePlayer({ port, session, info }) {
  Object.assign(state, { port, session, info });
  session.onLine = serialLog;
  rememberedPort = portKey(port);
  if (rememberedPort) savePreference("touchlcd4.verifiedUsb", rememberedPort);
  clearError();
  showDevice();
  log(`已识别 ${info.board}，协议 ${info.protocol}`);
}

async function openPlayer() {
  const port = state.port;
  try {
    const player = await inspectPort(port);
    // Unplugging while the handshake is in flight clears the chosen port.
    if (state.port === port) usePlayer(player);
    else await player.session.close();
  } catch (error) {
    if (state.port !== port) return;
    if (state.portResults.get(port) === "unavailable") throw error;
    showConnection("串口已选择，待安装播放器", "确认板卡为微雪 V4 后，可安装播放器固件。");
    log(error.message);
  }
}

async function closePlayer() {
  const session = state.session;
  state.session = state.info = null;
  await session?.close();
}

function canAutoDetect() {
  return state.mode === "usb" && supported && $("autoConnectInput").checked &&
    !state.autoSuppressed && !state.selectedPort;
}

function scheduleAutoDetect(milliseconds = 600) {
  if (!canAutoDetect()) return;
  autoPending = true;
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => {
    if (state.busy) return; // The operation's finally block resumes discovery.
    autoPending = false;
    connectDevice("auto").catch(showError);
  }, milliseconds);
}

function resumeAutoDetect() {
  if (autoPending) scheduleAutoDetect(300);
}

async function discoverPlayer(candidates, signal) {
  const matches = [];
  try {
    for (const [index, port] of candidates.entries()) {
      if (signal.aborted) return;
      const number = state.ports.indexOf(port) + 1;
      $("deviceDetails").textContent = `正在验证设备 ${number}…`;
      progress(0, `检测串口 ${index + 1} / ${candidates.length}`);
      try {
        matches.push(await inspectPort(port, { attempts: 2, timeout: 1200, legacyTimeout: 1500, signal }));
      } catch (error) {
        if (error.name !== "AbortError") log(`设备 ${number}：${error.message}`);
      }
    }
    if (signal.aborted) return;
    const ready = matches.filter(({ session }) => !session.failure && !session.closing);
    if (ready.length === 1) {
      usePlayer(ready[0]);
      progress(0, "已智能连接配套播放器");
      return;
    }
    const options = $("portOptions");
    if (options) options.open = true;
    if (ready.length) {
      showConnection(`检测到 ${ready.length} 台播放器`, "请在串口列表中指定一台。",
        "如果 USB 标识相同，可只保留目标设备连接。");
      progress(0, "请选择目标串口");
      return;
    }
    showConnection("未检测到配套播放器", "可手动选择开发板或重新检测。");
    progress(0, "等待连接设备");
  } finally {
    for (const match of matches) {
      if (match.session !== state.session) await match.session.close();
    }
  }
}

async function connectDevice(mode = "smart") {
  const automatic = mode === "auto";
  if (state.busy || isConnected() || (automatic && !canAutoDetect())) return;
  if (!automatic) {
    clearError();
    state.autoSuppressed = false;
  }
  state.busy = "connect";
  refreshControls();
  try {
    // Keep requestPort in the click's activation, before getPorts or any await.
    let chosen = mode === "smart" ? state.selectedPort : null;
    if (mode === "manual") chosen = await navigator.serial.requestPort({});
    if (mode === "smart" && !chosen && !candidatePorts(state.ports, { remembered: rememberedPort }).length) {
      chosen = await navigator.serial.requestPort({ filters: PORT_FILTERS });
    }
    await closePlayer();
    state.port = state.selectedPort = chosen;
    if (chosen) {
      showConnection("正在识别播放器", "正在验证所选设备…");
      progress(0, "正在识别播放器…");
      await openPlayer();
      if (state.port === chosen) progress(0, state.info ? "设备已就绪" : "请先安装播放器固件");
      return;
    }
    const controller = new AbortController();
    discovery = { controller, automatic };
    await scanPorts();
    if (controller.signal.aborted) return;
    const candidates = candidatePorts(state.ports, { automatic, remembered: rememberedPort });
    if (!candidates.length) {
      showConnection("等待授权开发板", "首次使用时，点击“智能连接”授权串口。");
      return;
    }
    showConnection("正在智能检测设备", "正在验证配套播放器…");
    await discoverPlayer(candidates, controller.signal);
  } catch (error) {
    if (error.name === "NotFoundError") progress(0, "已取消串口选择");
    else {
      showConnection("连接失败", "请检查 USB 连接和串口占用情况。");
      showError(error);
    }
  } finally {
    discovery = null;
    await scanPorts().catch(renderPorts);
    state.busy = "";
    refreshControls();
    resumeAutoDetect();
  }
}

async function disconnectDevice({ intentional = false } = {}) {
  if (intentional) {
    state.autoSuppressed = true;
    autoPending = false;
    clearTimeout(autoTimer);
  }
  state.port = state.selectedPort = null;
  await closePlayer();
  showConnection("等待连接设备", intentional ? "已断开，可点击“智能连接”恢复。" : "请通过 USB 连接开发板。");
  renderPorts();
  refreshControls();
}

async function runAction(kind, action) {
  if (state.busy) return;
  state.busy = kind;
  state.controller = new AbortController();
  clearError();
  refreshControls();
  let wakeLock;
  try {
    if (["prepare", "upload", "flash"].includes(kind)) {
      wakeLock = await navigator.wakeLock?.request("screen").catch(() => null);
    }
    await action(state.controller.signal);
  } catch (error) {
    if (error.name === "AbortError") {
      progress(0, kind === "upload" && state.mode === "cloud" ? "已停止等待，可查询设备确认发布状态" : "操作已取消");
      log("操作已取消");
    } else {
      showError(error);
      $("stageLabel").textContent = "操作未完成，请查看提示";
      if (kind === "flash" && !state.info) {
        $("deviceStatus").textContent = "播放器尚未就绪";
        $("deviceDetails").textContent = "请重新连接或再次安装配套固件。";
      }
    }
    if (state.session?.failure || state.session?.closing) await disconnectDevice();
    if (state.ble && !state.ble.connected) clearBle();
  } finally {
    await wakeLock?.release().catch(() => {});
    state.busy = "";
    state.controller = null;
    refreshControls();
    resumeAutoDetect();
  }
}

function conversionHint() {
  return state.source?.kind === "image" ? "输出为 480×480 JPEG，上传后持续显示。" :
    "默认取前 30 秒，转换预算最高 5 MB。";
}

function invalidateMedia() {
  if (state.prepared && state.source) progress(0, "素材已调整，待转换");
  state.prepared = null;
  $("conversionInfo").textContent = conversionHint();
  $("downloadButton").disabled = true;
}

async function selectMedia(file) {
  if (!file || state.busy) return;
  await runAction("load", async (signal) => {
    state.source = null;
    invalidateMedia();
    $("sourceInfo").textContent = "正在读取素材…";
    try {
      state.source = await cropEditor.load(file, signal);
    } catch (error) {
      $("sourceInfo").textContent = "请选择其他视频或图片";
      throw error;
    }
    const { kind, width, height, duration } = state.source;
    const still = kind === "image";
    $("videoTimeFields").hidden = still;
    $("settingsTitle").textContent = still ? "图片设置" : "播放片段";
    $("settingsMeta").textContent = still ? "JPEG · 静态" : "15 fps · 无声";
    $("downloadButton").textContent = still ? "保存 JPEG" : "保存 MJPEG";
    if (!still) {
      const length = Math.min(30, duration);
      $("startInput").value = "0";
      $("durationInput").value = String(length);
      $("durationInput").max = String(duration);
      cropEditor.setRange(0, length);
    }
    $("sourceInfo").textContent = `${file.name} · ${width}×${height}${still ? "" : ` · ${duration.toFixed(1)} 秒`}`;
    $("conversionInfo").textContent = conversionHint();
    progress(0, still ? "图片已载入" : "视频已载入");
    log(`载入素材 ${file.name}，${width}×${height}`);
  });
}

async function convert(signal) {
  const budget = Math.min(DEFAULT_VIDEO_BUDGET, activeInfo()?.upload_max ?? DEFAULT_VIDEO_BUDGET);
  if (state.prepared && state.prepared.total <= budget) return state.prepared;
  progress(0, "正在准备素材…");
  state.prepared = null;
  if (budget <= 0) throw new Error("设备可用空间不足");
  const prepared = await prepareVideo(state.source, cropEditor.video, {
    ...settings(), crop: cropEditor.crop, budget, signal,
    onProgress: (fraction, total, count, totalCount) => {
      progress(fraction, `转换画面 ${count} / ${totalCount}`);
      $("conversionInfo").textContent = `已转换 ${count} 帧，${formatBytes(total)} / ${formatBytes(budget)} 预算`;
    },
  });
  state.prepared = prepared;
  const still = prepared.kind === "image";
  $("conversionInfo").textContent = still ? `480×480 JPEG · ${formatBytes(prepared.total)}` :
    `${prepared.frameCount} 帧 · ${prepared.duration.toFixed(1)} 秒 · ${formatBytes(prepared.total)}`;
  progress(1, still ? "图片已准备好" : "视频已准备好");
  log(`转换完成，${prepared.frameCount} 帧，${formatBytes(prepared.total)}`);
  return prepared;
}

function base64Bytes(base64) {
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function loadFirmware(preserveMedia) {
  const files = [];
  for (const file of firmware.files) {
    if (preserveMedia && file.address !== 0x10000) continue;
    const compressed = base64Bytes(file.gzip);
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    const data = new Uint8Array(await new Response(stream).arrayBuffer());
    const checksum = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
      .map((byte) => byte.toString(16).padStart(2, "0")).join("");
    if (checksum !== file.sha256 || data.length !== file.size) {
      throw new Error("网页内置固件校验失败，请重新获取 HTML 文件");
    }
    files.push({ address: file.address, data });
  }
  return files;
}

async function installFirmware() {
  if (!firmware) throw new Error("请使用带播放器固件的离线版");
  if (!state.port) throw new Error("请先选择串口");
  const preserveMedia = state.info?.protocol === 2;
  await runAction("flash", async () => {
    progress(0, "正在校验内置固件…");
    const files = await loadFirmware(preserveMedia);
    await closePlayer();
    $("deviceStatus").textContent = "正在烧录播放器";
    $("deviceDetails").textContent = "请保持 USB 连接，完成后将自动检测播放器。";
    const transport = new Transport(state.port, false);
    const terminal = {
      clean() {}, writeLine: (text) => log(text), write: (text) => log(text),
    };
    const loader = new ESPLoader({
      transport, baudrate: 921600, romBaudrate: 115200, terminal, debugLogging: false,
    });
    try {
      progress(0, "正在检测芯片，请保持 USB 连接…");
      await loader.main();
      const chip = loader.chip.CHIP_NAME;
      const flashSize = await loader.detectFlashSize();
      if (chip !== "ESP32-S3" || flashSize !== "16MB") {
        throw new Error(`检测到 ${chip} / ${flashSize || "未知容量"}。本固件适用微雪 ESP32-S3-Touch-LCD-4 V4 / 16 MB`);
      }
      log(`ROM 检测确认 ${chip}，Flash ${flashSize}`);
      $("deviceDetails").textContent = `${chip} · ${flashSize} Flash · 正在安装微雪 V4 播放器`;
      await loader.writeFlash({
        fileArray: files, flashMode: "keep", flashFreq: "keep", flashSize: "16MB",
        eraseAll: false, compress: true,
        calculateMD5Hash: (image) => SparkMD5.ArrayBuffer.hash(
          image.buffer.slice(image.byteOffset, image.byteOffset + image.byteLength)),
        reportProgress: (fileIndex, written, total) => {
          progress((fileIndex + written / total) / files.length,
            `烧录并校验固件 ${fileIndex + 1} / ${files.length}`);
        },
      });
    } finally {
      try {
        await transport.setDTR(false);
        await transport.setRTS(true);
        await delay(100);
        await transport.setRTS(false);
      } catch {}
      await transport.disconnect().catch(() => {});
    }
    await delay(1600);
    const authorized = await navigator.serial.getPorts();
    if (!authorized.includes(state.port)) {
      const key = portKey(state.port);
      const matching = authorized.filter((port) => key && key === portKey(port));
      if (matching.length === 1) state.port = state.selectedPort = matching[0];
    }
    await openPlayer();
    await scanPorts().catch(renderPorts);
    if (!state.info?.display || !state.info?.storage || state.info.protocol !== 2) {
      throw new Error("固件已写入，但播放器尚未就绪。请检查是否为微雪 V4 并重新连接");
    }
    progress(1, "播放器安装成功，可以上传视频");
    log("固件安装完成，显示与 Flash 文件系统已就绪");
  });
}

$("progress").max = 1;
for (const button of document.querySelectorAll("[data-mode]")) {
  button.addEventListener("click", () => selectMode(button.dataset.mode));
}
$("bleConnect").addEventListener("click", connectBluetooth);
$("guideConnect").addEventListener("click", connectBluetooth);
$("bleDisconnect").addEventListener("click", () => {
  const session = state.ble;
  clearBle();
  Promise.resolve(session?.close()).catch(showError);
});
$("wifiGuide").addEventListener("click", () => selectMode("lan"));
$("wifiRefresh").addEventListener("click", () => runAction("wifi", async (signal) => {
  if (!state.ble?.connected) throw new Error("请先连接蓝牙");
  setLanPeer(await state.ble.wifiStatus({ signal }));
}));
$("wifiForm").addEventListener("submit", joinWifi);
$("lanVerify").addEventListener("click", verifyLan);
$("cloudCheck").addEventListener("click", checkCloud);
$("cloudUsbConnect").addEventListener("click", connectCloudUsb);
$("cloudSetupForm").addEventListener("submit", configureCloudUsb);
$("usbCloudGuide").addEventListener("click", () => {
  selectMode("cloud");
  $("cloudSetup").open = true;
});
for (const id of ["cloudDeviceId", "cloudOperatorKey"]) {
  $(id).addEventListener("input", () => {
    if (id === "cloudDeviceId") $(id).value = $(id).value.toLowerCase();
    stopCloudMonitor();
    renderCloudStatus();
    refreshControls();
  });
}
window.addEventListener("pagehide", () => {
  stopCloudMonitor();
  $("cloudOperatorKey").value = $("cloudWifiKey").value = "";
});
window.addEventListener("pageshow", refreshControls);
$("autoConnectInput").checked = savedPreference("touchlcd4.autoConnect", "true") !== "false";
$("connectButton").addEventListener("click", () => connectDevice());
$("manualPortButton").addEventListener("click", () => connectDevice("manual"));
$("disconnectButton").addEventListener("click", () => disconnectDevice({ intentional: true }).catch(showError));
$("scanButton").addEventListener("click", () => connectDevice("rescan"));
$("portSelect").addEventListener("change", () => {
  state.selectedPort = state.ports[$("portSelect").value] ?? null;
  state.port = state.info = null;
  state.autoSuppressed = false;
  if (state.selectedPort) showConnection("已指定串口", "点击“连接所选设备”继续。");
  else showConnection("智能匹配模式", "点击“智能连接”检测已授权设备。");
  refreshControls();
});
$("autoConnectInput").addEventListener("change", () => {
  const { checked } = $("autoConnectInput");
  savePreference("touchlcd4.autoConnect", String(checked));
  if (checked) {
    state.autoSuppressed = false;
    scheduleAutoDetect(0);
    return;
  }
  autoPending = false;
  clearTimeout(autoTimer);
  if (discovery?.automatic && !isConnected()) {
    discovery.controller.abort();
    showConnection("已暂停自动检测", "可点击“智能连接”手动检测。");
    progress(0, "自动连接已关闭");
  }
});
if (firmware) {
  $("installButton").addEventListener("click", () => installFirmware().catch(showError));
} else {
  $("installButton").hidden = true;
  $("firmwareHint").textContent = "此构建可上传视频。首次安装播放器请使用带固件的离线版。";
}
$("chooseVideoButton").addEventListener("click", () => $("videoInput").click());
$("videoInput").addEventListener("change", ({ target }) => {
  const file = target.files[0];
  target.value = "";
  selectMedia(file);
});
$("prepareButton").addEventListener("click", () => runAction("prepare", convert));
$("uploadButton").addEventListener("click", () => runAction("upload", async (signal) => {
  const cloud = state.mode === "cloud" ? cloudCredentials() : null;
  if (state.mode === "cloud" && !cloud) throw new Error("请填写设备 ID 和操作密钥。");
  if (!cloud && !activeInfo()) throw new Error("请先连接开发板");
  const prepared = await convert(signal);
  const kind = prepared.kind || "video";
  if (cloud) {
    stopCloudMonitor();
    progress(0, `正在发布 ${formatBytes(prepared.total)} 素材…`);
    const job = await uploadCloudMedia(cloud.id, cloud.key, { ...prepared, kind }, signal);
    renderCloudStatus(job);
    progress(1, "云端已接收，播放状态请见设备面板");
    monitorCloud(cloud);
    return;
  }
  const transportName = { ble: "蓝牙", lan: "Wi-Fi", usb: "USB" }[state.mode];
  progress(0, `正在通过 ${transportName} 上传 ${formatBytes(prepared.total)}…`);
  const onProgress = (fraction, sent, total) =>
    progress(fraction, `${transportName} 上传 ${formatBytes(sent)} / ${formatBytes(total)}`);
  let result;
  if (state.mode === "lan") {
    result = await uploadLan(state.lanPeer, { ...prepared, kind }, signal);
    state.lanInfo = await probeLan(state.lanPeer, signal).catch(() => state.lanInfo);
  } else if (state.mode === "ble") {
    result = await state.ble.upload({ ...prepared, kind }, { signal, onProgress });
    if (state.ble) state.bleInfo = await state.ble.info({ signal }).catch(() => state.bleInfo);
  } else {
    result = await uploadVideo(state.session, prepared.frames, { signal, onProgress, kind });
    state.info = await probePlayer(state.session, { signal }).catch(() => state.info);
    showDevice();
  }
  progress(1, kind === "image" ? "上传成功，图片已显示" : "上传成功，开发板已开始循环播放");
  log(`${transportName} 上传完成，CRC32 ${result.checksum}`);
}));
$("cancelButton").addEventListener("click", () => {
  state.controller?.abort();
  $("cancelButton").disabled = true;
  $("stageLabel").textContent = state.busy === "upload" && state.mode !== "cloud" ?
    "正在取消，等待开发板恢复原视频…" : "正在取消…";
});
$("downloadButton").addEventListener("click", () => {
  if (!state.prepared) return;
  const { frames, kind } = state.prepared;
  const still = kind === "image";
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(frames, { type: still ? "image/jpeg" : "video/x-motion-jpeg" }));
  link.download = still ? "hologram_480_rotated.jpg" : "hologram_480_15fps_rotated.mjpeg";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
for (const id of ["startInput", "durationInput", "qualityInput"]) {
  $(id).addEventListener("input", () => {
    invalidateMedia();
    const { start, duration, quality } = settings();
    if (id === "qualityInput") $("qualityValue").textContent = `${Math.round(quality * 100)}%`;
    else cropEditor.setRange(start, duration);
  });
}
const dropArea = document.querySelector(".media");
dropArea.addEventListener("dragover", (event) => {
  event.preventDefault();
  if (!state.busy) dropArea.classList.add("dragover");
});
dropArea.addEventListener("dragleave", (event) => {
  if (!dropArea.contains(event.relatedTarget)) dropArea.classList.remove("dragover");
});
dropArea.addEventListener("drop", (event) => {
  event.preventDefault();
  dropArea.classList.remove("dragover");
  selectMedia(event.dataTransfer.files[0]);
});
if (!supportsBle) {
  $("bleDetails").textContent = "请使用支持 Web Bluetooth 的 Chrome / Edge，或切换 USB 串口。";
  $("lanDetails").textContent = "极速配网需要浏览器支持 Web Bluetooth。";
}
if (!supported && !supportsBle) {
  $("browserWarning").hidden = false;
  $("browserWarning").textContent = cloudAvailable() ? "本浏览器未提供蓝牙和 USB 接口。已配网设备可使用云端发布。" :
    "请用支持 Web Bluetooth 或 Web Serial 的 Chrome / Edge 打开。无线网页版需要 HTTPS。";
}
if (supported) {
  const updatePorts = async (event) => {
    if (state.busy === "flash") return;
    // A new or removed port changes which match can be treated as unique.
    if (discovery && !isConnected()) {
      discovery.controller.abort();
      if (!discovery.automatic && !canAutoDetect()) {
        showConnection("USB 设备已变化", "可点击“智能连接”重新检测。");
        progress(0, "等待重新检测");
      }
    }
    if (event.type === "disconnect" && state.port && (event.port || event.target) === state.port) {
      if (state.mode === "usb" || state.busy === "cloud-usb") state.controller?.abort();
      await disconnectDevice();
      if (state.mode === "usb" || state.busy === "cloud-usb") showError(new Error("USB 连接已断开，请重新插入设备"));
    }
    await scanPorts();
    refreshControls();
    scheduleAutoDetect(800);
  };
  for (const type of ["connect", "disconnect"]) {
    navigator.serial.addEventListener(type, (event) => updatePorts(event).catch(showError));
  }
}
scanPorts().then(() => scheduleAutoDetect(0)).catch(showError);
refreshControls();
