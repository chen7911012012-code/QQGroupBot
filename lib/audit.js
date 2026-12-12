/**
 * 入群审核核心：收到入群申请 → 取申请人填的 GitHub username → 核对
 * 「GitHub 上有没有这个人」→「有没有给本群配置的项目点 star」→ 通过 / 拒绝 + 提示。
 *
 * 每个群（accountId + groupOpenid）各自一份配置：是否启用、项目链接是哪个。
 * 不同群的 GitHub 项目互混不了。
 */

import { createGitHubClient } from './github.js'
import { extractJoinRequest } from './bot.js'
import { createJoinWhitelist } from './join-whitelist.js'

function nowIso() {
  return new Date().toISOString()
}

/** 入群问答答案归一化：全角半角、空格、大小写都不影响。 */
function normalizeAnswer(value) {
  return String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase()
}

/**
 * 模板变量替换：{user} {repo} {group} {account}
 */
export function renderTemplate(template, vars) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (whole, key) => {
    if (Object.prototype.hasOwnProperty.call(vars, key)) return String(vars[key] ?? '')
    return whole
  })
}

export class JoinAuditor {
  constructor({ config, getState, saveState, botManager, logger, groupActions }) {
    this.getConfig = typeof config === 'function' ? config : () => config
    this.getState = getState
    this.saveState = saveState
    this.bots = botManager
    this.logger = logger ?? console
    this.groupActions = groupActions ?? {}
    this.github = createGitHubClient({
      getToken: () => this.getConfig().githubToken,
      logger,
    })
    // 名单链接自动同意入群：每个群（accountId + groupOpenid）一份 { enabled, url }
    this.whitelist = createJoinWhitelist({
      getConfig: () => this.getConfig(),
      getRules: () => this.getState().joinWhitelistRules ?? {},
      logger,
    })
    this.busy = new Set()
  }

  log(state, entry) {
    state.log.push({ at: nowIso(), ...entry })
    if (state.log.length > 300) state.log = state.log.slice(-300)
  }

