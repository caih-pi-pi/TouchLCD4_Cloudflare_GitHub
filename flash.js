import { ESPLoader, Transport } from "esptool-js";
import SparkMD5 from "spark-md5";
import { delay } from "./serial.js";

const APP_ADDRESS = 0x10000;
const PARTITION_TABLE_ADDRESS = 0x8000;
const FLASH_BYTES = 16 * 1024 * 1024;
const SERIAL_BAUD = 115200;

function md5(data) {
  return SparkMD5.ArrayBuffer.hash(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
}

async function decodeFirmware(file) {
  const binary = atob(file.gzip);
  const compressed = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const data = new Uint8Array(await new Response(stream).arrayBuffer());
  const checksum = [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  if (checksum !== file.sha256 || data.length !== file.size) {
    throw new Error("网页内置固件校验失败，请刷新页面再试。");
  }
  return { address: file.address, data };
}

export async function loadFirmware(firmware, preserveMedia) {
  const files = [];
  let partitionTable = null;
  for (const file of firmware.files) {
    if (file.address === PARTITION_TABLE_ADDRESS) partitionTable = await decodeFirmware(file);
    if (preserveMedia && file.address !== APP_ADDRESS) continue;
    files.push(file.address === PARTITION_TABLE_ADDRESS ? partitionTable : await decodeFirmware(file));
  }
  if (!partitionTable || files.filter(({ address }) => address === APP_ADDRESS).length !== 1) {
    throw new Error("网页内置固件分区不完整，请刷新页面再试。");
  }
  return { files, partitionTable };
}

async function prepareRom(loader) {
  await loader.detectChip();
  if (loader.chip.CHIP_NAME !== "ESP32-S3") return;
  // The ROM adds a zero-valued legacy word after the default SPI pin mapping.
  await loader.checkCommand("attach SPI flash", loader.ESP_SPI_ATTACH, new Uint8Array(8));
  loader.FLASH_WRITE_SIZE = 0x400;
}

async function romMd5(loader, { address, data }) {
  // This esptool-js version hex-encodes the ROM's already-hexadecimal ASCII digest.
  const result = await loader.flashMd5sum(address, data.length);
  if (!/^[0-9a-f]{64}$/.test(result)) throw new Error("读取设备 Flash 校验值失败。");
  const bytes = Uint8Array.from(result.match(/../g), (value) => Number.parseInt(value, 16));
  const digest = new TextDecoder().decode(bytes).toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(digest)) throw new Error("设备 Flash 校验值格式无效。");
  return digest;
}

export async function flashFirmware(port, { files, partitionTable }, { preserveMedia, log, onDetected, reportProgress }) {
  if (preserveMedia && (files.length !== 1 || files[0].address !== APP_ADDRESS || files[0].data.length % 4)) {
    throw new Error("升级固件格式错误，未写入设备。");
  }
  const transport = new Transport(port, false);
  const loader = new ESPLoader({
    transport, baudrate: SERIAL_BAUD, romBaudrate: SERIAL_BAUD,
    terminal: { clean() {}, writeLine: log, write: log },
  });
  try {
    if (preserveMedia) await prepareRom(loader);
    else await loader.main();
    const chip = loader.chip.CHIP_NAME;
    const flashSize = chip === "ESP32-S3" ? await loader.detectFlashSize() : undefined;
    if (chip !== "ESP32-S3" || flashSize !== "16MB") {
      throw new Error(`检测到 ${chip} / ${flashSize || "未知容量"}。适用微雪 ESP32-S3-Touch-LCD-4 V4 / 16 MB。`);
    }
    onDetected(chip, flashSize);
    if (preserveMedia) {
      // ESP32-S3 ROM SPI_SET_PARAMS uses six little-endian geometry words.
      const geometry = new DataView(new ArrayBuffer(24));
      [0, FLASH_BYTES, 65536, 4096, 256, 65535].forEach((value, index) =>
        geometry.setUint32(4 * index, value, true));
      await loader.checkCommand("configure SPI flash geometry", 0x0b, new Uint8Array(geometry.buffer));
      if (await romMd5(loader, partitionTable) !== md5(partitionTable.data)) {
        throw new Error("板子的分区表与网页固件不同。为保留配置和素材，升级已停止。");
      }
    }
    await loader.writeFlash({
      fileArray: files, flashMode: "keep", flashFreq: "keep", flashSize: "16MB",
      eraseAll: false, compress: !preserveMedia, calculateMD5Hash: preserveMedia ? undefined : md5,
      reportProgress,
    });
    if (preserveMedia) {
      const app = files[0];
      if (await romMd5(loader, app) !== md5(app.data)) throw new Error("播放器固件写入校验失败。");
      log("应用分区已通过 Flash 校验");
    }
  } finally {
    try {
      await transport.setDTR(false);
      await transport.setRTS(true);
      await delay(100);
      await transport.setRTS(false);
    } catch {}
    await transport.disconnect().catch(() => {});
  }
}
