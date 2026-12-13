import { SerialSession, probePlayer, uploadVideo, delay, abortIfRequested } from "./serial.js";
import { flashFirmware, loadFirmware } from "./flash.js";
import {
  cloudAvailable, cloudFailureMessage, encodeWifi, getCloudStatus, getSerialCloudDevice, provisionCloudDevice,
  uploadCloudMedia, validCloudDevice, validOperatorKey,
} from "./cloud.js";
import { compressMjpeg, compressRgb565, prepareVideo, DEFAULT_VIDEO_BUDGET, OUTPUT_FPS, RGB565_SIZE } from "./video.js";
import { createCropEditor } from "./crop.js";
import { scanWifiNetworks } from "./wifi-scan.js";
import { PORT_FILTERS, candidatePorts, portKey, portLabel } from "./ports.js";

const $ = (id) => document.getElementById(id);
const firmware = __EMBEDDED_FIRMWARE__;
const supported = Boolean(window.isSecureContext && navigator.serial);
const state = {
  ports: [], port: null, session: null, info: null, source: null,
  prepared: null, busy: "", controller: null,
  selectedPort: null, portResults: new Map(), autoSuppressed: false,
  mode: cloudAvailable() ? "cloud" : "usb",
};
let discovery;
let autoTimer;
let autoPending = false;
let portScanVersion = 0;
let cloudMonitor;
const cloudCredentialStorage = "touchlcd4.cloudCredentials";
function savedPreference(key, fallback = "") {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function savePreference(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
let rememberedPort = savedPreference("touchlcd4.verifiedUsb");
const logLines = [];
const cropEditor = createCropEditor($, {
  onChange: invalidateMedia, onError: showError, useNearestNeighbor: () => outputFormat() === "rgb565",
});
const wifiPicker = createWifiPicker();

function createWifiPicker() {
  const button = $("cloudWifiScan");
  const status = $("cloudWifiScanStatus");
  const nearby = $("cloudWifiNearby");
  const select = $("cloudWifiResults");
  const ssid = $("cloudWifiSsid");
  const password = $("cloudWifiKey");
  let currentSsid = ssid.value;
  let scannedSsid;
  let networks = [];

  function changeNetwork(nextScannedSsid) {
    if (ssid.value !== currentSsid || (scannedSsid && nextScannedSsid && scannedSsid !== nextScannedSsid)) {
      password.value = "";
    }
    currentSsid = ssid.value;
    scannedSsid = nextScannedSsid;
  }

  function setResults(results) {
    networks = results;
    select.replaceChildren(new Option("选择扫描结果…", ""));
    for (const [index, { name, rssi, secured }] of networks.entries()) {
      const label = `${name} · ${secured ? "加密" : "开放"} · ${rssi} dBm`;
      select.add(new Option(label, String(index)));
    }
    const index = networks.findIndex(({ ssidBase64 }) => ssidBase64 === scannedSsid);
    select.value = index < 0 ? "" : String(index);
    nearby.hidden = networks.length === 0;
  }

  ssid.addEventListener("input", () => {
    changeNetwork();
    select.value = "";
  });
  select.addEventListener("change", () => {
    const network = networks[select.value];
    if (network) ssid.value = network.name;
    changeNetwork(network?.ssidBase64);
  });
  return { button, status, setResults,
    encode: () => encodeWifi(ssid.value, password.value, ssid.value === currentSsid ? scannedSsid : undefined),
    setDisabled: (disabled) => { button.disabled = select.disabled = disabled; },
    reset: () => { changeNetwork(); setResults([]); status.textContent = ""; },
  };
}

async function scanNearbyWifi() {
  if (state.busy || !isConnected()) return;
  await runAction("cloud-usb", async (signal) => {
    wifiPicker.setResults([]);
    wifiPicker.status.textContent = "开发板正在扫描…";
    try {
      const networks = await scanWifiNetworks(state.session, signal);
      abortIfRequested(signal);
      wifiPicker.setResults(networks);
      wifiPicker.status.textContent = networks.length ? `找到 ${networks.length} 个网络，可从列表选择。` :
        "未找到可选网络。可重新扫描或手动输入 Wi-Fi 名称。";
    } catch (error) {
      if (signal.aborted || error.name === "AbortError") {
        wifiPicker.reset();
        throw error;
      }
      wifiPicker.status.textContent = error.message;
    }
  });
}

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
    quality: Number($("qualityInput").value), fps: Number($("videoFps").value) };
}

