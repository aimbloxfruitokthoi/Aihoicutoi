const $ = id => document.getElementById(id);
const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, "0")).join("");
let key, scripts = [], editing = "", timer;
try { key = localStorage.getItem("shm_key") || newKey(); localStorage.setItem("shm_key", key); }
catch { key = newKey(); setTimeout(() => toast("Trình duyệt không lưu được mã kho. Hãy sao chép mã ở Cài đặt."), 500); }

function toast(text) { $("toast").textContent = text; clearTimeout(timer); timer = setTimeout(() => $("toast").textContent = "", 3500); }
async function api(path, method = "GET", body) {
  const res = await fetch("/api/" + path, { method, headers: { "Content-Type": "application/json", "X-Owner-Key": key }, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Lỗi ${res.status}`);
  return data;
}
const run = fn => async e => { e?.preventDefault(); try { await fn(); } catch (err) { toast(err.message); } };
async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast("Đã sao chép"); }
  catch { prompt("Sao chép thủ công:", text); }
}
function tab(name) {
  document.querySelectorAll("main section").forEach(s => s.hidden = s.id !== name);
  document.querySelectorAll("nav button").forEach(b => b.classList.toggle("on", b.dataset.tab === name));
}
function el(tag, text, cls) { const n = document.createElement(tag); n.textContent = text; if (cls) n.className = cls; return n; }

function render() {
  const q = $("search").value.toLowerCase();
  $("stats").textContent = `${scripts.length} script, ${scripts.reduce((n, s) => n + s.views, 0)} lượt tải`;
  const rows = scripts.filter(s => s.title.toLowerCase().includes(q)).map(s => {
    const card = el("article", ""), actions = el("div", "", "row");
    const link = async (rotate = false) => {
      s.access_token = (await api(`scripts/${s.id}/link`, "POST", { rotate })).token;
      return `${location.origin}/p/${s.access_token}`;
    };
    const button = (text, fn, cls) => { const b = el("button", text, cls); b.onclick = run(fn); actions.append(b); };
    button("Lấy loader", async () => copy(`loadstring(game:HttpGet(${JSON.stringify(await link())}))()`), "primary");
    button("Kiểm tra", async () => {
      const res = await fetch(await link(), { method: "HEAD" });
      toast(res.ok ? "Link tải được" : `Link lỗi ${res.status}`);
    });
    button("Sửa", async () => open((await api(`scripts/${s.id}`)).script));
    button("Đổi link", async () => {
      if (confirm("Loader cũ sẽ ngừng chạy. Đổi link?")) copy(`loadstring(game:HttpGet(${JSON.stringify(await link(true))}))()`);
    });
    button("Xóa", async () => {
      if (!confirm(`Xóa "${s.title}"?`)) return;
      await api(`scripts/${s.id}`, "DELETE");
      if (editing === s.id) open();
      tab("library"); await refresh();
    });
    card.append(el("b", s.title), el("div", `${s.language}, ${s.views} lượt tải`, "muted"), actions);
    return card;
  });
  $("list").replaceChildren(...(rows.length ? rows : [el("p", scripts.length ? "Không tìm thấy script." : "Chưa có script. Mở tab Soạn để tạo.")]));
}
async function refresh() { scripts = (await api("scripts")).scripts; render(); }
function open(script) {
  $("form").reset(); editing = script?.id || "";
  if (script) { $("name").value = script.title; $("language").value = script.language; $("content").value = script.content; }
  $("editorTitle").textContent = script ? "Sửa script" : "Script mới";
  tab("editor");
}

document.querySelectorAll("nav button").forEach(b => b.onclick = () => tab(b.dataset.tab));
$("search").oninput = render;
$("cancel").onclick = () => open();
$("form").onsubmit = run(async () => {
  await api(editing ? `scripts/${editing}` : "scripts", editing ? "PUT" : "POST", { title: $("name").value, language: $("language").value, content: $("content").value });
  open(); tab("library"); await refresh(); toast("Đã lưu script");
});
const boxes = [...document.querySelectorAll("[name=ev]")];
$("hookForm").onsubmit = run(async () => {
  await api("webhook", "PUT", { url: $("hookUrl").value.trim(), events: boxes.filter(b => b.checked).map(b => b.value) });
  toast("Đã lưu webhook");
});
$("hookTest").onclick = run(async () => { await api("webhook/test", "POST"); toast("Đã gửi thử"); });
$("copyKey").onclick = () => copy(key);
$("useKey").onclick = run(async () => {
  const value = $("importKey").value.trim();
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error("Mã kho phải gồm 64 ký tự");
  if (!confirm("Đã sao lưu mã hiện tại chưa? Chuyển sang kho khác?")) return;
  localStorage.setItem("shm_key", value); location.reload();
});

tab("library");
run(async () => {
  await refresh();
  $("ownerId").textContent = (await api("me")).owner;
  const hook = await api("webhook");
  $("hookUrl").value = hook.url;
  boxes.forEach(b => b.checked = hook.events.includes(b.value));
})();
