/**
 * 入群人机验证超时测试：
 *   1. 2 分钟内没完成验证 → 必须真的禁言（不是只把记录删掉）
 *   2. 禁言失败时要把原因写进日志，并在群里提示管理员手动处理
 *   3. 禁言接口对 op=add 报错时用 op=update 重试（该成员已有禁言记录）
 *   4. 回复正确验证码 → 通过、不禁言
 *
 * 运行：node test/join-verify.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-verify-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'
process.env.QQSTARBOT_NO_FUNNEL = '1'
// 把有效期压到 600ms，测试不用真等两分钟
process.env.QQSTARBOT_VERIFY_TTL_MS = '600'

const realFetch = globalThis.fetch
const muteCalls = []
const kickCalls = []
const sentTexts = []
const recalls = []
/** 让禁言接口按场景失败 */
let muteAddFails = false
let muteAllFails = false
/** 群级禁言规则（GET restrict_chat_setting 的 global_rule） */
let muteRule = null
let muteQueries = 0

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
      muteQueries += 1
      return new Response(JSON.stringify({
        global_rule: muteRule ?? { mode: 'none', schedule_rules: [], recurring_rules: [] },
        members: [],
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (method === 'DELETE' && /\/messages\//.test(target)) {
      recalls.push({ target })
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/restrict_chat_setting')) {
      const member = body?.members?.[0] ?? {}
      muteCalls.push({ op: member.op, member: member.member_openid, expire: member.mute_expire_at })
      if (muteAllFails === true) {
        return new Response(JSON.stringify({ code: 40034105, message: '操作失败，成员状态异常' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      if (muteAddFails === true && member.op === 'add') {
        return new Response(JSON.stringify({ code: 40034106, message: '成员已在禁言中' }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/batch_remove_members')) {
      kickCalls.push(body)
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/messages')) {
      sentTexts.push(String(body?.content ?? body?.markdown?.content ?? ''))
      return new Response(JSON.stringify({ id: `M${sentTexts.length}` }), { status: 200, headers: { 'content-type': 'application/json' } })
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
const PANEL_PORT = 18974
const PANEL_TOKEN = 'verify-test-token-1'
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
seeded.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-V', name: '验证群', starEnabled: false, repoUrl: '', pageToken: 'tv' }]
seeded.groupFeatures = { 'bot1:GROUP-V': { joinVerify: true, joinRequest: true } }
seeded.joinVerifyRules = { 'bot1:GROUP-V': { enabled: true, failAction: 'mute', muteMinutes: 30, updatedAt: new Date().toISOString() } }
saveState(seeded)

await import('../server.js')
await later(400)

let seq = 500
function emitMemberAdd(memberOpenid, username) {
  seq += 1
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: seq, t: 'GROUP_MEMBER_ADD',
      d: { group_openid: 'GROUP-V', member_openid: memberOpenid, username, timestamp: new Date().toISOString() },
    }),
  }))
}
function emitMessage(memberOpenid, content) {
  seq += 1
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: seq, t: 'GROUP_MESSAGE_CREATE',
      d: {
        id: `EV-${memberOpenid}-${seq}`, content, group_openid: 'GROUP-V',
        mentions: [{ bot: true, is_you: true }],
        author: { member_openid: memberOpenid, member_nickname: memberOpenid, member_role: 'member' },
      },
    }),
  }))
}

async function getState() {
  const response = await realFetch(`http://127.0.0.1:${PANEL_PORT}/api/state?token=${PANEL_TOKEN}`)
  return response.json()
}
function verifyLogs(state, keyword) {
  return (state.log || []).filter((entry) => entry.kind === 'join-verify' && String(entry.text || '').includes(keyword))
}

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

// 1. 超时不回验证码 → 必须真的禁言
muteCalls.length = 0
sentTexts.length = 0
emitMemberAdd('V-TIMEOUT', '超时的人')
await later(1500)
const timeoutLog = verifyLogs(await getState(), '超时的人')
check('超时后真的调用禁言接口', muteCalls.some((call) => call.member === 'V-TIMEOUT' && call.op === 'add'),
  JSON.stringify(muteCalls))
check('禁言时长按群设置（30 分钟）',
  muteCalls.some((call) => call.member === 'V-TIMEOUT' && String(call.expire || '').length > 0),
  JSON.stringify(muteCalls))
check('超时日志写明已禁言', timeoutLog.some((entry) => /已禁言 30 分钟/.test(String(entry.text))),
  JSON.stringify(timeoutLog.map((entry) => entry.text)))
check('超时不算踢人', !kickCalls.some((call) => JSON.stringify(call).includes('V-TIMEOUT')), JSON.stringify(kickCalls))
check('群里提示超时已禁言', sentTexts.some((text) => text.includes('未在 2 分钟内完成验证') && text.includes('已禁言')),
  JSON.stringify(sentTexts.slice(-3)))

// 2. 禁言接口对 op=add 报错 → 用 op=update 重试
muteAddFails = true
muteCalls.length = 0
emitMemberAdd('V-RETRY', '重复禁言')
await later(1500)
check('禁言 add 失败时用 update 重试',
  muteCalls.some((call) => call.member === 'V-RETRY' && call.op === 'add')
  && muteCalls.some((call) => call.member === 'V-RETRY' && call.op === 'update'),
  JSON.stringify(muteCalls))
check('update 重试成功后日志写已禁言',
  verifyLogs(await getState(), '重复禁言').some((entry) => /已禁言 30 分钟/.test(String(entry.text))),
  JSON.stringify(verifyLogs(await getState(), '重复禁言').map((entry) => entry.text)))
muteAddFails = false

// 3. 禁言彻底失败 → 日志带原因，群里提示管理员手动处理
muteAllFails = true
muteCalls.length = 0
sentTexts.length = 0
emitMemberAdd('V-FAIL', '禁言失败')
await later(1500)
const failLog = verifyLogs(await getState(), '禁言失败')
check('禁言彻底失败时日志带失败原因',
  failLog.some((entry) => /禁言 30 分钟失败/.test(String(entry.text)) && String(entry.text).includes('成员状态异常')),
  JSON.stringify(failLog.map((entry) => entry.text)))
check('禁言彻底失败时群里提示手动处理',
  sentTexts.some((text) => text.includes('没有执行成功') && text.includes('请管理员手动处理')),
  JSON.stringify(sentTexts.slice(-3)))
muteAllFails = false

// 4. 回错的数字只记一次失败，不立刻禁言
muteCalls.length = 0
sentTexts.length = 0
emitMemberAdd('V-PASS', '答对的人')
await later(300)
emitMessage('V-PASS', '123')
await later(200)
check('回错的数字只记失败、不禁言', !muteCalls.some((call) => call.member === 'V-PASS'),
  JSON.stringify(muteCalls))
check('回错后提示还能错几次', sentTexts.some((text) => text.includes('验证失败，你还剩一次机会')),
  JSON.stringify(sentTexts.slice(-3)))

// 5. 群里全员禁言期间入群：先不验证、不建倒计时；禁言结束后第一条消息触发验证（5 分钟）
muteRule = { mode: 'always', schedule_rules: [], recurring_rules: [] }
muteCalls.length = 0
sentTexts.length = 0
recalls.length = 0
emitMemberAdd('V-MUTED', '禁言时进群')
await later(1200)
check('禁言期间入群：发提示、不发验证码', sentTexts.some((text) => text.includes('检测到禁言')),
  JSON.stringify(sentTexts))
check('禁言期间入群：不建倒计时、不会超时禁言', !muteCalls.some((call) => call.member === 'V-MUTED'), JSON.stringify(muteCalls))
check('禁言期间入群：日志写明验证延后',
  verifyLogs(await getState(), 'V-MUTED').some((entry) => String(entry.text).includes('已延后'))
  || verifyLogs(await getState(), '禁言时进群').some((entry) => String(entry.text).includes('已延后')),
  JSON.stringify(verifyLogs(await getState(), '禁言').map((entry) => entry.text)))

// 禁言仍在进行时发言：只提示还在禁言中，不开始验证
sentTexts.length = 0
emitMessage('V-MUTED', '我来了')
await later(200)
check('禁言仍在时发言：提示还在禁言中', sentTexts.some((text) => text.includes('仍在禁言中')),
  JSON.stringify(sentTexts.slice(-2)))
check('禁言仍在时发言：不发验证码、不处罚', !muteCalls.some((call) => call.member === 'V-MUTED')
  && !sentTexts.some((text) => text.includes('5 分钟内')), JSON.stringify({ muteCalls, sentTexts }))

// 禁言结束：第一条消息撤回并开始 5 分钟验证
muteRule = null
sentTexts.length = 0
recalls.length = 0
emitMessage('V-MUTED', '禁言结束了')
await later(200)
check('禁言结束后第一条消息立即撤回', recalls.some((item) => item.target.includes('/messages/EV-V-MUTED')),
  JSON.stringify(recalls).slice(0, 200))
check('禁言结束后第一条消息 @ 对方开始 5 分钟验证',
  sentTexts.some((text) => text.includes('5 分钟') && text.includes('V-MUTED')),
  JSON.stringify(sentTexts.slice(-3)))
check('禁言结束后触发验证时不算处罚', !muteCalls.some((call) => call.member === 'V-MUTED'),
  JSON.stringify(muteCalls))

// 6. 定时禁言（官方真实返回 mode=schedule + recurring_rules）：时段内延后、时段外正常立即验证
const pad = (n) => String(n).padStart(2, '0')
const clock = (ms) => `${pad(new Date(ms).getHours())}:${pad(new Date(ms).getMinutes())}`
muteRule = {
  mode: 'schedule', schedule_rules: [],
  recurring_rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], start_time: clock(Date.now() - 5 * 60_000), end_time: clock(Date.now() + 5 * 60_000), enabled: true }],
}
sentTexts.length = 0
emitMemberAdd('V-SCHEDULE-IN', '定时时段内')
await later(300)
check('定时禁言命中时段：延后验证', sentTexts.some((text) => text.includes('检测到禁言'))
  && !sentTexts.some((text) => text.includes('5 位验证码') || text.includes('6 位验证码')),
  JSON.stringify(sentTexts))
