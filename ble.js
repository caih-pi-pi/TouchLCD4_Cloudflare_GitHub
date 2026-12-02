import { abortIfRequested, crc32, delay, probePlayer } from "./serial.js";

const uuid = (part) => `f00d000${part}-0380-4c1e-b0ab-5436344c4344`;
export const BLE_SERVICE_UUID = uuid(1);
const CONTROL_UUID = uuid(2);
const DATA_UUID = uuid(3);
const STATUS_UUID = uuid(4);
const CONTROL_CHUNK = 20;
const ACK_BLOCK = 4096;
const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const ERROR_MESSAGES = {
  busy: "开发板正在接收其他上传，请稍后再试",
  upload_busy: "开发板正在接收其他上传，请稍后再试",
  wifi_busy: "开发板正在配网或接收素材，请稍后再试",
  wifi_timeout: "连接 Wi‑Fi 超时。请检查 2.4 GHz 网络名称和密码",
  wifi_connect: "开发板未能连接 Wi‑Fi，请检查网络名称和密码",
  wifi_credentials: "Wi‑Fi 网络名称或密码不符合要求",
  upload_too_large: "素材超过开发板当前可用空间",
  crc_mismatch: "素材校验失败，请重新上传",
  upload_crc: "素材校验失败，请重新上传",
  upload_jpeg: "素材格式不符合播放器要求，请重新转换",
};

function deviceError(line) {
  const code = line.split(" ")[1];
  const error = new Error(ERROR_MESSAGES[code] || `开发板返回错误（${code || "unknown"}）`);
  error.deviceError = true;
  return error;
}

function parseWifiStatus(line) {
  if (line === "WIFI OFF") return { state: "off" };
  const match = /^WIFI (\d{1,3}(?:\.\d{1,3}){3}) ([A-Za-z0-9_-]{8,128})$/.exec(line);
  if (!match || match[1].split(".").some((part) => Number(part) > 255)) {
    throw new Error("开发板返回的 Wi‑Fi 地址无效");
  }
  return { state: "connected", ip: match[1], token: match[2] };
}

function isPairingError(error) {
  return ["NotAllowedError", "SecurityError"].includes(error.name) ||
    /(?:authentication|not paired|not authorized|permission (?:prompt|has been blocked)|pairing|配对|认证)/i.test(error.message);
}

export class BleSession {
  static async connect({ onDisconnect, onStage, device, signal } = {}) {
    abortIfRequested(signal);
    if (!device) {
      if (!globalThis.isSecureContext || !navigator.bluetooth) {
        throw new Error("此浏览器无法使用蓝牙，请用 HTTPS 下的桌面或 Android Chrome，或改用串口");
      }
      // The picker must run within the original click, before any other await.
      device = await navigator.bluetooth.requestDevice({ filters: [{ services: [BLE_SERVICE_UUID] }] });
    }

    for (let attempt = 0; ; attempt++) {
      abortIfRequested(signal);
      const session = new BleSession(device);
      try {
        const server = await device.gatt.connect();
        session.requireConnection(signal);
        const service = await server.getPrimaryService(BLE_SERVICE_UUID);
        session.requireConnection(signal);
        session.control = await service.getCharacteristic(CONTROL_UUID);
        session.requireConnection(signal);
        session.data = await service.getCharacteristic(DATA_UUID);
        session.requireConnection(signal);
        session.status = await service.getCharacteristic(STATUS_UUID);
        session.requireConnection(signal);

        // Let the browser complete pairing through the encrypted read before
        // enabling notifications and writing the first protected command.
        onStage?.("pairing");
        await session.status.readValue();
        session.requireConnection(signal);
        session.status.addEventListener("characteristicvaluechanged", session.handleNotification);
        await session.status.startNotifications();
        session.requireConnection(signal);
        session.initialInfo = await session.info({ signal });
        session.requireConnection(signal);
        session.onDisconnect = onDisconnect;
        return session;
      } catch (error) {
        const disconnected = session.disconnected || (error.name === "NetworkError" &&
          /(?:disconnect|not connected|no longer in range)/i.test(error.message));
        session.close();
        abortIfRequested(signal);
        if (error.name === "AbortError") throw error;
        if (isPairingError(error)) {
          throw new Error("系统未完成 TouchLCD4 配对。请确认系统提示。若提示已消失，可在系统蓝牙设置中移除这台 TouchLCD4，再回网页连接。", { cause: error });
        }
        if (disconnected && attempt === 0) {
          // Pairing can briefly drop the link. Reuse the authorized device and
          // repeat only the handshake, never a media write or provision request.
          onStage?.("reconnecting");
          await delay(450);
          continue;
        }
        if (disconnected) {
          throw new Error("TouchLCD4 在连接时断开。请确认系统配对已完成，然后点击「连接蓝牙」重试。", { cause: error });
        }
        if (error.name === "NotFoundError") {
          throw new Error("未找到 TouchLCD4 的蓝牙服务。请确认选中的是播放器，并重启开发板后重试。", { cause: error });
        }
        throw error;
      }
    }
  }

