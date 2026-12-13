import { DOWNLOAD_DISPLAY_CODES } from "./broker.js";
export { DeviceBroker } from "./broker.js";

const ID = /^[a-f0-9]{12}$/;
const SECRET = /^[a-f0-9]{64}$/;
const MAX_MEDIA = 5 * 1024 * 1024;
const encoder = new TextEncoder();

function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}

async function hash(value) {
  return crypto.subtle.digest("SHA-256", encoder.encode(value));
}

async function matches(request, expected) {
  const supplied = request.headers.get("Authorization")?.slice(7);
  if (!request.headers.get("Authorization")?.startsWith("Bearer ") || !SECRET.test(supplied ?? "")) {
    return false;
  }
  const [left, right] = await Promise.all([hash(supplied), hash(expected)]);
  return crypto.subtle.timingSafeEqual(left, right);
}

async function deviceToken(env, id) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(env.DEVICE_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(id));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function broker(env) {
  return env.BROKER.get(env.BROKER.idFromName("v1"));
}

function brokerRequest(env, id, path, body) {
  return broker(env).fetch(`https://broker.internal${path}`, {
    method: body ? "POST" : "GET",
    headers: { "X-Device-Id": id },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function deviceMqttUri(requestUrl, configuredOrigin) {
  try {
    const origin = configuredOrigin ? new URL(configuredOrigin) : requestUrl;
    if (origin.protocol !== "https:" || origin.port || origin.username || origin.password ||
        (configuredOrigin && (origin.pathname !== "/" || origin.search || origin.hash))) return null;
    const endpoint = new URL("/mqtt", origin);
    endpoint.protocol = "wss:";
    return endpoint.href.length <= 159 ? endpoint.href : null;
  } catch {
    return null;
  }
}

function objectKey(id, jobId) {
  return `${id}/${jobId}`;
}

async function enqueue(request, env, ctx, id) {
  const length = request.headers.get("Content-Length") ?? "";
  const size = Number(length);
  const kind = request.headers.get("X-Media-Kind");
  const crc32 = request.headers.get("X-Media-CRC32") ?? "";
  const downloadDisplay = request.headers.get("X-Download-Display") ?? undefined;
  if (!/^[1-9][0-9]*$/.test(length) || !request.body) return json({ error: "length_required" }, 411);
  if (size > MAX_MEDIA) return json({ error: "media_too_large" }, 413);
  if ((kind !== "image" && kind !== "video") || !/^[a-f0-9]{8}$/.test(crc32) ||
      (downloadDisplay !== undefined && !DOWNLOAD_DISPLAY_CODES.has(downloadDisplay))) {
    return json({ error: "invalid_media_metadata" }, 400);
  }

  const jobId = crypto.randomUUID().replaceAll("-", "");
  const job = { id, jobId, size, crc32, kind, downloadDisplay };
  const key = objectKey(id, jobId);
  const { readable, writable } = new FixedLengthStream(size);
  await Promise.all([
    env.MEDIA.put(key, readable),
    request.body.pipeTo(writable),
  ]);
  const result = await brokerRequest(env, id, "/queue", job);
  if (!result.ok) {
    ctx.waitUntil(env.MEDIA.delete(key));
    return json({ error: "queue_failed" }, 502);
  }
  const queued = await result.json();
  if (/^[a-f0-9]{32}$/.test(queued.previousJobId ?? "")) {
    ctx.waitUntil(env.MEDIA.delete(objectKey(id, queued.previousJobId)));
  }
  return json({ jobId: queued.jobId, status: queued.status }, 202);
}

async function download(request, env, jobId) {
  const id = request.headers.get("X-Device-Id") ?? "";
  if (!ID.test(id) || !(await matches(request, await deviceToken(env, id)))) {
    return json({ error: "unauthorized" }, 401);
  }
  const allowed = await brokerRequest(env, id, `/media/${jobId}`);
  if (allowed.status !== 204) return json({ error: "not_found" }, 404);
  const object = await env.MEDIA.get(objectKey(id, jobId));
  if (!object) return json({ error: "not_found" }, 404);
  return new Response(object.body, { headers: {
    "Cache-Control": "no-store",
    "Content-Type": "application/octet-stream",
    "Content-Length": String(object.size),
  } });
}

async function route(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const configured = SECRET.test(env.OPERATOR_KEY ?? "") && SECRET.test(env.DEVICE_KEY ?? "");
  if (path === "/api/health" && request.method === "GET") {
    return json({ ready: configured }, configured ? 200 : 503);
  }
  if (!configured) return json({ error: "cloud_setup_required" }, 503);

  if (path === "/mqtt" && request.method === "GET") {
    // Ignore client headers intended for the private Durable Object endpoints.
    const headers = new Headers(request.headers);
    headers.delete("X-Device-Id");
    return broker(env).fetch(new Request("https://broker.internal/mqtt", { headers }));
  }

  const media = /^\/api\/device\/media\/([a-f0-9]{32})$/.exec(path);
  if (media && request.method === "GET") return download(request, env, media[1]);

  const action = /^\/api\/devices\/([a-f0-9]{12})\/(provision|media|status)$/.exec(path);
  if (!action) return json({ error: "not_found" }, 404);
  if (!(await matches(request, env.OPERATOR_KEY))) return json({ error: "unauthorized" }, 401);

  const [, id, operation] = action;
  if (operation === "status" && request.method === "GET") {
    const result = await brokerRequest(env, id, "/status");
    return json(await result.json(), result.status);
  }
  if (operation === "provision" && request.method === "POST") {
    const mqttUri = deviceMqttUri(url, env.DEVICE_ORIGIN);
    if (!mqttUri) return json({ error: "invalid_device_origin" }, 503);
    return json({ token: await deviceToken(env, id), mqttUri });
  }
  if (operation === "media" && request.method === "POST") return enqueue(request, env, ctx, id);
  return json({ error: "method_not_allowed" }, 405);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      console.error("TouchLCD4 request failed", error.name);
      return json({ error: "cloud_request_failed" }, 502);
    }
  },
};
