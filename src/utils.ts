import type { Env, JWTPayload } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function base64UrlEncode(data: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < data.length; i++) {
    binary += String.fromCharCode(data[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function getJwtSecret(env: Env): string {
  return env.JWT_SECRET || "dev-fallback-secret-change-in-production";
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: 100000,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  return `${base64UrlEncode(salt)}.${base64UrlEncode(new Uint8Array(bits))}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split(".");
  if (parts.length !== 2) return false;
  const salt = base64UrlDecode(parts[0]);
  const expectedHash = parts[1];

  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: 100000,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  const actualHash = base64UrlEncode(new Uint8Array(bits));
  return actualHash === expectedHash;
}

export async function signJWT(
  payload: Omit<JWTPayload, "exp">,
  env: Env,
  ttlSeconds = 86400 * 7
): Promise<string> {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const fullPayload: JWTPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const body = base64UrlEncode(encoder.encode(JSON.stringify(fullPayload)));
  const signingInput = `${header}.${body}`;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(getJwtSecret(env)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export async function verifyJWT(token: string, env: Env): Promise<JWTPayload | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [header, body, sig] = parts;
    const signingInput = `${header}.${body}`;

    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(getJwtSecret(env)),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      base64UrlDecode(sig),
      encoder.encode(signingInput)
    );
    if (!valid) return null;

    const payload = JSON.parse(decoder.decode(base64UrlDecode(body))) as JWTPayload;
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export function errorResponse(message: string, status = 400): Response {
  return jsonResponse({ error: message }, status);
}

export function makeDmRoomId(uidA: string, uidB: string): string {
  return `dm_${[uidA, uidB].sort().join("_")}`;
}

export function makeGroupRoomId(groupId: string): string {
  return `group_${groupId}`;
}

function getMimeType(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith("manifest.json")) return "application/manifest+json; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".ico")) return "image/x-icon";
  return "text/plain; charset=utf-8";
}

export async function fetchFromGitHub(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  rawPath: string
): Promise<Response> {
  const url = new URL(request.url);
  let filePath = rawPath === "/" ? "index.html" : rawPath.replace(/^\/+/, "");

  if (filePath.includes("..") || filePath.startsWith(".git")) {
    return new Response("Forbidden", { status: 403 });
  }

  const githubRawUrl = `https://raw.githubusercontent.com/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/${env.GITHUB_BRANCH}/${filePath}`;
  const cache = caches.default;
  const cacheKey = new Request(githubRawUrl, { method: "GET" });

  const forceRefresh = url.searchParams.get("refresh") === "1";
  if (!forceRefresh) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
  }

  const headers: HeadersInit = {
    "User-Agent": "Cloudflare-Worker-Chat-Proxy",
  };
  if (env.GITHUB_TOKEN) {
    headers["Authorization"] = `Bearer ${env.GITHUB_TOKEN}`;
  }

  const ghRes = await fetch(githubRawUrl, { headers });
  if (!ghRes.ok) {
    return new Response(`GitHub Resource Not Found: ${filePath}`, { status: ghRes.status });
  }

  const response = new Response(ghRes.body, {
    status: 200,
    headers: {
      "Content-Type": getMimeType(filePath),
      "Cache-Control": "public, max-age=120",
    },
  });

  ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

// =========================================================================
// 动态生成 PWA 桌面高清 PNG 图标（免手动做图上传）
// =========================================================================
function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  view.setUint32(8 + data.length, crc, false);
  return out;
}

export async function generateAppIconPng(size: number): Promise<Uint8Array> {
  const stride = size + 1;
  const raw = new Uint8Array(stride * size);

  const cx = size * 0.5;
  const cy = size * 0.47;
  const rx = size * 0.30;
  const ry = size * 0.23;

  for (let y = 0; y < size; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0;
    for (let x = 0; x < size; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const inBubble = dx * dx + dy * dy <= 1;
      const inTail =
        x >= size * 0.25 &&
        x <= size * 0.42 &&
        y >= size * 0.62 &&
        y <= size * 0.78 &&
        x - size * 0.25 <= (size * 0.78 - y) * 1.1;

      let inDot = false;
      for (const dotX of [0.38, 0.5, 0.62]) {
        const ddx = x - size * dotX;
        const ddy = y - cy;
        if (ddx * ddx + ddy * ddy <= (size * 0.036) ** 2) {
          inDot = true;
          break;
        }
      }

      raw[rowOffset + 1 + x] = (inBubble || inTail) && !inDot ? 1 : 0;
    }
  }

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, size, false);
  ihdrView.setUint32(4, size, false);
  ihdr[8] = 8;
  ihdr[9] = 3;

  // 调色板：0 = #5865F2（品牌紫蓝），1 = #FFFFFF（白色气泡）
  const plte = new Uint8Array([0x58, 0x65, 0xf2, 0xff, 0xff, 0xff]);

  const inputStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(raw);
      controller.close();
    },
  });
  const compressedStream = inputStream.pipeThrough(
    new CompressionStream("deflate") as unknown as TransformStream<Uint8Array, Uint8Array>
  );
  const compressedBuf = new Uint8Array(await new Response(compressedStream).arrayBuffer());

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const c1 = pngChunk("IHDR", ihdr);
  const c2 = pngChunk("PLTE", plte);
  const c3 = pngChunk("IDAT", compressedBuf);
  const c4 = pngChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length + c4.length);
  let offset = 0;
  for (const part of [sig, c1, c2, c3, c4]) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}
