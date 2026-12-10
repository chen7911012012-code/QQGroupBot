/**
 * OneBot 自动适配与看门狗（仅应用程序使用）。
 *
 * 定期健康检查本机 OneBot（LuckyLillia / NapCat）：
 *   - WS 端口是否在监听（LLBot 3002 / NapCat 3001）
 *   - WebUI 是否能正常响应（防止进程卡死但端口还在）
 * 发现掉线就自动重新启动（调用现成的启动脚本或直接拉起进程），
 * 全程记录状态与重启次数，面板可查看/手动重启。
 *
 * 只用 Node 内置模块。
 */

import { connect as netConnect } from 'node:net'
import { existsSync } from 'node:fs'
import { spawn } from 'node:child_process'

const DEFAULTS = {
  enabled: false,
  kind: 'llbot',                 // llbot | napcat | custom
  wsPort: 3002,
  webuiUrl: 'http://127.0.0.1:3080/',
  checkIntervalSec: 60,
  restartCooldownSec: 120,       // 两次重启之间最少间隔，避免反复重启打断扫码
  // LLBot
  llbotExe: 'C:/Users/Administrator/OneBotAlt/LuckyLillia/LuckyLillia.exe',
  llbotLaunchScript: 'C:/Users/Administrator/OneBotAlt/launch-onebot.ps1',
  llbotWatchdogScript: 'C:/Users/Administrator/OneBotAlt/llbot-watchdog.ps1',
  qqUin: '1174293395',
  // NapCat
  napcatScript: 'C:/Users/Administrator/NapCat/启动-NapCat.cmd',
}

/** TCP 端口是否可连接。 */
function portOpen(host, port, timeoutMs = 900) {
  return new Promise((resolve) => {
    const socket = netConnect(port, host)
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      try { socket.destroy() } catch { /* ignore */ }
      resolve(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

/** HTTP 是否 200。 */
async function httpOk(url, timeoutMs = 5000) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    return response.ok
  } catch {
    return false
  }
}

export class OneBotManager {
  constructor({ config, getConfig, logger } = {}) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => config ?? {}
    this.logger = logger ?? console
    this.timer = null
    this.checking = false
    this.lastRestartAt = 0
    this.status = {
      enabled: false,
      kind: DEFAULTS.kind,
      running: false,
      wsPort: DEFAULTS.wsPort,
      webuiOk: false,
      lastCheckAt: '',
      lastRestartAt: '',
      restarts: 0,
      lastError: '',
      note: '',
    }
  }

  options() {
    const cfg = this.getConfig()
    const saved = cfg.onebot !== null && typeof cfg.onebot === 'object' ? cfg.onebot : {}
    return { ...DEFAULTS, ...saved }
  }

  save(patch) {
    const cfg = this.getConfig()
    const next = { ...(cfg.onebot !== null && typeof cfg.onebot === 'object' ? cfg.onebot : {}), ...patch }
    if (typeof this.saveConfig === 'function') this.saveConfig({ onebot: next })
    return next
  }

  setConfigSaver(fn) {
    this.saveConfig = fn
  }

  async healthCheck() {
    const opt = this.options()
    const ws = await portOpen('127.0.0.1', opt.wsPort)
    const webui = opt.webuiUrl ? await httpOk(opt.webuiUrl) : true
    const running = ws && webui
    this.status = {
      ...this.status,
      enabled: opt.enabled === true,
      kind: opt.kind,
      wsPort: opt.wsPort,
      running,
      webuiOk: webui,
      lastCheckAt: new Date().toISOString(),
      lastError: running ? '' : (!ws ? `OneBot WS 端口 ${opt.wsPort} 未监听` : 'WebUI 无响应（进程可能卡死）'),
    }
    return this.status
  }

  /** 启动 OneBot。优先用现成脚本（能处理登录/端口配置），失败则直接拉起 exe/cmd。 */
  async restart(force = false) {
    const opt = this.options()
    const now = Date.now()
    if (!force && now - this.lastRestartAt < opt.restartCooldownSec * 1000) {
      this.status.note = `重启冷却中（${opt.restartCooldownSec} 秒内已重启过）`
      return { ok: false, ...this.status }
    }
    this.lastRestartAt = now
    let launched = false
    let error = ''
    try {
      const script = opt.kind === 'napcat' ? opt.napcatScript : opt.llbotLaunchScript
      if (script.length > 0 && existsSync(script)) {
        launched = await this.runScript(script)
      }
      if (!launched && opt.kind === 'llbot' && opt.llbotExe.length > 0 && existsSync(opt.llbotExe)) {
        launched = await this.runExe(opt.llbotExe, [
          '--ntqq-mode', 'direct',
          '--ntqq-account', String(opt.qqUin),
          '--onebot-ws-host', '127.0.0.1',
          '--onebot-ws-port', String(opt.wsPort),
        ])
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    }
    this.status = {
      ...this.status,
      restarts: (Number(this.status.restarts) || 0) + (launched ? 1 : 0),
      lastRestartAt: new Date().toISOString(),
      note: launched ? '已自动重启 OneBot，等待上线' : `自动重启失败：${error || '找不到启动脚本或程序'}`,
      lastError: launched ? '' : error,
    }
    this.logger.info?.(`OneBot ${launched ? '已重启' : '重启失败'}：${this.status.note}`)
    return { ok: launched, ...this.status }
  }

  runScript(script) {
    return new Promise((resolve) => {
      try {
        const isPs1 = script.toLowerCase().endsWith('.ps1')
        const child = isPs1
          ? spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Yes'], { windowsHide: true, detached: true, stdio: 'ignore' })
          : spawn('cmd', ['/c', script], { windowsHide: true, detached: true, stdio: 'ignore' })
        child.on('error', () => resolve(false))
        child.on('spawn', () => resolve(true))
        setTimeout(() => resolve(true), 1500)
      } catch {
        resolve(false)
      }
    })
  }

  runExe(exe, args) {
    return new Promise((resolve) => {
      try {
        const child = spawn(exe, args, { windowsHide: true, detached: true, stdio: 'ignore', cwd: exe.substring(0, exe.lastIndexOf(/[\\/]/.test(exe) ? '\\' : '/')) })
        child.on('error', () => resolve(false))
        child.on('spawn', () => resolve(true))
        setTimeout(() => resolve(true), 1500)
      } catch {
        resolve(false)
      }
    })
  }

  /** 一个检查周期：健康 → 不在线则重启。 */
  async tick() {
    if (this.checking) return this.status
    this.checking = true
    try {
      const opt = this.options()
      if (opt.enabled !== true) {
        this.status = { ...this.status, enabled: false, note: '自动适配未开启', lastCheckAt: new Date().toISOString() }
        return this.status
      }
      const before = await this.healthCheck()
      if (!before.running) {
        this.logger.warn?.(`OneBot 不在线：${before.lastError}，尝试自动重启`)
        await this.restart(false)
      } else {
        this.status.note = 'OneBot 在线'
      }
      return this.status
    } finally {
      this.checking = false
    }
  }

  start() {
    this.stop()
    this.tick().catch(() => {})
    const opt = this.options()
    const interval = Math.max(15, Number(opt.checkIntervalSec) || 60) * 1000
    this.timer = setInterval(() => {
      this.tick().catch((error) => {
        this.status.lastError = error instanceof Error ? error.message : String(error)
      })
    }, interval)
    this.timer.unref?.()
    return this.status
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
  }

  snapshot() {
    return { ...this.status }
  }
}
