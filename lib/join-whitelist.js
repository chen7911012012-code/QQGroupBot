/**
 * 名单链接自动同意入群：给一个链接，链接里放允许入群的 QQ 号（随时会更新）。
 *
 * 规则（每个群一份，互不影响）：
 *   - 链接内容里的 QQ 号 = 名单；申请人 QQ 号在名单里 → 自动同意入群；
 *   - 不在名单里 → 什么都不做，继续走原来的流程（问答 / 等级 / star / 转人工）；
 *   - 每次入群申请都拉一次最新名单（只做 2 秒合并），保证「链接改了马上生效」；
 *     另有后台定时预热，避免第一个申请人等太久；
 *   - 链接拉取失败时沿用上一次成功的名单，不会因为链接抽风把人挡在外面。
 *
 * 链接格式不挑：纯文本（每行一个 / 逗号空格分隔）、JSON 数组、JSON 对象、
 * HTML 页面都行，统一按「从文本里捞出 5–12 位数字」解析。
 *
 * 只依赖 node 内置 fetch。
 *
 * @module qqstarbot/join-whitelist
 */

const FETCH_TIMEOUT_MS = 15_000
const MAX_BYTES = 2 * 1024 * 1024
/**
 * 同一个链接两次拉取之间的最小间隔。
 * 名单是「随时更新」的，所以每次入群申请都要拿最新的；
 * 但连续来一堆申请时不能把链接打成 ddos，2 秒内复用同一个结果。
 */
const MIN_REFRESH_GAP_MS = 2_000
/** 缓存里最多留多少个不同链接（群很多、链接又常改时防止无限增长） */
const MAX_CACHE_ENTRIES = 200

/** 从任意文本里捞出 QQ 号（5–12 位数字，前后不能紧挨数字）。 */
export function extractQQNumbers(input) {
  const found = new Set()
  const push = (value) => {
    const qq = String(value ?? '').trim()
    if (/^\d{5,12}$/.test(qq)) found.add(qq)
  }
  const raw = String(input ?? '')
  // 先按 JSON 解析（数组 / 对象 / 数组套对象都能吃到）
  let parsed = null
  const text = raw.trim()
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (parsed !== null) {
    const walk = (node, depth) => {
      if (depth > 6 || node === null || node === undefined) return
      if (typeof node === 'number') { push(node); return }
      if (typeof node === 'string') {
        const direct = node.trim()
        if (/^\d{5,12}$/.test(direct)) push(direct)
        else for (const hit of direct.matchAll(/(?<!\d)(\d{5,12})(?!\d)/g)) push(hit[1])
        return
      }
      if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return }
      if (typeof node === 'object') { for (const value of Object.values(node)) walk(value, depth + 1) }
    }
    walk(parsed, 0)
  }
  if (found.size === 0) {
    for (const hit of raw.matchAll(/(?<!\d)(\d{5,12})(?!\d)/g)) push(hit[1])
  }
  return found
}

