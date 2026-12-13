/**
 * 用户反馈的三个问题回归测试：
 *   1. 签到必须「文字 + 图片在同一条消息里」（不能拆成两条）
 *   2. 撤回只回一条提示（不能既报错又报成功），自己的消息能撤
 *   3. 指令别名都能识别（禁/解/飞/踢/help/全员禁言）
 *
 * 运行：node test/fixes.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-fixes-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

const realFetch = globalThis.fetch
const sentMessages = []
const recalls = []
let recallMode = 'ok'
let ownRecallMode = 'fail'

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
      recalls.push(target.split('/messages/').pop())
      if (ownRecallMode === 'fail') {
        return new Response(JSON.stringify({ code: 40034100, message: 'message_id 不合法' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/files')) {
      return new Response(JSON.stringify({ file_info: 'F1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/messages')) {
      sentMessages.push({ target, body })
      return new Response(JSON.stringify({ id: `MSG-${sentMessages.length}` }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/restrict_chat_setting') || target.includes('/batch_remove_members')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('waifu.pics') || target.includes('waifu.im')) {
    return new Response(JSON.stringify({ url: 'https://img.example.com/a.png' }), { status: 200, headers: { 'content-type': 'application/json' } })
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
    const frame = JSON.parse(payload)
    setTimeout(() => {
      this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ echo: frame.echo, retcode: 0, data: frame.action === 'delete_msg' ? {} : {} }),
      }))
    }, 2)
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
globalThis.WebSocket = FakeSocket

const later = (ms) => new Promise((r) => setTimeout(r, ms))
const { loadConfig, saveConfigPatch, readState, saveState } = await import('../lib/config.js')
saveConfigPatch({
  port: 18990,
  panelToken: 'fixes-test-token-1234',
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
})
const state = readState()
state.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-F', name: '测试群', starEnabled: false, repoUrl: '', pageToken: 'tf', members: ['M1'] }]
state.groupFeatures = { 'bot1:GROUP-F': { checkin: true } }
saveState(state)

const serverModule = await import('../server.js')
await later(400)

// 让 OneBot 消息通道连上（用同一套假 WS）
await later(200)

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

function emit(text, { role = 'member', id = 'E1', mentions = [], refIdx = '' } = {}) {
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: 30 + sentMessages.length, t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id, content: text, group_openid: 'GROUP-F', mentions,
        // 真实事件都带 message_scene.ext 里的 msg_idx=REFIDX_…：引用气泡要用它
        ...(refIdx.length > 0 ? { message_scene: { source: 'default', ext: [`msg_idx=${refIdx}`, 'auth_token=t'] } } : {}),
        author: { member_openid: 'M-USER', member_nickname: '群友', member_role: role } },
    }),
  }))
}

// ── 1. 签到：文字 + 图片必须在同一条消息 ───────────────────────────────
sentMessages.length = 0
emit('签到', { id: 'CK1', refIdx: 'REFIDX_CK1==' })
await later(900)
const checkinMsgs = sentMessages.filter((m) => String(m.body?.markdown?.content ?? '').includes('签到成功'))
check('签到发出了带图片的 Markdown 消息', checkinMsgs.length === 1, JSON.stringify(sentMessages.map((m) => m.body)))
const md = String(checkinMsgs[0]?.body?.markdown?.content ?? '')
// 精选池优先：图走本机 /checkin/ 静态路由（公网地址来拉），不再是外部 waifu 图源
check('签到消息里同时有图片和文字', md.includes('![') && /https?:\/\/[^\s)]+\/checkin\//.test(md) && md.includes('签到成功'), md.slice(0, 160))
check('签到没有拆成两条消息', sentMessages.filter((m) => String(m.body?.content ?? '').includes('签到')).length === 0,
  JSON.stringify(sentMessages.map((m) => m.body?.content)))
check('签到用的是 msg_type=2（Markdown）', checkinMsgs[0]?.body?.msg_type === 2, String(checkinMsgs[0]?.body?.msg_type))
// 引用气泡：message_reference.message_id 必须是事件里的 REFIDX 索引，不是消息 id
check('签到消息带引用（message_reference 用 REFIDX 索引）',
  checkinMsgs[0]?.body?.message_reference?.message_id === 'REFIDX_CK1==',
  JSON.stringify({ id: checkinMsgs[0]?.body?.msg_id, ref: checkinMsgs[0]?.body?.message_reference }))
check('引用索引不会被当成消息 id 填进去', checkinMsgs[0]?.body?.message_reference?.message_id !== 'CK1',
  JSON.stringify(checkinMsgs[0]?.body?.message_reference))

// 同一天重复签到：仍然一条消息、沿用同一张图
sentMessages.length = 0
emit('签到', { id: 'CK2' })
await later(900)
const againMsgs = sentMessages.filter((m) => String(m.body?.markdown?.content ?? '').includes('已经签到过'))
check('重复签到也合成一条消息', againMsgs.length === 1, JSON.stringify(sentMessages.map((m) => m.body)))
const firstImage = (/!\[[^\]]*\]\(([^)]+)\)/.exec(md) || [])[1] ?? ''
const againImage = (/!\[[^\]]*\]\(([^)]+)\)/.exec(String(againMsgs[0]?.body?.markdown?.content ?? '')) || [])[1] ?? ''
check('重复签到沿用同一张图', firstImage.length > 0 && firstImage === againImage, `${firstImage} vs ${againImage}`)
// 精选池静态路由：QQ 平台要靠它拉到图；同时必须挡住目录穿越
if (firstImage) {
  const poolPath = new URL(firstImage).pathname
  const poolRes = await realFetch(`http://127.0.0.1:18990${poolPath}`)
  check('精选池图片能通过 /checkin/ 取到', poolRes.status === 200 && String(poolRes.headers.get('content-type') ?? '').startsWith('image/'),
    `status=${poolRes.status} type=${poolRes.headers.get('content-type')}`)
  const traversalRes = await realFetch('http://127.0.0.1:18990/checkin/..%2F..%2Fconfig.json')
  check('/checkin/ 挡掉目录穿越', traversalRes.status === 404, `status=${traversalRes.status}`)
}

// ── 2. 撤回：只回一条提示 ──────────────────────────────────────────────
sentMessages.length = 0
recalls.length = 0
ownRecallMode = 'ok'
emit('撤回', { role: 'admin', id: 'RC1' })
await later(700)
const recallReplies = sentMessages.map((m) => String(m.body?.content ?? '')).filter((t) => t.includes('撤回'))
check('撤回只回一条提示（不是两条）', recallReplies.length === 1, JSON.stringify(recallReplies))
check('撤回提示不含「失败」（因为成功了）', !recallReplies.some((t) => t.includes('失败')), JSON.stringify(recallReplies))

// 撤回失败时也只回一条，且明确是失败
sentMessages.length = 0
ownRecallMode = 'fail'
emit('撤回', { role: 'admin', id: 'RC2' })
await later(700)
const failReplies = sentMessages.map((m) => String(m.body?.content ?? '')).filter((t) => t.includes('撤回'))
check('撤回失败也只回一条提示', failReplies.length === 1, JSON.stringify(failReplies))
check('撤回失败提示里带原因', failReplies.some((t) => t.includes('失败')), JSON.stringify(failReplies))

// ── 3. 指令别名 ────────────────────────────────────────────────────────
const commands = [
  { text: '禁 <@M1> 30', expect: '禁言', note: '禁 别名' },
  { text: '解 <@M1>', expect: '解除禁言', note: '解 别名' },
  { text: '飞 <@M1>', expect: '移出', note: '飞 别名' },
  { text: '踢 <@M1>', expect: '移出', note: '踢 别名' },
  { text: '禁言 <@M1> 1 小时', expect: '60 分钟', note: '小时单位' },
  { text: '帮助', expect: '可用指令', note: 'help 指令' },
]
for (const item of commands) {
  sentMessages.length = 0
  ownRecallMode = 'ok'
  // 直接构造带 mention 的消息
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: 40 + sentMessages.length, t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: 'C' + Math.random(), content: item.text, group_openid: 'GROUP-F',
        mentions: [{ member_openid: 'M1', is_you: false }, { is_you: true }],
        author: { member_openid: 'ADMIN', member_nickname: '管理', member_role: 'admin' } },
    }),
  }))
  await later(500)
  const replies = sentMessages.map((m) => String(m.body?.content ?? '')).join(' | ')
  check(`指令「${item.note}」能识别`, replies.includes(item.expect), replies || '(无回复)')
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
