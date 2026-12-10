/**
 * 公网链接固定性测试：用独立临时数据目录 + 子进程跑真实场景。
 *
 * 场景：端口被旧进程占着 → 启动程序 → 它应该等待而不是换端口
 *      → 旧进程退出 → 程序在**同一端口**起来
 *      → 配置里的端口和公网地址始终保持不变
 *
 * 运行：node test/stable-url.mjs
 */

import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const PORT = 18995
const TOKEN = 'stable-test-token-123456'
const home = mkdtempSync(join(tmpdir(), 'qqsb-stable-'))
const appDir = fileURLToPath(new URL('..', import.meta.url))

// 关键：必须在 import config.js 之前设置，否则会读到正式数据目录
process.env.QQSTARBOT_HOME = home
process.env.QQSTARBOT_NO_BROWSER = '1'
process.env.QQSTARBOT_NO_FUNNEL = '1'
process.env.QQSTARBOT_PORT_WAIT_MS = '3000'

const { saveConfigPatch, getConfig } = await import('../lib/config.js')
saveConfigPatch({
  port: PORT,
  panelToken: TOKEN,
  accounts: [
    { id: 'bot1', name: '机器人', appId: '', appSecret: '', enabled: false },
    { id: 'bot2', name: '备用', appId: '', appSecret: '', enabled: false },
  ],
  publicBaseUrl: 'https://example.ts.net',
  funnelPort: 443,
  funnelPath: '/qqbot',
  funnelAutoRepair: false,
})

let failures = 0
let child = null
let blocker = null
function check(name, condition, detail = '') {
  if (condition) console.log(`  ok   ${name}`)
  else { failures += 1; console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`) }
}
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

try {
  check('配置端口写好', getConfig().port === PORT, String(getConfig().port))

  blocker = net.createServer()
  await new Promise((resolve) => blocker.listen(PORT, '0.0.0.0', resolve))
  console.log(`  (已占用端口 ${PORT} 模拟旧进程)`)

  child = spawn(process.execPath, ['server.js'], {
    cwd: appDir,
    env: {
      ...process.env,
      QQSTARBOT_HOME: home,
      QQSTARBOT_NO_BROWSER: '1',
      QQSTARBOT_NO_FUNNEL: '1',
      QQSTARBOT_PORT_WAIT_MS: '3000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout.on('data', (chunk) => { out += chunk.toString() })
  child.stderr.on('data', (chunk) => { out += chunk.toString() })

  await later(2500)
  check('端口被占用时程序在等待（没有换端口）', /暂时被占用|等待中/.test(out), out.slice(0, 240))
  check('等待期间没有起来', !/已启动/.test(out), out.slice(0, 240))

  await new Promise((resolve) => blocker.close(resolve))
  blocker = null
  console.log('  (旧进程已退出)')
  await later(3000)

  check('端口释放后在同一端口启动', /已启动/.test(out) && out.includes(`:${PORT}/`), out.slice(-300))

  let httpOk = false
  const probe = fetch(`http://127.0.0.1:${PORT}/health`)
    .then((response) => response.status === 200)
    .catch(() => false)
  httpOk = await Promise.race([probe, later(4000).then(() => false)])
  check('HTTP 可访问', httpOk === true)

  const cfg = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8'))
  check('配置里的端口没变', cfg.port === PORT, String(cfg.port))
  check('公网地址没被改掉', cfg.publicBaseUrl === 'https://example.ts.net', String(cfg.publicBaseUrl))
  check('面板 token 没变', cfg.panelToken === TOKEN, String(cfg.panelToken))
} catch (error) {
  failures += 1
  console.log(`  FAIL 测试异常 — ${error instanceof Error ? error.message : String(error)}`)
} finally {
  if (child !== null) {
    try { child.kill() } catch { /* ignore */ }
  }
  if (blocker !== null) {
    try { blocker.close() } catch { /* ignore */ }
  }
  await later(300)
  rmSync(home, { recursive: true, force: true })
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`)
process.exit(failures === 0 ? 0 : 1)
