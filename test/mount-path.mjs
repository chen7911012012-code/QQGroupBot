/**
 * /qqbot 子路径挂载测试：
 *   1. /qqbot 与 /qqbot/ 都能打开主面板
 *   2. /qqbot/api/* 与 /api/* 行为一致
 *   3. /qqbot/remote、/qqbot/g/<token> 可访问
 *   4. /qqbot/verify/* 路由正确
 *   5. 页面 API 自动带 /qqbot 前缀
 *
 * 运行：node test/mount-path.mjs
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'qqsb-mount-'))
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'
process.env.QQSTARBOT_NO_FUNNEL = '1'

const realFetch = globalThis.fetch
globalThis.fetch = async (url, init = {}) => {
  const target = String(url)
  if (target.startsWith('http://127.0.0.1')) return realFetch(url, init)
  if (target.includes('bots.qq.com')) {
    return new Response(JSON.stringify({ access_token: 'T', expires_in: 7200 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  if (target.endsWith('/gateway')) return new Response(JSON.stringify({ url: 'ws://mock' }), { status: 200, headers: { 'content-type': 'application/json' } })
  if (target.includes('api.sgroup.qq.com')) return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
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
      }, 5)
    }, 5)
  }
  send() {}
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
globalThis.WebSocket = FakeSocket

const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const { saveConfigPatch, readState, saveState, loadConfig } = await import('../lib/config.js')
saveConfigPatch({
  port: 18993,
  panelToken: 'mount-test-token-123456',
  accounts: [
    { id: 'bot1', name: '机器人', appId: '', appSecret: '', enabled: false },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
  publicBaseUrl: 'https://example.ts.net',
  funnelPort: 443,
  funnelPath: '/qqbot',
  funnelAutoRepair: false,
})
const state = readState()
state.groups = [{ id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-MOUNT', name: '挂载测试群', starEnabled: false, repoUrl: '', pageToken: 'mountgroup123', pagePermissions: { say: true, joinApprove: false, settings: false } }]
saveState(state)

const serverModule = await import('../server.js')
await later(600)
const PORT = Number(loadConfig().port)
const TOKEN = 'mount-test-token-123456'

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
async function get(path, expected = 200) {
  const response = await realFetch(`http://127.0.0.1:${PORT}${path}`)
  const text = await response.text()
  return { status: response.status, text }
}

const panel = await get(`/qqbot?token=${TOKEN}`)
check('/qqbot 主面板可打开', panel.status === 200 && panel.text.includes('QQ Star Bot'), String(panel.status))
const panelSlash = await get(`/qqbot/?token=${TOKEN}`)
check('/qqbot/ 主面板可打开', panelSlash.status === 200, String(panelSlash.status))
const root = await get(`/?token=${TOKEN}`)
check('根路径仍然可用', root.status === 200, String(root.status))

const api = await get(`/qqbot/api/state?token=${TOKEN}`)
check('/qqbot/api/state 可用', api.status === 200 && JSON.parse(api.text).version !== undefined, api.text.slice(0, 120))
const apiRoot = await get(`/api/state?token=${TOKEN}`)
check('/api/state 仍然可用', apiRoot.status === 200, String(apiRoot.status))
const noAuth = await get('/qqbot/api/state')
check('/qqbot API 仍然鉴权', noAuth.status === 401, String(noAuth.status))

const remote = await get(`/qqbot/remote?token=${TOKEN}`)
check('/qqbot/remote 可打开', remote.status === 200 && remote.text.includes('远程'), String(remote.status))
const group = await get('/qqbot/g/mountgroup123')
check('/qqbot/g/<token> 可打开', group.status === 200 && group.text.includes('挂载测试群'), String(group.status))
const verify = await get('/qqbot/verify/nonexistent.png')
check('/qqbot/verify 路由正确', verify.status === 404, String(verify.status))

const panelSource = await import('node:fs').then((fs) => fs.readFileSync(new URL('../ui/panel.html', import.meta.url), 'utf8'))
check('面板 API 带子路径前缀', panelSource.includes("if (path.indexOf('/api/') === 0) path = BASE + path"))
check('面板 BASE 识别 /qqbot', panelSource.includes("path.indexOf('/qqbot')"))
const serverSource = await import('node:fs').then((fs) => fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8'))
check('登录后留在当前子路径', serverSource.includes("location.href = location.pathname + '?token='"))

const stateData = JSON.parse(api.text)
check('分群网页地址走公网 /qqbot', stateData.accounts[0].groups[0].pageUrl === 'https://example.ts.net/qqbot/g/mountgroup123', stateData.accounts[0].groups[0].pageUrl)

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
serverModule.server.close()
await later(200)
rmSync(home, { recursive: true, force: true })
process.exit(failures === 0 ? 0 : 1)
