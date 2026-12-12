/**
 * 单元测试：用户名提取、项目链接解析、模板渲染、多账号/多群隔离。
 * 运行：node test/run.mjs
 */

import assert from 'node:assert/strict'
import { extractUsername, normalizeUsername, parseRepo, createGitHubClient } from '../lib/github.js'
import { renderTemplate } from '../lib/audit.js'
import { extractJoinRequest } from '../lib/bot.js'
import { extractQQNumbers } from '../lib/join-whitelist.js'

let pass = 0
const failures = []

function test(name, fn) {
  try {
    fn()
    pass += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`  FAIL ${name} — ${error.message}`)
  }
}

async function testAsync(name, fn) {
  try {
    await fn()
    pass += 1
    console.log(`  ok   ${name}`)
  } catch (error) {
    failures.push(name)
    console.log(`  FAIL ${name} — ${error.message}`)
  }
}

console.log('GitHub 用户名')
test('裸用户名', () => assert.equal(extractUsername('octocat'), 'octocat'))
test('带 @', () => assert.equal(extractUsername('@octocat'), 'octocat'))
test('链接形式', () => assert.equal(extractUsername('https://github.com/octocat'), 'octocat'))
test('带查询串的链接', () => assert.equal(extractUsername('https://github.com/octocat?tab=repositories'), 'octocat'))
test('中文描述里带用户名', () => assert.equal(extractUsername('我的GitHub是 octocat'), 'octocat'))
test('中文标号', () => assert.equal(extractUsername('GitHub 用户名：Octo-Cat'), 'Octo-Cat'))
test('整句中文里只有英文名', () => assert.equal(extractUsername('我的id是 chen7911012012-code'), 'chen7911012012-code'))
test('空值返回空串', () => assert.equal(extractUsername(''), ''))
test('纯中文返回空串', () => assert.equal(extractUsername('我不想填'), ''))
test('保留路径不算用户名', () => assert.equal(extractUsername('https://github.com/orgs/foo'), ''))
test('多段文字里优先链接', () => assert.equal(extractUsername('随便说点什么 https://github.com/torvalds'), 'torvalds'))
test('连字符开头不合法', () => assert.equal(normalizeUsername('-abc'), ''))

console.log('项目链接')
test('标准链接', () => assert.equal(parseRepo('https://github.com/owner/repo').slug, 'owner/repo'))
test('带 .git', () => assert.equal(parseRepo('https://github.com/owner/repo.git').slug, 'owner/repo'))
test('owner/repo 简写', () => assert.equal(parseRepo('owner/repo').slug, 'owner/repo'))
test('ssh 形式', () => assert.equal(parseRepo('git@github.com:owner/repo.git').slug, 'owner/repo'))
test('深链接', () => assert.equal(parseRepo('https://github.com/owner/repo/tree/main/src').slug, 'owner/repo'))
test('尾部斜杠', () => assert.equal(parseRepo('https://github.com/owner/repo/').slug, 'owner/repo'))
test('非 github 返回 null', () => assert.equal(parseRepo('https://gitlab.com/owner/repo'), null))
test('空值返回 null', () => assert.equal(parseRepo(''), null))
test('只有 owner 返回 null', () => assert.equal(parseRepo('https://github.com/owner'), null))

console.log('文案模板')
test('替换 userName / repo', () => {
  const text = renderTemplate('请先给 {repo} 点 star，{user}', { repo: 'a/b', user: 'octocat' })
  assert.equal(text, '请先给 a/b 点 star，octocat')
})
test('未知占位符原样保留', () => {
  assert.equal(renderTemplate('{unknown}', {}), '{unknown}')
})

console.log('入群申请解析')
test('问答列表答案提取', () => {
  const parsed = extractJoinRequest({
    group_openid: 'G1', member_openid: 'M1', join_request_id: 'J1', username: '张三',
    verify_info: { review_qa_list: [{ question: 'GitHub username？', answer: 'octocat' }] },
  })
  assert.equal(parsed.groupOpenid, 'G1')
  assert.equal(parsed.verifyQa[0].answer, 'octocat')
  assert.equal(extractUsername(parsed.verifyQa[0].answer), 'octocat')
})
test('验证消息兜底', () => {
  const parsed = extractJoinRequest({ group_openid: 'G1', member_openid: 'M1', verify_info: { verify_message: '我是 octocat' } })
  assert.equal(extractUsername(parsed.verifyMessage), 'octocat')
})

