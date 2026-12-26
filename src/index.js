const EVENTS = ["create", "update", "delete", "load"];
const WEBHOOK_RE = /^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/[\w-]+$/;
const MAX_SCRIPTS = 100;
const MAX_BYTES = 2 * 1024 * 1024;
const PART = 500000; // ký tự mỗi phần: D1 chỉ cho 2.000.000 byte mỗi dòng nên phải chia nhỏ

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      const needsDb = path.startsWith("/api/") || path.startsWith("/p/") || path.startsWith("/k/") || path.startsWith("/v/") || path.startsWith("/s/");
      if (needsDb && !env.DB) return json({ error: "Worker chưa gắn D1 với tên DB" }, 503);
      if (needsDb) await ensureSchema(env.DB);
      if (path.startsWith("/api/public/")) return await publicApiRouter(request, env, ctx, url);
      if (path.startsWith("/api/")) return await apiRouter(request, env, ctx, url);
      if (path.startsWith("/p/")) return await privateScript(request, env, ctx, path.slice(3));
      if (path.startsWith("/k/")) return await publicKeyPage(request, env, path.slice(3));
      if (path.startsWith("/v/")) return await gatePage(env, path.slice(3));
      if (path.startsWith("/s/")) return await shortLink(env, url);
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

  if (path === "/api/ai" && (method === "GET" || method === "POST")) return await aiRoute(request, env, owner);

  if (path === "/api/links" && method === "GET") {
    const result = await db.prepare("SELECT code, url, views FROM links WHERE owner = ? ORDER BY created_at DESC").bind(owner).all();
    return json({ links: result.results || [] });
  }
  if (path === "/api/links" && method === "POST") {
    const body = await readJson(request);
    const target = cleanText(body?.url, 2000);
    let ok = false;
    try { ok = new URL(target).protocol === "https:"; } catch {}
    if (!ok) return json({ error: "Chỉ nhận link https://" }, 400);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM links WHERE owner = ?").bind(owner).first();
    if (count.n >= MAX_SCRIPTS) return json({ error: `Mỗi kho tối đa ${MAX_SCRIPTS} link` }, 429);
    const code = randomToken().slice(0, 8);
    await db.prepare("INSERT INTO links (code, owner, url, views, created_at) VALUES (?, ?, ?, 0, ?)").bind(code, owner, target, now).run();
    return json({ code }, 201);
  }
  const linkMatch = path.match(/^\/api\/links\/([a-f0-9]{8})$/);
  if (linkMatch && method === "DELETE") {
    await db.prepare("DELETE FROM links WHERE code = ? AND owner = ?").bind(linkMatch[1], owner).run();
    return json({ ok: true });
  }

  if (path === "/api/scripts" && method === "GET") {
    const result = await db.prepare("SELECT id, slug, title, language, views, access_token, require_key, shortener, key_hours, created_at, updated_at FROM scripts WHERE owner = ? ORDER BY created_at DESC").bind(owner).all();
    return json({ scripts: result.results || [] });
  }

  if (path === "/api/scripts" && method === "POST") {
    const input = await readScript(request);
    if (input.error) return json({ error: input.error }, 400);
    const count = await db.prepare("SELECT COUNT(*) AS n FROM scripts WHERE owner = ?").bind(owner).first();
    if (count.n >= MAX_SCRIPTS) return json({ error: `Mỗi kho tối đa ${MAX_SCRIPTS} script` }, 429);
    const id = crypto.randomUUID();
    const parts = split(input.content);
    await db.batch([
      db.prepare("INSERT INTO scripts (id, slug, title, language, content, access_token, views, created_at, updated_at, owner) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)")
        .bind(id, await uniqueSlug(db), input.title, input.language, parts[0], randomToken(), now, now, owner),
      ...saveRest(db, id, parts)
    ]);
    notify(env, ctx, owner, "create", `🆕 Đã tạo script: ${input.title}`);
    return json({ ok: true, id }, 201);
  }

  const match = path.match(/^\/api\/scripts\/([a-f0-9-]+)(\/link|\/keys|\/require-key|\/getkey)?$/i);
  const keyMatch = !match && path.match(/^\/api\/scripts\/([a-f0-9-]+)\/keys\/([a-f0-9-]+)$/i);
  if (!match && !keyMatch) return json({ error: "Not found" }, 404);
  const scriptId = (match || keyMatch)[1];
  const row = await db.prepare("SELECT id, slug, title, language, content, access_token, require_key FROM scripts WHERE id = ? AND owner = ?").bind(scriptId, owner).first();
  if (!row) return json({ error: "Không tìm thấy script" }, 404);

  if (keyMatch && method === "DELETE") {
    await db.prepare("DELETE FROM keys WHERE id = ? AND script_id = ?").bind(keyMatch[2], row.id).run();
    return json({ ok: true });
  }

  if (match[2] === "/keys" && method === "GET") {
    const result = await db.prepare("SELECT id, value, note, max_uses, uses, expires_at, revoked, created_at FROM keys WHERE script_id = ? ORDER BY created_at DESC").bind(row.id).all();
    return json({ keys: result.results || [] });
  }
  if (match[2] === "/keys" && method === "POST") {
    const body = await readJson(request);
    const days = Math.max(0, Math.min(3650, Number(body?.days) || 0)); // 0 = không hết hạn
    const maxUses = Math.max(0, Math.min(100000, Number(body?.max_uses) || 0)); // 0 = không giới hạn
    const note = cleanText(body?.note, 80);
    const id = crypto.randomUUID(), value = keyValue();
    const expiresAt = days ? new Date(Date.now() + days * 86400000).toISOString() : null;
    await db.prepare("INSERT INTO keys (id, script_id, value, note, max_uses, uses, expires_at, revoked, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, 0, ?)")
      .bind(id, row.id, value, note, maxUses, expiresAt, now).run();
    return json({ id, value, expires_at: expiresAt, max_uses: maxUses }, 201);
  }
  if (match[2] === "/require-key" && method === "POST") {
    const body = await readJson(request);
    const enabled = body?.enabled === true ? 1 : 0;
    await db.prepare("UPDATE scripts SET require_key = ?, updated_at = ? WHERE id = ?").bind(enabled, now, row.id).run();
    return json({ ok: true, require_key: !!enabled, slug: row.slug });
  }

  if (match[2] === "/getkey" && method === "POST") {
    const body = await readJson(request);
    const shortener = cleanText(body?.shortener, 500);
    if (shortener && !parseGate(shortener) && !(shortener.startsWith("https://") && shortener.includes("{url}"))) return json({ error: "API rút gọn phải bắt đầu bằng https:// và có {url}" }, 400);
    const hours = Math.max(1, Math.min(8760, Math.floor(Number(body?.key_hours)) || 168));
    await db.prepare("UPDATE scripts SET shortener = ?, key_hours = ? WHERE id = ?").bind(shortener || null, hours, row.id).run();
    await db.prepare("DELETE FROM gates WHERE script_id = ?").bind(row.id).run();
    return json({ ok: true });
  }

  if (match[2] === "/link" && method === "POST") {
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
  if (match[2]) return json({ error: "Method not allowed" }, 405);
  if (method === "GET") return json({ script: { ...row, content: await fullContent(db, row) } });
  if (method === "PUT") {
    const input = await readScript(request);
    if (input.error) return json({ error: input.error }, 400);
    const parts = split(input.content);
    await db.batch([
      db.prepare("UPDATE scripts SET title = ?, language = ?, content = ?, updated_at = ? WHERE id = ?")
        .bind(input.title, input.language, parts[0], now, row.id),
      db.prepare("DELETE FROM script_parts WHERE script_id = ?").bind(row.id),
      ...saveRest(db, row.id, parts)
    ]);
    notify(env, ctx, owner, "update", `✏️ Đã cập nhật: ${input.title}`);
    return json({ ok: true });
  }
  if (method === "DELETE") {
    await db.batch([
      db.prepare("DELETE FROM script_parts WHERE script_id = ?").bind(row.id),
      db.prepare("DELETE FROM scripts WHERE id = ?").bind(row.id)
    ]);
    notify(env, ctx, owner, "delete", `🗑️ Đã xóa: ${row.title}`);
    return json({ ok: true });
  }
  return json({ error: "Method not allowed" }, 405);
}

