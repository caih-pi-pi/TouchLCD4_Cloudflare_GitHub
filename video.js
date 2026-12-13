import { abortIfRequested } from "./serial.js";

export const OUTPUT_FPS = 15;
export const MIN_VIDEO_FPS = 5;
export const MAX_VIDEO_FPS = 24;
const videoFpsHeader = new TextEncoder().encode("TLCDFPS1");
export const OUTPUT_SIZE = 480;
export const MAX_FRAME_BYTES = 256 * 1024;
export const DEFAULT_VIDEO_BUDGET = 5 * 1024 * 1024;
const rgb565Header = new TextEncoder().encode("TLCD5651");
const deflateHeader = new TextEncoder().encode("TLCD5Z01");
const deflateVideoHeader = new TextEncoder().encode("TLCDVZ01");
export const RGB565_SIZE = rgb565Header.length + OUTPUT_SIZE * OUTPUT_SIZE * 2;

export function jpegInfo(bytes) {
  if (bytes[0] !== 0xFF || bytes[1] !== 0xD8) throw new Error("JPEG 文件头无效");
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset++] !== 0xFF) continue;
    while (bytes[offset] === 0xFF) offset++;
    const marker = bytes[offset++];
    if (marker === 0xD9 || marker === 0xDA) break;
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) continue;
    const length = (bytes[offset] << 8) | bytes[offset + 1];
    if (length < 2 || offset + length > bytes.length) throw new Error("JPEG 数据不完整");
    if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) {
      if (length < 8) throw new Error("JPEG 尺寸信息无效");
      return { baseline: marker === 0xC0, height: (bytes[offset + 3] << 8) | bytes[offset + 4],
        width: (bytes[offset + 5] << 8) | bytes[offset + 6] };
    }
    offset += length;
  }
  throw new Error("无法读取 JPEG 尺寸");
}

function fourcc(view, offset) {
  return String.fromCharCode(...new Uint8Array(view.buffer, offset, 4));
}

export async function loadAvi(file) {
  const buffer = await file.arrayBuffer();
  const view = new DataView(buffer);
  if (buffer.byteLength < 12 || fourcc(view, 0) !== "RIFF" || fourcc(view, 8) !== "AVI ") {
    throw new Error("这不是有效的 AVI 文件");
  }
  const frames = [];
  let info = null;
  function visit(begin, end, inMovie = false) {
    for (let offset = begin; offset + 8 <= end;) {
      const id = fourcc(view, offset);
      const length = view.getUint32(offset + 4, true);
      const start = offset + 8;
      const stop = start + length;
      if (stop > end || stop > buffer.byteLength) throw new Error("AVI 数据不完整");
      if (id === "avih" && length >= 40) {
        info = { fps: 1000000 / view.getUint32(start, true),
          width: view.getUint32(start + 32, true), height: view.getUint32(start + 36, true) };
      } else if (id === "LIST" && length >= 4) {
        visit(start + 4, stop, inMovie || fourcc(view, start) === "movi");
      } else if (inMovie && /^\d\d(?:dc|db)$/.test(id) && length > 0) {
        const frame = new Uint8Array(buffer, start, length);
        jpegInfo(frame);
        frames.push(frame);
      }
      offset = stop + (length & 1);
    }
  }
  visit(12, Math.min(buffer.byteLength, view.getUint32(4, true) + 8));
  if (!info?.width || !info.height || !Number.isFinite(info.fps) || info.fps <= 0 || !frames.length) {
    throw new Error("仅支持包含 MJPEG 图像帧的 AVI 视频");
  }
  return { kind: "avi", ...info, duration: frames.length / info.fps, frames };
}

