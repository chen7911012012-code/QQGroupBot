/**
 * 把 QQ Star Bot 应用源码同步到独立 GitHub 仓库。
 *
 * 不依赖 git：走 Contents API，逐文件比较 blob SHA，有变化才提交。
 * token 从 DSH 配置里读（和插件共用），仓库 chen7911012012-code/QQGroupBot。
 *
 * 用法：node tools/sync-github.mjs
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SETUP_ROOT = resolve(ROOT, '..', 'qqstarbot-setup')
const OWNER = 'chen7911012012-code'
const REPO = 'QQGroupBot'
const BRANCH = 'main'

function tokenFromDsh() {
  const candidates = [
    join(homedir(), '.dsh', 'qq-free', 'config.json'),
    join(homedir(), '.dsh', 'config.json'),
  ]
  for (const file of candidates) {
    try {
      const config = JSON.parse(readFileSync(file, 'utf8'))
      const token = String(config.githubToken ?? '').trim()
      if (token.length > 0) return token
    } catch { /* ignore */ }
  }
  return ''
}

const TOKEN = process.env.GITHUB_TOKEN || tokenFromDsh()
if (TOKEN.length === 0) {
  console.error('找不到 GitHub token：设置 GITHUB_TOKEN 或在 ~/.dsh/qq-free/config.json 里填 githubToken')
  process.exit(1)
}

const HEADERS = {
  authorization: `Bearer ${TOKEN}`,
  accept: 'application/vnd.github+json',
  'user-agent': 'qqstarbot-sync',
}
const API = `https://api.github.com/repos/${OWNER}/${REPO}/contents`

/** 带超时的 fetch：避免某个请求卡住导致整个同步一直挂着。 */
function fetchWithTimeout(url, options = {}, timeoutMs = 60_000) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) })
}

function blobSha(buffer) {
  return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')
}

function collect(dir, base = '') {
  const files = []
  const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'payload', '.DS_Store', 'updates', 'logs'])
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    if (entry.name.endsWith('.log') || entry.name.endsWith('.tmp')) continue
    // 运行日志 / 数据文件不进仓库
    if (entry.name === 'qq-replies.md' || entry.name === 'state.json' || entry.name === 'config.json' || entry.name === 'update.json') continue
    const rel = base ? `${base}/${entry.name}` : entry.name
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...collect(abs, rel))
    else if (entry.isFile()) files.push(rel)
  }
  return files
}

async function existsRepo() {
  const response = await fetchWithTimeout(`https://api.github.com/repos/${OWNER}/${REPO}`, { headers: HEADERS })
  return response.status === 200
}

async function createRepo() {
  const response = await fetchWithTimeout('https://api.github.com/user/repos', {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({
      name: REPO,
      description: 'QQ 官方机器人入群审核：核对 GitHub username 是否给项目点过 star，通过即自动同意。一个程序可同时登录两个机器人账号。',
      private: false,
      auto_init: true,
      license: 'mit',
    }),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`创建仓库失败：HTTP ${response.status} ${text.slice(0, 200)}`)
  }
  console.log(`已创建公开仓库 https://github.com/${OWNER}/${REPO}`)
}

async function syncFile(relative, buffer, knownSha = undefined) {
  const url = `${API}/${relative.split('/').map(encodeURIComponent).join('/')}`
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  let sha = ''
  if (typeof knownSha === 'string') {
    // 调用方已经从 Git Tree 一次性拿到远端 sha：直接比较，不再逐个文件 GET（220 个文件快很多）
    sha = knownSha
    if (sha.length > 0 && sha === blobSha(buffer)) return { skipped: true }
  } else {
    let existing = await fetchWithTimeout(url, { headers: HEADERS })
    // GitHub 二级限流会返回 403/429：等一会儿再试一次
    if (existing.status === 403 || existing.status === 429) {
      await wait(20_000)
      existing = await fetchWithTimeout(url, { headers: HEADERS })
    }
    if (existing.ok) {
      const data = await existing.json()
      sha = String(data.sha ?? '')
      if (sha === blobSha(buffer)) return { skipped: true }
    } else if (existing.status !== 404) {
      throw new Error(`读取 ${relative} 失败：HTTP ${existing.status}`)
    }
  }
  const put = () => fetchWithTimeout(url, {
    method: 'PUT',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({
      message: `sync: ${relative} (${new Date().toISOString().slice(0, 19)}Z)`,
      content: buffer.toString('base64'),
      ...(sha ? { sha } : {}),
      branch: BRANCH,
    }),
  }, 120_000)
  let response = await put()
  if (response.status === 403 || response.status === 429) {
    await wait(20_000)
    response = await put()
  }
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`提交 ${relative} 失败：HTTP ${response.status} ${text.slice(0, 160)}`)
  }
  return { ok: true }
}

/** 一次性拿远端全部文件的 blob sha（Git Tree API），避免 200+ 次逐文件 GET。 */
async function loadRemoteShas() {
  try {
    const response = await fetchWithTimeout(`https://api.github.com/repos/${OWNER}/${REPO}/git/trees/${BRANCH}?recursive=1`, { headers: HEADERS })
    if (!response.ok) return null
    const data = await response.json()
    const map = new Map()
    for (const item of Array.isArray(data?.tree) ? data.tree : []) {
      if (item && item.type === 'blob' && typeof item.path === 'string') map.set(item.path, String(item.sha ?? ''))
    }
    return map
  } catch {
    return null
  }
}

