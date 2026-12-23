const COOKIE = "shm_session";
const SESSION_SECONDS = 60 * 60 * 12;
const SLUG_RE = /^[a-zA-Z0-9_-]{3,48}$/;
const ADMIN_PASSWORD = "huypham2012";
const SESSION_SECRET = "kiYMkpmZsCt-_uOt-P1gSrxuEnDwnUsi_oTTuKMzbXvGSBqaS52Sk6bXFG8SE9Cf";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path.startsWith("/api/")) return await apiRouter(request, env, url);
      if (path.startsWith("/p/")) return await privateScript(request, env, path.slice(3));
      if (path === "/health") return json({ ok: true, service: "script-hosting-manager" });
      if (path === "/health/config") {
        return json({
          service: "script-hosting-manager",
          adminPasswordConfigured: ADMIN_PASSWORD.length > 0,
          sessionSecretConfigured: SESSION_SECRET.length > 0
        });
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("Request error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
};

async function apiRouter(request, env, url) {
  const path = url.pathname;
  if (request.method === "POST" && path === "/api/login") return login(request, env);
  if (request.method === "POST" && path === "/api/logout") {
    return new Response(JSON.stringify({ ok: true }), {
      headers: { "Content-Type": "application/json", "Set-Cookie": clearCookie() }
    });
  }
  if (path === "/api/me" && request.method === "GET") {
    const session = await readSession(request, env);
    return json({ authenticated: !!session });
  }

  const session = await readSession(request, env);
  if (!session) return json({ error: "Unauthorized" }, 401);

  if (path === "/api/scripts" && request.method === "GET") {
    const result = await env.DB.prepare(
      "SELECT id, slug, title, language, views, created_at, updated_at FROM scripts ORDER BY created_at DESC"
    ).all();
    return json({ scripts: result.results || [] });
  }

  const tokenMatch = path.match(/^\/api\/scripts\/([a-f0-9-]+)\/token$/i);
  if (tokenMatch && request.method === "POST") {
    if (!sameOrigin(request)) return json({ error: "Invalid origin" }, 403);
    const token = randomToken();
    const result = await env.DB.prepare(
      "UPDATE scripts SET access_token = ?, updated_at = ? WHERE id = ?"
    ).bind(token, new Date().toISOString(), tokenMatch[1]).run();
    if (!result.meta.changes) return json({ error: "Not found" }, 404);
    const row = await env.DB.prepare("SELECT slug FROM scripts WHERE id = ?").bind(tokenMatch[1]).first();
    const rawUrl = new URL(`/p/${token}`, request.url).toString();
    const loader = `loadstring(game:HttpGet(${JSON.stringify(rawUrl)}))()`;
    return json({ ok: true, slug: row.slug, raw_url: rawUrl, loader });
  }

  if (path === "/api/stats" && request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS total, COALESCE(SUM(views), 0) AS views FROM scripts"
    ).first();
    return json({ total: row?.total || 0, views: row?.views || 0 });
  }

  if (path === "/api/scripts" && request.method === "POST") {
    if (!sameOrigin(request)) return json({ error: "Invalid origin" }, 403);
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const title = cleanText(body.title, 100);
    const language = cleanText(body.language || "lua", 24).toLowerCase();
    const content = typeof body.content === "string" ? body.content : "";
    if (!title || !content.trim()) return json({ error: "Title and source are required" }, 400);
    if (content.length > 500000) return json({ error: "Source is too large (500 KB max)" }, 413);

    let slug = typeof body.slug === "string" ? body.slug.trim() : "";
    if (slug && !SLUG_RE.test(slug)) return json({ error: "Slug must be 3–48 letters, numbers, _ or -" }, 400);
    if (!slug) slug = await uniqueSlug(env.DB);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    try {
      await env.DB.prepare(
        "INSERT INTO scripts (id, slug, title, language, content, views, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)"
      ).bind(id, slug, title, language, content, now, now).run();
    } catch {
      return json({ error: "That short code is already in use" }, 409);
    }
    return json({ ok: true, script: { id, slug, title, language, views: 0, created_at: now, updated_at: now } }, 201);
  }

  const match = path.match(/^\/api\/scripts\/([a-f0-9-]+)$/i);
  if (match && request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT id, slug, title, language, content, views, created_at, updated_at FROM scripts WHERE id = ?"
    ).bind(match[1]).first();
    return row ? json({ script: row }) : json({ error: "Not found" }, 404);
  }

  if (match && request.method === "PUT") {
    if (!sameOrigin(request)) return json({ error: "Invalid origin" }, 403);
    const body = await readJson(request);
    if (!body) return json({ error: "Invalid JSON" }, 400);
    const title = cleanText(body.title, 100);
    const language = cleanText(body.language || "lua", 24).toLowerCase();
    const content = typeof body.content === "string" ? body.content : "";
    if (!title || !content.trim()) return json({ error: "Title and source are required" }, 400);
    if (content.length > 500000) return json({ error: "Source is too large (500 KB max)" }, 413);
    const now = new Date().toISOString();
    const result = await env.DB.prepare(
      "UPDATE scripts SET title = ?, language = ?, content = ?, updated_at = ? WHERE id = ?"
    ).bind(title, language, content, now, match[1]).run();
    if (!result.meta.changes) return json({ error: "Not found" }, 404);
    return json({ ok: true });
  }

  if (match && request.method === "DELETE") {
    if (!sameOrigin(request)) return json({ error: "Invalid origin" }, 403);
    const result = await env.DB.prepare("DELETE FROM scripts WHERE id = ?").bind(match[1]).run();
    return result.meta.changes ? json({ ok: true }) : json({ error: "Not found" }, 404);
  }

  return json({ error: "Not found" }, 404);
}

