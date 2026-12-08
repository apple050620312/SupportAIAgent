/** 知識審核頁（由 scripts/review-knowledge.ts 提供）：審核待批准知識，或檢查並下架生效中的知識。內容一律以 textContent 寫入，不解析 HTML。 */
export const REVIEW_PAGE = String.raw`<!DOCTYPE html>
<html lang="zh-Hant-TW">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>知識審核</title>
<style>
  :root { color-scheme: light dark; --line: #8884; --muted: #888; --ok: #1a7f37; --bad: #cf222e; }
  body { font: 15px/1.6 system-ui, "Noto Sans TC", sans-serif; margin: 0; }
  header { position: sticky; top: 0; background: Canvas; border-bottom: 1px solid var(--line); padding: 12px 20px; display: flex; gap: 10px; flex-wrap: wrap; align-items: center; z-index: 1; }
  header h1 { font-size: 17px; margin: 0 12px 0 0; }
  input[type=search] { flex: 1; min-width: 200px; padding: 6px 10px; font: inherit; }
  select, button { font: inherit; padding: 6px 12px; cursor: pointer; }
  button.ok { color: var(--ok); } button.bad { color: var(--bad); }
  #count { color: var(--muted); }
  main { max-width: 960px; margin: 0 auto; padding: 12px 20px 80px; }
  article { border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; margin: 10px 0; display: grid; grid-template-columns: auto 1fr; gap: 4px 12px; }
  article.done { opacity: .45; }
  article h2 { font-size: 15px; margin: 0; }
  .meta { color: var(--muted); font-size: 13px; }
  .body { white-space: pre-wrap; margin: 4px 0; }
  .actions { display: flex; gap: 8px; margin-top: 6px; }
  textarea, input.title { width: 100%; box-sizing: border-box; font: inherit; }
  textarea { min-height: 140px; }
  .old { border-left: 3px solid var(--line); padding: 2px 10px; margin: 6px 0; color: var(--muted); }
  .old .body { margin: 0; }
  .badge { display: inline-block; font-size: 12px; border: 1px solid currentColor; border-radius: 4px; padding: 0 5px; margin-right: 6px; }
  #toast { position: fixed; bottom: 16px; left: 50%; transform: translateX(-50%); background: CanvasText; color: Canvas; padding: 8px 16px; border-radius: 6px; display: none; }
</style>
</head>
<body>
<header>
  <select id="mode"><option value="pending">待批准</option><option value="active">生效中</option></select>
  <input type="search" id="q" placeholder="搜尋標題或內容">
  <select id="kind"><option value="">全部類型</option><option value="fact">規定</option><option value="case">案例</option></select>
  <select id="group"><option value="">全部項目</option><option value="new">全新</option><option value="replace">取代舊版</option><option value="retire">建議下架</option><option value="sensitive">價格／退款／政策</option></select>
  <label><input type="checkbox" id="all"> 全選目前顯示的</label>
  <button class="ok" id="approveSel">批准選取</button>
  <button class="bad" id="rejectSel">拒絕選取</button>
  <button class="bad" id="revokeSel" hidden>下架選取</button>
  <span id="count"></span>
</header>
<main id="list"></main>
<div id="toast"></div>
<script>
const token = new URLSearchParams(location.search).get("t") || "";
let items = [];
let mode = "pending";
const decided = new Map();
const $ = id => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node; };

async function api(path, body) {
  const response = await fetch(path, body === undefined ? { headers: { "x-review-token": token } }
    : { method: "POST", headers: { "x-review-token": token, "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}
function toast(text) { const t = $("toast"); t.textContent = text; t.style.display = "block"; clearTimeout(toast.timer); toast.timer = setTimeout(() => t.style.display = "none", 2500); }

function visible() {
  const q = $("q").value.trim().toLowerCase(); const kind = $("kind").value; const group = $("group").value;
  const groupOf = item => item.retire ? "retire" : item.replaces ? "replace" : "new";
  return items.filter(item => (!kind || item.kind === kind) && (!group || (group === "sensitive" ? item.sensitive : groupOf(item) === group))
    && (!q || (item.title + "\n" + item.body + "\n" + item.tags.join(" ") + "\n" + (item.replaces ? item.replaces.title + "\n" + item.replaces.body : "")).toLowerCase().includes(q)));
}

function render() {
  const shown = visible();
  const pending = items.filter(item => !decided.has(item.id)).length;
  $("count").textContent = "顯示 " + shown.length + " 筆，" + (mode === "active" ? "生效中 " : "尚未決定 ") + pending + " 筆";
  $("list").replaceChildren(...shown.map(card));
  $("all").checked = false;
}

function card(item) {
  const state = decided.get(item.id);
  const box = el("input", { type: "checkbox", disabled: !!state });
  box.dataset.id = item.id;
  const body = el("div", { className: "body", textContent: item.retire ? "看圖重新判斷後，這張客服單沒有值得學的內容。批准＝下架下面的舊知識；拒絕＝保留舊知識。" : item.body });
  const title = el("h2", {}, ...(item.retire ? [el("span", { className: "badge bad", textContent: "建議下架" })] : item.replaces ? [el("span", { className: "badge", textContent: "看圖新版" })] : []),
    item.retire && item.replaces ? item.replaces.title : item.title);
  const old = item.replaces ? el("div", { className: "old" }, el("div", { className: "meta", textContent: "舊版（" + item.replaces.status + "）" + (item.retire || mode === "active" ? "" : "：批准新版後舊版下架，拒絕則保留舊版") }),
    el("strong", { textContent: item.replaces.title }), el("div", { className: "body", textContent: item.replaces.body })) : null;
  const meta = el("div", { className: "meta", textContent: (item.sensitive ? "價格／政策 · " : "") + (item.kind === "fact" ? "規定" : "案例") + " · " + item.date + " · 來源 " + item.source + (item.tags.length ? " · " + item.tags.join("、") : "") + (state ? " · " + state : "") });
  const actions = el("div", { className: "actions" });
  const content = el("div", {}, title, meta, body, ...(old ? [old] : []), actions);
  if (!state && mode === "active") {
    actions.append(el("button", { className: "bad", textContent: "下架", onclick: () => revoke([item.id]) }));
  } else if (!state) {
    actions.append(
      el("button", { className: "ok", textContent: "批准", onclick: () => decide([item.id], "approve") }),
      el("button", { className: "bad", textContent: "拒絕", onclick: () => decide([item.id], "reject") }),
      ...(item.retire ? [] : [el("button", { textContent: "修改", onclick: () => edit(item, content) })]));
  }
  return el("article", { className: state ? "done" : "" }, box, content);
}

function edit(item, content) {
  const title = el("input", { className: "title", value: item.title });
  const body = el("textarea", { value: item.body });
  const save = el("button", { className: "ok", textContent: "儲存", onclick: async () => {
    try { Object.assign(item, await api("/api/edit", { id: item.id, title: title.value, body: body.value })); toast("已儲存，仍待批准"); render(); }
    catch { toast("儲存失敗"); }
  } });
  content.replaceChildren(title, body, el("div", { className: "actions" }, save, el("button", { textContent: "取消", onclick: render })));
}

async function decide(ids, decision) {
  if (!ids.length) return toast("沒有選取任何項目");
  if (ids.length > 1 && !confirm((decision === "approve" ? "批准 " : "拒絕 ") + ids.length + " 筆？")) return;
  try {
    const { changed } = await api("/api/decide", { ids, decision });
    for (const id of ids) decided.set(id, decision === "approve" ? "已批准" : "已拒絕");
    toast((decision === "approve" ? "已批准 " : "已拒絕 ") + changed + " 筆");
    render();
  } catch { toast("操作失敗"); }
}

async function revoke(ids) {
  if (!ids.length) return toast("沒有選取任何項目");
  if (!confirm("下架 " + ids.length + " 筆？下架後 AI 不再使用。")) return;
  try {
    const { changed } = await api("/api/revoke", { ids });
    for (const id of ids) decided.set(id, "已下架");
    toast("已下架 " + changed + " 筆");
    render();
  } catch { toast("操作失敗"); }
}

function load() {
  mode = $("mode").value;
  decided.clear(); items = [];
  $("approveSel").hidden = $("rejectSel").hidden = mode === "active";
  $("revokeSel").hidden = mode !== "active";
  $("list").textContent = "載入中…";
  api(mode === "active" ? "/api/active" : "/api/pending").then(data => { items = data; render(); }).catch(() => { $("list").textContent = "無法載入，請確認網址中的存取碼。"; });
}

const selected = () => [...document.querySelectorAll("article input[type=checkbox]:checked")].map(box => box.dataset.id);
$("approveSel").onclick = () => decide(selected(), "approve");
$("rejectSel").onclick = () => decide(selected(), "reject");
$("revokeSel").onclick = () => revoke(selected());
$("all").onchange = event => document.querySelectorAll("article input[type=checkbox]:not(:disabled)").forEach(box => box.checked = event.target.checked);
$("q").oninput = render; $("kind").onchange = render; $("group").onchange = render; $("mode").onchange = load;
load();
</script>
</body>
</html>`;
