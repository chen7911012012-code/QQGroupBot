/**
 * QQ Star Bot —— 本机服务。
 *
 * 一个进程同时跑多个 QQ 官方机器人账号（默认两个槽位），每个账号各自连接、
 * 各自的群各自配置 GitHub 项目；入群申请按「GitHub 用户是否存在 + 是否 star 了
 * 本群配置的项目」决定自动同意或提示。
 *
 * 面板：http://127.0.0.1:<port>/?token=<panelToken>
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getConfig, loadConfig, readState, saveState, saveConfigPatch, newToken,
  groupKey, defaultGroupFeatures, normalizeGroupFeatures, normalizeModeration,
  normalizeQaEntry, GROUP_FEATURE_KEYS,
} from './lib/config.js'
import { BotAccount, EVENTS, extractAtMemberOpenids, parseGroupMessageText } from './lib/bot.js'
import { JoinAuditor, renderTemplate } from './lib/audit.js'
import { parseRepo, extractUsername } from './lib/github.js'
import { createUpdater } from './lib/update.js'
import { OneBotManager } from './lib/onebot.js'
import { createCode, renderCodeImage } from './lib/verify-image.js'

const APP_DIR = dirname(fileURLToPath(import.meta.url))
const VERSION = (() => {
  try { return String(JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8')).version || '1.0.0') } catch { return '1.0.0' }
})()

const logger = {
  info: (msg) => console.log(`${new Date().toISOString()} ${msg}`),
  warn: (msg) => console.warn(`${new Date().toISOString()} WARN ${msg}`),
  error: (msg) => console.error(`${new Date().toISOString()} ERROR ${msg}`),
}

let state = readState()
let saveTimer = null
function persist() {
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveState(state)
  }, 400)
}
function persistNow() {
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = null
  saveState(state)
}

// ── 账号管理 ────────────────────────────────────────────────────────────────
const bots = new Map()

function createBots() {
  const config = getConfig()
  for (const profile of config.accounts) {
    if (bots.has(profile.id)) continue
    const bot = new BotAccount(profile, { logger })
    bot.addEventListener(EVENTS.joinRequest, (event) => {
      void auditor.handle(event.detail).catch((error) => {
        logger.warn(`处理入群申请失败：${error instanceof Error ? error.message : String(error)}`)
      })
    })
    bot.addEventListener(EVENTS.state, () => broadcast())
    bot.addEventListener(EVENTS.log, (event) => {
      state.log.push({ at: event.detail.at, accountId: event.detail.accountId, accountName: event.detail.accountName, account: event.detail.accountName, text: event.detail.text, level: event.detail.ok === false ? 'error' : 'info' })
      if (state.log.length > 300) state.log = state.log.slice(-300)
      persist()
      broadcast()
    })
    bot.addEventListener('groupAdded', (event) => {
      const { accountId, groupOpenid, groupName } = event.detail
      if (groupOpenid.length === 0) return
      const existing = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      if (existing === null) {
        state.groups.push({
          id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          accountId,
          groupOpenid,
          name: groupName.slice(0, 60),
          starEnabled: false,
          repoUrl: '',
          pageToken: newToken(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        logger.info(`[${profile.name}] 新群登记：${groupName || groupOpenid}`)
        persistNow()
        broadcast()
      }
    })
    attachBotListeners(bot)
    bots.set(profile.id, bot)
  }
}

const auditor = new JoinAuditor({
  config: () => getConfig(),
  getState: () => state,
  saveState: (next) => { state = next; persist() },
  botManager: { get: (id) => bots.get(id) ?? null, list: () => [...bots.values()] },
  logger,
})

const updater = createUpdater({
  version: VERSION,
  logger,
  getToken: () => getConfig().githubToken,
})

// OneBot 自动适配：掉线自动检测并重启（仅应用程序）
const onebot = new OneBotManager({
  getConfig: () => getConfig(),
  logger,
})
onebot.setConfigSaver((patch) => saveConfigPatch(patch))
onebot.start()

// ── QA 关键词匹配（本地，无外部 LLM） ──────────────────────────────────────
function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}
function bigrams(text) {
  const set = new Set()
  if (text.length <= 1) {
    if (text.length === 1) set.add(text)
    return set
  }
  for (let index = 0; index < text.length - 1; index += 1) set.add(text.slice(index, index + 2))
  return set
}
function diceSimilarity(left, right) {
  const a = bigrams(left)
  const b = bigrams(right)
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const gram of a) if (b.has(gram)) intersection += 1
  return (2 * intersection) / (a.size + b.size)
}
function matchQa(question, { loose = false } = {}) {
  const query = normalizeText(question)
  if (query.length === 0) return null
  let best = null
  for (const entry of state.qa) {
    if (entry.enabled === false) continue
    const target = normalizeText(entry.question)
    if (target.length === 0) continue
    const keywords = entry.keywords.map(normalizeText).filter(Boolean)
    let score = 0
    if (target === query) score = 1
    // 整句就是一个关键词（严格模式也认，方便「群规」「价格」这种单问）
    else if (keywords.some((keyword) => keyword === query)) score = 0.98
    else if (loose && keywords.length > 0 && keywords.every((keyword) => query.includes(keyword))) score = 0.95
    else if (loose && target.length >= 2 && (query.includes(target) || target.includes(query))) score = 0.85
    else if (loose) score = diceSimilarity(query, target)
    if (best === null || score > best.score) best = { entry, score }
  }
  if (best === null || best.score < 0.45) return null
  return best
}

// ── 群功能开关：合并到 state.groupFeatures[accountId:groupOpenid] ──────────
function getGroupFeatures(accountId, groupOpenid) {
  const key = groupKey(accountId, groupOpenid)
  const stored = state.groupFeatures[key]
  const features = normalizeGroupFeatures(stored)
  const group = findGroup(state, accountId, groupOpenid)
  // 老配置：star 审核沿用 state.groups[].starEnabled
  if (group?.starEnabled === true) features.joinStar = true
  return features
}
function setGroupFeatures(accountId, groupOpenid, patch) {
  const key = groupKey(accountId, groupOpenid)
  const features = getGroupFeatures(accountId, groupOpenid)
  if (patch !== null && typeof patch === 'object') {
    for (const name of GROUP_FEATURE_KEYS) {
      if (patch[name] === undefined) continue
      features[name] = patch[name] === true
    }
    if (Array.isArray(patch.enabled)) {
      const enabled = new Set(patch.enabled.map((item) => String(item ?? '')))
      for (const name of GROUP_FEATURE_KEYS) features[name] = enabled.has(name)
    }
  }
  state.groupFeatures[key] = features
  const group = findGroup(state, accountId, groupOpenid)
  if (group !== undefined && group !== null) {
    // 保存时同步 star 审核（向下兼容）
    if (features.joinStar === true && parseRepo(group.repoUrl) !== null) group.starEnabled = true
    else if (features.joinStar === false) group.starEnabled = false
  }
  persist()
  return features
}
function enableFeature(accountId, groupOpenid, name) {
  const features = getGroupFeatures(accountId, groupOpenid)
  if (features[name] === true) return
  features[name] = true
  state.groupFeatures[groupKey(accountId, groupOpenid)] = features
  persist()
}
function isFeatureOn(accountId, groupOpenid, name) {
  return getGroupFeatures(accountId, groupOpenid)[name] === true
}
function featuresRules() {
  const rules = {}
  for (const group of state.groups) {
    const key = `${group.accountId}|${group.groupOpenid}`
    const features = getGroupFeatures(group.accountId, group.groupOpenid)
    rules[key] = { enabled: GROUP_FEATURE_KEYS.filter((name) => features[name]) }
  }
  return rules
}

// ── 自动化事件处理 ─────────────────────────────────────────────────────────
function logEntry(entry) {
  state.log.push({ at: new Date().toISOString(), ...entry })
  if (state.log.length > 300) state.log = state.log.slice(-300)
  persist()
  broadcast()
}
async function safeSend(bot, groupOpenid, text, kind) {
  try {
    const result = await bot.sendGroupText(groupOpenid, text)
    rememberSentMessage(bot.id, groupOpenid, result)
    logEntry({ accountId: bot.id, accountName: bot.name, groupOpenid, text, level: 'info', kind })
    return true
  } catch (error) {
    logEntry({
      accountId: bot.id, accountName: bot.name, groupOpenid, text, level: 'error', kind,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}
async function handleMemberAdd({ accountId, data }) {
  const groupOpenid = String(data?.group_openid ?? '')
  const memberOpenid = String(data?.member_openid ?? '')
  if (groupOpenid.length === 0) return
  const bot = bots.get(accountId)
  if (bot === null) return
  const memberName = String(data?.username ?? data?.member_nickname ?? memberOpenid)

  // 入群人机验证：开启的群先把人拦住，验证通过才算真正进群
  if (memberOpenid.length > 0) {
    const verifying = await handleJoinVerify({
      accountId, bot, groupOpenid, memberOpenid, memberName,
    })
    if (verifying) return
  }

  if (isFeatureOn(accountId, groupOpenid, 'welcome')) {
    const rule = state.groupWelcomes[groupKey(accountId, groupOpenid)]
    const text = String(rule?.text ?? '').trim()
    if (rule?.enabled === true && text.length > 0) {
      const rendered = renderTemplate(text, {
        user: String(data?.username ?? memberOpenid),
        member: String(data?.username ?? memberOpenid),
        group: findGroup(state, accountId, groupOpenid)?.name ?? groupOpenid,
        account: bot.name,
      })
      await safeSend(bot, groupOpenid, rendered, 'welcome')
    }
  }
  persist()
  broadcast()
}
// ── 功能完整性自检 ─────────────────────────────────────────────────────
/**
 * 逐项检查功能是否真的可用（不只是接口存在）。
 * 每项给出：name / ok / detail / level(必需/可选) / 怎么修。
 */
