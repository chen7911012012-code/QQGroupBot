/**
 * GitHub 公开接口：确认用户是否存在、是否给某个项目点过 star。
 *
 * 只用 Node 内置 fetch，不需要 token（填了 token 额度更高）。
 * 结果短时缓存，避免同一个人重复申请把 60 次/小时额度烧光。
 */

const API = 'https://api.github.com'
const USER_TTL = 5 * 60_000
const STAR_TTL = 60_000
const RESERVED = new Set(['orgs', 'features', 'topics', 'about', 'login', 'join', 'sponsors', 'settings', 'pricing', 'marketplace', 'explore', 'notifications', 'search'])

/** GitHub 用户名：1–39 位字母数字，连字符不能出现在首尾。 */
const USERNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/

/** 从 `octocat` / `@octocat` / `github.com/octocat` 里取出用户名。 */
export function normalizeUsername(value) {
  const raw = String(value ?? '').trim()
  if (raw.length === 0) return ''
  const links = /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9-]+)/gi
  let match
  while ((match = links.exec(raw)) !== null) {
    const name = match[1]
    if (!RESERVED.has(name.toLowerCase()) && USERNAME_PATTERN.test(name)) return name
  }
  const tokens = raw.replace(/^@/, '').split(/[\s,，、;；|/]+/).map((item) => item.replace(/^@/, '')).filter(Boolean)
  for (const token of tokens) {
    if (USERNAME_PATTERN.test(token) && !RESERVED.has(token.toLowerCase())) return token
  }
  return ''
}

/**
 * 从入群申请的自由文本里捞 GitHub 用户名。
 * 支持：`octocat`、`我的 GitHub 是 octocat`、`github: octocat`、
 * `github.com/octocat`、`@octocat`。
 */
export function extractUsername(...texts) {
  const list = texts.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
  // 先找链接形式（最明确）
  for (const raw of list) {
    const link = /(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})/i.exec(raw)
    if (link !== null) {
      const name = link[1]
      if (!RESERVED.has(name.toLowerCase()) && USERNAME_PATTERN.test(name)) return name
    }
  }
  // 再找「github 用户名/账号/id: xxx」
  for (const raw of list) {
    const labeled = /github[\s\u3000]*(?:username|user\s*name|user|account|账号|帐号|账户|用户名|id|名)?[\s\u3000]*[:：=]?[\s\u3000]*(?:是|为)?[\s\u3000]*@?([A-Za-z0-9][A-Za-z0-9-]{0,38})/i.exec(raw)
    if (labeled !== null && USERNAME_PATTERN.test(labeled[1]) && !RESERVED.has(labeled[1].toLowerCase())) return labeled[1]
  }
  // 再找显式标注：`用户名：xxx` `账号 xxx` `id: xxx` `username = xxx`
  for (const raw of list) {
    const labeled = /(?:用户名|用户|账号|帐号|账户|username|user\s*name|\bid\b)[\s\u3000]*[:：=]?[\s\u3000]*(?:是|为|叫)?[\s\u3000]*@?([A-Za-z0-9][A-Za-z0-9-]{1,38})/i.exec(raw)
    if (labeled !== null && USERNAME_PATTERN.test(labeled[1]) && !RESERVED.has(labeled[1].toLowerCase())) return labeled[1]
  }
  // 「我是 xxx」「我叫 xxx」
  for (const raw of list) {
    const said = /我(?:的)?[\s\u3000]*(?:是|为|叫|用的?)[\s\u3000]*@?([A-Za-z0-9][A-Za-z0-9-]{1,38})/i.exec(raw)
    if (said !== null && USERNAME_PATTERN.test(said[1]) && !RESERVED.has(said[1].toLowerCase())) return said[1]
  }
  // 再找 @xxx
  for (const raw of list) {
    const at = /@([A-Za-z0-9][A-Za-z0-9-]{0,38})/.exec(raw)
    if (at !== null && USERNAME_PATTERN.test(at[1])) return at[1]
  }
  // 最后：整段就是一个用户名（允许带中文标点）
  for (const raw of list) {
    const bare = raw.replace(/^[\s"'「『(（]+|[\s"'」』)）。，、！？]+$/g, '').trim()
    if (USERNAME_PATTERN.test(bare) && /[A-Za-z]/.test(bare) && !RESERVED.has(bare.toLowerCase())) return bare
  }
  return ''
}

/** 项目链接 → { owner, repo, slug }；支持 owner/repo、git@github.com:owner/repo.git 等。 */
export function parseRepo(value) {
  const raw = String(value ?? '').trim()
  if (raw.length === 0) return null
  let text = raw
    .replace(/^git\+/i, '')
    .replace(/^git@github\.com:/i, 'github.com/')
    .replace(/^ssh:\/\/git@github\.com\//i, 'github.com/')
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
  text = text.replace(/\.git(?:\/)?$/i, '').replace(/\/+$/, '')
  if (!/^github\.com\//i.test(text)) {
    if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text)) text = `github.com/${text}`
    else return null
  }
  const match = /^github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(text)
  if (match === null) return null
  const owner = match[1]
  const repo = match[2].replace(/\.git$/i, '')
  if (owner.length === 0 || repo.length === 0) return null
  if (RESERVED.has(owner.toLowerCase())) return null
  return { owner, repo, slug: `${owner}/${repo}` }
}

