/**
 * 把 QQ Star Bot 应用源码同步到独立 GitHub 仓库。
 *
 * 不依赖 git：走 Contents API，逐文件比较 blob SHA，有变化才提交。
 * token 从 DSH 配置里读（和插件共用），仓库 chen7911012012-code/qqstarbot。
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
const REPO = 'qqstarbot'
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

function blobSha(buffer) {
  return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')
}

function collect(dir, base = '') {
  const files = []
  const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'payload', '.DS_Store'])
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue
    if (entry.name.endsWith('.log') || entry.name.endsWith('.tmp')) continue
    const rel = base ? `${base}/${entry.name}` : entry.name
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) files.push(...collect(abs, rel))
    else if (entry.isFile()) files.push(rel)
  }
  return files
}

async function existsRepo() {
  const response = await fetch(`https://api.github.com/repos/${OWNER}/${REPO}`, { headers: HEADERS })
  return response.status === 200
}

async function createRepo() {
  const response = await fetch('https://api.github.com/user/repos', {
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

async function syncFile(relative, buffer) {
  const url = `${API}/${relative.split('/').map(encodeURIComponent).join('/')}`
  const existing = await fetch(url, { headers: HEADERS })
  let sha = ''
  if (existing.ok) {
    const data = await existing.json()
    sha = String(data.sha ?? '')
    if (sha === blobSha(buffer)) return { skipped: true }
  } else if (existing.status !== 404) {
    throw new Error(`读取 ${relative} 失败：HTTP ${existing.status}`)
  }
  const response = await fetch(url, {
    method: 'PUT',
    headers: { ...HEADERS, 'content-type': 'application/json' },
    body: JSON.stringify({
      message: `sync: ${relative} (${new Date().toISOString().slice(0, 19)}Z)`,
      content: buffer.toString('base64'),
      ...(sha ? { sha } : {}),
      branch: BRANCH,
    }),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`提交 ${relative} 失败：HTTP ${response.status} ${text.slice(0, 160)}`)
  }
  return { ok: true }
}

async function main() {
  if (!await existsRepo()) await createRepo()
  // 等自动初始化的 main 分支就绪
  await new Promise((resolve) => setTimeout(resolve, 2000))

  const targets = []
  // 应用本体
  for (const rel of collect(ROOT)) targets.push({ rel, root: ROOT })
  // 安装器源码和构建脚本（不带 dist / build / payload）
  if (existsSync(SETUP_ROOT)) {
    for (const rel of collect(SETUP_ROOT)) {
      if (rel.startsWith('src/') || rel === 'build.mjs' || rel === 'README.md') {
        targets.push({ rel: `setup/${rel}`, root: SETUP_ROOT })
      }
    }
  }

  let changed = 0
  let failed = 0
  for (const { rel, root } of targets) {
    const absolute = join(root, rel)
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue
    try {
      const result = await syncFile(rel, readFileSync(absolute))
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
  if (failed > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