async function selfCheck() {
  const items = []
  const add = (name, ok, detail, level = 'required', fix = '') => {
    items.push({ name, ok: ok === true, detail: String(detail ?? ''), level, fix: String(fix ?? '') })
  }
  const config = getConfig()
  const connected = [...bots.values()].filter((bot) => bot.status.state === 'connected')
  const configured = config.accounts.filter((a) => a.appId.length > 0 && a.appSecret.length > 0)

  // 1. 基础
  add('HTTP 服务', true, `端口 ${config.port}，面板可访问`)
  add('机器人账号已配置', configured.length > 0, configured.length > 0
    ? `${configured.length} 个账号填了 AppID/AppSecret`
    : '还没有填写任何账号的 AppID/AppSecret', 'required', '在「机器人账号」里填 AppID + AppSecret')
  add('机器人账号在线', connected.length > 0, connected.length > 0
    ? `${connected.map((b) => `${b.name}(${b.status.botInfo?.username ?? '已连接'})`).join('、')}`
    : '没有账号连上 QQ 网关', 'required', '检查 AppSecret 是否正确、网络是否可达 openapi')

  // 2. 入群审核
  const starGroups = state.groups.filter((g) => g.starEnabled === true && parseRepo(g.repoUrl) !== null)
  add('GitHub star 审核已配置', starGroups.length > 0, starGroups.length > 0
    ? `${starGroups.length} 个群已开启并填了项目`
    : '没有群开启 star 审核', 'optional', '在「群与项目」里填 GitHub 项目链接并勾选启用')
  const ghToken = String(config.githubToken ?? '').length > 0
  add('GitHub 接口', true, ghToken ? '已配置 token（额度较高）' : '未配置 token（未鉴权 60 次/小时）', 'optional', '填 token 可提高额度')

  // 3. 群功能
  add('问答库', Array.isArray(state.qa) && state.qa.length > 0, `${Array.isArray(state.qa) ? state.qa.length : 0} 条问答`, 'optional', '在「问答库」里添加')
  add('违禁词', state.moderation?.enabled === true, state.moderation?.enabled === true
    ? `已启用，${(state.moderation.words ?? []).length} 个词`
    : '未启用违禁词检测', 'optional', '在「违禁词」里勾选启用并填词库')
  add('定时公告', Array.isArray(state.announcements) && state.announcements.length > 0,
    `${Array.isArray(state.announcements) ? state.announcements.length : 0} 条公告`, 'optional', '在「定时公告」里添加')
  add('签到', Object.values(state.groupFeatures ?? {}).some((f) => f?.checkin === true),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.checkin === true) ? '已在部分群开启' : '没有群开启签到',
    'optional', '在「入群设置」的群功能开关里勾选「签到」')
  add('自动撤回（链接/脏话/违规内容）',
    Object.values(state.groupFeatures ?? {}).some((f) => f?.linkFilter || f?.abuseFilter || f?.contentFilter),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.linkFilter || f?.abuseFilter || f?.contentFilter)
      ? '已在部分群开启'
      : '没有群开启（链接/脏话/违规内容）', 'optional', '在群功能开关里勾选对应项')
  add('入群人机验证', Object.values(state.groupFeatures ?? {}).some((f) => f?.joinVerify === true),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.joinVerify === true) ? '已在部分群开启' : '没有群开启',
    'optional', '在群功能开关里勾选「入群人机验证」')
  const publicBase = String(config.publicBaseUrl ?? '').trim()
  add('验证码图片可被平台拉取', publicBase.length > 0, publicBase.length > 0
    ? `公网地址：${publicBase}`
    : '没配公网地址，验证码图可能拉不到（只影响入群验证）', 'optional', '在系统设置里填一个公网地址（如 Tailscale Funnel 域名）')
  const withMembers = state.groups.filter((g) => Array.isArray(g.memberList) && g.memberList.length > 0)
  add('群成员名单', withMembers.length > 0, withMembers.length > 0
    ? `${withMembers.length} 个群已同步成员`
    : '还没同步过群成员（全员禁言需要它）', 'optional', '在「群与项目」里点「同步成员」')

  // 4. 撤回能力
  const officialRecall = connected.length > 0
  add('官方撤回（机器人自己的消息）', officialRecall, officialRecall ? '账号在线，可用' : '没有在线账号', 'required', '先让账号上线')
  const channelOk = onebot.status.channelConnected === true
  add('OneBot 撤回（他人消息）', channelOk, channelOk
    ? '消息通道已连接，可撤回其他人发的消息'
    : 'OneBot 消息通道未连接，只能撤机器人自己的消息', 'optional', '在「系统」里开启 OneBot 自动适配，确认 WS 端口')
  add('OneBot 看门狗', onebot.status.enabled === true, onebot.status.enabled
    ? (onebot.status.running ? '已开启，OneBot 在线' : '已开启，OneBot 离线（会自动重启）')
    : '未开启', 'optional', '在「系统」里勾选「启用自动检测与掉线重启」')

  // 5. 群号配对（OneBot 撤回他人消息的前提）
  const mapped = Object.keys(state.groupIdMap ?? {}).length
  add('群号配对', mapped > 0, mapped > 0
    ? `${mapped} 个群已对上 QQ 群号`
    : '还没有群对上 OneBot 群号（群里有人发言后会自动配对）', channelOk ? 'optional' : 'optional', '让群里发一条消息即可自动配对')

  // 6. 更新检测
  const updateInfo = updater.status()
  add('更新检测', String(updateInfo.latest ?? '').length > 0, String(updateInfo.latest ?? '').length > 0
    ? `当前 ${VERSION}，最新 ${updateInfo.latest}`
    : '还没查到最新版本（检查网络）', 'optional', '点「检查更新」重试')

  // 7. 群数据
  const groupCount = state.groups.length
  add('群登记', groupCount > 0, `${groupCount} 个群已登记`, 'required', '把机器人拉进群，或在「群与项目」手动登记')

  const required = items.filter((item) => item.level === 'required')
  const failed = required.filter((item) => item.ok !== true)
  return {
    version: VERSION,
    at: new Date().toISOString(),
    ok: failed.length === 0,
    summary: {
      total: items.length,
      passed: items.filter((item) => item.ok === true).length,
      requiredFailed: failed.length,
      optionalFailed: items.filter((item) => item.level !== 'required' && item.ok !== true).length,
    },
    items,
  }
}

// ── 自动撤回：链接 / 脏话 / 违规内容（可分别开关） ─────────────────────
const LINK_PATTERN = /(?:https?:\/\/|www\.)[^\s<>]+|\b[a-z0-9][a-z0-9-]{0,62}\.(?:com|cn|net|org|top|xyz|cc|tv|io|me|vip|club|shop|site|online|app|link|pro|info|pw|tk|ml|ga|cf|gq|kz|ws)\b(?:\/[^\s<>]*)?/i
const ABUSE_WORDS = [
  '傻逼', '傻比', '沙比', '煞笔', '智障', '脑残', '弱智', '脑瘫', '低能', '白痴', '蠢货', '废物',
  '杂种', '野种', '畜生', '禽兽', '人渣', '败类', '王八蛋', '婊子', '贱人', '神经病',
  '他妈的', '你妈的', '尼玛', '死全家', '草泥马', '妈卖批', '操你妈', '草你妈', '日你妈', '干你妈',
]
const CONTENT_WORDS = [
  '约炮', '一夜情', '裸聊', '色情', '黄片', '看片', '成人片', '福利姬', '楼凤', '招嫖', '卖淫',
  '嫖娼', '迷奸', '裸照', '艳照', '外围女', '色情直播', '撸管',
  '加微信', '加vx', '加v信', 'vx号', '微信号', '加我微信', '扫码进群', '扫码加', '二维码',
  '电报群', '飞机号', '拉你进群', '加群', '群号', '私域', '引流', '扫码领取',
  '代刷', '代练', '刷单', '兼职日结', '日赚', '日入过万', '月入过万', '招代理', '微商',
  '赌场', '下注', '娱乐城', '时时彩', '六合彩', '网赚', '刷赞', '刷粉', '出售账号',
  '外挂', '开挂', '透视', '自瞄', '锁头', '破解版', '私服', '封号解封', '刷钻',
  '社工库', '人肉', '查档', '开盒', '定位找人', '手机号查询',
]
const PHONE_PATTERN = /(?<!\d)1[3-9]\d{9}(?!\d)/

/**
 * 检查消息是否触发「自动撤回」类功能（链接 / 脏话 / 违规内容）。
 * 命中就撤回，并按次数累计处罚（和违禁词共用计数）。
 */
async function applyAutoRecall({ accountId, bot, groupOpenid, data, messageId, text, author }) {
  if (text.length === 0) return false
  const hits = []
  if (isFeatureOn(accountId, groupOpenid, 'linkFilter') && LINK_PATTERN.test(text)) hits.push('链接')
  if (isFeatureOn(accountId, groupOpenid, 'abuseFilter')) {
    const normalized = String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    const word = ABUSE_WORDS.find((item) => normalized.includes(item))
    if (word) hits.push(`脏话「${word}」`)
  }
  if (isFeatureOn(accountId, groupOpenid, 'contentFilter')) {
    const normalized = String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    const word = CONTENT_WORDS.find((item) => normalized.includes(item))
    if (word) hits.push(`违规内容「${word}」`)
    else if (PHONE_PATTERN.test(text)) hits.push('手机号')
  }
  if (hits.length === 0) return false

  const memberOpenid = String(author?.member_openid ?? '')
  const name = String(author?.member_nickname ?? author?.username ?? memberOpenid)
  const result = await recallMessage({
    bot, accountId, groupOpenid, messageId, via: '', text, memberOpenid,
  })
  const recalled = result.recalled === true
  const detail = `${name}：${recalled ? '已撤回' : `撤回失败：${result.error || '未知原因'}`} · 命中${hits.join('、')}`
  logEntry({
    accountId, accountName: bot.name, groupOpenid, memberOpenid,
    text: detail, level: recalled ? 'warn' : 'error', kind: 'auto-recall',
  })
  state.moderationEvents.push({
    at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid,
    memberOpenid, name, word: hits.join('、'), strikes: 0, recalled,
    recallError: recalled ? '' : String(result.error ?? ''), penalty: '',
  })
  if (state.moderationEvents.length > 200) state.moderationEvents = state.moderationEvents.slice(-200)
  persist()
  broadcast()
  return true
}

// ── 入群人机验证 ──────────────────────────────────────────────────────
/**
 * 开启「入群人机验证」的群，新成员进群后会被 @ 并收到一张验证码图，
 * 2 分钟内 @机器人 回复正确验证码就放行；超时或错 2 次按失败处理（踢出/禁言）。
 *
 * 图片要能被 QQ 平台拉取：本服务用 /verify/<id>.png 提供（不带 token，文件名是随机 id）。
 */
const verifications = new Map()   // id → { code, at, members:Set, groupOpenid }
const VERIFY_TTL_MS = 2 * 60_000
const VERIFY_MAX_FAIL = 2

function startVerification(accountId, groupOpenid, memberOpenid, memberName) {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const code = createCode(6)
  const entry = {
    id,
    code,
    accountId,
    groupOpenid,
    memberOpenid,
    memberName,
    at: Date.now(),
    failures: 0,
    sent: false,
  }
  verifications.set(id, entry)
  // 过期清理
  setTimeout(() => {
    if (verifications.has(id)) {
      verifications.delete(id)
      logger.info(`验证码过期：${memberName || memberOpenid}`)
    }
  }, VERIFY_TTL_MS).unref?.()
  return entry
}

/** 验证图地址（平台要能访问，所以用配置里的公网地址，没有就用局域网）。 */
function verifyImageUrl(id) {
  const config = getConfig()
  const base = String(config.publicBaseUrl ?? '').trim()
  if (base.length > 0) return `${base.replace(/\/+$/, '')}/verify/${id}.png`
  // 没配公网地址：用局域网 IP（QQ 平台通常拉不到，但本地测试可用）
  const port = config.port
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && entry.internal === false) {
        return `http://${entry.address}:${port}/verify/${id}.png`
      }
    }
  }
  return `http://127.0.0.1:${port}/verify/${id}.png`
}

/**
 * 处理入群验证：新成员进群 → 发验证码。
 * 返回 true 表示这条入群事件已被验证流程接管（不再走欢迎流程）。
 */
async function handleJoinVerify({ accountId, bot, groupOpenid, memberOpenid, memberName }) {
  if (!isFeatureOn(accountId, groupOpenid, 'joinVerify')) return false
  const entry = startVerification(accountId, groupOpenid, memberOpenid, memberName)
  const url = verifyImageUrl(entry.id)
  const text = [
    `欢迎 ${memberName || '新成员'} 进群！`,
    `请在 2 分钟内 @我 回复图片里的 6 位验证码（答错 2 次会被移出）。`,
  ].join('\n')
  try {
    await bot.sendGroupRich(groupOpenid, text, { url, width: 320, height: 128, alt: '验证码', mention: memberOpenid })
    entry.sent = true
  } catch (error) {
    logger.warn(`发验证码失败：${error instanceof Error ? error.message : String(error)}`)
    // 发不出去就不卡人，直接放行
    verifications.delete(entry.id)
    return false
  }
  logEntry({
    accountId, accountName: bot.name, groupOpenid, memberOpenid,
    text: `已向 ${memberName || memberOpenid} 发验证码（2 分钟内有效）`, level: 'info', kind: 'join-verify',
  })
  persist()
  broadcast()
  return true
}

