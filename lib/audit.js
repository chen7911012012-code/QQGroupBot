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

  /** 申请号：取申请 id / 成员 openid 后 6 位（同一人重复申请时申请 id 会变，旧按钮不会误操作新申请）。 */
  joinNoticeCode(item) {
    const raw = String(item?.joinRequestId || item?.memberOpenid || item?.id || '')
      .replace(/[^A-Za-z0-9]/g, '')
    return raw.slice(-6).toUpperCase() || '申请'
  }

  /** 入群申请通知的指令按钮：点一下自动发送「同意/拒绝 申请号」，不需要互动回调权限。 */
  joinNoticeKeyboard(item) {
    const code = this.joinNoticeCode(item)
    const buttons = [
      { key: 'approve', label: '同意' },
      { key: 'decline', label: '拒绝' },
    ].map((entry) => ({
      id: `jr_${entry.key}_${code}`,
      render_data: { label: entry.label, visited_label: entry.label, style: 1 },
      action: {
        type: 2,
        permission: { type: 2, specify_role_ids: [], specify_user_ids: [] },
        data: `${entry.label} ${code}`,
        enter: true,
        reply: false,
        unsupport_tips: '请升级 QQ 客户端后点击按钮',
      },
    }))
    return { content: { rows: [{ buttons }] } }
  }

  /** 入群申请通知正文（纯文字；发按钮消息时按段落展开，QQ Markdown 需要空行换行）。 */
  joinNoticeText(item) {
    const qa = Array.isArray(item?.verifyQa) ? item.verifyQa : []
    return [
      '📥 新入群申请',
      `昵称：${item.username || item.memberOpenid}`,
      item.verifyMessage ? `验证消息：${item.verifyMessage}` : '',
      ...qa.map((entry) => (entry.question ? `问题：${entry.question}` : '') + (entry.answer ? ` 回答：${entry.answer}` : '')),
      '管理员点下方按钮，或回复「同意 申请号」/「拒绝 申请号」处理。',
    ].filter(Boolean).join('\n')
  }

  /** 发送一条入群申请通知（带同意/拒绝按钮；平台不支持 Markdown 按钮时退回纯文字）。 */
  async sendJoinNotice(account, item) {
    const text = this.joinNoticeText(item)
    try {
      if (typeof this.groupActions.sendKeyboard === 'function') {
        const ok = await this.groupActions.sendKeyboard({
          accountId: account.id,
          bot: account,
          groupOpenid: item.groupOpenid,
          markdown: text.split('\n').join('\n\n'),
          keyboard: this.joinNoticeKeyboard(item),
        })
        if (ok !== false) return true
      }
    } catch (error) {
      this.logger.warn?.(`入群申请通知按钮发送失败，改发纯文字：${error instanceof Error ? error.message : String(error)}`)
    }
    return this.replyInGroup(account, item.groupOpenid, text)
  }

  /** 「入群待处理」：把本群所有未处理的入群申请通知重新发一遍（带按钮）。 */
  async resendPendingJoins({ accountId, groupOpenid }) {
    const account = this.bots.get(accountId)
    if (!account) return 0
    const state = this.getState()
    const list = (state.pendingJoins ?? [])
      .filter((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      .sort((left, right) => String(left.at ?? '').localeCompare(String(right.at ?? '')))
    let sent = 0
    for (const item of list) {
      if (await this.sendJoinNotice(account, item)) sent += 1
    }
    return sent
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
    // 同一个人重复申请只留最新一条；不同人的申请全部保留，未处理的不再自动删除
    const pendingId = `pj-${accountId}-${request.memberOpenid}`
    state.pendingJoins = (state.pendingJoins ?? []).filter((item) => item.id !== pendingId)
    const pendingItem = {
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
    }
    state.pendingJoins.push(pendingItem)
    if (state.pendingJoins.length > 500) state.pendingJoins = state.pendingJoins.slice(-500)
    // 群内发申请通知（带同意/拒绝按钮），管理员点按钮或回「同意 xxx」/「拒绝 xxx」处理
    void this.sendJoinNotice(account, pendingItem)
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
      // 未处理的申请保留在 pendingJoins 里，不自动删除（管理员仍可「入群待处理」重发）
      if (!whitelistOn) {
        state.stats.skipped += 1
        this.saveState(state)
        return { handled: false, reason: 'not-enabled' }
      }
    }

    // 只要本群开了任意一条入群规则（star / 问答 / 等级 / 名单），就要处理这条申请；
    // 一条规则都没有的群，保持原来的「不处理」。
    const ruleKey = `${accountId}:${request.groupOpenid}`
    const hasAnswerRule = state.joinAnswers?.[ruleKey]?.enabled === true
      && String(state.joinAnswers?.[ruleKey]?.answer ?? '').trim().length > 0
    const hasLevelRule = state.joinLevelRules?.[ruleKey]?.enabled === true
      && Number(state.joinLevelRules?.[ruleKey]?.minLevel) > 0
    const anyRuleOn = (group !== null && group.starEnabled === true) || whitelistOn || hasAnswerRule || hasLevelRule

    if (!anyRuleOn) {
      state.stats.skipped += 1
      this.log(state, {
        accountId, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
        level: 'info', text: `收到入群申请（${request.username || request.memberOpenid}），该群没开任何入群审核规则，不处理（保留待处理记录）`,
      })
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
    // 名单命中的判定留到最后和其它条件一起算（全部通过才同意），这里只记录结果
    let whitelistInList = false
    if (whitelistRule !== null) {
      try {
        const verdict = await this.whitelist.match(`${account.id}:${request.groupOpenid}`, request.qq ?? request.qqNumber)
        whitelistInList = verdict.matched === true
        state.lastWhitelistAudit = {
          at: nowIso(),
          groupOpenid: request.groupOpenid,
          memberOpenid: request.memberOpenid,
          username: request.username || '',
          qq: String(request.qq ?? request.qqNumber ?? ''),
          result: whitelistInList ? 'in-list' : (verdict.reason === 'no-qq' ? 'no-qq' : 'not-in-list'),
          count: verdict.count,
        }
        this.saveState(state)

        // 名单外：按群设置处理（ignore=不管 / reject=自动拒绝），不再看其它条件
        if (!whitelistInList) {
          const outside = whitelistRule.outside === 'reject' ? 'reject' : 'ignore'
          if (outside === 'reject') {
            let rejected = false
            try {
              await this.approve(account, request, false)
              rejected = true
            } catch (err) {
              this.logger.warn?.(`自动拒绝失败，转人工：${err instanceof Error ? err.message : String(err)}`)
            }
            if (rejected) {
              state.lastWhitelistAudit.result = 'rejected'
              this.record(state, {
                accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
                groupName: group.name || request.groupOpenid,
                memberOpenid: request.memberOpenid,
                username: request.username || request.memberOpenid,
                action: 'rejected', reason: '名单外自动拒绝',
                message: '不在名单内，已按群设置自动拒绝',
              })
              this.log(state, {
                accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
                requestId: request.joinRequestId, level: 'info',
                text: `${request.username || request.memberOpenid} 不在名单内，已按群设置自动拒绝`,
              })
              state.stats.declined += 1
              this.clearPending(state, account.id, request.memberOpenid)
              this.saveState(state)
              return { handled: true, action: 'rejected', reason: 'whitelist-outside' }
            }
          }
          // 不管：不拒绝、不自动同意，转人工
          this.log(state, {
            accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
            requestId: request.joinRequestId, level: 'info',
            text: `${request.username || request.memberOpenid} 不在名单内，按群设置「不管」，转人工`,
          })
          this.saveState(state)
          return { handled: false, reason: 'whitelist-outside' }
        }
      } catch (error) {
        // 名单拉不到：不能当成「名单外」把人拒了，按「不管」处理
        this.logger.warn?.(`名单链接核对出错，转人工：${error instanceof Error ? error.message : String(error)}`)
        this.saveState(state)
        return { handled: false, reason: 'whitelist-error' }
      }
    }

    // 入群问答 / 等级 / star 都不在这里单独处理：统一到最后「全部通过才同意」的判定里
    const key = `${account.id}:${request.groupOpenid}`

    // 1~3. 剩下的审核条件逐项核对，**不在这里同意或拒绝**，最后统一判定「全部通过才同意」。
    let starOk = true
    let starMessage = ''
    if (group.starEnabled === true) {
      const candidateTexts = [request.verifyMessage, ...request.verifyQa.map((item) => item.answer), ...request.verifyQa.map((item) => item.question)]
      let username = ''
      for (const text of candidateTexts) {
        username = this.github.extractUsername(text)
        if (username.length > 0) break
      }
      const vars = { user: username, repo: group.repoUrl, group: group.name || request.groupOpenid, account: account.name }
      if (username.length === 0) {
        starOk = false
        starMessage = renderTemplate(config.textNeedUsername, vars)
      } else {
        const result = await this.github.verify(username, group.repoUrl)
        const checkedVars = { ...vars, user: result.username || username, repo: result.repo || group.repoUrl }
        if (result.reason === 'starred') {
          starOk = true
        } else {
          starOk = false
          if (result.reason === 'user-missing') starMessage = renderTemplate(config.textUserMissing, checkedVars)
          else if (result.reason === 'not-starred') starMessage = renderTemplate(config.textNeedStar, checkedVars)
          else if (result.reason === 'bad-repo') starMessage = '本群的 GitHub 项目链接没配置好，请联系管理员。'
          else starMessage = `核查 GitHub 时出错：${result.error || '网络异常'}，请稍后再申请。`
        }
      }
      this.saveState(state)
    }

    // 4. 汇总所有条件：全部通过才自动同意
    const levelRuleNow = state.joinLevelRules?.[key]
    const answerRuleNow = state.joinAnswers?.[key]
    const levelOnNow = levelRuleNow?.enabled === true && Number(levelRuleNow.minLevel) > 0
    const answerOnNow = answerRuleNow?.enabled === true && String(answerRuleNow.answer ?? '').trim().length > 0
    const level = Number(request.qqLevel) || 0
    const levelOkNow = !levelOnNow || (level > 0 && level >= Number(levelRuleNow.minLevel))
    const answerOkNow = !answerOnNow
      || [request.verifyMessage, ...(request.verifyQa ?? []).map((item) => item.answer)]
        .some((value) => normalizeAnswer(value) === normalizeAnswer(answerRuleNow.answer))

    const conditions = []
    if (whitelistRule !== null) conditions.push({ key: '名单', ok: whitelistInList })
    if (answerOnNow) conditions.push({ key: '入群问答', ok: answerOkNow })
    if (levelOnNow) conditions.push({ key: 'QQ 等级', ok: levelOkNow })
    if (group.starEnabled === true) conditions.push({ key: 'GitHub star', ok: starOk })
    const failed = conditions.filter((item) => item.ok !== true)
    const label = request.username || request.memberOpenid

    if (conditions.length > 0 && failed.length === 0) {
      let approved = false
      let error = ''
      try {
        await this.approve(account, request, true)
        approved = true
      } catch (err) {
        error = err instanceof Error ? err.message : String(err)
      }
      state.stats.approved += approved ? 1 : 0
      const reason = conditions.map((item) => item.key).join(' + ')
      const text = approved ? `全部条件通过（${reason}），已自动同意入群。` : `全部条件通过（${reason}），但自动同意失败：${error}`
      this.record(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
        groupName: group.name || request.groupOpenid,
        memberOpenid: request.memberOpenid, username: label,
        action: approved ? 'approved' : 'approve-failed', reason, message: text,
      })
      this.log(state, {
        accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
        requestId: request.joinRequestId, level: approved ? 'ok' : 'error',
        text: `${label} 全部条件通过（${reason}），${approved ? '已自动同意' : `自动同意失败：${error}`}`,
      })
      if (approved) this.clearPending(state, account.id, request.memberOpenid)
      this.saveState(state)
      return { handled: true, action: approved ? 'approved' : 'approve-failed', reason }
    }

    // 有没通过的条件（或根本没条件）：不拒绝，转人工。star 没过就在群里提示对方一次。
    if (group.starEnabled === true && starOk !== true && starMessage.length > 0) {
      await this.replyInGroup(account, request.groupOpenid, starMessage)
    }
    this.log(state, {
      accountId: account.id, accountName: account.name, groupOpenid: request.groupOpenid,
      requestId: request.joinRequestId, level: 'info',
      text: conditions.length === 0
        ? `${label}：本群没开任何自动审核规则，转人工`
        : `${label} 未通过：${failed.map((item) => item.key).join('、')}，不自动同意，转人工`,
    })
    this.saveState(state)
    return { handled: false, reason: 'pending-manual' }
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
