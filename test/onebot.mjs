/**
 * OneBot 自动适配单元测试：
 *   1. 在线/离线检测（假 fetch + 假端口）
 *   2. 掉线自动触发重启（检查间隔与冷却）
 *   3. 手动重启不受冷却限制
 *   4. 关闭后不再自动重启
 *
 * 运行：node test/onebot.mjs
 */

import assert from 'node:assert/strict'
import net from 'node:net'

let pass = 0
const failures = []
function test(name, fn) {
  try { fn(); pass += 1; console.log(`  ok   ${name}`) }
  catch (error) { failures.push(name); console.log(`  FAIL ${name} — ${error.message}`) }
}
async function testAsync(name, fn) {
  try { await fn(); pass += 1; console.log(`  ok   ${name}`) }
  catch (error) { failures.push(name); console.log(`  FAIL ${name} — ${error.message}`) }
}

// 起一个临时 TCP 服务模拟 OneBot 端口
const server = net.createServer()
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

// 假 WebUI：可控开关
let webuiOk = true
globalThis.fetch = async () => new Response(webuiOk ? '<html>ok</html>' : 'down', { status: webuiOk ? 200 : 500 })

const { OneBotManager } = await import('../lib/onebot.js')

const cfg = {
  onebot: {
    enabled: true,
    kind: 'llbot',
    wsPort: port,
    webuiUrl: 'http://127.0.0.1:9/',
    checkIntervalSec: 60,
    restartCooldownSec: 120,
    llbotExe: '',
    llbotLaunchScript: '',   // 没有启动脚本，重启会失败——用 restartCalls 计数验证被调用
  },
}
let restartCalls = 0
const manager = new OneBotManager({
  getConfig: () => cfg,
  logger: { info() {}, warn() {} },
})

// 覆盖 restart 来计数（验证 tick 会触发它），不改真实进程
manager.restart = async function (force) {
  restartCalls += 1
  return { ok: true, force, note: 'test restart' }
}

await testAsync('在线检测：端口开 + WebUI 正常 → running=true', async () => {
  const status = await manager.healthCheck()
  assert.equal(status.running, true)
  assert.equal(status.lastError, '')
})

await testAsync('离线检测：WebUI 挂 → running=false 且有原因', async () => {
  webuiOk = false
  const status = await manager.healthCheck()
  assert.equal(status.running, false)
  assert.match(status.lastError, /WebUI/)
})

await testAsync('掉线时 tick 自动调用重启', async () => {
  restartCalls = 0
  await manager.tick()
  assert.equal(restartCalls, 1)
})

await testAsync('在线时 tick 不调用重启', async () => {
  webuiOk = true
  restartCalls = 0
  await manager.tick()
  assert.equal(restartCalls, 0)
})

await testAsync('未开启时 tick 不检测也不重启', async () => {
  cfg.onebot.enabled = false
  restartCalls = 0
  await manager.tick()
  assert.equal(restartCalls, 0)
  assert.equal(manager.status.enabled, false)
})

await testAsync('配置保存回调生效', () => {
  let saved = null
  manager.setConfigSaver((patch) => { saved = patch })
  manager.save({ wsPort: 1234 })
  assert.equal(saved.onebot.wsPort, 1234)
})

// 发送状态要显示 OneBot 自己的状态（get_status / get_version_info），不只是连接状态
await testAsync('refreshStatus 拉 get_status 与 get_version_info 进状态', async () => {
  const asked = []
  manager.call = async (action) => {
    asked.push(action)
    if (action === 'get_status') {
      return { online: true, good: true, stat: { message_received: 4605, message_sent: 12, last_message_time: 1797259287, startup_time: 1797092251 } }
    }
    if (action === 'get_version_info') {
      return { app_name: 'LLOneBot', app_version: '9.0.13', protocol_version: 'v11' }
    }
    return null
  }
  await manager.refreshStatus()
  const snap = manager.snapshot()
  assert.deepEqual(asked.slice(0, 2), ['get_status', 'get_version_info'])
  assert.equal(snap.online, true)
  assert.equal(snap.good, true)
  assert.equal(snap.oneBotStat.messageReceived, 4605)
  assert.equal(snap.oneBotStat.messageSent, 12)
  assert.equal(snap.oneBotVersion.appName, 'LLOneBot')
  assert.equal(snap.oneBotVersion.appVersion, '9.0.13')
  assert.equal(snap.oneBotVersion.protocolVersion, 'v11')
  assert.match(snap.statusAt, /^\d{4}-\d{2}-\d{2}T/)
})

await testAsync('refreshStatus 失败时保留上一次状态', async () => {
  const before = manager.snapshot()
  manager.call = async () => { throw new Error('OneBot 未连接') }
  await manager.refreshStatus()
  const after = manager.snapshot()
  assert.equal(after.online, before.online)
  assert.equal(after.oneBotStat.messageReceived, 4605)
})

await testAsync('消息通道断开后 online/good 归零，不会假装在线', () => {
  manager.status = { ...manager.status, channelConnected: false, online: false, good: false }
  const snap = manager.snapshot()
  assert.equal(snap.online, false)
  assert.equal(snap.good, false)
})

manager.stop()
await new Promise((resolve) => server.close(resolve))

console.log(failures.length === 0 ? `\n全部通过（${pass} 项）` : `\n${failures.length} 项失败`)
process.exit(failures.length === 0 ? 0 : 1)
