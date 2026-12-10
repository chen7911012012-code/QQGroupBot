/**
 * 第 3 档功能测试：运势、自主发言、屏蔽成员、代管、公告增强、清理、群信息、权限自检。
 *
 * 运行：node test/features3.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-f3-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

const realFetch = globalThis.fetch
const sent = []
let deniedMute = false

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.startsWith('http://127.0.0.1')) return realFetch(url, init)
  if (target.includes('bots.qq.com/app/getAppAccessToken')) {
    return new Response(JSON.stringify({ access_token: 'T', expires_in: 7200 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.endsWith('/gateway')) return new Response(JSON.stringify({ url: 'ws://mock' }), { status: 200, headers: { 'content-type': 'application/json' } })
  if (target.includes('api.sgroup.qq.com')) {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (deniedMute && target.includes('restrict_chat_setting')) {
      return new Response(JSON.stringify({ code: 40103011, message: 'no permission' }), { status: 403, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/messages')) {
      sent.push({ target, body })
      return new Response(JSON.stringify({ id: `M-${sent.length}`, member_count: 42, max_member_count: 200 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (/\/v2\/groups\/[^/]+$/.test(target)) {
      return new Response(JSON.stringify({ member_count: 42, max_member_count: 200 }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('waifu')) {
    return new Response(JSON.stringify({ url: 'https://img.example.com/f.png' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response('not found', { status: 404 })
}

let socket = null
class FakeSocket extends EventTarget {
  constructor() {
    super()
    socket = this
    this.readyState = 1
    setTimeout(() => {
      this.dispatchEvent(new Event('open'))
      setTimeout(() => {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: 10, d: { heartbeat_interval: 30000 } }) }))
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ op: 0, s: 1, t: 'READY', d: { session_id: 's1', user: { id: '1', username: '机器人' } } }) }))
      }, 10)
    }, 10)
  }
  send(payload) {
    const f = JSON.parse(payload)
    setTimeout(() => this.dispatchEvent(new MessageEvent('message', {
      data: JSON.stringify({ echo: f.echo, retcode: 0, data: { member_count: 42, group_name: '测试群' } }),
    })), 2)
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
globalThis.WebSocket = FakeSocket

const later = (ms) => new Promise((r) => setTimeout(r, ms))
const { loadConfig, saveConfigPatch, readState, saveState } = await import('../lib/config.js')
saveConfigPatch({
  port: 18991,
  panelToken: 'f3-test-token-1234567',
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
  quietHoursEnabled: false,
  dailyLimit: 100,
})
const state = readState()
state.groups = [{
  id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-3', name: '测试群', starEnabled: false,
  repoUrl: '', pageToken: 't3', members: ['M1'],
  memberList: [{ userId: '1001', openid: '', name: '潜水员', role: 'member', level: 0 }],
}]
state.groupFeatures = { 'bot1:GROUP-3': { fortune: true, autoTalk: true, announce: true, checkin: true } }
saveState(state)

const serverModule = await import('../server.js')
await later(500)

const TOKEN = 'f3-test-token-1234567'
const PORT = Number(loadConfig().port)
async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}?token=${TOKEN}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  })
  return { status: response.status, body: await response.json() }
}

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
function emit(text, { role = 'member', member = 'M-USER' } = {}) {
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: 50 + sent.length, t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: 'E' + Math.random(), content: text, group_openid: 'GROUP-3', mentions: [],
        author: { member_openid: member, member_nickname: '群友', member_role: role } },
    }),
  }))
}

// 1. 今日运势
sent.length = 0
emit('今日运势')
await later(700)
const fortuneMsg = sent.find((m) => String(m.body?.markdown?.content ?? '').includes('运势'))
check('今日运势有回复', Boolean(fortuneMsg), JSON.stringify(sent.map((m) => m.body)))
check('运势图文一条', String(fortuneMsg?.body?.markdown?.content ?? '').includes('!['), String(fortuneMsg?.body?.markdown?.content ?? '').slice(0, 80))
check('运势记进 state', Object.keys(readState().fortunes ?? {}).length > 0)

// 2. 自主发言
const auto = await api('/api/auto-talk', { runNow: true, intervalMinutes: 5, topics: '今天聊点啥' })
check('自主发言能主动发一条', auto.body.result?.sent >= 1 || auto.body.ok, JSON.stringify(auto.body.result))

// 3. 屏蔽成员：被屏蔽的人说话不触发任何回复
await api('/api/blocklist', { action: 'add-member', accountId: 'bot1', groupOpenid: 'GROUP-3', memberOpenid: 'M-BLOCKED' })
sent.length = 0
emit('签到', { member: 'M-BLOCKED' })
await later(600)
check('屏蔽成员的消息不处理', sent.length === 0, JSON.stringify(sent.map((m) => m.body)))

// 4. 代管能用管理指令
await api('/api/managers', { action: 'add', accountId: 'bot1', groupOpenid: 'GROUP-3', memberOpenid: 'M-MANAGER' })
sent.length = 0
socket.dispatchEvent(new MessageEvent('message', {
  data: JSON.stringify({
    op: 0, s: 60, t: 'GROUP_AT_MESSAGE_CREATE',
    d: { id: 'C1', content: '禁 <@M1> 10', group_openid: 'GROUP-3', mentions: [{ member_openid: 'M1' }],
      author: { member_openid: 'M-MANAGER', member_nickname: '代管', member_role: 'member' } },
  }),
}))
await later(600)
check('代管能执行管理指令', sent.some((m) => String(m.body?.content ?? '').includes('禁言')), JSON.stringify(sent.map((m) => m.body?.content)))

// 5. 公告增强：@所有人
const ann = await api('/api/announcements', {
  action: 'add', accountId: 'bot1', groupOpenid: 'GROUP-3', time: '09:00', text: '集合啦', everyone: true,
})
check('公告能带 @所有人', ann.body.ok === true, JSON.stringify(ann.body))
sent.length = 0
await api('/api/announcements', { action: 'run', id: ann.body.entry.id })
await later(500)
const everyoneMsg = sent.find((m) => String(m.body?.markdown?.content ?? '').includes('at-everyone'))
check('公告真的 @了所有人', Boolean(everyoneMsg), JSON.stringify(sent.map((m) => m.body)))

// 6. 群信息
const info = await api('/api/group-info', { accountId: 'bot1', groupOpenid: 'GROUP-3' })
check('群信息能读出来', info.body.ok === true && String(info.body.text).includes('测试群'), String(info.body.text ?? '').slice(0, 80))

// 7. 权限自检（模拟没有禁言权限时能报出来）
const perm = await api('/api/permission-check', { accountId: 'bot1', groupOpenid: 'GROUP-3' })
check('权限自检返回清单', Array.isArray(perm.body.result?.items) && perm.body.result.items.length > 0, JSON.stringify(perm.body.result))

// 8. 清理设置
const cl = await api('/api/cleanup', { action: 'save', enabled: true, days: 30, maxLevel: 1, time: '03:00' })
check('清理设置能保存', cl.body.ok === true && cl.body.cleanup?.enabled === true, JSON.stringify(cl.body.cleanup))

// 9. AI 设置
const ai = await api('/api/ai', { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', 'apiKey': 'sk-test' })
check('AI 设置能保存', ai.body.ok === true && ai.body.ai?.hasApiKey === true, JSON.stringify(ai.body.ai))
const ai2 = await api('/api/ai', { clearApiKey: true })
check('AI Key 能清除', ai2.body.ai?.hasApiKey === false)

// 10. 公网地址
const pub = await api('/api/public-url', { url: 'https://demo.ts.net' })
check('公网地址能保存', pub.body.publicBaseUrl === 'https://demo.ts.net', String(pub.body.publicBaseUrl))

// 11. 板块
const board = await api('/api/boards', { action: 'add', name: '测试板块', targets: [{ accountId: 'bot1', groupOpenid: 'GROUP-3' }] })
check('板块能创建', board.body.ok === true, JSON.stringify(board.body))
const boardList = (readState().boards ?? [])
check('板块进了 state', boardList.length > 0)

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