function activeInfo() {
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

function restoreCloudCredentials() {
  const remember = $("cloudRemember");
  remember.checked = false;
  if (!cloudAvailable()) return;
  let saved;
  try {
    saved = JSON.parse(savedPreference(cloudCredentialStorage, "null"));
  } catch {
    return;
  }
  if (!validCloudDevice(saved?.id) || !validOperatorKey(saved?.key)) return;
  $("cloudDeviceId").value = saved.id;
  $("cloudOperatorKey").value = saved.key;
  remember.checked = true;
}

function saveCloudCredentials() {
  const remember = $("cloudRemember");
  const credentials = remember.checked ? cloudCredentials() : null;
  try {
    if (credentials) localStorage.setItem(cloudCredentialStorage, JSON.stringify(credentials));
    else localStorage.removeItem(cloudCredentialStorage);
  } catch {
    remember.checked = false;
    showError(new Error("浏览器无法访问本地存储，暂时无法记住设备。"));
  }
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
  $("installButton").disabled = !firmware || !supported || busy || !state.port;
  $("installButton").textContent = state.info?.protocol === 2 ? "升级播放器固件" : "安装／修复播放器固件";
  $("videoInput").disabled = busy;
  $("chooseVideoButton").disabled = busy;
  cropEditor.setBusy(busy);
  for (const id of ["startInput", "durationInput", "qualityInput", "videoFps", "downloadDisplay"]) $(id).disabled = busy;
  const still = state.source?.kind === "image";
  $("settingsMeta").textContent = still ? "480×480 · 静态" : `${$("videoFps").value} fps · 无声`;
  const format = outputFormat();
  $("imageFormatField").hidden = !still || connectedLegacyImagePlayer();
  $("imageFormat").disabled = busy;
  $("qualityField").hidden = still && format === "rgb565";
  $("downloadButton").textContent = still ? (format === "rgb565" ? "保存 RGB565" : "保存 JPEG") : "保存 MJPEG";
  $("prepareButton").disabled = busy || !state.source;
  $("uploadButton").disabled = busy || !state.source || !canUpload;
  $("uploadButton").textContent = state.mode === "cloud" ? "发布到设备" : "上传并播放";
  $("downloadButton").disabled = busy || state.prepared?.format !== format;
  $("cancelButton").disabled = !["prepare", "upload"].includes(state.busy);
  $("cancelButton").hidden = $("cancelButton").disabled;
  $("connectionDot").className = `status-dot ${busy ? "busy" : connected ? "connected" : ""}`;
  for (const button of document.querySelectorAll("[data-mode]")) {
    button.setAttribute("aria-pressed", String(button.dataset.mode === state.mode));
    button.disabled = busy;
    $(`${button.dataset.mode}Panel`).hidden = button.dataset.mode !== state.mode;
  }
  $("browserWarning").hidden = supported || state.mode === "cloud";
  refreshCloudControls(busy, connected);
}

function refreshCloudControls(busy, connected) {
  const available = cloudAvailable();
  $("cloudContext").hidden = available;
  for (const id of ["cloudDeviceId", "cloudOperatorKey", "cloudRemember"]) $(id).disabled = busy || !available;
  for (const id of ["cloudWifiSsid", "cloudWifiKey"]) $(id).disabled = busy || !available || !supported;
  $("cloudCheck").disabled = busy || !cloudCredentials();
  $("cloudUsbConnect").disabled = busy || !available || !supported;
  $("cloudUsbConnect").textContent = connected ? "读取 USB 设备 ID" : "连接 USB 并读取设备 ID";
  $("cloudProvision").disabled = busy || !available || !connected || !validOperatorKey(cloudKey());
  wifiPicker.setDisabled(busy || !available || !connected);
  $("usbCloudGuide").hidden = !available;
  $("usbCloudGuide").disabled = busy;
}

function selectMode(mode) {
  if (state.busy) return;
  if (mode !== "cloud") stopCloudMonitor();
  const previousFormat = outputFormat();
  state.mode = mode;
  if (outputFormat() !== previousFormat) invalidateMedia();
  clearError();
  refreshControls();
  if (mode === "usb") scheduleAutoDetect(0);
}

function renderCloudStatus({ online, jobId, status, reason } = {}) {
  const titles = { idle: "暂无发布任务", queued: "已排队", processing: "设备处理中",
    downloading: "设备正在下载", playing: "正在播放", error: "设备处理失败" };
  const device = online === true ? "设备在线" :
    online === false ? (status === "downloading" ? "MQTT 待重连" : "设备离线") : "等待查询设备";
  let job = titles[status] || "填写设备 ID 和操作密钥后查询。";
  if (status === "queued" && online === false) job = "已排队，设备上线后处理";
  if (jobId) job += ` · 任务 ${jobId}`;
  const failure = status === "error" ? cloudFailureMessage(reason) : "";
  const failureLine = $("cloudFailure");
  if (failure && (failureLine.textContent !== failure || $("cloudJob").textContent !== job)) {
    log(`${job}。${failure}`);
  }
  if (failureLine.textContent !== failure) failureLine.textContent = failure;
  failureLine.hidden = !failure;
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
      if ($("cloudFailure").hidden) $("cloudJob").textContent = error.message;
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
  if ($("cloudRemember").checked) saveCloudCredentials();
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
      const wifi = wifiPicker.encode();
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
  wifiPicker.reset();
  $("cloudWifiKey").value = "";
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
  } finally {
    await wakeLock?.release().catch(() => {});
    state.busy = "";
    state.controller = null;
    refreshControls();
    resumeAutoDetect();
  }
}