// ---- AI Huy Phạm: chạy bằng Workers AI trong chính tài khoản Cloudflare, không cần API key ----
// Thử lần lượt: model đầu lỗi (ví dụ bị Cloudflare gỡ) thì dùng model sau.
const AI_MODELS = [
  { id: "@cf/google/gemma-4-26b-a4b-it", options: max => ({ max_completion_tokens: max, chat_template_kwargs: { enable_thinking: false } }) },
  { id: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", options: max => ({ max_tokens: max }) }
];
const AI_COST = { chat: 5, code: 10 }; // % mỗi lần dùng
const AI_SITE_LIMIT = 1500; // trần chung cả web mỗi ngày (%), để một người không dùng hết lượt miễn phí
const AI_SYSTEM = "Bạn là AI Huy Phạm, trợ lý của web Huy Pham. Trả lời bằng ngôn ngữ người dùng viết, mặc định tiếng Việt. Giỏi Lua, Roblox Luau, JavaScript và Python. Khi viết code, đặt trong khối ```. Không chắc thì nói rõ. Từ chối viết mã đánh cắp tài khoản, cookie, token hay mã độc.";

async function aiRoute(request, env, owner) {
  const db = env.DB, day = new Date().toISOString().slice(0, 10);
  const ip = await sha256("ip:" + (request.headers.get("CF-Connecting-IP") || "local"));
  const whos = [["o:" + owner, 100], ["i:" + ip, 100], ["site", AI_SITE_LIMIT]];
  const left = async () => {
    const values = [];
    for (const [who, max] of whos) {
      const row = await db.prepare("SELECT used FROM ai_usage WHERE day = ? AND who = ?").bind(day, who).first();
      values.push(Math.min(100, max - (row?.used || 0)));
    }
    return Math.max(0, Math.min(...values));
  };
  if (request.method === "GET") return json({ left: await left(), cost: AI_COST });

  if (!env.AI) return json({ error: "Web chưa bật Workers AI, hãy deploy lại với wrangler.jsonc mới" }, 503);
  const body = await readJson(request);
  const mode = body?.mode === "code" ? "code" : "chat", cost = AI_COST[mode];
  const messages = (Array.isArray(body?.messages) ? body.messages.slice(-6) : [])
    .filter(m => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map(m => ({ role: m.role, content: m.content.slice(0, 8000) }));
  if (messages.at(-1)?.role !== "user") return json({ error: "Hãy nhập câu hỏi" }, 400);

  // Trừ trước bằng một câu lệnh duy nhất để gửi song song cũng không vượt được hạn mức; lỗi thì hoàn lại.
  const taken = [];
  const refund = async () => { for (const who of taken) await db.prepare("UPDATE ai_usage SET used = used - ? WHERE day = ? AND who = ?").bind(cost, day, who).run(); };
  for (const [who, max] of whos) {
    const r = await db.prepare("INSERT INTO ai_usage (day, who, used) VALUES (?, ?, ?) ON CONFLICT(day, who) DO UPDATE SET used = used + excluded.used WHERE used + excluded.used <= ?")
      .bind(day, who, cost, max).run();
    if (!r.meta.changes) { await refund(); return json({ error: who === "site" ? "AI của web đã hết lượt hôm nay" : "Bạn đã hết lượt hôm nay. Lượt mới lúc 07:00 sáng (giờ Việt Nam)." }, 429); }
    taken.push(who);
  }
  let reply = "", problem = "model trả về rỗng";
  const prompt = [{ role: "system", content: AI_SYSTEM + (mode === "code" ? " Người dùng cần code hoàn chỉnh, chạy được, giải thích ngắn." : " Trả lời ngắn gọn.") }, ...messages];
  for (const model of AI_MODELS) {
    try {
      const out = await env.AI.run(model.id, { messages: prompt, ...model.options(mode === "code" ? 2500 : 800) });
      reply = String(out?.response || out?.choices?.[0]?.message?.content || "").replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trim();
    } catch (e) { console.error("AI error:", model.id, e); problem = String(e?.message || e).slice(0, 160); }
    if (reply) break;
  }
  if (!reply) { await refund(); return json({ error: `AI đang lỗi, bạn không bị trừ %. Chi tiết: ${problem}` }, 502); }
  return json({ reply, left: await left() });
}

function split(text) {
  const parts = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + PART, text.length);
    const c = text.charCodeAt(end - 1);
    if (end < text.length && c >= 0xd800 && c <= 0xdbff) end--; // không cắt đôi emoji
    parts.push(text.slice(i, end)); i = end;
  }
  return parts;
}
function saveRest(db, id, parts) {
  return parts.slice(1).map((part, i) => db.prepare("INSERT INTO script_parts (script_id, n, content) VALUES (?, ?, ?)").bind(id, i + 1, part));
}
async function fullContent(db, row) {
  const rest = await db.prepare("SELECT content FROM script_parts WHERE script_id = ? ORDER BY n").bind(row.id).all();
  return row.content + rest.results.map(p => p.content).join("");
}