export function waitEvent(element, eventName, {
  timeout = 15000, signal, errorMessage = "浏览器无法解码此视频，请使用 H.264 MP4、WebM 或 MJPEG AVI",
} = {}) {
  abortIfRequested(signal);
  return new Promise((resolve, reject) => {
    const finish = (callback, value) => {
      clearTimeout(timer);
      element.removeEventListener(eventName, success);
      element.removeEventListener("error", failure);
      signal?.removeEventListener("abort", cancel);
      callback(value);
    };
    const success = () => finish(resolve);
    const failure = () => finish(reject, new Error(errorMessage));
    const cancel = () => finish(reject, new DOMException("操作已取消", "AbortError"));
    const timer = setTimeout(() => finish(reject, new Error("读取素材超时")), timeout);
    element.addEventListener(eventName, success, { once: true });
    element.addEventListener("error", failure, { once: true });
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

export async function seekVideo(video, time, signal) {
  abortIfRequested(signal);
  if (Math.abs(video.currentTime - time) < 0.0001 && video.readyState >= 2) return;
  const ready = waitEvent(video, "seeked", { signal });
  video.currentTime = time;
  await ready;
}

export function fitCrop({ width, height }, { x, y, size }) {
  size = Math.min(width, height, Math.max(1, Math.round(size)));
  return {
    x: Math.min(width - size, Math.max(0, Math.round(x))),
    y: Math.min(height - size, Math.max(0, Math.round(y))),
    size,
  };
}

export function centeredCrop(source) {
  const size = Math.min(source.width, source.height);
  return fitCrop(source, { x: (source.width - size) / 2, y: (source.height - size) / 2, size });
}

export function drawCrop(context, media, { x, y, size }) {
  context.fillStyle = "#000";
  context.fillRect(0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
  context.drawImage(media, x, y, size, size, 0, 0, OUTPUT_SIZE, OUTPUT_SIZE);
}

export function aviFrameAt(source, time) {
  const index = Math.max(0, Math.min(source.frames.length - 1, Math.floor(time * source.fps)));
  return source.frames[index];
}

export function encodeRgb565(rgba) {
  const pixelCount = OUTPUT_SIZE * OUTPUT_SIZE;
  if (rgba.length !== pixelCount * 4) throw new Error("RGB565 图片必须是 480×480。");
  const frame = new Uint8Array(RGB565_SIZE);
  frame.set(rgb565Header);
  const data = new DataView(frame.buffer, rgb565Header.length);
  // The panel is mounted upside down. Reverse pixel order for an exact 180° rotation.
  for (let index = 0; index < pixelCount; index++) {
    const offset = (pixelCount - 1 - index) * 4;
    const value = ((rgba[offset] & 0xf8) << 8) | ((rgba[offset + 1] & 0xfc) << 3) | (rgba[offset + 2] >> 3);
    data.setUint16(index * 2, value, true);
  }
  return frame;
}

async function deflateParts(parts, signal) {
  abortIfRequested(signal);
  const stream = new Blob(parts).stream().pipeThrough(new CompressionStream("deflate"), { signal });
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  abortIfRequested(signal);
  return compressed;
}

export async function compressRgb565(media, signal) {
  if (media.format !== "rgb565" || typeof CompressionStream !== "function") return media;
  const [raw] = media.frames;
  const compressed = await deflateParts([raw.subarray(rgb565Header.length)], signal);
  const total = deflateHeader.length + compressed.length;
  if (total >= raw.length) return media;
  const frame = new Uint8Array(total);
  frame.set(deflateHeader);
  frame.set(compressed, deflateHeader.length);
  return { ...media, format: "rgb565-deflate", frames: [frame], total };
}

export async function compressMjpeg(media, signal) {
  if (media.format !== "mjpeg" || typeof CompressionStream !== "function" || media.total <= 1024) return media;
  const compressed = await deflateParts(media.frames, signal);
  const headerLength = deflateVideoHeader.length + 4;
  const total = headerLength + compressed.length;
  const requiredSavings = Math.max(1024, Math.ceil(media.total * .05));
  if (media.total - total < requiredSavings) return media;
  const header = new Uint8Array(headerLength);
  header.set(deflateVideoHeader);
  new DataView(header.buffer).setUint32(deflateVideoHeader.length, media.total, true);
  return { ...media, format: "mjpeg-deflate", frames: [header, compressed], total };
}

export async function prepareVideo(source, video, {
  start, duration, quality, crop = centeredCrop(source), budget = DEFAULT_VIDEO_BUDGET,
  imageFormat = "jpeg", fps = OUTPUT_FPS, signal, onProgress = () => {},
}) {
  const still = source.kind === "image";
  if (!still && (!Number.isInteger(fps) || fps < MIN_VIDEO_FPS || fps > MAX_VIDEO_FPS)) {
    throw new Error(`视频帧率须为 ${MIN_VIDEO_FPS} 至 ${MAX_VIDEO_FPS} 的整数。`);
  }
  const availableDuration = source.duration;
  if (!still && (!Number.isFinite(start) || !Number.isFinite(duration) || start < 0 || duration <= 0 ||
      start >= availableDuration || start + duration > availableDuration + 0.05)) {
    throw new Error("片段的开始时间和时长超出了原视频范围");
  }
  const frameCount = still ? 1 : Math.max(1,
    Math.ceil(Math.min(duration, availableDuration - start) * fps - 1e-6));
  if (!still && frameCount > fps * 60 * 10) throw new Error("片段过长，请先缩短视频");
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = OUTPUT_SIZE;
  const context = canvas.getContext("2d", { alpha: false });
  abortIfRequested(signal);
  if (still && imageFormat === "rgb565") {
    context.imageSmoothingEnabled = false;
    drawCrop(context, source.image, crop);
    const frame = encodeRgb565(context.getImageData(0, 0, OUTPUT_SIZE, OUTPUT_SIZE).data);
    if (frame.length > budget) throw new Error("可用空间不足以存放 RGB565 图片。");
    onProgress(1, frame.length, 1, 1);
    return { kind: "image", format: "rgb565", frames: [frame], total: frame.length, frameCount: 1, duration: 0 };
  }
  context.translate(OUTPUT_SIZE, OUTPUT_SIZE);
  context.rotate(Math.PI);
  const timed = !still && fps !== OUTPUT_FPS;
  const frames = timed ? [Uint8Array.of(...videoFpsHeader, fps)] : [];
  let total = timed ? frames[0].length : 0;
  video.pause();
  for (let index = 0; index < frameCount; index++) {
    abortIfRequested(signal);
    if (still) {
      drawCrop(context, source.image, crop);
    } else {
      const time = Math.max(0, Math.min(start + index / fps, availableDuration - 0.001));
      if (source.kind === "avi") {
        const frame = aviFrameAt(source, time);
        const bitmap = await createImageBitmap(new Blob([frame], { type: "image/jpeg" }));
        try { drawCrop(context, bitmap, crop); } finally { bitmap.close(); }
      } else {
        await seekVideo(video, time, signal);
        drawCrop(context, video, crop);
      }
    }
    const blob = await new Promise((resolve, reject) => canvas.toBlob(
      (result) => result ? resolve(result) : reject(new Error("浏览器无法生成 JPEG")),
      "image/jpeg", quality));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    abortIfRequested(signal);
    const info = jpegInfo(bytes);
    if (!info.baseline || info.width !== OUTPUT_SIZE || info.height !== OUTPUT_SIZE) {
      throw new Error("当前浏览器生成的 JPEG 与播放器不兼容，请使用最新版 Chrome 或 Edge");
    }
    if (bytes.length > MAX_FRAME_BYTES) throw new Error("单帧数据过大，请降低 JPEG 质量");
    total += bytes.length;
    if (total > budget) {
      throw new Error(still ? "图片超过存储预算，请降低 JPEG 画质" : "转换结果超过存储预算，请缩短片段或降低 JPEG 画质");
    }
    frames.push(bytes);
    onProgress((index + 1) / frameCount, total, index + 1, frameCount);
  }
  return { kind: still ? "image" : "video", format: still ? "jpeg" : "mjpeg", frames, total, frameCount,
    fps: still ? 0 : fps, duration: still ? 0 : frameCount / fps, start, quality };
}