/** 检查群消息是不是在回复验证码。返回 true 表示已处理。 */
async function tryVerifyCode({ accountId, bot, groupOpenid, data, text }) {
  const memberOpenid = String(data?.author?.member_openid ?? '')
  if (memberOpenid.length === 0) return false
  const entry = [...verifications.values()].find((item) => item.accountId === accountId
    && item.groupOpenid === groupOpenid && item.memberOpenid === memberOpenid)
  if (entry === undefined) return false
  const answer = String(text ?? '').replace(/\D/g, '')
  if (answer.length === 0) return false
  const name = entry.memberName || memberOpenid
  if (answer === entry.code) {
    verifications.delete(entry.id)
    await safeSend(bot, groupOpenid, `验证通过，欢迎加入！`, 'join-verify')
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: `${name} 验证通过`, level: 'info', kind: 'join-verify',
    })
    persist()
    broadcast()
    return true
  }
  entry.failures += 1
  if (entry.failures >= VERIFY_MAX_FAIL) {
    verifications.delete(entry.id)
    const action = String(getConfig().joinVerifyFailAction ?? 'kick')
    try {
      if (action === 'mute') {
        const minutes = Number(getConfig().joinVerifyMuteMinutes) || 60
        await bot.muteMember(groupOpenid, memberOpenid, minutes)
        await safeSend(bot, groupOpenid, `${name} 验证失败 ${entry.failures} 次，已禁言 ${minutes} 分钟。`, 'join-verify')
      } else {
        await bot.kickMember(groupOpenid, memberOpenid)
        await safeSend(bot, groupOpenid, `${name} 验证失败 ${entry.failures} 次，已移出群聊。`, 'join-verify')
      }
    } catch (error) {
      logger.warn(`验证失败处理失败：${error instanceof Error ? error.message : String(error)}`)
    }
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: `${name} 验证失败 ${entry.failures} 次，已${action === 'mute' ? '禁言' : '移出'}`,
      level: 'warn', kind: 'join-verify',
    })
  } else {
    await safeSend(bot, groupOpenid, `验证码不对，请再试一次（还可以错 ${VERIFY_MAX_FAIL - entry.failures} 次）。`, 'join-verify')
  }
  persist()
  broadcast()
  return true
}

// ── 签到 ──────────────────────────────────────────────────────────────
const CHECKIN_BLESSINGS = [
  '今天的小幸运会自己找上门。', '保持心情，事情会顺起来。', '遇到的人都很好说话。', '会收到一条让你笑出来的消息。',
  '适合做一件拖了很久的小事。', '今天的运气偏财运，别乱花钱。', '有人正在默默惦记你。', '睡个好觉，明天更好。',
  '想通一件事，会轻松很多。', '适合出门走走，会有小惊喜。',
]

function checkinDayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function checkinBlessing(dayKey) {
  let hash = 0
  for (let i = 0; i < dayKey.length; i += 1) hash = (hash * 31 + dayKey.charCodeAt(i)) % 997
  return CHECKIN_BLESSINGS[hash % CHECKIN_BLESSINGS.length]
}