async function readScript(request) {
  const body = await readJson(request);
  const title = cleanText(body?.title, 100);
  const language = cleanText(body?.language || "lua", 24).toLowerCase();
  const content = typeof body?.content === "string" ? body.content.replace(/^\uFEFF/, "") : "";
  if (!title || !content.trim()) return { error: "Cần nhập tên và source" };
  if (new TextEncoder().encode(content).length > MAX_BYTES) return { error: "Source quá lớn (tối đa 2 MB)" };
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
    for (const [name, type] of [["access_token", "TEXT"], ["owner", "TEXT"], ["last_ping", "INTEGER NOT NULL DEFAULT 0"], ["require_key", "INTEGER NOT NULL DEFAULT 0"], ["shortener", "TEXT"], ["key_hours", "INTEGER NOT NULL DEFAULT 168"]]) {
      if (!cols.includes(name)) await db.prepare(`ALTER TABLE scripts ADD COLUMN ${name} ${type}`).run();
    }
    await db.prepare("CREATE TABLE IF NOT EXISTS script_parts (script_id TEXT NOT NULL, n INTEGER NOT NULL, content TEXT NOT NULL, PRIMARY KEY (script_id, n))").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS webhooks (owner TEXT PRIMARY KEY, url TEXT NOT NULL, events TEXT NOT NULL)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, script_id TEXT NOT NULL, value TEXT NOT NULL UNIQUE, note TEXT, visitor TEXT, max_uses INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0, expires_at TEXT, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS gates (id TEXT PRIMARY KEY, script_id TEXT NOT NULL, visitor TEXT NOT NULL, url TEXT NOT NULL, created INTEGER NOT NULL, step INTEGER NOT NULL DEFAULT 0, step_at INTEGER NOT NULL)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS links (code TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL, views INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS link_waits (id TEXT PRIMARY KEY, code TEXT NOT NULL, created INTEGER NOT NULL)").run();
    await db.prepare("CREATE TABLE IF NOT EXISTS ai_usage (day TEXT NOT NULL, who TEXT NOT NULL, used INTEGER NOT NULL, PRIMARY KEY (day, who))").run();
    await db.prepare("CREATE INDEX IF NOT EXISTS idx_keys_script ON keys(script_id)").run();
    await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_keys_visitor ON keys(script_id, visitor)").run();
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
    "SELECT id, slug, content, title, language, owner, require_key FROM scripts WHERE access_token = ?"
  ).bind(token).first();
  if (!row) return new Response("Invalid or revoked link", { status: 404 });

  if (row.require_key) {
    const supplied = new URL(request.url).searchParams.get("key") || "";
    const check = await checkKey(env.DB, row.id, supplied);
    if (!check.ok) return new Response(check.reason + `\nLấy key tại: ${new URL(request.url).origin}/k/${row.slug}`, { status: 401 });
  }

  if (request.method === "GET") {
    await env.DB.prepare("UPDATE scripts SET views = views + 1 WHERE id = ?").bind(row.id).run();
    // Báo tối đa 1 lần/phút cho mỗi script để không spam Discord.
    const t = Math.floor(Date.now() / 1000);
    const ping = await env.DB.prepare("UPDATE scripts SET last_ping = ? WHERE id = ? AND last_ping < ?").bind(t, row.id, t - 60).run();
    if (ping.meta.changes) notify(env, ctx, row.owner, "load", `▶️ Script vừa được tải: ${row.title}`);
  }
  let body = request.method === "HEAD" ? null : await fullContent(env.DB, row);
  // Mỗi lượt tải đều được bọc lại khác nhau (biến/khoá đổi ngẫu nhiên) nên ai lấy response
  // cũng chỉ thấy khối mã hoá, không thấy source gốc; khi chạy trong game thì vẫn giải mã và chạy bình thường.
  if (body && row.language === "lua") body = wrapLua(body);
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Content-Disposition": `inline; filename="${safeFilename(row.title)}.${extension(row.language)}"`
    }
  });
}

