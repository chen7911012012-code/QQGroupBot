/**
 * 配置与数据目录。
 *
 * 数据目录优先级：环境变量 QQSTARBOT_HOME → %LOCALAPPDATA%\QQStarBot → ~/.qqstarbot
 * 所有数据都落在本机，安装包不携带任何凭据。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

function resolveHome() {
  const fromEnv = process.env.QQSTARBOT_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv.trim()
  const local = process.env.LOCALAPPDATA
  if (typeof local === 'string' && local.trim().length > 0) return join(local.trim(), 'QQStarBot')
  return join(homedir(), '.qqstarbot')
}

export const HOME = resolveHome()
export const CONFIG_FILE = join(HOME, 'config.json')
export const STATE_FILE = join(HOME, 'state.json')
export const LOG_DIR = join(HOME, 'logs')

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

export function readState() {
  const state = readJson(STATE_FILE, {})
  return {
    groups: Array.isArray(state.groups) ? state.groups.filter((item) => item && typeof item.groupOpenid === 'string') : [],
    history: Array.isArray(state.history) ? state.history.slice(-300) : [],
    log: Array.isArray(state.log) ? state.log.slice(-300) : [],
    stats: state.stats !== null && typeof state.stats === 'object' ? state.stats : { checked: 0, approved: 0, declined: 0, skipped: 0 },
  }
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
