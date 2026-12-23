const EVENTS = ["create", "update", "delete", "load"];
const WEBHOOK_RE = /^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/[\w-]+$/;
const MAX_SCRIPTS = 100;
const MAX_BYTES = 1024 * 1024; // D1 cho tối đa 2 MB mỗi dòng

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if ((path.startsWith("/api/") || path.startsWith("/p/")) && !env.DB) return json({ error: "Worker chưa gắn D1 với tên DB" }, 503);
      if (path.startsWith("/api/") || path.startsWith("/p/")) await ensureSchema(env.DB);
      if (path.startsWith("/api/")) return await apiRouter(request, env, ctx, url);
      if (path.startsWith("/p/")) return await privateScript(request, env, ctx, path.slice(3));
      if (path === "/health") return json({ ok: true, service: "script-hosting-manager" });

      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("Request error:", error);
      return json({ error: "Internal server error" }, 500);
    }
  }
};

async function apiRouter(request, env, ctx, url) {
  const path = url.pathname, method = request.method;
  const key = request.headers.get("X-Owner-Key") || "";
  if (!/^[a-f0-9]{64}$/.test(key)) return json({ error: "Thiếu mã kho" }, 401);
  const owner = await sha256(key);
  const db = env.DB, now = new Date().toISOString();

  if (path === "/api/me") return json({ owner });

  if (path === "/api/webhook") {
    if (method === "GET") {
      const row = await db.prepare("SELECT url, events FROM webhooks WHERE owner = ?").bind(owner).first();
      return json({ url: row?.url || "", events: row ? row.events.split(",").filter(Boolean) : EVENTS });
    }
    if (method === "PUT") {
      const body = await readJson(request);
      const hook = cleanText(body?.url, 300);
      if (!hook) {
        await db.prepare("DELETE FROM webhooks WHERE owner = ?").bind(owner).run();
        return json({ ok: true });
      }
      if (!WEBHOOK_RE.test(hook)) return json({ error: "Chỉ nhận link webhook Discord" }, 400);
      const events = EVENTS.filter(e => body.events?.includes(e)).join(",");
      await db.prepare("INSERT INTO webhooks (owner, url, events) VALUES (?, ?, ?) ON CONFLICT(owner) DO UPDATE SET url = excluded.url, events = excluded.events")
        .bind(owner, hook, events).run();
      return json({ ok: true });
    }
  }
  if (path === "/api/webhook/test" && method === "POST") {
    const row = await db.prepare("SELECT url FROM webhooks WHERE owner = ?").bind(owner).first();
    if (!row) return json({ error: "Hãy lưu webhook trước" }, 400);
    return (await send(row.url, "✅ Webhook đã hoạt động")) ? json({ ok: true }) : json({ error: "Discord từ chối webhook này" }, 502);
  }

  if (path === "/api/scripts" && method === "GET") {
    const result = await db.prepare("SELECT id, slug, title, language, views, access_token, created_at, updated_at FROM scripts WHERE owner = ? ORDER BY created_at DESC").bind(owner).all();
    return json({ scripts: result.results || [] });
  }

  if (path === "/api/scripts" && method === "POST") {
    const input = await readScript(request);
    if (input.error) return json({ error: input.error }, 400);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM scripts WHERE owner = ?").bind(owner).first();
    if (count.n >= MAX_SCRIPTS) return json({ error: `Mỗi kho tối đa ${MAX_SCRIPTS} script` }, 429);
    const id = crypto.randomUUID();
    await db.prepare("INSERT INTO scripts (id, slug, title, language, content, access_token, views, created_at, updated_at, owner) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)")
      .bind(id, await uniqueSlug(db), input.title, input.language, input.content, randomToken(), now, now, owner).run();
    notify(env, ctx, owner, "create", `🆕 Đã tạo script: ${input.title}`);
    return json({ ok: true, id }, 201);
  }

  const match = path.match(/^\/api\/scripts\/([a-f0-9-]+)(\/link)?$/i);
  if (!match) return json({ error: "Not found" }, 404);
  const row = await db.prepare("SELECT id, title, language, content, access_token FROM scripts WHERE id = ? AND owner = ?").bind(match[1], owner).first();
  if (!row) return json({ error: "Không tìm thấy script" }, 404);

  if (match[2] && method === "POST") {
    const body = await readJson(request);
    let token = row.access_token;
    // Chỉ đổi token khi người dùng yêu cầu, để loader đang dùng trong game không bị hỏng.
    if (!token || body?.rotate === true) {
      token = randomToken();
      await db.prepare("UPDATE scripts SET access_token = ?, updated_at = ? WHERE id = ?").bind(token, now, row.id).run();
      if (row.access_token) notify(env, ctx, owner, "update", `🔁 Đã đổi link: ${row.title}`);
    }
    return json({ token });
  }
  if (method === "GET") return json({ script: row });
  if (method === "PUT") {
    const input = await readScript(request);
    if (input.error) return json({ error: input.error }, 400);
    await db.prepare("UPDATE scripts SET title = ?, language = ?, content = ?, updated_at = ? WHERE id = ?")
      .bind(input.title, input.language, input.content, now, row.id).run();
    notify(env, ctx, owner, "update", `✏️ Đã cập nhật: ${input.title}`);
    return json({ ok: true });
  }
  if (method === "DELETE") {
    await db.prepare("DELETE FROM scripts WHERE id = ?").bind(row.id).run();
    notify(env, ctx, owner, "delete", `🗑️ Đã xóa: ${row.title}`);
    return json({ ok: true });
  }
  return json({ error: "Method not allowed" }, 405);
}