// ---- Hệ thống key ----

function keyValue() {
  // Dạng XXXX-XXXX-XXXX-XXXX cho dễ đọc/dễ dán.
  const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const chars = Array.from(bytes, b => alphabet[b % alphabet.length]);
  return [0, 4, 8, 12].map(i => chars.slice(i, i + 4).join("")).join("-");
}

async function checkKey(db, scriptId, value) {
  value = cleanText(value, 40).toUpperCase();
  if (!value) return { ok: false, reason: "Thiếu key." };
  const row = await db.prepare("SELECT id, uses, max_uses, expires_at, revoked FROM keys WHERE script_id = ? AND value = ?").bind(scriptId, value).first();
  if (!row) return { ok: false, reason: "Key không hợp lệ." };
  if (row.revoked) return { ok: false, reason: "Key đã bị thu hồi." };
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return { ok: false, reason: "Key đã hết hạn." };
  if (row.max_uses && row.uses >= row.max_uses) return { ok: false, reason: "Key đã dùng hết lượt." };
  await db.prepare("UPDATE keys SET uses = uses + 1 WHERE id = ?").bind(row.id).run();
  return { ok: true };
}

const TICKET_MIN = 15, TICKET_MAX = 1800; // giây: vượt link quá nhanh hoặc quá lâu đều bị từ chối

// "builtin:<số bước>:<số giây>" = trang vượt link có sẵn trên web này
function parseGate(value) {
  const m = /^builtin:([1-3]):(\d{1,3})$/.exec(value || "");
  return m && +m[2] >= 5 && +m[2] <= 120 ? { steps: +m[1], seconds: +m[2] } : null;
}

