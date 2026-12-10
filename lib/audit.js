/**
 * 入群审核核心：收到入群申请 → 取申请人填的 GitHub username → 核对
 * 「GitHub 上有没有这个人」→「有没有给本群配置的项目点 star」→ 通过 / 拒绝 + 提示。
 *
 * 每个群（accountId + groupOpenid）各自一份配置：是否启用、项目链接是哪个。
 * 不同群的 GitHub 项目互混不了。
 */

import { createGitHubClient } from './github.js'
import { extractJoinRequest } from './bot.js'

function nowIso() {
  return new Date().toISOString()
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
  constructor({ config, getState, saveState, botManager, logger }) {
    this.getConfig = typeof config === 'function' ? config : () => config
    this.getState = getState
    this.saveState = saveState
    this.bots = botManager
    this.logger = logger ?? console
    this.github = createGitHubClient({
      getToken: () => this.getConfig().githubToken,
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

    // 群没登记：自动建一条（默认关闭），这样面板里能看到这个群再去配置
    if (group === null) {
      if (config.autoRegisterGroups !== true) return { handled: false, reason: 'group-unknown' }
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
      state.stats.skipped += 1
      this.log(state, {
        accountId, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
        level: 'warn', text: `收到入群申请（${request.username || request.memberOpenid}），但该群还没开启 star 审核，已自动登记群`,
      })
      this.saveState(state)
      // 后台补群名
      void this.fillGroupName(account, state, created)
      return { handled: false, reason: 'not-enabled' }
    }

    if (group.starEnabled !== true) {
      state.stats.skipped += 1
      this.log(state, {
        accountId, accountName: account.name, groupOpenid: request.groupOpenid, requestId: request.joinRequestId,
        level: 'info', text: `收到入群申请（${request.username || request.memberOpenid}），该群 star 审核未开启，不处理`,
      })
      this.saveState(state)
      return { handled: false, reason: 'not-enabled' }
    }

    const dedupeKey = `${accountId}:${request.memberOpenid}:${request.joinRequestId}`
    if (this.busy.has(dedupeKey)) return { handled: false, reason: 'busy' }
    this.busy.add(dedupeKey)
    try {
      return await this.audit({ account, state, config, group, request })
    } finally {
      this.busy.delete(dedupeKey)
    }
  }

  async audit({ account, state, config, group, request }) {
    state.stats.checked += 1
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
        await account.approveJoinRequest(request.groupOpenid, request.memberOpenid, request.joinRequestId, true)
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
    this.saveState(state)
    return { handled: true, action: result.reason, message, sent }
  }

  /** 在群里发提示；失败不影响主流程（记录到日志）。 */
  async replyInGroup(account, groupOpenid, text) {
    try {
      await account.sendGroupText(groupOpenid, text)
      return true
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.logger.warn?.(`群内提示发送失败：${message}`)
      return false
    }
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