async function main() {
  console.log(`检查仓库 ${OWNER}/${REPO}…`)
  if (!await existsRepo()) await createRepo()
  console.log('仓库就绪')
  // 等自动初始化的 main 分支就绪
  await new Promise((resolve) => setTimeout(resolve, 2000))
  const remoteShas = await loadRemoteShas()
  console.log(remoteShas ? `远端文件索引 ${remoteShas.size} 个` : '远端文件索引获取失败，退回逐文件比较')

  const targets = []
  // 应用本体
  for (const rel of collect(ROOT)) targets.push({ rel, abs: join(ROOT, rel) })
  console.log(`应用文件 ${targets.length} 个`)
  // 安装器源码和构建脚本（不带 dist / build / payload）
  if (existsSync(SETUP_ROOT)) {
    for (const rel of collect(SETUP_ROOT)) {
      if (rel.startsWith('src/') || rel === 'build.mjs' || rel === 'README.md') {
        targets.push({ rel: `setup/${rel}`, abs: join(SETUP_ROOT, rel) })
      }
    }
  }

  let changed = 0
  let failed = 0
  console.log(`开始同步 ${targets.length} 个文件…`)
  for (const { rel, abs: absolute } of targets) {
    // 有远端索引时只对真正变化的文件请求 API；没有索引时保留间隔避免触发 GitHub 二级限流
    await new Promise((resolve) => setTimeout(resolve, remoteShas ? 80 : 300))
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue
    try {
      const result = await syncFile(rel, readFileSync(absolute), remoteShas ? (remoteShas.get(rel) ?? '') : undefined)
      if (result.ok) {
        changed += 1
        console.log(`  已同步 ${rel}`)
      }
    } catch (error) {
      failed += 1
      console.error(`  失败 ${rel}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  console.log(`同步完成：${changed}/${targets.length} 个文件有更新${failed ? `，${failed} 个失败` : ''}`)

  // 把构建好的安装包上传为 Release 资产，这样程序启动时能自动下载更新
  const version = String(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version || '1.0.0')
  const exeName = `QQGroupBot-Setup-${version}.exe`
  const exePath = join(SETUP_ROOT, 'dist', exeName)
  const fallbackExe = join(SETUP_ROOT, 'dist', 'QQStarBot-Setup-1.0.0.exe')
  const installer = existsSync(exePath) ? exePath : (existsSync(fallbackExe) ? fallbackExe : '')
  if (installer.length > 0) {
    try {
      await uploadRelease(version, installer, exeName)
    } catch (error) {
      console.error(`  更新包上传失败：${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    console.log('  没有找到构建好的安装包，跳过 Release 上传（先运行 setup/build.mjs）')
  }
  if (failed > 0) process.exitCode = 1
}

async function uploadRelease(version, exePath, assetName) {
  const tag = `v${version}`
  const releaseBody = {
    tag_name: tag,
    name: `QQ群管机器人 ${tag}`,
    body: 'Windows 安装版。双击安装即可，程序会自动检测更新。',
    draft: false,
    prerelease: false,
  }
  // 找已有 Release
  let release = null
  const existing = await fetchWithTimeout(`https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${tag}`, { headers: HEADERS })
  if (existing.ok) {
    release = await existing.json()
  } else {
    const created = await fetchWithTimeout(`https://api.github.com/repos/${OWNER}/${REPO}/releases`, {
      method: 'POST',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      body: JSON.stringify(releaseBody),
    })
    if (!created.ok) {
      const text = await created.text()
      throw new Error(`创建 Release 失败：HTTP ${created.status} ${text.slice(0, 160)}`)
    }
    release = await created.json()
    console.log(`  已创建 Release ${tag}`)
  }
  const uploadUrl = String(release?.upload_url ?? '').replace(/\{[^}]+\}/, '')
  const assets = Array.isArray(release?.assets) ? release.assets : []
  const buffer = readFileSync(exePath)
  const sameName = assets.filter((item) => String(item?.name ?? '') === assetName)
  if (sameName.length > 0) {
    // 同名资产可能是旧构建：大小一致才算真的没变，否则删掉旧的重新上传
    const same = sameName.find((item) => Number(item?.size) === buffer.length)
    if (same) {
      console.log(`  Release 已有相同安装包 ${assetName}（${(buffer.length / 1024 / 1024).toFixed(1)} MB），跳过上传`)
      return
    }
    for (const item of sameName) {
      const del = await fetchWithTimeout(`https://api.github.com/repos/${OWNER}/${REPO}/releases/assets/${item.id}`, {
        method: 'DELETE',
        headers: HEADERS,
      })
      console.log(`  删除旧安装包 ${item.name}${del.ok ? '' : `（失败 HTTP ${del.status}）`}`)
    }
  }
  console.log(`  上传安装包 ${assetName}（${(buffer.length / 1024 / 1024).toFixed(1)} MB）…`)
  const response = await fetchWithTimeout(`${uploadUrl}?name=${encodeURIComponent(assetName)}`, {
    method: 'POST',
    headers: { ...HEADERS, 'content-type': 'application/octet-stream' },
    body: buffer,
  }, 300_000)
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`上传安装包失败：HTTP ${response.status} ${text.slice(0, 160)}`)
  }
  console.log(`  安装包已上传：${release.html_url}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
