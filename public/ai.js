// AI Huy Phạm: bộ kiểm tra và sửa lỗi Lua theo luật, chạy hoàn toàn trên máy người dùng.
(function (root) {
  const WORDS = /--\[(=*)\[[\s\S]*?(?:\]\1\]|$)|--[^\n]*|\[(=*)\[[\s\S]*?(?:\]\2\]|$)|"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|`(?:\\[\s\S]|[^`\\])*`?|[A-Za-z_]\w*|\d[\w.]*|\.\.\.|\.\.=?|[=~<>+\-*\/%^]=|!=|&&|\|\||\/\/|->|::|\S/g;
  const isCode = t => !/^(--|["'`]|\[=*\[)/.test(t);

  function tokens(src) {
    const out = []; let line = 1, last = 0, m;
    WORDS.lastIndex = 0;
    while ((m = WORDS.exec(src))) {
      for (let i = last; i < m.index; i++) if (src[i] === "\n") line++;
      last = m.index;
      out.push({ t: m[0], at: m.index, line });
    }
    return out;
  }

  // Sửa những lỗi chắc chắn, không đụng vào nội dung chuỗi và chú thích.
  function fix(src) {
    const changes = new Set();
    let text = src.replace(/^\uFEFF/, "");
    // Nháy cong chỉ đổi khi đang làm dấu mở/đóng chuỗi trong phần code.
    text = text.replace(/--[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[“”]([^“”"\n]*)[“”]|[‘’]([^‘’'\n]*)[‘’]|[\u00a0\u200b]/g, (m, d, s) => {
      if (d !== undefined) { changes.add("Đổi nháy cong “ ” thành \""); return `"${d}"`; }
      if (s !== undefined) { changes.add("Đổi nháy cong ‘ ’ thành '"); return `'${s}'`; }
      if (m === "\u00a0") { changes.add("Thay khoảng trắng lạ"); return " "; }
      if (m === "\u200b") { changes.add("Xóa ký tự ẩn"); return ""; }
      return m;
    });
    const map = { "!=": "~=", "&&": " and ", "||": " or " };
    let out = "", last = 0;
    for (const k of tokens(text)) {
      if (!map[k.t]) continue;
      out += text.slice(last, k.at) + map[k.t]; last = k.at + k.t.length;
      changes.add(`Đổi ${k.t} thành ${map[k.t].trim()}`);
    }
    return { text: out + text.slice(last), changes: [...changes] };
  }

  function check(src) {
    const issues = [], stack = [], add = (line, msg) => issues.push({ line, msg });
    const list = tokens(src).filter(k => !k.t.startsWith("--"));
    const pairs = { ")": "(", "]": "[", "}": "{" };
    let prev = "";
    for (const { t, line } of list) {
      if (/^["']/.test(t) && (t.length < 2 || !t.endsWith(t[0]))) add(line, "Chuỗi chưa đóng nháy");
      const long = t.match(/^\[(=*)\[/);
      if (long && !t.endsWith(`]${long[1]}]`)) add(line, "Chuỗi [[ … ]] chưa đóng");
      if (!isCode(t)) { prev = "str"; continue; }
      if (/^[“”‘’]$/.test(t)) add(line, "Có dấu nháy cong do bàn phím điện thoại");
      if (t === "!=" || t === "&&" || t === "||") add(line, `Lua không có ${t}`);
      if (["(", "[", "{", "function", "do", "repeat"].includes(t)) stack.push({ t, line });
      else if (t === "if" && !["=", "(", "{", ",", "return", "and", "or", "not", "..", "+", "-"].includes(prev)) stack.push({ t, line });
      else if (pairs[t]) {
        if (stack.at(-1)?.t === pairs[t]) stack.pop(); else add(line, `Thừa hoặc sai dấu ${t}`);
      } else if (t === "end") {
        if (["function", "do", "if"].includes(stack.at(-1)?.t)) stack.pop(); else add(line, "Thừa end");
      } else if (t === "until") {
        if (stack.at(-1)?.t === "repeat") stack.pop(); else add(line, "until không có repeat");
      }
      prev = t;
    }
    for (const o of stack) add(o.line, ["(", "[", "{"].includes(o.t) ? `Dấu ${o.t} chưa đóng` : `"${o.t}" thiếu ${o.t === "repeat" ? "until" : "end"}`);
    return issues.sort((a, b) => a.line - b.line).slice(0, 20);
  }

  root.HuyPhamAI = { check, fix };
})(typeof window === "undefined" ? globalThis : window);