muteRule = {
  mode: 'schedule', schedule_rules: [],
  recurring_rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], start_time: clock(Date.now() + 30 * 60_000), end_time: clock(Date.now() + 60 * 60_000), enabled: true }],
}
sentTexts.length = 0
emitMemberAdd('V-SCHEDULE-OUT', '定时时段外')
await later(300)
check('定时禁言时段外：正常立即验证', sentTexts.some((text) => text.includes('6 位验证码') && text.includes('V-SCHEDULE-OUT')),
  JSON.stringify(sentTexts))
muteRule = {
  mode: 'schedule', schedule_rules: [],
  recurring_rules: [{ weekdays: [1, 2, 3, 4, 5, 6, 7], start_time: '00:00', end_time: '23:59', enabled: false }],
  task: 'disabled-rule', task_disabled: true,
}
// 规则全部禁用时：mode=schedule 但没有任何生效规则 → 按未禁言
muteRule.recurring_rules[0].enabled = false
sentTexts.length = 0
emitMemberAdd('V-SCHEDULE-OFF', '规则禁用')
await later(300)
check('定时规则全部禁用：不算禁言', muteQueries > 0 && sentTexts.some((text) => text.includes('6 位验证码') && text.includes('V-SCHEDULE-OFF'))
  && !sentTexts.some((text) => text.includes('检测到禁言')), JSON.stringify(sentTexts))