/** 取一张签到配图（公开图源，失败就只发文字）。 */
async function fetchCheckinImage() {
  const sources = [
    { url: 'https://api.waifu.pics/single/waifu', pick: (d) => d?.url },
    { url: 'https://api.waifu.im/search?included_tags=waifu', pick: (d) => d?.images?.[0]?.url },
  ]
  for (const source of sources) {
    try {
      const response = await fetch(source.url, { headers: { 'user-agent': 'QQGroupBot' }, signal: AbortSignal.timeout(8000) })
      if (!response.ok) continue
      const data = await response.json()
      const url = String(source.pick(data) ?? '').trim()
      if (/^https?:\/\//i.test(url)) return { url, width: 640, height: 900 }
    } catch {
      // 换下一个图源
    }
  }
  return null
}

/**
 * 签到：群里发「签到」，每人每天一次，随机加分。
 * 成功时**文字和图片合成一条消息**（以前分两条发，图片总是跟不上）。
 */
async function tryCheckIn({ accountId, bot, groupOpenid, data, text }) {
  const clean = String(text ?? '').replace(/\s+/g, '').trim()
  if (!/^[/／]?(签到|打卡)$/u.test(clean)) return false
  if (!isFeatureOn(accountId, groupOpenid, 'checkin')) return false
  const memberOpenid = String(data?.author?.member_openid ?? '')
  if (memberOpenid.length === 0) return false
  const key = `${groupKey(accountId, groupOpenid)}:${memberOpenid}`
  if (state.checkins === null || typeof state.checkins !== 'object') state.checkins = {}
  const record = state.checkins[key] ?? { points: 0, days: 0, lastDate: '', imageUrl: '', character: '', work: '' }
  const dayKey = checkinDayKey()
  const name = String(data?.author?.member_nickname ?? data?.author?.username ?? '').trim() || '群友'

  if (record.lastDate === dayKey) {
    const bodyLines = [
      '今天已经签到过了，明天再来～',
      `累计 ${record.points} 积分 · 第 ${record.days} 天`,
      `今日祝语：${checkinBlessing(dayKey)}`,
    ]
    await sendRichSafe(bot, groupOpenid, bodyLines.join('\n'), record.imageUrl
      ? { url: record.imageUrl, width: 640, height: 900, alt: name }
      : null)
    return true
  }

  const gain = 1 + Math.floor(Math.random() * 5)
  record.points = (Number(record.points) || 0) + gain
  record.days = (Number(record.days) || 0) + 1
  record.lastDate = dayKey
  record.lastAt = new Date().toISOString()
  record.name = name.slice(0, 80)
  record.groupOpenid = groupOpenid
  record.memberOpenid = memberOpenid
  record.accountId = accountId

  // 换一张没用过的图；拿不到就只发文字
  const picture = await fetchCheckinImage()
  record.imageUrl = picture?.url ?? ''

  const bodyLines = [
    `✅ 签到成功，今日 +${gain} 积分`,
    `累计 ${record.points} 积分 · 第 ${record.days} 天`,
    picture?.character ? `这次配的是：${picture.character}` : '',
    `今日祝语：${checkinBlessing(dayKey)}`,
  ].filter(Boolean)

  // 关键：文字 + 图 **一条消息**
  await sendRichSafe(bot, groupOpenid, bodyLines.join('\n'), picture)
  state.checkins[key] = record
  logEntry({
    accountId, accountName: bot.name, groupOpenid,
    text: `${name} 签到 +${gain} 积分（累计 ${record.points}，第 ${record.days} 天）`,
    level: 'info', kind: 'checkin',
  })
  persist()
  broadcast()
  return true
}

/** 发图文一条消息；图片出问题时退回纯文字。 */
async function sendRichSafe(bot, groupOpenid, text, picture) {
  try {
    if (picture && picture.url) {
      const result = await bot.sendGroupRich(groupOpenid, text, picture)
      rememberSentMessage(bot.id, groupOpenid, result)
      return true
    }
    const result = await bot.sendGroupText(groupOpenid, text)
    rememberSentMessage(bot.id, groupOpenid, result)
    return true
  } catch (error) {
    logger.warn(`图文发送失败，退回纯文字：${error instanceof Error ? error.message : String(error)}`)
    try {
      const result = await bot.sendGroupText(groupOpenid, text)
      rememberSentMessage(bot.id, groupOpenid, result)
      return true
    } catch (err) {
      logger.warn(`纯文字也发失败：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }
}

/** 记住最近一条自己发的消息 id（撤回时兜底用）。 */
function rememberSentMessage(accountId, groupOpenid, result) {
  const messageId = String(result?.id ?? '')
  if (messageId.length === 0) return
  const key = groupKey(accountId, groupOpenid)
  if (state.lastSentMessageId == null) state.lastSentMessageId = {}
  state.lastSentMessageId[key] = messageId
  if (Object.keys(state.lastSentMessageId).length > 500) {
    state.lastSentMessageId = Object.fromEntries(Object.entries(state.lastSentMessageId).slice(-500))
  }
}

// ── 问答库自动回答 ─────────────────────────────────────────────────────
/**
 * 群功能 qa 开启时，任何人发的消息都会尝试匹配问答库。
 * 触发方式由 config.qaTriggerMode 控制：
 *   keyword = 只认关键词（整句等于问题原文/关键词，不掺在闲聊里）
 *   at      = 只在 @机器人 时回答
 *   both    = 两者都认（@ 时宽松匹配，未 @ 只认关键词）
 */
async function tryAnswerQa({ accountId, bot, groupOpenid, data, text }) {
  if (!isFeatureOn(accountId, groupOpenid, 'qa')) return false
  const config = getConfig()
  const mode = ['keyword', 'at', 'both'].includes(String(config.qaTriggerMode)) ? String(config.qaTriggerMode) : 'both'
  const atBot = Array.isArray(data?.mentions) && data.mentions.some((m) => m && m.is_you === true)
  let match = null
  if (mode === 'at') {
    if (!atBot) return false
    match = matchQa(text, { loose: true })
  } else if (mode === 'keyword') {
    // 只认整句命中，避免闲聊里带一个词就触发
    match = matchQa(text, { loose: false })
    if (match === null && atBot) match = matchQa(text, { loose: false })
  } else {
    // both：@ 时宽松，未 @ 时严格
    match = matchQa(text, { loose: atBot })
  }
  if (match === null) return false
  const answer = String(match.entry.answer ?? '')
  if (answer.length === 0) return false
  match.entry.hits = (Number(match.entry.hits) || 0) + 1
  await safeSend(bot, groupOpenid, answer, 'qa')
  logEntry({
    accountId, accountName: bot.name, groupOpenid,
    text: `问答命中：${text.slice(0, 30)} → ${answer.slice(0, 30)}`, level: 'info', kind: 'qa',
  })
  persist()
  broadcast()
  return true
}

// ── 违禁词自动撤回 ─────────────────────────────────────────────────────
/**
 * 命中违禁词就撤回，并按次数累积处罚（禁言 / 踢出）。
 * 返回 true 表示这条消息已被处理（调用方不再往下走）。
 * 撤回失败时把原因写进日志，不抛错、不影响bot运行。
 */
async function applyModeration({ accountId, bot, groupOpenid, data, messageId, text, author }) {
  const moderation = state.moderation
  if (moderation === null || typeof moderation !== 'object') return false
  if (moderation.enabled !== true) return false
  if (!isFeatureOn(accountId, groupOpenid, 'moderation')) return false
  if (text.length === 0) return false
  const groups = Array.isArray(moderation.groups) ? moderation.groups : []
  if (groups.length > 0 && !groups.includes(groupOpenid)) return false
  const words = Array.isArray(moderation.words) ? moderation.words : []
  if (words.length === 0) return false
  const normalized = String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const hit = words.find((word) => {
    const w = String(word ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    return w.length > 0 && normalized.includes(w)
  })
  if (hit === undefined) return false

  const memberOpenid = String(author?.member_openid ?? data?.author?.id ?? '')
  const name = String(author?.member_nickname ?? author?.username ?? memberOpenid)
  const strikeKey = groupKey(accountId, groupOpenid) + ':' + memberOpenid
  if (state.moderationStrikes === null || typeof state.moderationStrikes !== 'object') state.moderationStrikes = {}
  const strikes = Number(state.moderationStrikes[strikeKey]) || 0
  const next = strikes + 1
  state.moderationStrikes[strikeKey] = next

  // 1. 撤回（官方 → OneBot 兜底，OneBot 能撤别人发的）
  const recalledResult = await recallMessage({
    bot, accountId, groupOpenid, messageId, via: '', text, memberOpenid,
  })
  const recalled = recalledResult.recalled === true
  const recallError = recalled ? '' : String(recalledResult.error ?? '未知原因')

  // 2. 处罚
  const muteAfter = Number(moderation.muteAfter) || 0
  const kickAfter = Number(moderation.kickAfter) || 0
  const muteMinutes = Number(moderation.muteMinutes) || 10
  let penalty = ''
  try {
    if (kickAfter > 0 && next >= kickAfter) {
      await bot.kickMember(groupOpenid, memberOpenid)
      penalty = '已移出群聊'
    } else if (muteAfter > 0 && next >= muteAfter) {
      await bot.muteMember(groupOpenid, memberOpenid, muteMinutes)
      penalty = `已禁言 ${muteMinutes} 分钟`
    }
  } catch (error) {
    penalty = `处罚失败：${error instanceof Error ? error.message : String(error)}`
  }

  // 3. 记日志 + 记录
  const summary = [
    recalled ? '已撤回消息' : `撤回失败：${recallError}`,
    `命中违禁词「${hit}」`,
    `第 ${next} 次违规`,
    penalty,
  ].filter(Boolean).join('；')
  logEntry({
    accountId, accountName: bot.name, groupOpenid, memberOpenid,
    text: `${name}：${summary}`,
    level: recalled ? 'warn' : 'error',
    kind: 'moderation',
  })
  state.moderationEvents.push({
    at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid,
    memberOpenid, name, word: hit, strikes: next, recalled, recallError, penalty,
  })
  if (state.moderationEvents.length > 200) state.moderationEvents = state.moderationEvents.slice(-200)
  persist()
  broadcast()
  return true
}

// ── 撤回消息（官方 → OneBot 兜底） ─────────────────────────────────────
/**
 * 撤回一条消息。
 *
 * 官方接口只能撤机器人自己发的；别人的消息要靠 OneBot 的 delete_msg。
 * 顺序：
 *   1. 指定 via='onebot' 直接走 OneBot
 *   2. 否则先试官方，成功即返回
 *   3. 官方失败 → 找 OneBot 缓存里对应的消息 → delete_msg
 *   4. 都失败 → 把两边的原因一起返回（只显示原因，不吞错）
 *
 * @returns {{recalled:boolean, via?:string, messageId?:string, error?:string}}
 */
async function recallMessage({ bot, accountId, groupOpenid, messageId, via, text, memberOpenid }) {
  const officialId = String(messageId ?? '').trim()
  const reasons = []
  const groupId = resolveNapcatGroupId(groupOpenid)
  const onebotReady = onebot.status.channelConnected === true

  // 1. 明确要求走 OneBot
  if (via === 'onebot') {
    if (!onebotReady) {
      return { recalled: false, error: 'OneBot 消息通道未连接（在「系统」里开启 OneBot 自动适配，并确认 WS 端口）' }
    }
    return recallViaOneBot({ accountId, groupOpenid, groupId, messageId: officialId })
  }

  // 2. 官方撤回
  if (officialId.length > 0) {
    // 如果这条 id 就是「撤回」命令自己，先记下来但也继续尝试；失败会自然落到 OneBot
    try {
      await bot.recallMessage(groupOpenid, officialId)
      logEntry({ accountId, accountName: bot.name, groupOpenid, text: `已撤回消息 ${officialId}（官方接口）`, level: 'info', kind: 'recall' })
      return { recalled: true, via: 'official', messageId: officialId }
    } catch (error) {
      reasons.push(`官方接口：${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    // 没给 id：撤这个群最近一条机器人消息
    const key = groupKey(accountId, groupOpenid)
    const last = String(state.lastSentMessageId?.[key] ?? '').trim()
    if (last.length > 0) {
      try {
        await bot.recallMessage(groupOpenid, last)
        logEntry({ accountId, accountName: bot.name, groupOpenid, text: `已撤回最近一条机器人消息 ${last}`, level: 'info', kind: 'recall' })
        return { recalled: true, via: 'official', messageId: last }
      } catch (error) {
        reasons.push(`官方接口：${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      reasons.push('官方接口：没有可撤回的机器人消息')
    }
  }

  // 3. OneBot 兜底（撤别人的消息）
  if (onebotReady) {
    const fallback = await recallViaOneBot({ accountId, groupOpenid, groupId, messageId: officialId, text, memberOpenid })
    if (fallback.recalled) return fallback
    if (fallback.error) reasons.push(`OneBot：${fallback.error}`)
  } else {
    reasons.push('OneBot：消息通道未连接，无法撤回其他人发的消息')
  }

  const error = reasons.join('；')
  logEntry({ accountId, accountName: bot.name, groupOpenid, text: `撤回失败：${error}`, level: 'error', kind: 'recall', error })
  return { recalled: false, error }
}

/** 通过 OneBot 的 delete_msg 撤回（能撤别人发的）。 */
async function recallViaOneBot({ accountId, groupOpenid, groupId, messageId, text, memberOpenid }) {
  if (groupId.length === 0) {
    return { recalled: false, error: '这个群还没对上 OneBot 群号（需要该群有过 OneBot 消息，且消息通道在线）' }
  }
  const id = String(messageId ?? '').trim()
  let target = null
  if (id.length > 0) {
    // 直接给的 id：先在缓存里核实，核不到也照样试（管理员可能手填了 OneBot 的 id）
    target = onebot.findCachedMessage(groupId, { messageId: id }) ?? { messageId: id }
  } else {
    // 没给 id：按违规者 QQ 号或消息文本在缓存里找那条
    target = onebot.findCachedMessage(groupId, { userId: memberOpenid, text })
      ?? onebot.findCachedMessage(groupId, { text })
      ?? onebot.findCachedMessage(groupId, {})
    if (target === null) {
      return { recalled: false, error: 'OneBot 缓存里没有这个群的消息（消息通道刚连上时会漏掉之前的消息）' }
    }
  }
  try {
    await onebot.deleteMessage(target.messageId)
    logEntry({
      accountId, accountName: 'OneBot', groupOpenid,
      text: `已撤回消息 ${target.messageId}（OneBot，${target.nickname || target.userId || '未知成员'}）`,
      level: 'info', kind: 'recall',
    })
    return { recalled: true, via: 'onebot', messageId: String(target.messageId) }
  } catch (error) {
    return { recalled: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 群 openid → OneBot 群号。用该群缓存消息里的 groupId，或用配置里的映射。 */
function resolveNapcatGroupId(groupOpenid) {
  const openid = String(groupOpenid ?? '').trim()
  if (openid.length === 0) return ''
  const mapped = state.groupIdMap !== null && typeof state.groupIdMap === 'object' ? state.groupIdMap[openid] : ''
  if (String(mapped ?? '').length > 0) return String(mapped)
  // 缓存里唯一出现过 groupId 的群，恰好也是同一个群时用它（单群场景最常见）
  const known = Object.keys(state.groupIdMap ?? {})
  if (known.length === 0) {
    const cached = [...onebot.cache.keys()]
    if (cached.length > 0 && state.groups.filter((g) => g.groupOpenid === openid).length > 0) {
      // 只有一个 OneBot 群在收消息：直接认为就是它
      if (cached.length === 1) return cached[0]
    }
  }
  return ''
}

// 官方群 openid 与 OneBot（QQ 群号）的自动配对：
// 同一条消息官方和 OneBot 都会收到，按「文本 + 时间接近」配对，记住 openid → 群号。
const pendingPairing = []

function rememberSentText(accountId, groupOpenid, text) {
  pendingPairing.push({ accountId, groupOpenid, text: String(text ?? ''), at: Date.now() })
  if (pendingPairing.length > 200) pendingPairing.splice(0, pendingPairing.length - 200)
}

onebot.onMessage = (record) => {
  // OneBot 收到群消息：尝试和最近 30 秒内官方收到的同文本消息配对
  const raw = String(record.rawMessage ?? '').trim()
  if (raw.length === 0) return
  const now = Date.now()
  const index = pendingPairing.findIndex((item) => now - item.at < 30_000 && item.text.includes(raw.slice(0, 20)))
  if (index < 0) return
  const match = pendingPairing.splice(index, 1)[0]
  const openid = match.groupOpenid
  if (state.groupIdMap == null) state.groupIdMap = {}
  if (String(state.groupIdMap[openid] ?? '') !== String(record.groupId)) {
    state.groupIdMap[openid] = String(record.groupId)
    logger.info(`群号配对：${openid} → QQ 群 ${record.groupId}`)
    persist()
    broadcast()
  }
}

async function handleGroupMessage({ accountId, data }) {
  const groupOpenid = String(data?.group_openid ?? '')
  if (groupOpenid.length === 0) return
  const bot = bots.get(accountId)
  if (bot === null) return
  const author = data?.author ?? {}
  const role = String(author?.member_role ?? '')
  const messageId = String(data?.id ?? '')
  const text = parseGroupMessageText(data)

  // 记下来给 OneBot 配对群号用（同一句官方和 OneBot 都会收到）
  if (text.length > 0) rememberSentText(accountId, groupOpenid, String(data?.content ?? text))

  // ── 违禁词自动撤回：任何人都触发（不需要管理员） ─────────────────────
  const moderated = await applyModeration({ accountId, bot, groupOpenid, data, messageId, text, author })
  if (moderated) return

  // ── 自动撤回：链接 / 脏话 / 违规内容 ──────────────────────────────────
  if (text.length > 0) {
    const autoRecalled = await applyAutoRecall({ accountId, bot, groupOpenid, data, messageId, text, author })
    if (autoRecalled) return
  }

  // ── 入群验证码：先看这条消息是不是在回复验证码 ────────────────────────
  if (text.length > 0 && !moderated) {
    const verified = await tryVerifyCode({ accountId, bot, groupOpenid, data, text })
    if (verified) return
  }

  // ── 签到：任何人发「签到」都算 ────────────────────────────────────────
  if (text.length > 0 && !moderated) {
    const checked = await tryCheckIn({ accountId, bot, groupOpenid, data, text })
    if (checked) return
  }

  // ── 问答库自动回答：任何人问都答（不需要管理员） ─────────────────────
  if (text.length > 0 && !moderated) {
    const answered = await tryAnswerQa({ accountId, bot, groupOpenid, data, text })
    if (answered) return
  }

  // 以下都是群管理命令：只有管理员/群主能用
  if (role !== 'admin' && role !== 'owner') return
  if (text.length === 0) return
  const atOpenids = extractAtMemberOpenids(data)
  const target = atOpenids[0] ?? ''
  const key = groupKey(accountId, groupOpenid)
  let reply = ''
  let action = ''
  let done = false
  const pending = () => state.pendingJoins.filter((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)

  // ── 撤回消息 ──────────────────────────────────────────────────────────
  const recallCmd = /^[/／]?\s*(撤回|撤回消息|撤回这条|撤回本条|撤回一下|撤一下|删除这条|删掉这条|删这条)\s*[。.!！~～]*$/u.test(text)
  if (recallCmd) {
    // 优先级：被引用的那条 > 这条命令自己 > 该群最近一条机器人消息
    // 注意：以前这里优先用 messageId（就是「撤回」命令本身），所以撤不掉别人那条，
    // 还会把命令自己删掉、同时回两条提示。现在统一走 recallMessage()。
    const quotedId = String(
      data?.message_reference?.message_id
      ?? data?.message_reference?.id
      ?? data?.reply?.id
      ?? data?.reply?.message_id
      ?? '',
    ).trim()
    const recallId = quotedId.length > 0 ? quotedId : ''
    const result = await recallMessage({
      bot, accountId, groupOpenid, messageId: recallId,
      via: '', text, memberOpenid: String(author?.member_openid ?? ''),
    })
    // 只回一条：成功就是成功，失败就是失败（不再「先报错再报成功」）
    reply = result.recalled === true
      ? (result.via === 'onebot' ? '已撤回（OneBot）。' : '已撤回消息。')
      : `撤回失败：${result.error || '未知原因'}`
    action = result.recalled === true ? 'recall' : 'recall-failed'
    done = result.recalled === true
    if (reply.length > 0) await safeSend(bot, groupOpenid, reply, 'group-command')
    logEntry({
      accountId, accountName: bot.name, groupOpenid,
      text: `撤回：${text} → ${reply}`, level: done ? 'info' : 'warn', kind: 'group-command', action,
    })
    persist()
    broadcast()
    return
  }

  const approve = /^(同意|通过|拒绝|不同意)\s*(.*)$/u.exec(text)
  if (approve !== null) {
    const ok = approve[1] === '同意' || approve[1] === '通过'
    const token = approve[2].trim().toUpperCase()
    let list = pending()
    if (token.length > 0) {
      list = list.filter((item) => item.memberOpenid.toUpperCase() === token
        || item.memberOpenid.toUpperCase().startsWith(token)
        || String(item.username ?? '').toUpperCase().includes(token))
    }
    if (list.length === 0) reply = '没有找到对应的入群申请。'
    else if (list.length > 1) reply = '匹配到多条申请，请带上更完整的昵称。'
    else {
      const item = list[0]
      try {
        await bot.approveJoinRequest(groupOpenid, item.memberOpenid, item.joinRequestId, ok)
        state.pendingJoins = state.pendingJoins.filter((entry) => entry.id !== item.id)
        state.history.push({ at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid, memberOpenid: item.memberOpenid, username: item.username, action: ok ? 'approved' : 'declined', reason: `管理员群内${ok ? '同意' : '拒绝'}` })
        if (state.history.length > 300) state.history = state.history.slice(-300)
        state.stats[ok ? 'approved' : 'declined'] += 1
        reply = `已${ok ? '同意' : '拒绝'} ${item.username || item.memberOpenid} 的入群申请。`
        action = ok ? 'approve' : 'decline'
        done = true
      } catch (error) {
        reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
  } else if (/^(禁言|禁|解禁|解除禁言|解)\s*\d*\s*(分钟|分|小时|天)?$/u.test(text) && target.length > 0) {
    // 别名：禁 / 解；时长单位支持 分钟/分/小时/天
    const match = /^(禁言|禁|解禁|解除禁言|解)\s*(\d+)?\s*(分钟|分|小时|天)?$/u.exec(text)
    const mute = match[1] === '禁言' || match[1] === '禁'
    const unit = match[3] ?? ''
    const raw = Number(match[2]) || 10
    const minutes = mute
      ? Math.max(1, Math.min(43200, unit === '小时' ? raw * 60 : unit === '天' ? raw * 1440 : raw))
      : 0
    try {
      if (mute) await bot.muteMember(groupOpenid, target, minutes)
      else await bot.unmuteMember(groupOpenid, target)
      reply = mute ? `已禁言 ${minutes} 分钟。` : '已解除禁言。'
      action = mute ? 'mute' : 'unmute'
      done = true
    } catch (error) {
      reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else if (/^(踢人|踢出|踢|飞|移出)\s*(?:@\S+)?$/u.test(text) && target.length > 0) {
    try {
      await bot.kickMember(groupOpenid, target)
      reply = '已移出。'
      action = 'kick'
      done = true
    } catch (error) {
      reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else if (/^(禁言|禁|全员禁言)\s*\d*\s*(分钟|分|小时|天)?$/u.test(text) && target.length === 0) {
    const match = /^(禁言|禁|全员禁言)\s*(\d+)?\s*(分钟|分|小时|天)?$/u.exec(text)
    const unit = match[3] ?? ''
    const raw = Number(match[2]) || 10
    const minutes = Math.max(1, Math.min(43200, unit === '小时' ? raw * 60 : unit === '天' ? raw * 1440 : raw))
    try {
      const members = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)?.members ?? []
      await bot.muteAll(groupOpenid, minutes, members)
      reply = `已全员禁言 ${minutes} 分钟。`
      action = 'mute-all'
      done = true
    } catch (error) {
      reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else if (/^(帮助|指令|命令|help|\?)$/iu.test(text)) {
    reply = [
      '可用指令：',
      '同意 昵称 / 拒绝 昵称 —— 处理入群申请',
      '撤回 —— 引用消息后发，撤这条',
      '禁 @某人 30 / 解 @某人 —— 禁言/解禁',
      '踢 @某人 / 飞 @某人 —— 移出群',
      '禁 60 / 全员禁言 60 —— 全员禁言',
    ].join('\n')
    action = 'help'
    done = true
  }
  // 问答库已在 handleGroupMessage 开头统一处理（任何成员都能触发），这里不再重复
  if (reply.length > 0) await safeSend(bot, groupOpenid, reply, action || 'group-command')
  if (done || reply.length > 0) {
    logEntry({
      accountId, accountName: bot.name, groupOpenid,
      text: `群管理命令：${text} → ${reply}`,
      level: done ? 'info' : 'warn', kind: 'group-command', action,
    })
  }
  persist()
  broadcast()
}

// 把事件监听挂到已有账号实例上（createBots 在启动时调用）
function attachBotListeners(bot) {
  bot.addEventListener(EVENTS.memberAdd, (event) => {
    void handleMemberAdd(event.detail).catch((error) => {
      logger.warn(`处理新成员事件失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })
  bot.addEventListener(EVENTS.groupMessage, (event) => {
    void handleGroupMessage(event.detail).catch((error) => {
      logger.warn(`处理群消息失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })
}

// ── 定时公告：每分钟检查 HH:MM ────────────────────────────────────────────
let announcementBusy = false
async function runAnnouncements(forceId = '') {
  if (announcementBusy) return { results: [], skipped: true }
  announcementBusy = true
  const now = new Date()
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const results = []
  try {
    for (const entry of state.announcements) {
      if (entry.enabled === false) continue
      const slot = forceId === entry.id ? `manual-${Date.now()}` : (entry.time === hhmm ? `${dateKey} ${hhmm}` : '')
      if (slot.length === 0 || entry.lastSlot === slot) continue
      const bot = bots.get(entry.accountId)
      if (bot === null) continue
      entry.lastSlot = slot
      entry.lastAt = now.toISOString()
      persist()
      if (!isFeatureOn(entry.accountId, entry.groupOpenid, 'announce') && !isFeatureOn(entry.accountId, entry.groupOpenid, 'announcement')) continue
      const ok = await safeSend(bot, entry.groupOpenid, entry.text, 'announcement')
      results.push({ id: entry.id, groupOpenid: entry.groupOpenid, ok })
    }
  } finally {
    announcementBusy = false
  }
  return { results }
}
setInterval(() => { void runAnnouncements().catch(() => {}) }, 60_000).unref?.()

createBots()
// 注意：监听已经在 createBots() 里挂过，这里不能再挂一遍，否则每条消息会处理两次
void updater.checkOnStart().then((info) => {
  if (info?.hasUpdate) logger.info(`发现新版本：${info.latest}`)
}).catch(() => {})

async function startAccount(id) {
  const config = getConfig()
  const profile = config.accounts.find((item) => item.id === id)
  if (profile === undefined) throw new Error('账号不存在')
  if (!profile.appId || !profile.appSecret) throw new Error('先填写 AppID 和 AppSecret')
  if (profile.enabled !== true) throw new Error('该账号槽位已停用，先在面板勾选启用')
  const bot = bots.get(id)
  if (bot === null) throw new Error('账号实例不存在')
  await bot.connect()
  return bot.snapshot()
}

function stopAccount(id) {
  const bot = bots.get(id)
  if (bot === null) return null
  bot.stop()
  return bot.snapshot()
}

// ── 面板推送：SSE ──────────────────────────────────────────────────────────
const clients = new Set()

function broadcast() {
  if (clients.size === 0) return
  const payload = `data: ${JSON.stringify({ at: Date.now() })}\n\n`
  for (const res of clients) {
    try { res.write(payload) } catch { clients.delete(res) }
  }
}

// ── HTTP ──────────────────────────────────────────────────────────────────
function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

function html(res, status, body) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function tokenOf(req, url) {
  const header = String(req.headers.authorization ?? '')
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  return String(url.searchParams.get('token') ?? '')
}

function authorized(req, url) {
  const expected = String(getConfig().panelToken ?? '')
  const supplied = tokenOf(req, url)
  if (expected.length === 0) return false
  if (supplied.length !== expected.length) return false
  let diff = 0
  for (let index = 0; index < expected.length; index += 1) diff |= expected.charCodeAt(index) ^ supplied.charCodeAt(index)
  return diff === 0
}

function publicConfig() {
  const config = getConfig()
  return {
    port: config.port,
    panelToken: config.panelToken,
    accounts: config.accounts.map((item) => ({
      id: item.id,
      name: item.name,
      appId: item.appId,
      enabled: item.enabled === true,
      hasSecret: item.appSecret.length > 0,
    })),
    texts: {
      needUsername: config.textNeedUsername,
      userMissing: config.textUserMissing,
      needStar: config.textNeedStar,
    },
    githubToken: config.githubToken.length > 0 ? '已设置' : '',
    hasGithubToken: config.githubToken.length > 0,
    autoRegisterGroups: config.autoRegisterGroups !== false,
  }
}

function snapshot() {
  const config = getConfig()
  return {
    ok: true,
    version: VERSION,
    config: publicConfig(),
    accounts: config.accounts.map((profile) => {
      const bot = bots.get(profile.id)
      const groups = state.groups.filter((item) => item.accountId === profile.id)
      return {
        ...(bot === null ? { id: profile.id, name: profile.name, status: { state: 'stopped' } } : bot.snapshot()),
        enabled: profile.enabled === true,
        groups: groups.map((group) => ({
          id: group.id,
          accountId: group.accountId,
          groupOpenid: group.groupOpenid,
          name: group.name,
          starEnabled: group.starEnabled === true,
          repoUrl: group.repoUrl,
          repoSlug: parseRepo(group.repoUrl)?.slug ?? '',
          updatedAt: group.updatedAt,
          groupKey: groupKey(group.accountId, group.groupOpenid),
          features: getGroupFeatures(group.accountId, group.groupOpenid),
          welcome: state.groupWelcomes[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, text: '' },
          joinAnswer: state.joinAnswers[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, question: '', answer: '' },
          joinLevel: state.joinLevelRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, minLevel: 30 },
          stats: {
            checks: state.history.filter((item) => item.groupOpenid === group.groupOpenid && item.accountId === group.accountId).length,
            approved: state.history.filter((item) => item.groupOpenid === group.groupOpenid && item.accountId === group.accountId && item.action === 'approved').length,
          },
        })),
      }
    }),
    qa: state.qa,
    joinAnswers: state.joinAnswers,
    joinLevelRules: state.joinLevelRules,
    groupWelcomes: state.groupWelcomes,
    groupFeatures: state.groupFeatures,
    moderation: state.moderation,
    qaTriggerMode: ['keyword', 'at', 'both'].includes(String(getConfig().qaTriggerMode)) ? String(getConfig().qaTriggerMode) : 'both',
    pendingJoins: state.pendingJoins ?? [],
    moderationEvents: Array.isArray(state.moderationEvents) ? state.moderationEvents.slice(-50).reverse() : [],
    moderationStrikes: Object.entries(state.moderationStrikes ?? {}).map(([key, count]) => ({ key, count: Number(count) || 0 })).sort((a, b) => b.count - a.count).slice(0, 50),
    announcements: state.announcements,
    history: state.history.slice(-80).reverse(),
    log: state.log.slice(-100).reverse(),
    stats: state.stats,
    github: auditor.github.status(),
    update: updater.status(),
    onebot: { ...onebot.snapshot(), config: { ...getConfig().onebot }, groupIdMap: { ...(state.groupIdMap ?? {}) } },
  }
}

function findGroup(stateRef, accountId, groupOpenid) {
  return stateRef.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid) ?? null
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  try {
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (url.pathname === '/health') {
      json(res, 200, { ok: true, version: VERSION, accounts: [...bots.values()].map((bot) => ({ id: bot.id, state: bot.status.state })) })
      return
    }
    // 入群验证码图片：QQ 平台会来拉这张图，所以不带 token；只认存在的随机 id
    if (url.pathname.startsWith('/verify/') && url.pathname.endsWith('.png')) {
      const id = url.pathname.slice('/verify/'.length, -'.png'.length)
      const entry = verifications.get(id)
      if (entry === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('expired')
        return
      }
      try {
        const buffer = renderCodeImage(entry.code)
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': buffer.length,
          'cache-control': 'no-store',
        })
        res.end(buffer)
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(String(error))
      }
      return
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      if (!authorized(req, url)) {
        html(res, 200, loginPage(url.searchParams.get('token') ?? ''))
        return
      }
      html(res, 200, panelHtml(getConfig().panelToken))
      return
    }
    if (!url.pathname.startsWith('/api/')) {
      json(res, 404, { ok: false, error: 'not found' })
      return
    }
    if (!authorized(req, url)) {
      json(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    if (url.pathname === '/api/stream' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      res.write(`data: {"hello":true}\n\n`)
      clients.add(res)
      const timer = setInterval(() => { try { res.write(': ping\n\n') } catch { /* ignore */ } }, 20_000)
      req.on('close', () => {
        clearInterval(timer)
        clients.delete(res)
      })
      return
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      json(res, 200, snapshot())
      return
    }
    // ── 新功能的只读 GET 接口 ────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/qa') {
      const entries = state.qa.map((item) => ({
        id: item.id, question: item.question, answer: item.answer,
        keywords: item.keywords, hits: Number(item.hits) || 0, enabled: item.enabled !== false,
        createdAt: item.createdAt, updatedAt: item.updatedAt,
      }))
      json(res, 200, {
        ok: true, entries,
        qa: entries,
        stats: { count: entries.length, enabled: entries.filter((item) => item.enabled).length, hits: entries.reduce((sum, item) => sum + item.hits, 0) },
        state: snapshot(),
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/group-features') {
      json(res, 200, { ok: true, rules: featuresRules(), features: state.groupFeatures, state: snapshot() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/group-rule') {
      const rules = {}
      for (const group of state.groups) {
        const key = `${group.accountId}|${group.groupOpenid}`
        const gkey = groupKey(group.accountId, group.groupOpenid)
        rules[key] = {
          joinAnswer: state.joinAnswers[gkey] ?? { enabled: false, question: '', answer: '' },
          joinLevel: state.joinLevelRules[gkey] ?? { enabled: false, minLevel: 30 },
          welcome: state.groupWelcomes[gkey] ?? { enabled: false, text: '' },
        }
      }
      json(res, 200, {
        ok: true, rules,
        joinAnswers: state.joinAnswers, joinLevelRules: state.joinLevelRules, groupWelcomes: state.groupWelcomes,
        state: snapshot(),
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/moderation') {
      json(res, 200, { ok: true, moderation: { ...state.moderation }, state: snapshot() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/announcements') {
      json(res, 200, { ok: true, announcements: state.announcements, state: snapshot() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/update') {
      json(res, 200, { ok: true, result: {
        current: String(updater.status().current ?? VERSION),
        latest: String(updater.status().latest ?? ''),
        hasUpdate: updater.status().hasUpdate === true,
        notes: String(updater.status().notes ?? ''),
        url: String(updater.status().htmlUrl ?? ''),
        error: String(updater.status().error ?? ''),
      } })
      return
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const body = await readBody(req)

    // ── QA 问答库 ────────────────────────────────────────────────────────
    if (url.pathname === '/api/qa' || url.pathname === '/api/qa/lookup') {
      const action = String(body.action ?? 'list')
      if (url.pathname === '/api/qa/lookup' || action === 'lookup') {
        const question = String(body.question ?? '')
        const match = matchQa(question, { loose: true })
        json(res, 200, { ok: true, match, answer: match ? String(match.entry.answer) : '' })
        return
      }
      if (action === 'add') {
        const entry = normalizeQaEntry({
          question: body.question,
          answer: body.answer,
          keywords: typeof body.keywords === 'string'
            ? body.keywords.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean)
            : body.keywords,
          enabled: body.enabled === undefined ? true : body.enabled === true,
        })
        if (entry.question.length === 0) throw new Error('问题不能为空')
        if (entry.answer.length === 0) throw new Error('答案不能为空')
        const duplicate = state.qa.find((item) => normalizeText(item.question) === normalizeText(entry.question))
        if (duplicate !== undefined) {
          duplicate.answer = entry.answer
          duplicate.keywords = entry.keywords
          duplicate.enabled = entry.enabled
          duplicate.updatedAt = entry.createdAt
          persistNow()
          json(res, 200, { ok: true, entry: duplicate, updated: true, state: snapshot() })
          return
        }
        state.qa.push(entry)
        persistNow()
        json(res, 200, { ok: true, entry, updated: false, state: snapshot() })
        return
      }
      if (action === 'remove') {
        const id = String(body.id ?? '')
        const before = state.qa.length
        state.qa = state.qa.filter((item) => item.id !== id)
        if (state.qa.length === before) throw new Error('没有找到这条问答')
        persistNow()
        json(res, 200, { ok: true, removed: true, state: snapshot() })
        return
      }
      if (action === 'toggle') {
        const entry = state.qa.find((item) => item.id === String(body.id ?? ''))
        if (entry === undefined) throw new Error('没有找到这条问答')
        entry.enabled = body.enabled === undefined ? entry.enabled !== true : body.enabled === true
        persistNow()
        json(res, 200, { ok: true, entry, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, entries: state.qa, qa: state.qa, state: snapshot() })
      return
    }

    // ── 群功能开关 / 入群问答 / 等级 / 欢迎 ──────────────────────────────
    if (url.pathname === '/api/group-features') {
      const action = String(body.action ?? 'list')
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      if (action !== 'save') {
        json(res, 200, { ok: true, rules: featuresRules(), features: state.groupFeatures, state: snapshot() })
        return
      }
      if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
      const patch = body.features !== null && typeof body.features === 'object' ? body.features : body
      const features = setGroupFeatures(accountId, groupOpenid, patch)
      persistNow()
      broadcast()
      json(res, 200, { ok: true, features, rules: featuresRules(), state: snapshot() })
      return
    }

    if (url.pathname === '/api/group-rule') {
      const action = String(body.action ?? 'list')
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const key = groupKey(accountId, groupOpenid)
      if (action !== 'save' && action !== 'level' && action !== 'welcome') {
        json(res, 200, {
          ok: true,
          rules: Object.fromEntries(state.groups.map((group) => [
            `${group.accountId}|${group.groupOpenid}`,
            {
              joinAnswer: state.joinAnswers[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, question: '', answer: '' },
              joinLevel: state.joinLevelRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, minLevel: 30 },
              welcome: state.groupWelcomes[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, text: '' },
            },
          ])),
          joinAnswers: state.joinAnswers,
          joinLevelRules: state.joinLevelRules,
          groupWelcomes: state.groupWelcomes,
          state: snapshot(),
        })
        return
      }
      if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
      let rule = null
      if (action === 'level') {
        const minLevel = Math.max(1, Math.min(300, Math.round(Number(body.minLevel) || 30)))
        rule = { enabled: body.enabled === true, minLevel, updatedAt: new Date().toISOString() }
        state.joinLevelRules[key] = rule
        enableFeature(accountId, groupOpenid, 'joinLevel')
      } else if (action === 'welcome') {
        rule = { enabled: body.enabled === true, text: String(body.text ?? '').slice(0, 2000), updatedAt: new Date().toISOString() }
        state.groupWelcomes[key] = rule
        enableFeature(accountId, groupOpenid, 'welcome')
      } else {
        const incoming = body.joinAnswer ?? body.joinLevel ?? body.welcome ?? body
        if (body.joinAnswer !== undefined && body.joinAnswer !== null && typeof body.joinAnswer === 'object') {
          const answer = String(body.joinAnswer.answer ?? '').trim()
          if (body.joinAnswer.enabled === true && answer.length === 0) throw new Error('请先填写正确答案')
          rule = {
            enabled: body.joinAnswer.enabled === true,
            question: String(body.joinAnswer.question ?? '').slice(0, 200),
            answer: answer.slice(0, 200),
            updatedAt: new Date().toISOString(),
          }
          state.joinAnswers[key] = rule
          enableFeature(accountId, groupOpenid, 'joinAnswer')
        }
        if (body.joinLevel !== undefined && body.joinLevel !== null && typeof body.joinLevel === 'object') {
          const minLevel = Math.max(1, Math.min(300, Math.round(Number(body.joinLevel.minLevel) || 30)))
          rule = { enabled: body.joinLevel.enabled === true, minLevel, updatedAt: new Date().toISOString() }
          state.joinLevelRules[key] = rule
          enableFeature(accountId, groupOpenid, 'joinLevel')
        }
        if (body.welcome !== undefined && body.welcome !== null && typeof body.welcome === 'object') {
          rule = { enabled: body.welcome.enabled === true, text: String(body.welcome.text ?? '').slice(0, 2000), updatedAt: new Date().toISOString() }
          state.groupWelcomes[key] = rule
          enableFeature(accountId, groupOpenid, 'welcome')
        }
        // 顶层简写：answer / question / minLevel / text
        if (incoming === body && (body.answer !== undefined || body.minLevel !== undefined || body.text !== undefined)) {
          if (body.answer !== undefined) {
            const answer = String(body.answer ?? '').trim()
            if (body.enabled === true && answer.length === 0) throw new Error('请先填写正确答案')
            rule = { enabled: body.enabled === true, question: String(body.question ?? '').slice(0, 200), answer: answer.slice(0, 200), updatedAt: new Date().toISOString() }
            state.joinAnswers[key] = rule
            enableFeature(accountId, groupOpenid, 'joinAnswer')
          }
          if (body.minLevel !== undefined) {
            const minLevel = Math.max(1, Math.min(300, Math.round(Number(body.minLevel) || 30)))
            rule = { enabled: body.enabled === true, minLevel, updatedAt: new Date().toISOString() }
            state.joinLevelRules[key] = rule
            enableFeature(accountId, groupOpenid, 'joinLevel')
          }
          if (body.text !== undefined) {
            rule = { enabled: body.enabled === true, text: String(body.text ?? '').slice(0, 2000), updatedAt: new Date().toISOString() }
            state.groupWelcomes[key] = rule
            enableFeature(accountId, groupOpenid, 'welcome')
          }
        }
        if (rule === null) throw new Error('没有提供要保存的规则')
      }
      persistNow()
      broadcast()
      json(res, 200, { ok: true, rule, rules: Object.fromEntries(state.groups.map((group) => [
        `${group.accountId}|${group.groupOpenid}`,
        {
          joinAnswer: state.joinAnswers[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, question: '', answer: '' },
          joinLevel: state.joinLevelRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, minLevel: 30 },
          welcome: state.groupWelcomes[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, text: '' },
        },
      ])), state: snapshot() })
      return
    }

    // ── 违禁词 ───────────────────────────────────────────────────────────
    if (url.pathname === '/api/moderation') {
      const action = String(body.action ?? 'list')
      if (action === 'save') {
        const words = Array.isArray(body.words)
          ? body.words
          : typeof body.words === 'string' ? body.words.split(/[,，\n]/) : []
        state.moderation = normalizeModeration({
          ...state.moderation,
          ...body,
          words,
        })
        persistNow()
        broadcast()
        json(res, 200, { ok: true, moderation: { ...state.moderation }, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, moderation: { ...state.moderation }, state: snapshot() })
      return
    }

    // ── 定时公告 ─────────────────────────────────────────────────────────
    if (url.pathname === '/api/announcements') {
      const action = String(body.action ?? 'list')
      if (action === 'add') {
        const accountId = String(body.accountId ?? '')
        const groupOpenid = String(body.groupOpenid ?? '').trim()
        if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
        const time = String(body.time ?? '').trim()
        if (!/^\d{2}:\d{2}$/.test(time)) throw new Error('时间格式应为 HH:MM')
        const text = String(body.text ?? '').trim()
        if (text.length === 0) throw new Error('公告内容不能为空')
        const entry = {
          id: String(body.id ?? `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`),
          accountId, groupOpenid, time, text: text.slice(0, 2000),
          enabled: body.enabled === undefined ? true : body.enabled === true,
        }
        const existing = state.announcements.find((item) => item.id === entry.id)
        if (existing !== undefined) Object.assign(existing, entry)
        else state.announcements.push(entry)
        persistNow()
        json(res, 200, { ok: true, entry, state: snapshot() })
        return
      }
      if (action === 'remove') {
        const id = String(body.id ?? '')
        const before = state.announcements.length
        state.announcements = state.announcements.filter((item) => item.id !== id)
        if (state.announcements.length === before) throw new Error('没有找到这条公告')
        persistNow()
        json(res, 200, { ok: true, removed: true, state: snapshot() })
        return
      }
      if (action === 'run' || action === 'send') {
        const results = await runAnnouncements(String(body.id ?? ''))
        json(res, 200, { ok: true, ...results, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, announcements: state.announcements, state: snapshot() })
      return
    }

    // ── 手动发消息 / DeepSeek 代写（本地模板） ───────────────────────────
    if (url.pathname === '/api/send') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const text = String(body.text ?? '').trim()
      if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('账号实例不存在')
      // 发图片：type=1 图片 / 2 视频 / 3 语音 / 4 文件
      if (body.mediaUrl || body.mediaData) {
        const fileType = Math.max(1, Math.min(4, Number(body.mediaType) || 1))
        await bot.sendGroupMedia(groupOpenid, {
          url: String(body.mediaUrl ?? '').trim() || undefined,
          data: String(body.mediaData ?? '') || undefined,
          fileName: String(body.mediaName ?? '').trim() || undefined,
          fileType,
        })
        logEntry({ accountId, accountName: bot.name, groupOpenid, text: `发送媒体（类型 ${fileType}）`, level: 'info', kind: 'manual-media' })
        json(res, 200, { ok: true, sent: true, media: true })
        return
      }
      if (text.length === 0) throw new Error('发送内容不能为空')
      const mention = String(body.mention ?? '').trim()
      if (mention.length > 0) {
        // 带 @ 成员：用 Markdown 发，@ 和文字在一条消息里
        const result = await bot.sendGroupRich(groupOpenid, text, { mention })
        rememberSentMessage(accountId, groupOpenid, result)
      } else {
        const result = await bot.sendGroupText(groupOpenid, text)
        rememberSentMessage(accountId, groupOpenid, result)
      }
      logEntry({ accountId, accountName: bot.name, groupOpenid, text, level: 'info', kind: 'manual-send' })
      persist()
      json(res, 200, { ok: true, sent: true })
      return
    }

    // ── 群成员列表（本地记录） ────────────────────────────────────────────
    if (url.pathname === '/api/members') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const group = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      json(res, 200, {
        ok: true,
        members: Array.isArray(group?.memberList) ? group.memberList : [],
        syncedAt: String(group?.membersSyncedAt ?? ''),
        state: snapshot(),
      })
      return
    }

    // ── 群成员同步（OneBot / 官方接口） ────────────────────────────────────
    if (url.pathname === '/api/members-sync') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('账号实例不存在')
      const groupId = resolveNapcatGroupId(groupOpenid)
      let members = []
      let via = ''
      if (groupId.length > 0 && onebot.status.channelConnected === true) {
        try {
          const list = await onebot.call('get_group_member_list', { group_id: Number(groupId) }, 20_000)
          if (Array.isArray(list)) {
            members = list.map((item) => ({
              userId: String(item.user_id ?? ''),
              openid: '',
              name: String(item.card || item.nickname || ''),
              nickname: String(item.nickname ?? ''),
              card: String(item.card ?? ''),
              role: String(item.role ?? 'member'),
              level: Number(item.level) || 0,
            }))
            via = 'onebot'
          }
        } catch (error) {
          logger.warn(`OneBot 拉群成员失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (members.length === 0) {
        // 退回官方接口（需要「获取群成员列表」权限）
        try {
          const result = await bot.api('GET', `/v2/groups/${encodeURIComponent(groupOpenid)}/members?limit=200`)
          const list = Array.isArray(result?.members) ? result.members : []
          members = list.map((item) => ({
            userId: '',
            openid: String(item.member_openid ?? ''),
            name: String(item.username ?? ''),
            nickname: String(item.username ?? ''),
            card: '',
            role: String(item.member_role ?? 'member'),
            level: 0,
          }))
          via = 'official'
        } catch (error) {
          json(res, 200, {
            ok: false, members: [], via: '',
            error: `拉群成员失败：${error instanceof Error ? error.message : String(error)}`,
            state: snapshot(),
          })
          return
        }
      }
      // 写进群记录，供「全员禁言」等使用
      const group = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      if (group !== undefined) {
        group.members = members.map((item) => item.openid || item.userId).filter(Boolean)
        group.memberList = members
        group.membersSyncedAt = new Date().toISOString()
        persist()
      }
      logEntry({
        accountId, accountName: bot.name, groupOpenid,
        text: `同步群成员：${members.length} 人（${via === 'onebot' ? 'OneBot' : '官方接口'}）`,
        level: 'info', kind: 'members-sync',
      })
      json(res, 200, { ok: true, members, via, count: members.length, state: snapshot() })
      return
    }
    if (url.pathname === '/api/generate') {
      const topic = String(body.topic ?? '').trim()
      let text = ''
      if (topic.length > 0) {
        const match = matchQa(topic, { loose: true })
        if (match !== null) text = String(match.entry.answer)
      }
      if (text.length === 0 && state.qa.length > 0) {
        const enabled = state.qa.filter((item) => item.enabled !== false)
        const pool = enabled.length > 0 ? enabled : state.qa
        const pick = pool[Math.floor(Math.random() * pool.length)]
        text = `关于「${pick.question}」：${pick.answer}`
      }
      if (text.length === 0) {
        text = `今天是 ${new Date().toLocaleDateString('zh-CN')}，${topic || '新的一天'}，大家怎么看？`
      }
      json(res, 200, { ok: true, text: text.slice(0, 1500) })
      return
    }

    // ── 检查更新 ─────────────────────────────────────────────────────────
    if (url.pathname === '/api/update') {
      const action = String(body.action ?? 'check')
      if (action === 'update') {
        const info = await updater.refresh({ download: true })
        json(res, 200, { ok: true, result: {
          current: String(info.current ?? VERSION), latest: String(info.latest ?? ''),
          hasUpdate: info.hasUpdate === true, notes: String(info.notes ?? ''),
          url: String(info.htmlUrl ?? ''), error: String(info.error ?? ''), path: String(info.path ?? ''),
        } })
        return
      }
      const info = updater.status()
      json(res, 200, { ok: true, result: {
        current: String(info.current ?? VERSION), latest: String(info.latest ?? ''),
        hasUpdate: info.hasUpdate === true, notes: String(info.notes ?? ''),
        url: String(info.htmlUrl ?? ''), error: String(info.error ?? ''),
      } })
      return
    }

    // ── 撤回消息 ─────────────────────────────────────────────────────────
    if (url.pathname === '/api/recall') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const messageId = String(body.messageId ?? '').trim()
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('找不到这个机器人账号')
      if (groupOpenid.length === 0) throw new Error('缺少群')
      const result = await recallMessage({ bot, accountId, groupOpenid, messageId, via: String(body.via ?? '') })
      persist()
      json(res, 200, { ok: result.recalled, ...result, state: snapshot() })
      return
    }

    // ── OneBot 消息缓存（撤回他人消息时选消息用） ──────────────────────────
    if (url.pathname === '/api/onebot-cache') {
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const groupId = resolveNapcatGroupId(groupOpenid)
      if (groupId.length === 0) {
        json(res, 200, { ok: false, error: '这个群还没对上 OneBot 群号（需要 OneBot 消息通道在线，且群里有过消息）', messages: [], state: snapshot() })
        return
      }
      const list = onebot.cache.get(groupId) ?? []
      json(res, 200, {
        ok: true,
        groupId,
        messages: list.slice(-40).reverse().map((item) => ({
          messageId: item.messageId, userId: item.userId, nickname: item.nickname,
          text: item.rawMessage.slice(0, 120), at: new Date(item.time * 1000).toISOString(),
        })),
        state: snapshot(),
      })
      return
    }

    // ── 面板审批入群申请 ─────────────────────────────────────────────────
    if (url.pathname === '/api/join-approve') {
      const action = String(body.action ?? '')
      const accountId = String(body.accountId ?? '')
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('找不到这个机器人账号')
      const memberOpenid = String(body.memberOpenid ?? '').trim()
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const joinRequestId = String(body.joinRequestId ?? '').trim()
      if (memberOpenid.length === 0 || groupOpenid.length === 0) throw new Error('缺少申请人或群')
      const approve = action === 'approve'
      await bot.approveJoinRequest(groupOpenid, memberOpenid, joinRequestId, approve)
      state.pendingJoins = (state.pendingJoins ?? []).filter((item) => item.id !== String(body.id ?? ''))
      state.history.push({
        at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid, memberOpenid,
        username: String(body.username ?? ''), action: approve ? 'approved' : 'declined',
        reason: '面板审批',
      })
      if (state.history.length > 300) state.history = state.history.slice(-300)
      state.stats[approve ? 'approved' : 'declined'] += 1
      logEntry({ accountId, accountName: bot.name, groupOpenid, text: `面板${approve ? '同意' : '拒绝'} ${memberOpenid}`, level: 'info', kind: 'join-approval' })
      persistNow()
      broadcast()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    // ── 问答触发方式 ─────────────────────────────────────────────────────
    if (url.pathname === '/api/qa-trigger') {
      const mode = String(body.mode ?? '')
      if (!['keyword', 'at', 'both'].includes(mode)) throw new Error('触发方式只能是 keyword / at / both')
      saveConfigPatch({ qaTriggerMode: mode })
      json(res, 200, { ok: true, mode, state: snapshot() })
      return
    }

    // ── 功能完整性自检 ───────────────────────────────────────────────────
    if (url.pathname === '/api/selfcheck') {
      json(res, 200, { ok: true, result: await selfCheck(), state: snapshot() })
      return
    }

    // ── OneBot 自动适配（掉线检测 + 自动重启） ─────────────────────────────
    if (url.pathname === '/api/onebot') {
      const action = String(body.action ?? 'status')
      if (action === 'save') {
        const patch = {}
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
        if (['llbot', 'napcat', 'custom'].includes(String(body.kind ?? ''))) patch.kind = String(body.kind)
        if (body.wsPort !== undefined) patch.wsPort = Math.max(1, Math.min(65535, Number(body.wsPort) || 3002))
        if (typeof body.webuiUrl === 'string') patch.webuiUrl = body.webuiUrl.trim().slice(0, 200)
        if (body.checkIntervalSec !== undefined) patch.checkIntervalSec = Math.max(15, Math.min(3600, Number(body.checkIntervalSec) || 60))
        if (Object.keys(patch).length > 0) saveConfigPatch({ onebot: { ...getConfig().onebot, ...patch } })
        onebot.start()
        // 保存后立刻检测一次，让面板马上看到最新状态
        await onebot.tick()
        json(res, 200, { ok: true, onebot: onebot.snapshot(), state: snapshot() })
        return
      }
      if (action === 'check') {
        const result = await onebot.healthCheck()
        json(res, 200, { ok: true, onebot: result, state: snapshot() })
        return
      }
      if (action === 'restart') {
        const result = await onebot.restart(true)
        json(res, 200, { ok: true, onebot: result, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, onebot: onebot.snapshot(), state: snapshot() })
      return
    }

    if (url.pathname === '/api/account') {
      const action = String(body.action ?? '')
      const accountId = String(body.accountId ?? '')
      if (action === 'start') {
        const result = await startAccount(accountId)
        json(res, 200, { ok: true, account: result, state: snapshot() })
        return
      }
      if (action === 'stop') {
        const result = stopAccount(accountId)
        json(res, 200, { ok: true, account: result, state: snapshot() })
        return
      }
      throw new Error('未知操作')
    }

    if (url.pathname === '/api/config') {
      const patch = {}
      if (typeof body.name === 'string' && typeof body.accountId === 'string') {
        const config = getConfig()
        const accounts = config.accounts.map((item) => (item.id === body.accountId
          ? { ...item, name: body.name.trim().slice(0, 40) || item.name }
          : item))
        patch.accounts = accounts
      }
      if (body.texts !== undefined && typeof body.texts === 'object') {
        if (typeof body.texts.needUsername === 'string') patch.textNeedUsername = body.texts.needUsername.slice(0, 500)
        if (typeof body.texts.userMissing === 'string') patch.textUserMissing = body.texts.userMissing.slice(0, 500)
        if (typeof body.texts.needStar === 'string') patch.textNeedStar = body.texts.needStar.slice(0, 500)
      }
      if (typeof body.githubToken === 'string') patch.githubToken = body.githubToken.trim()
      if (body.clearGithubToken === true) patch.githubToken = ''
      if (typeof body.autoRegisterGroups === 'boolean') patch.autoRegisterGroups = body.autoRegisterGroups
      if (Object.keys(patch).length > 0) saveConfigPatch(patch)
      auditor.github.clearCache()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/account-credentials') {
      // 保存账号凭据：改了就重建实例并按启用状态重连
      const accountId = String(body.accountId ?? '')
      const config = getConfig()
      const target = config.accounts.find((item) => item.id === accountId)
      if (target === undefined) throw new Error('账号不存在')
      const accounts = config.accounts.map((item) => (item.id === accountId
        ? {
          ...item,
          appId: String(body.appId ?? item.appId).trim(),
          appSecret: typeof body.appSecret === 'string' && body.appSecret.length > 0 ? body.appSecret.trim() : item.appSecret,
          enabled: body.enabled === undefined ? item.enabled : body.enabled === true,
        }
        : item))
      saveConfigPatch({ accounts })
      const bot = bots.get(accountId)
      if (bot !== null) bot.stop()
      bots.delete(accountId)
      createBots()
      const saved = getConfig().accounts.find((item) => item.id === accountId)
      if (saved !== undefined && saved.enabled === true && saved.appId.length > 0 && saved.appSecret.length > 0) {
        try {
          await startAccount(accountId)
        } catch (error) {
          logger.warn(`账号 ${accountId} 自动连接失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/group') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      if (accountId.length === 0) throw new Error('缺少账号')
      if (body.action === 'add') {
        if (!/^[A-Za-z0-9_-]{6,}$/.test(groupOpenid)) throw new Error('group_openid 不合法')
        if (findGroup(state, accountId, groupOpenid) !== null) throw new Error('这个群已经登记过了')
        state.groups.push({
          id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          accountId,
          groupOpenid,
          name: String(body.name ?? '').slice(0, 60),
          starEnabled: body.starEnabled === true,
          repoUrl: String(body.repoUrl ?? '').slice(0, 200),
          pageToken: newToken(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      const group = findGroup(state, accountId, groupOpenid)
      if (group === null) throw new Error('这个群还没登记')
      if (body.action === 'save') {
        if (body.starEnabled === true && parseRepo(body.repoUrl) === null) {
          throw new Error('要开启审核就必须填一个合法的 GitHub 项目链接，例如 https://github.com/owner/repo')
        }
        if (body.starEnabled === true && !String(body.repoUrl ?? '').trim().length) {
          throw new Error('要开启审核就必须填项目链接')
        }
        group.starEnabled = body.starEnabled === true
        if (typeof body.repoUrl === 'string') group.repoUrl = body.repoUrl.trim().slice(0, 200)
        if (typeof body.name === 'string') group.name = body.name.trim().slice(0, 60)
        group.updatedAt = new Date().toISOString()
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (body.action === 'remove') {
        state.groups = state.groups.filter((item) => !(item.accountId === accountId && item.groupOpenid === groupOpenid))
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      throw new Error('未知操作')
    }

    if (url.pathname === '/api/test') {
      const username = String(body.username ?? '').trim()
      const repoUrl = String(body.repoUrl ?? '').trim()
      if (username.length === 0) throw new Error('填一个 GitHub username 来测试')
      const parsed = parseRepo(repoUrl)
      if (parsed === null) throw new Error('项目链接格式不对，例如 https://github.com/owner/repo')
      const result = await auditor.test(username, repoUrl)
      json(res, 200, { ok: true, result })
      return
    }

    if (url.pathname === '/api/preview') {
      // 预览提示文案（不发送）
      const config = getConfig()
      const vars = { user: String(body.username ?? 'octocat'), repo: String(body.repoUrl ?? 'https://github.com/owner/repo'), group: String(body.group ?? '示例群'), account: String(body.account ?? '机器人') }
      json(res, 200, {
        ok: true,
        preview: {
          needUsername: renderTemplate(config.textNeedUsername, vars),
          userMissing: renderTemplate(config.textUserMissing, vars),
          needStar: renderTemplate(config.textNeedStar, vars),
        },
      })
      return
    }

    if (url.pathname === '/api/clear-log') {
      state.log = []
      persistNow()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/clear-history') {
      state.history = []
      persistNow()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/rotate-token') {
      const token = newToken()
      saveConfigPatch({ panelToken: token })
      json(res, 200, { ok: true, token })
      return
    }

    json(res, 404, { ok: false, error: 'not found' })
  } catch (error) {
    json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})

function loginPage(supplied) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ Star Bot</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6fb;--card:#fff;--text:#18202b;--muted:#6b7787;--line:#e4e8f0;--accent:#3b6ef6}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1c222b;--text:#eef2f7;--muted:#9aa7b6;--line:#2b3441}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px;max-width:420px;width:100%}
h1{font-size:18px;margin:0 0 6px}p{color:var(--muted);font-size:13px;margin:0 0 16px}
input{width:100%;padding:10px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit;margin-bottom:10px}
button{width:100%;padding:10px;border:0;border-radius:9px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.hint{font-size:12px;color:var(--muted);margin-top:10px}
</style></head><body>
<div class="card">
  <h1>QQ Star Bot 控制面板</h1>
  <p>粘贴面板 token 进入。token 在安装目录的 <code>config.json</code> 里，也可以用启动参数 <code>--token</code> 打印。</p>
  <input id="tk" placeholder="panel token" value="${String(supplied).replace(/[<>&"']/g, '')}">
  <button id="go">进入</button>
  <div class="hint" id="hint"></div>
</div>
<script>
document.getElementById('go').onclick = function () {
  var value = document.getElementById('tk').value.trim();
  if (!value) { document.getElementById('hint').textContent = '先填 token'; return; }
  location.href = '/?token=' + encodeURIComponent(value);
};
</script></body></html>`
}

function panelHtml(token) {
  let template = ''
  try {
    template = readFileSync(join(APP_DIR, 'ui', 'panel.html'), 'utf8')
  } catch (error) {
    return `<!doctype html><meta charset="utf-8"><title>QQ Star Bot</title><body style="font:15px system-ui;padding:40px">面板文件缺失：${error instanceof Error ? error.message : String(error)}</body>`
  }
  return template.replace('__TOKEN__', token)
}

const requestedPort = Number(getConfig().port) || 8899
let actualPort = requestedPort

function listenNext(port, attempt = 0) {
  server.once('error', (error) => {
    if (error?.code === 'EADDRINUSE' && attempt < 10) {
      logger.warn(`端口 ${port} 被占用，换 ${port + 1}`)
      listenNext(port + 1, attempt + 1)
      return
    }
    logger.error(`HTTP 服务启动失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
  server.listen(port, '0.0.0.0', () => {
    actualPort = port
    if (port !== requestedPort) saveConfigPatch({ port })
    logger.info(`QQ Star Bot ${VERSION} 已启动：http://127.0.0.1:${port}/?token=${getConfig().panelToken}`)
    // 自动连已经配置好并且启用的账号
    const config = getConfig()
    for (const profile of config.accounts) {
      if (profile.enabled !== true) continue
      if (!profile.appId || !profile.appSecret) continue
      startAccount(profile.id).catch((error) => {
        logger.warn(`账号 ${profile.name} 启动连接失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
  })
}

listenNext(requestedPort)

process.on('SIGINT', () => {
  for (const bot of bots.values()) bot.stop()
  persistNow()
  process.exit(0)
})
process.on('SIGTERM', () => {
  for (const bot of bots.values()) bot.stop()
  persistNow()
  process.exit(0)
})

export { server, snapshot, extractUsername, loadConfig }
