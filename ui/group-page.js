/**
 * 分群网页：每个群一个独立 token，群友/管理员打开后只看得到、只能改自己群的东西。
 *
 * 权限分三档，由主面板给：
 *   say       发言（发文字 / 发图）
 *   joinApprove 审批入群
 *   settings  改本群设置（欢迎语/问答/star 项目/功能开关）
 *
 * 和主面板的关系：主面板是全部权限；这里默认只开"看"，改设置要主面板授权。
 */

/** 分群网页的 HTML。 */
export function renderGroupPage(token, group, permissions, expiresAt) {
  const safe = String(token).replace(/[^A-Za-z0-9_-]/g, '')
  const perm = permissions && typeof permissions === 'object' ? permissions : {}
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(group?.name || '群管理')}</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6fb;--card:#fff;--text:#18202b;--muted:#6b7787;--line:#e4e8f0;--accent:#3b6ef6;--danger:#d94b4b;--ok:#1a9c68}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1c222b;--text:#eef2f7;--muted:#9aa7b6;--line:#2b3441}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:720px;margin:0 auto;padding:18px 14px 70px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:16px;margin-bottom:12px}
h1{font-size:19px;margin:0 0 4px}h2{font-size:15px;margin:0 0 10px}
.muted{color:var(--muted);font-size:12.5px}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
input,textarea,select{width:100%;padding:9px 10px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit}
textarea{min-height:80px;resize:vertical}
button{padding:8px 14px;border:0;border-radius:9px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
button.ghost{background:transparent;color:var(--text);border:1px solid var(--line)}
button.danger{background:var(--danger)}
button.sm{padding:5px 10px;font-size:12.5px}
button:disabled{opacity:.5;cursor:not-allowed}
.badge{font-size:11.5px;padding:2px 8px;border-radius:99px;background:rgba(59,110,246,.13);color:var(--accent)}
.badge.on{background:rgba(26,156,104,.15);color:var(--ok)}
.badge.off{background:rgba(217,75,75,.13);color:var(--danger)}
.list{list-style:none;padding:0;margin:8px 0 0;display:grid;gap:8px}
.list li{border:1px solid var(--line);border-radius:10px;padding:9px 10px;display:flex;justify-content:space-between;gap:8px;align-items:center;flex-wrap:wrap}
.split{height:1px;background:var(--line);margin:12px 0}
.toast{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);background:#222c3a;color:#fff;padding:9px 15px;border-radius:9px;display:none;z-index:9;max-width:90vw}
.tabs{display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px}
.tabs button{background:transparent;color:var(--muted);border:1px solid var(--line)}
.tabs button.on{background:var(--accent);color:#fff;border-color:var(--accent)}
section{display:none}section.on{display:block}
.check{display:flex;gap:8px;align-items:center;font-size:13px}
.check input{width:auto}
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>${escapeHtml(group?.name || '群管理')}</h1>
    <div class="muted">${expiresAt ? `链接有效期至 ${escapeHtml(new Date(expiresAt).toLocaleString('zh-CN', { hour12: false }))}` : '长期有效'}</div>
    <div class="row" style="margin-top:8px">
      <span class="badge ${perm.say ? 'on' : 'off'}">发言 ${perm.say ? '可用' : '无权限'}</span>
      <span class="badge ${perm.joinApprove ? 'on' : 'off'}">审批 ${perm.joinApprove ? '可用' : '无权限'}</span>
      <span class="badge ${perm.settings ? 'on' : 'off'}">设置 ${perm.settings ? '可用' : '无权限'}</span>
    </div>
  </div>

  <div class="tabs" id="tabs">
    <button data-tab="say" class="on">发言</button>
    <button data-tab="join">入群申请</button>
    <button data-tab="settings">本群设置</button>
    <button data-tab="info">群信息</button>
  </div>

  <section id="tab-say" class="on">
    <div class="card">
      <h2>让机器人发言</h2>
      <textarea id="sayText" placeholder="要发到本群的内容…"></textarea>
      <div class="row" style="margin-top:8px"><button id="sayBtn">发送</button></div>
      <div class="split"></div>
      <div class="muted">发图片（≤5MB）</div>
      <input type="file" id="sayFile" accept="image/*" style="margin-top:8px">
      <div class="row" style="margin-top:8px"><button class="ghost sm" id="sayImgBtn">发送图片</button></div>
    </div>
  </section>

  <section id="tab-join">
    <div class="card">
      <h2>待处理入群申请</h2>
      <ul class="list" id="joinList"></ul>
      <div class="muted" id="joinEmpty">暂无申请</div>
    </div>
  </section>

  <section id="tab-settings">
    <div class="card">
      <h2>入群欢迎（本群）</h2>
      <label class="check"><input type="checkbox" id="welcomeOn"> 启用</label>
      <textarea id="welcomeText" placeholder="欢迎语，支持 {user} {group}"></textarea>
      <div class="row" style="margin-top:8px"><button class="sm" id="welcomeSave">保存</button></div>
    </div>
    <div class="card">
      <h2>入群问答自动通过（本群）</h2>
      <label class="check"><input type="checkbox" id="qaOn"> 启用</label>
      <input id="qaQuestion" placeholder="问题（仅展示）">
      <input id="qaAnswer" placeholder="正确答案">
      <div class="row" style="margin-top:8px"><button class="sm" id="qaSave">保存</button></div>
    </div>
    <div class="card">
      <h2>QQ 等级门槛（本群）</h2>
      <label class="check"><input type="checkbox" id="levelOn"> 启用</label>
      <div class="row" style="margin-top:8px">
        <span class="muted">等级 ≥</span>
        <input id="levelMin" type="number" min="1" max="300" style="max-width:110px">
        <button class="sm" id="levelSave">保存</button>
      </div>
    </div>
    <div class="card">
      <h2>GitHub star 审核（本群）</h2>
      <label class="check"><input type="checkbox" id="starOn"> 启用</label>
      <input id="starRepo" placeholder="https://github.com/owner/repo">
      <div class="row" style="margin-top:8px"><button class="sm" id="starSave">保存</button></div>
      <div class="muted" id="starHint"></div>
    </div>
    <div class="card">
      <h2>名单链接自动同意入群（本群）</h2>
      <p class="muted">填一个放 QQ 号的名单链接（内容随时更新都行）。申请人的 QQ 号在名单里就自动同意入群；不在名单里按下面的设置处理。开了多个审核时，必须全部通过才会自动同意。</p>
      <label class="check"><input type="checkbox" id="wlOn"> 启用</label>
      <input id="wlUrl" placeholder="名单链接，例如 https://example.com/qq-list.txt">
      <div class="row" style="margin-top:8px">
        <span class="muted">名单外：</span>
        <select id="wlOutside" style="max-width:200px">
          <option value="ignore">不管（转人工）</option>
          <option value="reject">自动拒绝</option>
        </select>
        <button class="sm" id="wlSave">保存</button>
      </div>
      <div class="muted" id="wlHint"></div>
    </div>
    <div class="card">
      <h2>入群人机验证（本群）</h2>
      <p class="muted">点击按钮：一条消息带图片、文字和 6 个随机数字按钮，其中一个是图片里的正确验证码，点对即通过、不用发消息。发送数字：原方式，@机器人 回复图片里的 6 位验证码。发送数字方式下不会执行入群直接禁言。</p>
      <div class="row" style="margin-top:8px">
        <span class="muted">验证方式</span>
        <select id="jvMethod" style="max-width:240px">
          <option value="code">发送数字（原方式）</option>
          <option value="button">点击按钮（图片+文字+6个数字按钮）</option>
        </select>
        <span class="muted">新人入群后</span>
        <select id="jvMuteOnJoin" style="max-width:220px">
          <option value="none">不禁言</option>
          <option value="mute30d">直接禁言 30 天（验证通过自动解禁）</option>
        </select>
      </div>
      <div class="row" style="margin-top:8px">
        <label class="check"><input type="checkbox" id="jvSecond"> 人机二次验证（第一次验证超时后，再点旧按钮会重新发验证码；第二次验证失败直接踢出本群）</label>
      </div>
      <div class="row" style="margin-top:8px">
        <button class="sm" id="jvSave">保存</button>
      </div>
    </div>
    <div class="card">
      <h2>群功能开关</h2>
      <div id="featureGrid"></div>
      <div class="row" style="margin-top:10px"><button class="sm" id="featureSave">保存开关</button></div>
    </div>
  </section>

  <section id="tab-info">
    <div class="card">
      <h2>群信息</h2>
      <button class="ghost sm" id="infoBtn">读取</button>
      <pre class="muted" id="infoText" style="white-space:pre-wrap;margin-top:10px"></pre>
    </div>
  </section>
</main>
<div class="toast" id="toast"></div>
<script>
var TOKEN = ${JSON.stringify(safe)};
var BASE = (function () {
  var path = String(window.location && location.pathname ? location.pathname : '/');
  var index = path.indexOf('/qqbot');
  return index >= 0 ? path.slice(0, index + '/qqbot'.length) : '';
})();
var data = null;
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
  if (path.indexOf('/gapi/') === 0) path = BASE + path;
  return fetch(path + (path.indexOf('?') < 0 ? '?' : '&') + 'token=' + encodeURIComponent(TOKEN), {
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
$('tabs').addEventListener('click', function (e) {
  var b = e.target.closest('button[data-tab]');
  if (!b) return;
  [].forEach.call(document.querySelectorAll('#tabs button'), function (x) { x.classList.toggle('on', x === b); });
  [].forEach.call(document.querySelectorAll('section'), function (s) { s.classList.toggle('on', s.id === 'tab-' + b.dataset.tab); });
});

var FEATURE_LABELS = {
  chat: 'AI 聊天', welcome: '入群欢迎', joinNotice: '申请通知', joinRequest: '入群审批',
  joinVerify: '人机验证', fortune: '今日运势', moderation: '违禁词', linkFilter: '撤回链接',
  abuseFilter: '撤回脏话', contentFilter: '撤回违规内容', checkin: '签到', qa: '问答库',
  autoTalk: '自主发言', announce: '定时公告', joinStar: 'star 审核', joinAnswer: '问答通过', joinLevel: '等级门槛'
};

function render() {
  if (!data) return;
  var p = data.permissions || {};
  // 发言
  $('sayBtn').disabled = !p.say;
  $('sayImgBtn').disabled = !p.say;
  // 申请
  var joins = data.pendingJoins || [];
  $('joinList').innerHTML = joins.map(function (j) {
    return '<li><div><div>' + esc(j.username || j.memberOpenid) + '</div>'
      + '<div class="muted">' + esc(j.verifyMessage || '') + (j.qqLevel ? ' · Lv ' + esc(j.qqLevel) : '') + '</div></div>'
      + '<div class="row">' + (p.joinApprove
        ? '<button class="sm" data-join="approve" data-id="' + esc(j.memberOpenid) + '">同意</button>'
        + '<button class="sm danger" data-join="decline" data-id="' + esc(j.memberOpenid) + '">拒绝</button>'
        : '<span class="muted">无审批权限</span>') + '</div></li>';
  }).join('');
  $('joinEmpty').style.display = joins.length ? 'none' : 'block';
  // 设置
  var w = data.welcome || {};
  $('welcomeOn').checked = w.enabled === true;
  if (document.activeElement !== $('welcomeText')) $('welcomeText').value = w.text || '';
  var qa = data.joinAnswer || {};
  $('qaOn').checked = qa.enabled === true;
  if (document.activeElement !== $('qaQuestion')) $('qaQuestion').value = qa.question || '';
  if (document.activeElement !== $('qaAnswer')) $('qaAnswer').value = qa.answer || '';
  var lv = data.joinLevel || {};
  $('levelOn').checked = lv.enabled === true;
  if (document.activeElement !== $('levelMin')) $('levelMin').value = lv.minLevel || 30;
  var st = data.joinStar || {};
  $('starOn').checked = st.enabled === true;
  if (document.activeElement !== $('starRepo')) $('starRepo').value = st.repoUrl || '';
  $('starHint').textContent = st.repoSlug ? '当前项目：' + st.repoSlug : '还没配置项目';
  // 名单链接自动同意
  var wl = data.joinWhitelist || {};
  $('wlOn').checked = wl.enabled === true;
  if (document.activeElement !== $('wlUrl')) $('wlUrl').value = wl.url || '';
  $('wlOutside').value = wl.outside === 'reject' ? 'reject' : 'ignore';
  $('wlHint').textContent = wl.enabled === true
    ? '已启用 · 名单里现在有 ' + (Number(wl.count) || 0) + ' 个 QQ 号 · 名单外：' + (wl.outside === 'reject' ? '自动拒绝' : '不管')
    : (wl.url ? '未启用' : '还没配置名单链接');
  // 入群人机验证（本群）
  var jv = data.joinVerify || {};
  if ($('jvMethod') && document.activeElement !== $('jvMethod')) $('jvMethod').value = jv.method === 'button' ? 'button' : 'code';
  if ($('jvMuteOnJoin') && document.activeElement !== $('jvMuteOnJoin')) $('jvMuteOnJoin').value = jv.muteOnJoin === 'mute30d' ? 'mute30d' : 'none';
  if ($('jvSecond') && document.activeElement !== $('jvSecond')) $('jvSecond').checked = jv.secondEnabled === true;
  // 功能开关
  var features = data.features || {};
  var keys = Object.keys(FEATURE_LABELS);
  $('featureGrid').innerHTML = keys.map(function (k) {
    return '<label class="check" style="margin:3px 0"><input type="checkbox" data-feature="' + k + '"'
      + (features[k] === true ? ' checked' : '') + '> ' + FEATURE_LABELS[k] + '</label>';
  }).join('');
  // 设置权限
  ['welcomeOn', 'welcomeText', 'welcomeSave', 'qaOn', 'qaQuestion', 'qaAnswer', 'qaSave',
    'levelOn', 'levelMin', 'levelSave', 'starOn', 'starRepo', 'starSave',
    'wlOn', 'wlUrl', 'wlOutside', 'wlSave', 'featureSave',
    'jvMethod', 'jvMuteOnJoin', 'jvSecond', 'jvSave'].forEach(function (id) {
    var el = $(id);
    if (el) el.disabled = !p.settings;
  });
  if (!p.settings) {
    [].forEach.call($('featureGrid').querySelectorAll('input'), function (i) { i.disabled = true; });
  }
}

$('sayBtn').onclick = function () {
  var text = $('sayText').value.trim();
  if (!text) { toast('内容不能为空', false); return; }
  api('/gapi/say', { text: text }).then(function () {
    toast('已发送', true);
    $('sayText').value = '';
  }).catch(function (e) { toast(e.message, false); });
};
$('sayImgBtn').onclick = function () {
  var file = $('sayFile').files && $('sayFile').files[0];
  if (!file) { toast('先选一张图', false); return; }
  var reader = new FileReader();
  reader.onload = function () {
    api('/gapi/media', { data: String(reader.result || ''), name: file.name })
      .then(function () { toast('图片已发送', true); $('sayFile').value = ''; })
      .catch(function (e) { toast(e.message, false); });
  };
  reader.readAsDataURL(file);
};
$('joinList').onclick = function (e) {
  var b = e.target.closest('button[data-join]');
  if (!b) return;
  api('/gapi/join', { action: b.dataset.join, memberOpenid: b.dataset.id })
    .then(function (d) {
      toast(b.dataset.join === 'approve' ? '已同意' : '已拒绝', true);
      data.pendingJoins = d.pendingJoins || [];
      render();
    }).catch(function (err) { toast(err.message, false); });
};
$('welcomeSave').onclick = function () {
  api('/gapi/settings', { kind: 'welcome', enabled: $('welcomeOn').checked, text: $('welcomeText').value })
    .then(function () { toast('欢迎设置已保存', true); }).catch(function (e) { toast(e.message, false); });
};
$('qaSave').onclick = function () {
  api('/gapi/settings', { kind: 'joinAnswer', enabled: $('qaOn').checked, question: $('qaQuestion').value, answer: $('qaAnswer').value })
    .then(function () { toast('入群问答已保存', true); }).catch(function (e) { toast(e.message, false); });
};
$('levelSave').onclick = function () {
  api('/gapi/settings', { kind: 'joinLevel', enabled: $('levelOn').checked, minLevel: Number($('levelMin').value) || 30 })
    .then(function () { toast('等级设置已保存', true); }).catch(function (e) { toast(e.message, false); });
};
$('starSave').onclick = function () {
  api('/gapi/settings', { kind: 'joinStar', enabled: $('starOn').checked, repoUrl: $('starRepo').value.trim() })
    .then(function () { toast('star 审核已保存', true); location.reload(); }).catch(function (e) { toast(e.message, false); });
};
$('wlSave').onclick = function () {
  api('/gapi/settings', {
    kind: 'joinWhitelist',
    enabled: $('wlOn').checked,
    url: $('wlUrl').value.trim(),
    outside: $('wlOutside').value === 'reject' ? 'reject' : 'ignore',
  })
    .then(function (res) {
      var info = (res && res.joinWhitelist) || {};
      toast(info.enabled ? '名单设置已保存（' + (Number(info.count) || 0) + ' 个 QQ 号）' : '名单设置已保存', true);
      render();
    }).catch(function (e) { toast(e.message, false); });
};
$('featureSave').onclick = function () {
  var picked = [];
  [].forEach.call($('featureGrid').querySelectorAll('input[data-feature]'), function (i) {
    if (i.checked) picked.push(i.dataset.feature);
  });
  api('/gapi/settings', { kind: 'features', enabled: picked })
    .then(function () { toast('功能开关已保存', true); }).catch(function (e) { toast(e.message, false); });
};
$('jvSave').onclick = function () {
  api('/gapi/settings', {
    kind: 'joinVerify',
    method: $('jvMethod').value === 'button' ? 'button' : 'code',
    muteOnJoin: $('jvMuteOnJoin').value === 'mute30d' ? 'mute30d' : 'none',
    secondEnabled: $('jvSecond').checked,
  }).then(function () { toast('入群验证设置已保存', true); }).catch(function (e) { toast(e.message, false); });
};
$('infoBtn').onclick = function () {
  $('infoText').textContent = '读取中…';
  api('/gapi/info').then(function (d) { $('infoText').textContent = d.text || ''; })
    .catch(function (e) { $('infoText').textContent = e.message; });
};

api('/gapi/state').then(function (d) {
  data = d;
  render();
}).catch(function (e) { toast(e.message, false); });
</script>
</body>
</html>`
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
}