muteRule = null

// 7. 机器人被移出群：后台不再显示该群，但登记记录保留
socket.dispatchEvent(new MessageEvent('message', {
  data: JSON.stringify({ op: 0, s: ++seq, t: 'GROUP_DEL_ROBOT', d: { group_openid: 'GROUP-V' } }),
}))
await later(300)
const hiddenState = await getState()
check('机器人被移出群：后台群列表不再显示该群',
  !(hiddenState.accounts.find((a) => a.id === 'bot1')?.groups || []).some((g) => g.groupOpenid === 'GROUP-V'),
  JSON.stringify((hiddenState.accounts || []).map((a) => (a.groups || []).map((g) => g.groupOpenid))))
const hiddenRaw = readState()
check('机器人被移出群：state 保留登记（分群链接不丢）',
  hiddenRaw.groups.some((g) => g.groupOpenid === 'GROUP-V' && g.notMember === true),
  JSON.stringify(hiddenRaw.groups.map((g) => ({ id: g.groupOpenid, notMember: g.notMember }))))
socket.dispatchEvent(new MessageEvent('message', {
  data: JSON.stringify({ op: 0, s: ++seq, t: 'GROUP_ADD_ROBOT', d: { group_openid: 'GROUP-V', group_name: '验证群' } }),
}))
await later(300)
const shownState = await getState()
check('重新进群：后台恢复显示该群',
  (shownState.accounts.find((a) => a.id === 'bot1')?.groups || []).some((g) => g.groupOpenid === 'GROUP-V'),
  JSON.stringify((shownState.accounts || []).map((a) => (a.groups || []).map((g) => g.groupOpenid))))

await later(600)
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
process.exit(failures === 0 ? 0 : 1)
