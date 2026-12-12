/**
 * 端到端测试：起真实 HTTP 服务，用假 fetch 顶替 QQ 开放平台与 GitHub，
 * 模拟两个机器人账号各自收到入群申请，验证：
 *   - 两个账号同时在线、互不影响
 *   - 同一账号不同群查各自的 GitHub 项目
 *   - 没填 username / 用户不存在 / 没 star / 已 star 四条分支的文案与审批动作
 *
 * 运行：node test/e2e.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqstarbot-e2e-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

const sent = []
const approved = []
const githubCalls = []

// 真实 fetch 要留给本机服务用，否则会被下面的假 fetch 一起拦掉
const realFetch = globalThis.fetch

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.startsWith('http://127.0.0.1:18899') || target.startsWith('http://localhost:18899')) {
    return realFetch(url, init)
  }
  const method = String(init.method ?? 'GET').toUpperCase()
  // QQ 开放平台
  if (target.includes('bots.qq.com/app/getAppAccessToken')) {
    return new Response(JSON.stringify({ access_token: 'TOKEN-XYZ', expires_in: 7200 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.endsWith('/gateway')) {
    return new Response(JSON.stringify({ url: 'ws://mock' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('api.sgroup.qq.com')) {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (target.includes('/approval_join_request/')) {
      approved.push({ target, body })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/messages')) {
      sent.push({ target, body })
      return new Response(JSON.stringify({ id: 'MSG-1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (method === 'GET' && /\/v2\/groups\/[^/]+$/.test(target)) {
      return new Response(JSON.stringify({ name: '测试群' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  // GitHub
  if (target.includes('api.github.com')) {
    githubCalls.push(target)
    if (target.includes('/users/ghost-user')) return new Response('{}', { status: 404 })
    if (target.includes('/starred')) {
      // 新版 star 核对走 /users/{user}/starred：octocat 只给 owner/proj-a 点过 star
      return new Response(JSON.stringify([{ full_name: 'owner/proj-a' }]), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/users/')) return new Response(JSON.stringify({ login: 'octocat', html_url: 'https://github.com/octocat' }), { status: 200, headers: { 'content-type': 'application/json' } })
    return new Response('{}', { status: 404 })
  }
  return new Response('not found', { status: 404 })
}

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 假 WebSocket：模拟官方网关握手，让账号真的进入 connected 状态
class FakeSocket extends EventTarget {
  constructor(url) {
    super()
    this.url = url
    this.readyState = 0
    setTimeout(() => {
      this.readyState = 1
      this.dispatchEvent(new Event('open'))
      setTimeout(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) }))
        this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: `sess-${Math.random().toString(36).slice(2, 8)}`, user: { id: '1', username: '测试机器人', bot: true } } }),
        }))
      }, 10)
    }, 10)
  }

  send() { /* 忽略心跳 */ }

  close() {
    this.readyState = 3
    this.dispatchEvent(new Event('close'))
  }
}
globalThis.WebSocket = FakeSocket

// 载入配置后写死两个账号 + 两个群
const { loadConfig, saveConfigPatch, readState, saveState } = await import('../lib/config.js')
const base = loadConfig()
saveConfigPatch({
  port: 18899,
  panelToken: 'testtoken-1234567890',
  accounts: [
    { id: 'bot1', name: '机器人甲', appId: 'APP-1', appSecret: 'SECRET-1', enabled: true },
    { id: 'bot2', name: '机器人乙', appId: 'APP-2', appSecret: 'SECRET-2', enabled: true },
  ],
  textNeedUsername: '请填写 GitHub username',
  textUserMissing: '没有在 GitHub 上找到用户 {user}',
  textNeedStar: '请先去 {repo} 点 star',
})
const state = readState()
state.groups = [
  {
    id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-A-111', name: '甲的A群',
    starEnabled: true, repoUrl: 'https://github.com/owner/proj-a',
    pageToken: 'tok-a', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  },
  {
    id: 'g2', accountId: 'bot1', groupOpenid: 'GROUP-B-222', name: '甲的B群',
    starEnabled: true, repoUrl: 'https://github.com/owner/proj-b',
    pageToken: 'tok-b', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  },
  {
    id: 'g3', accountId: 'bot2', groupOpenid: 'GROUP-C-333', name: '乙的C群',
    starEnabled: false, repoUrl: '',
    pageToken: 'tok-c', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  },
]
saveState(state)

const serverModule = await import('../server.js')
await later(300)

const TOKEN = 'testtoken-1234567890'
async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:18899${path}?token=${TOKEN}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = await response.text()
  try { return { status: response.status, body: JSON.parse(text) } } catch { return { status: response.status, body: { raw: text } } }
}

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 等账号连上
for (let i = 0; i < 20; i += 1) {
  const snapshot = (await api('/api/state')).body
  if (snapshot.accounts.every((item) => item.status.state === 'connected')) break
  await later(150)
}

const stateSnapshot = (await api('/api/state')).body
check('两个账号都显示在线', stateSnapshot.accounts.length === 2 && stateSnapshot.accounts.every((item) => item.status.state === 'connected'), JSON.stringify(stateSnapshot.accounts.map((a) => a.status.state)))
check('两个账号各自独立的 AppID', stateSnapshot.accounts[0].appId === 'APP-1' && stateSnapshot.accounts[1].appId === 'APP-2')
check('群按账号分开列', stateSnapshot.accounts[0].groups.length === 2 && stateSnapshot.accounts[1].groups.length === 1)

// 直接调用审核核心，模拟四条分支
const { JoinAuditor } = await import('../lib/audit.js')
const { BotAccount } = await import('../lib/bot.js')
const { getConfig } = await import('../lib/config.js')