async function readScript(request) {
  const body = await readJson(request);
  const title = cleanText(body?.title, 100);
  const language = cleanText(body?.language || "lua", 24).toLowerCase();
  const content = typeof body?.content === "string" ? body.content.replace(/^\uFEFF/, "") : "";
  if (!title || !content.trim()) return { error: "Cần nhập tên và source" };
  if (new TextEncoder().encode(content).length > MAX_BYTES) return { error: "Source quá lớn (tối đa 1 MB)" };
  return { title, language, content };
}

async function send(url, text) {
  try {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }) });
    return res.ok;
  } catch { return false; }
}

function notify(env, ctx, owner, event, text) {
  if (!owner) return;
  ctx.waitUntil((async () => {
    const hook = await env.DB.prepare("SELECT url, events FROM webhooks WHERE owner = ?").bind(owner).first();
    if (hook && hook.events.split(",").includes(event)) await send(hook.url, text);
  })().catch(e => console.error("Webhook error:", e)));
}

// Tự tạo bảng/cột còn thiếu, không cần chạy migration bằng tay.
let ready;
function ensureSchema(db) {
  return ready ||= (async () => {
    await db.prepare("CREATE TABLE IF NOT EXISTS scripts (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, language TEXT NOT NULL DEFAULT 'lua', content TEXT NOT NULL, access_token TEXT, views INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)").run();
    const cols = (await db.prepare("PRAGMA table_info(scripts)").all()).results.map(c => c.name);
    for (const [name, type] of [["access_token", "TEXT"], ["owner", "TEXT"], ["last_ping", "INTEGER NOT NULL DEFAULT 0"]]) {
      if (!cols.includes(name)) await db.prepare(`ALTER TABLE scripts ADD COLUMN ${name} ${type}`).run();
    }
    await db.prepare("CREATE TABLE IF NOT EXISTS webhooks (owner TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL)").run();
  })().catch(e => { ready = null; throw e; });
}

async function sha256(value) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

async function privateScript(request, env, ctx, token) {
  if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(token)) return new Response("Not found", { status: 404 });
  const row = await env.DB.prepare(
    "SELECT id, slug, content, title, language, owner FROM scripts WHERE access_token = ?"
  ).bind(token).first();
  if (!row) return new Response("Invalid or revoked link", { status: 404 });
  if (request.method === "GET") {
    await env.DB.prepare("UPDATE scripts SET views = views + 1 WHERE id = ?").bind(row.id).run();
    // Báo tối đa 1 lần/phút cho mỗi script để không spam Discord.
    const t = Math.floor(Date.now() / 1000);
    const ping = await env.DB.prepare("UPDATE scripts SET last_ping = ? WHERE id = ? AND last_ping < ?").bind(t, row.id, t - 60).run();
    if (ping.meta.changes) notify(env, ctx, row.owner, "load", `▶️ Script vừa được tải: ${row.title}`);
  }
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
function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
