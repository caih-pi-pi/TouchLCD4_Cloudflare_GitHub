import { aviFrameAt, centeredCrop, drawCrop, fitCrop, loadAvi, waitEvent } from "./video.js";

const IMAGE_EXTENSION = /\.(apng|avif|bmp|gif|jpe?g|png|webp|heic|heif)$/i;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function createCropEditor($, { onChange, onError, useNearestNeighbor = () => false }) {
  const panel = $("cropEditor");
  const drop = $("emptyPreview").parentElement;
  const surface = $("cropSurface");
  const box = $("cropBox");
  const video = $("preview");
  const image = $("aviPreview");
  const output = $("cropOutput").getContext("2d", { alpha: false });
  const zoom = $("cropZoom");
  const reset = $("cropReset");
  const playback = $("previewPlayback");
  const toggle = $("previewToggle");
  const timeline = $("previewTime");
  const clock = $("previewClock");
  let source, crop, url, aviFrame, drag;
  let busy = false;
  let playing = false;
  let animation;
  let clipStart = 0, clipEnd = 0, position = 0, lastTick = 0;

  function setUrl(element, blob) {
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(blob);
    element.src = url;
  }

  function pause() {
    playing = false;
    cancelAnimationFrame(animation);
    video.pause();
    toggle.textContent = "播放预览";
  }

  function clear() {
    pause();
    source = crop = aviFrame = drag = null;
    if (url) URL.revokeObjectURL(url);
    url = null;
    video.removeAttribute("src");
    image.removeAttribute("src");
    video.load();
    panel.hidden = video.hidden = image.hidden = true;
    drop.hidden = false;
  }

  function paint() {
    if (!source || busy) return;
    const drawable = source.kind === "video" ? video : image;
    if (drawable === video ? video.readyState < 2 : !image.complete || !image.naturalWidth) return;
    const nearest = useNearestNeighbor();
    output.imageSmoothingEnabled = !nearest;
    output.canvas.style.imageRendering = nearest ? "pixelated" : "";
    drawCrop(output, drawable, crop);
  }

  function showCrop(next, edited = true) {
    crop = fitCrop(source, next);
    Object.assign(box.style, {
      left: `${100 * crop.x / source.width}%`,
      top: `${100 * crop.y / source.height}%`,
      width: `${100 * crop.size / source.width}%`,
      height: `${100 * crop.size / source.height}%`,
    });
    paint();
    if (edited) onChange();
  }

  function showTime(seconds) {
    timeline.value = String(seconds);
    const whole = Math.floor(seconds);
    clock.textContent = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  }

  function previewAt(seconds) {
    position = seconds;
    showTime(seconds);
    if (source.kind === "video") {
      video.currentTime = Math.min(seconds, Math.max(0, source.duration - 0.001));
    } else if (source.kind === "avi") {
      const frame = aviFrameAt(source, seconds);
      if (aviFrame !== frame) {
        aviFrame = frame;
        setUrl(image, new Blob([frame], { type: "image/jpeg" }));
      }
    }
  }

  function setRange(start, duration) {
    if (!source?.duration) return;
    pause();
    clipStart = clamp(Number.isFinite(start) ? start : 0, 0, source.duration);
    clipEnd = clamp(clipStart + Math.max(0, duration || 0), clipStart, source.duration);
    timeline.min = String(clipStart);
    timeline.max = String(clipEnd);
    timeline.disabled = toggle.disabled = busy || clipEnd <= clipStart;
    previewAt(clipStart);
  }

  async function load(file, signal) {
    clear();
    try {
      if (/\.avi$/i.test(file.name)) {
        if (file.size > 512 * 1024 * 1024) throw new Error("AVI 文件超过 512 MB，请先裁成短片");
        source = await loadAvi(file);
        image.hidden = false;
      } else if (file.type.startsWith("image/") || IMAGE_EXTENSION.test(file.name)) {
        const ready = waitEvent(image, "load", { signal, errorMessage: "浏览器无法读取此图片，请使用 JPG、PNG 或 WebP" });
        setUrl(image, file);
        await ready;
        source = { kind: "image", width: image.naturalWidth, height: image.naturalHeight, image };
        image.hidden = false;
      } else {
        const ready = waitEvent(video, "loadeddata", { signal });
        setUrl(video, file);
        await ready;
        if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error("视频时长无效");
        source = { kind: "video", width: video.videoWidth, height: video.videoHeight, duration: video.duration };
        video.hidden = false;
      }
      if (!source.width || !source.height) throw new Error("无法读取素材尺寸");
      surface.style.setProperty("--source-ratio", String(source.width / source.height));
      showCrop(centeredCrop(source), false);
      zoom.value = "1";
      playback.hidden = source.kind === "image";
      panel.hidden = false;
      drop.hidden = true;
      return source;
    } catch (error) {
      clear();
      throw error;
    }
  }

  function setBusy(value) {
    busy = value;
    for (const control of [box, zoom, reset]) control.disabled = busy;
    toggle.disabled = timeline.disabled = busy || clipEnd <= clipStart;
    if (busy) pause();
    else paint();
  }

  function tick(now) {
    if (!playing) return;
    const next = source.kind === "video" ? video.currentTime : position + (now - lastTick) / 1000;
    lastTick = now;
    if (next >= clipEnd || (source.kind === "video" && video.ended)) {
      pause();
      previewAt(clipStart);
      return;
    }
    if (source.kind === "avi") previewAt(next);
    else { showTime(next); paint(); }
    animation = requestAnimationFrame(tick);
  }

  toggle.addEventListener("click", async () => {
    if (!source || busy || clipEnd <= clipStart) return;
    if (playing) { pause(); return; }
    if (Number(timeline.value) >= clipEnd) previewAt(clipStart);
    playing = true;
    toggle.textContent = "暂停预览";
    try {
      if (source.kind === "video") await video.play();
      if (!playing) return;
      lastTick = performance.now();
      animation = requestAnimationFrame(tick);
    } catch (error) {
      if (playing) onError(error);
      pause();
    }
  });

  timeline.addEventListener("input", () => {
    pause();
    previewAt(Number(timeline.value));
  });
  video.addEventListener("seeked", paint);
  image.addEventListener("load", paint);

  box.addEventListener("pointerdown", (event) => {
    if (busy || !source || event.button !== 0) return;
    box.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, originX: event.clientX, originY: event.clientY, ...crop };
  });
  box.addEventListener("pointermove", (event) => {
    if (busy || event.pointerId !== drag?.id) return;
    const bounds = surface.getBoundingClientRect();
    showCrop({
      x: drag.x + (event.clientX - drag.originX) * source.width / bounds.width,
      y: drag.y + (event.clientY - drag.originY) * source.height / bounds.height,
      size: drag.size,
    });
  });
  box.addEventListener("lostpointercapture", () => { drag = null; });
  box.addEventListener("keydown", (event) => {
    const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const direction = directions[event.key];
    if (!direction || busy || !source) return;
    event.preventDefault();
    const step = Math.max(1, Math.round(crop.size * (event.shiftKey ? 0.1 : 0.01)));
    showCrop({ x: crop.x + direction[0] * step, y: crop.y + direction[1] * step, size: crop.size });
  });
  zoom.addEventListener("input", () => {
    if (!source || busy) return;
    const size = Math.min(source.width, source.height) / Number(zoom.value);
    const shift = (crop.size - size) / 2;
    showCrop({ x: crop.x + shift, y: crop.y + shift, size });
  });
  reset.addEventListener("click", () => {
    if (!source || busy) return;
    zoom.value = "1";
    showCrop(centeredCrop(source));
  });

  return { load, setBusy, setRange, video, get crop() { return crop; } };
}
