/**
 * QQ 官方机器人单账号连接器。
 *
 * 一个 BotAccount 实例 = 一个 AppID/AppSecret = 一条 WebSocket 网关连接。
 * 程序里同时跑多个实例（两个机器人账号各自独立），互不影响：
 * 各连各的网关、各用各的 access_token、各自的群列表与状态。
 *
 * 事件只关心入群申请（GROUP_JOIN_REQUEST）；收到后交给上层做 GitHub star 核对。
 */

const INTENT_GROUP_MEMBER = 1 << 24
const INTENT_GROUP_AND_C2C = 1 << 25
// 按钮回调（INTERACTION_CREATE）需要单独订阅；没开通权限的机器人带上它会被网关断开，
// 连接被拒时自动去掉这一位重连（见 socket close 处理）。
const INTENT_INTERACTION = 1 << 26
const INTENTS = INTENT_GROUP_MEMBER | INTENT_GROUP_AND_C2C | INTENT_INTERACTION

const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const DEFAULT_API_BASE = 'https://api.sgroup.qq.com'

export const EVENTS = {
  ready: 'ready',
  joinRequest: 'joinRequest',
  memberAdd: 'memberAdd',
  groupMessage: 'groupMessage',
  privateMessage: 'privateMessage',
  interaction: 'interaction',
  error: 'error',
  state: 'state',
  log: 'log',
}