async function login(request, env) {
  if (!sameOrigin(request)) return json({ error: "Invalid origin" }, 403);
  if (!ADMIN_PASSWORD || !SESSION_SECRET) {
    return json({ error: "Server setup incomplete: configure credentials in source" }, 503);
  }
  const body = await readJson(request);
  if (!body || typeof body.password !== "string") return json({ error: "Password required" }, 400);
  if (body.password.length > 256 || body.password !== ADMIN_PASSWORD) {
    return json({ error: "Incorrect password" }, 401);
  }
  const expires = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
  const payload = btoa(JSON.stringify({ exp: expires, nonce: crypto.randomUUID() }))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const signature = await sign(payload, SESSION_SECRET);
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie": `${COOKIE}=${payload}.${signature}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_SECONDS}`
    }
  });
}

async function readSession(request, env) {
  if (!SESSION_SECRET) return null;
  const raw = request.headers.get("Cookie") || "";
  const token = raw.split(";").map(x => x.trim()).find(x => x.startsWith(COOKIE + "="))?.slice(COOKIE.length + 1);
  if (!token || !token.includes(".")) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const expected = await sign(payload, SESSION_SECRET);
  if (!constantTimeEqual(signature, expected)) return null;
  try {
    const data = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
    return data.exp > Math.floor(Date.now() / 1000) ? data : null;
  } catch { return null; }
}

async function sign(value, secret) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(sig)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function privateScript(request, env, token) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) return new Response("Not found", { status: 404 });
  const row = await env.DB.prepare(
    "SELECT id, slug, content, title, language FROM scripts WHERE access_token = ?"
  ).bind(token).first();
  if (!row) return new Response("Invalid or revoked link", { status: 404 });
  await env.DB.prepare("UPDATE scripts SET views = views + 1 WHERE id = ?").bind(row.id).run();
  return new Response(request.method === "HEAD" ? null : row.content, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Content-Disposition": `inline; filename="${safeFilename(row.title)}.${extension(row.language)}"`
    }
  });
}


function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

async function uniqueSlug(db) {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  for (let attempt = 0; attempt < 8; attempt++) {
    const bytes = crypto.getRandomValues(new Uint8Array(7));
    const slug = Array.from(bytes, b => alphabet[b % alphabet.length]).join("");
    const exists = await db.prepare("SELECT 1 FROM scripts WHERE slug = ?").bind(slug).first();
    if (!exists) return slug;
  }
  throw new Error("Could not allocate a short code");
}
async function readJson(request) { try { return await request.json(); } catch { return null; } }
function cleanText(value, max) { return typeof value === "string" ? value.trim().slice(0, max) : ""; }
function safeFilename(value) { return String(value || "script").replace(/[^a-z0-9_-]/gi, "_").slice(0, 60) || "script"; }
function extension(language) { return ({ lua: "lua", javascript: "js", js: "js", python: "py", py: "py", html: "html", css: "css", json: "json", txt: "txt" })[language] || "txt"; }
function sameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin) return true;
  try { return new URL(origin).host === new URL(request.url).host; } catch { return false; }
}
function clearCookie() { return `${COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`; }
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