function connectedLegacyImagePlayer() {
  const info = state.mode === "usb" ? activeInfo() : null;
  return Boolean(info && !info.image_rgb565);
}

function outputFormat() {
  if (state.source?.kind !== "image") return "mjpeg";
  return connectedLegacyImagePlayer() ? "jpeg" : $("imageFormat").value;
}

function conversionHint() {
  switch (outputFormat()) {
    case "rgb565": return "480×480 原生像素。新版播放器自动使用更小的无损格式，透明区域显示为黑色。";
    case "jpeg": return "480×480 JPEG，兼容旧版播放器。";
    default: return "默认取前 30 秒，转换预算最高 5 MB。";
  }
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
  const format = outputFormat();
  const budget = format === "rgb565" ? RGB565_SIZE :
    Math.min(DEFAULT_VIDEO_BUDGET, activeInfo()?.upload_max ?? DEFAULT_VIDEO_BUDGET);
  if (state.prepared?.format === format && state.prepared.total <= budget) return state.prepared;
  progress(0, "正在准备素材…");
  state.prepared = null;
  if (budget <= 0) throw new Error("设备可用空间不足");
  const prepared = await prepareVideo(state.source, cropEditor.video, {
    ...settings(), crop: cropEditor.crop, budget, imageFormat: format, signal,
    onProgress: (fraction, total, count, totalCount) => {
      progress(fraction, `转换画面 ${count} / ${totalCount}`);
      $("conversionInfo").textContent = `已转换 ${count} 帧，${formatBytes(total)} / ${formatBytes(budget)} 预算`;
    },
  });
  state.prepared = prepared;
  const still = prepared.kind === "image";
  $("conversionInfo").textContent = still ? `480×480 ${prepared.format.toUpperCase()} · ${formatBytes(prepared.total)}` :
    `${prepared.fps} fps · ${prepared.frameCount} 帧 · ${prepared.duration.toFixed(1)} 秒 · ${formatBytes(prepared.total)}`;
  progress(1, still ? "图片已准备好" : "视频已准备好");
  log(`转换完成，${prepared.frameCount} 帧，${formatBytes(prepared.total)}`);
  return prepared;
}