export function createJoinWhitelist({ getConfig, getRules, logger, fetchImpl }) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch
  /** 链接 → { numbers, fetchedAt, attemptedAt, ok, error }；按链接缓存，多个群共用同一个链接时不重复拉 */
  const cache = new Map()
  const inflight = new Map()
  let refreshCount = 0

  function intervalMinutes() {
    const value = typeof getConfig === 'function' ? getConfig() : {}
    return Math.max(1, Math.min(1440, Number(value?.joinWhitelistIntervalMinutes) || 5))
  }

  function rules() {
    const value = typeof getRules === 'function' ? getRules() : {}
    return value !== null && typeof value === 'object' ? value : {}
  }

  /** 某个群的白名单配置：没配 / 没开 / 没填链接都返回 null。 */
  function ruleFor(groupOpenid) {
    const rule = rules()[String(groupOpenid ?? '')]
    if (!rule || rule.enabled !== true) return null
    const url = String(rule.url ?? '').trim()
    if (url.length === 0) return null
    // 名单外怎么处理：ignore=不管（默认）/ reject=自动拒绝
    return { enabled: true, url, outside: rule.outside === 'reject' ? 'reject' : 'ignore' }
  }

  function entryFor(url) {
    return cache.get(url) ?? { numbers: new Set(), fetchedAt: 0, attemptedAt: 0, ok: false, error: '' }
  }

  function trimCache() {
    if (cache.size <= MAX_CACHE_ENTRIES) return
    // 先丢最久没成功拉过的（Map 保持插入顺序，这里按 fetchedAt 排一下）
    const stale = [...cache.entries()]
      .sort((left, right) => (left[1].fetchedAt || 0) - (right[1].fetchedAt || 0))
      .slice(0, cache.size - MAX_CACHE_ENTRIES)
    for (const [url] of stale) cache.delete(url)
  }

  async function pull(url) {
    if (typeof doFetch !== 'function') throw new Error('当前运行时不支持 fetch')
    const response = await doFetch(url, {
      headers: {
        // 名单链接多半是静态文件 / 文档，带个 UA 和 no-cache 更稳
        'user-agent': 'dsh-qq-free-join-whitelist',
        accept: 'text/plain, application/json, text/html, */*',
        'cache-control': 'no-cache',
        pragma: 'no-cache',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const text = await response.text()
    if (text.length > MAX_BYTES) throw new Error('名单文件过大（超过 2MB）')
    return extractQQNumbers(text)
  }

  /** 强制刷新某个链接（主网页/面板「立即刷新」和定时器都走这里）。 */
  async function refresh(url) {
    const target = String(url ?? '').trim()
    if (target.length === 0) throw new Error('先填名单链接')
    if (inflight.has(target)) return inflight.get(target)
    const task = (async () => {
      try {
        const numbers = await pull(target)
        cache.set(target, { numbers, fetchedAt: Date.now(), attemptedAt: Date.now(), ok: true, error: '' })
        refreshCount += 1
        trimCache()
        logger.info(`qq-free whitelist: 名单已更新 ${numbers.size} 个 QQ 号（${target}）`)
        return { url: target, count: numbers.size, ok: true, error: '' }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // 拉取失败保留上一次的名单：链接偶尔抽风不该让所有人都进不来
        const previous = entryFor(target)
        cache.set(target, { ...previous, attemptedAt: Date.now(), ok: false, error: message })
        logger.warn(`qq-free whitelist: 名单拉取失败 ${message}（${target}）`)
        throw new Error(`名单拉取失败：${message}`)
      } finally {
        inflight.delete(target)
      }
    })()
    inflight.set(target, task)
    return task
  }

  /** 刷新某个群的名单（群没开 / 没填链接时直接返回 null）。 */
  async function refreshGroup(groupOpenid) {
    const rule = ruleFor(groupOpenid)
    if (rule === null) throw new Error('这个群没开启名单链接自动同意，或还没填名单链接')
    await refresh(rule.url)
    return statusFor(groupOpenid)
  }

  /**
   * 每次判断前拿最新名单，只做 2 秒合并。
   * 刷新失败沿用上一次的名单。
   */
  async function ensureFresh(url) {
    const entry = entryFor(url)
    if (Date.now() - entry.attemptedAt < MIN_REFRESH_GAP_MS) return entry
    try {
      await refresh(url)
    } catch {
      // 刷新失败沿用旧名单（cache 里的 numbers 没被清空）
    }
    return entryFor(url)
  }

  /** 某个群的名单状态（界面展示用）。 */
  function statusFor(groupOpenid) {
    const openid = String(groupOpenid ?? '')
    const raw = rules()[openid]
    const rule = ruleFor(openid)
    const url = rule?.url ?? String(raw?.url ?? '').trim()
    const entry = url.length > 0 ? entryFor(url) : { numbers: new Set(), fetchedAt: 0, ok: false, error: '' }
    return {
      groupOpenid: openid,
      configured: raw !== undefined && raw !== null,
      enabled: rule !== null,
      url,
      count: entry.numbers.size,
      fetchedAt: entry.fetchedAt > 0 ? new Date(entry.fetchedAt).toISOString() : '',
      ok: entry.ok,
      error: entry.error,
    }
  }

  /** 全局状态：刷新间隔 + 每个群一行。 */
  function status() {
    return {
      intervalMinutes: intervalMinutes(),
      refreshes: refreshCount,
      groups: Object.keys(rules())
        .filter((openid) => ruleFor(openid) !== null)
        .map((openid) => statusFor(openid)),
    }
  }

  /** 判断某个 QQ 号是否在这个群的名单里；没开 / 没填 / 没 QQ 号都返回 false。 */
  async function match(groupOpenid, qq) {
    const rule = ruleFor(groupOpenid)
    if (rule === null) return { matched: false, reason: 'disabled', count: 0 }
    const value = String(qq ?? '').trim()
    if (!/^\d{5,12}$/.test(value)) {
      const entry = entryFor(rule.url)
      return { matched: false, reason: 'no-qq', count: entry.numbers.size }
    }
    const entry = await ensureFresh(rule.url)
    if (entry.numbers.has(value)) return { matched: true, reason: 'in-list', count: entry.numbers.size }
    return { matched: false, reason: 'not-in-list', count: entry.numbers.size }
  }

  /** 后台定时预热：按刷新间隔把开着的名单拉一遍，入群申请到来时还会再按需拉一次。 */
  function startTimer() {
    const timer = setInterval(() => {
      const gap = intervalMinutes() * 60_000
      const urls = new Set()
      for (const openid of Object.keys(rules())) {
        const rule = ruleFor(openid)
        if (rule !== null) urls.add(rule.url)
      }
      for (const url of urls) {
        const entry = entryFor(url)
        if (entry.fetchedAt > 0 && Date.now() - entry.fetchedAt < gap) continue
        void refresh(url).catch(() => {})
      }
    }, 30_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }

  /** 规则改了 / 群删了：把那个链接的缓存丢掉，下一次判断立刻重新拉。 */
  function invalidate(url) {
    const target = String(url ?? '').trim()
    if (target.length === 0) cache.clear()
    else cache.delete(target)
  }

  return { status, statusFor, refresh, refreshGroup, ensureFresh, match, startTimer, invalidate, ruleFor }
}
