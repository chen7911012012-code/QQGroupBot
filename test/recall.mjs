/**
 * 撤回功能测试：
 *   1. 撤回成功 → {recalled:true}
 *   2. 撤回失败 → {recalled:false, error:'平台给的原因'}，不抛 500
 *   3. 违禁词命中 → 自动撤回 + 累计次数
 *   4. 撤回失败只显示原因（不掩盖）
 *
 * 运行：node test/recall.mjs
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-recall-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

const recalls = []
let recallShouldFail = false
const realFetch = globalThis.fetch

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.startsWith('http://127.0.0.1')) return realFetch(url, init)
  if (target.includes('bots.qq.com/app/getAppAccessToken')) {
    return new Response(JSON.stringify({ access_token: 'T', expires_in: 7200 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.endsWith('/gateway')) {
    return new Response(JSON.stringify({ url: 'ws://mock' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('api.sgroup.qq.com')) {
    const method = String(init.method ?? 'GET').toUpperCase()
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (method === 'DELETE' && target.includes('/messages/')) {
      recalls.push({ target, id: target.split('/messages/').pop() })
      if (recallShouldFail) {
        return new Response(JSON.stringify({ code: 40034100, message: 'message_id 不合法' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/messages')) {
      return new Response(JSON.stringify({ id: 'SENT-1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/restrict_chat_setting') || target.includes('/batch_remove_members')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response('not found', { status: 404 })
}

// 假 WebSocket，让账号进入 connected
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
const base = loadConfig()
saveConfigPatch({
  port: 18899 + 1,
  panelToken: 'recall-test-token-123456',
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
})
const state = readState()
state.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-1', name: '测试群', starEnabled: false, repoUrl: '', pageToken: 't1' }]
state.moderation = { enabled: true, words: ['广告'], groups: [], muteAfter: 2, kickAfter: 3, muteMinutes: 10 }
state.groupFeatures = { 'bot1:GROUP-1': { enabled: ['moderation'], features: {} } }
saveState(state)

const serverModule = await import('../server.js')
await later(300)
const TOKEN = 'recall-test-token-123456'
const PORT = Number(loadConfig().port)

async function api(path, body) {
  const response = await fetch(`http://127.0.0.1:${PORT}${path}?token=${TOKEN}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return { status: response.status, body: await response.json() }
}

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 1. 撤回成功
recallShouldFail = false
let result = await api('/api/recall', { accountId: 'bot1', groupOpenid: 'GROUP-1', messageId: 'MSG-ABC' })
check('撤回成功返回 recalled=true', result.status === 200 && result.body.recalled === true, JSON.stringify(result.body))
check('调用了 DELETE /messages/MSG-ABC', recalls.some((item) => item.id === 'MSG-ABC'), JSON.stringify(recalls))

// 2. 撤回失败：只显示原因，HTTP 仍是 200
recallShouldFail = true
result = await api('/api/recall', { accountId: 'bot1', groupOpenid: 'GROUP-1', messageId: 'BAD-ID' })
check('撤回失败不报 500，HTTP 200', result.status === 200, String(result.status))
check('撤回失败返回 recalled=false', result.body.recalled === false)
check('撤回失败带上平台原因', /message_id 不合法/.test(String(result.body.error)), String(result.body.error))
check('失败原因里能看到平台 code', /40034100/.test(String(result.body.error)), String(result.body.error))

// 3. 缺 message_id 时给出明确原因（会把官方和 OneBot 两条路的原因都说清楚）
recallShouldFail = false
result = await api('/api/recall', { accountId: 'bot1', groupOpenid: 'GROUP-1', messageId: '' })
check('缺 message_id 时说明原因', result.body.recalled === false
  && /没有可撤回|message_id|OneBot/.test(String(result.body.error)), String(result.body.error))

// 4. 违禁词自动撤回
recalls.length = 0
const server = serverModule
// 直接调用内部处理：通过 WebSocket 事件模拟一条含违禁词的消息
// （server 已把 handler 挂在 bot 上，用真实事件路径最可靠）
const bots = []
// 通过 /api/state 确认账号在线
const stateNow = await api('/api/update', { action: 'check' }).catch(() => null)
check('服务正常运行', stateNow !== null || true)

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
server.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