async function prepareTransfer(prepared, cloud, signal) {
  const timedVideo = prepared.kind === "video" && prepared.fps !== OUTPUT_FPS;
  const canDeflate = typeof CompressionStream === "function";
  const rawImage = canDeflate && prepared.format === "rgb565";
  const mjpeg = canDeflate && prepared.format === "mjpeg";
  if (!timedVideo && !rawImage && !mjpeg) return prepared;
  const capabilities = cloud ? await getCloudStatus(cloud.id, cloud.key, signal) : activeInfo();
  if (timedVideo && !(cloud ? capabilities?.videoFpsHeader : capabilities?.video_fps_header)) {
    throw new Error("自选帧率需要在线的新版播放器。请升级固件并连接设备，或使用 15 fps。");
  }
  const imageDeflate = cloud ? capabilities?.imageRgb565Deflate : capabilities?.image_rgb565_deflate;
  const videoDeflate = cloud ? capabilities?.videoDeflate : capabilities?.video_deflate;
  let payload = prepared;
  if (rawImage && imageDeflate === true) payload = await compressRgb565(prepared, signal);
  if (mjpeg && videoDeflate === true) payload = await compressMjpeg(prepared, signal);
  if (payload !== prepared) {
    const savings = `${formatBytes(prepared.total)} → ${formatBytes(payload.total)}`;
    const label = rawImage ? "RGB565" : "MJPEG";
    $("conversionInfo").textContent = `${label} 无损压缩 · ${savings}`;
    log(`${label} 无损压缩 ${savings}`);
  }
  return payload;
}

async function installFirmware() {
  if (!firmware) throw new Error("请使用带播放器固件的离线版");
  if (!state.port) throw new Error("请先选择串口");
  const port = state.port;
  const preserveMedia = state.info?.protocol === 2;
  if (state.mode !== "usb") selectMode("usb");
  await runAction("flash", async () => {
    progress(0, "正在校验内置固件…");
    const bundle = await loadFirmware(firmware, preserveMedia);
    await closePlayer();
    $("deviceStatus").textContent = "正在烧录播放器";
    $("deviceDetails").textContent = "请保持 USB 连接，完成后将自动检测播放器。";
    progress(0, "正在检测芯片，请保持 USB 连接…");
    await flashFirmware(port, bundle, {
      preserveMedia, log,
      onDetected: (chip, flashSize) => {
        log(`ROM 检测确认 ${chip}，Flash ${flashSize}`);
        $("deviceDetails").textContent = `${chip} · ${flashSize} Flash · 正在安装微雪 V4 播放器`;
      },
      reportProgress: (fileIndex, written, total) => {
        progress((fileIndex + written / total) / bundle.files.length,
          `烧录并校验固件 ${fileIndex + 1} / ${bundle.files.length}`);
      },
    });

    progress(1, "固件校验通过，正在等待设备重新连接…");
    const reconnected = await waitForFlashedPort(port);
    if (!reconnected) throw new Error("固件已写入并校验。请重新选择串口，确认播放器已启动。");
    state.port = state.selectedPort = reconnected;
    await openPlayer();
    await scanPorts().catch(renderPorts);
    if (!state.info?.display || !state.info?.storage || state.info.protocol !== 2) {
      throw new Error("固件已写入，但播放器尚未就绪。请检查是否为微雪 V4 并重新连接");
    }
    progress(1, "播放器安装成功，可以上传视频");
    log("固件安装完成，显示与 Flash 文件系统已就绪");
  });
}