function stripMentions(text) {
  return String(text ?? '')
    .replace(/<qqbot-at-user\b[^>]*\/?>/gi, '')
    .replace(/<qqbot-at-everyone\b[^>]*\/?>/gi, '')
    .replace(/<@!?[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export class BotAccount extends EventTarget {
  constructor(profile, options = {}) {
    super()
    this.id = String(profile.id)
    this.name = String(profile.name || profile.id)
    this.appId = String(profile.appId || '').trim()
    this.appSecret = String(profile.appSecret || '').trim()
    this.apiBase = String(options.apiBase || DEFAULT_API_BASE).replace(/\/+$/, '')
    this.logger = options.logger ?? console
    this.token = ''
    this.tokenExpiresAt = 0
    this.socket = null
    this.heartbeat = null
    this.running = false
    this.intents = INTENTS
    this.status = {
      state: 'stopped',
      lastError: '',
      connectedAt: '',
      lastEventAt: '',
      lastEventType: '',
      // 互动事件（按钮回调）是否可用：网关拒绝 INTERACTION 意图时降级为 false
      interactionAvailable: true,
      lastInteractionAt: '',
      frames: 0,
      joinRequests: 0,
      botInfo: null,
    }
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }))
  }

  setStatus(patch) {
    this.status = { ...this.status, ...patch }
    this.emit(EVENTS.state, { ...this.status })
  }

  log(text, ok = true) {
    this.logger.info?.(`[${this.name}] ${text}`)
    this.emit(EVENTS.log, { at: new Date().toISOString(), accountId: this.id, accountName: this.name, text, ok })
  }

  configured() {
    return this.appId.length > 0 && this.appSecret.length > 0
  }

  async getAccessToken(force = false) {
    if (!this.configured()) throw new Error('还没有填写 AppID / AppSecret')
    if (!force && this.token.length > 0 && this.tokenExpiresAt > Date.now() + 60_000) return this.token
    const response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'qqstarbot/1.0' },
      body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { body = null }
    if (!response.ok || body === null || typeof body.access_token !== 'string') {
      const detail = body === null ? text.slice(0, 200) : JSON.stringify(body).slice(0, 200)
      throw new Error(`获取 access_token 失败（HTTP ${response.status}）：${detail || '响应为空'}`)
    }
    this.token = body.access_token
    this.tokenExpiresAt = Date.now() + (Number(body.expires_in) || 7200) * 1000
    return this.token
  }

  async api(method, path, payload) {
    const token = await this.getAccessToken()
    const response = await fetch(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `QQBot ${token}`,
        'content-type': 'application/json',
        'user-agent': 'qqstarbot/1.0',
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.timeout(20_000),
    })
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { body = null }
    if (!response.ok) {
      const code = body?.code ?? body?.err_code
      const message = body?.message || text.slice(0, 200) || response.statusText
      const hint = code === 40103011 || code === 40103012 ? '（需要群主在群里给机器人打开对应权限）' : ''
      throw new Error(`接口失败：HTTP ${response.status} ${message}${code !== undefined ? `（${code}）` : ''}${hint}`)
    }
    return body ?? {}
  }

  /** 同意 / 拒绝入群申请。 */
  async approveJoinRequest(groupOpenid, memberOpenid, joinRequestId, approve = true) {
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/approval_join_request/${encodeURIComponent(memberOpenid)}`, {
      op: approve ? 'approve' : 'decline',
      ...(joinRequestId ? { join_request_id: joinRequestId } : {}),
      ...(approve ? {} : { reject_reason: '未满足入群条件' }),
    })
  }

  /**
   * 被动回复的序号：同一条 msg_id 每回一条都要自增，
   * 相同的 msg_id + msg_seq 平台会判重复发送直接失败（40054005）。
   */
  nextMsgSeq(msgId) {
    const key = String(msgId ?? '')
    if (key.length === 0) return 1
    if (this.msgSeq == null) this.msgSeq = new Map()
    const next = (Number(this.msgSeq.get(key)) || 0) + 1
    this.msgSeq.set(key, next)
    if (this.msgSeq.size > 500) this.msgSeq.delete(this.msgSeq.keys().next().value)
    return next
  }

  /**
   * 被动回复的公共字段：`msg_id` 只让它成为「回这条消息」，
   * 真正在客户端画出引用气泡的是 `message_reference.message_id`，
   * 而且那个值必须是索引 `REFIDX_…`（用户消息取事件的 msg_idx，机器人自己发的取响应 ext_info.ref_idx），
   * 不是 `ROBOT1.0_…` 这种消息 id。
   */
  passiveFields(msgId, reference) {
    const id = String(msgId ?? '').trim()
    if (id.length === 0) return {}
    const ref = String(reference ?? '').trim()
    return {
      msg_id: id,
      msg_seq: this.nextMsgSeq(id),
      ...(ref.length > 0 ? { message_reference: { message_id: ref } } : {}),
    }
  }

  /** 给群发一条消息（群内提示用）。 */
  async sendGroupText(groupOpenid, text, options = {}) {
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
      content: String(text).slice(0, 1500),
      msg_type: 0,
      ...this.passiveFields(options.msgId, options.reference),
    })
  }

  /**
   * 发一条 Markdown 消息：文字 + 图片放在**同一条**里。
   *
   * QQ 的 Markdown 图片写法是 `![说明 #宽px #高px](url)`，宽度不写手机上不渲染。
   * 不支持 markdown 的环境（或平台拒收）会退回纯文本，至少文字能到。
   *
   * @param {string} groupOpenid
   * @param {string} text 正文
   * @param {{url?:string, width?:number, height?:number, alt?:string, mention?:string, msgId?:string, reference?:string}} options
   */
  async sendGroupRich(groupOpenid, text, options = {}) {
    const mention = String(options.mention ?? '').trim()
    const url = String(options.url ?? '').trim()
    const body = String(text ?? '').trim()
    // 正文里的单换行在 QQ Markdown 里不会换行，要变成空行
    const lines = body.split('\n').map((line) => line.trim()).filter(Boolean)
    let content = lines.join('\n\n')
    // 方括号会被当成 markdown 链接，换成全角
    content = content.replace(/[[\]]/g, (ch) => (ch === '[' ? '［' : '］'))
    if (url.length > 0) {
      const clamp = (value, fallback) => {
        const n = Math.round(Number(value) || 0)
        return n >= 20 && n <= 2000 ? n : fallback
      }
      const width = clamp(options.width, 640)
      const height = clamp(options.height, 640)
      const alt = String(options.alt ?? '图片').replace(/[[\]#()]/g, '').trim() || '图片'
      content = `![${alt} #${width}px #${height}px](${url})\n\n${content}`
    }
    if (mention.length > 0) content = `<qqbot-at-user id="${mention}"/> ${content}`
    if (options.everyone === true) content = `<qqbot-at-everyone /> ${content}`
    if (content.length === 0) throw new Error('消息内容不能为空')
    // 有图就不带引用：实测 QQ 客户端遇到「引用 + Markdown 图」会把 Markdown 整段降级成纯文本，
    // 图就没了（还会多出一条重复文字）。图优先，引用让路。
    const passive = url.length > 0 ? this.passiveFields(options.msgId, '') : this.passiveFields(options.msgId, options.reference)
    try {
      return await this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
        markdown: { content },
        msg_type: 2,
        ...passive,
      })
    } catch (error) {
      // Markdown 不可用：退回纯文本（图片就发不出来了，至少文字要到）
      this.log?.(`Markdown 发送失败，退回纯文本：${error instanceof Error ? error.message : String(error)}`, false)
      return this.sendGroupText(groupOpenid, mention.length > 0 ? `${body}\n${url}` : `${body}\n${url}`.trim(), options)
    }
  }

  /** 发一条带按钮的 Markdown 消息（图片 + 文字 + keyboard 合成一条）。 */
  async sendGroupKeyboard(groupOpenid, { markdown, keyboard, msgId = '' }) {
    const payload = {
      msg_type: 2,
      markdown: { content: String(markdown ?? ''), force_verify_image_resource: true },
      keyboard,
    }
    const id = String(msgId ?? '').trim()
    if (id.length > 0) {
      payload.msg_id = id
      payload.msg_seq = this.nextMsgSeq(id)
    }
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, payload)
  }

  /** 回复按钮点击（INTERACTION_CREATE）：用事件外层完整 id 当 event_id，不用 msg_id。 */
  async replyInteraction(eventId, groupOpenid, text) {
    const id = String(eventId ?? '').trim()
    if (id.length === 0) throw new Error('缺少互动事件 ID')
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
      content: String(text ?? '').slice(0, 1500),
      msg_type: 0,
      event_id: id,
      msg_seq: 1,
    })
  }

  /** 发图片/文件（先上传拿 file_info，再发 msg_type=7）。 */
  async sendGroupMedia(groupOpenid, { url, data, fileName, fileType = 1 }) {
    const upload = await this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/files`, {
      file_type: fileType,
      ...(typeof data === 'string' && data.length > 0 ? { file_data: data } : {}),
      ...(typeof url === 'string' && url.length > 0 ? { url } : {}),
      ...(fileName ? { file_name: fileName } : {}),
      srv_send_msg: false,
    })
    const fileInfo = String(upload?.file_info ?? '')
    if (fileInfo.length === 0) throw new Error('上传文件失败：没有拿到 file_info')
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/messages`, {
      msg_type: 7,
      media: { file_info: fileInfo },
      ...(fileName ? { content: String(fileName).slice(0, 60) } : {}),
    })
  }

  /** 给私聊发一条文字消息。 */
  async sendC2CText(openid, text) {
    return this.api('POST', `/v2/users/${encodeURIComponent(openid)}/messages`, {
      content: String(text).slice(0, 1500),
      msg_type: 0,
    })
  }

  /** 拿群信息（自动登记群名用）。 */
  async fetchGroupInfo(groupOpenid) {
    return this.api('GET', `/v2/groups/${encodeURIComponent(groupOpenid)}`)
  }

  /** 群管理：禁言/解禁指定成员。 */
  async muteMember(groupOpenid, memberOpenid, minutes = 10) {
    const mins = Math.max(1, Math.min(43200, Math.round(Number(minutes)) || 10))
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/restrict_chat_setting`, {
      members: [{ op: 'add', member_openid: memberOpenid, mute_expire_at: new Date(Date.now() + mins * 60_000).toISOString() }],
    })
  }

  /** 群管理：解除指定成员禁言。 */
  async unmuteMember(groupOpenid, memberOpenid) {
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/restrict_chat_setting`, {
      members: [{ op: 'del', member_openid: memberOpenid, mute_expire_at: '' }],
    })
  }

  /** 群管理：把成员移出群。 */
  async kickMember(groupOpenid, memberOpenid) {
    return this.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/batch_remove_members`, {
      member_openids: [memberOpenid],
    })
  }

  /**
   * 撤回群消息。
   *
   * 官方接口是 DELETE /v2/groups/{group_openid}/messages/{message_id}。
   * 只能撤机器人自己发的消息；别人的消息要用 OneBot 的 delete_msg（需要 NapCat/LLBot）。
   * 失败时把平台原因原样抛出去，让上层显示给人看。
   */
  async recallMessage(groupOpenid, messageId) {
    const id = String(messageId ?? '').trim()
    if (id.length === 0) throw new Error('缺少 message_id，无法撤回')
    return this.api('DELETE', `/v2/groups/${encodeURIComponent(groupOpenid)}/messages/${encodeURIComponent(id)}`)
  }

  /** 群管理：全员禁言/解除全员禁言。接口不可用时退回逐个成员禁言。 */
  async muteAll(groupOpenid, minutes = 10, members = []) {
    const mins = Math.max(1, Math.min(43200, Math.round(Number(minutes)) || 10))
    const path = `/v2/groups/${encodeURIComponent(groupOpenid)}`
    try {
      return await this.api('POST', `${path}/mute_all`, { mute_expire_at: new Date(Date.now() + mins * 60_000).toISOString() })
    } catch {
      const list = Array.isArray(members) ? members : []
      if (list.length === 0) throw new Error('全员禁言接口不可用，且没有群成员列表可逐个禁言')
      return this.api('POST', `${path}/restrict_chat_setting`, {
        members: list.map((memberOpenid) => ({
          op: 'add',
          member_openid: String(memberOpenid),
          mute_expire_at: new Date(Date.now() + mins * 60_000).toISOString(),
        })),
      })
    }
  }

  async gatewayUrl() {
    const token = await this.getAccessToken()
    const response = await fetch(`${this.apiBase}/gateway`, {
      headers: { authorization: `QQBot ${token}`, 'user-agent': 'qqstarbot/1.0' },
      signal: AbortSignal.timeout(15_000),
    })
    const text = await response.text()
    let body = null
    try { body = JSON.parse(text) } catch { body = null }
    if (!response.ok || body === null || typeof body.url !== 'string') {
      throw new Error(`获取网关地址失败：HTTP ${response.status} ${text.slice(0, 160)}`)
    }
    return body.url
  }

  sendFrame(payload) {
    if (this.socket === null || this.socket.readyState !== 1) return
    try { this.socket.send(JSON.stringify(payload)) } catch { /* ignore */ }
  }

  startHeartbeat(intervalMs) {
    this.stopHeartbeat()
    const interval = Math.max(5_000, Number(intervalMs) || 30_000)
    this.heartbeat = setInterval(() => {
      this.sendFrame({ op: 1, d: this.seq > 0 ? this.seq : null })
    }, interval)
    this.heartbeat.unref?.()
  }

  stopHeartbeat() {
    if (this.heartbeat !== null) clearInterval(this.heartbeat)
    this.heartbeat = null
  }

  identify() {
    this.sendFrame({ op: 2, d: { token: `QQBot ${this.token}`, intents: this.intents, shard: [0, 1], properties: {} } })
  }

  async connect() {
    if (this.running) return this.status
    this.running = true
    this.seq = 0
    this.sessionId = ''
    this.attempt = 0
    this.setStatus({ state: 'connecting', lastError: '' })
    this.log('开始连接网关')
    await this.openSocket()
    return this.status
  }

  async openSocket() {
    if (!this.running) return
    let url
    try {
      this.token = ''
      await this.getAccessToken()
      url = await this.gatewayUrl()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.setStatus({ state: 'error', lastError: message })
      this.log(`连接失败：${message}`, false)
      this.scheduleReconnect()
      return
    }
    if (!this.running) return
    if (typeof globalThis.WebSocket !== 'function') {
      this.setStatus({ state: 'error', lastError: '当前 Node 运行时不支持 WebSocket' })
      return
    }
    let socket
    try {
      socket = new WebSocket(url)
    } catch (error) {
      this.setStatus({ state: 'error', lastError: error instanceof Error ? error.message : String(error) })
      this.scheduleReconnect()
      return
    }
    this.socket = socket
    socket.addEventListener('open', () => {
      this.attempt = 0
      this.log('网关已连接，等待 HELLO')
    })
    socket.addEventListener('message', (event) => {
      let frame = null
      try { frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data)) } catch { frame = null }
      if (frame === null) return
      void this.handleFrame(frame)
    })
    socket.addEventListener('error', () => {
      this.setStatus({ lastError: '网关连接出错' })
    })
    socket.addEventListener('close', (event) => {
      this.socket = null
      this.stopHeartbeat()
      // 4013 无效 intent / 4014 未授权 intent：去掉按钮回调这一位再连，保证原有消息通道不断
      const closeCode = Number(event?.code ?? 0)
      if ((closeCode === 4013 || closeCode === 4014) && (this.intents & INTENT_INTERACTION) !== 0) {
        this.intents &= ~INTENT_INTERACTION
        this.setStatus({ interactionAvailable: false })
        this.log(`网关拒绝互动事件权限（${closeCode}），已去掉按钮回调订阅重连；按钮验证需要 QQ 开放平台开通互动能力`, false)
      }
      if (!this.running) {
        this.setStatus({ state: 'stopped' })
        return
      }
      this.setStatus({ state: 'connecting' })
      this.scheduleReconnect()
    })
  }

  scheduleReconnect() {
    if (!this.running) return
    this.attempt = (this.attempt || 0) + 1
    const delay = Math.min(60_000, 2000 * this.attempt)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.openSocket()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  async handleFrame(frame) {
    this.status.frames += 1
    if (typeof frame.t === 'string' && frame.t.length > 0) this.status.lastEventType = frame.t
    if (typeof frame.s === 'number' && frame.s > (this.seq || 0)) this.seq = frame.s
    if (frame.op === 10) {
      this.startHeartbeat(frame.d?.heartbeat_interval)
      if (this.sessionId.length > 0) this.sendFrame({ op: 6, d: { token: `QQBot ${this.token}`, session_id: this.sessionId, seq: this.seq } })
      else this.identify()
      return
    }
    if (frame.op === 11) return
    if (frame.op !== 0) return
    if (frame.t === 'READY') {
      this.sessionId = String(frame.d?.session_id ?? '')
      this.attempt = 0
      const user = frame.d?.user ?? null
      this.setStatus({
        state: 'connected',
        connectedAt: new Date().toISOString(),
        lastError: '',
        botInfo: user === null ? null : { id: String(user.id ?? ''), username: String(user.username ?? ''), bot: user.bot === true },
      })
      this.log(`已上线${user?.username ? `：${user.username}` : ''}`)
      return
    }
    if (frame.t === 'RESUMED') {
      this.setStatus({ state: 'connected' })
      this.log('网关会话已恢复')
      return
    }
    this.status.lastEventAt = new Date().toISOString()
    this.emit(EVENTS.log, {
      at: new Date().toISOString(), accountId: this.id, accountName: this.name,
      text: `收到事件 ${frame.t}`, ok: true, kind: 'event',
    })
    if (frame.t === 'GROUP_JOIN_REQUEST') {
      this.status.joinRequests += 1
      this.emit(EVENTS.joinRequest, { accountId: this.id, accountName: this.name, data: frame.d ?? {} })
      return
    }
    if (frame.t === 'GROUP_ADD_ROBOT') {
      // 机器人被拉进新群：交给上层自动登记（每个账号各记各的群）
      this.emit('groupAdded', {
        accountId: this.id,
        groupOpenid: String(frame.d?.group_openid ?? ''),
        groupName: String(frame.d?.group_name ?? ''),
      })
      return
    }
    if (frame.t === 'GROUP_DEL_ROBOT') {
      // 机器人被移出群：上层清掉开功能提示记录，下次再进群会重发
      this.emit('groupRemoved', {
        accountId: this.id,
        groupOpenid: String(frame.d?.group_openid ?? ''),
      })
      return
    }
    if (frame.t === 'GROUP_MEMBER_ADD') {
      this.emit(EVENTS.memberAdd, {
        accountId: this.id,
        accountName: this.name,
        data: frame.d ?? {},
      })
      return
    }
    if (frame.t === 'INTERACTION_CREATE') {
      const data = frame.d ?? {}
      const interactionType = Number(data.type ?? data.data?.type ?? 0)
      this.status.lastInteractionAt = new Date().toISOString()
      // 先 ACK（否则客户端一直转圈），再把按钮数据交给上层
      if (interactionType === 11 && String(data.id ?? '').length > 0) {
        try {
          await this.api('PUT', `/interactions/${encodeURIComponent(String(data.id))}`, { code: 0 })
        } catch (error) {
          this.log(`回应按钮互动失败：${error instanceof Error ? error.message : String(error)}`, false)
        }
      }
      if (interactionType === 11) {
        this.emit(EVENTS.interaction, {
          accountId: this.id,
          accountName: this.name,
          eventId: String(frame.id ?? ''),
          data,
        })
      }
      return
    }
    if (frame.t === 'GROUP_AT_MESSAGE_CREATE' || frame.t === 'GROUP_MESSAGE_CREATE') {
      this.emit(EVENTS.groupMessage, {
        accountId: this.id,
        accountName: this.name,
        eventType: frame.t,
        data: frame.d ?? {},
      })
    }
    // 私聊消息（C2C）：只用来做 AI 应答
    if (frame.t === 'C2C_MESSAGE_CREATE') {
      this.emit(EVENTS.privateMessage, {
        accountId: this.id,
        accountName: this.name,
        eventType: frame.t,
        data: frame.d ?? {},
      })
    }
  }

  stop() {
    this.running = false
    if (this.reconnectTimer != null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.stopHeartbeat()
    if (this.socket !== null) {
      try { this.socket.close() } catch { /* ignore */ }
      this.socket = null
    }
    this.setStatus({ state: 'stopped' })
    this.log('已断开')
  }

  snapshot() {
    return {
      id: this.id,
      name: this.name,
      appId: this.appId,
      configured: this.configured(),
      running: this.running,
      status: { ...this.status },
      tokenCached: this.token.length > 0 && this.tokenExpiresAt > Date.now(),
    }
  }
}

export function extractJoinRequest(data) {
  const verify = data?.verify_info ?? {}
  const qa = Array.isArray(verify.review_qa_list)
    ? verify.review_qa_list
      .map((item) => ({ question: String(item?.question ?? ''), answer: String(item?.answer ?? '') }))
      .filter((item) => item.question.length > 0 || item.answer.length > 0)
    : []
  return {
    groupOpenid: String(data?.group_openid ?? ''),
    memberOpenid: String(data?.member_openid ?? ''),
    joinRequestId: String(data?.join_request_id ?? ''),
    username: String(data?.username ?? ''),
    avatar: String(data?.avatar ?? ''),
    applyAt: String(data?.apply_at ?? ''),
    riskTips: String(data?.risk_tips ?? ''),
    verifyMessage: String(verify.verify_message ?? ''),
    verifyQa: qa,
    // QQ 号：OneBot 推送的申请带 requester_uin/user_id；官方事件没有，留空
    qq: String(data?.requester_uin ?? data?.user_id ?? data?.invitor_uin ?? data?.qq ?? '').trim(),
    // QQ 等级：平台的入群申请偶尔带，没带就是 0（等级门槛会跳过而不是误拒）
    qqLevel: Number(data?.qq_level ?? data?.qqLevel ?? 0) || 0,
    receivedAt: new Date().toISOString(),
  }
}

/** 从群消息里取出被 @ 的成员 openid（忽略 @所有人 和机器人自己）。 */
export function extractAtMemberOpenids(data) {
  const result = []
  const seen = new Set()
  const mentions = Array.isArray(data?.mentions) ? data.mentions : []
  for (const item of mentions) {
    const openid = String(item?.member_openid ?? item?.user_openid ?? item?.id ?? '')
    if (openid.length === 0 || item?.is_you === true || item?.bot === true) continue
    if (!seen.has(openid)) { seen.add(openid); result.push(openid) }
  }
  const raw = String(data?.content ?? '')
  for (const match of raw.matchAll(/<qqbot-at-user\b[^>]*\bid="([^"]+)"[^>]*\/?>/gi)) {
    const openid = String(match[1] ?? '')
    if (openid.length === 0 || seen.has(openid)) continue
    seen.add(openid)
    result.push(openid)
  }
  return result
}

/** 群消息正文：去掉 @ 标记、引用标记与首尾空白。 */
export function parseGroupMessageText(data) {
  return String(data?.content ?? '')
    .replace(/<qqbot-at-user\b[^>]*\/?>/gi, '')
    .replace(/<qqbot-at-everyone\b[^>]*\/?>/gi, '')
    .replace(/<(?:qqbot-)?(?:reply|quote|reference)\b[^>]*\/?>/gi, '')
    .replace(/<@!?[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[/／]\s*/, '')
}

export { stripMentions }
