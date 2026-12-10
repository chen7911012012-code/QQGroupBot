/**
 * 更新检测与自动下载。
 *
 * 每次程序启动时检查 GitHub 仓库最新 Release：
 *   1. 读 https://api.github.com/repos/<owner>/<repo>/releases/latest
 *   2. 比较 tag_name 与本地版本
 *   3. 有新版本就下载安装包到数据目录的 updates/ 下，记录路径
 *   4. 由启动器（Launcher）负责实际替换并重启
 *
 * 只用 Node 内置模块；token 可选（公开仓库不需要，填了可提高额度）。
 */

import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

const OWNER = 'chen7911012012-code'
const REPO = 'QQGroupBot'
const API = `https://api.github.com/repos/${OWNER}/${REPO}`
const UPDATE_FILE = 'update.json'

function homeDir() {
  const env = process.env.QQSTARBOT_HOME
  if (typeof env === 'string' && env.trim().length > 0) return env.trim()
  const local = process.env.LOCALAPPDATA
  if (typeof local === 'string' && local.trim().length > 0) return join(local.trim(), 'QQStarBot')
  return join(homedir(), '.qqstarbot')
}

function versionNumber(value) {
  return String(value ?? '').replace(/^v/i, '').split(/[.-]/).map((n) => Number(n) || 0)
}

export function versionNewer(latest, current) {
  const a = versionNumber(latest)
  const b = versionNumber(current)
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] || 0
    const right = b[i] || 0
    if (left > right) return true
    if (left < right) return false
  }
  return false
}

