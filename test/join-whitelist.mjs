/**
 * 名单链接自动同意入群测试（独立应用 qqstarbot）：
 *   1. 名单里的 QQ 号 → 直接同意入群
 *   2. 名单外的 QQ 号 → 什么都不做（不拒绝、不发提示），照旧转人工
 *   3. 链接里的 QQ 号更新后，下一次申请立刻按新名单判断
 *   4. 链接挂掉时沿用上一次的名单
 *   5. 关掉开关后不再自动同意
 *   6. 名单没命中时，原来的问答 / 等级规则照常工作
 *
 * 运行：node test/join-whitelist.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-wl-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'

const realFetch = globalThis.fetch
const approved = []
const sentTexts = []
const whitelistFetches = []
let whitelistText = '111111111\n222222222'
let whitelistBroken = false

globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.startsWith('http://127.0.0.1')) return realFetch(url, init)
  // 名单链接：内容可变，模拟「链接里的 QQ 号随时更新」
  if (target.startsWith('https://list.example.com/')) {
    whitelistFetches.push(target)
    if (whitelistBroken) return new Response('boom', { status: 500 })
    return new Response(whitelistText, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }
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
      return new Response(JSON.stringify({ id: 'M1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.includes('api.github.com')) return new Response('{}', { status: 404 })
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
const PANEL_PORT = 18972
const PANEL_TOKEN = 'whitelist-test-token-1'
saveConfigPatch({
  port: PANEL_PORT,
  panelToken: PANEL_TOKEN,
  accounts: [
    { id: 'bot1', name: '机器人', appId: 'APP', appSecret: 'SEC', enabled: true },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
})
const seeded = readState()
seeded.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-W', name: '名单群', starEnabled: false, repoUrl: '', pageToken: 'tw' }]
seeded.groupFeatures = { 'bot1:GROUP-W': { joinRequest: true } }
seeded.joinWhitelistRules = {}
seeded.joinAnswers = {}
seeded.joinLevelRules = {}
saveState(seeded)

const serverModule = await import('../server.js')
await later(400)

// 所有配置改动都走面板接口，保证改的是服务端内存里的那份状态
async function api(pathname, body) {
  const response = await realFetch(`http://127.0.0.1:${PANEL_PORT}${pathname}?token=${PANEL_TOKEN}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  return response.json()
}
async function getState() {
  const response = await realFetch(`http://127.0.0.1:${PANEL_PORT}/api/state?token=${PANEL_TOKEN}`)
  return response.json()
}
const setWhitelist = (enabled, url, outside) => api('/api/join-whitelist', {
  action: 'save', accountId: 'bot1', groupOpenid: 'GROUP-W', enabled, url, ...(outside ? { outside } : {}),
})
const setAnswer = (enabled, answer) => api('/api/group-rule', {
  action: 'save', accountId: 'bot1', groupOpenid: 'GROUP-W',
  joinAnswer: { enabled, question: '暗号', answer },
})

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

let seq = 200
function emitJoin({ memberOpenid, username, qq = '', verifyQa = [] }) {
  seq += 1
  socket.dispatchEvent(new MessageEvent('message', {
    data: JSON.stringify({
      op: 0, s: seq, t: 'GROUP_JOIN_REQUEST',
      d: {
        group_openid: 'GROUP-W',
        member_openid: memberOpenid,
        join_request_id: `JR-${memberOpenid}`,
        username,
        requester_uin: qq,
        verify_info: { review_qa_list: verifyQa },
      },
    }),
  }))
}

// 1. 名单里的 QQ 号 → 自动同意
await setWhitelist(true, 'https://list.example.com/qq.txt')
await later(300)
const fetchesAfterSave = whitelistFetches.length
await later(2200)
approved.length = 0
emitJoin({ memberOpenid: 'WL-IN', username: '名单内', qq: '111111111' })
await later(900)
check('名单里的 QQ 号自动同意入群', approved.some((a) => a.target.includes('/WL-IN') && a.op === 'approve'), JSON.stringify(approved))
check('保存设置时就会先拉一次名单', fetchesAfterSave > 0, `${fetchesAfterSave} 次`)
check('每次入群申请都会重新拉最新名单', whitelistFetches.length > fetchesAfterSave,
  `${fetchesAfterSave} → ${whitelistFetches.length}`)

// 2. 名单外的 QQ 号 → 不自动同意、也不拒绝（转人工）
approved.length = 0
sentTexts.length = 0
emitJoin({ memberOpenid: 'WL-OUT', username: '名单外', qq: '999999999' })
await later(900)
check('名单外的申请不自动同意', !approved.some((a) => a.target.includes('/WL-OUT')), JSON.stringify(approved))
check('名单外的申请不被自动拒绝', !approved.some((a) => a.target.includes('/WL-OUT') && a.op === 'reject'), JSON.stringify(approved))
check('名单外的申请不在群里提示（不索要 GitHub 用户名）',
  !sentTexts.some((t) => /github|username|star/i.test(String(t))), JSON.stringify(sentTexts))
const outSnapshot = await getState()
check('名单外的申请留在待处理列表（转人工）',
  JSON.stringify(outSnapshot).includes('WL-OUT'), JSON.stringify(Object.keys(outSnapshot)).slice(0, 200))

// 3. 链接更新（名单里加人）→ 下一次申请立刻按新名单判断
await later(2200)
whitelistText = '111111111\n333333333'
approved.length = 0
emitJoin({ memberOpenid: 'WL-NEW', username: '新加的', qq: '333333333' })
await later(900)
check('链接里新增的 QQ 号立刻生效', approved.some((a) => a.target.includes('/WL-NEW') && a.op === 'approve'), JSON.stringify(approved))

// 4. 链接挂掉 → 沿用上一次的名单
await later(2200)
whitelistBroken = true
approved.length = 0
emitJoin({ memberOpenid: 'WL-BROKEN', username: '链接挂了', qq: '111111111' })
await later(900)
check('链接挂掉时沿用上一次的名单', approved.some((a) => a.target.includes('/WL-BROKEN') && a.op === 'approve'), JSON.stringify(approved))
whitelistBroken = false

// 5. 关掉开关 → 不再自动同意
await setWhitelist(false, 'https://list.example.com/qq.txt')
approved.length = 0
emitJoin({ memberOpenid: 'WL-OFF', username: '开关关了', qq: '111111111' })
await later(900)
check('关掉开关后不再自动同意', !approved.some((a) => a.target.includes('/WL-OFF')), JSON.stringify(approved))

// 6. 名单外即使问答答对也不放行（名单是硬门槛）
await setWhitelist(true, 'https://list.example.com/qq.txt')
await setAnswer(true, '开门')
await later(300)
approved.length = 0
emitJoin({ memberOpenid: 'WL-QA', username: '名单外但答对', qq: '888888888', verifyQa: [{ question: '暗号', answer: '开门' }] })
await later(900)
check('名单外即使答对也不自动同意（名单是硬门槛，转人工）',
  !approved.some((a) => a.target.includes('/WL-QA')), JSON.stringify(approved))

// 7. 名单内 + 问答都通过 → 才自动同意（全部通过才批）
approved.length = 0
emitJoin({ memberOpenid: 'WL-ALL-OK', username: '名单内答对', qq: '111111111', verifyQa: [{ question: '暗号', answer: '开门' }] })
await later(900)
check('名单内且问答也对 → 自动同意（全部通过才批）',
  approved.some((a) => a.target.includes('/WL-ALL-OK') && a.op === 'approve'), JSON.stringify(approved))

// 7.1 名单内但问答答错 → 不自动同意（也必须全部通过）
approved.length = 0
emitJoin({ memberOpenid: 'WL-HALF', username: '名单内答错', qq: '111111111', verifyQa: [{ question: '暗号', answer: '乱填的' }] })
await later(900)
check('名单内但问答答错 → 不自动同意（全部通过才批）',
  !approved.some((a) => a.target.includes('/WL-HALF')), JSON.stringify(approved))

// 7.2 名单外 + 设置为「自动拒绝」→ 自动拒绝
await setWhitelist(true, 'https://list.example.com/qq.txt', 'reject')
await later(2200)
whitelistText = '111111111'
await later(100)
approved.length = 0
emitJoin({ memberOpenid: 'WL-REJECT', username: '名单外被拒', qq: '999999999' })
await later(900)
check('名单外且设置为「自动拒绝」→ 自动拒绝',
  approved.some((a) => a.target.includes('/WL-REJECT') && (a.op === 'decline' || a.op === 'reject')), JSON.stringify(approved))
await setWhitelist(true, 'https://list.example.com/qq.txt', 'ignore')
await setAnswer(false, '开门')

const finalSnapshot = await getState()
const finalAudit = finalSnapshot.joinWhitelist?.last ?? null
check('最近一次名单核对结果已记录', String(finalAudit?.result ?? '').length > 0, JSON.stringify(finalAudit))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