// Gọi API rút gọn của chủ script. Nhận JSON { shortenedUrl | short | url } hoặc chữ thuần.
async function shorten(template, target) {
  try {
    const res = await fetch(template.replace("{url}", encodeURIComponent(target)), { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const text = (await res.text()).trim();
    let link = text;
    try { const d = JSON.parse(text); link = d.shortenedUrl || d.short || d.url; } catch {}
    return typeof link === "string" && /^https?:\/\/\S+$/.test(link) && link !== target ? link : null;
  } catch { return null; }
}

async function publicApiRouter(request, env, ctx, url) {
  const m = url.pathname.match(/^\/api\/public\/([a-z0-9]{1,16})\/(key|start|step)$/i);
  if (!m || request.method !== "POST") return json({ error: "Not found" }, 404);
  const db = env.DB;
  const script = await db.prepare("SELECT id, title, require_key, shortener, key_hours FROM scripts WHERE slug = ?").bind(m[1]).first();
  if (!script) return json({ error: "Không tìm thấy script" }, 404);
  if (!script.require_key) return json({ error: "Script này không bật hệ thống key" }, 400);
  const body = await readJson(request);
  const visitor = cleanText(body?.visitor, 64);
  if (!/^[a-f0-9]{32,64}$/.test(visitor)) return json({ error: "Thiếu mã trình duyệt" }, 400);

  const existing = await db.prepare("SELECT value, expires_at, revoked FROM keys WHERE script_id = ? AND visitor = ?").bind(script.id, visitor).first();
  if (existing && !existing.revoked && (!existing.expires_at || new Date(existing.expires_at).getTime() > Date.now())) {
    return json({ value: existing.value, expires_at: existing.expires_at });
  }
  const gate = parseGate(script.shortener);
  if (script.shortener) {
    const t = Math.floor(Date.now() / 1000);
    const ticketId = cleanText(body?.ticket, 64);
    if (m[2] === "start") {
      await db.prepare("DELETE FROM gates WHERE created < ?").bind(t - TICKET_MAX).run();
      const old = await db.prepare("SELECT url FROM gates WHERE script_id = ? AND visitor = ?").bind(script.id, visitor).first();
      if (old) return json({ url: old.url });
      const ticket = randomToken();
      const link = gate ? `${url.origin}/v/${ticket}` : await shorten(script.shortener, `${url.origin}/k/${m[1]}?ticket=${ticket}`);
      if (!link) return json({ error: "Không tạo được link, hãy báo chủ script" }, 502);
      await db.prepare("INSERT INTO gates (id, script_id, visitor, url, created, step, step_at) VALUES (?, ?, ?, ?, ?, 0, ?)").bind(ticket, script.id, visitor, link, t, t).run();
      return json({ url: link });
    }
    if (m[2] === "step") {
      if (!gate) return json({ error: "Not found" }, 404);
      const find = () => db.prepare("SELECT step, step_at FROM gates WHERE id = ? AND script_id = ? AND visitor = ? AND created >= ?").bind(ticketId, script.id, visitor, t - TICKET_MAX).first();
      let row = await find();
      if (!row) return json({ error: "Link đã hết hạn hoặc mở bằng trình duyệt khác. Hãy quay lại trang lấy key." }, 403);
      if (row.step < gate.steps) {
        const moved = await db.prepare("UPDATE gates SET step = step + 1, step_at = ? WHERE id = ? AND step = ? AND step_at <= ?").bind(t, ticketId, row.step, t - gate.seconds).run();
        if (!moved.meta.changes) return json({ error: "Chưa đủ thời gian chờ" }, 429);
        row = await find();
      }
      return json(row.step >= gate.steps ? { done: `/k/${m[1]}?ticket=${ticketId}` } : { step: row.step, wait: gate.seconds });
    }
    const used = await db.prepare("DELETE FROM gates WHERE id = ? AND script_id = ? AND visitor = ? AND step >= ? AND created <= ? AND created >= ?")
      .bind(ticketId, script.id, visitor, gate ? gate.steps : 0, gate ? t : t - TICKET_MIN, t - TICKET_MAX).run();
    if (!used.meta.changes) return json({ error: "Chưa vượt link hợp lệ. Hãy bấm Get link và mở bằng cùng một trình duyệt." }, 403);
  } else if (m[2] !== "key") return json({ url: "" });
  const value = keyValue(), expiresAt = new Date(Date.now() + script.key_hours * 3600000).toISOString(), now = new Date().toISOString();
  await db.prepare(
    "INSERT INTO keys (id, script_id, value, note, visitor, max_uses, uses, expires_at, revoked, created_at) VALUES (?, ?, ?, 'Tự tạo trên web', ?, 0, 0, ?, 0, ?) " +
    "ON CONFLICT(script_id, visitor) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at, revoked = 0, uses = 0"
  ).bind(crypto.randomUUID(), script.id, value, visitor, expiresAt, now).run();
  return json({ value, expires_at: expiresAt });
}

async function publicKeyPage(request, env, slug) {
  if (!/^[a-z0-9]{1,16}$/i.test(slug)) return new Response("Not found", { status: 404 });
  const script = await env.DB.prepare("SELECT title, require_key, shortener FROM scripts WHERE slug = ?").bind(slug).first();
  if (!script || !script.require_key) return new Response("Không tìm thấy trang lấy key", { status: 404 });
  return new Response(keyPageHtml(script.title, slug, !!script.shortener), { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

const PAGE_CSS = `
:root{color-scheme:light;--page:#F4F2EE;--surface:#fff;--surface2:#F5F3EF;--ink:#16151B;--ink2:#57535F;--line:rgba(22,21,27,.09);--line2:rgba(22,21,27,.17);--accent:#6A57F2;--soft:rgba(106,87,242,.12);--accent-ink:#fff;--mint:#119C72;--danger:#D93A55;--glass:rgba(255,255,255,.58);--g1:rgba(255,255,255,.66);--g2:rgba(255,255,255,.16);--g3:rgba(255,255,255,.4);--hi:rgba(255,255,255,.95);--rim:rgba(255,255,255,.65);--drop:rgba(70,48,160,.42);--blob:.45}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--page:#07080D;--surface:#13141C;--surface2:#1A1B25;--ink:#F4F0E8;--ink2:rgba(244,240,232,.68);--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.16);--accent:#B7A4FF;--soft:rgba(183,164,255,.15);--accent-ink:#0B0C12;--mint:#7EE8C0;--danger:#FF7D8C;--glass:rgba(255,255,255,.07);--g1:rgba(255,255,255,.2);--g2:rgba(255,255,255,.03);--g3:rgba(255,255,255,.1);--hi:rgba(255,255,255,.5);--rim:rgba(255,255,255,.16);--drop:rgba(0,0,0,.75);--blob:.4}}
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--page);color:var(--ink);font:16px/1.6 system-ui,sans-serif;padding:20px}
*{box-sizing:border-box}[hidden]{display:none!important}
main{max-width:420px;width:100%;background:var(--surface);border-radius:24px;padding:26px;border:1px solid var(--line2);box-shadow:0 30px 60px -30px var(--drop)}
h1{font-size:20px;margin:0 0 6px;overflow-wrap:anywhere}p{color:var(--ink2);margin:0 0 18px}
button{width:100%;padding:16px;border-radius:999px;border:0;font:inherit;font-weight:700;background:var(--accent);color:var(--accent-ink);cursor:pointer;transition:transform .5s cubic-bezier(.34,1.45,.64,1)}
button:active{transform:scale(1.03,.92)}button:disabled{opacity:.7}
code{display:block;margin-top:16px;padding:14px;border-radius:14px;background:var(--surface2);word-break:break-all;font:16px/1.4 ui-monospace,monospace;color:var(--accent)}
small{display:block;margin-top:10px;color:var(--ink2)}
:root{color-scheme:dark;--page:#07080a;--surface:#0f1012;--surface2:#16171a;--ink:#fff;--ink2:#9c9c9d;--line:rgba(255,255,255,.08);--line2:rgba(255,255,255,.14);--accent:#ff6b4a;--soft:rgba(255,75,60,.16);--accent-ink:#07080a;--mint:#ffb347;--danger:#ff6b6f;--glass:rgba(16,17,19,.72);--rim:rgba(255,255,255,.08);--g1:rgba(255,255,255,.08);--g2:rgba(255,255,255,.02);--g3:rgba(255,255,255,.05);--hi:rgba(255,255,255,.14);--drop:rgba(0,0,0,.8)}
body{background:#07080a;isolation:isolate}body::before{content:"";position:fixed;inset:0;z-index:-1;pointer-events:none;background:linear-gradient(126deg,transparent 12%,rgba(255,179,71,.22) 24%,rgba(255,47,58,.3) 31%,transparent 44%,transparent 66%,rgba(255,107,74,.26) 78%,transparent 90%);animation:breathe 18s ease-in-out infinite}@keyframes breathe{50%{opacity:.5}}
button{background:#e6e6e6;color:#2f3031;border:0;border-radius:8px;box-shadow:0 0 0 2px #000,0 0 14px rgba(255,255,255,.19),inset 0 1px 0 #fff,inset 0 -2px 0 rgba(0,0,0,.25)}
`;

// Link rút gọn: máy chủ bắt chờ đủ 10 giây rồi mới chuyển tiếp.
async function shortLink(env, url) {
  const db = env.DB, code = url.pathname.slice(3), t = Math.floor(Date.now() / 1000);
  const link = await db.prepare("SELECT url FROM links WHERE code = ?").bind(code).first();
  if (!link) return new Response("Không tìm thấy link", { status: 404 });
  const id = url.searchParams.get("t") || "";
  if (id) {
    const used = await db.prepare("DELETE FROM link_waits WHERE id = ? AND code = ? AND created <= ? AND created >= ?").bind(id, code, t - 10, t - 1800).run();
    if (!used.meta.changes) return new Response(null, { status: 302, headers: { Location: `/s/${code}`, "Cache-Control": "no-store" } });
    await db.prepare("UPDATE links SET views = views + 1 WHERE code = ?").bind(code).run();
    return new Response(null, { status: 302, headers: { Location: new URL(link.url).href, "Cache-Control": "no-store" } });
  }
  await db.prepare("DELETE FROM link_waits WHERE created < ?").bind(t - 1800).run();
  const next = randomToken();
  await db.prepare("INSERT INTO link_waits (id, code, created) VALUES (?, ?, ?)").bind(next, code, t).run();
  const host = new URL(link.url).hostname.replace(/[^a-z0-9.\-\[\]:]/gi, "");
  return new Response(`<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vượt link | Huy Pham</title><style>${PAGE_CSS}</style></head><body><main>
<h1>Huy Pham</h1><p>Bạn sẽ đến: <b>${host}</b></p><button id="go" disabled></button>
<script>
const go=document.getElementById("go"),end=Date.now()+11000;
const tick=()=>{const left=Math.ceil((end-Date.now())/1000);go.disabled=left>0;go.textContent=left>0?"Chờ "+left+" giây":"Tiếp tục";if(left>0)setTimeout(tick,250)};
go.onclick=()=>location.href="/s/${code}?t=${next}";
tick();
</script></main></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function gatePage(env, ticket) {
  const gone = () => new Response("Link không tồn tại hoặc đã hết hạn. Hãy quay lại trang lấy key.", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  if (!/^[a-f0-9]{64}$/.test(ticket)) return gone();
  const row = await env.DB.prepare("SELECT g.step, g.step_at, g.created, s.slug, s.title, s.shortener FROM gates g JOIN scripts s ON s.id = g.script_id WHERE g.id = ?").bind(ticket).first();
  const gate = row && parseGate(row.shortener), t = Math.floor(Date.now() / 1000);
  if (!gate || row.created < t - TICKET_MAX) return gone();
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const step = Math.min(row.step, gate.steps), wait = step >= gate.steps ? 0 : Math.max(0, row.step_at + gate.seconds - t);
  return new Response(`<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Vượt link — Huy Pham</title><style>${PAGE_CSS}
ol{display:flex;gap:6px;list-style:none;padding:0;margin:0 0 18px}li{flex:1;height:6px;border-radius:6px;background:var(--line2)}li.on{background:var(--mint)}
</style></head><body><main>
<small>Huy Pham · vượt link</small>
<h1>${esc(row.title)}</h1>
<p id="info"></p><ol id="bar">${"<li></li>".repeat(gate.steps)}</ol>
<button id="next" disabled></button>
<script>
let v;try{v=localStorage.getItem("shm_visitor")}catch{}
let step=${step},wait=${wait},timer;
const total=${gate.steps},next=document.getElementById("next"),info=document.getElementById("info");
function show(){
  clearInterval(timer);
  [...document.querySelectorAll("#bar li")].forEach((li,i)=>li.className=i<step?"on":"");
  info.textContent=step>=total?"Đã xong, bấm để lấy key.":"Bước "+(step+1)+"/"+total+": chờ đếm ngược rồi bấm tiếp.";
  const end=Date.now()+wait*1000;
  const tick=()=>{const left=Math.ceil((end-Date.now())/1000);next.disabled=left>0;next.textContent=left>0?"Chờ "+left+" giây":step>=total-1?"Lấy key":"Tiếp tục";if(left<=0)clearInterval(timer)};
  timer=setInterval(tick,250);tick();
}
next.onclick=async()=>{
  next.disabled=true;next.textContent="Đang xử lý…";
  try{
    const res=await fetch("/api/public/${row.slug}/step",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({visitor:v,ticket:"${ticket}"})});
    const data=await res.json();
    if(!res.ok)throw new Error(data.error||"Lỗi");
    if(data.done){location.href=data.done;return}
    step=data.step;wait=data.wait;show();
  }catch(err){alert(err.message);wait=3;show()}
};
show();
</script>
</main></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

function keyPageHtml(title, slug, gated) {
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  return `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} — Huy Pham</title>
<style>${PAGE_CSS}</style></head><body><main>
<h1>${esc(title)}</h1>
<p>${gated ? "Bấm Get link, vượt link xong bạn sẽ được đưa về đây và nhận key." : "Bấm nút bên dưới để lấy key."} Mỗi trình duyệt chỉ nhận một key.</p>
<button id="go">${gated ? "Get link" : "Lấy key"}</button>
<code id="out" hidden></code><small id="meta"></small>
<script>
const idKey="shm_visitor";
let v;try{v=localStorage.getItem(idKey)}catch{}
if(!v){v=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>b.toString(16).padStart(2,"0")).join("");try{localStorage.setItem(idKey,v)}catch{}}
const go=document.getElementById("go"),label=go.textContent;
const ticket=new URLSearchParams(location.search).get("ticket");
const call=async(path,body)=>{const res=await fetch("/api/public/${slug}/"+path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});const data=await res.json();if(!res.ok)throw new Error(data.error||"Lỗi");return data};
const claim=async()=>{
  go.disabled=true;go.textContent="Đang xử lý…";
  try{
    if(${gated}&&!ticket){
      const s=await call("start",{visitor:v});
      if(s.url){location.href=s.url;return}
    }
    let data;
    try{data=await call("key",{visitor:v,ticket})}
    catch(err){if(ticket)history.replaceState(null,"",location.pathname);throw err}
    document.getElementById("out").hidden=false;
    document.getElementById("out").textContent=data.value;
    document.getElementById("meta").textContent=data.expires_at?("Hết hạn: "+new Date(data.expires_at).toLocaleString()):"Không hết hạn";
  }catch(err){alert(err.message)}
  finally{go.disabled=false;go.textContent=label}
};
go.onclick=()=>claim();
if(ticket)claim();
</script>
</main></body></html>`;
}

// ---- Obfuscate: bọc source Lua thành khối mã hoá + đoạn giải mã, đổi ngẫu nhiên mỗi lần tải ----

function randName(rng) {
  const letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
  let s = letters[rng() % letters.length];
  for (let i = 0; i < 7 + (rng() % 5); i++) s += letters[rng() % letters.length];
  return s;
}

function wrapLua(source) {
  // RNG nhỏ chỉ để trộn tên biến/khoá cho mỗi lần tải, không phải mật mã bảo mật.
  let seed = Array.from(crypto.getRandomValues(new Uint32Array(1)))[0] >>> 0;
  const rng = () => (seed = (seed * 1103515245 + 12345) >>> 0);
  const names = new Set(), take = () => { let n; do n = randName(rng); while (names.has(n)); names.add(n); return n; };
  const xorKey = 1 + (rng() % 250);
  const bytes = new TextEncoder().encode(source);
  const xored = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) xored[i] = bytes[i] ^ xorKey;
  const payload = base64Encode(xored);

  const [vData, vKey, fB64, pB64, fXor, pXor1, pXor2, vOut] = [take(), take(), take(), take(), take(), take(), take(), take()];
  return `local ${vData}="${payload}"\nlocal ${vKey}=${xorKey}\n` +
    `local ${fB64}=function(${pB64})\n` +
    `  local a="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"\n` +
    `  ${pB64}=${pB64}:gsub('[^'..a..'=]','')\n` +
    `  return (${pB64}:gsub('.',function(x)\n` +
    `    if x=='=' then return '' end\n` +
    `    local r,f='',(a:find(x,1,true)-1)\n` +
    `    for i=6,1,-1 do r=r..(f%2^i-f%2^(i-1)>0 and '1' or '0') end\n` +
    `    return r\n` +
    `  end):gsub('%d%d%d?%d?%d?%d?%d?%d?',function(x)\n` +
    `    if #x~=8 then return '' end\n` +
    `    local c=0\n` +
    `    for i=1,8 do c=c+(x:sub(i,i)=='1' and 2^(8-i) or 0) end\n` +
    `    return string.char(c)\n` +
    `  end))\n` +
    `end\n` +
    `local ${fXor}=function(${pXor1},${pXor2})\n` +
    `  local t={}\n` +
    `  for i=1,#${pXor1} do t[i]=string.char(bit32.bxor(string.byte(${pXor1},i),${pXor2})) end\n` +
    `  return table.concat(t)\n` +
    `end\n` +
    `local ${vOut}=${fXor}(${fB64}(${vData}),${vKey})\n` +
    `loadstring(${vOut})()\n`;
}

function base64Encode(bytes) {
  const a = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
    out += a[b0 >> 2];
    out += a[((b0 & 3) << 4) | (b1 === undefined ? 0 : b1 >> 4)];
    out += b1 === undefined ? "=" : a[((b1 & 15) << 2) | (b2 === undefined ? 0 : b2 >> 6)];
    out += b2 === undefined ? "=" : a[b2 & 63];
  }
  return out;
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
