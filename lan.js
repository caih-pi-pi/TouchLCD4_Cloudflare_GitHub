import { abortIfRequested, crc32, validatePlayerInfo } from "./serial.js";

function localAddress(ip) {
  if (typeof ip !== "string" || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  const octets = ip.split(".");
  const parts = octets.map(Number);
  const [a, b] = parts;
  return parts.every((part, i) => part <= 255 && String(part) === octets[i]) &&
    (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 169 && b === 254));
}

async function lanRequest(peer, path, { signal, timeout, method = "GET", body } = {}) {
  if (!localAddress(peer?.ip) || !/^[a-f0-9]{16,128}$/i.test(peer?.token || "")) {
    throw new Error("开发板没有返回可用的局域网地址，请检查 Wi-Fi");
  }
  abortIfRequested(signal);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const timer = setTimeout(cancel, timeout);
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const response = await fetch(`http://${peer.ip}${path}`, {
      method, body, signal: controller.signal, targetAddressSpace: "local",
      credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
      headers: { Authorization: `Bearer ${peer.token}` },
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error("局域网会话已失效。请重新通过蓝牙获取 Wi-Fi 状态");
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) {
      const detail = typeof result?.error === "string" ? `（${result.error.slice(0, 80)}）` : "";
      throw new Error(`开发板未接受局域网请求 ${response.status}${detail}`);
    }
    return result;
  } catch (error) {
    abortIfRequested(signal);
    if (controller.signal.aborted || error instanceof TypeError) {
      throw new Error("无法访问开发板。请确认连接同一局域网，并在浏览器允许本地网络访问");
    }
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export async function probeLan(peer, signal) {
  const info = validatePlayerInfo(await lanRequest(peer, "/api/info", { signal, timeout: 20000 }));
  if (info.wireless !== 1) throw new Error("当前固件未启用 Wi-Fi 极速");
  return info;
}

export async function uploadLan(peer, { kind, frames, total }, signal) {
  let crc = 0;
  for (const frame of frames) crc = crc32(frame, crc);
  const checksum = crc.toString(16).padStart(8, "0");
  const params = new URLSearchParams({ size: String(total), crc: checksum, kind });
  const result = await lanRequest(peer, `/api/upload?${params}`, {
    method: "POST", body: new Blob(frames, { type: "application/octet-stream" }),
    signal, timeout: 120000,
  });
  if (result.total !== total || typeof result.checksum !== "string" ||
      result.checksum.toLowerCase() !== checksum || result.kind !== kind) {
    throw new Error("开发板返回的素材大小或 CRC32 校验不一致");
  }
  return { total, checksum };
}
