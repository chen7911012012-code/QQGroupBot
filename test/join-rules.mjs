/**
 * 入群规则与问答触发测试（验证 B1/B3/B4 修好了）：
 *   1. 普通群友提问，问答库也回答（不需要管理员）
 *   2. 触发方式 keyword 时，闲聊里带关键词不误触发
 *   3. 触发方式 at 时，不 @ 不回答
 *   4. 入群问答答对 → 直接同意（不再要求 star）
 *   5. 入群问答答错 → 拒绝并提示
 *   6. QQ 等级低于门槛 → 拒绝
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
      sentTexts.push(String(body?.content ?? ''))
      return new Response(JSON.stringify({ id: 'M1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('api.github.com')) {
    // 故意让 GitHub 查不到用户，用来证明「问答答对就不需要 star」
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
const { loadConfig, saveConfigPatch, readState, saveState } = await import('../lib/config.js')
saveConfigPatch({
  port: 18970,
  panelToken: 'rules-test-token-12345',
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
  qaTriggerMode: 'both',
})
const state = readState()
state.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-R', name: '规则群', starEnabled: false, repoUrl: '', pageToken: 'tr' }]
state.qa = [{ id: 'qa1', question: '群规是什么', answer: '不许发广告', keywords: ['群规'], enabled: true, hits: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }]
// 问答开启；star 审核也开着（用来证明答对就不查 star）
state.groupFeatures = { 'bot1:GROUP-R': { qa: true, joinAnswer: true, joinLevel: true } }
state.joinAnswers = { 'bot1:GROUP-R': { enabled: true, question: '暗号是什么', answer: '芝麻开门' } }
state.joinLevelRules = { 'bot1:GROUP-R': { enabled: true, minLevel: 30 } }
saveState(state)
// star 审核开启（配上项目）
saveState((() => {
  const s = readState()
  s.groups[0].starEnabled = true
  s.groups[0].repoUrl = 'https://github.com/owner/proj'
  return s
})())

const serverModule = await import('../server.js')
await later(400)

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

// 1. 普通群友提问，问答库回答（B1 修复）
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
// 整句命中仍然回答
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

// 4. 入群问答答对 → 直接同意（GitHub 查不到也不影响）
saveConfigPatch({ qaTriggerMode: 'both' })
approved.length = 0
socket.dispatchEvent(new MessageEvent('message', {
  data: JSON.stringify({ op: 0, s: 99, t: 'GROUP_JOIN_REQUEST',
    d: { group_openid: 'GROUP-R', member_openid: 'J-OK', join_request_id: 'JR-OK', username: '答对的',
      verify_info: { review_qa_list: [{ question: '暗号是什么', answer: '芝麻开门' }] } } }),
}))
await later(600)
check('入群问答答对直接同意（不查 GitHub）', approved.some((a) => a.target.includes('/J-OK') && a.op === 'approve'), JSON.stringify(approved))

// 5. 入群问答答错 → 拒绝
approved.length = 0
sentTexts.length = 0
socket.dispatchEvent(new MessageEvent('message', {
  data: JSON.stringify({ op: 0, s: 100, t: 'GROUP_JOIN_REQUEST',
    d: { group_openid: 'GROUP-R', member_openid: 'J-BAD', join_request_id: 'JR-BAD', username: '答错的',
      verify_info: { review_qa_list: [{ question: '暗号是什么', answer: '开门' }] } } }),
}))
await later(600)
check('入群问答答错被拒绝', !approved.some((a) => a.target.includes('/J-BAD')) && sentTexts.some((t) => t.includes('没答对')), JSON.stringify({ approved, sentTexts }))

// 6. QQ 等级低 → 拒绝
approved.length = 0
sentTexts.length = 0
socket.dispatchEvent(new MessageEvent('message', {
  data: JSON.stringify({ op: 0, s: 101, t: 'GROUP_JOIN_REQUEST',
    d: { group_openid: 'GROUP-R', member_openid: 'J-LOW', join_request_id: 'JR-LOW', username: '小号',
      qq_level: 5, verify_info: { review_qa_list: [{ question: '暗号是什么', answer: '芝麻开门' }] } } }),
}))
await later(600)
check('QQ 等级低于门槛被拒绝', !approved.some((a) => a.target.includes('/J-LOW')) && sentTexts.some((t) => t.includes('等级不足')), JSON.stringify({ approved, sentTexts }))

// 7. 每条申请都会被审一遍，并留下记录
const st = readState()
check('申请留下审核记录', (st.history ?? []).some((h) => String(h.memberOpenid ?? '').includes('J-')), JSON.stringify((st.history ?? []).map((h) => h.memberOpenid)))
check('自动通过的申请会从待处理列表移除', !(st.pendingJoins ?? []).some((p) => p.memberOpenid === 'J-OK'),
  JSON.stringify((st.pendingJoins ?? []).map((p) => p.memberOpenid)))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