  record(state, entry) {
    state.history.push({ id: `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, at: nowIso(), ...entry })
    if (state.history.length > 300) state.history = state.history.slice(-300)
  }

  /** 审批完就把这条申请从待处理列表里去掉。 */
  clearPending(state, accountId, memberOpenid) {
    const pendingId = `pj-${accountId}-${memberOpenid}`
    state.pendingJoins = (state.pendingJoins ?? []).filter((item) => item.id !== pendingId)
  }

  findGroupRecord(state, accountId, groupOpenid) {
    return state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid) ?? null
  }

  /** 处理一条入群申请。 */
  async handle({ accountId, data }) {
    const account = this.bots.get(accountId)
    const request = extractJoinRequest(data)
    if (account === null) return { handled: false, reason: 'unknown-account' }
    if (request.groupOpenid.length === 0 || request.memberOpenid.length === 0) {
      return { handled: false, reason: 'bad-request' }
    }
    const state = this.getState()
    const config = this.getConfig()
    const group = this.findGroupRecord(state, accountId, request.groupOpenid)

    // 每条申请都记进 pendingJoins（面板能看、群里能「同意 xxx」）
    // 同一人重复申请只留最新一条
    const pendingId = `pj-${accountId}-${request.memberOpenid}`
    state.pendingJoins = (state.pendingJoins ?? []).filter((item) => item.id !== pendingId)
    state.pendingJoins.push({
      id: pendingId,
      accountId,
      accountName: account.name,
      groupOpenid: request.groupOpenid,
      groupName: group?.name ?? '',
      memberOpenid: request.memberOpenid,
      joinRequestId: request.joinRequestId,
      username: request.username,
      verifyMessage: request.verifyMessage,
      verifyQa: request.verifyQa,
      qqLevel: Number(request.qqLevel) || 0,
      at: nowIso(),
    })
    if (state.pendingJoins.length > 100) state.pendingJoins = state.pendingJoins.slice(-100)
    // 群内发申请通知，管理员回「同意 xxx」/「拒绝 xxx」处理
    const noticeText = [
      '📥 新入群申请',
      `昵称：${request.username || request.memberOpenid}`,
      request.verifyMessage ? `验证消息：${request.verifyMessage}` : '',
      ...request.verifyQa.map((item) => (item.question ? `问题：${item.question}` : '') + (item.answer ? ` 回答：${item.answer}` : '')),
      '管理员在群里回复「同意 xxx」或「拒绝 xxx」处理。',
    ].filter(Boolean).join('\n')
    void this.replyInGroup(account, request.groupOpenid, noticeText)
    this.saveState(state)

    // 名单链接是独立开关：配了名单的群，即使 star 审核没开也要按名单判断
    const whitelistKey = `${accountId}:${request.groupOpenid}`
    const whitelistOn = this.whitelist.ruleFor(whitelistKey) !== null

    // 群没登记：自动建一条（默认关闭），这样面板里能看到这个群再去配置
    if (group === null) {
      if (config.autoRegisterGroups !== true && !whitelistOn) return { handled: false, reason: 'group-unknown' }
      const created = {
        id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        accountId,
        groupOpenid: request.groupOpenid,
        name: '',
        starEnabled: false,
        repoUrl: '',
        pageToken: Math.random().toString(36).slice(2, 14),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      }
      state.groups.push(created)
      this.log(state, {
        accountId, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
        level: 'warn', text: `收到入群申请（${request.username || request.memberOpenid}），该群还没登记，已自动登记群`,
      })
      this.saveState(state)
      // 后台补群名
      void this.fillGroupName(account, state, created)
      // 配了名单的群继续往下走名单判断；否则保持原来的「登记完就不处理」
      if (!whitelistOn) {
        state.stats.skipped += 1
        this.clearPending(state, account.id, request.memberOpenid)
        this.saveState(state)
        return { handled: false, reason: 'not-enabled' }
      }
    }

    if (group !== null && group.starEnabled !== true && !whitelistOn) {
      state.stats.skipped += 1
      this.log(state, {
        accountId, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
        level: 'info', text: `收到入群申请（${request.username || request.memberOpenid}），该群 star 审核未开启，不处理`,
      })
      this.clearPending(state, account.id, request.memberOpenid)
      this.saveState(state)
      return { handled: false, reason: 'not-enabled' }
    }

    const dedupeKey = `${accountId}:${request.memberOpenid}:${request.joinRequestId}`
    if (this.busy.has(dedupeKey)) return { handled: false, reason: 'busy' }
    this.busy.add(dedupeKey)
    try {
      return await this.audit({
        account,
        state,
        config,
        group: group ?? state.groups.find((item) => item.accountId === accountId && item.groupOpenid === request.groupOpenid) ?? null,
        request,
      })
    } finally {
      this.busy.delete(dedupeKey)
    }
  }

  /**
   * 入群前置规则：
   *   - 入群问答自动通过：申请里填的答案与配置一致 → 直接同意，不再查 GitHub
   *   - QQ 等级门槛：等级 < 阈值 → 拒绝，不再查 GitHub
   *   - 两条都开：先过等级，再过问答
   *
   * 返回 null 表示「没拦下，继续走 star 审核」；返回结果对象表示已处理完毕。
   */
  async checkPreRules({ account, state, group, request, key, answerRule, levelRule }) {
    const levelOn = levelRule?.enabled === true && Number(levelRule.minLevel) > 0
    const answerOn = answerRule?.enabled === true && String(answerRule.answer ?? '').trim().length > 0
    if (!levelOn && !answerOn) return null

    const groupName = group.name || request.groupOpenid
    const label = request.username || request.memberOpenid

    // QQ 等级：不达标直接拒绝
    if (levelOn) {
      const level = Number(request.qqLevel) || 0
      if (level <= 0) {
        // 拿不到等级：不拦，交给后面的流程（避免误拒真实用户）
        this.log(state, {
          accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
          requestId: request.joinRequestId, level: 'warn',
          text: `${label} 的 QQ 等级未知（NapCat/OneBot 没给），跳过等级门槛`,
        })
      } else if (level < Number(levelRule.minLevel)) {
        const text = `QQ 等级不足：需要 Lv ${levelRule.minLevel} 以上，你当前是 Lv ${level}。`
        const sent = await this.replyInGroup(account, request.groupOpenid, text)
        this.record(state, {
          accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, groupName,
          memberOpenid: request.memberOpenid, username: label,
          action: 'level-too-low', reason: `Lv ${level} < ${levelRule.minLevel}`, message: text, sent,
        })
        state.stats.declined += 1
        this.log(state, {
          accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
          requestId: request.joinRequestId, level: 'warn',
          text: `${label} QQ 等级 Lv ${level} 低于门槛 Lv ${levelRule.minLevel}，已拒绝`,
        })
        this.clearPending(state, account.id, request.memberOpenid)
        this.saveState(state)
        return { handled: true, action: 'level-too-low', message: text, sent }
      }
    }

    // 入群问答：答案一致 → 直接同意（不再要求 star）
    if (answerOn) {
      const expected = normalizeAnswer(answerRule.answer)
      const candidates = [request.verifyMessage, ...(request.verifyQa ?? []).map((item) => item.answer)]
      const matched = candidates.some((value) => normalizeAnswer(value) === expected)
      if (!matched) {
        const question = String(answerRule.question ?? '').trim()
        const text = question.length > 0
          ? `入群问答没答对：请回答「${question}」后重新申请。`
          : '入群问答答案不正确，请重新申请。'
        const sent = await this.replyInGroup(account, request.groupOpenid, text)
        this.record(state, {
          accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, groupName,
          memberOpenid: request.memberOpenid, username: label,
          action: 'answer-wrong', reason: '入群问答答案不一致', message: text, sent,
        })
        state.stats.declined += 1
        this.log(state, {
          accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
          requestId: request.joinRequestId, level: 'warn', text: `${label} 入群问答答案不一致，已拒绝`,
        })
        this.clearPending(state, account.id, request.memberOpenid)
        this.saveState(state)
        return { handled: true, action: 'answer-wrong', message: text, sent }
      }
      // 答对了：直接同意
      let approved = false
      let error = ''
      try {
        await this.approve(account, request, true)
        approved = true
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
      state.stats.approved += approved ? 1 : 0
      const text = approved ? '入群问答答对，已自动通过。' : `入群问答答对，但自动同意失败：${error}`
      this.record(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, groupName,
        memberOpenid: request.memberOpenid, username: label,
        action: approved ? 'approved' : 'approve-failed', reason: '入群问答答对', message: text,
      })
      this.log(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
        requestId: request.joinRequestId, level: approved ? 'ok' : 'error',
        text: `${label} 入群问答答对，${approved ? '已自动同意' : `自动同意失败：${error}`}`,
      })
      this.clearPending(state, account.id, request.memberOpenid)
      this.saveState(state)
      return { handled: true, action: approved ? 'approved' : 'approve-failed', message: text }
    }

    return null
  }

  async audit({ account, state, config, group: groupRecord, request }) {
    state.stats.checked += 1
    // 群没登记时（配了名单就会走到这里）给个空壳，后面读 name / repoUrl 不会炸
    const group = groupRecord ?? {
      id: '',
      accountId: account.id,
      groupOpenid: request.groupOpenid,
      name: '',
      starEnabled: false,
      repoUrl: '',
      pageToken: '',
    }

    // 0. 名单链接自动同意：申请人 QQ 号在本群名单里就直接同意（不要求 star、不要求问答）
    //    不在名单里 → 什么都不做，继续走后面的问答 / 等级 / star 流程。
    const whitelistRule = this.whitelist.ruleFor(`${account.id}:${request.groupOpenid}`)
    const whitelistEnabled = whitelistRule !== null
    if (whitelistRule !== null) {
      try {
        const verdict = await this.whitelist.match(`${account.id}:${request.groupOpenid}`, request.qq ?? request.qqNumber)
        if (verdict.matched === true) {
          let approved = false
          let error = ''
          try {
            await this.approve(account, request, true)
            approved = true
          } catch (err) {
            error = err instanceof Error ? err.message : String(err)
          }
          state.stats.approved += approved ? 1 : 0
          const label = request.username || request.memberOpenid
          const text = approved
            ? `名单链接命中（QQ ${request.qq ?? request.qqNumber}），已自动同意入群。`
            : `名单链接命中，但自动同意失败：${error}`
          this.record(state, {
            accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
            groupName: group.name || request.groupOpenid,
            memberOpenid: request.memberOpenid, username: label,
            action: approved ? 'approved' : 'approve-failed', reason: '名单链接命中', message: text,
          })
          this.log(state, {
            accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
            requestId: request.joinRequestId, level: approved ? 'ok' : 'error',
            text: `${label} 在名单链接里，${approved ? '已自动同意入群' : `自动同意失败：${error}`}`,
          })
          state.lastWhitelistAudit = {
            at: nowIso(),
            groupOpenid: request.groupOpenid,
            memberOpenid: request.memberOpenid,
            username: label,
            qq: String(request.qq ?? request.qqNumber ?? ''),
            result: approved ? 'approved' : 'approve-failed',
            count: verdict.count,
          }
          this.clearPending(state, account.id, request.memberOpenid)
          this.saveState(state)
          return { handled: true, action: approved ? 'approved' : 'approve-failed', reason: 'whitelist' }
        }
        state.lastWhitelistAudit = {
          at: nowIso(),
          groupOpenid: request.groupOpenid,
          memberOpenid: request.memberOpenid,
          username: request.username || '',
          qq: String(request.qq ?? request.qqNumber ?? ''),
          result: verdict.reason === 'no-qq' ? 'no-qq' : 'not-in-list',
          count: verdict.count,
        }
      } catch (error) {
        this.logger.warn?.(`名单链接核对出错，转人工：${error instanceof Error ? error.message : String(error)}`)
      }
    }

    // 0.1 前置规则：入群问答 / QQ 等级门槛（都在本群空间里配）
    const key = `${account.id}:${request.groupOpenid}`
    const answerRule = state.joinAnswers?.[key]
    const levelRule = state.joinLevelRules?.[key]
    const approvedByRule = await this.checkPreRules({ account, state, group, request, key, answerRule, levelRule })
    if (approvedByRule !== null) return approvedByRule

    // 0.2 配了名单、但本群 star 审核没开：名单没命中就到此为止（不通知、不索要 username、转人工）
    if (whitelistEnabled && group.starEnabled !== true) {
      state.stats.skipped += 1
      this.log(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
        requestId: request.joinRequestId, level: 'info',
        text: `${request.username || request.memberOpenid} 不在名单链接里，转人工处理`,
      })
      this.saveState(state)
      return { handled: false, reason: 'not-in-whitelist' }
    }

    // 1. 用户名：优先入群问答答案，其次验证消息
    const candidateTexts = [request.verifyMessage, ...request.verifyQa.map((item) => item.answer), ...request.verifyQa.map((item) => item.question)]
    let username = ''
    for (const text of candidateTexts) {
      username = this.github.extractUsername(text)
      if (username.length > 0) break
    }
    if (username.length === 0) {
      // 对方没填 GitHub username：告诉他先填
      const vars = { user: '', repo: group.repoUrl, group: group.name || request.groupOpenid, account: account.name }
      const text = renderTemplate(config.textNeedUsername, vars)
      const sent = await this.replyInGroup(account, request.groupOpenid, text)
      this.record(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, groupName: group.name,
        memberOpenid: request.memberOpenid, username: request.username || request.memberOpenid,
        action: 'need-username', reason: '没有填写 GitHub username', message: text, sent,
      })
      this.log(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
        level: 'warn', text: `${request.username || request.memberOpenid} 没填 GitHub username，已提示对方填写`,
      })
      this.clearPending(state, account.id, request.memberOpenid)
      this.saveState(state)
      return { handled: true, action: 'need-username', sent }
    }

    // 2. 核对 GitHub
    const result = await this.github.verify(username, group.repoUrl)
    const vars = { user: result.username || username, repo: result.repo || group.repoUrl, group: group.name || request.groupOpenid, account: account.name }

    if (result.reason === 'starred') {
      let approved = false
      let error = ''
      try {
        await this.approve(account, request, true)
        approved = true
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
      state.stats.approved += approved ? 1 : 0
      const text = approved ? `已自动通过：${result.username} 已给 ${result.repo} 点过 star。` : `核查通过，但自动同意失败：${error}`
      this.record(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, groupName: group.name,
        memberOpenid: request.memberOpenid, username: request.username || request.memberOpenid,
        github: result.username, repo: result.repo, action: approved ? 'approved' : 'approve-failed', reason: error || '已 star', message: text,
      })
      this.log(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
        level: approved ? 'ok' : 'error', text: `${result.username} 已 star ${result.repo}，${approved ? '已自动同意入群' : `自动同意失败：${error}`}`,
      })
      this.clearPending(state, account.id, request.memberOpenid)
      this.saveState(state)
      return { handled: true, action: approved ? 'approved' : 'approve-failed', username: result.username, repo: result.repo, error }
    }

    // 3. 未通过：按原因给文案，并在群里提示
    let message = ''
    if (result.reason === 'user-missing') {
      message = renderTemplate(config.textUserMissing, vars)
    } else if (result.reason === 'not-starred') {
      message = renderTemplate(config.textNeedStar, vars)
    } else if (result.reason === 'bad-repo') {
      message = '本群的 GitHub 项目链接没配置好，请联系管理员。'
    } else {
      message = `核查 GitHub 时出错：${result.error || '网络异常'}，请稍后再申请。`
    }
    const sent = await this.replyInGroup(account, request.groupOpenid, message)
    state.stats.declined += 1
    this.record(state, {
      accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, groupName: group.name,
      memberOpenid: request.memberOpenid, username: request.username || request.memberOpenid,
      github: result.username || username, repo: result.repo || '', action: result.reason, reason: result.error || result.reason, message, sent,
    })
    this.log(state, {
      accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
      level: 'warn', text: `未通过（${result.reason}）：${result.username || username}`,
    })
    this.clearPending(state, account.id, request.memberOpenid)
    this.saveState(state)
    return { handled: true, action: result.reason, message, sent }
  }

  /** 在群里发提示；失败不影响主流程（记录到日志）。 */
  async replyInGroup(account, groupOpenid, text) {
    try {
      if (typeof this.groupActions.sendText === 'function') {
        await this.groupActions.sendText({ accountId: account.id, bot: account, groupOpenid, text })
        return true
      }
      await account.sendGroupText(groupOpenid, text)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger.warn?.(`群内提示发送失败：${message}`)
      return false
    }
  }

  /** 同意/拒绝入群申请；官方失败时由上层回退到 OneBot。 */
  async approve(account, request, approve) {
    if (typeof this.groupActions.approveJoin === 'function') {
      return this.groupActions.approveJoin({ accountId: account.id, bot: account, request, approve })
    }
    return account.approveJoinRequest(request.groupOpenid, request.memberOpenid, request.joinRequestId, approve)
  }

  async fillGroupName(account, state, group) {
    if (group.name.length > 0) return
    try {
      const info = await account.fetchGroupInfo(group.groupOpenid)
      const name = String(info?.name ?? info?.group_name ?? '').trim()
      if (name.length > 0) {
        group.name = name.slice(0, 60)
        group.updatedAt = nowIso()
        this.saveState(state)
      }
    } catch {
      // 没有权限时忽略
    }
  }

  /** 面板里「测试核对」用：给定用户名 + 项目链接，直接返回结果。 */
  async test(username, repoUrl) {
    return this.github.verify(username, repoUrl)
  }
}
