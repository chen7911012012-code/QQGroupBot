/**
 * OneBot 撤回他人消息测试：
 *   1. 消息通道收到群消息 → 缓存
 *   2. 官方撤回失败 → 自动落到 OneBot delete_msg
 *   3. 缓存的 message_id 能被 findCachedMessage 找到（按 id / QQ号 / 文本）
 *   4. 通道没连时给出明确原因
 *
 * 运行：node test/onebot-recall.mjs
 */

import assert from 'node:assert/strict'

let pass = 0
const failures = []
async function test(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok   ${name}`) }
  catch (error) { failures.push(name); console.log(`  FAIL ${name} — ${error.message}`) }
}

// 假 WebSocket：连上就 ready，send 时按 action 自动回 echo
class FakeSocket extends EventTarget {
  constructor(url) {
    super()
    this.url = url
    this.readyState = 1
    FakeSocket.last = this
    setTimeout(() => this.dispatchEvent(new Event('open')), 5)
  }
  send(payload) {
    const frame = JSON.parse(payload)
    FakeSocket.sent.push(frame)
    const reply = {
      echo: frame.echo,
      retcode: 0,
      data: frame.action === 'get_login_info' ? { user_id: 1174293395, nickname: '小星野' } : {},
    }
    setTimeout(() => {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(reply) }))
    }, 2)
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
}
FakeSocket.sent = []
globalThis.WebSocket = FakeSocket

const { OneBotManager } = await import('../lib/onebot.js')

const cfg = {
  onebot: {
    enabled: true, kind: 'llbot', wsPort: 3002, webuiUrl: '',
    messageChannel: true, accessToken: '',
  },
}
const manager = new OneBotManager({ getConfig: () => cfg, logger: { info() {}, warn() {} } })
// 只看消息通道，跳过端口检测
manager.healthCheck = async () => ({ running: true })
manager.startChannel()
await new Promise((r) => setTimeout(r, 60))

await test('消息通道连上', () => {
  assert.equal(manager.status.channelConnected, true)
  assert.equal(FakeSocket.last?.url, 'ws://127.0.0.1:3002')
})

await test('登录信息拿到 QQ 号', async () => {
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(manager.status.selfId, '1174293395')
})

// 模拟 OneBot 推来一条别人发的群消息
const incoming = {
  post_type: 'message',
  message_type: 'group',
  group_id: 123456789,
  message_id: 98765,
  user_id: 55555,
  self_id: 1174293395,
  raw_message: '我来发个广告',
  time: Math.floor(Date.now() / 1000),
  sender: { user_id: 55555, nickname: '捣乱的', card: '捣乱的人' },
}
await test('收到群消息会进缓存', () => {
  manager.handleChannelMessage(incoming)
  const summary = manager.cacheSummary('123456789')
  assert.equal(summary.count, 1)
  assert.equal(summary.latest.messageId, 98765)
})

await test('按 message_id 找到缓存', () => {
  const hit = manager.findCachedMessage('123456789', { messageId: '98765' })
  assert.equal(hit.messageId, 98765)
})

await test('按 QQ 号找到缓存', () => {
  const hit = manager.findCachedMessage('123456789', { userId: '55555' })
  assert.equal(hit.nickname, '捣乱的人')
})

await test('按文本找到缓存', () => {
  const hit = manager.findCachedMessage('123456789', { text: '广告' })
  assert.equal(hit.messageId, 98765)
})

await test('找不到时返回 null', () => {
  assert.equal(manager.findCachedMessage('123456789', { messageId: '000' }), null)
  assert.equal(manager.findCachedMessage('999', {}), null)
})

await test('deleteMessage 调 OneBot 的 delete_msg', async () => {
  FakeSocket.sent.length = 0
  await manager.deleteMessage(98765)
  const frame = FakeSocket.sent.find((item) => item.action === 'delete_msg')
  assert.ok(frame, '应该发出 delete_msg')
  assert.equal(frame.params.message_id, 98765)
})

await test('deleteMessage 接受字符串 id', async () => {
  FakeSocket.sent.length = 0
  await manager.deleteMessage('98765')
  const frame = FakeSocket.sent.find((item) => item.action === 'delete_msg')
  assert.equal(frame.params.message_id, 98765)
})

await test('缺 id 时报错', async () => {
  await assert.rejects(() => manager.deleteMessage(''), /缺少 message_id/)
})

await test('OneBot 返回错误时 reject（带原因）', async () => {
  const original = FakeSocket.prototype.send
  FakeSocket.prototype.send = function (payload) {
    const frame = JSON.parse(payload)
    setTimeout(() => {
      this.dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ echo: frame.echo, retcode: 100, wording: '消息不存在', message: '消息不存在' }),
      }))
    }, 2)
  }
  await assert.rejects(() => manager.deleteMessage(111), /消息不存在/)
  FakeSocket.prototype.send = original
})

await test('通道没连时给出明确原因', async () => {
  const fresh = new OneBotManager({ getConfig: () => cfg, logger: { info() {}, warn() {} } })
  await assert.rejects(() => fresh.deleteMessage(1), /未连接/)
})

manager.stop()

console.log(failures.length === 0 ? `\n全部通过（${pass} 项）` : `\n${failures.length} 项失败`)
process.exit(failures.length === 0 ? 0 : 1)
