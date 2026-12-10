/**
 * 远程页：手机/外网用主面板 token 打开的紧凑版控制台。
 *
 * 和主面板共用同一个 panelToken，但只暴露最常用的几件事：
 * 看状态、选群发一句话、看入群申请、看最近日志。
 * 页面窄、按钮大，适合手机竖屏。
 */

export function renderRemotePage(token) {
  const safe = String(token).replace(/[^A-Za-z0-9_-]/g, '')
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
<title>QQ群管机器人 · 远程</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6fb;--card:#fff;--text:#18202b;--muted:#6b7787;--line:#e4e8f0;--accent:#3b6ef6;--ok:#1a9c68;--danger:#d94b4b}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1c222b;--text:#eef2f7;--muted:#9aa7b6;--line:#2b3441}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;-webkit-text-size-adjust:100%}
main{max-width:560px;margin:0 auto;padding:14px 12px 60px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px}
h1{font-size:17px;margin:0 0 6px}h2{font-size:14px;margin:0 0 8px}
.muted{color:var(--muted);font-size:12px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
input,textarea,select{width:100%;padding:11px;border:1px solid var(--line);border-radius:10px;background:transparent;color:inherit;font:inherit}
textarea{min-height:90px;resize:vertical}
button{padding:11px 16px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer;width:100%}
button.ghost{background:transparent;color:var(--text);border:1px solid var(--line)}
button.sm{padding:7px 12px;width:auto;font-size:13px}
button.danger{background:var(--danger)}
button:disabled{opacity:.5}
.badge{font-size:11.5px;padding:3px 9px;border-radius:99px;background:rgba(59,110,246,.13);color:var(--accent)}
.badge.ok{background:rgba(26,156,104,.15);color:var(--ok)}
.badge.err{background:rgba(217,75,75,.13);color:var(--danger)}
.list{list-style:none;padding:0;margin:8px 0 0;display:grid;gap:8px}
.list li{border:1px solid var(--line);border-radius:10px;padding:10px;font-size:13px}
.split{height:1px;background:var(--line);margin:12px 0}
.toast{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);background:#222c3a;color:#fff;padding:10px 16px;border-radius:10px;display:none;z-index:9;max-width:92vw}
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>QQ群管机器人</h1>
    <div class="row" id="statusRow" style="margin-top:8px"></div>
  </div>

  <div class="card">
    <h2>发一句话</h2>
    <select id="sendGroup"></select>
    <textarea id="sendText" placeholder="要发到群里的内容…" style="margin-top:8px"></textarea>
    <div class="row" style="margin-top:10px"><button id="sendBtn">发送</button></div>
  </div>

  <div class="card">
    <h2>入群申请</h2>
    <ul class="list" id="joinList"></ul>
    <div class="muted" id="joinEmpty">暂无申请</div>
  </div>

  <div class="card">
    <h2>最近日志</h2>
    <ul class="list" id="logList"></ul>
  </div>
</main>
<div class="toast" id="toast"></div>
<script>
var TOKEN = ${JSON.stringify(safe)};
// Tailscale Funnel /qqbot 子路径：请求也要带同一层前缀
var BASE = (function () {
  var path = String(window.location && location.pathname ? location.pathname : '/');
  var index = path.indexOf('/qqbot');
  return index >= 0 ? path.slice(0, index + '/qqbot'.length) : '';
})();
var state = null;
function $(id) { return document.getElementById(id); }
function esc(v) { return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) { return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]; }); }
function toast(msg, ok) {
  var box = $('toast');
  box.textContent = msg;
  box.style.background = ok === false ? '#b83b3b' : '#222c3a';
  box.style.display = msg ? 'block' : 'none';
  clearTimeout(window.__t);
  window.__t = setTimeout(function () { box.style.display = 'none'; }, 2800);
}
function api(path, body) {
  if (path.indexOf('/api/') === 0) path = BASE + path;
  return fetch(path + '?token=' + encodeURIComponent(TOKEN), {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(function (r) {
    return r.json().catch(function () { return { ok: false, error: 'HTTP ' + r.status }; }).then(function (d) {
      if (!d.ok) throw new Error(d.error || ('HTTP ' + r.status));
      return d;
    });
  });
}
function groups() {
  var out = [];
  (state.accounts || []).forEach(function (acc) {
    (acc.groups || []).forEach(function (g) { out.push({ account: acc, group: g }); });
  });
  return out;
}
function render() {
  if (!state) return;
  var accs = state.accounts || [];
  var online = accs.filter(function (a) { return a.status && a.status.state === 'connected'; }).length;
  $('statusRow').innerHTML =
    '<span class="badge ' + (online ? 'ok' : 'err') + '">在线账号 ' + online + '/' + accs.length + '</span>'
    + '<span class="badge">已登记群 ' + groups().length + '</span>'
    + '<span class="badge">审核 ' + (state.stats && state.stats.checked || 0) + ' 次</span>';
  var select = $('sendGroup');
  var keep = select.value;
  select.innerHTML = groups().map(function (x, i) {
    return '<option value="' + i + '">' + esc(x.group.name || x.group.groupOpenid.slice(-6)) + '</option>';
  }).join('');
  if (keep) select.value = keep;
  var joins = state.pendingJoins || [];
  $('joinList').innerHTML = joins.map(function (j, i) {
    return '<li><div>' + esc(j.username || j.memberOpenid) + '</div>'
      + '<div class="muted">' + esc(j.groupName || '') + '</div>'
      + '<div class="row" style="margin-top:8px">'
      + '<button class="sm" data-join="approve" data-i="' + i + '">同意</button>'
      + '<button class="sm danger" data-join="decline" data-i="' + i + '">拒绝</button></div></li>';
  }).join('');
  $('joinEmpty').style.display = joins.length ? 'none' : 'block';
  $('logList').innerHTML = (state.log || []).slice(0, 20).map(function (item) {
    return '<li><span class="muted">' + esc(new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })) + '</span> ' + esc(item.text || '') + '</li>';
  }).join('');
}
$('sendBtn').onclick = function () {
  var list = groups();
  var item = list[Number($('sendGroup').value) || 0];
  if (!item) { toast('没有可发的群', false); return; }
  var text = $('sendText').value.trim();
  if (!text) { toast('内容不能为空', false); return; }
  api('/api/send', { accountId: item.account.id, groupOpenid: item.group.groupOpenid, text: text })
    .then(function () { toast('已发送', true); $('sendText').value = ''; })
    .catch(function (e) { toast(e.message, false); });
};
$('joinList').onclick = function (event) {
  var b = event.target.closest('button[data-join]');
  if (!b) return;
  var item = (state.pendingJoins || [])[Number(b.dataset.i)];
  if (!item) { toast('这条申请已处理', false); return; }
  api('/api/join-approve', {
    action: b.dataset.join, id: item.id, accountId: item.accountId,
    groupOpenid: item.groupOpenid, memberOpenid: item.memberOpenid, joinRequestId: item.joinRequestId,
  }).then(function (d) {
    toast(b.dataset.join === 'approve' ? '已同意' : '已拒绝', true);
    if (d.state) { state = d.state; render(); }
  }).catch(function (e) { toast(e.message, false); });
};
function load() {
  api('/api/state').then(function (d) { state = d; render(); }).catch(function (e) { toast(e.message, false); });
}
load();
setInterval(load, 20000);
</script>
</body>
</html>`
}
