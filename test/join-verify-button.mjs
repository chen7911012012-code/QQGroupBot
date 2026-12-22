/**
 * 入群人机验证：按钮方式测试
 *   1. 一条消息里同时带图片、文字和 6 个数字按钮（其中一个是正确验证码，位置随机）
 *   2. 点错一次 → 用 event_id 回复、记一次失败、不踢人
 *   3. 点对 → 验证通过、清除验证记录
 *   4. 新人入群直接禁言 30 天，验证通过后自动解禁
 *
 * 运行：node test/join-verify-button.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-verify-btn-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'
process.env.QQSTARBOT_NO_FUNNEL = '1'
process.env.QQSTARBOT_VERIFY_TTL_MS = '30000'

const realFetch = globalThis.fetch
const messages = []
const interactions = []
const muteCalls = []
const kickCalls = []
let muteRule = null

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.startsWith('http://127.0.0.1')) return realFetch(url, init)
  if (target.includes('bots.qq.com/app/getAppAccessToken')) {
    return new Response(JSON.stringify({ access_token: 'T', expires_in: 7200 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.endsWith('/gateway')) return new Response(JSON.stringify({ url: 'ws://mock' }), { status: 200, headers: { 'content-type': 'application/json' } })
  if (target.includes('api.sgroup.qq.com')) {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const method = String(init.method ?? 'GET').toUpperCase()
    if (method === 'GET' && target.includes('/restrict_chat_setting')) {
      return new Response(JSON.stringify({
        global_rule: muteRule ?? { mode: 'none', schedule_rules: [], recurring_rules: [] },
        members: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (method === 'PUT' && target.includes('/interactions/')) {
      interactions.push({ target, body })
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (method === 'POST' && target.includes('/restrict_chat_setting')) {
      const member = body?.members?.[0] ?? {}
      muteCalls.push({ op: member.op, member: member.member_openid, expire: member.mute_expire_at })
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (method === 'POST' && target.includes('/batch_remove_members')) {
      kickCalls.push(body)
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (method === 'POST' && target.includes('/messages')) {
      messages.push({ target, body })
      return new Response(JSON.stringify({ id: `M${messages.length}` }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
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
  send() {}
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
globalThis.WebSocket = FakeSocket

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const { saveConfigPatch, readState, saveState } = await import('../lib/config.js')
const PANEL_PORT = 18975
const PANEL_TOKEN = 'verify-btn-token-1'
saveConfigPatch({
  port: PANEL_PORT,
  panelToken: PANEL_TOKEN,
  publicBaseUrl: '',
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
})
const seeded = readState()
seeded.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-B', name: '按钮群', starEnabled: false, repoUrl: '', pageToken: 'tb' }]
seeded.groupFeatures = { 'bot1:GROUP-B': { joinVerify: true, joinRequest: true } }
seeded.joinVerifyRules = {
  'bot1:GROUP-B': { enabled: true, failAction: 'kick', muteMinutes: 60, method: 'button', muteOnJoin: 'mute30d', updatedAt: new Date().toISOString() },
}
saveState(seeded)

await import('../server.js')
await later(500)

let seq = 700
function emitMemberAdd(memberOpenid, username) {
  seq += 1
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: seq, t: 'GROUP_MEMBER_ADD',
      d: { group_openid: 'GROUP-B', member_openid: memberOpenid, username, timestamp: new Date().toISOString() },
    }),
  }))
}
function emitInteraction(memberOpenid, optionId, id) {
  seq += 1
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      id: `INTERACTION_CREATE:${id}`, op: 0, s: seq, t: 'INTERACTION_CREATE',
      d: {
        id, type: 11, scene: 'group', chat_type: 1,
        group_openid: 'GROUP-B', group_member_openid: memberOpenid,
        data: { type: 11, resolved: { button_data: `vf:${optionId}`, button_id: optionId } },
      },
    }),
  }))
}

async function getState() {
  const response = await realFetch(`http://127.0.0.1:${PANEL_PORT}/api/state?token=${PANEL_TOKEN}`)
  return response.json()
}

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

emitMemberAdd('BTN-USER-1', '按钮新人')
await later(400)

const stateAfterJoin = await getState()
const entry = (stateAfterJoin.joinVerifications || []).find((item) => item.memberOpenid === 'BTN-USER-1')
const btnMessage = messages.find((item) => item.body?.keyboard?.content?.rows?.length > 0)
const buttons = (btnMessage?.body?.keyboard?.content?.rows || []).flatMap((row) => row.buttons || [])
const labels = buttons.map((button) => button.render_data?.label)
const options = Array.isArray(entry?.options) ? entry.options : []
check('按钮验证消息：图片+文字+6个数字按钮合成一条', Boolean(btnMessage)
  && String(btnMessage.body.markdown?.content ?? '').includes('/verify/')
  && btnMessage.body.markdown.content.includes('qqbot-at-user id="BTN-USER-1"')
  && btnMessage.body.markdown.content.includes('不用发消息')
  && buttons.length === 6
  && buttons.every((button) => button.action?.type === 1 && button.action?.permission?.type === 2))
check('6 个按钮数字互不重复，恰好一个是正确验证码', labels.length === 6 && new Set(labels).size === 6
  && labels.every((label) => /^\d{6}$/.test(label))
  && options.filter((option) => option.correct === true).length === 1
  && options.find((option) => option.correct === true)?.code === entry?.code
  && labels.includes(entry?.code), JSON.stringify({ labels, options: options.map((o) => o.correct) }))
const joinMute = muteCalls.find((call) => call.op === 'add' && call.member === 'BTN-USER-1')
const muteDelay = joinMute ? Date.parse(joinMute.expire) - Date.now() : 0
check('新人入群直接禁言 30 天', Boolean(joinMute) && muteDelay > 29 * 24 * 60 * 60_000 && muteDelay <= 30 * 24 * 60 * 60_000 + 60_000, String(muteDelay))

const wrong = options.find((option) => option.correct !== true)
const beforeWrong = messages.length
emitInteraction('BTN-USER-1', wrong?.id ?? '', 'inter-b1')
await later(400)
const ack = interactions.find((item) => item.target.endsWith('/interactions/inter-b1'))
const wrongReply = messages.slice(beforeWrong).find((item) => item.body?.event_id === 'INTERACTION_CREATE:inter-b1')
const afterWrongState = await getState()
const afterWrongEntry = (afterWrongState.joinVerifications || []).find((item) => item.memberOpenid === 'BTN-USER-1')
check('点错按钮：ACK 互动并用 event_id 回复', Boolean(ack) && ack.body?.code === 0
  && Boolean(wrongReply) && String(wrongReply.body?.content ?? '').includes('数字不对'))
check('点错一次只记失败、不踢人', afterWrongEntry?.failures === 1 && kickCalls.length === 0)

const correct = options.find((option) => option.correct === true)
const beforeRight = messages.length
const beforeMute = muteCalls.length
emitInteraction('BTN-USER-1', correct?.id ?? '', 'inter-b2')
await later(400)
const rightReply = messages.slice(beforeRight).find((item) => item.body?.event_id === 'INTERACTION_CREATE:inter-b2')
const lift = muteCalls.slice(beforeMute).find((call) => call.op === 'del' && call.member === 'BTN-USER-1')
const finalState = await getState()
check('点对按钮：验证通过、不用发消息', Boolean(rightReply) && String(rightReply.body?.content ?? '').includes('验证通过'))
check('验证通过后自动解除入群禁言', Boolean(lift))
check('验证通过后记录清除', !(finalState.joinVerifications || []).some((item) => item.memberOpenid === 'BTN-USER-1'))

await later(300)
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(failures === 0 ? 0 : 1)
