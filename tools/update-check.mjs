/**
 * 更新检测命令行工具，给 Launcher 调用。
 *
 * 用法：
 *   node tools/update-check.mjs check        → 输出 JSON：{ current, latest, hasUpdate, path, error }
 *   node tools/update-check.mjs download     → 下载更新包并输出 JSON（含 path）
 *   node tools/update-check.mjs apply        → 用下载的更新包静默安装覆盖（调用 setup.exe /silent）
 *
 * 所有输出都是单行 JSON 到 stdout，方便 C# 解析。
 */

import { createUpdater, versionNewer } from '../lib/update.js'
import { readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const APP_DIR = dirname(dirname(fileURLToPath(import.meta.url)))
const VERSION = (() => {
  try { return String(JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8')).version || '1.0.0') } catch { return '1.0.0' }
})()

function tokenFromDsh() {
  const files = [
    join(homedir(), '.dsh', 'qq-free', 'config.json'),
    join(process.env.LOCALAPPDATA || '', 'QQStarBot', 'config.json'),
  ]
  for (const file of files) {
    try {
      if (!existsSync(file)) continue
      const config = JSON.parse(readFileSync(file, 'utf8'))
      const token = String(config.githubToken ?? '').trim()
      if (token.length > 0) return token
    } catch { /* ignore */ }
  }
  return ''
}

const updater = createUpdater({
  version: VERSION,
  logger: { info() {}, warn() {} },
  getToken: tokenFromDsh,
})

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

async function main() {
  const action = String(process.argv[2] ?? 'check')
  if (action === 'check') {
    // 只看本地 update.json（服务启动时已检测过），没有就现查
    const status = updater.status()
    if (status.checkedAt) {
      out(status)
      return
    }
    out(await updater.checkOnStart())
    return
  }
  if (action === 'refresh') {
    out(await updater.refresh({ download: true }))
    return
  }
  if (action === 'download') {
    const latest = await updater.refresh({ download: true })
    out(latest)
    return
  }
  if (action === 'apply') {
    const status = updater.status()
    const path = String(status.path ?? '')
    if (path.length === 0 || !existsSync(path)) {
      out({ ok: false, error: '没有已下载的安装包' })
      return
    }
    // 静默安装覆盖，安装完成后由调用方重启程序
    const result = spawnSync(path, ['/silent'], { windowsHide: true, timeout: 120_000 })
    out({ ok: result.status === 0, status: result.status, path })
    return
  }
  out({ error: `未知操作：${action}` })
}

main().catch((error) => {
  out({ error: error instanceof Error ? error.message : String(error) })
})
