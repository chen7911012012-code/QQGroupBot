/**
 * QQ Star Bot —— 本机服务。
 *
 * 一个进程同时跑多个 QQ 官方机器人账号（默认两个槽位），每个账号各自连接、
 * 各自的群各自配置 GitHub 项目；入群申请按「GitHub 用户是否存在 + 是否 star 了
 * 本群配置的项目」决定自动同意或提示。
 *
 * 面板：http://127.0.0.1:<port>/?token=<panelToken>
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getConfig, loadConfig, readState, saveState, saveConfigPatch, newToken } from './lib/config.js'
import { BotAccount, EVENTS } from './lib/bot.js'
import { JoinAuditor, renderTemplate } from './lib/audit.js'
import { parseRepo, extractUsername } from './lib/github.js'

const APP_DIR = dirname(fileURLToPath(import.meta.url))
const VERSION = (() => {
  try { return String(JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8')).version || '1.0.0') } catch { return '1.0.0' }
})()

const logger = {
  info: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
  warn: (msg) => console.warn(`${new Date().toISOString()} WARN ${msg}`),
  error: (msg) => console.error(`${new Date().toISOString()} ERROR ${msg}`),
}

let state = readState()
let saveTimer = null
function persist() {
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveState(state)
  }, 400)
}
function persistNow() {
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = null
  saveState(state)
}

// ── 账号管理 ────────────────────────────────────────────────────────────────
const bots = new Map()

function createBots() {
  const config = getConfig()
  for (const profile of config.accounts) {
    if (bots.has(profile.id)) continue
    const bot = new BotAccount(profile, { logger })
    bot.addEventListener(EVENTS.joinRequest, (event) => {
      void auditor.handle(event.detail).catch((error) => {
        logger.warn(`处理入群申请失败：${error instanceof Error ? error.message : String(error)}`)
      })
    })
    bot.addEventListener(EVENTS.state, () => broadcast())
    bot.addEventListener(EVENTS.log, (event) => {
      state.log.push({ at: event.detail.at, accountId: event.detail.accountId, accountName: event.detail.accountName, account: event.detail.accountName, text: event.detail.text, level: event.detail.ok === false ? 'error' : 'info' })
      if (state.log.length > 300) state.log = state.log.slice(-300)
      persist()
      broadcast()
    })
    bot.addEventListener('groupAdded', (event) => {
      const { accountId, groupOpenid, groupName } = event.detail
      if (groupOpenid.length === 0) return
      const existing = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      if (existing === null) {
        state.groups.push({
          id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          accountId,
          groupOpenid,
          name: groupName.slice(0, 60),
          starEnabled: false,
          repoUrl: '',
          pageToken: newToken(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        logger.info(`[${profile.name}] 新群登记：${groupName || groupOpenid}`)
        persistNow()
        broadcast()
      }
    })
    bots.set(profile.id, bot)
  }
}

const auditor = new JoinAuditor({
  config: () => getConfig(),
  getState: () => state,
  saveState: (next) => { state = next; persist() },
  botManager: { get: (id) => bots.get(id) ?? null, list: () => [...bots.values()] },
  logger,
})

createBots()

async function startAccount(id) {
  const config = getConfig()
  const profile = config.accounts.find((item) => item.id === id)
  if (profile === undefined) throw new Error('账号不存在')
  if (!profile.appId || !profile.appSecret) throw new Error('先填写 AppID 和 AppSecret')
  if (profile.enabled !== true) throw new Error('该账号槽位已停用，先在面板勾选启用')
  const bot = bots.get(id)
  if (bot === null) throw new Error('账号实例不存在')
  await bot.connect()
  return bot.snapshot()
}

function stopAccount(id) {
  const bot = bots.get(id)
  if (bot === null) return null
  bot.stop()
  return bot.snapshot()
}

// ── 面板推送：SSE ──────────────────────────────────────────────────────────
const clients = new Set()

function broadcast() {
  if (clients.size === 0) return
  const payload = `data: ${JSON.stringify({ at: Date.now() })}\n\n`
  for (const res of clients) {
    try { res.write(payload) } catch { clients.delete(res) }
  }
}

// ── HTTP ──────────────────────────────────────────────────────────────────
function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

function html(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function tokenOf(req, url) {
  const header = String(req.headers.authorization ?? '')
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  return String(url.searchParams.get('token') ?? '')
}

function authorized(req, url) {
  const expected = String(getConfig().panelToken ?? '')
  const supplied = tokenOf(req, url)
  if (expected.length === 0) return false
  if (supplied.length !== expected.length) return false
  let diff = 0
  for (let index = 0; index < expected.length; index += 1) diff |= expected.charCodeAt(index) ^ supplied.charCodeAt(index)
  return diff === 0
}

function publicConfig() {
  const config = getConfig()
  return {
    port: config.port,
    panelToken: config.panelToken,
    accounts: config.accounts.map((item) => ({
      id: item.id,
      name: item.name,
      appId: item.appId,
      enabled: item.enabled === true,
      hasSecret: item.appSecret.length > 0,
    })),
    texts: {
      needUsername: config.textNeedUsername,
      userMissing: config.textUserMissing,
      needStar: config.textNeedStar,
    },
    githubToken: config.githubToken.length > 0 ? '已设置' : '',
    hasGithubToken: config.githubToken.length > 0,
    autoRegisterGroups: config.autoRegisterGroups !== false,
  }
}

function snapshot() {
  const config = getConfig()
  return {
    ok: true,
    version: VERSION,
    config: publicConfig(),
    accounts: config.accounts.map((profile) => {
      const bot = bots.get(profile.id)
      const groups = state.groups.filter((item) => item.accountId === profile.id)
      return {
        ...(bot === null ? { id: profile.id, name: profile.name, status: { state: 'stopped' } } : bot.snapshot()),
        enabled: profile.enabled === true,
        groups: groups.map((group) => ({
          id: group.id,
          accountId: group.accountId,
          groupOpenid: group.groupOpenid,
          name: group.name,
          starEnabled: group.starEnabled === true,
          repoUrl: group.repoUrl,
          repoSlug: parseRepo(group.repoUrl)?.slug ?? '',
          updatedAt: group.updatedAt,
          stats: {
            checks: state.history.filter((item) => item.groupOpenid === group.groupOpenid && item.accountId === group.accountId).length,
            approved: state.history.filter((item) => item.groupOpenid === group.groupOpenid && item.accountId === group.accountId && item.action === 'approved').length,
          },
        })),
      }
    }),
    history: state.history.slice(-80).reverse(),
    log: state.log.slice(-100).reverse(),
    stats: state.stats,
    github: auditor.github.status(),
  }
}

function findGroup(stateRef, accountId, groupOpenid) {
  return stateRef.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid) ?? null
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  try {
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (url.pathname === '/health') {
      json(res, 200, { ok: true, version: VERSION, accounts: [...bots.values()].map((bot) => ({ id: bot.id, state: bot.status.state })) })
      return
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!authorized(req, url)) {
        html(res, 200, loginPage(url.searchParams.get('token') ?? ''))
        return
      }
      html(res, 200, panelHtml(getConfig().panelToken))
      return
    }
    if (!url.pathname.startsWith('/api/')) {
      json(res, 404, { ok: false, error: 'not found' })
      return
    }
    if (!authorized(req, url)) {
      json(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    if (url.pathname === '/api/stream' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      res.write(`data: {"hello":true}\n\n`)
      clients.add(res)
      const timer = setInterval(() => { try { res.write(': ping\n\n') } catch { /* ignore */ } }, 20_000)
      req.on('close', () => {
        clearInterval(timer)
        clients.delete(res)
      })
      return
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      json(res, 200, snapshot())
      return
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const body = await readBody(req)

    if (url.pathname === '/api/account') {
      const action = String(body.action ?? '')
      const accountId = String(body.accountId ?? '')
      if (action === 'start') {
        const result = await startAccount(accountId)
        json(res, 200, { ok: true, account: result, state: snapshot() })
        return
      }
      if (action === 'stop') {
        const result = stopAccount(accountId)
        json(res, 200, { ok: true, account: result, state: snapshot() })
        return
      }
      throw new Error('未知操作')
    }

    if (url.pathname === '/api/config') {
      const patch = {}
      if (typeof body.name === 'string' && typeof body.accountId === 'string') {
        const config = getConfig()
        const accounts = config.accounts.map((item) => (item.id === body.accountId
          ? { ...item, name: body.name.trim().slice(0, 40) || item.name }
          : item))
        patch.accounts = accounts
      }
      if (body.texts !== undefined && typeof body.texts === 'object') {
        if (typeof body.texts.needUsername === 'string') patch.textNeedUsername = body.texts.needUsername.slice(0, 500)
        if (typeof body.texts.userMissing === 'string') patch.textUserMissing = body.texts.userMissing.slice(0, 500)
        if (typeof body.texts.needStar === 'string') patch.textNeedStar = body.texts.needStar.slice(0, 500)
      }
      if (typeof body.githubToken === 'string') patch.githubToken = body.githubToken.trim()
      if (body.clearGithubToken === true) patch.githubToken = ''
      if (typeof body.autoRegisterGroups === 'boolean') patch.autoRegisterGroups = body.autoRegisterGroups
      if (Object.keys(patch).length > 0) saveConfigPatch(patch)
      auditor.github.clearCache()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/account-credentials') {
      // 保存账号凭据：改了就重建实例并按启用状态重连
      const accountId = String(body.accountId ?? '')
      const config = getConfig()
      const target = config.accounts.find((item) => item.id === accountId)
      if (target === undefined) throw new Error('账号不存在')
      const accounts = config.accounts.map((item) => (item.id === accountId
        ? {
          ...item,
          appId: String(body.appId ?? item.appId).trim(),
          appSecret: typeof body.appSecret === 'string' && body.appSecret.length > 0 ? body.appSecret.trim() : item.appSecret,
          enabled: body.enabled === undefined ? item.enabled : body.enabled === true,
        }
        : item))
      saveConfigPatch({ accounts })
      const bot = bots.get(accountId)
      if (bot !== null) bot.stop()
      bots.delete(accountId)
      createBots()
      const saved = getConfig().accounts.find((item) => item.id === accountId)
      if (saved !== undefined && saved.enabled === true && saved.appId.length > 0 && saved.appSecret.length > 0) {
        try {
          await startAccount(accountId)
        } catch (error) {
          logger.warn(`账号 ${accountId} 自动连接失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/group') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      if (accountId.length === 0) throw new Error('缺少账号')
      if (body.action === 'add') {
        if (!/^[A-Za-z0-9_-]{6,}$/.test(groupOpenid)) throw new Error('group_openid 不合法')
        if (findGroup(state, accountId, groupOpenid) !== null) throw new Error('这个群已经登记过了')
        state.groups.push({
          id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          accountId,
          groupOpenid,
          name: String(body.name ?? '').slice(0, 60),
          starEnabled: body.starEnabled === true,
          repoUrl: String(body.repoUrl ?? '').slice(0, 200),
          pageToken: newToken(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      const group = findGroup(state, accountId, groupOpenid)
      if (group === null) throw new Error('这个群还没登记')
      if (body.action === 'save') {
        if (body.starEnabled === true && parseRepo(body.repoUrl) === null) {
          throw new Error('要开启审核就必须填一个合法的 GitHub 项目链接，例如 https://github.com/owner/repo')
        }
        if (body.starEnabled === true && !String(body.repoUrl ?? '').trim().length) {
          throw new Error('要开启审核就必须填项目链接')
        }
        group.starEnabled = body.starEnabled === true
        if (typeof body.repoUrl === 'string') group.repoUrl = body.repoUrl.trim().slice(0, 200)
        if (typeof body.name === 'string') group.name = body.name.trim().slice(0, 60)
        group.updatedAt = new Date().toISOString()
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (body.action === 'remove') {
        state.groups = state.groups.filter((item) => !(item.accountId === accountId && item.groupOpenid === groupOpenid))
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      throw new Error('未知操作')
    }

    if (url.pathname === '/api/test') {
      const username = String(body.username ?? '').trim()
      const repoUrl = String(body.repoUrl ?? '').trim()
      if (username.length === 0) throw new Error('填一个 GitHub username 来测试')
      const parsed = parseRepo(repoUrl)
      if (parsed === null) throw new Error('项目链接格式不对，例如 https://github.com/owner/repo')
      const result = await auditor.test(username, repoUrl)
      json(res, 200, { ok: true, result })
      return
    }

    if (url.pathname === '/api/preview') {
      // 预览提示文案（不发送）
      const config = getConfig()
      const vars = { user: String(body.username ?? 'octocat'), repo: String(body.repoUrl ?? 'https://github.com/owner/repo'), group: String(body.group ?? '示例群'), account: String(body.account ?? '机器人') }
      json(res, 200, {
        ok: true,
        preview: {
          needUsername: renderTemplate(config.textNeedUsername, vars),
          userMissing: renderTemplate(config.textUserMissing, vars),
          needStar: renderTemplate(config.textNeedStar, vars),
        },
      })
      return
    }

    if (url.pathname === '/api/clear-log') {
      state.log = []
      persistNow()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/clear-history') {
      state.history = []
      persistNow()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/rotate-token') {
      const token = newToken()
      saveConfigPatch({ panelToken: token })
      json(res, 200, { ok: true, token })
      return
    }

    json(res, 404, { ok: false, error: 'not found' })
  } catch (error) {
    json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})

function loginPage(supplied) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ Star Bot</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6fb;--card:#fff;--text:#18202b;--muted:#6b7787;--line:#e4e8f0;--accent:#3b6ef6}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1c222b;--text:#eef2f7;--muted:#9aa7b6;--line:#2b3441}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px;max-width:420px;width:100%}
h1{font-size:18px;margin:0 0 6px}p{color:var(--muted);font-size:13px;margin:0 0 16px}
input{width:100%;padding:10px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit;margin-bottom:10px}
button{width:100%;padding:10px;border:0;border-radius:9px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.hint{font-size:12px;color:var(--muted);margin-top:10px}
</style></head><body>
<div class="card">
  <h1>QQ Star Bot 控制面板</h1>
  <p>粘贴面板 token 进入。token 在安装目录的 <code>config.json</code> 里，也可以用启动参数 <code>--token</code> 打印。</p>
  <input id="tk" placeholder="panel token" value="${String(supplied).replace(/[<>&"']/g, '')}">
  <button id="go">进入</button>
  <div class="hint" id="hint"></div>
</div>
<script>
document.getElementById('go').onclick = function () {
  var value = document.getElementById('tk').value.trim();
  if (!value) { document.getElementById('hint').textContent = '先填 token'; return; }
  location.href = '/?token=' + encodeURIComponent(value);
};
</script></body></html>`
}

function panelHtml(token) {
  let template = ''
  try {
    template = readFileSync(join(APP_DIR, 'ui', 'panel.html'), 'utf8')
  } catch (error) {
    return `<!doctype html><meta charset="utf-8"><title>QQ Star Bot</title><body style="font:15px system-ui;padding:40px">面板文件缺失：${error instanceof Error ? error.message : String(error)}</body>`
  }
  return template.replace('__TOKEN__', token)
}

const requestedPort = Number(getConfig().port) || 8899
let actualPort = requestedPort

function listenNext(port, attempt = 0) {
  server.once('error', (error) => {
    if (error?.code === 'EADDRINUSE' && attempt < 10) {
      logger.warn(`端口 ${port} 被占用，换 ${port + 1}`)
      listenNext(port + 1, attempt + 1)
      return
    }
    logger.error(`HTTP 服务启动失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
  server.listen(port, '0.0.0.0', () => {
    actualPort = port
    if (port !== requestedPort) saveConfigPatch({ port })
    logger.info(`QQ Star Bot ${VERSION} 已启动：http://127.0.0.1:${port}/?token=${getConfig().panelToken}`)
    // 自动连已经配置好并且启用的账号
    const config = getConfig()
    for (const profile of config.accounts) {
      if (profile.enabled !== true) continue
      if (!profile.appId || !profile.appSecret) continue
      startAccount(profile.id).catch((error) => {
        logger.warn(`账号 ${profile.name} 启动连接失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
  })
}

listenNext(requestedPort)

process.on('SIGINT', () => {
  for (const bot of bots.values()) bot.stop()
  persistNow()
  process.exit(0)
})
process.on('SIGTERM', () => {
  for (const bot of bots.values()) bot.stop()
  persistNow()
  process.exit(0)
})

export { server, snapshot, extractUsername, loadConfig }
