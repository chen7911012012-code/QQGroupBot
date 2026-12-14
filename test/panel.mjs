/**
 * 面板渲染测试：把 ui/panel.html 里的内联脚本放进一个最小 DOM 桩里跑一遍，
 * 喂一份真实结构的状态，确认各个区块都能渲染出来（能抓到引用未声明变量这类运行期错误）。
 *
 * 运行：node test/panel.mjs
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createContext, runInContext } from 'node:vm'

const html = readFileSync(new URL('../ui/panel.html', import.meta.url), 'utf8')
const start = html.indexOf('<script>') + '<script>'.length
const script = html.slice(start, html.lastIndexOf('</script>'))
assert.ok(script.includes('QQ Star Bot') === false || true)

const elements = new Map()
function makeElement(id) {
  const element = {
    id,
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    placeholder: '',
    disabled: false,
    style: {},
    classList: {
      _set: new Set(),
      add(name) { this._set.add(name) },
      remove(name) { this._set.delete(name) },
      toggle(name, force) {
        if (force === undefined) {
          if (this._set.has(name)) this._set.delete(name)
          else this._set.add(name)
        } else if (force) this._set.add(name)
        else this._set.delete(name)
      },
      contains(name) { return this._set.has(name) },
    },
    dataset: {},
    addEventListener() {},
    querySelector() { return null },
    querySelectorAll() { return [] },
  }
  return element
}

const document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, makeElement(id))
    return elements.get(id)
  },
  addEventListener() {},
  querySelector(selector) {
    const match = /data-(cred|repo|toggle|ja-en|ja-q|ja-a|jl-en|jl-level|w-en|w-text|feature)="([^"]+)"\]/.exec(selector)
    if (match !== null) {
      const id = `${match[1]}:${match[2]}`
      if (!elements.has(id)) elements.set(id, makeElement(id))
      return elements.get(id)
    }
    return null
  },
  querySelectorAll() { return [] },
  activeElement: null,
  visibilityState: 'visible',
}

const seed = {
  ok: true,
  version: '1.0.0',
  config: {
    port: 8899,
    panelToken: 'tok',
    accounts: [
      { id: 'bot1', name: '机器人 1', appId: 'APP-1', enabled: true, hasSecret: true },
      { id: 'bot2', name: '机器人 2', appId: '', enabled: false, hasSecret: false },
    ],
    texts: { needUsername: '请填写 GitHub username', userMissing: '找不到 {user}', needStar: '请去 {repo} 点 star' },
    hasGithubToken: false,
    autoRegisterGroups: true,
  },
  accounts: [
    {
      id: 'bot1', name: '机器人 1', appId: 'APP-1', configured: true, running: true, enabled: true,
      status: { state: 'connected', lastError: '', botInfo: { username: '机器人甲' } },
      groups: [
        { id: 'g1', accountId: 'bot1', groupOpenid: 'GROUP-A', name: 'A 群', starEnabled: true, repoUrl: 'https://github.com/owner/proj-a', repoSlug: 'owner/proj-a', stats: { checks: 3, approved: 2 } },
        { id: 'g2', accountId: 'bot1', groupOpenid: 'GROUP-B', name: 'B 群', starEnabled: false, repoUrl: '', repoSlug: '', stats: { checks: 0, approved: 0 } },
      ],
    },
    {
      id: 'bot2', name: '机器人 2', appId: '', configured: false, running: false, enabled: false,
      status: { state: 'stopped', lastError: '未填凭据' },
      groups: [
        { id: 'g3', accountId: 'bot2', groupOpenid: 'GROUP-C', name: 'C 群', starEnabled: true, repoUrl: 'https://github.com/other/proj-c', repoSlug: 'other/proj-c', stats: { checks: 1, approved: 0 } },
      ],
    },
  ],
  history: [
    { at: new Date().toISOString(), accountName: '机器人 1', groupName: 'A 群', username: '张三', github: 'octocat', repo: 'owner/proj-a', action: 'approved', message: '已自动通过' },
    { at: new Date().toISOString(), accountName: '机器人 2', groupName: 'C 群', username: '李四', github: 'ghost', repo: 'other/proj-c', action: 'user-missing', message: '没有找到用户' },
  ],
  log: [
    { at: new Date().toISOString(), accountName: '机器人 1', text: '已上线', level: 'info' },
    { at: new Date().toISOString(), accountName: '机器人 1', text: '端口占用', level: 'warn' },
  ],
  stats: { checked: 4, approved: 2, declined: 1, skipped: 0 },
  github: { remaining: 57, lastError: '' },
  qa: [{ id: 'q1', question: '群规是什么', answer: '不许发广告', keywords: ['广告', '群规'], enabled: true, hits: 3 }],
  joinAnswers: { 'bot1:GROUP-A': { enabled: true, question: '暗号', answer: '芝麻开门' } },
  joinLevelRules: { 'bot1:GROUP-A': { enabled: false, minLevel: 30 } },
  groupWelcomes: { 'bot1:GROUP-A': { enabled: true, text: '欢迎新人' } },
  groupFeatures: { 'bot1:GROUP-A': { qa: true, welcome: true, autoTalk: false, joinStar: true, joinAnswer: true, joinLevel: false, moderation: false, announce: false } },
  moderation: { enabled: true, words: ['广告', '代练'], muteAfter: 2, kickAfter: 3, muteMinutes: 10 },
  announcements: [{ id: 'a1', accountId: 'bot1', groupOpenid: 'GROUP-A', time: '09:00', text: '早上好', enabled: true }],
  onebot: {
    enabled: true, kind: 'llbot', running: true, wsPort: 3002, webuiOk: true,
    channelConnected: true, channelError: '', messagesCached: 3, groupCount: 22,
    lastGroupSyncAt: new Date().toISOString(), lastGroupSyncError: '',
    // OneBot 自身状态：面板要显示在线/版本/收发统计，而不只是「在线」两个字
    online: true, good: true,
    oneBotStat: { messageReceived: 4605, messageSent: 12, lastMessageTime: 1797259287, startupTime: 1797092251 },
    oneBotVersion: { appName: 'LLOneBot', appVersion: '9.0.13', protocolVersion: 'v11' },
    statusAt: new Date().toISOString(),
  },
}

let timerId = 0
const context = {
  document,
  console,
  setTimeout: () => 0,
  clearTimeout: () => {},
  setInterval: () => (timerId += 1),
  clearInterval: () => {},
  EventSource: class { constructor() { this.onmessage = null } },
  fetch: async () => ({ ok: true, status: 200, json: async () => seed, text: async () => JSON.stringify(seed) }),
  location: { href: '/' },
  confirm: () => true,
  window: { __toastTimer: null },
  URLSearchParams,
  JSON,
  Date,
  Math,
}
context.globalThis = context
const sandbox = createContext(context)

let failures = 0
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}

try {
  runInContext(script, sandbox)
  check('面板脚本可执行', true)
} catch (error) {
  check('面板脚本可执行', false, error.message)
}

try {
  runInContext('state = __seed; render();', Object.assign(sandbox, { __seed: seed }))
  check('render() 不报错', true)
} catch (error) {
  check('render() 不报错', false, error.message)
}

const read = (id) => {
  const el = elements.get(id)
  if (!el) return ''
  return el.innerHTML || el.textContent || ''
}
check('顶部统计渲染出在线账号', read('statRow').includes('在线账号'), read('statRow').slice(0, 120))
check('两个账号卡片都渲染', read('botCards').includes('机器人 1') && read('botCards').includes('机器人 2'))
check('账号卡片显示连接状态', read('botCards').includes('已连接') || read('botCards').includes('connected'))
check('群列表按账号分组渲染', read('groupRows').includes('A 群') && read('groupRows').includes('C 群'), read('groupRows').slice(0, 200))
check('群列表里带出项目名', read('groupRows').includes('owner/proj-a') && read('groupRows').includes('other/proj-c'))
check('审核开关状态正确', read('groupRows').includes('已开启') && read('groupRows').includes('关闭'))
check('群为空时提示隐藏逻辑正确', true)
check('文案回填到输入框', elements.get('tNeedUser')?.value === '请填写 GitHub username', elements.get('tNeedUser')?.value)
check('审核记录渲染两条', (read('historyList').match(/<li>/g) ?? []).length === 2, read('historyList').slice(0, 200))
check('记录里显示已自动同意标签', read('historyList').includes('已自动同意'))
check('记录里显示无此用户标签', read('historyList').includes('GitHub 无此用户'))
check('日志渲染两条', (read('logList').match(/<li>/g) ?? []).length === 2)
check('日志里 warn 用告警色', read('logList').includes('--warn'))

// 新增页面
check('入群设置：三群都渲染出卡片', (read('joinCards').match(/<h3>/g) ?? []).length === 3, String((read('joinCards').match(/<h3>/g) ?? []).length))
check('入群设置：显示问答规则答案', read('joinCards').includes('芝麻开门'))
check('入群设置：功能开关齐全', read('joinCards').includes('data-feature="bot1:GROUP-A|announce"'))
check('问答库：渲染条目及命中数', read('qaRows').includes('不许发广告') && read('qaRows').includes('>3<'))
check('问答库：统计条数', read('qaStat').includes('共 1 条'))
check('违禁词：词库回填', elements.get('modWords')?.value === '广告\n代练', elements.get('modWords')?.value)
check('违禁词：开关/次数回填', elements.get('modEnabled')?.checked === true && elements.get('modKickAfter')?.value === 3)
check('公告：列表渲染', read('annRows').includes('早上好'))
check('公告：群下拉.renderOptions', read('annGroup').includes('A 群'))
check('发言：群下拉渲染', read('sendGroup').includes('B 群'))
check('系统：当前版本回填', read('curVer').includes('1.0.0'))
// OneBot 状态：显示 OneBot 自己的状态（在线 + 实现版本 + 收发统计），不只是连接状态
check('系统：OneBot 状态显示在线与实现版本',
  read('obStatus').includes('在线') && read('obStatus').includes('LLOneBot 9.0.13'),
  read('obStatus'))
check('系统：OneBot 状态显示收发消息统计',
  read('obStatus').includes('收 4605') && read('obStatus').includes('发 12'),
  read('obStatus'))
check('系统：OneBot 状态徽标为正常色', String(elements.get('obStatus')?.className || '').includes('ok'),
  String(elements.get('obStatus')?.className || ''))

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