  constructor(device) {
    this.device = device;
    this.lines = [];
    this.partial = "";
    this.decoder = new TextDecoder();
    this.handleNotification = (event) => {
      this.partial += this.decoder.decode(event.target.value, { stream: true });
      const lines = this.partial.split("\n");
      this.partial = lines.pop();
      if (this.partial.length > 4096) this.partial = "";
      for (const raw of lines) {
        const line = raw.trim();
        if (line) this.lines.push(line);
      }
      if (this.lines.length > 64) this.lines.splice(0, this.lines.length - 64);
      this.waiter?.check();
    };
    this.handleDisconnect = () => {
      if (this.closed) return;
      this.disconnected = true;
      this.close();
      this.onDisconnect?.();
    };
    device.addEventListener("gattserverdisconnected", this.handleDisconnect);
  }

  get connected() {
    return !this.closed && Boolean(this.device.gatt?.connected);
  }

  requireConnection(signal) {
    abortIfRequested(signal);
    if (!this.connected) {
      this.disconnected = true;
      throw new DOMException("蓝牙连接已断开", "NetworkError");
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.waiter?.reject(new Error("蓝牙连接已断开"));
    this.status?.removeEventListener("characteristicvaluechanged", this.handleNotification);
    this.device.removeEventListener("gattserverdisconnected", this.handleDisconnect);
    if (this.device.gatt?.connected) this.device.gatt.disconnect();
  }

  waitFor(predicate, { timeout = 8000, signal, rejectErrors = true } = {}) {
    abortIfRequested(signal);
    if (!this.connected) return Promise.reject(new Error("蓝牙连接已断开"));
    if (this.waiter) return Promise.reject(new Error("蓝牙正在等待上一条响应"));
    return new Promise((resolve, reject) => {
      const finish = (callback, value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        this.waiter = null;
        callback(value);
      };
      const cancel = () => finish(reject, new DOMException("操作已取消", "AbortError"));
      const timer = setTimeout(() => {
        const error = new Error("等待蓝牙设备响应超时，请保持设备在附近");
        error.name = "TimeoutError";
        finish(reject, error);
      }, timeout);
      const check = () => {
        const index = this.lines.findIndex((line) => predicate(line) ||
          (rejectErrors && line.startsWith("ERROR")));
        if (index < 0) return;
        const [line] = this.lines.splice(index, 1);
        if (rejectErrors && line.startsWith("ERROR")) finish(reject, deviceError(line));
        else finish(resolve, line);
      };
      this.waiter = { check, reject: (error) => finish(reject, error) };
      signal?.addEventListener("abort", cancel, { once: true });
      check();
    });
  }

  async sendControl(text, signal) {
    abortIfRequested(signal);
    if (!this.connected) throw new Error("蓝牙连接已断开");
    if (this.waiter) throw new Error("蓝牙正在等待上一条响应");
    this.lines.length = 0;
    const bytes = encoder.encode(`${text}\n`);
    // Finish the line even when cancellation arrives during a fragment.
    // Otherwise the next control command would append to an incomplete line.
    for (let offset = 0; offset < bytes.length; offset += CONTROL_CHUNK) {
      await this.control.writeValueWithResponse(bytes.subarray(offset, offset + CONTROL_CHUNK));
    }
  }

  async command(text, predicate, options = {}) {
    await this.sendControl(text, options.signal);
    return this.waitFor(predicate, options);
  }

  info({ signal } = {}) {
    return probePlayer(this, { timeout: 8000, attempts: 2, signal });
  }

  async wifiStatus({ signal } = {}) {
    const line = await this.command("WIFI", (value) => value.startsWith("WIFI "), { signal });
    return parseWifiStatus(line);
  }

  async joinWifi(ssid, password, { signal } = {}) {
    const name = encoder.encode(ssid);
    const key = encoder.encode(password);
    if (!name.length || name.length > 32 || ssid.includes("\0")) {
      throw new Error("Wi‑Fi 网络名称须为 1–32 个 UTF‑8 字节");
    }
    if (password.includes("\0") || (key.length && (key.length < 8 || key.length > 63) &&
        !/^[0-9a-fA-F]{64}$/.test(password))) {
      throw new Error("Wi‑Fi 密码须为 8–63 字节，开放网络请留空");
    }
    const line = await this.command(`WIFI ${hex(name)} ${key.length ? hex(key) : "-"}`,
      (value) => value.startsWith("WIFI "), { signal, timeout: 35000 });
    return parseWifiStatus(line);
  }

  async negotiatePacket(signal) {
    if (this.packet) return this.packet;
    // Test GATT payload delivery before opening a file. The platform does not
    // expose the negotiated ATT MTU and a successful write may still truncate.
    const methods = this.useConfirmedWrites ? ["writeValueWithResponse"] :
      ["writeValueWithoutResponse", "writeValueWithResponse"];
    for (const method of methods) {
      if (method === "writeValueWithoutResponse" && this.data.properties?.writeWithoutResponse === false) continue;
      if (typeof this.data[method] !== "function") continue;
      for (const size of [180, 64, 20]) {
        abortIfRequested(signal);
        try {
          await this.sendControl(`PING ${size}`, signal);
          await this.data[method](new Uint8Array(size));
          const response = await this.waitFor((line) => line.startsWith("PONG "), { signal, timeout: 1400 });
          if (response === `PONG ${size}`) {
            this.packet = { method, size };
            return this.packet;
          }
        } catch (error) {
          if (error.name === "AbortError" || !this.connected) throw error;
        }
      }
    }
    throw new Error("蓝牙数据通道未就绪，请重新连接设备");
  }

  async upload({ frames, total, kind = "video" }, { signal, onProgress = () => {} } = {}) {
    const info = await this.info({ signal });
    if (!info.display || !info.storage) throw new Error("开发板显示或存储未就绪");
    if (!total || total > info.upload_max || frames.reduce((size, frame) => size + frame.length, 0) !== total) {
      throw new Error("素材大小不正确或超过设备可用空间");
    }
    if (kind === "image" && (!info.image || frames.length !== 1)) {
      throw new Error("当前播放器不支持静态图片，请更新固件");
    }
    let checksum = 0;
    for (const frame of frames) checksum = crc32(frame, checksum);
    const crc = checksum.toString(16).padStart(8, "0");
    const { method, size } = await this.negotiatePacket(signal);
    let started = false;
    try {
      abortIfRequested(signal);
      started = true;
      const suffix = kind === "image" ? " IMAGE" : "";
      await this.command(`UPLOAD ${total} ${crc}${suffix}`, (line) => line === "READY", { signal });
      let sent = 0;
      let frameIndex = 0;
      let frameOffset = 0;
      while (sent < total) {
        const blockEnd = Math.min(total, sent + ACK_BLOCK);
        while (sent < blockEnd) {
          abortIfRequested(signal);
          const frame = frames[frameIndex];
          const count = Math.min(size, blockEnd - sent, frame.length - frameOffset);
          if (count) await this.data[method](frame.subarray(frameOffset, frameOffset + count));
          sent += count;
          frameOffset += count;
          if (frameOffset === frame.length) {
            frameIndex++;
            frameOffset = 0;
          }
        }
        const ack = await this.waitFor((line) => line.startsWith("ACK "), { signal });
        if (ack !== `ACK ${sent}`) throw new Error("开发板收到的字节数不符，请重新上传");
        onProgress(sent / total, sent, total);
      }
      const reply = await this.waitFor((line) => line.startsWith("UPLOADED "), { signal });
      if (reply.toLowerCase() !== `uploaded ${total} ${crc}`) throw new Error("素材 CRC32 校验失败");
      await this.waitFor((line) => line.startsWith("PLAY "), { timeout: 12000, signal });
      return { total, checksum: crc };
    } catch (error) {
      if (started && error.name !== "AbortError" && method === "writeValueWithoutResponse") {
        // A short probe can succeed even when sustained unconfirmed writes drop
        // packets. Re-probe with confirmed writes on the user's next attempt.
        this.packet = null;
        this.useConfirmedWrites = true;
      }
      if (started && this.connected && !error.deviceError) {
        try {
          await this.command("CANCEL", (line) => line === "CANCELLED", { timeout: 3500, rejectErrors: false });
        } catch {
          this.close();
        }
      }
      throw error;
    }
  }
}