export function createGitHubClient({ getToken, logger }) {
  const userCache = new Map()
  const starCache = new Map()
  let remaining = null
  let lastError = ''

  function headers() {
    const token = String(getToken?.() ?? '').trim()
    return {
      accept: 'application/vnd.github+json',
      'user-agent': 'qqstarbot/1.0',
      ...(token.length > 0 ? { authorization: `Bearer ${token}` } : {}),
    }
  }

  async function apiFetch(path) {
    const response = await fetch(`${API}${path}`, { headers: headers(), signal: AbortSignal.timeout(15_000) })
    const left = Number(response.headers.get('x-ratelimit-remaining'))
    if (Number.isFinite(left)) remaining = left
    return response
  }

  function get(map, key, ttl) {
    const hit = map.get(key)
    if (hit === undefined) return null
    if (Date.now() - hit.at > ttl) {
      map.delete(key)
      return null
    }
    return hit.value
  }

  function put(map, key, value, keep = 800) {
    map.set(key, { value, at: Date.now() })
    if (map.size > keep) for (const old of [...map.keys()].slice(0, map.size - keep)) map.delete(old)
  }

  async function checkUser(username) {
    const name = normalizeUsername(username)
    if (name.length === 0) return { exists: false, username: '', error: '用户名格式不对' }
    const cached = get(userCache, name.toLowerCase(), USER_TTL)
    if (cached !== null) return cached
    try {
      const response = await apiFetch(`/users/${encodeURIComponent(name)}`)
      if (response.status === 404) {
        const value = { exists: false, username: name }
        put(userCache, name.toLowerCase(), value)
        return value
      }
      if (!response.ok) {
        lastError = `查询 GitHub 用户失败：HTTP ${response.status}`
        return { exists: false, username: name, error: lastError }
      }
      const profile = await response.json()
      const login = String(profile?.login ?? name)
      const value = {
        exists: true,
        username: login,
        profile: {
          login,
          name: String(profile?.name ?? ''),
          htmlUrl: String(profile?.html_url ?? `https://github.com/${login}`),
          avatarUrl: String(profile?.avatar_url ?? ''),
          publicRepos: Number(profile?.public_repos) || 0,
        },
      }
      put(userCache, name.toLowerCase(), value)
      lastError = ''
      return value
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      logger?.warn?.(`GitHub 用户查询失败：${lastError}`)
      return { exists: false, username: name, error: lastError }
    }
  }

  async function hasStarred(username, repo) {
    const name = normalizeUsername(username)
    if (name.length === 0) return { starred: false, repo: '', error: '用户名格式不对' }
    const parsed = typeof repo === 'string' ? parseRepo(repo) : repo
    if (parsed === null) return { starred: false, repo: '', error: '项目链接格式不对' }
    const key = `${name.toLowerCase()} ${parsed.slug.toLowerCase()}`
    const cached = get(starCache, key, STAR_TTL)
    if (cached !== null) return cached
    try {
      // GitHub 的 /repos/{owner}/{repo}/stargazers/{user} 端点现在恒返回 404，
      // 无法用来判断。改用 /users/{user}/starred 列出该用户 star 过的仓库，
      // 在列表里找目标 slug（大小写不敏感），最多翻 5 页兜底 star 很多的用户。
      const target = parsed.slug.toLowerCase()
      const maxPages = 5
      for (let page = 1; page <= maxPages; page += 1) {
        const response = await apiFetch(`/users/${encodeURIComponent(name)}/starred?per_page=100&page=${page}`)
        if (response.status === 404 && page === 1) {
          const value = { starred: false, repo: parsed.slug }
          put(starCache, key, value)
          return value
        }
        if (response.status === 403 || response.status === 429) {
          lastError = 'GitHub 接口额度用完了，稍后再试（填 GitHub token 可提高额度）'
          return { starred: false, repo: parsed.slug, error: lastError }
        }
        if (!response.ok) {
          lastError = `查询 star 失败：HTTP ${response.status}`
          return { starred: false, repo: parsed.slug, error: lastError }
        }
        const list = await response.json()
        if (!Array.isArray(list)) {
          lastError = '查询 star 返回格式异常'
          return { starred: false, repo: parsed.slug, error: lastError }
        }
        if (list.some((item) => String(item?.full_name ?? '').toLowerCase() === target)) {
          const value = { starred: true, repo: parsed.slug }
          put(starCache, key, value)
          return value
        }
        if (list.length < 100) break
      }
      const value = { starred: false, repo: parsed.slug }
      put(starCache, key, value)
      return value
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      logger?.warn?.(`查询 star 失败：${lastError}`)
      return { starred: false, repo: parsed.slug, error: lastError }
    }
  }

  /** 用户存在 + 是否 star，一次核对。 */
  async function verify(username, repoUrl) {
    const name = normalizeUsername(username)
    if (name.length === 0) return { ok: false, reason: 'empty-username', username: '' }
    const parsed = parseRepo(repoUrl)
    if (parsed === null) return { ok: false, reason: 'bad-repo', username: name }
    const user = await checkUser(name)
    if (user.error !== undefined) return { ok: false, reason: 'network', username: name, repo: parsed.slug, error: user.error }
    if (user.exists !== true) return { ok: false, reason: 'user-missing', username: name, repo: parsed.slug }
    const starred = await hasStarred(user.username, parsed)
    if (starred.error !== undefined) return { ok: false, reason: 'network', username: user.username, repo: parsed.slug, error: starred.error }
    return {
      ok: starred.starred === true,
      reason: starred.starred === true ? 'starred' : 'not-starred',
      username: user.username,
      repo: parsed.slug,
      profile: user.profile,
    }
  }

  return {
    verify,
    checkUser,
    hasStarred,
    status: () => ({ remaining, lastError, users: userCache.size, stars: starCache.size }),
    clearCache: () => {
      userCache.clear()
      starCache.clear()
    },
    parseRepo,
    extractUsername,
    normalizeUsername,
  }
}
