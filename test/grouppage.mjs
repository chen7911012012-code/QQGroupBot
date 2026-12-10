/**
 * 分群网页测试：
 *   1. /g/<token> 能打开，别的 token 打不开
 *   2. 权限：没授权时发言/审批/改设置都被拒
 *   3. 授权后能发言、审批、改本群设置
 *   4. 首页带分群 token 会跳转到 /g/<token>
 *   5. 主面板 token 不会被当成群 token
 *
 * 运行：node test/grouppage.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-gp-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

const realFetch = globalThis.fetch
const sent = []
const approved = []

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.startsWith('http://127.0.0.1')) return realFetch(url, init)
  if (target.includes('bots.qq.com/app/getAppAccessToken')) {
    return new Response(JSON.stringify({ access_token: 'T', expires_in: 7200 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.endsWith('/gateway')) return new Response(JSON.stringify({ url: 'ws://mock' }), { status: 200, headers: { 'content-type': 'application/json' } })
  if (target.includes('api.sgroup.qq.com')) {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (target.includes('/approval_join_request/')) {
      approved.push({ target, op: body?.op })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/messages')) {
      sent.push({ target, body })
      return new Response(JSON.stringify({ id: 'M' + sent.length }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response('not found', { status: 404 })
}

class FakeSocket extends EventTarget {
  constructor() {
    super()
    this.readyState = 1
    setTimeout(() => {
      this.dispatchEvent(new Event('open'))
      setTimeout(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) }))
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 's1', user: { id: '1', username: '机器人' } } }) }))
      }, 10)
    }, 10)
  }
  send() {}
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
globalThis.WebSocket = FakeSocket

const later = (ms) => new Promise((r) => setTimeout(r, ms))
const { loadConfig, saveConfigPatch, readState, saveState } = await import('../lib/config.js')
saveConfigPatch({
  port: 18995,
  panelToken: 'panel-token-abcdef123456',
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
})
const state = readState()
state.groups = [{
  id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-GP', name: '分群测试群', starEnabled: false,
  repoUrl: '', pageToken: 'grouptoken123', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
}]
state.pendingJoins = [{ id: 'pj-1', accountId: 'bot1', groupOpenid: 'GROUP-GP', memberOpenid: 'JOINER1', joinRequestId: 'JR1', username: '申请人' }]
saveState(state)

const serverModule = await import('../server.js')
await later(500)

const PORT = Number(loadConfig().port)
const PANEL = 'panel-token-abcdef123456'
let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
async function gapi(path, body, token = 'grouptoken123') {
  const response = await realFetch(`http://127.0.0.1:${PORT}${path}?token=${encodeURIComponent(token)}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}
async function panel(path, body) {
  const response = await realFetch(`http://127.0.0.1:${PORT}${path}?token=${encodeURIComponent(PANEL)}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

// 1. 页面能打开
const page = await realFetch(`http://127.0.0.1:${PORT}/g/grouptoken123`)
const pageHtml = await page.text()
check('分群网页能打开', page.status === 200 && pageHtml.includes('分群测试群'), String(page.status))
check('页面里带上了群 token', pageHtml.includes('grouptoken123'))

// 2. 错误 token
const bad = await realFetch(`http://127.0.0.1:${PORT}/g/nonexistent`)
check('错误的 token 打不开', bad.status === 404, String(bad.status))

// 3. 未授权时接口被拒
const noPerm = await gapi('/gapi/say', { text: 'hi' })
check('没授权发言被拒', noPerm.status === 400 && /权限/.test(String(noPerm.body.error)), JSON.stringify(noPerm.body))
const noJoin = await gapi('/gapi/join', { action: 'approve', memberOpenid: 'JOINER1' })
check('没授权审批被拒', noJoin.status === 400 && /权限/.test(String(noJoin.body.error)), JSON.stringify(noJoin.body))

// 4. 主面板给权限
const grant = await panel('/api/group', {
  action: 'page-permissions', accountId: 'bot1', groupOpenid: 'GROUP-GP',
  permissions: { say: true, joinApprove: true, settings: true },
})
check('主面板能授权分群网页', grant.status === 200 && grant.body.ok === true, JSON.stringify(grant.body))

// 5. 授权后发言
sent.length = 0
const say = await gapi('/gapi/say', { text: '来自分群网页' })
check('授权后能发言', say.status === 200 && sent.some((m) => String(m.body?.content ?? '').includes('来自分群网页')), JSON.stringify(say.body))

// 6. 授权后审批
approved.length = 0
const joinRes = await gapi('/gapi/join', { action: 'approve', memberOpenid: 'JOINER1' })
check('授权后能审批', joinRes.status === 200 && approved.some((a) => a.op === 'approve'), JSON.stringify(joinRes.body))
check('审批后申请从列表移除', !(joinRes.body.pendingJoins || []).some((p) => p.memberOpenid === 'JOINER1'))

// 7. 授权后改设置
const setWelcome = await gapi('/gapi/settings', { kind: 'welcome', enabled: true, text: '欢迎{user}' })
check('授权后能改欢迎设置', setWelcome.status === 200, JSON.stringify(setWelcome.body))
const st = readState()
check('欢迎设置写进了 state', st.groupWelcomes['bot1:GROUP-GP']?.enabled === true, JSON.stringify(st.groupWelcomes))

// 8. star 设置校验
const badStar = await gapi('/gapi/settings', { kind: 'joinStar', enabled: true, repoUrl: '' })
check('star 审核不填项目会被拒', badStar.status === 400 && /项目链接/.test(String(badStar.body.error)), JSON.stringify(badStar.body))

// 9. 首页带分群 token 会跳转
const redirect = await realFetch(`http://127.0.0.1:${PORT}/?token=grouptoken123`, { redirect: 'manual' })
check('首页带群 token 跳到 /g/', redirect.status === 302 && String(redirect.headers.get('location')).includes('/g/grouptoken123'), `${redirect.status} ${redirect.headers.get('location')}`)

// 10. 主面板 token 不会被当成群 token
const panelHome = await realFetch(`http://127.0.0.1:${PORT}/?token=${PANEL}`, { redirect: 'manual' })
check('主面板 token 正常打开面板', panelHome.status === 200, String(panelHome.status))

// 11. 过期链接
await panel('/api/group', {
  action: 'page-permissions', accountId: 'bot1', groupOpenid: 'GROUP-GP',
  permissions: { say: true }, expiresAt: '2020-01-01T00:00:00Z',
})
const expired = await realFetch(`http://127.0.0.1:${PORT}/g/grouptoken123`)
check('过期链接打不开', expired.status === 404, String(expired.status))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
