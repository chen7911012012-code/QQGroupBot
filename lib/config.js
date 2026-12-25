/**
 * 配置与数据目录。
 *
 * 数据目录优先级：环境变量 QQSTARBOT_HOME → %LOCALAPPDATA%\QQStarBot → ~/.qqstarbot
 * 所有数据都落在本机，安装包不携带任何凭据。
 */

import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

function resolveHome() {
  const fromEnv = process.env.QQSTARBOT_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv.trim()
  // 有 D 盘时数据统一放 D:\QQStarBot（以后所有数据都在 D 盘）
  if (process.platform === 'win32' && existsSync('D:\\')) return 'D:\\QQStarBot'
  const local = process.env.LOCALAPPDATA
  if (typeof local === 'string' && local.trim().length > 0) return join(local.trim(), 'QQStarBot')
  return join(homedir(), '.qqstarbot')
}

export const HOME = resolveHome()
export const CONFIG_FILE = join(HOME, 'config.json')
export const STATE_FILE = join(HOME, 'state.json')
export const LOG_DIR = join(HOME, 'logs')

function fileMtime(file) {
  try { return statSync(file).mtimeMs } catch { return 0 }
}

function rewriteHomePaths(file, fromDir, toDir) {
  try {
    if (!existsSync(file)) return
    const raw = readFileSync(file, 'utf8')
    const escapedFrom = JSON.stringify(fromDir).slice(1, -1)
    const escapedTo = JSON.stringify(toDir).slice(1, -1)
    let next = raw.split(escapedFrom).join(escapedTo)
    next = next.split(fromDir).join(toDir)
    next = next.split(fromDir.replace(/\\/g, '/')).join(toDir.replace(/\\/g, '/'))
    if (next !== raw) writeFileSync(file, next, 'utf8')
  } catch {
    // 路径重写失败不影响启动
  }
}

/** 旧数据目录（%LOCALAPPDATA%\QQStarBot / ~/.qqstarbot）：新目录没数据或旧目录更新时复制一次。 */
function migrateLegacyHome() {
  const list = []
  const local = process.env.LOCALAPPDATA
  if (typeof local === 'string' && local.trim().length > 0) list.push(join(local.trim(), 'QQStarBot'))
  list.push(join(homedir(), '.qqstarbot'))
  let best = null
  for (const dir of [...new Set(list.map((item) => resolve(item)))]) {
    if (dir === resolve(HOME)) continue
    const stateFile = join(dir, 'state.json')
    const configFile = join(dir, 'config.json')
    if (!existsSync(stateFile) && !existsSync(configFile)) continue
    const mtime = Math.max(fileMtime(stateFile), fileMtime(configFile))
    if (best === null || mtime > best.mtime) best = { dir, mtime }
  }
  if (best === null) return
  const targetState = join(HOME, 'state.json')
  const targetConfig = join(HOME, 'config.json')
  const targetHasData = existsSync(targetState) || existsSync(targetConfig)
  if (targetHasData && best.mtime <= Math.max(fileMtime(targetState), fileMtime(targetConfig))) return
  try {
    mkdirSync(HOME, { recursive: true })
    cpSync(best.dir, HOME, { recursive: true, force: true })
    rewriteHomePaths(targetState, best.dir, HOME)
    rewriteHomePaths(targetConfig, best.dir, HOME)
  } catch {
    // 复制失败保持旧目录可用
  }
}

if (typeof process.env.QQSTARBOT_HOME !== 'string' || process.env.QQSTARBOT_HOME.trim().length === 0) {
  migrateLegacyHome()
}

mkdirSync(HOME, { recursive: true })
mkdirSync(LOG_DIR, { recursive: true })

