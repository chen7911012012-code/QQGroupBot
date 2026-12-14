/**
 * OneBot 自动适配与看门狗（仅应用程序使用）。
 *
 * 两件事：
 *   1. 看门狗：定期健康检查本机 OneBot（LuckyLillia / NapCat），掉线自动重启。
 *   2. 消息通道：连上 OneBot 的 WebSocket，缓存群里收到的消息 id，
 *      这样「撤回」能撤别人发的消息（官方接口只能撤机器人自己的）。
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
  // 消息通道：连 OneBot 的 WS 用来撤回别人发的消息
  messageChannel: true,
  accessToken: '',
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
      // 消息通道（撤回他人消息用）
      channelConnected: false,
      channelError: '',
      messagesCached: 0,
      groupCount: 0,
      lastGroupSyncAt: '',
      lastGroupSyncError: '',
      // OneBot 自身状态（get_status / get_version_info）：不只是 WS 连接状态
      online: false,
      good: false,
      oneBotStat: null,
      oneBotVersion: null,
      statusAt: '',
    }
    // ── 消息通道状态 ──────────────────────────────────────────────
    this.socket = null
    this.channelRunning = false
    this.channelTimer = null
    this.seq = 0
    this.pending = new Map()
    // 最近收到的群消息：每个群保留最近 N 条，按 message_id / QQ 号 / 昵称查找
    this.cache = new Map()
    this.maxPerGroup = 200
    this.groupSync = { at: 0, running: false, timer: null }
    this.onGroups = null
    this.onNotice = null
    this.onRequest = null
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

  async requestApproval(request, approve = true) {
    const flag = String(request?.flag ?? '').trim()
    if (flag.length === 0) throw new Error('入群申请缺少 flag，不能审批')
    return this.call('set_group_add_request', {
      flag,
      sub_type: String(request?.sub_type ?? 'add'),
      approve,
      comment: approve ? '' : '未满足入群条件',
    }, 20_000)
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
    this.startChannel()
    const opt = this.options()
    const interval = Math.max(15, Number(opt.checkIntervalSec) || 60) * 1000
    this.timer = setInterval(() => {
      this.tick().catch((error) => {
        this.status.lastError = error instanceof Error ? error.message : String(error)
      })
      // OneBot 自身状态（online/good/收发统计）每分钟刷新一次，面板要显示真实状态而不是只看连接
      if (this.status.channelConnected === true) {
        void this.refreshStatus().catch(() => {})
      }
      // 群列表也定期刷新，机器人新加入的群会自动出现
      this.scheduleGroupSync(1000)
    }, interval)
    this.timer.unref?.()
    return this.status
  }

  stop() {
    if (this.timer !== null) clearInterval(this.timer)
    this.timer = null
    if (this.groupSync && this.groupSync.timer !== null) clearTimeout(this.groupSync.timer)
    if (this.groupSync) this.groupSync.timer = null
    this.stopChannel()
  }

  snapshot() {
    let cached = 0
    for (const list of this.cache.values()) cached += list.length
    return { ...this.status, messagesCached: cached }
  }

  /** 拉取 OneBot 当前账号加入的全部群（get_group_list）。 */
  async getGroupList() {
    const list = await this.call('get_group_list', {}, 15_000)
    return Array.isArray(list) ? list : []
  }

  /** 启动/重连后自动同步群列表；由上层决定把群登记到哪个官方账号。 */
  scheduleGroupSync(delayMs = 3000) {
    if (this.groupSync.timer !== null) clearTimeout(this.groupSync.timer)
    this.groupSync.timer = setTimeout(() => {
      this.groupSync.timer = null
      void this.syncGroups().catch(() => {})
    }, delayMs)
    this.groupSync.timer.unref?.()
  }

  async syncGroups() {
    const opt = this.options()
    if (opt.groupSyncEnabled === false || this.status.channelConnected !== true) return []
    if (this.groupSync.running) return []
    this.groupSync.running = true
    this.groupSync.at = Date.now()
    try {
      const groups = await this.getGroupList()
      this.status.groupCount = groups.length
      this.status.lastGroupSyncAt = new Date().toISOString()
      this.status.lastGroupSyncError = ''
      if (typeof this.onGroups === 'function') await this.onGroups(groups)
      return groups
    } catch (error) {
      this.status.lastGroupSyncError = error instanceof Error ? error.message : String(error)
      this.logger.warn?.(`同步 OneBot 群列表失败：${this.status.lastGroupSyncError}`)
      return []
    } finally {
      this.groupSync.running = false
    }
  }

  // ── 消息通道：连 OneBot WS，缓存群消息 id（撤回他人消息用） ─────────────
  startChannel() {
    const opt = this.options()
    if (opt.messageChannel !== true) return
    if (this.channelRunning) return
    this.channelRunning = true
    this.connectChannel()
  }

  stopChannel() {
    this.channelRunning = false
    if (this.channelTimer !== null) clearTimeout(this.channelTimer)
    this.channelTimer = null
    if (this.socket !== null) {
      try { this.socket.close() } catch { /* ignore */ }
      this.socket = null
    }
    this.status = { ...this.status, channelConnected: false }
  }

  channelUrl() {
    const opt = this.options()
    const token = String(opt.accessToken ?? '').trim()
    const base = `ws://127.0.0.1:${opt.wsPort}`
    return token.length > 0 ? `${base}/?access_token=${encodeURIComponent(token)}` : base
  }

  connectChannel() {
    if (!this.channelRunning) return
    if (typeof globalThis.WebSocket !== 'function') {
      this.status = { ...this.status, channelConnected: false, channelError: '当前运行时不支持 WebSocket' }
      return
    }
    let socket
    try {
      socket = new WebSocket(this.channelUrl())
    } catch (error) {
      this.status = { ...this.status, channelConnected: false, channelError: error instanceof Error ? error.message : String(error) }
      this.scheduleChannelReconnect()
      return
    }
    this.socket = socket
    socket.addEventListener('open', () => {
      this.status = { ...this.status, channelConnected: true, channelError: '' }
      this.logger.info?.(`OneBot 消息通道已连接（ws://127.0.0.1:${this.options().wsPort}）`)
      // 问一下登录信息，确认是哪个号
      this.call('get_login_info', {}).then((info) => {
        if (info && info.user_id) this.status.selfId = String(info.user_id)
        if (info && info.nickname) this.status.selfName = String(info.nickname)
      }).catch(() => {})
      // 问一下 OneBot 自身状态（online/good/收发统计）和实现版本
      this.refreshStatus().catch(() => {})
      // 连上后自动拉群列表，不依赖是否启用看门狗
      this.scheduleGroupSync()
    })
    socket.addEventListener('message', (event) => {
      let payload = null
      try { payload = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)) } catch { return }
      this.handleChannelMessage(payload)
    })
    socket.addEventListener('error', () => {
      this.status = { ...this.status, channelError: 'OneBot 消息通道连接出错' }
    })
    socket.addEventListener('close', () => {
      this.socket = null
      this.status = { ...this.status, channelConnected: false, online: false, good: false }
      if (this.channelRunning) this.scheduleChannelReconnect()
    })
  }

  /**
   * 刷新 OneBot 自身状态（不是 WS 连接状态，也不是看门狗的端口状态）：
   *   get_status → online / good / stat（message_received / message_sent / last_message_time / startup_time）
   *   get_version_info → app_name / app_version / protocol_version
   * 失败时保留上一次的值。
   */
  async refreshStatus() {
    try {
      const data = await this.call('get_status', {}, 8_000)
      const stat = data && typeof data === 'object' ? (data.stat ?? {}) : {}
      this.status = {
        ...this.status,
        online: data?.online === true,
        good: data?.good === true,
        oneBotStat: {
          messageReceived: Number(stat.message_received) || 0,
          messageSent: Number(stat.message_sent) || 0,
          lastMessageTime: Number(stat.last_message_time) || 0,
          startupTime: Number(stat.startup_time) || 0,
        },
        statusAt: new Date().toISOString(),
      }
    } catch {
      // get_status 不被支持时保留旧值
    }
    try {
      const version = await this.call('get_version_info', {}, 8_000)
      if (version && typeof version === 'object') {
        this.status = {
          ...this.status,
          oneBotVersion: {
            appName: String(version.app_name ?? ''),
            appVersion: String(version.app_version ?? ''),
            protocolVersion: String(version.protocol_version ?? ''),
          },
        }
      }
    } catch {
      // 同上
    }
    return this.snapshot()
  }

  scheduleChannelReconnect() {
    if (!this.channelRunning) return
    if (this.channelTimer !== null) clearTimeout(this.channelTimer)
    this.channelTimer = setTimeout(() => {
      this.channelTimer = null
      this.connectChannel()
    }, 8000)
    this.channelTimer.unref?.()
  }

  /** 处理 OneBot 的 WS 帧：先配对 echo（接口返回），再缓存消息事件。 */
  handleChannelMessage(payload) {
    if (payload === null || typeof payload !== 'object') return
    // 接口返回
    if (typeof payload.echo === 'string' && this.pending.has(payload.echo)) {
      const entry = this.pending.get(payload.echo)
      this.pending.delete(payload.echo)
      clearTimeout(entry.timer)
      if (payload.retcode === 0 || payload.retcode === undefined) entry.resolve(payload.data)
      else entry.reject(new Error(String(payload.wording || payload.message || `retcode ${payload.retcode}`)))
      return
    }
    // 消息事件（群消息）
    if (payload.post_type === 'message' && String(payload.message_type ?? '') === 'group') {
      const groupId = String(payload.group_id ?? '')
      const messageId = payload.message_id
      if (groupId.length === 0 || messageId === undefined || messageId === null) return
      const sender = payload.sender ?? {}
      const rawText = String(payload.raw_message ?? '')
      const record = {
        messageId,
        groupId,
        userId: String(sender.user_id ?? payload.user_id ?? ''),
        nickname: String(sender.card || sender.nickname || ''),
        role: String(sender.role ?? 'member'),
        rawMessage: rawText,
        segments: Array.isArray(payload.message) ? payload.message : [],
        time: Number(payload.time) || Math.floor(Date.now() / 1000),
        selfId: String(payload.self_id ?? ''),
      }
      const list = this.cache.get(groupId) ?? []
      list.push(record)
      if (list.length > this.maxPerGroup) list.splice(0, list.length - this.maxPerGroup)
      this.cache.set(groupId, list)
      this.status = { ...this.status, lastMessageAt: new Date().toISOString() }
      // 让上层（比如违禁词）也能拿到这条消息
      if (typeof this.onMessage === 'function') {
        try { this.onMessage(record) } catch { /* ignore */ }
      }
    }
    // 群通知：新成员入群 / 入群申请 / 机器人进群
    if (payload.post_type === 'notice') {
      if (typeof this.onNotice === 'function') {
        try { this.onNotice(payload) } catch { /* ignore */ }
      }
    }
    // 请求事件：入群申请（带 flag，可审批）
    if (payload.post_type === 'request') {
      if (typeof this.onRequest === 'function') {
        try { this.onRequest(payload) } catch { /* ignore */ }
      }
    }
  }

  /** 调 OneBot 接口（WS 请求-响应）。 */
  call(action, params = {}, timeoutMs = 15_000) {
    return new Promise((resolve, reject) => {
      if (this.socket === null || this.socket.readyState !== 1) {
        reject(new Error('OneBot 消息通道未连接（撤回他人消息需要它）'))
        return
      }
      const echo = `qqsb-${Date.now()}-${this.seq += 1}`
      const timer = setTimeout(() => {
        this.pending.delete(echo)
        reject(new Error(`OneBot 接口超时：${action}`))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(echo, { resolve, reject, timer })
      try {
        this.socket.send(JSON.stringify({ action, params, echo }))
      } catch (error) {
        this.pending.delete(echo)
        clearTimeout(timer)
        reject(error)
      }
    })
  }

  /**
   * 撤回一条消息（OneBot 的 delete_msg，能撤别人发的）。
   * @param {number|string} messageId OneBot 的 message_id
   */
  async deleteMessage(messageId) {
    const id = messageId === undefined || messageId === null ? '' : String(messageId).trim()
    if (id.length === 0) throw new Error('缺少 message_id')
    // OneBot 的 id 是整数，传字符串也接受；纯数字时转成 number 更稳
    const value = /^\d+$/.test(id) ? Number(id) : id
    return this.call('delete_msg', { message_id: value })
  }

  /**
   * 在缓存的群消息里找「最近一条符合条件的」。
   *
   * @param {string} groupId QQ 群号
   * @param {{messageId?: string|number, userId?: string, nickname?: string, text?: string}} filter
   */
  findCachedMessage(groupId, filter = {}) {
    const list = this.cache.get(String(groupId)) ?? []
    if (list.length === 0) return null
    const id = filter.messageId === undefined || filter.messageId === null ? '' : String(filter.messageId).trim()
    if (id.length > 0) {
      const hit = list.find((item) => String(item.messageId) === id)
      if (hit !== undefined) return hit
    }
    const userId = String(filter.userId ?? '').trim()
    const nickname = String(filter.nickname ?? '').trim()
    const text = String(filter.text ?? '').trim()
    // 从新到旧找：优先按 QQ 号，其次昵称包含，再其次文本包含
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i]
      if (userId.length > 0 && item.userId === userId) return item
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i]
      if (nickname.length > 0 && item.nickname.includes(nickname)) return item
    }
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i]
      if (text.length > 0 && item.rawMessage.includes(text)) return item
    }
    return null
  }

  /** 该群缓存了多少条、最近一条是什么（面板展示用）。 */
  cacheSummary(groupId) {
    const list = this.cache.get(String(groupId)) ?? []
    return {
      count: list.length,
      latest: list.length > 0 ? { ...list[list.length - 1] } : null,
    }
  }
}