const bot1 = new BotAccount({ id: 'bot1', name: '机器人甲', appId: 'APP-1', appSecret: 'SECRET-1' }, { logger: { info() {}, warn() {} } })
const bot2 = new BotAccount({ id: 'bot2', name: '机器人乙', appId: 'APP-2', appSecret: 'SECRET-2' }, { logger: { info() {}, warn() {} } })
const botMap = { bot1, bot2 }
const auditor = new JoinAuditor({
  config: () => getConfig(),
  getState: () => readState(),
  saveState: (next) => saveState(next),
  botManager: { get: (id) => botMap[id] ?? null },
  logger: { info() {}, warn() {} },
})

function makeRequest(overrides = {}) {
  return {
    accountId: 'bot1',
    data: {
      group_openid: 'GROUP-A-111',
      member_openid: 'MEMBER-1',
      join_request_id: 'REQ-1',
      username: '申请人',
      verify_info: { review_qa_list: [{ question: 'GitHub username', answer: 'octocat' }] },
      ...overrides,
    },
  }
}

// 分支 1：已 star → 自动同意
approved.length = 0
let result = await auditor.handle(makeRequest())
check('已 star 的自动同意入群', result.action === 'approved', JSON.stringify(result))
check('调用了 approval_join_request/approve', approved.length === 1 && approved[0].body.op === 'approve' && approved[0].body.join_request_id === 'REQ-1', JSON.stringify(approved[0]))

// 分支 2：没填 username → 不自动同意，群里提示填写
sent.length = 0
result = await auditor.handle(makeRequest({ member_openid: 'MEMBER-2', join_request_id: 'REQ-2', verify_info: { verify_message: '我想进群' } }))
check('没填 username 时不自动同意（转人工）', result.handled === false && result.reason === 'pending-manual', JSON.stringify(result))
check('提示文案发到群里', sent.some((item) => String(item.body?.content ?? '').includes('请填写 GitHub username')), JSON.stringify(sent.map((s) => s.body?.content)))

// 分支 3：GitHub 上没这个用户
sent.length = 0
result = await auditor.handle(makeRequest({ member_openid: 'MEMBER-3', join_request_id: 'REQ-3', verify_info: { verify_message: 'ghost-user' } }))
check('GitHub 查无此人时不自动同意（转人工）', result.handled === false && result.reason === 'pending-manual', JSON.stringify(result))
check('查无此人的文案发到群里', sent.some((item) => String(item.body?.content ?? '').includes('ghost-user')), JSON.stringify(sent.map((s) => s.body?.content)))

// 分支 4：用户存在但没 star（B 群的项目他没点）
sent.length = 0
result = await auditor.handle(makeRequest({ group_openid: 'GROUP-B-222', member_openid: 'MEMBER-4', join_request_id: 'REQ-4' }))
check('没给本群项目 star 时不自动同意（转人工）', result.handled === false && result.reason === 'pending-manual', JSON.stringify(result))
check('没 star 时文案里是本群自己的项目（群项目互不混）',
  sent.some((item) => /owner\/proj-b/.test(String(item.body?.content ?? ''))) && sent.every((item) => !/proj-a/.test(String(item.body?.content ?? ''))),
  JSON.stringify(sent.map((s) => s.body?.content)))

// 分支 5：接 QQ 事件（未开启审核的群不处理）
const skipped = await auditor.handle({ accountId: 'bot2', data: { group_openid: 'GROUP-C-333', member_openid: 'MEMBER-5', join_request_id: 'REQ-5' } })
check('没开启审核的群不处理申请', skipped.handled === false && skipped.reason === 'not-enabled', JSON.stringify(skipped))

// 面板操作：给乙的 C 群配项目并开启审核
const save = await api('/api/group', { action: 'save', accountId: 'bot2', groupOpenid: 'GROUP-C-333', repoUrl: 'https://github.com/owner/proj-a', starEnabled: true })
check('分群配置可保存', save.status === 200 && save.body.state.accounts[1].groups[0].starEnabled === true, JSON.stringify(save.body.error))
const bad = await api('/api/group', { action: 'save', accountId: 'bot2', groupOpenid: 'GROUP-C-333', repoUrl: '', starEnabled: true })
check('开启审核但没填项目会被拒绝', bad.status === 400 && /项目链接/.test(bad.body.error), JSON.stringify(bad.body))

// 两个账号各查各的：乙的 C 群现在配的是 proj-a，用同一用户名应通过
sent.length = 0
approved.length = 0
const auditor2 = new JoinAuditor({
  config: () => getConfig(),
  getState: () => readState(),
  saveState: (next) => saveState(next),
  botManager: { get: (id) => botMap[id] ?? null },
  logger: { info() {}, warn() {} },
})
result = await auditor2.handle({ accountId: 'bot2', data: { group_openid: 'GROUP-C-333', member_openid: 'MEMBER-6', join_request_id: 'REQ-6', verify_info: { verify_message: 'octocat' } } })
check('另一个账号的群也能独立审核通过', result.action === 'approved', JSON.stringify(result))

// 核对工具接口
const test1 = await api('/api/test', { username: 'octocat', repoUrl: 'https://github.com/owner/proj-a' })
check('面板核对工具返回 starred', test1.status === 200 && test1.body.result.reason === 'starred', JSON.stringify(test1.body))

// 鉴权
const noToken = await fetch('http://127.0.0.1:18899/api/state')
check('没有 token 访问 API 被拒', noToken.status === 401)

const page = await fetch(`http://127.0.0.1:18899/?token=${TOKEN}`)
const html = await page.text()
check('面板页面可打开', page.status === 200 && html.includes('QQ Star Bot'))
check('面板里带上了 token', html.includes('__TOKEN__') === false && html.includes(TOKEN))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