export const DEFAULT_CONFIG = {
  port: 8899,
  panelToken: '',
  // 两个机器人账号槽位：appId/appSecret 填进去就能连（不要两个账号填同一组，官方同一 AppID 只能有一个接收方）
  accounts: [
    { id: 'bot1', name: '机器人 1', appId: '', appSecret: '', enabled: true },
    { id: 'bot2', name: '机器人 2', appId: '', appSecret: '', enabled: false },
  ],
  // 拒绝文案模板（占位符：{user} {repo}）
  textNeedUsername: '请填写 GitHub username 后再申请入群（在入群申请的问题里填你的 GitHub 用户名，例如 octocat）。',
  textUserMissing: '没有在 GitHub 上找到用户 {user}，请确认用户名是否正确后重新申请。',
  textNeedStar: '请先给项目点 star：{repo} ，点完后再申请一次入群。',
  // GitHub token 可选：填了额度更高（未鉴权 60 次/小时）
  githubToken: '',
  // 面板按群展示时是否自动登记新群
  autoRegisterGroups: true,
  // 问答库触发方式：keyword=只认关键词；at=只认 @机器人；both=两者都认
  qaTriggerMode: 'both',
  // 公网基础地址（如 https://xxx.ts.net）：入群验证码图片要让 QQ 平台拉得到
  publicBaseUrl: '',
  // Tailscale Funnel：固定用标准 443 + /qqbot，重启后自动指回本机端口
  funnelPort: 443,
  funnelPath: '/qqbot',
  funnelAutoRepair: true,
  // 入群验证失败处理：kick=踢出本群（默认），mute=禁言自定义时长
  joinVerifyFailAction: 'kick',
  joinVerifyMuteMinutes: 60,
  // 入群验证方式：code=回复图片里的 6 位数字（原有），button=点击消息里的数字按钮（新）
  joinVerifyMethod: 'code',
  // 新人入群后：none=不禁言（原有），mute30d=直接禁言 30 天（验证通过自动解禁）
  joinVerifyMuteOnJoin: 'none',
  // 自主发言
  autoIntervalMinutes: 120,
  autoTopics: '今天天气真不错\n有没有人也在摸鱼',
  // 静默时段：这段时间不主动开口
  quietHoursEnabled: true,
  quietHoursStart: '23:00',
  quietHoursEnd: '08:00',
  // 每日主动发言配额（0 = 不限）
  dailyLimit: 20,
  // AI 聊天（OpenAI 兼容接口）
  aiProvider: '',
  aiBaseUrl: 'https://api.deepseek.com',
  aiModel: 'deepseek-chat',
  aiApiKey: '',
  aiPersona: '',
  privateChatEnabled: true,
  // 机器人被拉进新群时先发的提示（只在群里发，私聊不发）
  joinBannerEnabled: true,
  joinBannerText: '请加主人3645411938开启功能',
  // 沉默成员清理
  inactiveCleanupEnabled: false,
  inactiveCleanupDays: 30,
  inactiveCleanupMaxLevel: 1,
  inactiveCleanupTime: '03:00',
  // 回复日志落盘
  replyLogFile: 'qq-replies.md',
  // OneBot 自动适配（仅应用程序）：掉线自动检测并重启
  onebot: {
    enabled: false,
    kind: 'llbot',
    wsPort: 3002,
    webuiUrl: 'http://127.0.0.1:3080/',
    checkIntervalSec: 60,
    restartCooldownSec: 120,
    // 群列表同步：启动后把 OneBot 里的群登记到面板
    groupSyncEnabled: true,
    groupSyncIntervalSec: 300,
    // 绑定到哪个官方机器人账号（空 = 第一个已配置账号）
    accountId: '',
  },
}

function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : fallback
  } catch {
    return fallback
  }
}