console.log('GitHub 客户端（假 fetch）')
await testAsync('用户不存在', async () => {
  globalThis.fetch = async () => new Response('{}', { status: 404 })
  const client = createGitHubClient({ getToken: () => '', logger: { warn() {} } })
  const result = await client.verify('nobody-here', 'https://github.com/owner/repo')
  assert.equal(result.reason, 'user-missing')
})
await testAsync('已 star 通过', async () => {
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('/starred')) return new Response(JSON.stringify([{ full_name: 'owner/repo' }]), { status: 200 })
    if (target.includes('/users/')) return new Response(JSON.stringify({ login: 'Octocat', html_url: 'https://github.com/Octocat' }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const client = createGitHubClient({ getToken: () => '', logger: { warn() {} } })
  const result = await client.verify('octocat', 'https://github.com/owner/repo')
  assert.equal(result.ok, true)
  assert.equal(result.reason, 'starred')
  assert.equal(result.username, 'Octocat')
  assert.equal(result.repo, 'owner/repo')
})
await testAsync('没 star', async () => {
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('/starred')) return new Response(JSON.stringify([]), { status: 200 })
    if (target.includes('/users/')) return new Response(JSON.stringify({ login: 'octocat' }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const client = createGitHubClient({ getToken: () => '', logger: { warn() {} } })
  const result = await client.verify('octocat', 'https://github.com/owner/repo')
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'not-starred')
})
await testAsync('缓存命中不重复请求', async () => {
  let calls = 0
  globalThis.fetch = async (url) => {
    calls += 1
    const target = String(url)
    if (target.includes('/starred')) return new Response(JSON.stringify([{ full_name: 'owner/repo' }]), { status: 200 })
    if (target.includes('/users/')) return new Response(JSON.stringify({ login: 'octocat' }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const client = createGitHubClient({ getToken: () => '', logger: { warn() {} } })
  await client.verify('octocat', 'https://github.com/owner/repo')
  const before = calls
  await client.verify('octocat', 'https://github.com/owner/repo')
  assert.equal(calls, before, '第二次应命中缓存')
})
await testAsync('额度用完给出提示', async () => {
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('/starred')) return new Response('{}', { status: 403 })
    if (target.includes('/users/')) return new Response(JSON.stringify({ login: 'octocat' }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const client = createGitHubClient({ getToken: () => '', logger: { warn() {} } })
  const result = await client.verify('octocat', 'https://github.com/owner/repo')
  assert.equal(result.reason, 'network')
  assert.match(result.error, /额度/)
})

await testAsync('两个群各查自己的项目', async () => {
  const seen = []
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.includes('/starred')) {
      seen.push(target)
      // 只给 groupA 的项目点过 star
      return new Response(JSON.stringify([{ full_name: 'aaa/proj-a' }]), { status: 200 })
    }
    if (target.includes('/users/')) return new Response(JSON.stringify({ login: 'octocat' }), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const client = createGitHubClient({ getToken: () => '', logger: { warn() {} } })
  const a = await client.verify('octocat', 'https://github.com/aaa/proj-a')
  const b = await client.verify('octocat', 'https://github.com/bbb/proj-b')
  assert.equal(a.ok, true)
  assert.equal(b.ok, false)
  assert.equal(a.repo, 'aaa/proj-a')
  assert.equal(b.repo, 'bbb/proj-b')
  assert.ok(seen.length >= 1, 'star 核对应走 /users/{user}/starred')
})

console.log('名单链接解析')
test('纯文本每行一个', () => assert.equal(extractQQNumbers('123456789\n987654321').size, 2))
test('逗号空格混排', () => assert.equal(extractQQNumbers('123456789, 987654321；555555').size, 3))
test('JSON 数组/对象', () => {
  assert.equal(extractQQNumbers('{"list":[{"qq":"123456789"},{"uin":987654321}]}').size, 2)
  assert.equal(extractQQNumbers('[123456789,"987654321"]').size, 2)
})
test('HTML 页面里夹着 QQ 号', () => assert.equal(extractQQNumbers('<td>123456789</td>').size, 1))
test('13 位以上长数字不算 QQ 号', () => assert.equal(extractQQNumbers('1734567890123').size, 0))
test('空内容返回空集合', () => {
  assert.equal(extractQQNumbers('').size, 0)
  assert.equal(extractQQNumbers('没有号码').size, 0)
})
test('入群申请里的 QQ 号从 requester_uin 取', () => {
  const parsed = extractJoinRequest({ group_openid: 'G', member_openid: 'M', requester_uin: 123456789 })
  assert.equal(parsed.qq, '123456789')
  assert.equal(extractJoinRequest({ group_openid: 'G', member_openid: 'M' }).qq, '')
})

console.log(failures.length === 0 ? `\n全部通过（${pass} 项）` : `\n${failures.length} 项失败：${failures.join('、')}`)
process.exit(failures.length === 0 ? 0 : 1)