export function createUpdater({ version, logger, getToken }) {
  const home = homeDir()
  const updatesDir = join(home, 'updates')
  const infoFile = join(home, UPDATE_FILE)
  mkdirSync(updatesDir, { recursive: true })

  function headers() {
    const token = String(getToken?.() ?? '').trim()
    return {
      accept: 'application/vnd.github+json',
      'user-agent': 'QQGroupBot-updater',
      ...(token.length > 0 ? { authorization: `Bearer ${token}` } : {}),
    }
  }

  function readInfo() {
    try {
      if (!existsSync(infoFile)) return null
      const parsed = JSON.parse(readFileSync(infoFile, 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : null
    } catch {
      return null
    }
  }

  function writeInfo(info) {
    writeFileSync(infoFile, `${JSON.stringify(info, null, 2)}\n`, 'utf8')
  }

  /** 查询最新 Release（没有 Release 时退回仓库 README 的 raw 内容里的版本标记）。 */
  async function checkLatest() {
    try {
      const response = await fetch(`${API}/releases/latest`, { headers: headers(), signal: AbortSignal.timeout(15_000) })
      if (response.ok) {
        const release = await response.json()
        const latest = String(release?.tag_name ?? '').trim()
        if (latest.length === 0) throw new Error('Release 没有版本号')
        const asset = (Array.isArray(release.assets) ? release.assets : [])
          .find((item) => String(item?.name ?? '').toLowerCase().endsWith('-setup.exe'))
          || (Array.isArray(release.assets) ? release.assets : [])
            .find((item) => String(item?.name ?? '').toLowerCase().endsWith('.exe'))
        return {
          version: latest,
          publishedAt: String(release?.published_at ?? ''),
          notes: String(release?.body ?? '').slice(0, 2000),
          downloadUrl: asset?.browser_download_url ?? String(release?.html_url ?? ''),
          assetName: String(asset?.name ?? ''),
          hasAsset: asset !== undefined,
          htmlUrl: String(release?.html_url ?? ''),
        }
      }
      // 没有 Release：用 Contents API 读仓库 package.json（api.github.com 比 raw 稳定）
      const contents = await fetch(`${API}/contents/package.json?ref=main`, {
        headers: headers(),
        signal: AbortSignal.timeout(15_000),
      })
      let latest = ''
      if (contents.ok) {
        const file = await contents.json()
        const raw = String(file?.content ?? '').replace(/\s+/g, '')
        try {
          const manifest = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'))
          latest = String(manifest?.version ?? '').trim()
        } catch { /* ignore */ }
      }
      if (latest.length === 0) {
        // 最后兜底：state 或 package.json 里的 version 当作最新（离线时不报致命错）
        throw new Error(`查询更新失败：HTTP ${response.status}（仓库暂无 Release）`)
      }
      return {
        version: `v${latest}`,
        publishedAt: '',
        notes: '',
        downloadUrl: `https://github.com/${OWNER}/${REPO}/releases`,
        assetName: '',
        hasAsset: false,
        htmlUrl: `https://github.com/${OWNER}/${REPO}/releases`,
      }
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error))
    }
  }

  /** 下载安装包，返回本地路径。 */
  async function downloadUpdate(latest) {
    if (!latest.downloadUrl || !/^https?:\/\//.test(latest.downloadUrl)) {
      throw new Error('最新版本没有提供可下载的安装包')
    }
    const name = latest.assetName || `QQGroupBot-Setup-${String(latest.version).replace(/^v/i, '')}.exe`
    const finalPath = join(updatesDir, name)
    const tmpPath = `${finalPath}.downloading`
    // 安装包 30MB+，给 3 分钟；超时就明确告诉用户可以重试或去 GitHub 手动下载，不做无限等待
    const timeoutMs = Number(process.env.QQSTARBOT_UPDATE_TIMEOUT_MS) || 180_000
    let response
    try {
      response = await fetch(latest.downloadUrl, {
        headers: headers(),
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      throw new Error(isTimeout
        ? `下载超时（${Math.round(timeoutMs / 1000)} 秒没下完）。可以点「重新下载」再试一次，或到 GitHub 手动下载：${latest.htmlUrl || `https://github.com/${OWNER}/${REPO}/releases`}`
        : `下载失败：${error instanceof Error ? error.message : String(error)}。可以到 GitHub 手动下载：${latest.htmlUrl || `https://github.com/${OWNER}/${REPO}/releases`}`)
    }
    if (!response.ok) {
      throw new Error(`下载失败：HTTP ${response.status}。可以到 GitHub 手动下载：${latest.htmlUrl || `https://github.com/${OWNER}/${REPO}/releases`}`)
    }
    await new Promise((resolve, reject) => {
      const file = createWriteStream(tmpPath)
      const reader = response.body?.getReader()
      if (!reader) {
        file.end()
        reject(new Error('下载流不可用'))
        return
      }
      const pump = () => reader.read().then(({ done, value }) => {
        if (done) { file.end(); return }
        file.write(Buffer.from(value))
        if (file.bytesWritten > 200 * 1024 * 1024) {
          file.destroy()
          reject(new Error('安装包超过 200MB'))
          return
        }
        pump()
      }).catch((error) => { file.destroy(); reject(error) })
      file.on('finish', resolve)
      file.on('error', reject)
      pump()
    })
    renameSync(tmpPath, finalPath)
    return finalPath
  }

  /**
   * 启动时检查：不是最新就下载并写入 update.json。
   * 返回状态给面板显示；下载失败不阻断程序启动。
   */
  async function checkOnStart() {
    const info = readInfo() || {}
    try {
      const latest = await checkLatest()
      const hasUpdate = versionNewer(latest.version, version)
      info.latest = latest.version
      info.checkedAt = new Date().toISOString()
      info.current = version
      info.hasUpdate = hasUpdate
      info.notes = latest.notes
      info.htmlUrl = latest.htmlUrl
      info.error = ''
      if (hasUpdate && latest.hasAsset) {
        try {
          info.path = await downloadUpdate(latest)
          info.downloadedAt = new Date().toISOString()
          logger?.info?.(`更新已下载：${info.path}`)
        } catch (error) {
          info.path = ''
          info.error = `下载失败：${error instanceof Error ? error.message : String(error)}`
          logger?.warn?.(info.error)
        }
      } else if (hasUpdate) {
        info.path = ''
        logger?.info?.(`发现新版本 ${latest.version}，但 Release 没有安装包，请到 GitHub 下载`)
      } else {
        info.path = ''
      }
    } catch (error) {
      info.error = error instanceof Error ? error.message : String(error)
      info.checkedAt = new Date().toISOString()
      logger?.warn?.(`检查更新失败：${info.error}`)
    }
    writeInfo(info)
    return { ...info }
  }

  /** 面板手动检查/下载。 */
  async function refresh({ download = true } = {}) {
    const latest = await checkLatest()
    const hasUpdate = versionNewer(latest.version, version)
    let path = ''
    let error = ''
    if (hasUpdate && download && latest.hasAsset) {
      try { path = await downloadUpdate(latest) } catch (e) { error = e instanceof Error ? e.message : String(e) }
    }
    const info = {
      current: version,
      latest: latest.version,
      hasUpdate,
      path,
      error,
      notes: latest.notes,
      htmlUrl: latest.htmlUrl,
      checkedAt: new Date().toISOString(),
      downloadedAt: path ? new Date().toISOString() : '',
    }
    writeInfo(info)
    return info
  }

  return {
    checkOnStart,
    refresh,
    status: () => readInfo() || { current: version, latest: '', hasUpdate: false, checkedAt: '' },
    infoFile,
    updatesDir,
  }
}