export function writeJson(file, value) {
  try {
    const tmp = `${file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

export function newToken(bytes = 12) {
  return randomBytes(bytes).toString('hex')
}

let config = null

export function loadConfig() {
  const raw = readJson(CONFIG_FILE, {})
  const merged = { ...DEFAULT_CONFIG, ...raw }
  if (!Array.isArray(merged.accounts) || merged.accounts.length === 0) merged.accounts = DEFAULT_CONFIG.accounts.map((a) => ({ ...a }))
  // 固定两个槽位，缺的补上（老配置升级）
  while (merged.accounts.length < 2) {
    const index = merged.accounts.length + 1
    merged.accounts.push({ id: `bot${index}`, name: `机器人 ${index}`, appId: '', appSecret: '', enabled: false })
  }
  merged.accounts = merged.accounts.slice(0, 4).map((item, index) => ({
    id: String(item?.id ?? `bot${index + 1}`),
    name: String(item?.name ?? `机器人 ${index + 1}`).slice(0, 40),
    appId: String(item?.appId ?? '').trim(),
    appSecret: String(item?.appSecret ?? '').trim(),
    enabled: item?.enabled === true,
  }))
  merged.port = Math.max(1024, Math.min(65535, Number(merged.port) || 8899))
  merged.githubToken = String(merged.githubToken ?? '')
  merged.funnelPort = Math.max(1, Math.min(65535, Number(merged.funnelPort) || 443))
  merged.funnelPath = String(merged.funnelPath ?? '/qqbot').trim().replace(/^\/+|\/+$/g, '') || 'qqbot'
  if (!String(merged.funnelPath).startsWith('/')) merged.funnelPath = '/' + merged.funnelPath
  const ob = merged.onebot !== null && typeof merged.onebot === 'object' ? merged.onebot : {}
  merged.onebot = {
    ...DEFAULT_CONFIG.onebot,
    ...ob,
    enabled: ob.enabled === true,
    kind: ['llbot', 'napcat', 'custom'].includes(String(ob.kind ?? '')) ? String(ob.kind) : 'llbot',
    wsPort: Math.max(1, Math.min(65535, Number(ob.wsPort) || 3002)),
    groupSyncEnabled: ob.groupSyncEnabled !== false,
    groupSyncIntervalSec: Math.max(60, Math.min(86400, Number(ob.groupSyncIntervalSec) || 300)),
    accountId: String(ob.accountId ?? ''),
  }
  if (String(merged.panelToken ?? '').length < 16) {
    merged.panelToken = newToken()
    writeJson(CONFIG_FILE, merged)
  }
  config = merged
  return config
}

export function getConfig() {
  return config ?? loadConfig()
}

export function saveConfigPatch(patch) {
  const current = getConfig()
  const next = { ...current, ...patch }
  writeJson(CONFIG_FILE, next)
  config = next
  return next
}

export function reloadConfig() {
  config = null
  return loadConfig()
}

// ── 新功能默认值（全部存 state.json，按账号+群隔离用 `${accountId}:${groupOpenid}`） ──
export const GROUP_FEATURE_KEYS = [
  // qq-free 那套 14 个
  'chat', 'auto', 'welcome', 'joinNotice', 'joinRequest', 'joinVerify', 'fortune',
  'moderation', 'linkFilter', 'abuseFilter', 'contentFilter', 'recall', 'checkin',
  // 独立应用扩展的 7 个别名
  'qa', 'autoTalk', 'joinStar', 'joinAnswer', 'joinLevel', 'announce', 'announcement',
]

export function defaultGroupFeatures() {
  const out = {}
  for (const key of GROUP_FEATURE_KEYS) out[key] = false
  return out
}

export function normalizeGroupFeatures(input) {
  const out = defaultGroupFeatures()
  if (input !== null && typeof input === 'object') {
    for (const key of GROUP_FEATURE_KEYS) out[key] = input[key] === true
  }
  return out
}

export function normalizeModeration(input) {
  const raw = input !== null && typeof input === 'object' ? input : {}
  const words = Array.isArray(raw.words)
    ? raw.words.map((item) => String(item ?? '').trim().slice(0, 60)).filter(Boolean).slice(0, 200)
    : []
  const clamp = (value, min, max, fallback) => {
    const n = Math.round(Number(value))
    return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
  }
  return {
    enabled: raw.enabled === true,
    words: [...new Set(words)],
    groups: Array.isArray(raw.groups)
      ? [...new Set(raw.groups.map((item) => String(item ?? '').trim()).filter(Boolean))].slice(0, 200)
      : [],
    muteAfter: clamp(raw.muteAfter, 0, 100, 2),
    kickAfter: clamp(raw.kickAfter, 0, 100, 3),
    muteMinutes: clamp(raw.muteMinutes, 1, 43200, 10),
  }
}

export function normalizeQaEntry(entry) {
  const now = new Date().toISOString()
  return {
    id: String(entry?.id ?? `qa-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`),
    question: String(entry?.question ?? '').trim().slice(0, 500),
    answer: String(entry?.answer ?? '').trim().slice(0, 5000),
    keywords: Array.isArray(entry?.keywords)
      ? entry.keywords.map((item) => String(item ?? '').trim().slice(0, 50)).filter(Boolean).slice(0, 10)
      : [],
    enabled: entry?.enabled !== false,
    hits: Number(entry?.hits) || 0,
    createdAt: typeof entry?.createdAt === 'string' ? entry.createdAt : now,
    updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : now,
  }
}

function normalizeRuleMap(value, fields) {
  const out = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return out
  for (const [key, raw] of Object.entries(value)) {
    if (typeof key !== 'string' || key.length === 0 || raw === null || typeof raw !== 'object') continue
    const rule = { updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString() }
    for (const field of fields) {
      if (field === 'enabled') rule.enabled = raw.enabled === true
      else if (field === 'minLevel') {
        const n = Math.round(Number(raw.minLevel))
        rule.minLevel = Number.isFinite(n) ? Math.max(1, Math.min(300, n)) : 30
      } else if (field === 'muteMinutes') {
        const n = Math.round(Number(raw.muteMinutes))
        rule.muteMinutes = Number.isFinite(n) ? Math.max(1, Math.min(43200, n)) : 60
      } else if (field === 'method') {
        rule.method = raw.method === 'button' ? 'button' : 'code'
      } else if (field === 'muteOnJoin') {
        rule.muteOnJoin = raw.muteOnJoin === 'mute30d' ? 'mute30d' : 'none'
      } else if (field === 'secondEnabled') {
        rule.secondEnabled = raw.secondEnabled === true
      } else rule[field] = String(raw[field] ?? '').slice(0, field === 'text' ? 2000 : 200)
    }
    out[key] = rule
  }
  return out
}

export function readState() {
  const state = readJson(STATE_FILE, {})
  const next = {
    groups: Array.isArray(state.groups) ? state.groups.filter((item) => item && typeof item.groupOpenid === 'string') : [],
    history: Array.isArray(state.history) ? state.history.slice(-300) : [],
    log: Array.isArray(state.log) ? state.log.slice(-300) : [],
    stats: state.stats !== null && typeof state.stats === 'object' ? state.stats : { checked: 0, approved: 0, declined: 0, skipped: 0 },
    qa: Array.isArray(state.qa) ? state.qa.map(normalizeQaEntry).filter((item) => item.question.length > 0 && item.answer.length > 0) : [],
    joinAnswers: normalizeRuleMap(state.joinAnswers, ['enabled', 'question', 'answer']),
    joinLevelRules: normalizeRuleMap(state.joinLevelRules, ['enabled', 'minLevel']),
    // 名单链接自动同意入群（每个群一份：{ enabled, url }，链接里的 QQ 号会随时更新）
    joinWhitelistRules: normalizeRuleMap(state.joinWhitelistRules, ['enabled', 'url', 'outside']),
    groupWelcomes: normalizeRuleMap(state.groupWelcomes, ['enabled', 'text']),
    groupFeatures: {},
    // 入群验证每个群的失败处理：kick=踢出，mute=禁言；method=code 回复数字 / button 点按钮；muteOnJoin=none / mute30d
    joinVerifyRules: normalizeRuleMap(state.joinVerifyRules, ['enabled', 'failAction', 'muteMinutes', 'method', 'muteOnJoin', 'secondEnabled']),
    moderation: normalizeModeration(state.moderation),
    // 违禁词累积次数（key = accountId:groupOpenid:memberOpenid）与事件记录
    moderationStrikes: state.moderationStrikes !== null && typeof state.moderationStrikes === 'object' && !Array.isArray(state.moderationStrikes)
      ? state.moderationStrikes
      : {},
    moderationEvents: Array.isArray(state.moderationEvents)
      ? state.moderationEvents.filter((item) => item && typeof item.at === 'string').slice(-200)
      : [],
    // 每个群最近一条机器人发的消息 id（引用撤回的兜底）
    lastSentMessageId: state.lastSentMessageId !== null && typeof state.lastSentMessageId === 'object' && !Array.isArray(state.lastSentMessageId)
      ? state.lastSentMessageId
      : {},
    // 群 openid → OneBot 群号（撤回他人消息时需要 QQ 群号）
    groupIdMap: state.groupIdMap !== null && typeof state.groupIdMap === 'object' && !Array.isArray(state.groupIdMap)
      ? state.groupIdMap
      : {},
    // 成员 QQ号 ↔ 官方 member_openid 映射（官方不开放时用 OneBot）
    memberIdMap: state.memberIdMap !== null && typeof state.memberIdMap === 'object' && !Array.isArray(state.memberIdMap)
      ? state.memberIdMap
      : {},
    // 签到记录：key = accountId:groupOpenid:memberOpenid
    checkins: state.checkins !== null && typeof state.checkins === 'object' && !Array.isArray(state.checkins)
      ? state.checkins
      : {},
    // 今日运势：key 同上，按日期存
    fortunes: state.fortunes !== null && typeof state.fortunes === 'object' && !Array.isArray(state.fortunes)
      ? state.fortunes
      : {},
    // 屏蔽成员 / 屏蔽 @ 的成员（key = accountId:groupOpenid）
    blockedMembers: state.blockedMembers !== null && typeof state.blockedMembers === 'object' && !Array.isArray(state.blockedMembers)
      ? state.blockedMembers
      : {},
    blockedMentions: state.blockedMentions !== null && typeof state.blockedMentions === 'object' && !Array.isArray(state.blockedMentions)
      ? state.blockedMentions
      : {},
    // 代管
    groupManagers: Array.isArray(state.groupManagers) ? state.groupManagers.slice(-500) : [],
    // 群板块
    boards: Array.isArray(state.boards) ? state.boards.slice(-50) : [],
    // 成员活跃度（沉默清理用）：key = accountId:groupOpenid:userId
    memberActivity: state.memberActivity !== null && typeof state.memberActivity === 'object' && !Array.isArray(state.memberActivity)
      ? state.memberActivity
      : {},
    // 每日配额使用量
    usage: state.usage !== null && typeof state.usage === 'object' && !Array.isArray(state.usage)
      ? state.usage
      : {},
    announcements: Array.isArray(state.announcements)
      ? state.announcements.filter((item) => item && typeof item.id === 'string').slice(-100)
      : [],
    pendingJoins: Array.isArray(state.pendingJoins) ? state.pendingJoins.slice(-500) : [],
    // 机器人被拉进新群时发的「请加主人」提示：key = accountId:groupOpenid，被移出群会清掉（再进群重发）
    joinBanners: state.joinBanners !== null && typeof state.joinBanners === 'object' && !Array.isArray(state.joinBanners)
      ? state.joinBanners
      : {},
  }
  next.groupFeatures = {}
  if (state.groupFeatures !== null && typeof state.groupFeatures === 'object' && !Array.isArray(state.groupFeatures)) {
    for (const [key, raw] of Object.entries(state.groupFeatures)) {
      if (typeof key !== 'string' || key.length === 0) continue
      next.groupFeatures[key] = normalizeGroupFeatures(raw)
    }
  }
  // 老账号下把 starEnabled 同步到 groupFeatures.joinStar（不反向改 starEnabled）
  for (const group of next.groups) {
    const key = groupKey(group.accountId, group.groupOpenid)
    if (!next.groupFeatures[key]) next.groupFeatures[key] = defaultGroupFeatures()
    if (group.starEnabled === true) next.groupFeatures[key].joinStar = true
    group.groupId = String(group.groupId ?? '').trim()
    group.source = ['official', 'onebot', 'both'].includes(String(group.source)) ? String(group.source) : (group.groupId ? 'both' : 'official')
    group.memberCount = Math.max(0, Number(group.memberCount) || 0)
    group.maxMemberCount = Math.max(0, Number(group.maxMemberCount) || 0)
    group.ownerId = String(group.ownerId ?? '')
    group.joinedAt = Math.max(0, Number(group.joinedAt) || 0)
    if (group.groupId && next.groupIdMap[group.groupOpenid] !== group.groupId) next.groupIdMap[group.groupOpenid] = group.groupId
  }
  return next
}

export function saveState(state) {
  writeJson(STATE_FILE, state)
}

export function groupKey(accountId, groupOpenid) {
  return `${accountId}:${groupOpenid}`
}

export function findGroup(state, accountId, groupOpenid) {
  return state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid) ?? null
}

export function upsertGroup(state, accountId, groupOpenid, patch = {}) {
  const existing = findGroup(state, accountId, groupOpenid)
  if (existing !== null) {
    Object.assign(existing, patch, { updatedAt: new Date().toISOString() })
    return existing
  }
  const entry = {
    id: `grp-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
    accountId,
    groupOpenid,
    name: '',
    starEnabled: false,
    repoUrl: '',
    pageToken: newToken(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...patch,
  }
  state.groups.push(entry)
  return entry
}
