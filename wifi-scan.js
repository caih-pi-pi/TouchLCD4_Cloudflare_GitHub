import { abortIfRequested } from "./serial.js";

const MAX_NETWORKS = 16;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const gb18030 = new TextDecoder("gb18030", { fatal: true });
const errors = {
  wifi_scan_busy: "开发板正在处理其他操作，请稍后重试或手动输入 Wi-Fi 名称。",
  wifi_scan_failed: "开发板未能完成扫描。可重试或手动输入 Wi-Fi 名称。",
  wifi_scan_index: "扫描结果已失效。请重新扫描或手动输入 Wi-Fi 名称。",
};

async function scanCommand(session, command, prefix, timeout, signal) {
  abortIfRequested(signal);
  let line;
  try {
    const matches = (value) => value.startsWith(prefix) || value === "ERROR" || value.startsWith("ERROR ");
    line = await session.command(command, matches, { timeout, signal, rejectErrors: false });
  } catch (error) {
    if (error.name !== "TimeoutError") throw error;
    throw new Error("等候扫描响应超时。可重试或手动输入 Wi-Fi 名称。", { cause: error });
  }
  if (line.startsWith("ERROR")) {
    const code = line.split(" ")[1];
    throw new Error(errors[code] || "当前固件可能不支持扫描，可手动输入 Wi-Fi 名称。");
  }
  return line;
}

function decodeSsid(encoded) {
  if (encoded.length > 44) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
    if (bytes.length < 1 || bytes.length > 32) return null;
    let name;
    try { name = utf8.decode(bytes); } catch { name = gb18030.decode(bytes); }
    // A single-line HTML input cannot faithfully represent these SSIDs.
    return /[\0\r\n]/.test(name) ? null : name;
  } catch {
    return null;
  }
}

export async function scanWifiNetworks(session, signal) {
  const summary = await scanCommand(session, "WIFI_SCAN", "WIFI_SCAN ", 15000, signal);
  const match = /^WIFI_SCAN (\d{1,2})$/.exec(summary);
  if (!match || Number(match[1]) > MAX_NETWORKS) throw new Error("开发板返回了无效的扫描结果。");
  const count = Number(match[1]);
  const networks = [];
  const seen = new Set();
  for (let index = 0; index < count; index++) {
    const line = await scanCommand(session, `WIFI_AP ${index}`, "WIFI_AP ", 3000, signal);
    const record = /^WIFI_AP (\d{1,2}) (-?\d{1,3}) ([01]) (\S+)$/.exec(line);
    if (!record || Number(record[1]) !== index) throw new Error("开发板返回了无效的网络记录。");
    const ssidBase64 = record[4];
    if (seen.has(ssidBase64)) continue;
    const name = decodeSsid(ssidBase64);
    if (name === null) continue;
    seen.add(ssidBase64);
    networks.push({ name, ssidBase64, rssi: Number(record[2]), secured: record[3] === "1" });
  }
  return networks;
}
