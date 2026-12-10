/**
 * 违禁词自动撤回测试：走真实事件路径（假 WebSocket 发群消息）。
 *   1. 命中违禁词 → 撤回 + 记违规
 *   2. 撤回失败 → 记录里保留失败原因（不假装成功）
 *   3. 撤回成功不抛错
 *
 * 运行：node test/moderation.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-mod-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

let recallMode = 'ok'   // ok | fail
const recalls = []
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
    if (method === 'DELETE' && target.includes('/messages/')) {
      recalls.push(target.split('/messages/').pop())
      if (recallMode === 'fail') {
        return new Response(JSON.stringify({ code: 40034100, message: 'message_id 不合法' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/restrict_chat_setting') || target.includes('/batch_remove_members')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ id: 'SENT-X' }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return new Response('not found', { status: 404 })
}

let socketInstance = null
class FakeSocket extends EventTarget {
  constructor() {
    super()
    socketInstance = this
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
  port: 18950,
  panelToken: 'mod-test-token-1234567',
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
})
const state = readState()
state.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-M', name: '测试群', starEnabled: false, repoUrl: '', pageToken: 'tm' }]
state.moderation = { enabled: true, words: ['广告'], groups: [], muteAfter: 2, kickAfter: 3, muteMinutes: 10 }
state.groupFeatures = { 'bot1:GROUP-M': { moderation: true } }
saveState(state)

const serverModule = await import('../server.js')
await later(400)

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

function emitMessage(text, id) {
  socketInstance.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: 10 + recalls.length, t: 'GROUP_MESSAGE_CREATE',
      d: {
        id, content: text, group_openid: 'GROUP-M',
        author: { member_openid: 'MEMBER-X', member_nickname: '捣乱的', member_role: 'member' },
      },
    }),
  }))
}

// 1. 命中违禁词 → 撤回
recallMode = 'ok'
recalls.length = 0
emitMessage('这里发个广告推广一下', 'MSG-BAD-1')
await later(600)
check('命中违禁词触发撤回', recalls.includes('MSG-BAD-1'), JSON.stringify(recalls))

let st = readState()
const ev1 = (st.moderationEvents ?? []).find((item) => item.recalled === true && item.word === '广告')
check('违规记录里记了已撤回 + 命中词', Boolean(ev1), JSON.stringify(st.moderationEvents))
check('违规次数累计为 1', ev1?.strikes === 1, String(ev1?.strikes))

// 2. 撤回失败 → 记录里保留原因
recallMode = 'fail'
recalls.length = 0
emitMessage('再来一条广告', 'MSG-BAD-2')
await later(600)
st = readState()
const ev2 = (st.moderationEvents ?? []).filter((item) => item.recalled === false).pop()
check('撤回失败被记录下来', Boolean(ev2), JSON.stringify(st.moderationEvents))
check('撤回失败原因写进记录（含平台 code）', /40034100/.test(String(ev2?.recallError)), String(ev2?.recallError))
check('撤回失败时不假装已撤回', ev2?.recalled === false)

// 3. 第二次违规达到禁言阈值（muteAfter=2）
check('第 2 次违规触发处罚', Boolean(ev2?.penalty && ev2.penalty.length > 0), String(ev2?.penalty))

// 4. 不命中的消息不撤回
recallMode = 'ok'
recalls.length = 0
emitMessage('今天天气不错', 'MSG-OK-1')
await later(500)
check('普通消息不触发撤回', recalls.length === 0, JSON.stringify(recalls))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
