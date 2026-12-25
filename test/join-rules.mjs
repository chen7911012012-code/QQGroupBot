/**
 * 入群规则测试（按用户要求的组合规则）：
 *
 *   1. 普通群友提问，问答库也回答（不需要管理员）
 *   2. 触发方式 keyword 时，闲聊里带关键词不误触发
 *   3. 触发方式 at 时，不 @ 不回答
 *   4. 只开问答：答对 → 直接同意
 *   5. 只开问答：答错 → 不管（不拒绝、不回复）
 *   6. 问答 + 等级都开：答对但等级没到 → 不管
 *   7. 问答 + 等级都开：答对且等级到位 → 自动同意
 *   8. 等级 + star 都开（问答也开）：不管 —— 不拒绝、不查 star，只按「入群申请通知」开关发通知
 *
 * 运行：node test/join-rules.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-rules-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

const realFetch = globalThis.fetch
const approved = []
const sentTexts = []
const sentBodies = []
const githubCalls = []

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
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    if (target.includes('/approval_join_request/')) {
      approved.push({ target, op: body?.op })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target.includes('/messages')) {
      sentTexts.push(String(body?.content ?? body?.markdown?.content ?? ''))
      sentBodies.push(body ?? {})
      return new Response(JSON.stringify({ id: 'M1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('api.github.com')) {
    // github 一律查不到用户：用来证明「没去查 star」
    githubCalls.push(target)
    return new Response('{}', { status: 404 })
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

const later = (ms) => new Promise((r) => setTimeout(r, ms))
const { saveConfigPatch, readState, saveState } = await import('../lib/config.js')
const PANEL_PORT = 18970
const PANEL_TOKEN = 'rules-test-token-12345'
saveConfigPatch({
  port: PANEL_PORT,
  panelToken: PANEL_TOKEN,
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
  qaTriggerMode: 'both',
})
const seeded = readState()
seeded.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-R', name: '规则群', starEnabled: false, repoUrl: 'https://github.com/owner/proj', pageToken: 'tr' }]
seeded.qa = [{ id: 'qa1', question: '群规是什么', answer: '不许发广告', keywords: ['群规'], enabled: true, hits: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]
seeded.groupFeatures = { 'bot1:GROUP-R': { qa: true, joinAnswer: true } }
// 第一段只开问答（等级、star 都关）
seeded.joinAnswers = { 'bot1:GROUP-R': { enabled: true, question: '暗号是什么', answer: '芝麻开门' } }
seeded.joinLevelRules = {}
saveState(seeded)

const serverModule = await import('../server.js')
await later(400)

// 配置改动统一走面板接口，改的是服务端内存里那份状态
async function api(pathname, body) {
  const response = await realFetch(`http://127.0.0.1:${PANEL_PORT}${pathname}?token=${PANEL_TOKEN}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return response.json()
}
const setLevel = async (enabled, minLevel) => {
  await api('/api/group-rule', {
    action: 'level', accountId: 'bot1', groupOpenid: 'GROUP-R', enabled, minLevel,
    joinLevel: { enabled, minLevel },
  })
  await later(150)
}
const setStar = async (enabled) => {
  await api('/api/group', {
    action: 'save', accountId: 'bot1', groupOpenid: 'GROUP-R',
    starEnabled: enabled, repoUrl: 'https://github.com/owner/proj',
  })
  await later(150)
}

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

function emitMessage(text, { mentions = [], role = 'member' } = {}) {
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: 20 + sentTexts.length, t: 'GROUP_AT_MESSAGE_CREATE',
      d: { id: 'E' + Date.now(), content: text, group_openid: 'GROUP-R', mentions,
        author: { member_openid: 'MEMBER-Y', member_nickname: '普通群友', member_role: role } },
    }),
  }))
}

let seq = 300
function emitJoin({ memberOpenid, username, qqLevel = 0, answer = '芝麻开门' }) {
  seq += 1
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: seq, t: 'GROUP_JOIN_REQUEST',
      d: {
        group_openid: 'GROUP-R',
        member_openid: memberOpenid,
        join_request_id: `JR-${memberOpenid}`,
        username,
        qq_level: qqLevel,
        verify_info: { review_qa_list: [{ question: '暗号是什么', answer }] },
      },
    }),
  }))
}

// 1. 普通群友提问，问答库回答
sentTexts.length = 0
emitMessage('群规是什么')
await later(500)
check('普通群友提问问答库也回答（不需要管理员）', sentTexts.some((t) => t.includes('不许发广告')), JSON.stringify(sentTexts))

// 2. keyword 模式：闲聊带关键词不误触发
saveConfigPatch({ qaTriggerMode: 'keyword' })
sentTexts.length = 0
emitMessage('我刚看了下群规是什么来着，忘了')
await later(500)
check('keyword 模式闲聊不误触发', !sentTexts.some((t) => t.includes('不许发广告')), JSON.stringify(sentTexts))
sentTexts.length = 0
emitMessage('群规')
await later(500)
check('keyword 模式整句命中会回答', sentTexts.some((t) => t.includes('不许发广告')), JSON.stringify(sentTexts))

// 3. at 模式：不 @ 不回答
saveConfigPatch({ qaTriggerMode: 'at' })
sentTexts.length = 0
emitMessage('群规是什么')
await later(500)
check('at 模式不 @ 不回答', !sentTexts.some((t) => t.includes('不许发广告')), JSON.stringify(sentTexts))
sentTexts.length = 0
emitMessage('群规是什么', { mentions: [{ is_you: true }] })
await later(500)
check('at 模式 @ 机器人会回答', sentTexts.some((t) => t.includes('不许发广告')), JSON.stringify(sentTexts))
saveConfigPatch({ qaTriggerMode: 'both' })

// ── 第一段：只开问答（等级、star 都关）──────────────────────────────
// 4. 答对 → 直接同意
approved.length = 0
emitJoin({ memberOpenid: 'J-OK', username: '答对的', answer: '芝麻开门' })
await later(700)
check('只开问答：答对直接同意', approved.some((a) => a.target.includes('/J-OK') && a.op === 'approve'), JSON.stringify(approved))

// 5. 答错 → 不管（不拒绝、不回复）
approved.length = 0
sentTexts.length = 0
emitJoin({ memberOpenid: 'J-BAD', username: '答错的', answer: '开门' })
await later(700)
check('只开问答：答错不拒绝、不回复（转人工）',
  !approved.some((a) => a.target.includes('/J-BAD')) && !sentTexts.some((t) => t.includes('没答对')),
  JSON.stringify({ approved, sentTexts }))

// ── 第二段：问答 + 等级都开 ─────────────────────────────────────────
await setLevel(true, 30)
// 6. 答对但等级没到 → 不管
approved.length = 0
sentTexts.length = 0
emitJoin({ memberOpenid: 'J-LOW', username: '小号', qqLevel: 5, answer: '芝麻开门' })
await later(700)
check('问答+等级：答案对但等级没到 → 不自动同意、也不拒绝',
  !approved.some((a) => a.target.includes('/J-LOW')) && !sentTexts.some((t) => t.includes('等级不足')),
  JSON.stringify({ approved, sentTexts }))

// 7. 答对且等级到位 → 自动同意
approved.length = 0
emitJoin({ memberOpenid: 'J-HIGH', username: '高等级', qqLevel: 45, answer: '芝麻开门' })
await later(700)
check('问答+等级：等级到位且答案对 → 自动同意', approved.some((a) => a.target.includes('/J-HIGH') && a.op === 'approve'), JSON.stringify(approved))

// 7.1 等级到位但答案错 → 不管（等级审核要求答案也对）
approved.length = 0
emitJoin({ memberOpenid: 'J-HIGHBAD', username: '高等级答错', qqLevel: 45, answer: '乱填' })
await later(700)
check('问答+等级：等级够但答案错 → 不自动同意', !approved.some((a) => a.target.includes('/J-HIGHBAD')), JSON.stringify(approved))

// ── 第三段：等级 + star 都开 → 不管，只按通知开关发通知 ──────────────
await setStar(true)
const starState = readState()
const starGroup = starState.groups.find((item) => item.groupOpenid === 'GROUP-R')
check('（前置）star 审核已开着', starGroup?.starEnabled === true, JSON.stringify({ starEnabled: starGroup?.starEnabled }))

approved.length = 0
sentTexts.length = 0
githubCalls.length = 0
emitJoin({ memberOpenid: 'J-BOTH', username: '双开的人', qqLevel: 45, answer: '芝麻开门' })
await later(900)
check('等级+star 同开：不自动同意、也不拒绝',
  !approved.some((a) => a.target.includes('/J-BOTH')), JSON.stringify(approved))
check('等级+star 同开：不去查 GitHub star', githubCalls.length === 0, JSON.stringify(githubCalls))
check('等级+star 同开：群里收到入群申请通知（按通知开关）',
  sentTexts.some((t) => t.includes('新入群申请')), JSON.stringify(sentTexts))
const afterBoth = readState()
check('等级+star 同开：申请留在待处理列表',
  (afterBoth.pendingJoins ?? []).some((p) => p.memberOpenid === 'J-BOTH'),
  JSON.stringify((afterBoth.pendingJoins ?? []).map((p) => p.memberOpenid)))

// 8. 审核记录
const finalState = readState()
check('申请留下审核记录', (finalState.history ?? []).some((h) => String(h.memberOpenid ?? '').includes('J-')),
  JSON.stringify((finalState.history ?? []).map((h) => h.memberOpenid)))
check('自动通过的申请会从待处理列表移除', !(finalState.pendingJoins ?? []).some((p) => p.memberOpenid === 'J-OK'),
  JSON.stringify((finalState.pendingJoins ?? []).map((p) => p.memberOpenid)))

// ── 多人申请保留 + 「入群待处理」重发按钮通知 + 只同意最新一条 ──
approved.length = 0
sentTexts.length = 0
sentBodies.length = 0
emitJoin({ memberOpenid: 'J-KEEP1', username: '保留一', answer: '芝麻开门' })
await later(120)
emitJoin({ memberOpenid: 'J-KEEP2', username: '保留二', answer: '芝麻开门' })
await later(900)
const keepPending = readState().pendingJoins ?? []
check('多人申请入群时旧申请不再被删除',
  keepPending.some((p) => p.memberOpenid === 'J-KEEP1') && keepPending.some((p) => p.memberOpenid === 'J-KEEP2'),
  JSON.stringify(keepPending.map((p) => p.memberOpenid)))
sentTexts.length = 0
sentBodies.length = 0
emitMessage('入群待处理', { role: 'admin' })
await later(900)
const pendingNotices = sentBodies.filter((body) => String(body?.markdown?.content ?? body?.content ?? '').includes('新入群申请'))
check('「入群待处理」重发全部未处理申请通知（每条带按钮）',
  pendingNotices.length >= 2
  && pendingNotices.every((body) => (body?.keyboard?.content?.rows || []).length > 0)
  && sentTexts.some((text) => text.includes('已重新发送')),
  JSON.stringify({ notices: pendingNotices.length, texts: sentTexts.map((t) => t.slice(0, 60)) }))
approved.length = 0
emitMessage('同意', { role: 'admin' })
await later(900)
check('不带参数的「同意」只处理最新一条申请',
  approved.length === 1 && approved[0].target.includes('/J-KEEP2') && approved[0].op === 'approve',
  JSON.stringify(approved))
check('旧申请仍然保留，等待管理员处理',
  (readState().pendingJoins ?? []).some((p) => p.memberOpenid === 'J-KEEP1'))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