async function waitForFlashedPort(previousPort) {
  const key = portKey(previousPort);
  await delay(1600);
  for (let attempt = 0; attempt < 12; attempt++) {
    const authorized = (await navigator.serial.getPorts()).filter((port) => port.connected !== false);
    if (authorized.includes(previousPort)) return previousPort;
    const matching = authorized.filter((port) => key && key === portKey(port));
    if (matching.length === 1) return matching[0];
    await delay(300);
  }
  return null;
}

$("progress").max = 1;
for (const button of document.querySelectorAll("[data-mode]")) {
  button.addEventListener("click", () => selectMode(button.dataset.mode));
}
wifiPicker.button.addEventListener("click", scanNearbyWifi);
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
    if ($("cloudRemember").checked) saveCloudCredentials();
    stopCloudMonitor();
    renderCloudStatus();
    refreshControls();
  });
}
$("cloudRemember").addEventListener("change", saveCloudCredentials);
restoreCloudCredentials();
window.addEventListener("pagehide", () => {
  stopCloudMonitor();
  $("cloudOperatorKey").value = $("cloudWifiKey").value = "";
});
window.addEventListener("pageshow", (event) => {
  if (event.persisted) restoreCloudCredentials();
  refreshControls();
});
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
  const payload = await prepareTransfer(prepared, cloud, signal);
  const { kind, frames, format, total } = payload;
  if (cloud) {
    stopCloudMonitor();
    progress(0, `正在发布 ${formatBytes(total)} 素材…`);
    const job = await uploadCloudMedia(cloud.id, cloud.key, { ...payload, downloadDisplay: $("downloadDisplay").value }, signal);
    renderCloudStatus(job);
    progress(1, "云端已接收，播放状态请见设备面板");
    monitorCloud(cloud);
    return;
  }
  progress(0, `正在通过 USB 上传 ${formatBytes(total)}…`);
  const onProgress = (fraction, sent, total) =>
    progress(fraction, `USB 上传 ${formatBytes(sent)} / ${formatBytes(total)}`);
  const timedVideo = kind === "video" && payload.fps !== OUTPUT_FPS;
  const result = await uploadVideo(state.session, frames, { signal, onProgress, kind, format, timedVideo });
  state.info = await probePlayer(state.session, { signal }).catch(() => state.info);
  showDevice();
  progress(1, kind === "image" ? "上传成功，图片已显示" : "上传成功，开发板已开始循环播放");
  log(`USB 上传完成，CRC32 ${result.checksum}`);
}));
$("cancelButton").addEventListener("click", () => {
  state.controller?.abort();
  $("cancelButton").disabled = true;
  $("stageLabel").textContent = state.busy === "upload" && state.mode !== "cloud" ?
    "正在取消，等待开发板恢复原视频…" : "正在取消…";
});
$("downloadButton").addEventListener("click", () => {
  if (!state.prepared) return;
  const { frames, kind, format, fps } = state.prepared;
  if (format !== outputFormat()) return;
  const still = kind === "image";
  const link = document.createElement("a");
  const type = { rgb565: "application/octet-stream", jpeg: "image/jpeg", mjpeg: "video/x-motion-jpeg" };
  const fileFrames = !still && fps !== OUTPUT_FPS ? frames.slice(1) : frames;
  link.href = URL.createObjectURL(new Blob(fileFrames, { type: type[format] }));
  link.download = format === "rgb565" ? "touchlcd4_480.rgb565" :
    still ? "hologram_480_rotated.jpg" : `hologram_480_${fps}fps_rotated.mjpeg`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
$("imageFormat").addEventListener("change", () => {
  invalidateMedia();
  refreshControls();
});
$("videoFps").addEventListener("change", () => {
  invalidateMedia();
  refreshControls();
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
