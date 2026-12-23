const $ = (id) => document.getElementById(id);
let scripts = [];
let toastTimer;

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}
function toast(message) {
  const el = $("toast"); el.textContent = message; el.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove("show"), 2300);
}
function showApp(authenticated) {
  $("loginView").classList.toggle("hidden", authenticated);
  $("appView").classList.toggle("hidden", !authenticated);
  $("logoutBtn").classList.toggle("hidden", !authenticated);
  if (authenticated) refresh();
}
async function checkSession() {
  try { const data = await api("/api/me"); showApp(data.authenticated); }
  catch { showApp(false); }
}
async function refresh() {
  try {
    const [list, stats] = await Promise.all([api("/api/scripts"), api("/api/stats")]);
    scripts = list.scripts || [];
    $("totalScripts").textContent = stats.total;
    $("totalViews").textContent = stats.views;
    render();
  } catch (e) { toast(e.message); }
}
function render() {
  const q = $("search").value.trim().toLowerCase();
  const filtered = scripts.filter(s => (s.title + " " + s.slug + " " + s.language).toLowerCase().includes(q));
  $("scriptList").innerHTML = "";
  $("emptyState").classList.toggle("hidden", filtered.length !== 0);
  if (!filtered.length) return;
  for (const s of filtered) {
    const row = document.createElement("article"); row.className = "script-row glass";
    const info = document.createElement("div");
    const name = document.createElement("div"); name.className = "script-name"; name.textContent = s.title;
    const meta = document.createElement("div"); meta.className = "script-meta";
    meta.innerHTML = `<span class="tag">${escapeHtml(s.language)}</span> /s/${escapeHtml(s.slug)} · ${Number(s.views)} lượt mở`;
    info.append(name, meta);
    const actions = document.createElement("div"); actions.className = "row-actions";
    actions.append(
      makeButton("Tạo link loadstring", "primary small-btn", () => createPrivateLink(s)),
      makeButton("Sửa", "secondary small-btn", () => editScript(s.id)),
      makeButton("Xóa", "secondary small-btn", () => deleteScript(s.id))
    );
    row.append(info, actions); $("scriptList").append(row);
  }
}
function escapeHtml(v) { return String(v).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c])); }
function makeButton(text, cls, handler) { const b = document.createElement("button"); b.textContent = text; b.className = cls; b.type = "button"; b.addEventListener("click", handler); return b; }

$("loginForm").addEventListener("submit", async e => {
  e.preventDefault(); $("loginError").textContent = "";
  try { await api("/api/login", { method: "POST", body: JSON.stringify({ password: $("password").value }) }); $("password").value = ""; showApp(true); }
  catch (err) { $("loginError").textContent = err.message; }
});
$("logoutBtn").addEventListener("click", async () => { await api("/api/logout", { method: "POST", body: "{}" }); showApp(false); toast("Đã đăng xuất"); });
$("search").addEventListener("input", render);
$("newBtn").addEventListener("click", () => openEditor());
$("emptyNewBtn").addEventListener("click", () => openEditor());

function openEditor(script) {
  $("scriptForm").reset(); $("scriptId").value = ""; $("editorError").textContent = "";
  $("editorTitle").textContent = script ? "Chỉnh sửa script" : "Thêm script mới";
  if (script) { $("scriptId").value = script.id; $("scriptName").value = script.title; $("scriptLanguage").value = script.language; $("scriptContent").value = script.content; }
  $("editorModal").classList.remove("hidden");
}
async function editScript(id) {
  try { const data = await api(`/api/scripts/${id}`); openEditor(data.script); }
  catch (e) { toast(e.message); }
}
$("scriptForm").addEventListener("submit", async e => {
  e.preventDefault(); $("editorError").textContent = "";
  const id = $("scriptId").value;
  const body = { title: $("scriptName").value, language: $("scriptLanguage").value, content: $("scriptContent").value };
  try {
    await api(id ? `/api/scripts/${id}` : "/api/scripts", { method: id ? "PUT" : "POST", body: JSON.stringify(body) });
    $("editorModal").classList.add("hidden"); await refresh(); toast(id ? "Đã cập nhật source" : "Đã tạo script");
  } catch (err) { $("editorError").textContent = err.message; }
});
async function deleteScript(id) {
  const script = scripts.find(s => s.id === id);
  if (!script || !confirm(`Xóa "${script.title}"? Link chia sẻ sẽ ngừng hoạt động.`)) return;
  try { await api(`/api/scripts/${id}`, { method: "DELETE" }); await refresh(); toast("Đã xóa script"); }
  catch (e) { toast(e.message); }
}
async function createPrivateLink(s) {
  if (!confirm(`Tạo hoặc đổi link truy cập riêng cho "${s.title}"? Link cũ sẽ bị thu hồi.`)) return;
  try {
    const data = await api(`/api/scripts/${s.id}/token`, { method: "POST", body: "{}" });
    $("shareName").textContent = s.title;
    $("shortUrl").value = data.raw_url;
    $("rawUrl").value = data.loader;
    $("shareModal").classList.remove("hidden");
    toast("Đã tạo link loadstring riêng");
  } catch (e) { toast(e.message); }
}
document.addEventListener("click", async e => {
  if (e.target.dataset.close) { e.target.closest(".modal").classList.add("hidden"); }
  if (e.target.dataset.copy) {
    const input = $(e.target.dataset.copy);
    try { await navigator.clipboard.writeText(input.value); toast("Đã copy link"); }
    catch { input.select(); document.execCommand("copy"); toast("Đã copy link"); }
  }
});
checkSession();
