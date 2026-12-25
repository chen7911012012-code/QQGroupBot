/**
 * QQ Star Bot —— 本机服务。
 *
 * 一个进程同时跑多个 QQ 官方机器人账号（默认两个槽位），每个账号各自连接、
 * 各自的群各自配置 GitHub 项目；入群申请按「GitHub 用户是否存在 + 是否 star 了
 * 本群配置的项目」决定自动同意或提示。
 *
 * 面板：http://127.0.0.1:<port>/?token=<panelToken>
 */

import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { readFileSync, appendFileSync, existsSync, readdirSync, mkdirSync, writeFileSync, unlinkSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { connect as netConnect } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOME, LOG_DIR, getConfig, loadConfig, readState, saveState, saveConfigPatch, newToken,
  groupKey, defaultGroupFeatures, normalizeGroupFeatures, normalizeModeration,
  normalizeQaEntry, GROUP_FEATURE_KEYS,
} from './lib/config.js'
import { BotAccount, EVENTS, extractAtMemberOpenids, parseGroupMessageText } from './lib/bot.js'
import { JoinAuditor, renderTemplate } from './lib/audit.js'
import { parseRepo, extractUsername } from './lib/github.js'
import { createUpdater } from './lib/update.js'
import { OneBotManager } from './lib/onebot.js'
import { createCode, renderCodeImage } from './lib/verify-image.js'
import { renderGroupPage } from './ui/group-page.js'
import { renderRemotePage } from './ui/remote-page.js'

const APP_DIR = dirname(fileURLToPath(import.meta.url))
const VERSION = (() => {
  try { return String(JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8')).version || '1.0.0') } catch { return '1.0.0' }
})()
/** 签到精选池：人挑过的图，签到优先从这里抽（跟 DSH 插件共用同一批图）。 */
const CHECKIN_POOL_DIR = join(APP_DIR, 'assets', 'checkin-pool')

// ── 统一日志文件 + 独立日志窗口进程 ─────────────────────────────────────────
const ALL_LOG_FILE = join(LOG_DIR, 'qqstarbot.log')
const LOG_WINDOW_SCRIPT = join(LOG_DIR, 'show-log-window.ps1')
const LOG_WINDOW_PID = join(LOG_DIR, 'show-log-window.pid')

function logText(value) {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack || value.message
  try { return JSON.stringify(value) } catch { return String(value) }
}

function writeAllLog(level, text) {
  try {
    mkdirSync(LOG_DIR, { recursive: true })
    appendFileSync(ALL_LOG_FILE, `${new Date().toISOString()} [${level}] ${text}\n`, 'utf8')
  } catch {
    // 日志窗口是辅助能力，写失败不影响机器人
  }
}

/** 启动独立日志窗口进程（tail 统一日志文件）；关掉窗口不影响机器人，应用重启会自动补开。 */
function ensureLogWindow() {
  if (process.platform !== 'win32') return
  // 测试（数据目录在临时目录）和显式关闭时不弹窗
  if (process.env.QQSTARBOT_NO_LOG_WINDOW === '1') return
  try {
    if (resolve(HOME).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase())) return
  } catch { /* 路径比较失败就继续 */ }
  try {
    const pid = Number(String(readFileSync(LOG_WINDOW_PID, 'utf8')).trim())
    if (Number.isFinite(pid) && pid > 1) {
      try { process.kill(pid, 0); return } catch { /* 旧窗口已关闭，继续重开 */ }
    }
  } catch { /* 还没有 PID 文件 */ }
  try {
    const script = [
      "param([string]$LogFile = '', [string]$PidFile = '')",
      "try { $Host.UI.RawUI.WindowTitle = 'QQ群管机器人 - 实时日志' } catch {}",
      'try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
      'if ($PidFile) { try { $PID | Out-File -FilePath $PidFile -Encoding ascii -Force } catch {} }',
      "Write-Host ('日志文件：' + $LogFile + '（关掉本窗口不影响机器人）') -ForegroundColor Cyan",
      "while (-not (Test-Path -LiteralPath $LogFile)) { Write-Host '等待日志文件创建…'; Start-Sleep -Milliseconds 800 }",
      'Get-Content -LiteralPath $LogFile -Tail 200 -Encoding UTF8 | ForEach-Object { Write-Host $_ }',
      'Get-Content -LiteralPath $LogFile -Tail 0 -Wait -Encoding UTF8 | ForEach-Object { Write-Host $_ }',
    ].join('\n')
    // Windows PowerShell 5.1 读 .ps1 需要 BOM，否则中文会按 ANSI 解码导致脚本语法错误
    writeFileSync(LOG_WINDOW_SCRIPT, `\uFEFF${script}`, 'utf8')
    const child = spawn('cmd.exe', [
      '/c', 'start', '', 'powershell.exe', '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', LOG_WINDOW_SCRIPT, '-LogFile', ALL_LOG_FILE, '-PidFile', LOG_WINDOW_PID,
    ], { detached: true, stdio: 'ignore', windowsHide: false })
    child.unref()
  } catch {
    // 弹窗失败不影响机器人
  }
}

ensureLogWindow()
/**
 * 签到图片类型（跟 DSH 插件保持一致）：二次元 / 风景 / 猫猫 / 美食 / 插画 /
 * 狗狗 / 星空 / 海边 / 花海 / 城市 / 游戏 / 国风 / 水彩 / 像素 / 萌宠 /
 * 雪景 / 森林 / 日落 / 雨天 / 咖啡 / 甜品 / 海洋 / 飞鸟 / 蝴蝶 / 机甲 /
 * 赛博 / 极光 / 秋天 / 植物 / 复古，共 30 种。
 * 每次签到按权重随机抽一个类型，同一个人避开上次用过的类型。
 */
const CHECKIN_CATEGORIES = [
  {
    id: 'anime', name: '二次元', emoji: '🎴', weight: 20,
    queries: ['anime girl wallpaper vertical', 'anime wallpaper phone 4k'],
    keywords: ['anime', 'manga', '二次元', '动漫', '插画', 'illustration'],
  },
  {
    id: 'scenery', name: '风景', emoji: '🌿', weight: 5,
    queries: ['scenery wallpaper vertical', 'nature landscape wallpaper phone', '风景 壁纸 高清'],
    keywords: ['scenery', 'landscape', 'nature', 'mountain', 'lake', '风景', '山水', '自然'],
  },
  {
    id: 'cat', name: '猫猫', emoji: '🐱', weight: 5,
    queries: ['cute cat wallpaper vertical', 'kitten wallpaper phone hd'],
    keywords: ['cat', 'kitten', '猫'],
  },
  {
    id: 'food', name: '美食', emoji: '🍰', weight: 5,
    queries: ['food wallpaper vertical', 'delicious food photography vertical'],
    keywords: ['food', 'meal', 'dish', 'cuisine', '美食', '食物', '料理'],
  },
  {
    id: 'illustration', name: '插画', emoji: '🎨', weight: 5,
    queries: ['cozy illustration wallpaper vertical', 'digital art illustration phone wallpaper'],
    keywords: ['illustration', 'art', 'drawing', '插画', '手绘', '绘画'],
  },
  {
    id: 'dog', name: '狗狗', emoji: '🐶', weight: 5,
    queries: ['cute dog wallpaper vertical', 'puppy wallpaper phone hd'],
    keywords: ['dog', 'puppy', '狗'],
  },
  {
    id: 'night', name: '星空', emoji: '🌌', weight: 5,
    queries: ['starry night sky wallpaper vertical', 'galaxy night wallpaper phone'],
    keywords: ['starry', 'night sky', 'galaxy', 'milky way', 'stars', '星空', '银河', '夜空'],
  },
  {
    id: 'ocean', name: '海边', emoji: '🌊', weight: 5,
    queries: ['ocean beach wallpaper vertical', 'sea waves wallpaper phone'],
    keywords: ['ocean', 'beach', 'sea', 'wave', 'coast', '海边', '大海', '海滩'],
  },
  {
    id: 'flower', name: '花海', emoji: '🌸', weight: 5,
    queries: ['flower wallpaper vertical', 'sakura flower wallpaper phone'],
    keywords: ['flower', 'blossom', 'sakura', 'rose', '花', '樱花'],
  },
  {
    id: 'city', name: '城市', emoji: '🌆', weight: 5,
    queries: ['city skyline wallpaper vertical', 'city night wallpaper vertical'],
    keywords: ['city', 'skyline', 'urban', 'street', '城市', '都市', '街景'],
  },
  {
    id: 'game', name: '游戏', emoji: '🎮', weight: 5,
    queries: ['game art wallpaper vertical', 'gaming phone wallpaper hd'],
    keywords: ['game', 'gaming', 'gamer', '游戏', '电竞'],
  },
  {
    id: 'guofeng', name: '国风', emoji: '🏮', weight: 5,
    queries: ['chinese ink painting wallpaper vertical', 'chinese ancient style illustration wallpaper'],
    keywords: ['chinese', 'ink', 'painting', 'ancient', 'oriental', '国风', '古风', '水墨', '汉服'],
  },
  {
    id: 'watercolor', name: '水彩', emoji: '🖌', weight: 5,
    queries: ['watercolor painting wallpaper vertical', 'watercolor landscape phone wallpaper'],
    keywords: ['watercolor', 'watercolour', 'painting', '水彩'],
  },
  {
    id: 'pixel', name: '像素', emoji: '👾', weight: 5,
    queries: ['pixel art wallpaper vertical', 'pixel art phone wallpaper'],
    keywords: ['pixel', '像素'],
  },
  {
    id: 'cute', name: '萌宠', emoji: '🐹', weight: 5,
    queries: ['cute hamster wallpaper vertical', 'cute rabbit wallpaper phone'],
    keywords: ['hamster', 'rabbit', 'bunny', 'cute', 'pet', '仓鼠', '兔子', '萌宠'],
  },
  {
    id: 'snow', name: '雪景', emoji: '❄️', weight: 5,
    queries: ['snow winter wallpaper vertical', 'snowy landscape wallpaper phone'],
    keywords: ['snow', 'winter', 'snowy', 'ice', '雪', '冬'],
  },
  {
    id: 'forest', name: '森林', emoji: '🌲', weight: 5,
    queries: ['forest wallpaper vertical', 'misty forest wallpaper phone'],
    keywords: ['forest', 'woods', 'trees', '森林', '树林'],
  },
  {
    id: 'sunset', name: '日落', emoji: '🌅', weight: 5,
    queries: ['sunset sky wallpaper vertical', 'sunset beach wallpaper phone'],
    keywords: ['sunset', 'sunrise', 'dusk', 'sun', '日落', '晚霞', '夕阳'],
  },
  {
    id: 'rain', name: '雨天', emoji: '🌧', weight: 5,
    queries: ['rainy day wallpaper vertical', 'rain street wallpaper phone'],
    keywords: ['rain', 'rainy', 'umbrella', '雨'],
  },
  {
    id: 'coffee', name: '咖啡', emoji: '☕', weight: 5,
    queries: ['coffee wallpaper vertical', 'coffee cup wallpaper phone'],
    keywords: ['coffee', 'latte', 'cafe', 'espresso', '咖啡'],
  },
  {
    id: 'dessert', name: '甜品', emoji: '🍮', weight: 5,
    queries: ['dessert wallpaper vertical', 'cake wallpaper vertical hd'],
    keywords: ['dessert', 'cake', 'sweet', 'pastry', 'macaron', 'cupcake', '甜品', '蛋糕', '甜点'],
  },
  {
    id: 'whale', name: '海洋', emoji: '🐋', weight: 5,
    queries: ['whale underwater wallpaper vertical', 'whale ocean wallpaper phone'],
    keywords: ['whale', 'ocean', 'underwater', 'sea', '鲸', '海洋', '海底'],
  },
  {
    id: 'bird', name: '飞鸟', emoji: '🐦', weight: 5,
    queries: ['bird photography wallpaper vertical', 'bird wallpaper phone'],
    keywords: ['bird', 'birds', '鸟', '飞鸟'],
  },
  {
    id: 'butterfly', name: '蝴蝶', emoji: '🦋', weight: 5,
    queries: ['butterfly wallpaper vertical', 'butterfly phone wallpaper'],
    keywords: ['butterfly', 'butterflies', '蝴蝶'],
  },
  {
    id: 'mecha', name: '机甲', emoji: '🤖', weight: 5,
    queries: ['mecha wallpaper vertical', 'mecha robot phone wallpaper'],
    keywords: ['mecha', 'robot', 'gundam', '机甲', '机器人'],
  },
  {
    id: 'cyberpunk', name: '赛博', emoji: '🌃', weight: 5,
    queries: ['cyberpunk city wallpaper vertical', 'cyberpunk phone wallpaper'],
    keywords: ['cyberpunk', 'neon', 'sci-fi', 'futuristic', '赛博', '霓虹'],
  },
  {
    id: 'aurora', name: '极光', emoji: '🌠', weight: 5,
    queries: ['aurora borealis wallpaper vertical', 'northern lights wallpaper phone'],
    keywords: ['aurora', 'northern lights', 'polar', '极光'],
  },
  {
    id: 'autumn', name: '秋天', emoji: '🍁', weight: 5,
    queries: ['autumn leaves wallpaper vertical', 'autumn forest wallpaper phone'],
    keywords: ['autumn', 'fall', 'maple', 'leaves', '秋', '枫叶'],
  },
  {
    id: 'plant', name: '植物', emoji: '🪴', weight: 5,
    queries: ['plant wallpaper vertical', 'green plants wallpaper phone'],
    keywords: ['plant', 'plants', 'leaf', 'botanical', 'succulent', '植物', '绿植', '多肉'],
  },
  {
    id: 'retro', name: '复古', emoji: '📼', weight: 5,
    queries: ['retro aesthetic wallpaper vertical', 'vaporwave wallpaper phone'],
    keywords: ['retro', 'vintage', 'vaporwave', 'synthwave', '复古'],
  },
]
const CHECKIN_CATEGORY_BY_ID = new Map(CHECKIN_CATEGORIES.map((category) => [category.id, category]))
function resolveCheckinCategory(avoid = '') {
  const list = CHECKIN_CATEGORIES.filter((category) => category.id !== String(avoid ?? ''))
  const pool = list.length > 0 ? list : CHECKIN_CATEGORIES
  const total = pool.reduce((sum, category) => sum + category.weight, 0)
  let roll = Math.random() * total
  for (const category of pool) {
    roll -= category.weight
    if (roll <= 0) return category
  }
  return pool[0]
}

/** 签到联网图缓存目录：每次联网取的新图落盘到这里，用 /checkin-online/<sha1>.<ext> 给平台拉。 */
const CHECKIN_ONLINE_DIR = join(HOME, 'checkin-online')
const CHECKIN_ONLINE_KEEP = 80
const CHECKIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const CHECKIN_STOCK_HOSTS = [
  '699pic', 'shutterstock', 'alamy', 'istockphoto', 'dreamstime', 'iconscout', 'vecteezy',
  'stock.adobe', '123rf', 'depositphotos', 'freepik', 'gettyimages', 'pixabay',
  'nipic', 'sucai', '16pic', '588ku', 'qiantu', 'pikbest', 'huitu', 'ibaotu',
]

/** 从图片字节里读宽高（PNG / JPEG / GIF / WebP / BMP）。 */
function readImageSizeFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 20) return null
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (buffer.length < 24) return null
    const width = buffer.readUInt32BE(16)
    const height = buffer.readUInt32BE(20)
    return width > 0 && height > 0 ? { width, height } : null
  }
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
    return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
  }
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) {
    if (buffer.length < 26) return null
    return { width: Math.abs(buffer.readInt32LE(18)), height: Math.abs(buffer.readInt32LE(22)) }
  }
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) {
    const chunk = buffer.subarray(12, 16).toString('ascii')
    if (chunk === 'VP8X' && buffer.length >= 30) {
      return {
        width: 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)),
        height: 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)),
      }
    }
    if (chunk === 'VP8L' && buffer.length >= 25) {
      const bits = buffer.readUInt32LE(21)
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
    }
    if (chunk === 'VP8 ' && buffer.length >= 30) {
      for (let index = 12; index < Math.min(buffer.length - 8, 4096); index += 1) {
        if (buffer[index] === 0x9d && buffer[index + 1] === 0x01 && buffer[index + 2] === 0x2a) {
          return { width: buffer.readUInt16LE(index + 3) & 0x3fff, height: buffer.readUInt16LE(index + 5) & 0x3fff }
        }
      }
    }
    return null
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let index = 2
    while (index < buffer.length - 9) {
      if (buffer[index] !== 0xff) { index += 1; continue }
      const marker = buffer[index + 1]
      if (marker === 0xff) { index += 1; continue }
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { index += 2; continue }
      const length = buffer.readUInt16BE(index + 2)
      const isSof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)
      if (isSof && index + 9 <= buffer.length) {
        return { height: buffer.readUInt16BE(index + 5), width: buffer.readUInt16BE(index + 7) }
      }
      if (!Number.isFinite(length) || length < 2) return null
      index += 2 + length
    }
    return null
  }
  return null
}

/** Bing 图片搜索：按分类关键词 + 随机页取候选直链，标题/来源页/描述必须能看出属于这个分类。 */
async function searchBingCheckinCandidates(queries, keywords = []) {
  const list = Array.isArray(queries) && queries.length > 0 ? queries : []
  if (list.length === 0) return []
  const query = list[Math.floor(Math.random() * list.length)]
  const first = [1, 36, 71][Math.floor(Math.random() * 3)]
  const url = `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=${first}&count=35&mkt=zh-CN&adlt=strict&qft=+filterui:imagesize-large+filterui:aspect-tall`
  try {
    const response = await fetch(url, {
      headers: { 'user-agent': CHECKIN_UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' },
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) return []
    const html = await response.text()
    const decode = (text) => String(text ?? '')
      .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    const found = new Map()
    for (const match of html.matchAll(/\bm="([^"]+)"/g)) {
      try {
        const data = JSON.parse(decode(match[1]))
        const raw = String(data?.murl ?? '').replace(/\\\//g, '/').replace(/\\u0026/g, '&')
        if (!/^https?:\/\//i.test(raw) || found.has(raw)) continue
        const host = new URL(raw).hostname.toLowerCase()
        if (CHECKIN_STOCK_HOSTS.some((blocked) => host.includes(blocked))) continue
        if (/\.svg(\?|$)/i.test(raw)) continue
        if (keywords.length > 0) {
          const hay = `${data?.t ?? ''} ${data?.purl ?? ''} ${data?.desc ?? ''} ${raw}`.toLowerCase()
          if (!keywords.some((keyword) => hay.includes(String(keyword).toLowerCase()))) continue
        }
        found.set(raw, { url: raw, title: String(data?.t ?? ''), desc: String(data?.desc ?? '') })
      } catch { /* 这条解析不了就跳过 */ }
    }
    if (found.size === 0) {
      for (const match of html.matchAll(/murl(?:&quot;|")\s*:\s*(?:&quot;|")([^"&]+)/g)) {
        const raw = match[1].replace(/\\\//g, '/').replace(/\\u0026/g, '&')
        if (!/^https?:\/\//i.test(raw) || found.has(raw)) continue
        try {
          const host = new URL(raw).hostname.toLowerCase()
          if (CHECKIN_STOCK_HOSTS.some((blocked) => host.includes(blocked))) continue
        } catch { continue }
        if (/\.svg(\?|$)/i.test(raw)) continue
        found.set(raw, { url: raw })
      }
    }
    return [...found.values()]
  } catch {
    return []
  }
}

/** 下载并校验一张签到图：是图片、够大、不超过 9MB、能读出宽高、构图合适。 */
async function downloadCheckinImage(url) {
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': CHECKIN_UA, accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
      signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) return null
    const type = String(response.headers.get('content-type') || '').toLowerCase()
    if (type && !type.startsWith('image/')) return null
    const declared = Number(response.headers.get('content-length') || 0)
    if (Number.isFinite(declared) && declared > 9_000_000) return null
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length < 30000 || buffer.length > 9_000_000) return null
    const size = readImageSizeFromBuffer(buffer)
    if (size === null || size.width <= 0 || size.height <= 0) return null
    if (Math.min(size.width, size.height) < 650) return null
    const ratio = size.height / size.width
    if (ratio < 0.6 || ratio > 2.6) return null
    return { buffer, width: size.width, height: size.height, contentType: type || 'image/jpeg' }
  } catch {
    return null
  }
}

/** 只保留最新 80 张联网签到图，避免缓存目录无限长大。 */
function pruneCheckinOnlineImages() {
  try {
    const files = readdirSync(CHECKIN_ONLINE_DIR).filter((name) => /^[a-f0-9]{40}\.(jpg|png|webp|gif)$/.test(name))
    if (files.length <= CHECKIN_ONLINE_KEEP) return
    const sorted = files
      .map((name) => {
        try { return { name, mtime: statSync(join(CHECKIN_ONLINE_DIR, name)).mtimeMs } } catch { return { name, mtime: 0 } }
      })
      .sort((left, right) => right.mtime - left.mtime)
    for (const item of sorted.slice(CHECKIN_ONLINE_KEEP)) {
      try { unlinkSync(join(CHECKIN_ONLINE_DIR, item.name)) } catch { /* 忽略 */ }
    }
  } catch { /* 忽略 */ }
}

function saveCheckinOnlineImage(image) {
  try {
    mkdirSync(CHECKIN_ONLINE_DIR, { recursive: true })
    const sha1 = createHash('sha1').update(image.buffer).digest('hex')
    const ext = image.contentType.includes('png') ? 'png'
      : image.contentType.includes('webp') ? 'webp'
        : image.contentType.includes('gif') ? 'gif' : 'jpg'
    const file = `${sha1}.${ext}`
    const path = join(CHECKIN_ONLINE_DIR, file)
    if (!existsSync(path)) writeFileSync(path, image.buffer)
    pruneCheckinOnlineImages()
    return { file, hash: sha1 }
  } catch {
    return null
  }
}

/**
 * 联网找一张没用过的签到图（每次签到都去网上取新图）。
 * 顺序：分类专用 API（猫/狗）→ Bing 分类关键词（标题/来源页要能看出属于该分类）→ 二次元 nekos.best。
 * 找不到就返回 null，由上层回退到「同分类的精选池」，不会拿不相干的图冒充这个类型。
 */
async function fetchOnlineCheckinImage(category, usedHashes = new Set()) {
  const groups = []
  if (category.id === 'cat') {
    try {
      const response = await fetch('https://api.thecatapi.com/v1/images/search?limit=10&mime_types=jpg,png', {
        headers: { 'user-agent': CHECKIN_UA }, signal: AbortSignal.timeout(8000),
      })
      if (response.ok) {
        const list = await response.json().catch(() => null)
        if (Array.isArray(list)) groups.push(list.map((item) => ({ url: String(item?.url ?? '') })))
      }
    } catch { /* 换下一个图源 */ }
  }
  if (category.id === 'dog') {
    try {
      const response = await fetch('https://dog.ceo/api/breeds/image/random/10', {
        headers: { 'user-agent': CHECKIN_UA }, signal: AbortSignal.timeout(8000),
      })
      if (response.ok) {
        const data = await response.json().catch(() => null)
        if (Array.isArray(data?.message)) groups.push(data.message.map((url) => ({ url })))
      }
    } catch { /* 换下一个图源 */ }
  }
  if (category.id === 'anime') {
    try {
      const response = await fetch('https://nekos.best/api/v2/neko?amount=20', {
        headers: { 'user-agent': CHECKIN_UA }, signal: AbortSignal.timeout(8000),
      })
      if (response.ok) {
        const data = await response.json().catch(() => null)
        if (Array.isArray(data?.results)) groups.push(data.results.map((item) => ({ url: String(item?.url ?? '') })))
      }
    } catch { /* 换下一个图源 */ }
  }
  // Bing 按分类关键词找：一次试 2 个不同的关键词
  const queryList = [...(category.queries ?? [])].sort(() => Math.random() - 0.5).slice(0, 2)
  for (const query of queryList) {
    try {
      groups.push(await searchBingCheckinCandidates([query], category.keywords ?? []))
    } catch { /* 换下一个图源 */ }
  }
  const base = publicPanelBase().replace(/\/+$/, '')
  const tryGroup = async (candidates, limit) => {
    let attempts = 0
    for (const candidate of candidates) {
      if (attempts >= limit) break
      attempts += 1
      const image = await downloadCheckinImage(String(candidate?.url ?? ''))
      if (image === null) continue
      const hash = createHash('sha1').update(image.buffer).digest('hex')
      if (usedHashes.has(hash)) continue
      const saved = saveCheckinOnlineImage(image)
      if (saved === null) continue
      return {
        url: `${base}/checkin-online/${saved.file}`,
        width: image.width,
        height: image.height,
        character: '',
        work: '',
        category: category.id,
        categoryName: category.name,
        categoryEmoji: category.emoji,
        onlineHash: hash,
        imageLabel: checkinContentLabel(`${candidate?.title ?? ''} ${candidate?.desc ?? ''}`),
        poolFile: '',
      }
    }
    return null
  }
  for (const group of groups) {
    const candidates = group
      .filter((item) => /^https?:\/\//i.test(String(item?.url ?? '')))
      .sort(() => Math.random() - 0.5)
    const found = await tryGroup(candidates, 6)
    if (found !== null) return found
  }
  return null
}

/** 从搜索结果标题 / 描述（或精选池文件名）里提炼「这张图具体是什么」的中文小标签。 */
const CHECKIN_LABEL_RULES = [
  [/\bcupcakes?\b|纸杯蛋糕/i, '纸杯蛋糕'],
  [/\bcakes?\b|蛋糕/i, '蛋糕'],
  [/\bmacarons?\b|马卡龙/i, '马卡龙'],
  [/\bdonuts?\b|\bdoughnuts?\b|甜甜圈/i, '甜甜圈'],
  [/\bcookies?\b|饼干/i, '饼干'],
  [/\bpuddings?\b|布丁/i, '布丁'],
  [/\bice\s*cream\b|冰淇淋/i, '冰淇淋'],
  [/\bchocolate\b|巧克力/i, '巧克力'],
  [/\bstrawberr(?:y|ies)\b|草莓/i, '草莓'],
  [/\bcherr(?:y|ies)\b|樱桃/i, '樱桃'],
  [/\bmatcha\b|抹茶/i, '抹茶'],
  [/\b(?:coffee|latte|espresso|cappuccino)\b|咖啡/i, '咖啡'],
  [/\b(?:ramen|noodles?)\b|拉面|面条/i, '面'],
  [/\bsushi\b|寿司/i, '寿司'],
  [/\bpizza\b|披萨/i, '披萨'],
  [/\bburgers?\b|汉堡/i, '汉堡'],
  [/\b(?:cats?|kittens?)\b|猫/i, '猫'],
  [/\b(?:dogs?|pupp(?:y|ies))\b|狗/i, '狗'],
  [/\b(?:rabbits?|bunn(?:y|ies))\b|兔/i, '兔子'],
  [/\bhamsters?\b|仓鼠/i, '仓鼠'],
  [/\bbirds?\b|鸟/i, '鸟'],
  [/\bwhales?\b|鲸/i, '鲸鱼'],
  [/\bbutterfl(?:y|ies)\b|蝴蝶/i, '蝴蝶'],
  [/\bflowers?\b|\bblossoms?\b|\bsakura\b|花/i, '花'],
  [/\bforests?\b|\bwoods\b|森林/i, '森林'],
  [/\bmountains?\b|山/i, '山'],
  [/\blakes?\b|湖/i, '湖'],
  [/\bwaterfalls?\b|瀑布/i, '瀑布'],
  [/\brivers?\b|河/i, '河'],
  [/\b(?:ocean|beach|beaches|waves?|seas?)\b|海边|大海/i, '海'],
  [/\b(?:sunset|sunrise|dusk)s?\b|晚霞|日落/i, '日落'],
  [/\b(?:starry|galaxy|galaxies)\b|\bmilky\s*way\b|\bnight\s*sky\b|星空|银河/i, '星空'],
  [/\b(?:snow|snowy|winter)\b|雪/i, '雪'],
  [/\brain(?:y|s)?\b|雨/i, '雨'],
  [/\b(?:city|cities|skyline|urban|downtown)\b|城市/i, '城市'],
  [/\b(?:cyberpunk|neon)\b|赛博/i, '赛博朋克'],
  [/\b(?:robots?|mecha)\b|机甲/i, '机甲'],
  [/\bpixel\b|像素/i, '像素'],
  [/\bwatercolou?r\b|水彩/i, '水彩'],
  [/\b(?:chinese|ink|oriental)\b|古风|水墨|国风/i, '国风'],
  [/\b(?:autumn|maple|fall)\b|秋/i, '秋叶'],
  [/\b(?:plants?|leaf|leaves|succulent)\b|植物/i, '植物'],
  [/\b(?:retro|vintage|vaporwave|synthwave)\b|复古/i, '复古'],
  [/\b(?:aurora|northern\s*lights)\b|极光/i, '极光'],
  [/\bmoon\b|月亮/i, '月亮'],
  [/\bcastles?\b|城堡/i, '城堡'],
  [/\b(?:houses?|cabins?|cottages?)\b|小屋/i, '小屋'],
  [/\bbridges?\b|桥/i, '桥'],
  [/\b(?:roads?|streets?)\b|街/i, '街道'],
  [/\bcars?\b|汽车/i, '汽车'],
  [/\btrains?\b|火车/i, '火车'],
  [/\b(?:games?|gaming|gamer)\b|游戏/i, '游戏'],
]
function checkinContentLabel(text) {
  const hay = String(text ?? '').toLowerCase()
  if (hay.length === 0) return ''
  const labels = []
  for (const [pattern, label] of CHECKIN_LABEL_RULES) {
    if (labels.includes(label)) continue
    if (pattern.test(hay)) labels.push(label)
    if (labels.length >= 2) break
  }
  return labels.join(' · ')
}
/** 精选池文件名 `64-美食-草莓塔.jpg` → 内容标签 `草莓塔`。 */
function poolCheckinLabel(file) {
  const base = String(file ?? '').replace(/\.[a-z0-9]+$/i, '')
  const parts = base.split('-').filter(Boolean)
  return parts.length > 2 ? parts.slice(2).join('-') : ''
}

const logger = {
  info: (msg) => {
    writeAllLog('INFO', logText(msg))
    console.log(`${new Date().toISOString()} ${msg}`)
  },
  warn: (msg) => {
    writeAllLog('WARN', logText(msg))
    console.warn(`${new Date().toISOString()} WARN ${msg}`)
  },
  error: (msg) => {
    writeAllLog('ERROR', logText(msg))
    console.error(`${new Date().toISOString()} ERROR ${msg}`)
  },
}
writeAllLog('INFO', `===== QQ群管机器人启动（版本 ${VERSION}，数据目录 ${HOME}）=====`)

let state = readState()
let saveTimer = null
function persist() {
  if (saveTimer !== null) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    saveState(state)
  }, 400)
}
function persistNow() {
  if (saveTimer !== null) clearTimeout(saveTimer)
  saveTimer = null
  saveState(state)
}

// ── 账号管理 ────────────────────────────────────────────────────────────────
const bots = new Map()
let onebotGroupsCache = []
let onebotSyncStats = { total: 0, mapped: 0, created: 0, at: 0, error: '' }
const memberIdMap = () => {
  if (state.memberIdMap === null || typeof state.memberIdMap !== 'object') state.memberIdMap = {}
  return state.memberIdMap
}

function configuredAccountId() {
  const configured = getConfig().onebot?.accountId
  if (configured && getConfig().accounts.some((item) => item.id === configured && item.appId && item.appSecret)) return configured
  return getConfig().accounts.find((item) => item.appId && item.appSecret)?.id ?? ''
}

function findGroupByGroupId(accountId, groupId) {
  const id = String(groupId ?? '')
  if (id.length === 0) return null
  return state.groups.find((item) => item.accountId === accountId && String(item.groupId ?? '') === id) ?? null
}

function findOfficialGroupByGroupId(groupId) {
  const id = String(groupId ?? '')
  if (id.length === 0) return null
  // OneBot 群号只能确认“官方群存在”，openid 必须仍以官方事件/映射为准，不能伪造
  const mapped = Object.entries(state.groupIdMap ?? {}).find(([, value]) => String(value) === id)
  if (mapped) return state.groups.find((item) => item.groupOpenid === mapped[0]) ?? null
  return null
}

function setGroupIdMapping(accountId, groupOpenid, groupId) {
  const openid = String(groupOpenid ?? '')
  const id = String(groupId ?? '')
  if (openid.length === 0 || id.length === 0) return
  if (state.groupIdMap === null || typeof state.groupIdMap !== 'object') state.groupIdMap = {}
  state.groupIdMap[openid] = id
  const group = findGroup(state, accountId, openid)
  if (group !== null) {
    group.groupId = id
    group.source = String(group.groupOpenid).startsWith('onebot:') ? 'onebot' : 'both'
  }
}

function registerOneBotGroups(groups, requestedAccountId = '') {
  const accountId = requestedAccountId || configuredAccountId()
  if (accountId.length === 0) {
    logger.warn('OneBot 已拉到群，但还没有配置官方机器人账号，暂时无法归属群')
    return { total: groups.length, mapped: 0, created: 0 }
  }
  let mapped = 0
  let created = 0
  for (const raw of groups) {
    const groupId = String(raw?.group_id ?? '').trim()
    if (groupId.length === 0) continue
    const name = String(raw?.group_name ?? raw?.name ?? '').trim().slice(0, 60)
    let group = findGroupByGroupId(accountId, groupId)
    if (group === null) {
      // 老数据可能只有 openid→群号映射
      const mappedEntry = Object.entries(state.groupIdMap ?? {}).find(([, id]) => String(id) === groupId)
      if (mappedEntry) group = findGroup(state, accountId, mappedEntry[0]) ?? null
    }
    if (group === null && name.length > 0) {
      // 官方事件登记过同名群：唯一匹配时才认，避免串群
      const sameName = state.groups.filter((item) => item.accountId === accountId && !item.groupId && item.name === name)
      if (sameName.length === 1) group = sameName[0]
    }
    if (group === null) {
      group = {
        id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        accountId,
        groupOpenid: `onebot:${groupId}`,
        groupId,
        name,
        source: 'onebot',
        starEnabled: false,
        repoUrl: '',
        pageToken: newToken(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      state.groups.push(group)
      created += 1
    } else {
      mapped += 1
    }
    group.groupId = groupId
    group.source = String(group.groupOpenid).startsWith('onebot:') ? 'onebot' : 'both'
    if (name.length > 0) group.name = name
    group.memberCount = Number(raw?.member_count) || group.memberCount || 0
    group.maxMemberCount = Number(raw?.max_member_count) || group.maxMemberCount || 0
    group.ownerId = String(raw?.owner_id ?? group.ownerId ?? '')
    group.joinedAt = Number(raw?.group_create_time) || group.joinedAt || 0
    group.avatarUrl = String(raw?.avatar_url ?? group.avatarUrl ?? '')
    group.syncedAt = new Date().toISOString()
    group.syncError = ''
    // OneBot 群列表里能看到 = 机器人还在这个群，恢复后台显示
    if (group.notMember === true) {
      delete group.notMember
      delete group.leftAt
    }
    setGroupIdMapping(accountId, group.groupOpenid, groupId)
  }
  onebotGroupsCache = groups
  onebotSyncStats = { total: groups.length, mapped, created, at: Date.now(), error: '' }
  persistNow()
  broadcast()
  logger.info(`OneBot 群列表：${groups.length} 个，匹配 ${mapped} 个，新登记 ${created} 个`)
  return onebotSyncStats
}

async function syncOneBotGroups() {
  if (onebot.status.channelConnected !== true) throw new Error('OneBot 消息通道未连接')
  const groups = await onebot.getGroupList()
  const stats = registerOneBotGroups(groups)
  return { ok: true, ...stats, state: snapshot() }
}

/**
 * 机器人进入任何群聊都先发「请加主人」提示（只在群里发，私聊不发）。
 * 同一个群只发一次；机器人被移出群后会清记录，再进群重新发。
 * 发送失败不记「已发过」，下次事件还能再试。
 */
async function sendJoinBanner(accountId, groupOpenid, groupName = '') {
  const config = getConfig()
  if (config.joinBannerEnabled === false) return
  const openid = String(groupOpenid ?? '')
  if (openid.length === 0) return
  const key = `${accountId}:${openid}`
  if (state.joinBanners[key] === true) return
  const text = String(config.joinBannerText ?? '').trim() || '请加主人3645411938开启功能'
  state.joinBanners[key] = true
  persist()
  try {
    const bot = botForGroup(accountId, openid)
    if (bot === null) throw new Error('机器人账号未配置')
    await bot.sendGroupText(openid, text)
    logger.info(`[${accountId}] 已向新群 ${groupName || openid} 发送开功能提示`)
  } catch (error) {
    delete state.joinBanners[key]
    persist()
    logger.warn(`[${accountId}] 新群开功能提示发送失败：${error instanceof Error ? error.message : String(error)}`)
  }
}

function createBots() {
  const config = getConfig()
  for (const profile of config.accounts) {
    if (bots.has(profile.id)) continue
    const bot = new BotAccount(profile, { logger })
    bot.addEventListener(EVENTS.joinRequest, (event) => {
      void auditor.handle(event.detail).catch((error) => {
        logger.warn(`处理入群申请失败：${error instanceof Error ? error.message : String(error)}`)
      })
    })
    bot.addEventListener(EVENTS.state, () => broadcast())
    bot.addEventListener(EVENTS.log, (event) => {
      state.log.push({ at: event.detail.at, accountId: event.detail.accountId, accountName: event.detail.accountName, account: event.detail.accountName, text: event.detail.text, level: event.detail.ok === false ? 'error' : 'info' })
      if (state.log.length > 300) state.log = state.log.slice(-300)
      persist()
      broadcast()
    })
    bot.addEventListener('groupAdded', (event) => {
      const { accountId, groupOpenid, groupName } = event.detail
      if (groupOpenid.length === 0) return
      markGroupMember(accountId, groupOpenid)
      const existing = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      if (existing === null) {
        state.groups.push({
          id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          accountId,
          groupOpenid,
          name: groupName.slice(0, 60),
          starEnabled: false,
          repoUrl: '',
          pageToken: newToken(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        logger.info(`[${profile.name}] 新群登记：${groupName || groupOpenid}`)
        persistNow()
        broadcast()
      }
      // 机器人进入任何群聊都先发「请加主人」提示（只在群里发，私聊不发；被移出群后重进会重发）
      void sendJoinBanner(accountId, groupOpenid, groupName).catch(() => {})
    })
    bot.addEventListener('groupRemoved', (event) => {
      const { accountId, groupOpenid } = event.detail
      if (groupOpenid.length === 0) return
      // 机器人被移出群：后台不再显示这个群，但登记记录与分群网页链接保留
      markGroupNotMember(accountId, groupOpenid, '收到被移出群事件')
    })
    attachBotListeners(bot)
    bots.set(profile.id, bot)
  }
}

const auditor = new JoinAuditor({
  config: () => getConfig(),
  getState: () => state,
  saveState: (next) => { state = next; persist() },
  botManager: { get: (id) => bots.get(id) ?? null, list: () => [...bots.values()] },
  logger,
  groupActions: {
    sendText: (args) => sendTextToGroup(args),
    approveJoin: (args) => approveJoinWithFallback(args),
    // 入群申请通知带按钮：点一下客户端自动发送「同意/拒绝 申请号」
    sendKeyboard: async ({ accountId, bot, groupOpenid, markdown, keyboard }) => {
      const adapter = botForGroup(accountId, groupOpenid) ?? bot
      if (!adapter || typeof adapter.sendGroupKeyboard !== 'function') return false
      await adapter.sendGroupKeyboard(groupOpenid, { markdown, keyboard })
      return true
    },
  },
})

const updater = createUpdater({
  version: VERSION,
  logger,
  getToken: () => getConfig().githubToken,
})

// OneBot 自动适配：掉线自动检测并重启（仅应用程序）
const onebot = new OneBotManager({
  getConfig: () => getConfig(),
  logger,
})
onebot.setConfigSaver((patch) => saveConfigPatch(patch))
onebot.onGroups = (groups) => registerOneBotGroups(groups)
onebot.start()
setInterval(() => {
  if (onebot.status.channelConnected === true && getConfig().onebot?.groupSyncEnabled !== false) {
    void onebot.syncGroups().catch((error) => logger.warn(`群列表同步失败：${error.message}`))
  }
}, Math.max(60, Number(getConfig().onebot?.groupSyncIntervalSec) || 300) * 1000).unref?.()
// 官方群成员状态巡检：机器人被踢/退出的群后台不再显示（分群链接保留），重新进群恢复显示
setInterval(() => {
  void sweepGroupMembership().catch((error) => logger.warn(`群成员状态巡检失败：${error instanceof Error ? error.message : String(error)}`))
}, Math.max(10, Number(getConfig().onebot?.groupSyncIntervalSec) || 300) * 1000).unref?.()

// ── QA 关键词匹配（本地，无外部 LLM） ──────────────────────────────────────
function normalizeText(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}
function bigrams(text) {
  const set = new Set()
  if (text.length <= 1) {
    if (text.length === 1) set.add(text)
    return set
  }
  for (let index = 0; index < text.length - 1; index += 1) set.add(text.slice(index, index + 2))
  return set
}
function diceSimilarity(left, right) {
  const a = bigrams(left)
  const b = bigrams(right)
  if (a.size === 0 || b.size === 0) return 0
  let intersection = 0
  for (const gram of a) if (b.has(gram)) intersection += 1
  return (2 * intersection) / (a.size + b.size)
}
function matchQa(question, { loose = false } = {}) {
  const query = normalizeText(question)
  if (query.length === 0) return null
  let best = null
  for (const entry of state.qa) {
    if (entry.enabled === false) continue
    const target = normalizeText(entry.question)
    if (target.length === 0) continue
    const keywords = entry.keywords.map(normalizeText).filter(Boolean)
    let score = 0
    if (target === query) score = 1
    // 整句就是一个关键词（严格模式也认，方便「群规」「价格」这种单问）
    else if (keywords.some((keyword) => keyword === query)) score = 0.98
    else if (loose && keywords.length > 0 && keywords.every((keyword) => query.includes(keyword))) score = 0.95
    else if (loose && target.length >= 2 && (query.includes(target) || target.includes(query))) score = 0.85
    else if (loose) score = diceSimilarity(query, target)
    if (best === null || score > best.score) best = { entry, score }
  }
  if (best === null || best.score < 0.45) return null
  return best
}

// ── 群功能开关：合并到 state.groupFeatures[accountId:groupOpenid] ──────────
function getGroupFeatures(accountId, groupOpenid) {
  const key = groupKey(accountId, groupOpenid)
  const stored = state.groupFeatures[key]
  const features = normalizeGroupFeatures(stored)
  const group = findGroup(state, accountId, groupOpenid)
  // 老配置：star 审核沿用 state.groups[].starEnabled
  if (group?.starEnabled === true) features.joinStar = true
  return features
}
function setGroupFeatures(accountId, groupOpenid, patch) {
  const key = groupKey(accountId, groupOpenid)
  const features = getGroupFeatures(accountId, groupOpenid)
  if (patch !== null && typeof patch === 'object') {
    for (const name of GROUP_FEATURE_KEYS) {
      if (patch[name] === undefined) continue
      features[name] = patch[name] === true
    }
    if (Array.isArray(patch.enabled)) {
      const enabled = new Set(patch.enabled.map((item) => String(item ?? '')))
      for (const name of GROUP_FEATURE_KEYS) features[name] = enabled.has(name)
    }
  }
  state.groupFeatures[key] = features
  const group = findGroup(state, accountId, groupOpenid)
  if (group !== undefined && group !== null) {
    // 保存时同步 star 审核（向下兼容）
    if (features.joinStar === true && parseRepo(group.repoUrl) !== null) group.starEnabled = true
    else if (features.joinStar === false) group.starEnabled = false
  }
  persist()
  return features
}
function enableFeature(accountId, groupOpenid, name) {
  const features = getGroupFeatures(accountId, groupOpenid)
  if (features[name] === true) return
  features[name] = true
  state.groupFeatures[groupKey(accountId, groupOpenid)] = features
  persist()
}
function isFeatureOn(accountId, groupOpenid, name) {
  return getGroupFeatures(accountId, groupOpenid)[name] === true
}
/** 只改某个功能的开关（不动其它功能），供群管理卡片/自动流程联动用。 */
function setFeatureFlag(accountId, groupOpenid, name, enabled) {
  const key = groupKey(accountId, groupOpenid)
  const features = getGroupFeatures(accountId, groupOpenid)
  if (features[name] === (enabled === true)) return features
  features[name] = enabled === true
  state.groupFeatures[key] = features
  persist()
  return features
}
/**
 * 违禁词卡（群管理）↔ 各群「群功能开关」的违禁词 保持同步：
 * 总开关开着且在生效范围内 → 该群的违禁词功能点开；否则关掉。
 * 以前两边各管各的，出现「群管理里配了违禁词，群功能没开、实际不生效」。
 */
function applyModerationFeatureScope() {
  const moderation = state.moderation ?? {}
  const enabled = moderation.enabled === true
  const scope = Array.isArray(moderation.groups) ? moderation.groups : []
  for (const group of state.groups) {
    const inScope = scope.length === 0 || scope.includes(group.groupOpenid)
    setFeatureFlag(group.accountId, group.groupOpenid, 'moderation', enabled && inScope)
  }
}
/** 群功能开关里勾/去掉「违禁词」时，把群管理那边的生效范围一起改。 */
function syncModerationScopeForGroup(accountId, groupOpenid, on) {
  if (state.moderation === null || typeof state.moderation !== 'object') state.moderation = normalizeModeration({})
  const scope = Array.isArray(state.moderation.groups) ? [...state.moderation.groups] : []
  const has = scope.includes(groupOpenid)
  if (on === true) {
    if (state.moderation.enabled !== true) state.moderation.enabled = true
    // 空列表 = 全部群，不用单独加
    if (scope.length > 0 && !has) scope.push(groupOpenid)
  } else if (has) {
    const index = scope.indexOf(groupOpenid)
    scope.splice(index, 1)
  }
  state.moderation.groups = scope
  persist()
}
function featuresRules() {
  const rules = {}
  for (const group of state.groups) {
    const key = `${group.accountId}|${group.groupOpenid}`
    const features = getGroupFeatures(group.accountId, group.groupOpenid)
    rules[key] = { enabled: GROUP_FEATURE_KEYS.filter((name) => features[name]) }
  }
  return rules
}

// ── 自动化事件处理 ─────────────────────────────────────────────────────────
function logEntry(entry) {
  const record = { at: new Date().toISOString(), ...entry }
  state.log.push(record)
  if (state.log.length > 300) state.log = state.log.slice(-300)
  writeAllLog(entry.level === 'error' ? 'ERROR' : 'EVENT', `${record.at} ${entry.accountName || entry.accountId || ''} ${entry.groupOpenid || ''} ${entry.text || ''}`.trim())
  // 成功发出的消息也落一份到回复日志文件
  if (entry.ok !== false && entry.text) appendReplyLog(record)
  persist()
  broadcast()
}
async function safeSend(bot, groupOpenid, text, kind, passive = {}) {
  try {
    await sendTextToGroup({
      accountId: bot.id, bot, groupOpenid, text,
      msgId: String(passive?.msgId ?? ''), reference: String(passive?.reference ?? ''),
    })
    logEntry({ accountId: bot.id, accountName: bot.name, groupOpenid, text, level: 'info', kind })
    return true
  } catch (error) {
    logEntry({
      accountId: bot.id, accountName: bot.name, groupOpenid, text, level: 'error', kind,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}
async function handleMemberAdd({ accountId, data }) {
  const groupOpenid = String(data?.group_openid ?? '')
  const memberOpenid = String(data?.member_openid ?? '')
  if (groupOpenid.length === 0) return
  const bot = bots.get(accountId)
  if (bot === null) return
  const memberName = String(data?.username ?? data?.member_nickname ?? memberOpenid)
  const group = findGroup(state, accountId, groupOpenid)
  if (group === null) {
    state.groups.push({
      id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      accountId, groupOpenid, groupId: resolveNapcatGroupId(groupOpenid), name: groupOpenid,
      source: groupOpenid.startsWith('onebot:') ? 'onebot' : 'official',
      starEnabled: false, repoUrl: '', pageToken: newToken(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })
    persistNow()
  }

  // 入群人机验证：开启的群先把人拦住，验证通过才算真正进群
  if (memberOpenid.length > 0) {
    const verifying = await handleJoinVerify({
      accountId, bot, groupOpenid, memberOpenid, memberName,
    })
    if (verifying) return
  }

  if (isFeatureOn(accountId, groupOpenid, 'welcome')) {
    const rule = state.groupWelcomes[groupKey(accountId, groupOpenid)]
    const text = String(rule?.text ?? '').trim()
    if (rule?.enabled === true && text.length > 0) {
      const rendered = renderTemplate(text, {
        user: String(data?.username ?? memberOpenid),
        member: String(data?.username ?? memberOpenid),
        group: findGroup(state, accountId, groupOpenid)?.name ?? groupOpenid,
        account: bot.name,
      })
      await safeSend(bot, groupOpenid, rendered, 'welcome')
    }
  }
  persist()
  broadcast()
}
// ── 功能完整性自检 ─────────────────────────────────────────────────────
/**
 * 逐项检查功能是否真的可用（不只是接口存在）。
 * 每项给出：name / ok / detail / level(必需/可选) / 怎么修。
 */
async function selfCheck() {
  const items = []
  const add = (name, ok, detail, level = 'required', fix = '') => {
    items.push({ name, ok: ok === true, detail: String(detail ?? ''), level, fix: String(fix ?? '') })
  }
  const config = getConfig()
  const connected = [...bots.values()].filter((bot) => bot.status.state === 'connected')
  const configured = config.accounts.filter((a) => a.appId.length > 0 && a.appSecret.length > 0)

  // 1. 基础
  add('HTTP 服务', true, `端口 ${config.port}，面板可访问`)
  add('机器人账号已配置', configured.length > 0, configured.length > 0
    ? `${configured.length} 个账号填了 AppID/AppSecret`
    : '还没有填写任何账号的 AppID/AppSecret', 'required', '在「机器人账号」里填 AppID + AppSecret')
  add('机器人账号在线', connected.length > 0, connected.length > 0
    ? `${connected.map((b) => `${b.name}(${b.status.botInfo?.username ?? '已连接'})`).join('、')}`
    : '没有账号连上 QQ 网关', 'required', '检查 AppSecret 是否正确、网络是否可达 openapi')

  // 2. 入群审核
  const starGroups = state.groups.filter((g) => g.starEnabled === true && parseRepo(g.repoUrl) !== null)
  add('GitHub star 审核已配置', starGroups.length > 0, starGroups.length > 0
    ? `${starGroups.length} 个群已开启并填了项目`
    : '没有群开启 star 审核', 'optional', '在「群与项目」里填 GitHub 项目链接并勾选启用')
  const ghToken = String(config.githubToken ?? '').length > 0
  add('GitHub 接口', true, ghToken ? '已配置 token（额度较高）' : '未配置 token（未鉴权 60 次/小时）', 'optional', '填 token 可提高额度')

  // 3. 群功能
  add('问答库', Array.isArray(state.qa) && state.qa.length > 0, `${Array.isArray(state.qa) ? state.qa.length : 0} 条问答`, 'optional', '在「问答库」里添加')
  add('违禁词', state.moderation?.enabled === true, state.moderation?.enabled === true
    ? `已启用，${(state.moderation.words ?? []).length} 个词`
    : '未启用违禁词检测', 'optional', '在「违禁词」里勾选启用并填词库')
  add('定时公告', Array.isArray(state.announcements) && state.announcements.length > 0,
    `${Array.isArray(state.announcements) ? state.announcements.length : 0} 条公告`, 'optional', '在「定时公告」里添加')
  add('签到', Object.values(state.groupFeatures ?? {}).some((f) => f?.checkin === true),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.checkin === true) ? '已在部分群开启' : '没有群开启签到',
    'optional', '在「入群设置」的群功能开关里勾选「签到」')
  add('自动撤回（链接/脏话/违规内容）',
    Object.values(state.groupFeatures ?? {}).some((f) => f?.linkFilter || f?.abuseFilter || f?.contentFilter),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.linkFilter || f?.abuseFilter || f?.contentFilter)
      ? '已在部分群开启'
      : '没有群开启（链接/脏话/违规内容）', 'optional', '在群功能开关里勾选对应项')
  add('入群人机验证', Object.values(state.groupFeatures ?? {}).some((f) => f?.joinVerify === true),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.joinVerify === true) ? '已在部分群开启' : '没有群开启',
    'optional', '在群功能开关里勾选「入群人机验证」')
  const publicBase = String(config.publicBaseUrl ?? '').trim()
  add('验证码图片可被平台拉取', publicBase.length > 0, publicBase.length > 0
    ? `公网地址：${publicBase}`
    : '没配公网地址，验证码图可能拉不到（只影响入群验证）', 'optional', '在「更多功能」里填一个公网地址')
  add('公网链接固定（Tailscale Funnel）', FUNNEL_CHECK_FLAG.lastError.length === 0,
    FUNNEL_CHECK_FLAG.lastError.length === 0
      ? `funnel ${Math.max(1, Number(config.funnelPort) || 443)}${('/' + String(config.funnelPath ?? '/qqbot').replace(/^\/+|\/+$/g, ''))} → 127.0.0.1:${config.port}（重启后自动修复）`
      : FUNNEL_CHECK_FLAG.lastError, 'optional', '点「修复公网地址」或检查 Tailscale 是否登录')
  const withMembers = state.groups.filter((g) => Array.isArray(g.memberList) && g.memberList.length > 0)
  add('群成员名单', withMembers.length > 0, withMembers.length > 0
    ? `${withMembers.length} 个群已同步成员`
    : '还没同步过群成员（全员禁言需要它）', 'optional', '在「群与项目」里点「同步成员」')
  const aiReady = String(config.aiApiKey ?? '').length > 0
  add('AI 聊天', aiReady, aiReady ? `已配置模型 ${config.aiModel}` : '没填 API Key（AI 聊天与代写会退回模板）',
    'optional', '在「AI 设置」里填 API Key')
  add('自主发言', Object.values(state.groupFeatures ?? {}).some((f) => f?.autoTalk === true),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.autoTalk === true) ? '已在部分群开启' : '没有群开启',
    'optional', '在群功能开关里勾选「自主发言」')
  add('今日运势', Object.values(state.groupFeatures ?? {}).some((f) => f?.fortune === true),
    Object.values(state.groupFeatures ?? {}).some((f) => f?.fortune === true) ? '已在部分群开启' : '没有群开启',
    'optional', '在群功能开关里勾选「今日运势」')
  add('屏蔽成员', Object.values(state.blockedMembers ?? {}).some((list) => Array.isArray(list) && list.length > 0),
    '按需使用（不配置就是不过滤）', 'optional', '在「屏蔽成员」里添加')
  add('回复日志', true, String(config.replyLogFile ?? ''), 'optional', '')

  // 4. 撤回能力
  const officialRecall = connected.length > 0
  add('官方撤回（机器人自己的消息）', officialRecall, officialRecall ? '账号在线，可用' : '没有在线账号', 'required', '先让账号上线')
  const channelOk = onebot.status.channelConnected === true
  add('OneBot 撤回（他人消息）', channelOk, channelOk
    ? '消息通道已连接，可撤回其他人发的消息'
    : 'OneBot 消息通道未连接，只能撤机器人自己的消息', 'optional', '在「系统」里开启 OneBot 自动适配，确认 WS 端口')
  add('OneBot 看门狗', onebot.status.enabled === true, onebot.status.enabled
    ? (onebot.status.running ? '已开启，OneBot 在线' : '已开启，OneBot 离线（会自动重启）')
    : '未开启', 'optional', '在「系统」里勾选「启用自动检测与掉线重启」')

  // 5. 群号配对（OneBot 撤回他人消息的前提）
  const mapped = Object.keys(state.groupIdMap ?? {}).length
  add('群号配对', mapped > 0, mapped > 0
    ? `${mapped} 个群已对上 QQ 群号`
    : '还没有群对上 OneBot 群号（群里有人发言后会自动配对）', channelOk ? 'optional' : 'optional', '让群里发一条消息即可自动配对')

  // 6. 更新检测
  const updateInfo = updater.status()
  add('更新检测', String(updateInfo.latest ?? '').length > 0, String(updateInfo.latest ?? '').length > 0
    ? `当前 ${VERSION}，最新 ${updateInfo.latest}`
    : '还没查到最新版本（检查网络）', 'optional', '点「检查更新」重试')

  // 7. 群数据
  const groupCount = state.groups.length
  add('群登记', groupCount > 0, `${groupCount} 个群已登记`, 'required', '把机器人拉进群，或在「群与项目」手动登记')

  const required = items.filter((item) => item.level === 'required')
  const failed = required.filter((item) => item.ok !== true)
  return {
    version: VERSION,
    at: new Date().toISOString(),
    ok: failed.length === 0,
    summary: {
      total: items.length,
      passed: items.filter((item) => item.ok === true).length,
      requiredFailed: failed.length,
      optionalFailed: items.filter((item) => item.level !== 'required' && item.ok !== true).length,
    },
    items,
  }
}

// ── 自动撤回：链接 / 脏话 / 违规内容（可分别开关） ─────────────────────
const LINK_PATTERN = /(?:https?:\/\/|www\.)[^\s<>]+|\b[a-z0-9][a-z0-9-]{0,62}\.(?:com|cn|net|org|top|xyz|cc|tv|io|me|vip|club|shop|site|online|app|link|pro|info|pw|tk|ml|ga|cf|gq|kz|ws)\b(?:\/[^\s<>]*)?/i
const ABUSE_WORDS = [
  '傻逼', '傻比', '沙比', '煞笔', '智障', '脑残', '弱智', '脑瘫', '低能', '白痴', '蠢货', '废物',
  '杂种', '野种', '畜生', '禽兽', '人渣', '败类', '王八蛋', '婊子', '贱人', '神经病',
  '他妈的', '你妈的', '尼玛', '死全家', '草泥马', '妈卖批', '操你妈', '草你妈', '日你妈', '干你妈',
]
const CONTENT_WORDS = [
  '约炮', '一夜情', '裸聊', '色情', '黄片', '看片', '成人片', '福利姬', '楼凤', '招嫖', '卖淫',
  '嫖娼', '迷奸', '裸照', '艳照', '外围女', '色情直播', '撸管',
  '加微信', '加vx', '加v信', 'vx号', '微信号', '加我微信', '扫码进群', '扫码加', '二维码',
  '电报群', '飞机号', '拉你进群', '加群', '群号', '私域', '引流', '扫码领取',
  '代刷', '代练', '刷单', '兼职日结', '日赚', '日入过万', '月入过万', '招代理', '微商',
  '赌场', '下注', '娱乐城', '时时彩', '六合彩', '网赚', '刷赞', '刷粉', '出售账号',
  '外挂', '开挂', '透视', '自瞄', '锁头', '破解版', '私服', '封号解封', '刷钻',
  '社工库', '人肉', '查档', '开盒', '定位找人', '手机号查询',
]
const PHONE_PATTERN = /(?<!\d)1[3-9]\d{9}(?!\d)/

/**
 * 检查消息是否触发「自动撤回」类功能（链接 / 脏话 / 违规内容）。
 * 命中就撤回，并按次数累计处罚（和违禁词共用计数）。
 */
async function applyAutoRecall({ accountId, bot, groupOpenid, data, messageId, text, author }) {
  if (text.length === 0) return false
  const hits = []
  if (isFeatureOn(accountId, groupOpenid, 'linkFilter') && LINK_PATTERN.test(text)) hits.push('链接')
  if (isFeatureOn(accountId, groupOpenid, 'abuseFilter')) {
    const normalized = String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    const word = ABUSE_WORDS.find((item) => normalized.includes(item))
    if (word) hits.push(`脏话「${word}」`)
  }
  if (isFeatureOn(accountId, groupOpenid, 'contentFilter')) {
    const normalized = String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    const word = CONTENT_WORDS.find((item) => normalized.includes(item))
    if (word) hits.push(`违规内容「${word}」`)
    else if (PHONE_PATTERN.test(text)) hits.push('手机号')
  }
  if (hits.length === 0) return false

  const memberOpenid = String(author?.member_openid ?? '')
  const name = String(author?.member_nickname ?? author?.username ?? memberOpenid)
  const result = await recallMessage({
    bot, accountId, groupOpenid, messageId, via: '', text, memberOpenid,
  })
  const recalled = result.recalled === true
  const detail = `${name}：${recalled ? '已撤回' : `撤回失败：${result.error || '未知原因'}`} · 命中${hits.join('、')}`
  logEntry({
    accountId, accountName: bot.name, groupOpenid, memberOpenid,
    text: detail, level: recalled ? 'warn' : 'error', kind: 'auto-recall',
  })
  state.moderationEvents.push({
    at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid,
    memberOpenid, name, word: hits.join('、'), strikes: 0, recalled,
    recallError: recalled ? '' : String(result.error ?? ''), penalty: '',
  })
  if (state.moderationEvents.length > 200) state.moderationEvents = state.moderationEvents.slice(-200)
  persist()
  broadcast()
  return true
}

// ── 入群人机验证 ──────────────────────────────────────────────────────
/**
 * 开启「入群人机验证」的群，新成员进群后会被 @ 并收到一张验证码图，
 * 2 分钟内 @机器人 回复正确验证码就放行；超时或错 2 次按失败处理（踢出/禁言）。
 *
 * 图片要能被 QQ 平台拉取：本服务用 /verify/<id>.png 提供（不带 token，文件名是随机 id）。
 */
const verifications = new Map()   // id → { code, at, members:Set, groupOpenid }
// 已超时/已处罚的验证：记录旧验证码；之后成员再点旧按钮（发来旧验证码）只提示一次超时，
// 再点且本群开了「人机二次验证」时重新发验证码（第二次验证失败直接踢出）。
const expiredVerifications = new Map()   // accountId:groupOpenid:memberOpenid → { at, codes, name, prompted, second }
const passedVerificationMembers = new Map() // accountId:groupOpenid:memberOpenid → at
// 验证有效期：默认 2 分钟（测试可用 QQSTARBOT_VERIFY_TTL_MS 调短，避免真等两分钟）
const VERIFY_TTL_MS = Math.max(1, Number(process.env.QQSTARBOT_VERIFY_TTL_MS) || 2 * 60_000)
const VERIFY_MAX_FAIL = 2

function verifyMemberKey(accountId, groupOpenid, memberOpenid) {
  return `${accountId}:${groupOpenid}:${memberOpenid}`
}

function rememberPassedVerifyMember(accountId, groupOpenid, memberOpenid) {
  const now = Date.now()
  for (const [key, at] of passedVerificationMembers) {
    if (now - at > 30 * 60_000) passedVerificationMembers.delete(key)
  }
  passedVerificationMembers.set(verifyMemberKey(accountId, groupOpenid, memberOpenid), now)
}

function memberPassedVerifyRecently(accountId, groupOpenid, memberOpenid) {
  const at = passedVerificationMembers.get(verifyMemberKey(accountId, groupOpenid, memberOpenid))
  return at !== undefined && Date.now() - at < 30 * 60_000
}

function joinVerifySecondFor(accountId, groupOpenid) {
  const rule = state.joinVerifyRules?.[groupKey(accountId, groupOpenid)] ?? {}
  return rule.secondEnabled === true
}

/** 记下这次验证的旧验证码：之后点旧按钮/发旧验证码时用来识别。 */
function rememberExpiredVerification(entry) {
  const codes = new Set()
  if (entry.code) codes.add(String(entry.code))
  for (const option of Array.isArray(entry.options) ? entry.options : []) {
    if (option && option.code) codes.add(String(option.code))
  }
  expiredVerifications.set(verifyMemberKey(entry.accountId, entry.groupOpenid, entry.memberOpenid), {
    at: Date.now(),
    codes: [...codes],
    name: entry.memberName || '',
    prompted: false,
    second: entry.second === true,
    action: entry.failAction === 'mute' ? 'mute' : 'kick',
    mutedOnJoin: entry.mutedOnJoin === true,
  })
  if (expiredVerifications.size > 500) {
    const now = Date.now()
    for (const [key, record] of expiredVerifications) {
      if (now - (Number(record?.at) || 0) > 30 * 60_000) expiredVerifications.delete(key)
    }
  }
}

/** 每个群上一次「正确数字按钮」的位置：下次生成不能落在同一个位置。 */
const lastVerifyCorrectIndex = new Map()

/** 6 个互不重复的 6 位数字选项：恰好一个是正确验证码，其余随机，最后打乱位置；正确位置不与上次重复。 */
function makeVerifyOptions(code, previousCorrectIndex = -1) {
  const numbers = new Set([String(code)])
  while (numbers.size < 6) {
    let value = ''
    for (let i = 0; i < 6; i += 1) value += String(Math.floor(Math.random() * 10))
    numbers.add(value)
  }
  const usedIds = new Set()
  const options = [...numbers].map((value) => {
    let id = ''
    do {
      id = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    } while (usedIds.has(id))
    usedIds.add(id)
    return { id, code: value, correct: value === String(code) }
  })
  for (let index = options.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1))
    const temp = options[index]
    options[index] = options[swap]
    options[swap] = temp
  }
  const correctIndex = options.findIndex((option) => option.correct === true)
  if (correctIndex === previousCorrectIndex && options.length > 1) {
    const other = (correctIndex + 1 + Math.floor(Math.random() * (options.length - 1))) % options.length
    const temp = options[correctIndex]
    options[correctIndex] = options[other]
    options[other] = temp
  }
  return options
}

/**
 * 把 6 个数字选项拼成 QQ 消息按钮（每行 3 个，共 2 行）。
 * 用「指令按钮」（action.type=2 + enter=true）：点一下客户端自动发送 @机器人 + 这个数字，
 * 不走互动回调（INTERACTION_CREATE），不需要平台给机器人开互动权限。
 */
function verifyKeyboard(options) {
  const toButton = (option) => ({
    id: option.id,
    render_data: { label: option.code, visited_label: option.code, style: 1 },
    action: {
      type: 2,
      permission: { type: 2, specify_role_ids: [], specify_user_ids: [] },
      data: option.code,
      enter: true,
      reply: true,
      unsupport_tips: '请升级 QQ 客户端后点击按钮验证',
    },
  })
  const rows = []
  for (let index = 0; index < options.length; index += 3) {
    rows.push({ buttons: options.slice(index, index + 3).map(toButton) })
  }
  return { content: { rows } }
}

/** 验证时长：默认 2 分钟；禁言结束后第一次发言触发的验证是 5 分钟（可用 env 在测试里缩短）。 */
function verifyTtlFor(minutes) {
  if (Number(process.env.QQSTARBOT_VERIFY_TTL_MS) > 0) return VERIFY_TTL_MS
  return Math.max(1, Number(minutes) || 2) * 60_000
}

function startVerification(accountId, groupOpenid, memberOpenid, memberName, rule = {}) {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  const code = createCode(6)
  const method = rule.method === 'button' ? 'button' : 'code'
  const options = method === 'button'
    ? makeVerifyOptions(code, lastVerifyCorrectIndex.has(groupOpenid) ? lastVerifyCorrectIndex.get(groupOpenid) : -1)
    : []
  if (method === 'button') {
    lastVerifyCorrectIndex.set(groupOpenid, options.findIndex((option) => option.correct === true))
  }
  const entry = {
    id,
    code,
    accountId,
    groupOpenid,
    memberOpenid,
    memberName,
    at: Date.now(),
    failures: 0,
    sent: false,
    method,
    // 按钮方式：6 个不重复的 6 位数字，其中一个是正确验证码（位置随机且不与上次重复）
    options,
    mutedOnJoin: false,
    muteExpiresAt: 0,
    failAction: rule.failAction === 'mute' ? 'mute' : 'kick',
    muteMinutes: Number(rule.muteMinutes) || 60,
    minutes: Math.max(1, Number(rule.minutes) || 2),
    second: rule.second === true,
  }
  verifications.set(id, entry)
  // 群里正在全员禁言 / 定时禁言时段中：先不验证、不建倒计时，
  // 禁言结束本人发第一条消息时再开始（否则他发不了验证码，倒计时却会把他罚掉）。
  if (rule.deferred === true) {
    entry.deferred = true
    return entry
  }  // 过期处理：N 分钟内没完成验证 → 按设置禁言/踢出（不是只把记录删掉）
  entry.timer = setTimeout(() => {
    void expireVerification(entry)
  }, verifyTtlFor(entry.minutes))
  entry.timer.unref?.()
  return entry
}

/**
 * 验证超时：新成员 2 分钟内没回验证码 → 按群设置禁言或踢出。
 *
 * 这里必须真的执行处罚。之前只是把验证记录删掉、写一行「验证码过期」日志，
 * 表现就是「超时了但没禁言」。
 */
async function expireVerification(entry) {
  if (!verifications.has(entry.id)) return
  if (entry.deferred === true) return
  verifications.delete(entry.id)
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  rememberExpiredVerification(entry)
  const name = entry.memberName || entry.memberOpenid
  const bot = botForGroup(entry.accountId, entry.groupOpenid) ?? bots.get(entry.accountId) ?? null
  if (bot === null) {
    logEntry({
      accountId: entry.accountId, accountName: '', groupOpenid: entry.groupOpenid, memberOpenid: entry.memberOpenid,
      text: `${name} 未在 2 分钟内完成验证，账号不在线，无法自动处理`, level: 'warn', kind: 'join-verify',
    })
    return
  }
  const action = entry.second === true ? 'kick' : (entry.failAction === 'mute' ? 'mute' : 'kick')
  const minutes = Math.max(1, Math.min(43200, Math.round(Number(entry.muteMinutes) || 60)))
  // 入群时已经按「直接禁言 30 天」处理过的话，失败处罚不能把它缩短
  const keepUntil = entry.mutedOnJoin === true ? (Number(entry.muteExpiresAt) || 0) : 0
  const effectiveMinutes = Math.max(minutes, Math.ceil((keepUntil - Date.now()) / 60_000), 1)
  let ok = true
  let detail = ''
  try {
    if (action === 'mute') {
      await muteMemberWithFallback({ accountId: entry.accountId, bot, groupOpenid: entry.groupOpenid, memberOpenid: entry.memberOpenid, minutes: effectiveMinutes })
    } else {
      await kickMemberWithFallback({ accountId: entry.accountId, bot, groupOpenid: entry.groupOpenid, memberOpenid: entry.memberOpenid })
    }
  } catch (error) {
    ok = false
    detail = error instanceof Error ? error.message : String(error)
    logger.warn(`验证超时处理失败（${name}）：${detail}`)
  }
  logEntry({
    accountId: entry.accountId, accountName: bot.name ?? '', groupOpenid: entry.groupOpenid, memberOpenid: entry.memberOpenid,
    text: ok
      ? `${name} 未在 2 分钟内完成验证，已${action === 'mute' ? `禁言 ${minutes} 分钟` : '移出群聊'}`
      : `${name} 未在 2 分钟内完成验证，${action === 'mute' ? `禁言 ${minutes} 分钟` : '移出群聊'}失败：${detail}`,
    level: ok ? 'info' : 'warn', kind: 'join-verify',
  })
  const notice = ok
    ? `${name} 未在 2 分钟内完成验证，${action === 'mute' ? `已禁言 ${minutes} 分钟` : '已被移出群聊'}。`
    : `⚠️ ${name} 未在 2 分钟内完成验证，${action === 'mute' ? '禁言' : '移出群聊'}没有执行成功（${detail}），请管理员手动处理。`
  await safeSend(bot, entry.groupOpenid, notice, 'join-verify').catch(() => {})
  persist()
  broadcast()
}

/** 验证图地址（平台要能访问，所以用配置里的公网地址，没有就用局域网）。 */
function publicPanelBase() {
  const config = getConfig()
  const base = String(config.publicBaseUrl ?? '').trim()
  if (base.length > 0) {
    const normalized = base.replace(/\/+$/, '')
    const path = '/' + String(config.funnelPath ?? '/qqbot').replace(/^\/+|\/+$/g, '')
    // 已经包含 /qqbot 就不再重复拼
    return normalized.endsWith(path) ? normalized : `${normalized}${path}`
  }
  return `http://127.0.0.1:${config.port}`
}

/** 验证图地址：跟随固定的公网 /qqbot 入口。 */
function verifyImageUrl(id) {
  const config = getConfig()
  const base = String(config.publicBaseUrl ?? '').trim()
  if (base.length > 0) return `${publicPanelBase()}/verify/${id}.png`
  // 没配公网地址：用局域网 IP（QQ 平台通常拉不到，但本地测试可用）
  const port = config.port
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && entry.internal === false) {
        return `http://${entry.address}:${port}/verify/${id}.png`
      }
    }
  }
  return `http://127.0.0.1:${port}/verify/${id}.png`
}

/**
 * 处理入群验证：新成员进群 → 发验证码。
 * 返回 true 表示这条入群事件已被验证流程接管（不再走欢迎流程）。
 */
async function handleJoinVerify({ accountId, bot, groupOpenid, memberOpenid, memberName, minutes = 2, skipMuteCheck = false, second = false }) {
  if (!isFeatureOn(accountId, groupOpenid, 'joinVerify')) return false
  const rule = state.joinVerifyRules?.[groupKey(accountId, groupOpenid)] ?? {}
  const failAction = second ? 'kick' : (rule.failAction === 'mute' ? 'mute' : 'kick')
  const muteMinutes = Number(rule.muteMinutes) || 60
  const adapter = botForGroup(accountId, groupOpenid) ?? bot
  // 按钮验证需要官方机器人（OneBot 没有消息按钮），且平台要开通互动事件权限；
  // 不满足时自动退回发送数字（否则成员被入群禁言后无路可走）。
  const configuredMethod = rule.method === 'button' ? 'button' : 'code'
  const interactionAvailable = adapter && adapter.isOneBotOnly !== true && adapter.status?.interactionAvailable !== false
  const method = configuredMethod === 'button' && interactionAvailable ? 'button' : 'code'
  if (configuredMethod === 'button' && !interactionAvailable) {
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: 'QQ 平台未开通互动事件权限（按钮回调），按钮验证已自动改为发送数字，本次入群不执行入群直接禁言；请在 QQ 开放平台开通「消息按钮/互动事件」后再用按钮方式',
      level: 'warn', kind: 'join-verify',
    })
  }
  const effectiveMinutes = method === 'button' ? Math.max(Number(minutes) || 2, 5) : (Number(minutes) || 2)
  // 群里正在全员禁言 / 处于定时禁言时段：发送数字方式下新成员发不了验证码，
  // 这时不验证、不建倒计时，等禁言结束本人发第一条消息再开始（和 DSH 插件一致）。
  // 按钮方式不需要成员发言，所以不用延后。
  if (method === 'code' && skipMuteCheck !== true && await isGroupAllMuted(accountId, groupOpenid, bot)) {
    const entry = startVerification(accountId, groupOpenid, memberOpenid, memberName, {
      failAction, muteMinutes, deferred: true, method, second,
    })
    entry.failAction = failAction
    entry.muteMinutes = muteMinutes
    await safeSend(bot, groupOpenid, '检测到禁言，禁言结束后发送任意消息再进行验证。', 'join-verify')
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: `检测到禁言，${memberName || memberOpenid} 的入群验证已延后（禁言结束后首次发言触发）`, level: 'info', kind: 'join-verify',
    })
    persist()
    broadcast()
    // 欢迎语照常发（返回 false 让 handleMemberAdd 继续走欢迎流程）
    return false
  }
  const entry = startVerification(accountId, groupOpenid, memberOpenid, memberName, { failAction, muteMinutes, minutes: effectiveMinutes, method, second })
  entry.failAction = failAction
  entry.muteMinutes = muteMinutes
  // 按钮验证用「指令按钮」：点击后客户端自动发送 @机器人 + 数字，需要成员能发言，
  // 所以按钮方式下不执行入群直接禁言 30 天（被禁言发不出消息，点按钮也没用）。
  if (method === 'button' && rule.muteOnJoin === 'mute30d') {
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: `${memberName || memberOpenid} 本次使用按钮验证（点击自动发送数字），不执行入群直接禁言 30 天；要入群禁言需等平台开通互动回调按钮`,
      level: 'info', kind: 'join-verify',
    })
  }
  if (method === 'button') {
    try {
      const greeting = second ? '你正在进行第二次验证，如果此次验证失败，将被踢出群聊。' : `欢迎 ${memberName || '新成员'} 进群！`
      const buttonText = `${greeting}请在 ${effectiveMinutes} 分钟内点击下方与图片里 6 位验证码相同的数字按钮（点一下会自动发送验证码，不用手动输入）；也可以直接 @我 回复图片里的 6 位验证码。答错 2 次会被${failAction === 'mute' ? `禁言 ${muteMinutes} 分钟` : '移出'}。`
      const markdown = `![验证码 #320px #128px](${verifyImageUrl(entry.id)})\n\n<qqbot-at-user id="${memberOpenid}"/> ${buttonText}`
      await adapter.sendGroupKeyboard(groupOpenid, { markdown, keyboard: verifyKeyboard(entry.options) })
      entry.sent = true
      logEntry({
        accountId, accountName: bot.name, groupOpenid, memberOpenid,
        text: `已向 ${memberName || memberOpenid} 发按钮验证消息（图片+文字+6个按钮，${minutes} 分钟内有效）`, level: 'info', kind: 'join-verify',
      })
      persist()
      broadcast()
      return true
    } catch (error) {
      // 按钮消息发不出去（平台没开互动能力等）：降级成原来的发送数字方式
      logger.warn(`按钮验证消息发送失败，降级为发送数字：${error instanceof Error ? error.message : String(error)}`)
      entry.method = 'code'
      entry.options = []
      logEntry({
        accountId, accountName: bot.name, groupOpenid, memberOpenid,
        text: `${memberName || memberOpenid} 按钮验证消息发送失败，已降级为发送数字`, level: 'warn', kind: 'join-verify',
      })
    }
  }
  const url = verifyImageUrl(entry.id)
  const text = [
    second ? '你正在进行第二次验证，如果此次验证失败，将被踢出群聊。' : `欢迎 ${memberName || '新成员'} 进群！`,
    `请在 ${effectiveMinutes} 分钟内 @我 回复图片里的 6 位验证码（答错 2 次会被${failAction === 'mute' ? `禁言 ${muteMinutes} 分钟` : '移出'}）。`,
  ].join('\n')
  try {
    await adapter.sendGroupRich(groupOpenid, text, { url, width: 320, height: 128, alt: '验证码', mention: memberOpenid })
    entry.sent = true
  } catch (error) {
    logger.warn(`发验证码失败：${error instanceof Error ? error.message : String(error)}`)
    verifications.delete(entry.id)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    return false
  }
  logEntry({
    accountId, accountName: bot.name, groupOpenid, memberOpenid,
    text: `已向 ${memberName || memberOpenid} 发验证码（${minutes} 分钟内有效）`, level: 'info', kind: 'join-verify',
  })
  persist()
  broadcast()
  return true
}

/** 群禁言规则当前是否生效（官方文档：mode=none 未开启，always 始终禁言，schedule 按规则命中）。 */
function isMuteRuleActive(rule) {
  const mode = String(rule?.mode ?? 'none')
  if (mode.length === 0 || mode === 'none') return false
  if (mode === 'always' || mode === 'all') return true
  const now = new Date()
  const nowMinute = now.getHours() * 60 + now.getMinutes()
  const parseClock = (value) => {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? ''))
    return match ? Number(match[1]) * 60 + Number(match[2]) : null
  }
  const inClockRange = (start, end) => {
    if (start === null || end === null) return false
    if (start <= end) return nowMinute >= start && nowMinute < end
    return nowMinute >= start || nowMinute < end
  }
  const weekday = now.getDay() === 0 ? 7 : now.getDay()
  const recurring = Array.isArray(rule?.recurring_rules) ? rule.recurring_rules : []
  const schedules = Array.isArray(rule?.schedule_rules) ? rule.schedule_rules : []
  if (recurring.length === 0 && schedules.length === 0) return false
  const recurringActive = recurring.some((item) => {
    if (item.enabled === false) return false
    const days = Array.isArray(item.weekdays) ? item.weekdays.map(Number) : []
    if (days.length > 0 && !days.includes(weekday)) return false
    return inClockRange(parseClock(item.start_time), parseClock(item.end_time))
  })
  if (recurringActive) return true
  return schedules.some((item) => {
    if (item.enabled === false) return false
    const start = Date.parse(String(item.start_time ?? item.start_at ?? ''))
    const end = Date.parse(String(item.end_time ?? item.end_at ?? ''))
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false
    return Date.now() >= start && Date.now() < end
  })
}

/**
 * 群当前是否全员禁言：
 *   1) 官方群用 GET /v2/groups/{openid}/restrict_chat_setting 的 global_rule（含定时/周期规则）
 *   2) OneBot 群或官方接口查不到时，用 OneBot get_group_info 的 shut_up_all_timestamp（全员禁言截止秒）
 */
async function isGroupAllMuted(accountId, groupOpenid, bot) {
  const adapter = botForGroup(accountId, groupOpenid) ?? bot
  if (adapter && adapter.isOneBotOnly !== true) {
    try {
      const data = await adapter.api('GET', `/v2/groups/${encodeURIComponent(groupOpenid)}/restrict_chat_setting`)
      return isMuteRuleActive(data?.global_rule)
    } catch {
      // 官方接口没有权限/失败：继续用 OneBot 查
    }
  }
  const groupId = resolveNapcatGroupId(groupOpenid)
  if (groupId.length > 0 && onebot.status.channelConnected === true) {
    try {
      const info = await onebot.call('get_group_info', { group_id: Number(groupId) }, 8_000)
      return (Number(info?.shut_up_all_timestamp) || 0) > Math.floor(Date.now() / 1000)
    } catch {
      // 查不到按未禁言处理
    }
  }
  return false
}

/** 检查群消息是不是在回复验证码。返回 true 表示已处理。 */
async function tryVerifyCode({ accountId, bot, groupOpenid, data, text }) {
  const memberOpenid = String(data?.author?.member_openid ?? '')
  if (memberOpenid.length === 0) return false
  const entry = [...verifications.values()].find((item) => item.accountId === accountId
    && item.groupOpenid === groupOpenid && item.memberOpenid === memberOpenid)
  if (entry === undefined) {
    // 超时/处罚后旧按钮还在：成员再点旧按钮（客户端会发来旧验证码）。
    // 只提示一次「验证已超时」；再点且开了「人机二次验证」时重新发验证码。
    const expired = expiredVerifications.get(verifyMemberKey(accountId, groupOpenid, memberOpenid))
    if (expired !== undefined && Date.now() - (Number(expired.at) || 0) < 30 * 60_000) {
      const oldAnswer = String(text ?? '').replace(/\D/g, '')
      if (oldAnswer.length > 0 && (expired.codes || []).includes(oldAnswer)) {
        if (memberPassedVerifyRecently(accountId, groupOpenid, memberOpenid)) return true
        if (expired.prompted !== true) {
          expired.prompted = true
          await safeSend(bot, groupOpenid, '验证已超时。', 'join-verify')
          return true
        }
        if (expired.second === true) return true
        if (!joinVerifySecondFor(accountId, groupOpenid)) return true
        // 第一次验证超时可能把成员禁言了：二次验证前先解禁，否则他发不出验证码
        if (expired.action === 'mute' || expired.mutedOnJoin === true) {
          try {
            await unmuteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid })
          } catch (error) {
            logger.warn(`二次验证前解除禁言失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
        await handleJoinVerify({
          accountId, bot, groupOpenid, memberOpenid, memberName: expired.name, minutes: 2, skipMuteCheck: true, second: true,
        })
        return true
      }
    }
    return false
  }
  const name = entry.memberName || memberOpenid
  // 禁言期间入群、被延后验证的成员：禁言结束后发第一条消息 → 撤回它并 @ 对方发验证码（5 分钟）
  if (entry.deferred === true) {
    if (await isGroupAllMuted(accountId, groupOpenid, bot)) {
      await safeSend(bot, groupOpenid, '当前群仍在禁言中，禁言结束后再发送消息进行验证。', 'join-verify')
      return true
    }
    // 撤回他刚发的这条消息，再开始 5 分钟验证
    await recallMessage({ bot, accountId, groupOpenid, messageId: String(data?.id ?? ''), via: '', text, memberOpenid }).catch(() => {})
    verifications.delete(entry.id)
    await handleJoinVerify({
      accountId, bot, groupOpenid, memberOpenid, memberName: name, minutes: 5, skipMuteCheck: true, second: entry.second === true,
    })
    return true
  }
  const answer = String(text ?? '').replace(/\D/g, '')
  if (answer.length === 0) return false
  if (answer === entry.code) {
    verifications.delete(entry.id)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    rememberPassedVerifyMember(accountId, groupOpenid, memberOpenid)
    let lifted = true
    if (entry.mutedOnJoin === true) {
      try {
        await unmuteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid })
      } catch (error) {
        lifted = false
        logger.warn(`解除入群禁言失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await safeSend(bot, groupOpenid, lifted ? `验证通过，欢迎加入！` : `验证通过，但解除入群禁言失败，请管理员手动解禁 ${name}。`, 'join-verify')
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: `${name} 验证通过${lifted ? '' : '（解除入群禁言失败）'}`, level: lifted ? 'info' : 'warn', kind: 'join-verify',
    })
    persist()
    broadcast()
    return true
  }
  entry.failures += 1
  if (entry.failures >= VERIFY_MAX_FAIL) {
    verifications.delete(entry.id)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    rememberExpiredVerification(entry)
    const action = entry.second === true ? 'kick' : (entry.failAction || String(getConfig().joinVerifyFailAction ?? 'kick'))
    const minutes = entry.muteMinutes || Number(getConfig().joinVerifyMuteMinutes) || 60
    let ok = true
    let detail = ''
    try {
      if (action === 'mute') {
        await muteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid, minutes })
        await safeSend(bot, groupOpenid, `${name} 验证失败 ${entry.failures} 次，已禁言 ${minutes} 分钟。`, 'join-verify')
      } else {
        await kickMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid })
        await safeSend(bot, groupOpenid, `${name} 验证失败 ${entry.failures} 次，已移出群聊。`, 'join-verify')
      }
    } catch (error) {
      ok = false
      detail = error instanceof Error ? error.message : String(error)
      logger.warn(`验证失败处理失败：${detail}`)
      await safeSend(bot, groupOpenid, `⚠️ ${name} 验证失败 ${entry.failures} 次，但${action === 'mute' ? '禁言' : '移出群聊'}没有执行成功（${detail}），请管理员手动处理。`, 'join-verify').catch(() => {})
    }
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: ok
        ? `${name} 验证失败 ${entry.failures} 次，已${action === 'mute' ? '禁言' : '移出'}`
        : `${name} 验证失败 ${entry.failures} 次，${action === 'mute' ? '禁言' : '移出'}失败：${detail}`,
      level: ok ? 'warn' : 'error', kind: 'join-verify',
    })
  } else {
    await safeSend(bot, groupOpenid, '验证失败，你还剩一次机会。', 'join-verify')
  }
  persist()
  broadcast()
  return true
}

/**
 * 按钮点击（INTERACTION_CREATE，type=11）：按群 + 点击人找到验证记录，
 * 用 button_data / button_id 对到 6 个选项里的那一个。点对 → 通过（并解除入群禁言）；
 * 点错 → 记一次失败，失败 2 次按设置处罚。回复走 event_id（不用 msg_id）。
 */
async function tryVerifyInteraction({ accountId, bot, data, eventId }) {
  const typeNo = Number(data?.type ?? data?.data?.type ?? 0)
  if (typeNo !== 11) return
  const groupOpenid = String(data?.group_openid ?? '')
  const memberOpenid = String(data?.group_member_openid ?? '')
  if (groupOpenid.length === 0 || memberOpenid.length === 0) return
  if (!isFeatureOn(accountId, groupOpenid, 'joinVerify')) return
  const resolved = data?.data?.resolved ?? {}
  const buttonData = String(resolved.button_data ?? '')
  const buttonId = String(resolved.button_id ?? '')
  const optionId = buttonData.startsWith('vf:') ? buttonData.slice(3) : buttonId
  logEntry({
    accountId, accountName: bot.name, groupOpenid, memberOpenid,
    text: `收到按钮点击：成员 ${memberOpenid.slice(-6)}，按钮 ${optionId || '（空）'}`, level: 'info', kind: 'join-verify',
  })
  if (optionId.length === 0) return
  const adapter = botForGroup(accountId, groupOpenid) ?? bot
  const reply = async (text) => {
    try {
      if (adapter && typeof adapter.replyInteraction === 'function') {
        await adapter.replyInteraction(eventId, groupOpenid, text)
      } else {
        await safeSend(bot, groupOpenid, text, 'join-verify')
      }
    } catch (error) {
      logger.warn(`回复按钮互动失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const entry = [...verifications.values()].find((item) => item.accountId === accountId
    && item.groupOpenid === groupOpenid && item.memberOpenid === memberOpenid)
  if (entry === undefined) {
    const owner = [...verifications.values()].find((item) => item.accountId === accountId
      && item.groupOpenid === groupOpenid && (item.options || []).some((option) => option.id === optionId))
    if (owner !== undefined) await reply('这是别人的验证按钮，请点击自己入群时收到的验证消息。')
    return
  }
  if (entry.method !== 'button') return
  const name = entry.memberName || memberOpenid
  const option = (Array.isArray(entry.options) ? entry.options : []).find((item) => item.id === optionId)
  if (option === undefined) {
    await reply('这个按钮不属于当前验证，请点击最新验证消息里的数字按钮。')
    return
  }
  if (option.correct === true) {
    verifications.delete(entry.id)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    rememberPassedVerifyMember(accountId, groupOpenid, memberOpenid)
    let lifted = true
    if (entry.mutedOnJoin === true) {
      try {
        await unmuteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid })
      } catch (error) {
        lifted = false
        logger.warn(`解除入群禁言失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await reply(lifted ? `✅ ${name} 验证通过，欢迎加入！` : `✅ ${name} 验证通过，但解除入群禁言失败，请管理员手动解禁。`)
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: `${name} 点击按钮验证通过${lifted ? '' : '（解除入群禁言失败）'}`, level: lifted ? 'info' : 'warn', kind: 'join-verify',
    })
    persist()
    broadcast()
    return
  }
  entry.failures += 1
  const action = entry.second === true ? 'kick' : (entry.failAction === 'mute' ? 'mute' : 'kick')
  const minutes = Math.max(1, Math.min(43200, Math.round(Number(entry.muteMinutes) || 60)))
  if (entry.failures >= VERIFY_MAX_FAIL) {
    verifications.delete(entry.id)
    if (entry.timer !== undefined) clearTimeout(entry.timer)
    rememberExpiredVerification(entry)
    let ok = true
    let detail = ''
    try {
      if (action === 'mute') {
        // 入群时已经按「直接禁言 30 天」处理过的话，失败处罚不能把它缩短
        const keep = entry.mutedOnJoin === true ? (Number(entry.muteExpiresAt) || 0) : 0
        const effectiveMinutes = Math.max(minutes, Math.ceil((keep - Date.now()) / 60_000), 1)
        await muteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid, minutes: effectiveMinutes })
        await reply(`${name} 验证失败 ${entry.failures} 次，已禁言 ${effectiveMinutes} 分钟。`)
      } else {
        await kickMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid })
        await reply(`${name} 验证失败 ${entry.failures} 次，已被移出群聊。`)
      }
    } catch (error) {
      ok = false
      detail = error instanceof Error ? error.message : String(error)
      logger.warn(`验证失败处理失败：${detail}`)
      await reply(`⚠️ ${name} 的验证失败处理没有执行成功，请管理员手动处理。`)
    }
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: ok
        ? `${name} 验证失败 ${entry.failures} 次，已${action === 'mute' ? '禁言' : '移出'}`
        : `${name} 验证失败 ${entry.failures} 次，${action === 'mute' ? '禁言' : '移出'}失败：${detail}`,
      level: ok ? 'warn' : 'error', kind: 'join-verify',
    })
  } else {
    await reply('验证失败，你还剩一次机会。')
    logEntry({
      accountId, accountName: bot.name, groupOpenid, memberOpenid,
      text: `${name} 点错按钮第 ${entry.failures} 次`, level: 'info', kind: 'join-verify',
    })
  }
  persist()
  broadcast()
}

// ── 沉默成员清理 ──────────────────────────────────────────────────────
/**
 * 每天在设定时间，把「超过 N 天没发言 + 群等级低于阈值」的成员清出去。
 * 群主/管理员不动。需要 OneBot 群号才能踢。
 */
async function runInactiveCleanup() {
  const config = getConfig()
  if (config.inactiveCleanupEnabled !== true) return { removed: 0 }
  const time = String(config.inactiveCleanupTime ?? '03:00')
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const today = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const clock = `${pad(now.getHours())}:${pad(now.getMinutes())}`
  if (clock !== time) return { removed: 0, skipped: 'time' }
  if (state.lastCleanupDate === today) return { removed: 0, skipped: 'done' }

  const days = Math.max(1, Number(config.inactiveCleanupDays) || 30)
  const maxLevel = Number(config.inactiveCleanupMaxLevel) || 1
  const cutoff = Date.now() - days * 24 * 60 * 60_000
  let removed = 0
  const details = []
  for (const group of state.groups) {
    const list = Array.isArray(group.memberList) ? group.memberList : []
    if (list.length === 0) continue
    const bot = bots.get(group.accountId)
    if (bot === null || bot.status.state !== 'connected') continue
    for (const member of list) {
      if (!member.userId) continue
      if (member.role === 'owner' || member.role === 'admin') continue
      const level = Number(member.level) || 0
      if (level > maxLevel) continue
      const activity = state.memberActivity?.[`${group.accountId}:${group.groupOpenid}:${member.userId}`]
      const lastAt = Number(activity?.lastAt) || 0
      if (lastAt > cutoff) continue
      const groupId = resolveNapcatGroupId(group.groupOpenid)
      if (groupId.length === 0 || onebot.status.channelConnected !== true) continue
      try {
        await onebot.call('set_group_kick', { group_id: Number(groupId), user_id: Number(member.userId), reject_add_request: false })
        removed += 1
        details.push(`${member.name || member.userId}（${group.name || group.groupOpenid}）`)
      } catch (error) {
        logger.warn(`清理成员失败 ${member.userId}：${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }
  state.lastCleanupDate = today
  state.lastCleanup = { at: new Date().toISOString(), removed, details: details.slice(0, 50) }
  logEntry({ accountId: '', accountName: '系统', groupOpenid: '', text: `沉默成员清理：移出 ${removed} 人`, level: 'info', kind: 'cleanup' })
  persist()
  broadcast()
  return { removed, details }
}

// ── 群信息 ────────────────────────────────────────────────────────────
async function groupInfoText(accountId, groupOpenid) {
  const bot = bots.get(accountId)
  if (bot === null) throw new Error('账号实例不存在')
  const lines = []
  const group = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
  lines.push(`群名：${group?.name || '未知'}`)
  lines.push(`openid：${groupOpenid}`)
  const groupId = resolveNapcatGroupId(groupOpenid)
  if (groupId.length > 0) lines.push(`QQ 群号：${groupId}`)
  try {
    const info = await bot.fetchGroupInfo(groupOpenid)
    if (info?.member_count) lines.push(`成员数：${info.member_count}`)
    if (info?.max_member_count) lines.push(`上限：${info.max_member_count}`)
  } catch (error) {
    lines.push(`官方接口：${error instanceof Error ? error.message : String(error)}`)
  }
  if (groupId.length > 0 && onebot.status.channelConnected === true) {
    try {
      const info = await onebot.call('get_group_info', { group_id: Number(groupId) }, 10_000)
      if (info) {
        if (info.member_count) lines.push(`成员数（OneBot）：${info.member_count}`)
        if (info.group_name) lines.push(`群名（OneBot）：${info.group_name}`)
        if (info.create_time) lines.push(`建群时间：${new Date(info.create_time * 1000).toLocaleString('zh-CN')}`)
      }
    } catch { /* 忽略 */ }
  }
  if (Array.isArray(group?.memberList) && group.memberList.length > 0) {
    const admins = group.memberList.filter((m) => m.role === 'admin' || m.role === 'owner')
    lines.push(`已同步成员：${group.memberList.length} 人（管理 ${admins.length} 人）`)
    lines.push(`同步时间：${group.membersSyncedAt ? new Date(group.membersSyncedAt).toLocaleString('zh-CN') : '未知'}`)
  }
  return lines.join('\n')
}

// ── 群权限自检 ────────────────────────────────────────────────────────
async function checkGroupPermissions(accountId, groupOpenid) {
  const bot = bots.get(accountId)
  if (bot === null) return { ok: false, items: [{ name: '账号', ok: false, detail: '账号实例不存在' }] }
  const items = []
  const probe = async (name, fn) => {
    try {
      await fn()
      items.push({ name, ok: true, detail: '可用' })
    } catch (error) {
      items.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
    }
  }
  await probe('读取群信息', () => bot.fetchGroupInfo(groupOpenid))
  await probe('读取禁言设置', () => bot.api('GET', `/v2/groups/${encodeURIComponent(groupOpenid)}/restrict_chat_setting`))
  if (onebot.status.channelConnected === true) {
    const groupId = resolveNapcatGroupId(groupOpenid)
    if (groupId.length > 0) {
      await probe('OneBot 读群信息', () => onebot.call('get_group_info', { group_id: Number(groupId) }, 8_000))
      await probe('OneBot 拉群成员', () => onebot.call('get_group_member_list', { group_id: Number(groupId) }, 15_000))
    } else {
      items.push({ name: 'OneBot 群号', ok: false, detail: '这个群还没对上 OneBot 群号（群里发条消息即可配对）' })
    }
  } else {
    items.push({ name: 'OneBot 消息通道', ok: false, detail: '未连接（撤回他人消息/踢人需要）' })
  }
  return { ok: items.every((item) => item.ok), items }
}

// ── 分群网页 ──────────────────────────────────────────────────────────
/** 用 pageToken 找群；同时校验过期时间。 */
function resolveGroupPage(token) {
  const value = String(token ?? '').trim()
  if (value.length === 0) return null
  const group = state.groups.find((item) => item.pageToken === value)
  if (group === undefined) return null
  if (group.pageExpiresAt) {
    const expires = Date.parse(String(group.pageExpiresAt))
    if (Number.isFinite(expires) && expires > 0 && expires < Date.now()) return null
  }
  const permissions = group.pagePermissions !== null && typeof group.pagePermissions === 'object'
    ? {
      say: group.pagePermissions.say === true,
      joinApprove: group.pagePermissions.joinApprove === true,
      settings: group.pagePermissions.settings === true,
    }
    : { say: false, joinApprove: false, settings: false }
  return { token: value, group, permissions, expiresAt: group.pageExpiresAt || '' }
}

/** 分群网页的数据（只给这个群的）。 */
function groupPageState(resolved) {
  const { group, permissions } = resolved
  const key = groupKey(group.accountId, group.groupOpenid)
  const features = getGroupFeatures(group.accountId, group.groupOpenid)
  return {
    ok: true,
    group: { name: group.name || '未命名群', openid: group.groupOpenid, accountId: group.accountId },
    permissions,
    expiresAt: resolved.expiresAt,
    pendingJoins: (state.pendingJoins ?? []).filter((item) => item.accountId === group.accountId && item.groupOpenid === group.groupOpenid),
    welcome: {
      enabled: state.groupWelcomes?.[key]?.enabled === true,
      text: String(state.groupWelcomes?.[key]?.text ?? ''),
    },
    joinAnswer: {
      enabled: state.joinAnswers?.[key]?.enabled === true,
      question: String(state.joinAnswers?.[key]?.question ?? ''),
      answer: String(state.joinAnswers?.[key]?.answer ?? ''),
    },
    joinLevel: {
      enabled: state.joinLevelRules?.[key]?.enabled === true,
      minLevel: Number(state.joinLevelRules?.[key]?.minLevel) || 30,
    },
    joinStar: {
      enabled: group.starEnabled === true,
      repoUrl: String(group.repoUrl ?? ''),
      repoSlug: parseRepo(group.repoUrl)?.slug ?? '',
    },
    // 名单链接自动同意入群（本群独立）
    joinWhitelist: {
      enabled: state.joinWhitelistRules?.[key]?.enabled === true,
      url: String(state.joinWhitelistRules?.[key]?.url ?? ''),
      ...auditor.whitelist.statusFor(key),
    },
    // 入群人机验证（本群）：验证方式 / 入群后是否直接禁言 30 天
    joinVerify: {
      enabled: state.joinVerifyRules?.[key]?.enabled === true,
      method: state.joinVerifyRules?.[key]?.method === 'button' ? 'button' : 'code',
      muteOnJoin: state.joinVerifyRules?.[key]?.muteOnJoin === 'mute30d' ? 'mute30d' : 'none',
      failAction: state.joinVerifyRules?.[key]?.failAction === 'mute' ? 'mute' : 'kick',
      muteMinutes: Number(state.joinVerifyRules?.[key]?.muteMinutes) || 60,
      secondEnabled: state.joinVerifyRules?.[key]?.secondEnabled === true,
    },
    features,
    featureKeys: GROUP_FEATURE_KEYS,
  }
}

/** 分群网页的接口。 */
async function handleGroupApi({ req, res, url, resolved }) {
  const { group, permissions } = resolved
  const bot = bots.get(group.accountId)
  const key = groupKey(group.accountId, group.groupOpenid)

  if (url.pathname === '/gapi/state' && req.method === 'GET') {
    json(res, 200, groupPageState(resolved))
    return
  }
  if (url.pathname === '/gapi/info') {
    const text = await groupInfoText(group.accountId, group.groupOpenid).catch((error) => String(error))
    json(res, 200, { ok: true, text })
    return
  }
  if (req.method !== 'POST') {
    json(res, 405, { ok: false, error: 'method not allowed' })
    return
  }
  const body = await readBody(req)

  if (url.pathname === '/gapi/say') {
    if (permissions.say !== true) throw new Error('没有发言权限')
    if (bot === null) throw new Error('账号不在线')
    const text = String(body.text ?? '').trim()
    if (text.length === 0) throw new Error('内容不能为空')
    await bot.sendGroupText(group.groupOpenid, text)
    logEntry({ accountId: group.accountId, accountName: bot.name, groupOpenid: group.groupOpenid, text, level: 'info', kind: 'group-page' })
    persist()
    json(res, 200, { ok: true })
    return
  }
  if (url.pathname === '/gapi/media') {
    if (permissions.say !== true) throw new Error('没有发言权限')
    if (bot === null) throw new Error('账号不在线')
    const data = String(body.data ?? '')
    if (data.length === 0) throw new Error('没有图片数据')
    await bot.sendGroupMedia(group.groupOpenid, { data, fileName: String(body.name ?? 'image.jpg'), fileType: 1 })
    logEntry({ accountId: group.accountId, accountName: bot.name, groupOpenid: group.groupOpenid, text: '从分群网页发了图片', level: 'info', kind: 'group-page' })
    persist()
    json(res, 200, { ok: true })
    return
  }

  if (url.pathname === '/gapi/join') {
    if (permissions.joinApprove !== true) throw new Error('没有审批权限')
    if (bot === null) throw new Error('账号不在线')
    const memberOpenid = String(body.memberOpenid ?? '').trim()
    const item = (state.pendingJoins ?? []).find((p) => p.accountId === group.accountId
      && p.groupOpenid === group.groupOpenid && p.memberOpenid === memberOpenid)
    const approve = String(body.action ?? '') === 'approve'
    await bot.approveJoinRequest(group.groupOpenid, memberOpenid, item?.joinRequestId ?? '', approve)
    state.pendingJoins = (state.pendingJoins ?? []).filter((p) => !(p.accountId === group.accountId
      && p.groupOpenid === group.groupOpenid && p.memberOpenid === memberOpenid))
    state.history.push({
      at: new Date().toISOString(), accountId: group.accountId, accountName: bot.name,
      groupOpenid: group.groupOpenid, memberOpenid, username: item?.username ?? '',
      action: approve ? 'approved' : 'declined', reason: '分群网页审批',
    })
    if (state.history.length > 300) state.history = state.history.slice(-300)
    state.stats[approve ? 'approved' : 'declined'] += 1
    logEntry({ accountId: group.accountId, accountName: bot.name, groupOpenid: group.groupOpenid, text: `分群网页${approve ? '同意' : '拒绝'} ${memberOpenid}`, level: 'info', kind: 'join-approval' })
    persistNow()
    json(res, 200, { ok: true, pendingJoins: (state.pendingJoins ?? []).filter((p) => p.accountId === group.accountId && p.groupOpenid === group.groupOpenid) })
    return
  }

  if (url.pathname === '/gapi/settings') {
    if (permissions.settings !== true) throw new Error('没有修改设置的权限')
    const kind = String(body.kind ?? '')
    if (kind === 'welcome') {
      if (state.groupWelcomes == null) state.groupWelcomes = {}
      state.groupWelcomes[key] = { enabled: body.enabled === true, text: String(body.text ?? '').slice(0, 500), updatedAt: new Date().toISOString() }
      // 欢迎卡片和「群功能开关」里的入群欢迎保持一致，避免「卡片开了但功能没开、实际不发」
      setFeatureFlag(group.accountId, group.groupOpenid, 'welcome', body.enabled === true)
    } else if (kind === 'joinAnswer') {
      const answer = String(body.answer ?? '').trim()
      if (body.enabled === true && answer.length === 0) throw new Error('启用前要填正确答案')
      if (state.joinAnswers == null) state.joinAnswers = {}
      state.joinAnswers[key] = { enabled: body.enabled === true, question: String(body.question ?? '').slice(0, 200), answer: answer.slice(0, 200), updatedAt: new Date().toISOString() }
    } else if (kind === 'joinLevel') {
      if (state.joinLevelRules == null) state.joinLevelRules = {}
      state.joinLevelRules[key] = { enabled: body.enabled === true, minLevel: Math.max(1, Math.min(300, Number(body.minLevel) || 30)), updatedAt: new Date().toISOString() }
    } else if (kind === 'joinStar') {
      const repoUrl = String(body.repoUrl ?? '').trim()
      if (body.enabled === true && parseRepo(repoUrl) === null) throw new Error('启用前要填合法的 GitHub 项目链接')
      group.starEnabled = body.enabled === true
      group.repoUrl = repoUrl.slice(0, 200)
      group.updatedAt = new Date().toISOString()
    } else if (kind === 'joinWhitelist') {
      // 名单链接自动同意入群：只对本群生效
      const url = String(body.url ?? '').trim().slice(0, 500)
      if (body.enabled === true && !/^https?:\/\//i.test(url)) throw new Error('启用前要填 http(s) 开头的名单链接')
      if (state.joinWhitelistRules == null) state.joinWhitelistRules = {}
      state.joinWhitelistRules[key] = {
        enabled: body.enabled === true,
        url,
        // 名单外怎么处理：ignore=不管（默认）/ reject=自动拒绝
        outside: body.outside === 'reject' ? 'reject' : 'ignore',
        updatedAt: new Date().toISOString(),
      }
      auditor.whitelist.invalidate(url)
      enableFeature(group.accountId, group.groupOpenid, 'joinRequest')
      if (body.enabled === true && url.length > 0) {
        // 保存时先拉一次，界面上马上能看到名单里有几个 QQ 号
        await auditor.whitelist.refresh(url).catch(() => {})
      }
      persistNow()
      broadcast()
      json(res, 200, { ok: true, joinWhitelist: auditor.whitelist.statusFor(key), state: snapshot() })
      return
    } else if (kind === 'joinVerify') {
      // 入群人机验证：验证方式（点按钮 / 发送数字）与新人入群后是否直接禁言 30 天
      if (state.joinVerifyRules == null) state.joinVerifyRules = {}
      const previous = state.joinVerifyRules[key] ?? {}
      state.joinVerifyRules[key] = {
        enabled: previous.enabled === true,
        failAction: previous.failAction === 'mute' ? 'mute' : 'kick',
        muteMinutes: Math.max(1, Math.min(43200, Number(previous.muteMinutes) || 60)),
        method: body.method === 'button' ? 'button' : 'code',
        muteOnJoin: body.muteOnJoin === 'mute30d' ? 'mute30d' : 'none',
        secondEnabled: body.secondEnabled === undefined ? previous.secondEnabled === true : body.secondEnabled === true,
        updatedAt: new Date().toISOString(),
      }
    } else if (kind === 'features') {
      const picked = Array.isArray(body.enabled) ? body.enabled.map((k) => String(k)) : []
      const patch = {}
      for (const name of GROUP_FEATURE_KEYS) patch[name] = picked.includes(name)
      setGroupFeatures(group.accountId, group.groupOpenid, patch)
      // 勾上/去掉「违禁词」时，群管理里的违禁词生效范围一起改，保证两边同步
      syncModerationScopeForGroup(group.accountId, group.groupOpenid, picked.includes('moderation'))
      // 勾上「入群欢迎」时，如果本群已经有欢迎语，顺手把卡片开关点亮（没配文案就等用户自己填）
      if (picked.includes('welcome')) {
        const welcomeRule = state.groupWelcomes[key]
        if (welcomeRule && typeof welcomeRule === 'object' && String(welcomeRule.text ?? '').trim().length > 0) {
          welcomeRule.enabled = true
          welcomeRule.updatedAt = new Date().toISOString()
        }
      }
    } else {
      throw new Error('未知的设置类型')
    }
    persistNow()
    logEntry({ accountId: group.accountId, accountName: bot?.name ?? '未知', groupOpenid: group.groupOpenid, text: `分群网页修改设置：${kind}`, level: 'info', kind: 'group-page' })
    json(res, 200, { ok: true })
    return
  }

  json(res, 404, { ok: false, error: 'not found' })
}

/** 把发出的消息追加到日志文件。 */
function appendReplyLog(entry) {
  try {
    const config = getConfig()
    const name = String(config.replyLogFile ?? 'qq-replies.md')
    const path = isAbsolute(name) ? name : join(APP_DIR, name)
    const line = `- ${new Date().toLocaleString('zh-CN', { hour12: false })} [${entry.accountName || ''}] ${entry.text}\n`
    appendFileSync(path, line, 'utf8')
  } catch {
    // 写不进去不影响运行
  }
}

// ── AI 模型调用 ───────────────────────────────────────────────────────
/**
 * 调 OpenAI 兼容接口（DeepSeek / 通义 / 任意兼容端点）。
 * 没配 apiKey 就直接返回空串，调用方回退到模板。
 */
async function callModel(prompt, { system = '', maxTokens = 300 } = {}) {
  const config = getConfig()
  const apiKey = String(config.aiApiKey ?? '').trim()
  if (apiKey.length === 0) return ''
  const base = String(config.aiBaseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '')
  const model = String(config.aiModel ?? 'deepseek-chat').trim()
  try {
    const response = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          ...(system.length > 0 ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: prompt },
        ],
        max_tokens: maxTokens,
        temperature: 0.8,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      logger.warn(`模型调用失败：HTTP ${response.status}`)
      return ''
    }
    const data = await response.json()
    const text = String(data?.choices?.[0]?.message?.content ?? '').trim()
    return text
  } catch (error) {
    logger.warn(`模型调用异常：${error instanceof Error ? error.message : String(error)}`)
    return ''
  }
}

/**
 * AI 聊天：群功能 chat 开启时，@机器人 或私聊会得到模型回答。
 * 先用问答库命中（便宜），未命中再调模型。
 */
async function tryChat({ accountId, bot, groupOpenid, data, text, isPrivate = false, passive = {} }) {
  if (!isFeatureOn(accountId, groupOpenid, 'chat') && !isPrivate) return false
  if (isPrivate && getConfig().privateChatEnabled !== true) return false
  if (text.length === 0) return false
  const atBot = Array.isArray(data?.mentions) && data.mentions.some((m) => m && m.is_you === true)
  // 群里只在 @机器人 时接话，避免抢话
  if (!isPrivate && !atBot) return false

  // 先看问答库
  const match = matchQa(text, { loose: true })
  if (match !== null) {
    const answer = String(match.entry.answer ?? '')
    if (answer.length > 0) {
      match.entry.hits = (Number(match.entry.hits) || 0) + 1
      if (isPrivate) await bot.sendC2CText(groupOpenid, answer)
      else await safeSend(bot, groupOpenid, answer, 'chat', passive)
      persist()
      return true
    }
  }

  const persona = String(getConfig().aiPersona ?? '').trim()
    || '你是一个真实、幽默、热心的 QQ 群友，说话简短自然，像群里随手聊天，不用 Markdown，不列条目。'
  const reply = await callModel(text, { system: persona, maxTokens: 200 })
  if (reply.length === 0) {
    // 模型不可用：给一句柔和兜底，不让用户觉得机器人死了
    const fallback = '这个我暂时答不上来，换个问法试试？'
    if (isPrivate) await bot.sendC2CText(groupOpenid, fallback)
    else await safeSend(bot, groupOpenid, fallback, 'chat', passive)
    return true
  }
  if (isPrivate) await bot.sendC2CText(groupOpenid, reply.slice(0, 1500))
  else await safeSend(bot, groupOpenid, reply.slice(0, 1500), 'chat', passive)
  logEntry({
    accountId, accountName: bot.name, groupOpenid,
    text: `AI 回复：${text.slice(0, 30)} → ${reply.slice(0, 30)}`, level: 'info', kind: 'chat',
  })
  persist()
  broadcast()
  return true
}

// ── 今日运势 ──────────────────────────────────────────────────────────
const FORTUNES = [
  { level: '大吉', text: '今天做什么都顺，适合把重要的事推出去。' },
  { level: '中吉', text: '稳中有进，别急躁，按计划走就好。' },
  { level: '小吉', text: '小事顺利，大事再等等也无妨。' },
  { level: '平', text: '平平淡淡，适合休息和整理。' },
  { level: '小凶', text: '小事容易出岔子，多检查一遍。' },
  { level: '大凶', text: '今天少说话多做事，避开争执。' },
]
const FORTUNE_ITEMS = ['宜：早睡', '宜：发呆', '宜：喝水', '宜：散步', '宜：看书', '宜：吃好点', '忌：熬夜', '忌：冲动下单', '忌：跟人呛声', '忌：拖延', '忌：久坐']

function fortuneFor(seed) {
  let hash = 0
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 131 + seed.charCodeAt(i)) % 9973
  const level = FORTUNES[hash % FORTUNES.length]
  const good = FORTUNE_ITEMS.filter((item) => item.startsWith('宜'))
  const bad = FORTUNE_ITEMS.filter((item) => item.startsWith('忌'))
  return {
    level: level.level,
    text: level.text,
    luck: 40 + (hash % 61),
    good: good[hash % good.length],
    bad: bad[hash % bad.length],
  }
}

/**
 * 今日运势：群里直接发「今日运势」，每人每天一次，图文一条。
 */
async function tryFortune({ accountId, bot, groupOpenid, data, text, passive = {} }) {
  const clean = String(text ?? '').replace(/\s+/g, '').trim()
  if (!/^[/／]?(今日运势|运势|抽签)$/u.test(clean)) return false
  if (!isFeatureOn(accountId, groupOpenid, 'fortune')) return false
  const memberOpenid = String(data?.author?.member_openid ?? '')
  if (memberOpenid.length === 0) return false
  const dayKey = checkinDayKey()
  const key = `${groupKey(accountId, groupOpenid)}:${memberOpenid}:${dayKey}`
  if (state.fortunes === null || typeof state.fortunes !== 'object') state.fortunes = {}
  const name = String(data?.author?.member_nickname ?? data?.author?.username ?? '').trim() || '群友'
  const cached = state.fortunes[key]
  if (cached !== undefined) {
    await sendRichSafe(bot, groupOpenid, [
      `今天已经抽过了：${cached.level}（运势 ${cached.luck}）`,
      `${cached.good} · ${cached.bad}`,
      `明天再来～`,
    ].join('\n'), null, passive)
    return true
  }
  const result = fortuneFor(`${accountId}:${groupOpenid}:${memberOpenid}:${dayKey}`)
  state.fortunes[key] = { ...result, name, at: new Date().toISOString() }
  const picture = await fetchCheckinImage()
  const lines = [
    `${name} 的今日运势：${result.level}（运势 ${result.luck}）`,
    result.text,
    `${result.good} · ${result.bad}`,
  ]
  await sendRichSafe(bot, groupOpenid, lines.join('\n'), picture, passive)
  logEntry({
    accountId, accountName: bot.name, groupOpenid,
    text: `${name} 抽运势：${result.level}`, level: 'info', kind: 'fortune',
  })
  persist()
  broadcast()
  return true
}

// ── 自主发言 ──────────────────────────────────────────────────────────
/**
 * 按设定间隔在指定群主动开口（用话题库随机抽）。
 * 受每日配额和静默时段限制，避免半夜刷屏。
 */
async function runAutoTalk() {
  const config = getConfig()
  const groups = Object.entries(state.groupFeatures ?? {})
    .filter(([, f]) => f?.autoTalk === true)
    .map(([key]) => key)
  if (groups.length === 0) return { sent: 0 }
  const now = Date.now()
  const intervalMs = Math.max(5, Number(config.autoIntervalMinutes) || 120) * 60_000
  if (now - (Number(state.lastAutoTalkAt) || 0) < intervalMs) return { sent: 0, skipped: 'interval' }
  if (isQuietHours()) return { sent: 0, skipped: 'quiet' }
  const topics = String(config.autoTopics ?? '').split(/[\n,，、]+/).map((item) => item.trim()).filter(Boolean)
  if (topics.length === 0) return { sent: 0, skipped: 'no-topics' }
  let sent = 0
  for (const key of groups) {
    const [accountId, groupOpenid] = key.split(':')
    const bot = bots.get(accountId)
    if (bot === null || bot.status.state !== 'connected') continue
    if (!quotaAvailable(accountId, groupOpenid)) continue
    const topic = topics[Math.floor(Math.random() * topics.length)]
    const text = await composeLine(topic)
    const ok = await safeSend(bot, groupOpenid, text, 'auto-talk')
    if (ok) {
      sent += 1
      countUsage(accountId, groupOpenid)
    }
  }
  state.lastAutoTalkAt = now
  persist()
  return { sent }
}

/** 静默时段（默认 23:00-08:00），期间不主动发言。 */
function isQuietHours() {
  const config = getConfig()
  if (config.quietHoursEnabled !== true) return false
  const start = String(config.quietHoursStart ?? '23:00')
  const end = String(config.quietHoursEnd ?? '08:00')
  const now = new Date()
  const minutes = now.getHours() * 60 + now.getMinutes()
  const parse = (value) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(value)
    return m === null ? 0 : Number(m[1]) * 60 + Number(m[2])
  }
  const from = parse(start)
  const to = parse(end)
  return from <= to ? (minutes >= from && minutes < to) : (minutes >= from || minutes < to)
}

/** 每日主动发言配额。 */
function quotaAvailable(accountId, groupOpenid) {
  const config = getConfig()
  const limit = Number(config.dailyLimit) || 0
  if (limit <= 0) return true
  const key = `${groupKey(accountId, groupOpenid)}:${checkinDayKey()}`
  if (state.usage === null || typeof state.usage !== 'object') state.usage = {}
  return (Number(state.usage[key]) || 0) < limit
}

function countUsage(accountId, groupOpenid) {
  if (state.usage === null || typeof state.usage !== 'object') state.usage = {}
  const key = `${groupKey(accountId, groupOpenid)}:${checkinDayKey()}`
  state.usage[key] = (Number(state.usage[key]) || 0) + 1
}

/** 用话题生成一句话（有模型就调用，没有就用模板）。 */
async function composeLine(topic) {
  const config = getConfig()
  const provider = String(config.aiProvider ?? '').trim()
  if (provider.length > 0) {
    const text = await callModel(`用一句自然、口语化的中文聊这句话题，不要列表不要客套：${topic}`)
    if (text.length > 0) return text.slice(0, 500)
  }
  const templates = [
    `突然想到：${topic}，你们怎么看？`,
    `${topic} —— 有人有同感吗`,
    `刚才在琢磨${topic}这个事，感觉挺有意思`,
    `${topic}，今天也在想这个`,
  ]
  return templates[Math.floor(Math.random() * templates.length)]
}

// ── 签到 ──────────────────────────────────────────────────────────────
const CHECKIN_BLESSINGS = [
  '今天的小幸运会自己找上门。', '保持心情，事情会顺起来。', '遇到的人都很好说话。', '会收到一条让你笑出来的消息。',
  '适合做一件拖了很久的小事。', '今天的运气偏财运，别乱花钱。', '有人正在默默惦记你。', '睡个好觉，明天更好。',
  '想通一件事，会轻松很多。', '适合出门走走，会有小惊喜。',
]

function checkinDayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function checkinBlessing(dayKey) {
  let hash = 0
  for (let i = 0; i < dayKey.length; i += 1) hash = (hash * 31 + dayKey.charCodeAt(i)) % 997
  return CHECKIN_BLESSINGS[hash % CHECKIN_BLESSINGS.length]
}

/**
 * 加载签到精选池（`assets/checkin-pool/index.json`）。
 *
 * 用户拿 42 张真实候选做过人工判定：tag 和 booru 评分都预测不了「画得好不好」
 * （他选中的图平均分反而更低），所以「好看」交给人挑，代码只负责从池子里抽。
 * 池子里的图由静态路由 `/checkin/<file>` 提供，QQ 平台要走公网地址来拉。
 */
function loadCheckinPool() {
  try {
    const indexPath = join(CHECKIN_POOL_DIR, 'index.json')
    if (!existsSync(indexPath)) return []
    const raw = JSON.parse(readFileSync(indexPath, 'utf8').replace(/^\uFEFF/, ''))
    const entries = Array.isArray(raw) ? raw : (Array.isArray(raw?.images) ? raw.images : [])
    return entries
      .map((entry) => {
        const file = String(entry?.file ?? '').trim()
        if (!file || file.includes('..') || /[/\\]/.test(file)) return null
        if (!existsSync(join(CHECKIN_POOL_DIR, file))) return null
        const category = CHECKIN_CATEGORY_BY_ID.get(String(entry?.category ?? '').trim()) ?? CHECKIN_CATEGORY_BY_ID.get('anime')
        return {
          file,
          character: String(entry?.character ?? ''),
          work: String(entry?.work ?? ''),
          category: category.id,
          categoryName: category.name,
          categoryEmoji: category.emoji,
          width: Number(entry?.width) || 0,
          height: Number(entry?.height) || 0,
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

/** 取一张没用过的精选池图（按图片类型过滤）；这个类型没有图就返回 null。 */
function pickCheckinFromPool(usedFiles, categoryId = 'anime') {
  const pool = loadCheckinPool()
  if (pool.length === 0) return null
  const scoped = pool.filter((item) => (item.category ?? 'anime') === categoryId)
  if (scoped.length === 0) return null
  const fresh = scoped.filter((item) => !usedFiles.has(item.file))
  const list = fresh.length > 0 ? fresh : scoped
  const picked = list[Math.floor(Math.random() * list.length)]
  const base = publicPanelBase().replace(/\/+$/, '')
  return {
    url: `${base}/checkin/${encodeURIComponent(picked.file)}`,
    width: picked.width || 640,
    height: picked.height || 900,
    character: picked.character,
    work: picked.work,
    category: picked.category,
    categoryName: picked.categoryName,
    categoryEmoji: picked.categoryEmoji,
    poolFile: picked.file,
    imageLabel: poolCheckinLabel(picked.file),
  }
}

/** 取一张签到配图：默认联网找新图，联网失败才用本地精选池兜底。 */
async function fetchCheckinImage(usedFiles = new Set(), avoidCategory = '', usedHashes = new Set()) {
  const category = resolveCheckinCategory(avoidCategory)
  // 1) 联网搜索新图（每次都去网上找不一样的，不优先用本地池）
  const online = await fetchOnlineCheckinImage(category, usedHashes)
  if (online !== null) return online
  if (category.id !== 'anime') {
    const animeOnline = await fetchOnlineCheckinImage(CHECKIN_CATEGORY_BY_ID.get('anime'), usedHashes)
    if (animeOnline !== null) return animeOnline
  }
  // 2) 联网失败才用本地精选池兜底，别让签到没图
  const fromPool = pickCheckinFromPool(usedFiles, category.id)
  if (fromPool !== null) return fromPool
  if (category.id !== 'anime') {
    const anime = pickCheckinFromPool(usedFiles, 'anime')
    if (anime !== null) return anime
  }
  const sources = [
    { url: 'https://api.waifu.pics/single/waifu', pick: (d) => d?.url },
    { url: 'https://api.waifu.im/search?included_tags=waifu', pick: (d) => d?.images?.[0]?.url },
  ]
  for (const source of sources) {
    try {
      const response = await fetch(source.url, { headers: { 'user-agent': 'QQGroupBot' }, signal: AbortSignal.timeout(8000) })
      if (!response.ok) continue
      const data = await response.json()
      const url = String(source.pick(data) ?? '').trim()
      if (/^https?:\/\//i.test(url)) return { url, width: 640, height: 900, category: 'anime', categoryName: '二次元', categoryEmoji: '🎴' }
    } catch {
      // 换下一个图源
    }
  }
  return null
}

/** 已经用过的精选池图片文件名（全局去重，别人的签到用过的也不再发）。 */
function usedCheckinPoolFiles() {
  const used = new Set()
  for (const item of Object.values(state.checkins ?? {})) {
    if (item && typeof item === 'object' && typeof item.poolFile === 'string' && item.poolFile.length > 0) {
      used.add(item.poolFile)
    }
  }
  return used
}

/** 已经用过的联网签到图内容哈希（全局去重：链接变了但同一张图也不再发）。 */
function usedCheckinOnlineHashes() {
  const used = new Set()
  for (const item of Object.values(state.checkins ?? {})) {
    if (item && typeof item === 'object' && typeof item.onlineHash === 'string' && item.onlineHash.length > 0) {
      used.add(item.onlineHash)
    }
  }
  return used
}

/**
 * 签到：群里发「签到」，每人每天一次，随机加分。
 * 成功时**文字和图片合成一条消息**（以前分两条发，图片总是跟不上）。
 */
async function tryCheckIn({ accountId, bot, groupOpenid, data, text, passive = {} }) {
  const clean = String(text ?? '').replace(/\s+/g, '').trim()
  if (!/^[/／]?(签到|打卡)$/u.test(clean)) return false
  if (!isFeatureOn(accountId, groupOpenid, 'checkin')) return false
  const memberOpenid = String(data?.author?.member_openid ?? '')
  if (memberOpenid.length === 0) return false
  const key = `${groupKey(accountId, groupOpenid)}:${memberOpenid}`
  if (state.checkins === null || typeof state.checkins !== 'object') state.checkins = {}
  const record = state.checkins[key] ?? { points: 0, days: 0, lastDate: '', imageUrl: '', character: '', work: '' }
  const dayKey = checkinDayKey()
  const name = String(data?.author?.member_nickname ?? data?.author?.username ?? '').trim() || '群友'

  if (record.lastDate === dayKey) {
    const bodyLines = [
      '今天已经签到过了，明天再来～',
      `累计 ${record.points} 积分 · 第 ${record.days} 天`,
      `今日祝语：${checkinBlessing(dayKey)}`,
    ]
    await sendRichSafe(bot, groupOpenid, bodyLines.join('\n'), record.imageUrl
      ? { url: record.imageUrl, width: 640, height: 900, alt: name }
      : null, passive)
    return true
  }

  const gain = 1 + Math.floor(Math.random() * 5)
  record.points = (Number(record.points) || 0) + gain
  record.days = (Number(record.days) || 0) + 1
  record.lastDate = dayKey
  record.lastAt = new Date().toISOString()
  record.name = name.slice(0, 80)
  record.groupOpenid = groupOpenid
  record.memberOpenid = memberOpenid
  record.accountId = accountId

  // 换一张没用过的图（默认联网找新图，类型随机轮换，避开上次用过的类型）；拿不到就只发文字
  const picture = await fetchCheckinImage(usedCheckinPoolFiles(), String(record.category ?? ''), usedCheckinOnlineHashes())
  record.imageUrl = picture?.url ?? ''
  record.poolFile = String(picture?.poolFile ?? '')
  record.onlineHash = String(picture?.onlineHash ?? '')
  record.category = String(picture?.category ?? '')
  record.categoryName = String(picture?.categoryName ?? '')
  record.categoryEmoji = String(picture?.categoryEmoji ?? '')
  record.imageLabel = String(picture?.imageLabel ?? '')
  const imageLabel = String(picture?.imageLabel ?? '').trim()
  const labelSuffix = imageLabel.length > 0 && imageLabel !== String(picture?.categoryName ?? '') ? ` · ${imageLabel}` : ''

  const bodyLines = [
    `✅ 签到成功，今日 +${gain} 积分`,
    `累计 ${record.points} 积分 · 第 ${record.days} 天`,
    picture?.character ? `这次配的是：${picture.character}` : picture?.categoryName ? `${picture.categoryEmoji || '🖼'} 今日${picture.categoryName}${labelSuffix}` : '',
    `今日祝语：${checkinBlessing(dayKey)}`,
  ].filter(Boolean)

  // 关键：文字 + 图 **一条消息**
  await sendRichSafe(bot, groupOpenid, bodyLines.join('\n'), picture, passive)
  state.checkins[key] = record
  logEntry({
    accountId, accountName: bot.name, groupOpenid,
    text: `${name} 签到 +${gain} 积分（累计 ${record.points}，第 ${record.days} 天）`,
    level: 'info', kind: 'checkin',
  })
  persist()
  broadcast()
  return true
}

/** 发图文一条消息；图片出问题时退回纯文字。passive = { msgId, reference } 时走被动回复（带引用）。 */
async function sendRichSafe(bot, groupOpenid, text, picture, passive = {}) {
  const options = picture && picture.url
    ? { url: picture.url, width: picture.width || 640, height: picture.height || 900, alt: picture.alt || '图片' }
    : {}
  const msgId = String(passive?.msgId ?? '')
  const reference = String(passive?.reference ?? '')
  try {
    if (options.url) {
      await sendRichToGroup({ accountId: bot.id, bot, groupOpenid, text, options: { ...options, msgId, reference } })
      return true
    }
    await sendTextToGroup({ accountId: bot.id, bot, groupOpenid, text, msgId, reference })
    return true
  } catch (error) {
    logger.warn(`图文发送失败，退回纯文字：${error instanceof Error ? error.message : String(error)}`)
    try {
      await sendTextToGroup({ accountId: bot.id, bot, groupOpenid, text, msgId, reference })
      return true
    } catch (err) {
      logger.warn(`纯文字也发失败：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }
}

/** 记住最近一条自己发的消息 id（撤回时兜底用）。 */
function rememberSentMessage(accountId, groupOpenid, result) {
  const messageId = String(result?.id ?? '')
  if (messageId.length === 0) return
  const key = groupKey(accountId, groupOpenid)
  if (state.lastSentMessageId == null) state.lastSentMessageId = {}
  state.lastSentMessageId[key] = messageId
  if (Object.keys(state.lastSentMessageId).length > 500) {
    state.lastSentMessageId = Object.fromEntries(Object.entries(state.lastSentMessageId).slice(-500))
  }
}

// ── 问答库自动回答 ─────────────────────────────────────────────────────
/**
 * 群功能 qa 开启时，任何人发的消息都会尝试匹配问答库。
 * 触发方式由 config.qaTriggerMode 控制：
 *   keyword = 只认关键词（整句等于问题原文/关键词，不掺在闲聊里）
 *   at      = 只在 @机器人 时回答
 *   both    = 两者都认（@ 时宽松匹配，未 @ 只认关键词）
 */
async function tryAnswerQa({ accountId, bot, groupOpenid, data, text, passive = {} }) {
  if (!isFeatureOn(accountId, groupOpenid, 'qa')) return false
  const config = getConfig()
  const mode = ['keyword', 'at', 'both'].includes(String(config.qaTriggerMode)) ? String(config.qaTriggerMode) : 'both'
  const atBot = Array.isArray(data?.mentions) && data.mentions.some((m) => m && m.is_you === true)
  let match = null
  if (mode === 'at') {
    if (!atBot) return false
    match = matchQa(text, { loose: true })
  } else if (mode === 'keyword') {
    // 只认整句命中，避免闲聊里带一个词就触发
    match = matchQa(text, { loose: false })
    if (match === null && atBot) match = matchQa(text, { loose: false })
  } else {
    // both：@ 时宽松，未 @ 时严格
    match = matchQa(text, { loose: atBot })
  }
  if (match === null) return false
  const answer = String(match.entry.answer ?? '')
  if (answer.length === 0) return false
  match.entry.hits = (Number(match.entry.hits) || 0) + 1
  await safeSend(bot, groupOpenid, answer, 'qa', passive)
  logEntry({
    accountId, accountName: bot.name, groupOpenid,
    text: `问答命中：${text.slice(0, 30)} → ${answer.slice(0, 30)}`, level: 'info', kind: 'qa',
  })
  persist()
  broadcast()
  return true
}

// ── 违禁词自动撤回 ─────────────────────────────────────────────────────
/**
 * 命中违禁词就撤回，并按次数累积处罚（禁言 / 踢出）。
 * 返回 true 表示这条消息已被处理（调用方不再往下走）。
 * 撤回失败时把原因写进日志，不抛错、不影响bot运行。
 */
async function applyModeration({ accountId, bot, groupOpenid, data, messageId, text, author }) {
  const moderation = state.moderation
  if (moderation === null || typeof moderation !== 'object') return false
  if (moderation.enabled !== true) return false
  if (!isFeatureOn(accountId, groupOpenid, 'moderation')) return false
  if (text.length === 0) return false
  const groups = Array.isArray(moderation.groups) ? moderation.groups : []
  if (groups.length > 0 && !groups.includes(groupOpenid)) return false
  const words = Array.isArray(moderation.words) ? moderation.words : []
  if (words.length === 0) return false
  const normalized = String(text).normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  const hit = words.find((word) => {
    const w = String(word ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '')
    return w.length > 0 && normalized.includes(w)
  })
  if (hit === undefined) return false

  const memberOpenid = String(author?.member_openid ?? data?.author?.id ?? '')
  const name = String(author?.member_nickname ?? author?.username ?? memberOpenid)
  const strikeKey = groupKey(accountId, groupOpenid) + ':' + memberOpenid
  if (state.moderationStrikes === null || typeof state.moderationStrikes !== 'object') state.moderationStrikes = {}
  const strikes = Number(state.moderationStrikes[strikeKey]) || 0
  const next = strikes + 1
  state.moderationStrikes[strikeKey] = next

  // 1. 撤回（官方 → OneBot 兜底，OneBot 能撤别人发的）
  const recalledResult = await recallMessage({
    bot, accountId, groupOpenid, messageId, via: '', text, memberOpenid,
  })
  const recalled = recalledResult.recalled === true
  const recallError = recalled ? '' : String(recalledResult.error ?? '未知原因')

  // 2. 处罚
  const muteAfter = Number(moderation.muteAfter) || 0
  const kickAfter = Number(moderation.kickAfter) || 0
  const muteMinutes = Number(moderation.muteMinutes) || 10
  let penalty = ''
  try {
    if (kickAfter > 0 && next >= kickAfter) {
      await kickMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid })
      penalty = '已移出群聊'
    } else if (muteAfter > 0 && next >= muteAfter) {
      await muteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid, minutes: muteMinutes })
      penalty = `已禁言 ${muteMinutes} 分钟`
    }
  } catch (error) {
    penalty = `处罚失败：${error instanceof Error ? error.message : String(error)}`
  }

  // 3. 记日志 + 记录
  const summary = [
    recalled ? '已撤回消息' : `撤回失败：${recallError}`,
    `命中违禁词「${hit}」`,
    `第 ${next} 次违规`,
    penalty,
  ].filter(Boolean).join('；')
  logEntry({
    accountId, accountName: bot.name, groupOpenid, memberOpenid,
    text: `${name}：${summary}`,
    level: recalled ? 'warn' : 'error',
    kind: 'moderation',
  })
  state.moderationEvents.push({
    at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid,
    memberOpenid, name, word: hit, strikes: next, recalled, recallError, penalty,
  })
  if (state.moderationEvents.length > 200) state.moderationEvents = state.moderationEvents.slice(-200)
  persist()
  broadcast()
  return true
}

// ── 撤回消息（官方 → OneBot 兜底） ─────────────────────────────────────
/**
 * 撤回一条消息。
 *
 * 官方接口只能撤机器人自己发的；别人的消息要靠 OneBot 的 delete_msg。
 * 顺序：
 *   1. 指定 via='onebot' 直接走 OneBot
 *   2. 否则先试官方，成功即返回
 *   3. 官方失败 → 找 OneBot 缓存里对应的消息 → delete_msg
 *   4. 都失败 → 把两边的原因一起返回（只显示原因，不吞错）
 *
 * @returns {{recalled:boolean, via?:string, messageId?:string, error?:string}}
 */
async function recallMessage({ bot, accountId, groupOpenid, messageId, via, text, memberOpenid }) {
  const officialId = String(messageId ?? '').trim()
  const reasons = []
  const groupId = resolveNapcatGroupId(groupOpenid)
  const onebotReady = onebot.status.channelConnected === true

  // 1. 明确要求走 OneBot
  if (via === 'onebot') {
    if (!onebotReady) {
      return { recalled: false, error: 'OneBot 消息通道未连接（在「系统」里开启 OneBot 自动适配，并确认 WS 端口）' }
    }
    return recallViaOneBot({ accountId, groupOpenid, groupId, messageId: officialId })
  }

  // 2. 官方撤回
  if (officialId.length > 0) {
    // 如果这条 id 就是「撤回」命令自己，先记下来但也继续尝试；失败会自然落到 OneBot
    try {
      await bot.recallMessage(groupOpenid, officialId)
      logEntry({ accountId, accountName: bot.name, groupOpenid, text: `已撤回消息 ${officialId}（官方接口）`, level: 'info', kind: 'recall' })
      return { recalled: true, via: 'official', messageId: officialId }
    } catch (error) {
      reasons.push(`官方接口：${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    // 没给 id：撤这个群最近一条机器人消息
    const key = groupKey(accountId, groupOpenid)
    const last = String(state.lastSentMessageId?.[key] ?? '').trim()
    if (last.length > 0) {
      try {
        await bot.recallMessage(groupOpenid, last)
        logEntry({ accountId, accountName: bot.name, groupOpenid, text: `已撤回最近一条机器人消息 ${last}`, level: 'info', kind: 'recall' })
        return { recalled: true, via: 'official', messageId: last }
      } catch (error) {
        reasons.push(`官方接口：${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      reasons.push('官方接口：没有可撤回的机器人消息')
    }
  }

  // 3. OneBot 兜底（撤别人的消息）
  if (onebotReady) {
    const fallback = await recallViaOneBot({ accountId, groupOpenid, groupId, messageId: officialId, text, memberOpenid })
    if (fallback.recalled) return fallback
    if (fallback.error) reasons.push(`OneBot：${fallback.error}`)
  } else {
    reasons.push('OneBot：消息通道未连接，无法撤回其他人发的消息')
  }

  const error = reasons.join('；')
  logEntry({ accountId, accountName: bot.name, groupOpenid, text: `撤回失败：${error}`, level: 'error', kind: 'recall', error })
  return { recalled: false, error }
}

/** 通过 OneBot 的 delete_msg 撤回（能撤别人发的）。 */
async function recallViaOneBot({ accountId, groupOpenid, groupId, messageId, text, memberOpenid }) {
  if (groupId.length === 0) {
    return { recalled: false, error: '这个群还没对上 OneBot 群号（需要该群有过 OneBot 消息，且消息通道在线）' }
  }
  const id = String(messageId ?? '').trim()
  let target = null
  if (id.length > 0) {
    // 直接给的 id：先在缓存里核实，核不到也照样试（管理员可能手填了 OneBot 的 id）
    target = onebot.findCachedMessage(groupId, { messageId: id }) ?? { messageId: id }
  } else {
    // 没给 id：按违规者 QQ 号或消息文本在缓存里找那条
    target = onebot.findCachedMessage(groupId, { userId: memberOpenid, text })
      ?? onebot.findCachedMessage(groupId, { text })
      ?? onebot.findCachedMessage(groupId, {})
    if (target === null) {
      return { recalled: false, error: 'OneBot 缓存里没有这个群的消息（消息通道刚连上时会漏掉之前的消息）' }
    }
  }
  try {
    await onebot.deleteMessage(target.messageId)
    logEntry({
      accountId, accountName: 'OneBot', groupOpenid,
      text: `已撤回消息 ${target.messageId}（OneBot，${target.nickname || target.userId || '未知成员'}）`,
      level: 'info', kind: 'recall',
    })
    return { recalled: true, via: 'onebot', messageId: String(target.messageId) }
  } catch (error) {
    return { recalled: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** 群 openid → OneBot 群号。用该群缓存消息里的 groupId，或用配置里的映射。 */
function resolveNapcatGroupId(groupOpenid) {
  const openid = String(groupOpenid ?? '').trim()
  if (openid.length === 0) return ''
  // 群对象上已有 OneBot 群号优先（手动填写 / 官方接口映射）
  const group = state.groups.find((item) => item.groupOpenid === openid)
  if (String(group?.groupId ?? '').length > 0) return String(group.groupId)
  const mapped = state.groupIdMap !== null && typeof state.groupIdMap === 'object' ? state.groupIdMap[openid] : ''
  if (String(mapped ?? '').length > 0) return String(mapped)
  // onebot:<群号> 形式本身可当作 QQ 群号
  if (openid.startsWith('onebot:')) return openid.slice('onebot:'.length)
  // 缓存里唯一出现过 groupId 的群，恰好也是同一个群时用它（单群场景最常见）
  const known = Object.keys(state.groupIdMap ?? {})
  if (known.length === 0) {
    const cached = [...onebot.cache.keys()]
    if (cached.length > 0 && state.groups.filter((g) => g.groupOpenid === openid).length > 0) {
      if (cached.length === 1) return cached[0]
    }
  }
  return ''
}

// 官方群 openid 与 OneBot（QQ 群号）的自动配对：
// 同一条消息官方和 OneBot 都会收到，按「文本 + 时间接近」配对，记住 openid → 群号。
const pendingPairing = []

function rememberSentText(accountId, groupOpenid, text) {
  pendingPairing.push({ accountId, groupOpenid, text: String(text ?? ''), at: Date.now() })
  if (pendingPairing.length > 200) pendingPairing.splice(0, pendingPairing.length - 200)
}

/** 保存官方消息来源，供 OneBot 消息处理保留管理员命令等能力。 */
const officialMessageCandidates = new Map()
function rememberOfficialMessage(accountId, data) {
  const groupOpenid = String(data?.group_openid ?? '')
  const messageId = String(data?.id ?? '')
  if (!groupOpenid || !messageId) return
  const key = `${accountId}:${messageId}`
  officialMessageCandidates.set(key, { accountId, data, at: Date.now() })
  if (officialMessageCandidates.size > 500) officialMessageCandidates.delete(officialMessageCandidates.keys().next().value)
}

onebot.onMessage = (record) => {
  // 先做 openid ↔ QQ 群号配对
  const raw = String(record.rawMessage ?? '').trim()
  const now = Date.now()
  if (raw.length > 0) {
    const index = pendingPairing.findIndex((item) => now - item.at < 30_000 && item.text.includes(raw.slice(0, 20)))
    if (index >= 0) {
      const match = pendingPairing.splice(index, 1)[0]
      if (state.groupIdMap == null) state.groupIdMap = {}
      state.groupIdMap[match.groupOpenid] = String(record.groupId)
      const group = findGroup(state, match.accountId, match.groupOpenid)
      if (group !== null) {
        group.groupId = String(record.groupId)
        group.source = 'both'
      }
      logger.info(`群号配对：${match.groupOpenid} → QQ 群 ${record.groupId}`)
      persist()
      broadcast()
    }
  }
  // OneBot-only 群：QQ号就是成员 id，进入同一套功能流程
  const group = state.groups.find((item) => String(item.groupId ?? '') === String(record.groupId))
  // 发言人改了群名片/昵称：顺手把后台成员名同步成最新
  if (group !== undefined && Array.isArray(group.memberList) && String(record.nickname ?? '').trim().length > 0) {
    const member = group.memberList.find((item) => String(item.userId ?? '') === String(record.userId ?? ''))
    if (member !== undefined && String(member.name ?? '') !== String(record.nickname)) {
      member.name = String(record.nickname).slice(0, 80)
      persist()
      broadcast()
    }
  }
  if (group !== undefined && String(group.groupOpenid).startsWith('onebot:')) {
    void handleOneBotMessage({ accountId: group.accountId, group, record }).catch((error) => {
      logger.warn(`处理 OneBot 群消息失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }
}

onebot.onNotice = (payload) => {
  const group = state.groups.find((item) => String(item.groupId ?? '') === String(payload.group_id ?? ''))
  // 群名片 / 群名变更：后台同步成 QQ 最新名称
  if (payload.notice_type === 'group_card') {
    const nextName = String(payload.card_new ?? payload.card ?? payload.nickname ?? '').trim()
    if (group !== undefined && nextName.length > 0 && Array.isArray(group.memberList)) {
      const member = group.memberList.find((item) => String(item.userId ?? '') === String(payload.user_id ?? ''))
      if (member !== undefined && String(member.name ?? '') !== nextName) {
        member.name = nextName.slice(0, 80)
        persist()
        broadcast()
      }
    }
    return
  }
  if (payload.notice_type === 'group_name' || payload.notice_type === 'group_name_change') {
    const nextName = String(payload.group_name ?? payload.group_name_new ?? payload.new_group_name ?? '').trim().slice(0, 60)
    if (group !== undefined && nextName.length > 0 && group.name !== nextName) {
      group.name = nextName
      group.updatedAt = new Date().toISOString()
      persist()
      broadcast()
    }
    return
  }
  if (payload.notice_type === 'group_increase') {
    const selfId = String(onebot.status.selfId ?? '')
    const userId = String(payload.user_id ?? '')
    // 机器人自己被拉进群：发「请加主人」提示（官方 GROUP_ADD_ROBOT 偶尔不下发，靠这条兜底）
    if (selfId.length > 0 && userId === selfId) {
      let target = group
      if (target === undefined) {
        registerOneBotGroups([{ group_id: payload.group_id, group_name: '' }])
        target = findGroupByGroupId(configuredAccountId(), String(payload.group_id ?? '')) ?? undefined
      }
      if (target !== undefined) {
        markGroupMember(target.accountId, target.groupOpenid)
        void sendJoinBanner(target.accountId, target.groupOpenid, target.name).catch(() => {})
      }
      return
    }
  }
  if (payload.notice_type === 'group_decrease' && String(payload.user_id ?? '') === String(onebot.status.selfId ?? '')) {
    // OneBot 检测到机器人自己退群/被踢：后台隐藏（链接保留）
    if (group !== undefined) markGroupNotMember(group.accountId, group.groupOpenid, 'OneBot 检测到被移出群')
    return
  }
  // 入群/退群事件只由官方机器人事件处理；OneBot 只用于补全 QQ号/QQ等级/昵称，不再兜底触发入群。
}

onebot.onRequest = () => {
  // 入群申请只由官方事件处理；OneBot 的 group 请求不再触发审批流程。
}

/** 官方接口不可用时，用 OneBot 群号/成员 QQ 号执行群管动作。 */
async function oneBotAction(accountId, groupOpenid, action, params = {}) {
  const groupId = resolveNapcatGroupId(groupOpenid)
  if (groupId.length === 0 || onebot.status.channelConnected !== true) return null
  const payload = { group_id: Number(groupId), ...params }
  return onebot.call(action, payload, 20_000)
}

async function approveJoinWithFallback({ accountId, bot, groupOpenid, request, memberOpenid, joinRequestId, approve = true }) {
  const target = request ?? { groupOpenid, memberOpenid, joinRequestId }
  const gid = String(target.groupOpenid ?? groupOpenid ?? '')
  const uid = String(target.memberOpenid ?? memberOpenid ?? '')
  const rid = String(target.joinRequestId ?? joinRequestId ?? '')
  try {
    return await bot.approveJoinRequest(gid, uid, rid, approve)
  } catch (officialError) {
    const groupId = resolveNapcatGroupId(gid)
    if (groupId.length > 0 && onebot.status.channelConnected === true && /^\d+$/.test(uid)) {
      try {
        return await onebot.call('set_group_add_request', {
          group_id: Number(groupId), user_id: Number(uid),
          sub_type: 'add', approve, comment: approve ? '' : '未满足入群条件',
        }, 20_000)
      } catch {
        // 两条路都失败，保留官方原因
      }
    }
    throw officialError
  }
}

async function muteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid, minutes = 10 }) {
  const mins = Math.max(1, Math.min(43200, Math.round(Number(minutes) || 10)))
  let officialError = null
  try {
    return await bot.muteMember(groupOpenid, memberOpenid, mins)
  } catch (error) {
    officialError = error
    // 平台对「已有禁言记录 / 刚被别的机器人禁言」的成员会拒 op=add，
    // 退一步用 op=update，避免该禁言却没禁上。
    try {
      return await bot.api('POST', `/v2/groups/${encodeURIComponent(groupOpenid)}/restrict_chat_setting`, {
        members: [{
          op: 'update',
          member_openid: memberOpenid,
          mute_expire_at: new Date(Date.now() + mins * 60_000).toISOString(),
        }],
      })
    } catch {
      // 保留第一次的官方错误
    }
  }
  const userId = String(memberOpenid ?? '')
  const groupId = resolveNapcatGroupId(groupOpenid)
  if (groupId.length > 0 && onebot.status.channelConnected === true && /^\d+$/.test(userId)) {
    try {
      return await onebot.call('set_group_ban', {
        group_id: Number(groupId), user_id: Number(userId), duration: mins * 60,
      }, 20_000)
    } catch {
      // 保留官方错误
    }
  }
  throw officialError
}

async function kickMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid }) {
  try {
    return await bot.kickMember(groupOpenid, memberOpenid)
  } catch (officialError) {
    const userId = String(memberOpenid ?? '')
    const groupId = resolveNapcatGroupId(groupOpenid)
    if (groupId.length > 0 && onebot.status.channelConnected === true && /^\d+$/.test(userId)) {
      try {
        return await onebot.call('set_group_kick', {
          group_id: Number(groupId), user_id: Number(userId), reject_add_request: false,
        }, 20_000)
      } catch { /* 保留官方错误 */ }
    }
    throw officialError
  }
}

async function unmuteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid }) {
  try {
    return await bot.unmuteMember(groupOpenid, memberOpenid)
  } catch (officialError) {
    const userId = String(memberOpenid ?? '')
    const groupId = resolveNapcatGroupId(groupOpenid)
    if (groupId.length > 0 && onebot.status.channelConnected === true && /^\d+$/.test(userId)) {
      try {
        return await onebot.call('set_group_ban', {
          group_id: Number(groupId), user_id: Number(userId), duration: 0,
        }, 20_000)
      } catch { /* 保留官方错误 */ }
    }
    throw officialError
  }
}

const onebotJoinRequests = new Map()

function oneBotRequestKey(accountId, groupOpenid, userId) {
  return `${accountId}:${groupOpenid}:${userId}`
}

/** OneBot-only 群的机器人适配器：把 OneBot API 包装成官方 BotAccount 的样子。 */
function botForGroup(accountId, groupOpenid) {
  const official = bots.get(accountId) ?? null
  if (!String(groupOpenid ?? '').startsWith('onebot:')) return official
  const groupId = resolveNapcatGroupId(groupOpenid)
  const call = (action, params = {}, timeoutMs = 20_000) => {
    if (groupId.length === 0 || onebot.status.channelConnected !== true) {
      throw new Error('OneBot 消息通道未连接，或这个群没有 OneBot 群号')
    }
    return onebot.call(action, { group_id: Number(groupId), ...params }, timeoutMs)
  }
  const send = async (message) => {
    const result = await call('send_group_msg', { message })
    return { ...(result && typeof result === 'object' ? result : {}), id: result?.message_id ?? '' }
  }
  return {
    id: accountId,
    name: official?.name ?? getConfig().accounts.find((item) => item.id === accountId)?.name ?? 'OneBot',
    configured: true,
    status: { state: onebot.status.channelConnected === true ? 'connected' : 'stopped' },
    isOneBotOnly: true,
    sendGroupText: (openid, text) => send(String(text ?? '')),
    sendGroupRich: async (openid, text, options = {}) => {
      const segments = []
      if (options.mention) segments.push({ type: 'at', data: { qq: options.mention === 'all' ? 'all' : String(options.mention) } })
      if (options.url) segments.push({ type: 'image', data: { file: String(options.url) } })
      if (String(text ?? '').trim().length > 0) segments.push({ type: 'text', data: { text: String(text) } })
      return send(segments)
    },
    sendGroupMedia: async () => { throw new Error('OneBot 群的媒体上传请使用图片直链或 OneBot 文件接口') },
    fetchGroupInfo: () => call('get_group_info', {}),
    muteMember: (openid, memberOpenid, minutes = 10) => call('set_group_ban', { user_id: Number(memberOpenid), duration: Math.max(1, Number(minutes) || 10) * 60 }),
    unmuteMember: (openid, memberOpenid) => call('set_group_ban', { user_id: Number(memberOpenid), duration: 0 }),
    kickMember: (openid, memberOpenid) => call('set_group_kick', { user_id: Number(memberOpenid), reject_add_request: false }),
    muteAll: (openid, minutes = 10) => call('set_group_whole_ban', { enable: true }),
    recallMessage: (openid, messageId) => onebot.deleteMessage(messageId),
    approveJoinRequest: async (openid, memberOpenid, joinRequestId, approve = true) => {
      const pending = onebotJoinRequests.get(oneBotRequestKey(accountId, openid, memberOpenid))
      const flag = String(pending?.flag ?? joinRequestId ?? '')
      if (flag.length > 0) return onebot.requestApproval({ ...(pending ?? {}), flag }, approve)
      return call('set_group_add_request', { user_id: Number(memberOpenid), sub_type: 'add', approve, comment: approve ? '' : '未满足入群条件' })
    },
    sendC2CText: () => { throw new Error('OneBot 群适配器不支持私聊') },
  }
}

async function sendTextToGroup({ accountId, bot, groupOpenid, text, msgId = '', reference = '' }) {
  const adapter = botForGroup(accountId, groupOpenid) ?? bot
  if (adapter === null) throw new Error('账号实例不存在')
  if (adapter.isOneBotOnly === true) {
    const result = await adapter.sendGroupText(groupOpenid, text)
    rememberSentMessage(accountId, groupOpenid, result)
    return { ok: true, via: 'onebot', result }
  }
  try {
    const result = await adapter.sendGroupText(groupOpenid, text, { msgId, reference })
    rememberSentMessage(accountId, groupOpenid, result)
    return { ok: true, via: 'official', result }
  } catch (officialError) {
    const groupId = resolveNapcatGroupId(groupOpenid)
    if (groupId.length > 0 && onebot.status.channelConnected === true) {
      try {
        const result = await onebot.call('send_group_msg', { group_id: Number(groupId), message: String(text) }, 20_000)
        return { ok: true, via: 'onebot', result: { ...result, id: result?.message_id ?? '' } }
      } catch {
        // 两条路都失败，保留官方原因
      }
    }
    throw officialError
  }
}

async function sendRichToGroup({ accountId, bot, groupOpenid, text, options = {} }) {
  const adapter = botForGroup(accountId, groupOpenid) ?? bot
  if (adapter === null) throw new Error('账号实例不存在')
  if (adapter.isOneBotOnly === true) {
    const result = await adapter.sendGroupRich(groupOpenid, text, options)
    rememberSentMessage(accountId, groupOpenid, result)
    return { ok: true, via: 'onebot', result }
  }
  try {
    const result = await adapter.sendGroupRich(groupOpenid, text, options)
    rememberSentMessage(accountId, groupOpenid, result)
    return { ok: true, via: 'official', result }
  } catch (officialError) {
    const groupId = resolveNapcatGroupId(groupOpenid)
    if (groupId.length > 0 && onebot.status.channelConnected === true) {
      try {
        const segments = []
        if (options.url) segments.push({ type: 'image', data: { file: String(options.url) } })
        if (String(text ?? '').trim().length > 0) segments.push({ type: 'text', data: { text: String(text) } })
        if (segments.length === 0) segments.push({ type: 'text', data: { text: String(text ?? '') } })
        const result = await onebot.call('send_group_msg', { group_id: Number(groupId), message: segments }, 20_000)
        return { ok: true, via: 'onebot', result: { ...result, id: result?.message_id ?? '' } }
      } catch {
        // 两条路都失败，保留官方原因
      }
    }
    throw officialError
  }
}

/**
 * 事件里的「引用索引」：`message_scene.ext` 里 `msg_idx=REFIDX_…`。
 * 客户端要画引用气泡，`message_reference.message_id` 必须填这个索引，
 * 不是事件的 `id`（那是 `ROBOT1.0_…` 消息 id，填进去只会变成普通被动回复）。
 */
function messageRefIndex(data) {
  const ext = Array.isArray(data?.message_scene?.ext) ? data.message_scene.ext : []
  for (const item of ext) {
    const match = /^msg_idx=(.+)$/i.exec(String(item ?? '').trim())
    if (match !== null) {
      const value = match[1].trim()
      if (value.length > 0) return value
    }
  }
  const inline = /<(?:qqbot-)?(?:reply|quote|reference)\b[^>]*\bid="([^"]+)"/i.exec(String(data?.content ?? ''))
  return inline !== null ? inline[1].trim() : ''
}

/** 一条入站消息对应的被动回复上下文：回哪条 + 引用哪条。 */
function passiveContext(data) {
  return {
    msgId: String(data?.id ?? '').trim(),
    reference: messageRefIndex(data),
  }
}

async function handleGroupMessage({ accountId, data }) {
  const groupOpenid = String(data?.group_openid ?? '')
  if (groupOpenid.length === 0) return
  const bot = bots.get(accountId)
  if (bot === null) return
  const author = data?.author ?? {}
  const role = String(author?.member_role ?? '')
  const messageId = String(data?.id ?? '')
  const text = parseGroupMessageText(data)
  rememberOfficialMessage(accountId, data)
  // 被动回复上下文：回复哪条消息 + 引用索引（REFIDX_…）
  const passive = passiveContext(data)

  // 活跃度：记下最后发言时间，沉默清理要用
  const memberKey = `${accountId}:${groupOpenid}:${String(author?.member_openid ?? '')}`
  if (memberKey.length > 0 && String(author?.member_openid ?? '').length > 0) {
    if (state.memberActivity == null) state.memberActivity = {}
    state.memberActivity[memberKey] = {
      lastAt: Date.now(),
      name: String(author?.member_nickname ?? author?.username ?? ''),
      count: (Number(state.memberActivity[memberKey]?.count) || 0) + 1,
    }
  }

  // 屏蔽成员：他的消息一律不处理（也不做任何回复）
  const blockedKey = `${accountId}:${groupOpenid}`
  const blockedList = state.blockedMembers?.[blockedKey] ?? []
  if (blockedList.includes(String(author?.member_openid ?? ''))) return
  // 屏蔽 @：消息里 @ 了被屏蔽的人，整条跳过
  const mentionBlocked = state.blockedMentions?.[blockedKey] ?? []
  if (mentionBlocked.length > 0) {
    const mentioned = extractAtMemberOpenids(data)
    if (mentioned.some((id) => mentionBlocked.includes(id))) return
  }
  // 代管：配置里的成员等同管理员
  const isManager = (state.groupManagers ?? []).some((m) => m.accountId === accountId
    && m.groupOpenid === groupOpenid && m.memberOpenid === String(author?.member_openid ?? ''))

  // 记下来给 OneBot 配对群号用（同一句官方和 OneBot 都会收到）
  if (text.length > 0) rememberSentText(accountId, groupOpenid, String(data?.content ?? text))

  // ── 违禁词自动撤回：任何人都触发（不需要管理员） ─────────────────────
  const moderated = await applyModeration({ accountId, bot, groupOpenid, data, messageId, text, author })
  if (moderated) return

  // ── 自动撤回：链接 / 脏话 / 违规内容 ──────────────────────────────────
  if (text.length > 0) {
    const autoRecalled = await applyAutoRecall({ accountId, bot, groupOpenid, data, messageId, text, author })
    if (autoRecalled) return
  }

  // ── 入群验证码：先看这条消息是不是在回复验证码 ────────────────────────
  // 禁言期间入群被延后验证的人，禁言结束后发任意消息（哪怕没文字）都要触发验证
  if (!moderated) {
    const verified = await tryVerifyCode({ accountId, bot, groupOpenid, data, text })
    if (verified) return
  }

  // ── 签到：任何人发「签到」都算 ────────────────────────────────────────
  if (text.length > 0 && !moderated) {
    const checked = await tryCheckIn({ accountId, bot, groupOpenid, data, text, passive })
    if (checked) return
  }

  // ── 今日运势 ──────────────────────────────────────────────────────────
  if (text.length > 0 && !moderated) {
    const fortune = await tryFortune({ accountId, bot, groupOpenid, data, text, passive })
    if (fortune) return
  }

  // ── AI 聊天（@机器人 才会接） ─────────────────────────────────────────
  if (text.length > 0 && !moderated) {
    const chatted = await tryChat({ accountId, bot, groupOpenid, data, text, passive })
    if (chatted) return
  }

  // ── 问答库自动回答：任何人问都答（不需要管理员） ─────────────────────
  if (text.length > 0 && !moderated) {
    const answered = await tryAnswerQa({ accountId, bot, groupOpenid, data, text, passive })
    if (answered) return
  }

  // 以下都是群管理命令：只有管理员/群主能用
  if (role !== 'admin' && role !== 'owner' && !isManager) return
  if (text.length === 0) return
  const atOpenids = extractAtMemberOpenids(data)
  const target = atOpenids[0] ?? ''
  const key = groupKey(accountId, groupOpenid)
  let reply = ''
  let action = ''
  let done = false
  const pending = () => state.pendingJoins.filter((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)

  // ── 撤回消息 ──────────────────────────────────────────────────────────
  const recallCmd = /^[/／]?\s*(撤回|撤回消息|撤回这条|撤回本条|撤回一下|撤一下|删除这条|删掉这条|删这条)\s*[。.!！~～]*$/u.test(text)
  if (recallCmd) {
    // 优先级：被引用的那条 > 这条命令自己 > 该群最近一条机器人消息
    // 注意：以前这里优先用 messageId（就是「撤回」命令本身），所以撤不掉别人那条，
    // 还会把命令自己删掉、同时回两条提示。现在统一走 recallMessage()。
    const quotedId = String(
      data?.message_reference?.message_id
      ?? data?.message_reference?.id
      ?? data?.reply?.id
      ?? data?.reply?.message_id
      ?? '',
    ).trim()
    const recallId = quotedId.length > 0 ? quotedId : ''
    const result = await recallMessage({
      bot, accountId, groupOpenid, messageId: recallId,
      via: '', text, memberOpenid: String(author?.member_openid ?? ''),
    })
    // 只回一条：成功就是成功，失败就是失败（不再「先报错再报成功」）
    reply = result.recalled === true
      ? (result.via === 'onebot' ? '已撤回（OneBot）。' : '已撤回消息。')
      : `撤回失败：${result.error || '未知原因'}`
    action = result.recalled === true ? 'recall' : 'recall-failed'
    done = result.recalled === true
    if (reply.length > 0) await safeSend(bot, groupOpenid, reply, 'group-command', passive)
    logEntry({
      accountId, accountName: bot.name, groupOpenid,
      text: `撤回：${text} → ${reply}`, level: done ? 'info' : 'warn', kind: 'group-command', action,
    })
    persist()
    broadcast()
    return
  }

  // 「入群待处理」：把本群所有未处理的入群申请通知重新发一遍（带同意/拒绝按钮）
  if (/^入群待处理$/u.test(text)) {
    const count = await auditor.resendPendingJoins({ accountId, groupOpenid }).catch(() => 0)
    reply = count > 0
      ? `已重新发送 ${count} 条待处理的入群申请通知（每条都带按钮，点对应按钮即可处理）。`
      : '当前没有待处理的入群申请。'
    action = 'join-pending'
    done = count > 0
  } else {
  const approve = /^(同意|通过|拒绝|不同意)\s*(.*)$/u.exec(text)
  if (approve !== null) {
    const ok = approve[1] === '同意' || approve[1] === '通过'
    const token = approve[2].trim().toUpperCase()
    const noticeCode = (item) => String(item.joinRequestId || item.memberOpenid || item.id || '')
      .replace(/[^A-Za-z0-9]/g, '').slice(-6).toUpperCase()
    let list = pending()
    if (token.length > 0) {
      list = list.filter((item) => noticeCode(item) === token
        || item.memberOpenid.toUpperCase() === token
        || item.memberOpenid.toUpperCase().startsWith(token)
        || String(item.username ?? '').toUpperCase().includes(token))
    }
    if (list.length === 0) reply = '没有找到对应的入群申请。'
    else {
      // 匹配到多条（同名 / 同一人重复申请）时只处理最新的一条，旧的保持不动
      list = [...list].sort((left, right) => String(right.at ?? '').localeCompare(String(left.at ?? '')))
      const item = list[0]
      try {
        await approveJoinWithFallback({ accountId, bot, groupOpenid, memberOpenid: item.memberOpenid, joinRequestId: item.joinRequestId, approve: ok })
        state.pendingJoins = state.pendingJoins.filter((entry) => entry.id !== item.id)
        state.history.push({ at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid, memberOpenid: item.memberOpenid, username: item.username, action: ok ? 'approved' : 'declined', reason: `管理员群内${ok ? '同意' : '拒绝'}` })
        if (state.history.length > 300) state.history = state.history.slice(-300)
        state.stats[ok ? 'approved' : 'declined'] += 1
        reply = `已${ok ? '同意' : '拒绝'} ${item.username || item.memberOpenid} 的入群申请。`
        action = ok ? 'approve' : 'decline'
        done = true
      } catch (error) {
        reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
      }
    }
  } else if (/^(禁言|禁|解禁|解除禁言|解)\s*\d*\s*(分钟|分|小时|天)?$/u.test(text) && target.length > 0) {
    // 别名：禁 / 解；时长单位支持 分钟/分/小时/天
    const match = /^(禁言|禁|解禁|解除禁言|解)\s*(\d+)?\s*(分钟|分|小时|天)?$/u.exec(text)
    const mute = match[1] === '禁言' || match[1] === '禁'
    const unit = match[3] ?? ''
    const raw = Number(match[2]) || 10
    const minutes = mute
      ? Math.max(1, Math.min(43200, unit === '小时' ? raw * 60 : unit === '天' ? raw * 1440 : raw))
      : 0
    try {
      if (mute) await muteMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid: target, minutes })
      else await (botForGroup(accountId, groupOpenid) ?? bot).unmuteMember(groupOpenid, target)
      reply = mute ? `已禁言 ${minutes} 分钟。` : '已解除禁言。'
      action = mute ? 'mute' : 'unmute'
      done = true
    } catch (error) {
      reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else if (/^(踢人|踢出|踢|飞|移出)\s*(?:@\S+)?$/u.test(text) && target.length > 0) {
    try {
      await kickMemberWithFallback({ accountId, bot, groupOpenid, memberOpenid: target })
      reply = '已移出。'
      action = 'kick'
      done = true
    } catch (error) {
      reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else if (/^(禁言|禁|全员禁言)\s*\d*\s*(分钟|分|小时|天)?$/u.test(text) && target.length === 0) {
    const match = /^(禁言|禁|全员禁言)\s*(\d+)?\s*(分钟|分|小时|天)?$/u.exec(text)
    const unit = match[3] ?? ''
    const raw = Number(match[2]) || 10
    const minutes = Math.max(1, Math.min(43200, unit === '小时' ? raw * 60 : unit === '天' ? raw * 1440 : raw))
    try {
      const members = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)?.members ?? []
      await bot.muteAll(groupOpenid, minutes, members)
      reply = `已全员禁言 ${minutes} 分钟。`
      action = 'mute-all'
      done = true
    } catch (error) {
      reply = `操作失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else if (/^(帮助|指令|命令|help|\?)$/iu.test(text)) {
    reply = [
      '可用指令：',
      '入群待处理 —— 重发所有未处理的入群申请通知（带按钮）',
      '同意 / 拒绝 昵称或申请号 —— 处理入群申请（多条时只处理最新一条）',
      '撤回 —— 引用消息后发，撤这条',
      '禁 @某人 30 / 解 @某人 —— 禁言/解禁',
      '踢 @某人 / 飞 @某人 —— 移出群',
      '禁 60 / 全员禁言 60 —— 全员禁言',
    ].join('\n')
    action = 'help'
    done = true
  }
  }
  // 问答库已在 handleGroupMessage 开头统一处理（任何成员都能触发），这里不再重复
  if (reply.length > 0) await safeSend(bot, groupOpenid, reply, action || 'group-command', passive)
  if (done || reply.length > 0) {
    logEntry({
      accountId, accountName: bot.name, groupOpenid,
      text: `群管理命令：${text} → ${reply}`,
      level: done ? 'info' : 'warn', kind: 'group-command', action,
    })
  }
  persist()
  broadcast()
}

/** 私聊消息：只做 AI 应答（受 privateChatEnabled 控制）。 */
async function handlePrivateMessage({ accountId, data }) {
  const bot = bots.get(accountId)
  if (bot === null) return
  const openid = String(data?.author?.user_openid ?? data?.author?.id ?? '')
  if (openid.length === 0) return
  const text = String(data?.content ?? '').replace(/\s+/g, ' ').trim()
  if (text.length === 0) return
  await tryChat({ accountId, bot, groupOpenid: openid, data, text, isPrivate: true })
}

// 把事件监听挂到已有账号实例上（createBots 在启动时调用）
function attachBotListeners(bot) {
  bot.addEventListener(EVENTS.memberAdd, (event) => {
    void handleMemberAdd(event.detail).catch((error) => {
      logger.warn(`处理新成员事件失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })
  bot.addEventListener(EVENTS.privateMessage, (event) => {
    void handlePrivateMessage(event.detail).catch((error) => {
      logger.warn(`处理私聊消息失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })
  bot.addEventListener(EVENTS.groupMessage, (event) => {
    void handleGroupMessage(event.detail).catch((error) => {
      logger.warn(`处理群消息失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })
  bot.addEventListener(EVENTS.interaction, (event) => {
    void tryVerifyInteraction({
      accountId: event.detail.accountId,
      bot,
      data: event.detail.data,
      eventId: event.detail.eventId,
    }).catch((error) => {
      logger.warn(`处理按钮互动失败：${error instanceof Error ? error.message : String(error)}`)
    })
  })
}

// ── 定时公告：每分钟检查 HH:MM ────────────────────────────────────────────
let announcementBusy = false
async function runAnnouncements(forceId = '') {
  if (announcementBusy) return { results: [], skipped: true }
  announcementBusy = true
  const now = new Date()
  const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const dateKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const results = []
  try {
    for (const entry of state.announcements) {
      if (entry.enabled === false) continue
      const slot = forceId === entry.id ? `manual-${Date.now()}` : (entry.time === hhmm ? `${dateKey} ${hhmm}` : '')
      if (slot.length === 0 || entry.lastSlot === slot) continue
      // 指定日期：只有那天发
      if (entry.date && entry.date !== dateKey && forceId !== entry.id) continue
      const bot = bots.get(entry.accountId)
      if (bot === null) continue
      // 目标群：支持多群（targets）或单群（groupOpenid）
      const targets = Array.isArray(entry.targets) && entry.targets.length > 0
        ? entry.targets
        : [{ accountId: entry.accountId, groupOpenid: entry.groupOpenid }]
      let allOk = true
      const perTarget = []
      for (const target of targets) {
        const targetBot = bots.get(target.accountId ?? entry.accountId)
        if (targetBot === null) { allOk = false; perTarget.push({ ok: false, error: '账号不存在' }); continue }
        if (!isFeatureOn(target.accountId ?? entry.accountId, target.groupOpenid, 'announce')
          && !isFeatureOn(target.accountId ?? entry.accountId, target.groupOpenid, 'announcement')) {
          perTarget.push({ ok: false, error: '该群未开启定时公告', groupOpenid: target.groupOpenid })
          continue
        }
        try {
          let text = String(entry.text ?? '')
          if (entry.everyone === true) text = `<qqbot-at-everyone /> ${text}`
          if (entry.imageUrl) {
            await targetBot.sendGroupRich(target.groupOpenid, text, {
              url: String(entry.imageUrl),
              width: Number(entry.imageWidth) || 640,
              height: Number(entry.imageHeight) || 640,
              alt: entry.name || '公告配图',
              everyone: entry.everyone === true,
            })
          } else if (entry.everyone === true) {
            await targetBot.sendGroupRich(target.groupOpenid, text, {})
          } else {
            await targetBot.sendGroupText(target.groupOpenid, text)
          }
          perTarget.push({ ok: true, groupOpenid: target.groupOpenid })
        } catch (error) {
          allOk = false
          perTarget.push({ ok: false, groupOpenid: target.groupOpenid, error: error instanceof Error ? error.message : String(error) })
        }
      }
      // 只有全成功才记 slot，失败的下次还会重试
      if (allOk) {
        entry.lastSlot = slot
        entry.lastAt = now.toISOString()
      }
      persist()
      results.push({ id: entry.id, ok: allOk, targets: perTarget })
    }
  } finally {
    announcementBusy = false
  }
  return { results }
}
setInterval(() => { void runAnnouncements().catch(() => {}) }, 60_000).unref?.()
// 自主发言：每分钟检查一次是否到点
setInterval(() => { void runAutoTalk().catch(() => {}) }, 60_000).unref?.()
// 沉默成员清理：每分钟检查一次是否到设定时间
setInterval(() => { void runInactiveCleanup().catch(() => {}) }, 60_000).unref?.()

createBots()
// 注意：监听已经在 createBots() 里挂过，这里不能再挂一遍，否则每条消息会处理两次
void updater.checkOnStart().then((info) => {
  if (info?.hasUpdate) logger.info(`发现新版本：${info.latest}`)
}).catch(() => {})

async function startAccount(id) {
  const config = getConfig()
  const profile = config.accounts.find((item) => item.id === id)
  if (profile === undefined) throw new Error('账号不存在')
  if (!profile.appId || !profile.appSecret) throw new Error('先填写 AppID 和 AppSecret')
  if (profile.enabled !== true) throw new Error('该账号槽位已停用，先在面板勾选启用')
  const bot = bots.get(id)
  if (bot === null) throw new Error('账号实例不存在')
  await bot.connect()
  return bot.snapshot()
}

function stopAccount(id) {
  const bot = bots.get(id)
  if (bot === null) return null
  bot.stop()
  return bot.snapshot()
}

// ── 面板推送：SSE ──────────────────────────────────────────────────────────
const clients = new Set()

function broadcast() {
  if (clients.size === 0) return
  const payload = `data: ${JSON.stringify({ at: Date.now() })}\n\n`
  for (const res of clients) {
    try { res.write(payload) } catch { clients.delete(res) }
  }
}

// ── HTTP ──────────────────────────────────────────────────────────────────
function json(res, status, body) {
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  const accept = String(res.req?.headers['accept-encoding'] ?? '')
  const compressed = raw.length > 1024 && /\bgzip\b/.test(accept)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(compressed ? { 'content-encoding': 'gzip', vary: 'Accept-Encoding' } : {}),
  })
  res.end(compressed ? gzipSync(raw, { level: 6 }) : raw)
}

// 页面 HTML（主面板 9 万字符、分群页 4 万字符）内容固定，按内容缓存压缩结果和 ETag，
// 避免每次打开都现算 sha1 + gzip。no-cache + ETag：升级后内容变了立刻生效。
const htmlCache = new Map()
function html(res, status, body) {
  let cached = htmlCache.get(body)
  if (cached === undefined) {
    const raw = Buffer.from(body, 'utf8')
    cached = {
      raw,
      etag: `"${createHash('sha1').update(raw).digest('hex')}"`,
      gzip: gzipSync(raw, { level: 6 }),
    }
    if (htmlCache.size >= 8) htmlCache.clear()
    htmlCache.set(body, cached)
  }
  const req = res.req
  if (req && req.headers['if-none-match'] === cached.etag) {
    res.writeHead(304, { etag: cached.etag, 'cache-control': 'no-cache' })
    res.end()
    return
  }
  const accept = String(req?.headers['accept-encoding'] ?? '')
  const compressed = /\bgzip\b/.test(accept)
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-cache',
    etag: cached.etag,
    vary: 'Accept-Encoding',
    ...(compressed ? { 'content-encoding': 'gzip' } : {}),
  })
  res.end(compressed ? cached.gzip : cached.raw)
}

async function readBody(req, limit = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('请求体过大')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function tokenOf(req, url) {
  const header = String(req.headers.authorization ?? '')
  if (header.startsWith('Bearer ')) return header.slice(7).trim()
  return String(url.searchParams.get('token') ?? '')
}

function authorized(req, url) {
  const expected = String(getConfig().panelToken ?? '')
  const supplied = tokenOf(req, url)
  if (expected.length === 0) return false
  if (supplied.length !== expected.length) return false
  let diff = 0
  for (let index = 0; index < expected.length; index += 1) diff |= expected.charCodeAt(index) ^ supplied.charCodeAt(index)
  return diff === 0
}

function publicConfig() {
  const config = getConfig()
  return {
    port: config.port,
    panelToken: config.panelToken,
    accounts: config.accounts.map((item) => ({
      id: item.id,
      name: item.name,
      appId: item.appId,
      enabled: item.enabled === true,
      hasSecret: item.appSecret.length > 0,
    })),
    texts: {
      needUsername: config.textNeedUsername,
      userMissing: config.textUserMissing,
      needStar: config.textNeedStar,
    },
    githubToken: config.githubToken.length > 0 ? '已设置' : '',
    hasGithubToken: config.githubToken.length > 0,
    autoRegisterGroups: config.autoRegisterGroups !== false,
  }
}

function snapshot() {
  const config = getConfig()
  return {
    ok: true,
    version: VERSION,
    featureKeys: GROUP_FEATURE_KEYS,
    config: publicConfig(),
    accounts: config.accounts.map((profile) => {
      const bot = bots.get(profile.id)
      // 后台不显示机器人已不在的群（notMember）；登记记录与分群链接保留
      const groups = state.groups.filter((item) => item.accountId === profile.id && item.notMember !== true)
      return {
        ...(bot === null ? { id: profile.id, name: profile.name, status: { state: 'stopped' } } : bot.snapshot()),
        enabled: profile.enabled === true,
        groups: groups.map((group) => ({
          id: group.id,
          accountId: group.accountId,
          groupOpenid: group.groupOpenid,
          name: group.name,
          groupId: String(group.groupId ?? ''),
          source: group.source || (group.groupId ? 'both' : 'official'),
          memberCount: Number(group.memberCount) || 0,
          maxMemberCount: Number(group.maxMemberCount) || 0,
          ownerId: String(group.ownerId ?? ''),
          joinedAt: Number(group.joinedAt) || 0,
          syncedAt: group.syncedAt || '',
          syncError: group.syncError || '',
          starEnabled: group.starEnabled === true,
          repoUrl: group.repoUrl,
          repoSlug: parseRepo(group.repoUrl)?.slug ?? '',
          updatedAt: group.updatedAt,
          // 分群网页
          pageToken: group.pageToken,
          pageUrl: group.pageToken ? `${publicPanelBase()}/g/${group.pageToken}` : '',
          pageExpiresAt: group.pageExpiresAt || '',
          pagePermissions: group.pagePermissions !== null && typeof group.pagePermissions === 'object'
            ? { say: group.pagePermissions.say === true, joinApprove: group.pagePermissions.joinApprove === true, settings: group.pagePermissions.settings === true }
            : { say: false, joinApprove: false, settings: false },
          groupKey: groupKey(group.accountId, group.groupOpenid),
          features: getGroupFeatures(group.accountId, group.groupOpenid),
          welcome: state.groupWelcomes[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, text: '' },
          joinAnswer: state.joinAnswers[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, question: '', answer: '' },
          joinLevel: state.joinLevelRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, minLevel: 30 },
          joinVerify: state.joinVerifyRules[groupKey(group.accountId, group.groupOpenid)] ?? {
            enabled: false, failAction: getConfig().joinVerifyFailAction || 'kick', muteMinutes: getConfig().joinVerifyMuteMinutes || 60,
          },
          stats: {
            checks: state.history.filter((item) => item.groupOpenid === group.groupOpenid && item.accountId === group.accountId).length,
            approved: state.history.filter((item) => item.groupOpenid === group.groupOpenid && item.accountId === group.accountId && item.action === 'approved').length,
          },
        })),
      }
    }),
    qa: state.qa,
    joinAnswers: state.joinAnswers,
    joinLevelRules: state.joinLevelRules,
    // 名单链接自动同意入群（每个群一份；链接里的 QQ 号会随时更新）
    joinWhitelistRules: state.joinWhitelistRules ?? {},
    joinWhitelist: { last: state.lastWhitelistAudit ?? null },
    joinVerifyRules: state.joinVerifyRules ?? {},
    // 正在验证的成员（主面板/测试用；含按钮选项，仅主面板 token 可见）
    joinVerifications: [...verifications.values()].map((entry) => ({
      id: entry.id,
      accountId: entry.accountId,
      groupOpenid: entry.groupOpenid,
      memberOpenid: entry.memberOpenid,
      name: entry.memberName || '',
      method: entry.method === 'button' ? 'button' : 'code',
      code: entry.code,
      options: Array.isArray(entry.options) ? entry.options : [],
      mutedOnJoin: entry.mutedOnJoin === true,
      failures: Number(entry.failures) || 0,
    })),
    groupWelcomes: state.groupWelcomes,
    groupFeatures: state.groupFeatures,
    moderation: state.moderation,
    qaTriggerMode: ['keyword', 'at', 'both'].includes(String(getConfig().qaTriggerMode)) ? String(getConfig().qaTriggerMode) : 'both',
    pendingJoins: state.pendingJoins ?? [],
    moderationEvents: Array.isArray(state.moderationEvents) ? state.moderationEvents.slice(-50).reverse() : [],
    blockedMembers: state.blockedMembers ?? {},
    blockedMentions: state.blockedMentions ?? {},
    groupManagers: state.groupManagers ?? [],
    boards: state.boards ?? [],
    checkins: state.checkins ?? {},
    fortunes: state.fortunes ?? {},
    cleanup: {
      enabled: getConfig().inactiveCleanupEnabled === true,
      days: getConfig().inactiveCleanupDays,
      maxLevel: getConfig().inactiveCleanupMaxLevel,
      time: getConfig().inactiveCleanupTime,
      last: state.lastCleanup ?? null,
    },
    ai: {
      provider: getConfig().aiProvider,
      baseUrl: getConfig().aiBaseUrl,
      model: getConfig().aiModel,
      hasApiKey: String(getConfig().aiApiKey ?? '').length > 0,
      persona: getConfig().aiPersona,
      privateChatEnabled: getConfig().privateChatEnabled !== false,
    },
    autoTalk: {
      intervalMinutes: getConfig().autoIntervalMinutes,
      topics: getConfig().autoTopics,
      quietHoursEnabled: getConfig().quietHoursEnabled === true,
      quietStart: getConfig().quietHoursStart,
      quietEnd: getConfig().quietHoursEnd,
      dailyLimit: getConfig().dailyLimit,
      lastAt: state.lastAutoTalkAt ?? 0,
    },
    publicBaseUrl: String(getConfig().publicBaseUrl ?? ''),
    funnel: {
      port: Math.max(1, Number(getConfig().funnelPort) || 443),
      path: '/' + String(getConfig().funnelPath ?? '/qqbot').replace(/^\/+|\/+$/g, ''),
      autoRepair: getConfig().funnelAutoRepair !== false,
      ok: FUNNEL_CHECK_FLAG.lastError.length === 0,
      lastError: FUNNEL_CHECK_FLAG.lastError,
    },
    moderationStrikes: Object.entries(state.moderationStrikes ?? {}).map(([key, count]) => ({ key, count: Number(count) || 0 })).sort((a, b) => b.count - a.count).slice(0, 50),
    announcements: state.announcements,
    history: state.history.slice(-80).reverse(),
    log: state.log.slice(-100).reverse(),
    stats: state.stats,
    github: auditor.github.status(),
    update: updater.status(),
    onebot: {
      ...onebot.snapshot(),
      config: { ...getConfig().onebot },
      boundAccount: (() => {
        const id = configuredAccountId()
        const account = getConfig().accounts.find((item) => item.id === id)
        return account ? { id: account.id, name: account.name } : null
      })(),
      groupIdMap: { ...(state.groupIdMap ?? {}) },
      sync: { ...onebotSyncStats },
    },
  }
}

function findGroup(stateRef, accountId, groupOpenid) {
  return stateRef.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid) ?? null
}

/** 机器人已不在的群：标记后后台不显示，登记记录和分群网页链接保留。 */
function markGroupNotMember(accountId, groupOpenid, reason = '') {
  const group = findGroup(state, accountId, groupOpenid)
  if (group === null) return false
  if (group.notMember === true) return false
  group.notMember = true
  group.leftAt = new Date().toISOString()
  const key = `${accountId}:${groupOpenid}`
  if (state.joinBanners[key] === true) delete state.joinBanners[key]
  logger.info(`[${accountId}] 机器人已不在群 ${group.name || groupOpenid}${reason ? `（${reason}）` : ''}，后台不再显示（链接保留）`)
  persistNow()
  broadcast()
  return true
}

/** 机器人重新出现在群里：恢复显示。 */
function markGroupMember(accountId, groupOpenid) {
  const group = findGroup(state, accountId, groupOpenid)
  if (group === null) return false
  if (group.notMember !== true) return false
  delete group.notMember
  delete group.leftAt
  persistNow()
  broadcast()
  return true
}

/** 官方 bot_state 查机器人是否还在群：200=在，11293=非群成员，11255=群已注销；其他错误不下结论。 */
async function checkBotInGroup(accountId, groupOpenid) {
  const bot = bots.get(accountId) ?? null
  if (bot === null || bot.configured !== true) return null
  try {
    await bot.api('GET', `/v2/groups/${encodeURIComponent(groupOpenid)}/bot_state`)
    return true
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/11293|非群成员|11255|已注销|不存在/.test(message)) return false
    return null
  }
}

let membershipSweepBusy = false
/** 逐个官方群查 bot_state：不在的群标 notMember；重新进群的恢复显示。 */
async function sweepGroupMembership() {
  if (membershipSweepBusy) return { checked: 0, hidden: 0, restored: 0 }
  membershipSweepBusy = true
  const stats = { checked: 0, hidden: 0, restored: 0 }
  try {
    for (const group of state.groups.filter((item) => !String(item.groupOpenid).startsWith('onebot:'))) {
      const inGroup = await checkBotInGroup(group.accountId, group.groupOpenid)
      stats.checked += 1
      if (inGroup === false && markGroupNotMember(group.accountId, group.groupOpenid, 'bot_state 检查')) stats.hidden += 1
      else if (inGroup === true && group.notMember === true) {
        if (markGroupMember(group.accountId, group.groupOpenid)) stats.restored += 1
      }
    }
  } finally {
    membershipSweepBusy = false
  }
  return stats
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  // Tailscale Funnel 用 /qqbot 前缀转发到本服务：在内部路由层去掉前缀。
  // 页面自身会带上同一前缀，所以 API、分群页、验证码图都能在子路径下工作。
  const funnelPath = '/' + String(getConfig().funnelPath ?? '/qqbot').replace(/^\/+|\/+$/g, '')
  if (url.pathname === funnelPath || url.pathname === `${funnelPath}/`) {
    url.pathname = '/'
  } else if (url.pathname.startsWith(`${funnelPath}/`)) {
    url.pathname = url.pathname.slice(funnelPath.length)
  }
  try {
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204)
      res.end()
      return
    }
    if (url.pathname === '/health') {
      json(res, 200, { ok: true, version: VERSION, accounts: [...bots.values()].map((bot) => ({ id: bot.id, state: bot.status.state })) })
      return
    }
    // 入群验证码图片：QQ 平台会来拉这张图，所以不带 token；只认存在的随机 id
    if (url.pathname.startsWith('/verify/') && url.pathname.endsWith('.png')) {
      const id = url.pathname.slice('/verify/'.length, -'.png'.length)
      const entry = verifications.get(id)
      if (entry === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('expired')
        return
      }
      try {
        const buffer = renderCodeImage(entry.code)
        res.writeHead(200, {
          'content-type': 'image/png',
          'content-length': buffer.length,
          'cache-control': 'no-store',
        })
        res.end(buffer)
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(String(error))
      }
      return
    }
    // 签到联网图：每次联网取的新图落盘在这里，QQ 平台会来拉，所以不带 token。
    // 只认 <sha1>.<ext> 这种缓存文件名，挡掉目录穿越。
    if (url.pathname.startsWith('/checkin-online/')) {
      const file = decodeURIComponent(url.pathname.slice('/checkin-online/'.length))
      if (!/^[a-f0-9]{40}\.(jpg|png|webp|gif)$/.test(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      try {
        const buffer = readFileSync(join(CHECKIN_ONLINE_DIR, file))
        const lower = file.toLowerCase()
        const type = lower.endsWith('.png') ? 'image/png'
          : lower.endsWith('.webp') ? 'image/webp'
            : lower.endsWith('.gif') ? 'image/gif' : 'image/jpeg'
        res.writeHead(200, { 'content-type': type, 'content-length': buffer.length, 'cache-control': 'public, max-age=86400' })
        res.end(buffer)
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
      }
      return
    }
    // 签到精选池图片：QQ 平台会来拉这张图，所以不带 token。
    // 只认 index.json 里登记过的文件名，挡掉目录穿越。
    if (url.pathname.startsWith('/checkin/')) {
      const file = decodeURIComponent(url.pathname.slice('/checkin/'.length))
      const allowed = loadCheckinPool().some((item) => item.file === file)
      if (!allowed) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      try {
        const buffer = readFileSync(join(CHECKIN_POOL_DIR, file))
        const lower = file.toLowerCase()
        const type = lower.endsWith('.png') ? 'image/png'
          : lower.endsWith('.webp') ? 'image/webp'
            : lower.endsWith('.gif') ? 'image/gif' : 'image/jpeg'
        res.writeHead(200, { 'content-type': type, 'content-length': buffer.length, 'cache-control': 'public, max-age=86400' })
        res.end(buffer)
      } catch {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
      }
      return
    }
    // ── 分群网页 /gapi/*（token 就是群自己的 pageToken，不走主面板 token） ──
    if (url.pathname.startsWith('/gapi/')) {
      const token = String(url.searchParams.get('token') ?? '')
      const resolved = resolveGroupPage(token)
      if (resolved === null) {
        json(res, 401, { ok: false, error: '链接无效或已过期' })
        return
      }
      try {
        await handleGroupApi({ req, res, url, resolved })
      } catch (error) {
        json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return
    }
    if (url.pathname.startsWith('/g/')) {
      const token = url.pathname.slice('/g/'.length).split('/')[0]
      const resolved = resolveGroupPage(token)
      if (resolved === null) {
        html(res, 404, '<!doctype html><meta charset="utf-8"><title>链接失效</title><body style="font:16px system-ui;padding:40px">这个分群网页链接无效或已过期。</body>')
        return
      }
      html(res, 200, renderGroupPage(token, resolved.group, resolved.permissions, resolved.expiresAt))
      return
    }
    // 远程页：手机/外网用的紧凑版（同一个 panelToken）
    if (url.pathname === '/remote') {
      if (!authorized(req, url)) {
        html(res, 200, loginPage(url.searchParams.get('token') ?? ''))
        return
      }
      html(res, 200, renderRemotePage(getConfig().panelToken))
      return
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      // 首页带分群 token：直接跳到那个群的分群网页（群友只记一个域名）
      const queryToken = String(url.searchParams.get('token') ?? '').trim()
      if (queryToken.length > 0 && resolveGroupPage(queryToken) !== null && queryToken !== getConfig().panelToken) {
        res.writeHead(302, { location: `${funnelPath}/g/${encodeURIComponent(queryToken)}`, 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (!authorized(req, url)) {
        html(res, 200, loginPage(url.searchParams.get('token') ?? ''))
        return
      }
      html(res, 200, panelHtml(getConfig().panelToken))
      return
    }
    if (!url.pathname.startsWith('/api/')) {
      json(res, 404, { ok: false, error: 'not found' })
      return
    }
    if (!authorized(req, url)) {
      json(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    if (url.pathname === '/api/stream' && req.method === 'GET') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      })
      res.write(`data: {"hello":true}\n\n`)
      clients.add(res)
      const timer = setInterval(() => { try { res.write(': ping\n\n') } catch { /* ignore */ } }, 20_000)
      req.on('close', () => {
        clearInterval(timer)
        clients.delete(res)
      })
      return
    }
    if (url.pathname === '/api/state' && req.method === 'GET') {
      json(res, 200, snapshot())
      return
    }
    // ── 新功能的只读 GET 接口 ────────────────────────────────────────────
    if (req.method === 'GET' && url.pathname === '/api/qa') {
      const entries = state.qa.map((item) => ({
        id: item.id, question: item.question, answer: item.answer,
        keywords: item.keywords, hits: Number(item.hits) || 0, enabled: item.enabled !== false,
        createdAt: item.createdAt, updatedAt: item.updatedAt,
      }))
      json(res, 200, {
        ok: true, entries,
        qa: entries,
        stats: { count: entries.length, enabled: entries.filter((item) => item.enabled).length, hits: entries.reduce((sum, item) => sum + item.hits, 0) },
        state: snapshot(),
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/group-features') {
      json(res, 200, { ok: true, rules: featuresRules(), features: state.groupFeatures, state: snapshot() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/group-rule') {
      const rules = {}
      for (const group of state.groups) {
        const key = `${group.accountId}|${group.groupOpenid}`
        const gkey = groupKey(group.accountId, group.groupOpenid)
        rules[key] = {
          joinAnswer: state.joinAnswers[gkey] ?? { enabled: false, question: '', answer: '' },
          joinLevel: state.joinLevelRules[gkey] ?? { enabled: false, minLevel: 30 },
          welcome: state.groupWelcomes[gkey] ?? { enabled: false, text: '' },
          joinVerify: state.joinVerifyRules[gkey] ?? { enabled: false, failAction: getConfig().joinVerifyFailAction, muteMinutes: getConfig().joinVerifyMuteMinutes },
        }
      }
      json(res, 200, {
        ok: true, rules,
        joinAnswers: state.joinAnswers, joinLevelRules: state.joinLevelRules, groupWelcomes: state.groupWelcomes,
        joinVerifyRules: state.joinVerifyRules,
        state: snapshot(),
      })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/moderation') {
      json(res, 200, { ok: true, moderation: { ...state.moderation }, state: snapshot() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/announcements') {
      json(res, 200, { ok: true, announcements: state.announcements, state: snapshot() })
      return
    }
    if (req.method === 'GET' && url.pathname === '/api/update') {
      json(res, 200, { ok: true, result: {
        current: String(updater.status().current ?? VERSION),
        latest: String(updater.status().latest ?? ''),
        hasUpdate: updater.status().hasUpdate === true,
        notes: String(updater.status().notes ?? ''),
        url: String(updater.status().htmlUrl ?? ''),
        error: String(updater.status().error ?? ''),
      } })
      return
    }
    if (req.method !== 'POST') {
      json(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    const body = await readBody(req)

    // ── QA 问答库 ────────────────────────────────────────────────────────
    if (url.pathname === '/api/qa' || url.pathname === '/api/qa/lookup') {
      const action = String(body.action ?? 'list')
      if (url.pathname === '/api/qa/lookup' || action === 'lookup') {
        const question = String(body.question ?? '')
        const match = matchQa(question, { loose: true })
        json(res, 200, { ok: true, match, answer: match ? String(match.entry.answer) : '' })
        return
      }
      if (action === 'add') {
        const entry = normalizeQaEntry({
          question: body.question,
          answer: body.answer,
          keywords: typeof body.keywords === 'string'
            ? body.keywords.split(/[,，\n]/).map((item) => item.trim()).filter(Boolean)
            : body.keywords,
          enabled: body.enabled === undefined ? true : body.enabled === true,
        })
        if (entry.question.length === 0) throw new Error('问题不能为空')
        if (entry.answer.length === 0) throw new Error('答案不能为空')
        const duplicate = state.qa.find((item) => normalizeText(item.question) === normalizeText(entry.question))
        if (duplicate !== undefined) {
          duplicate.answer = entry.answer
          duplicate.keywords = entry.keywords
          duplicate.enabled = entry.enabled
          duplicate.updatedAt = entry.createdAt
          persistNow()
          json(res, 200, { ok: true, entry: duplicate, updated: true, state: snapshot() })
          return
        }
        state.qa.push(entry)
        persistNow()
        json(res, 200, { ok: true, entry, updated: false, state: snapshot() })
        return
      }
      if (action === 'remove') {
        const id = String(body.id ?? '')
        const before = state.qa.length
        state.qa = state.qa.filter((item) => item.id !== id)
        if (state.qa.length === before) throw new Error('没有找到这条问答')
        persistNow()
        json(res, 200, { ok: true, removed: true, state: snapshot() })
        return
      }
      if (action === 'toggle') {
        const entry = state.qa.find((item) => item.id === String(body.id ?? ''))
        if (entry === undefined) throw new Error('没有找到这条问答')
        entry.enabled = body.enabled === undefined ? entry.enabled !== true : body.enabled === true
        persistNow()
        json(res, 200, { ok: true, entry, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, entries: state.qa, qa: state.qa, state: snapshot() })
      return
    }

    // ── 群功能开关 / 入群问答 / 等级 / 欢迎 ──────────────────────────────
    if (url.pathname === '/api/group-features') {
      const action = String(body.action ?? 'list')
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      if (action !== 'save') {
        json(res, 200, { ok: true, rules: featuresRules(), features: state.groupFeatures, state: snapshot() })
        return
      }
      if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
      const patch = body.features !== null && typeof body.features === 'object' ? body.features : body
      const features = setGroupFeatures(accountId, groupOpenid, patch)
      // 群功能开关里勾/去「违禁词」→ 群管理违禁词生效范围同步
      const wantedModeration = Object.prototype.hasOwnProperty.call(patch, 'moderation')
        ? patch.moderation === true
        : (Array.isArray(body.enabled) ? body.enabled.includes('moderation') : features.moderation === true)
      syncModerationScopeForGroup(accountId, groupOpenid, wantedModeration)
      persistNow()
      broadcast()
      json(res, 200, { ok: true, features, rules: featuresRules(), state: snapshot() })
      return
    }

    if (url.pathname === '/api/group-rule') {
      const action = String(body.action ?? 'list')
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const key = groupKey(accountId, groupOpenid)
      if (action !== 'save' && action !== 'level' && action !== 'welcome') {
        json(res, 200, {
          ok: true,
          rules: Object.fromEntries(state.groups.map((group) => [
            `${group.accountId}|${group.groupOpenid}`,
            {
              joinAnswer: state.joinAnswers[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, question: '', answer: '' },
              joinLevel: state.joinLevelRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, minLevel: 30 },
              welcome: state.groupWelcomes[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, text: '' },
              joinVerify: state.joinVerifyRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, failAction: getConfig().joinVerifyFailAction, muteMinutes: getConfig().joinVerifyMuteMinutes },
            },
          ])),
          joinAnswers: state.joinAnswers,
          joinLevelRules: state.joinLevelRules,
          joinVerifyRules: state.joinVerifyRules,
          groupWelcomes: state.groupWelcomes,
          state: snapshot(),
        })
        return
      }
      if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
      let rule = null
      if (action === 'level') {
        const minLevel = Math.max(1, Math.min(300, Math.round(Number(body.minLevel) || 30)))
        rule = { enabled: body.enabled === true, minLevel, updatedAt: new Date().toISOString() }
        state.joinLevelRules[key] = rule
        enableFeature(accountId, groupOpenid, 'joinLevel')
      } else if (action === 'welcome') {
        rule = { enabled: body.enabled === true, text: String(body.text ?? '').slice(0, 2000), updatedAt: new Date().toISOString() }
        state.groupWelcomes[key] = rule
        // 欢迎卡片 ↔ 群功能开关里的入群欢迎同步（关掉卡片时功能开关也跟着关）
        setFeatureFlag(accountId, groupOpenid, 'welcome', body.enabled === true)
      } else {
        const incoming = body.joinAnswer ?? body.joinLevel ?? body.welcome ?? body
        if (body.joinAnswer !== undefined && body.joinAnswer !== null && typeof body.joinAnswer === 'object') {
          const answer = String(body.joinAnswer.answer ?? '').trim()
          if (body.joinAnswer.enabled === true && answer.length === 0) throw new Error('请先填写正确答案')
          rule = {
            enabled: body.joinAnswer.enabled === true,
            question: String(body.joinAnswer.question ?? '').slice(0, 200),
            answer: answer.slice(0, 200),
            updatedAt: new Date().toISOString(),
          }
          state.joinAnswers[key] = rule
          enableFeature(accountId, groupOpenid, 'joinAnswer')
        }
        if (body.joinLevel !== undefined && body.joinLevel !== null && typeof body.joinLevel === 'object') {
          const minLevel = Math.max(1, Math.min(300, Math.round(Number(body.joinLevel.minLevel) || 30)))
          rule = { enabled: body.joinLevel.enabled === true, minLevel, updatedAt: new Date().toISOString() }
          state.joinLevelRules[key] = rule
          enableFeature(accountId, groupOpenid, 'joinLevel')
        }
        if (body.welcome !== undefined && body.welcome !== null && typeof body.welcome === 'object') {
          rule = { enabled: body.welcome.enabled === true, text: String(body.welcome.text ?? '').slice(0, 2000), updatedAt: new Date().toISOString() }
          state.groupWelcomes[key] = rule
          setFeatureFlag(accountId, groupOpenid, 'welcome', body.welcome.enabled === true)
        }
        if (body.joinVerify !== undefined && body.joinVerify !== null && typeof body.joinVerify === 'object') {
          const failAction = body.joinVerify.failAction === 'mute' ? 'mute' : 'kick'
          const previous = state.joinVerifyRules[key] ?? {}
          rule = {
            enabled: body.joinVerify.enabled === true,
            failAction,
            muteMinutes: Math.max(1, Math.min(43200, Number(body.joinVerify.muteMinutes) || 60)),
            // 没传就沿用旧值，避免面板只改失败处理时把验证方式冲回默认
            method: body.joinVerify.method === undefined
              ? (previous.method === 'button' ? 'button' : 'code')
              : (body.joinVerify.method === 'button' ? 'button' : 'code'),
            muteOnJoin: body.joinVerify.muteOnJoin === undefined
              ? (previous.muteOnJoin === 'mute30d' ? 'mute30d' : 'none')
              : (body.joinVerify.muteOnJoin === 'mute30d' ? 'mute30d' : 'none'),
            secondEnabled: body.joinVerify.secondEnabled === undefined
              ? previous.secondEnabled === true
              : body.joinVerify.secondEnabled === true,
            updatedAt: new Date().toISOString(),
          }
          state.joinVerifyRules[key] = rule
          enableFeature(accountId, groupOpenid, 'joinVerify')
        }
        // 顶层简写：answer / question / minLevel / text
        if (incoming === body && (body.answer !== undefined || body.minLevel !== undefined || body.text !== undefined)) {
          if (body.answer !== undefined) {
            const answer = String(body.answer ?? '').trim()
            if (body.enabled === true && answer.length === 0) throw new Error('请先填写正确答案')
            rule = { enabled: body.enabled === true, question: String(body.question ?? '').slice(0, 200), answer: answer.slice(0, 200), updatedAt: new Date().toISOString() }
            state.joinAnswers[key] = rule
            enableFeature(accountId, groupOpenid, 'joinAnswer')
          }
          if (body.minLevel !== undefined) {
            const minLevel = Math.max(1, Math.min(300, Math.round(Number(body.minLevel) || 30)))
            rule = { enabled: body.enabled === true, minLevel, updatedAt: new Date().toISOString() }
            state.joinLevelRules[key] = rule
            enableFeature(accountId, groupOpenid, 'joinLevel')
          }
          if (body.text !== undefined) {
            rule = { enabled: body.enabled === true, text: String(body.text ?? '').slice(0, 2000), updatedAt: new Date().toISOString() }
            state.groupWelcomes[key] = rule
            enableFeature(accountId, groupOpenid, 'welcome')
          }
        }
        if (rule === null) throw new Error('没有提供要保存的规则')
      }
      persistNow()
      broadcast()
      json(res, 200, { ok: true, rule, rules: Object.fromEntries(state.groups.map((group) => [
        `${group.accountId}|${group.groupOpenid}`,
        {
          joinAnswer: state.joinAnswers[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, question: '', answer: '' },
          joinLevel: state.joinLevelRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, minLevel: 30 },
          welcome: state.groupWelcomes[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, text: '' },
          joinVerify: state.joinVerifyRules[groupKey(group.accountId, group.groupOpenid)] ?? { enabled: false, failAction: getConfig().joinVerifyFailAction, muteMinutes: getConfig().joinVerifyMuteMinutes },
        },
      ])), state: snapshot() })
      return
    }

    // ── 名单链接自动同意入群（每个群一份） ────────────────────────────────
    if (url.pathname === '/api/join-whitelist') {
      const action = String(body.action ?? 'list')
      if (action === 'list') {
        json(res, 200, { ok: true, rules: state.joinWhitelistRules ?? {}, last: state.lastWhitelistAudit ?? null, state: snapshot() })
        return
      }
      if (action === 'refresh') {
        const accountId = String(body.accountId ?? '')
        const groupOpenid = String(body.groupOpenid ?? '').trim()
        const key = groupKey(accountId, groupOpenid)
        if (!auditor.whitelist.ruleFor(key)) throw new Error('这个群没开启名单链接自动同意，或还没填名单链接')
        const status = await auditor.whitelist.refreshGroup(key)
        json(res, 200, { ok: true, status, state: snapshot() })
        return
      }
      if (action === 'test') {
        const accountId = String(body.accountId ?? '')
        const groupOpenid = String(body.groupOpenid ?? '').trim()
        const qq = String(body.qq ?? '').trim()
        if (!/^\d{5,12}$/.test(qq)) throw new Error('填一个 QQ 号来核对')
        const result = await auditor.whitelist.match(groupKey(accountId, groupOpenid), qq)
        json(res, 200, { ok: true, result: { qq, ...result }, state: snapshot() })
        return
      }
      if (action === 'save') {
        const accountId = String(body.accountId ?? '')
        const groupOpenid = String(body.groupOpenid ?? '').trim()
        if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
        const url = String(body.url ?? '').trim().slice(0, 500)
        const enabled = body.enabled === true
        if (enabled && !/^https?:\/\//i.test(url)) throw new Error('要开启名单自动同意，请先填一个 http(s) 开头的名单链接')
        const key = groupKey(accountId, groupOpenid)
        const previous = state.joinWhitelistRules[key]
        const rule = {
          enabled,
          url,
          // 名单外怎么处理：ignore=不管（默认）/ reject=自动拒绝；没传就沿用上次
          outside: body.outside === undefined
            ? (previous?.outside === 'reject' ? 'reject' : 'ignore')
            : (body.outside === 'reject' ? 'reject' : 'ignore'),
          updatedAt: new Date().toISOString(),
        }
        state.joinWhitelistRules[key] = rule
        enableFeature(accountId, groupOpenid, 'joinRequest')
        auditor.whitelist.invalidate(url)
        persistNow()
        broadcast()
        let status = auditor.whitelist.statusFor(key)
        if (enabled && url.length > 0) {
          try {
            await auditor.whitelist.refresh(url)
            status = auditor.whitelist.statusFor(key)
          } catch {
            // 拉取失败不影响保存，状态里会带错误
          }
        }
        json(res, 200, { ok: true, rule, status, state: snapshot() })
        return
      }
      json(res, 400, { ok: false, error: '未知操作' })
      return
    }

    // ── 违禁词 ───────────────────────────────────────────────────────────
    if (url.pathname === '/api/moderation') {
      const action = String(body.action ?? 'list')
      if (action === 'save') {
        const words = Array.isArray(body.words)
          ? body.words
          : typeof body.words === 'string' ? body.words.split(/[,，\n]/) : []
        state.moderation = normalizeModeration({
          ...state.moderation,
          ...body,
          words,
        })
        applyModerationFeatureScope()
        persistNow()
        broadcast()
        json(res, 200, { ok: true, moderation: { ...state.moderation }, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, moderation: { ...state.moderation }, state: snapshot() })
      return
    }

    // ── 定时公告 ─────────────────────────────────────────────────────────
    if (url.pathname === '/api/announcements') {
      const action = String(body.action ?? 'list')
      if (action === 'add') {
        const accountId = String(body.accountId ?? '')
        const groupOpenid = String(body.groupOpenid ?? '').trim()
        if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
        const time = String(body.time ?? '').trim()
        if (!/^\d{2}:\d{2}$/.test(time)) throw new Error('时间格式应为 HH:MM')
        const text = String(body.text ?? '').trim()
        if (text.length === 0) throw new Error('公告内容不能为空')
        const entry = {
          id: String(body.id ?? `ann-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`),
          accountId, groupOpenid, time,
          text: text.slice(0, 2000),
          enabled: body.enabled === undefined ? true : body.enabled === true,
          // 增强项：@所有人 / 配图 / 指定日期 / 多群
          everyone: body.everyone === true,
          imageUrl: String(body.imageUrl ?? '').trim().slice(0, 500),
          date: /^\d{4}-\d{2}-\d{2}$/.test(String(body.date ?? '')) ? String(body.date) : '',
          ...(Array.isArray(body.targets) && body.targets.length > 0
            ? { targets: body.targets.slice(0, 10).map((t) => ({ accountId: String(t.accountId ?? accountId), groupOpenid: String(t.groupOpenid ?? '').trim() })).filter((t) => t.groupOpenid.length > 0) }
            : {}),
        }
        const existing = state.announcements.find((item) => item.id === entry.id)
        if (existing !== undefined) Object.assign(existing, entry)
        else state.announcements.push(entry)
        persistNow()
        json(res, 200, { ok: true, entry, state: snapshot() })
        return
      }
      if (action === 'remove') {
        const id = String(body.id ?? '')
        const before = state.announcements.length
        state.announcements = state.announcements.filter((item) => item.id !== id)
        if (state.announcements.length === before) throw new Error('没有找到这条公告')
        persistNow()
        json(res, 200, { ok: true, removed: true, state: snapshot() })
        return
      }
      if (action === 'run' || action === 'send') {
        const results = await runAnnouncements(String(body.id ?? ''))
        json(res, 200, { ok: true, ...results, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, announcements: state.announcements, state: snapshot() })
      return
    }

    // ── 手动发消息 / DeepSeek 代写（本地模板） ───────────────────────────
    if (url.pathname === '/api/send') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const text = String(body.text ?? '').trim()
      if (accountId.length === 0 || groupOpenid.length === 0) throw new Error('缺少账号或群')
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('账号实例不存在')
      // 发图片：type=1 图片 / 2 视频 / 3 语音 / 4 文件
      if (body.mediaUrl || body.mediaData) {
        const fileType = Math.max(1, Math.min(4, Number(body.mediaType) || 1))
        await bot.sendGroupMedia(groupOpenid, {
          url: String(body.mediaUrl ?? '').trim() || undefined,
          data: String(body.mediaData ?? '') || undefined,
          fileName: String(body.mediaName ?? '').trim() || undefined,
          fileType,
        })
        logEntry({ accountId, accountName: bot.name, groupOpenid, text: `发送媒体（类型 ${fileType}）`, level: 'info', kind: 'manual-media' })
        json(res, 200, { ok: true, sent: true, media: true })
        return
      }
      if (text.length === 0) throw new Error('发送内容不能为空')
      const mention = String(body.mention ?? '').trim()
      if (mention.length > 0) {
        // 带 @ 成员：用 Markdown 发，@ 和文字在一条消息里
        const result = await bot.sendGroupRich(groupOpenid, text, { mention })
        rememberSentMessage(accountId, groupOpenid, result)
      } else {
        const result = await bot.sendGroupText(groupOpenid, text)
        rememberSentMessage(accountId, groupOpenid, result)
      }
      logEntry({ accountId, accountName: bot.name, groupOpenid, text, level: 'info', kind: 'manual-send' })
      persist()
      json(res, 200, { ok: true, sent: true })
      return
    }

    // ── 群成员列表（本地记录） ────────────────────────────────────────────
    if (url.pathname === '/api/members') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const group = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      json(res, 200, {
        ok: true,
        members: Array.isArray(group?.memberList) ? group.memberList : [],
        syncedAt: String(group?.membersSyncedAt ?? ''),
        state: snapshot(),
      })
      return
    }

    // ── 群成员同步（OneBot / 官方接口） ────────────────────────────────────
    if (url.pathname === '/api/members-sync') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('账号实例不存在')
      const groupId = resolveNapcatGroupId(groupOpenid)
      let members = []
      let via = ''
      if (groupId.length > 0 && onebot.status.channelConnected === true) {
        try {
          const list = await onebot.call('get_group_member_list', { group_id: Number(groupId) }, 20_000)
          if (Array.isArray(list)) {
            members = list.map((item) => ({
              userId: String(item.user_id ?? ''),
              openid: '',
              name: String(item.card || item.nickname || ''),
              nickname: String(item.nickname ?? ''),
              card: String(item.card ?? ''),
              role: String(item.role ?? 'member'),
              level: Number(item.level) || 0,
            }))
            via = 'onebot'
          }
        } catch (error) {
          logger.warn(`OneBot 拉群成员失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      if (members.length === 0) {
        // 退回官方接口（需要「获取群成员列表」权限）
        try {
          const result = await bot.api('GET', `/v2/groups/${encodeURIComponent(groupOpenid)}/members?limit=200`)
          const list = Array.isArray(result?.members) ? result.members : []
          members = list.map((item) => ({
            userId: '',
            openid: String(item.member_openid ?? ''),
            name: String(item.username ?? ''),
            nickname: String(item.username ?? ''),
            card: '',
            role: String(item.member_role ?? 'member'),
            level: 0,
          }))
          via = 'official'
        } catch (error) {
          json(res, 200, {
            ok: false, members: [], via: '',
            error: `拉群成员失败：${error instanceof Error ? error.message : String(error)}`,
            state: snapshot(),
          })
          return
        }
      }
      // 写进群记录，供「全员禁言」等使用
      const group = state.groups.find((item) => item.accountId === accountId && item.groupOpenid === groupOpenid)
      if (group !== undefined) {
        group.members = members.map((item) => item.openid || item.userId).filter(Boolean)
        group.memberList = members
        group.membersSyncedAt = new Date().toISOString()
        persist()
      }
      logEntry({
        accountId, accountName: bot.name, groupOpenid,
        text: `同步群成员：${members.length} 人（${via === 'onebot' ? 'OneBot' : '官方接口'}）`,
        level: 'info', kind: 'members-sync',
      })
      json(res, 200, { ok: true, members, via, count: members.length, state: snapshot() })
      return
    }
    if (url.pathname === '/api/generate') {
      const topic = String(body.topic ?? '').trim()
      let text = ''
      if (topic.length > 0) {
        const match = matchQa(topic, { loose: true })
        if (match !== null) text = String(match.entry.answer)
      }
      if (text.length === 0 && state.qa.length > 0) {
        const enabled = state.qa.filter((item) => item.enabled !== false)
        const pool = enabled.length > 0 ? enabled : state.qa
        const pick = pool[Math.floor(Math.random() * pool.length)]
        text = `关于「${pick.question}」：${pick.answer}`
      }
      if (text.length === 0) {
        text = `今天是 ${new Date().toLocaleDateString('zh-CN')}，${topic || '新的一天'}，大家怎么看？`
      }
      json(res, 200, { ok: true, text: text.slice(0, 1500) })
      return
    }

    // ── 检查更新 ─────────────────────────────────────────────────────────
    if (url.pathname === '/api/update') {
      const action = String(body.action ?? 'check')
      if (action === 'update') {
        const info = await updater.refresh({ download: true })
        json(res, 200, { ok: true, result: {
          current: String(info.current ?? VERSION), latest: String(info.latest ?? ''),
          hasUpdate: info.hasUpdate === true, notes: String(info.notes ?? ''),
          url: String(info.htmlUrl ?? ''), error: String(info.error ?? ''), path: String(info.path ?? ''),
        } })
        return
      }
      const info = updater.status()
      json(res, 200, { ok: true, result: {
        current: String(info.current ?? VERSION), latest: String(info.latest ?? ''),
        hasUpdate: info.hasUpdate === true, notes: String(info.notes ?? ''),
        url: String(info.htmlUrl ?? ''), error: String(info.error ?? ''),
      } })
      return
    }

    // ── 撤回消息 ─────────────────────────────────────────────────────────
    if (url.pathname === '/api/recall') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const messageId = String(body.messageId ?? '').trim()
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('找不到这个机器人账号')
      if (groupOpenid.length === 0) throw new Error('缺少群')
      const result = await recallMessage({ bot, accountId, groupOpenid, messageId, via: String(body.via ?? '') })
      persist()
      json(res, 200, { ok: result.recalled, ...result, state: snapshot() })
      return
    }

    // ── OneBot 消息缓存（撤回他人消息时选消息用） ──────────────────────────
    if (url.pathname === '/api/onebot-cache') {
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const groupId = resolveNapcatGroupId(groupOpenid)
      if (groupId.length === 0) {
        json(res, 200, { ok: false, error: '这个群还没对上 OneBot 群号（需要 OneBot 消息通道在线，且群里有过消息）', messages: [], state: snapshot() })
        return
      }
      const list = onebot.cache.get(groupId) ?? []
      json(res, 200, {
        ok: true,
        groupId,
        messages: list.slice(-40).reverse().map((item) => ({
          messageId: item.messageId, userId: item.userId, nickname: item.nickname,
          text: item.rawMessage.slice(0, 120), at: new Date(item.time * 1000).toISOString(),
        })),
        state: snapshot(),
      })
      return
    }

    // ── 面板审批入群申请 ─────────────────────────────────────────────────
    if (url.pathname === '/api/join-approve') {
      const action = String(body.action ?? '')
      const accountId = String(body.accountId ?? '')
      const bot = bots.get(accountId)
      if (bot === null) throw new Error('找不到这个机器人账号')
      const memberOpenid = String(body.memberOpenid ?? '').trim()
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      const joinRequestId = String(body.joinRequestId ?? '').trim()
      if (memberOpenid.length === 0 || groupOpenid.length === 0) throw new Error('缺少申请人或群')
      const approve = action === 'approve'
      await bot.approveJoinRequest(groupOpenid, memberOpenid, joinRequestId, approve)
      state.pendingJoins = (state.pendingJoins ?? []).filter((item) => item.id !== String(body.id ?? ''))
      state.history.push({
        at: new Date().toISOString(), accountId, accountName: bot.name, groupOpenid, memberOpenid,
        username: String(body.username ?? ''), action: approve ? 'approved' : 'declined',
        reason: '面板审批',
      })
      if (state.history.length > 300) state.history = state.history.slice(-300)
      state.stats[approve ? 'approved' : 'declined'] += 1
      logEntry({ accountId, accountName: bot.name, groupOpenid, text: `面板${approve ? '同意' : '拒绝'} ${memberOpenid}`, level: 'info', kind: 'join-approval' })
      persistNow()
      broadcast()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    // ── 问答触发方式 ─────────────────────────────────────────────────────
    if (url.pathname === '/api/qa-trigger') {
      const mode = String(body.mode ?? '')
      if (!['keyword', 'at', 'both'].includes(mode)) throw new Error('触发方式只能是 keyword / at / both')
      saveConfigPatch({ qaTriggerMode: mode })
      json(res, 200, { ok: true, mode, state: snapshot() })
      return
    }

    // ── 屏蔽成员 / 屏蔽 @ ────────────────────────────────────────────────
    if (url.pathname === '/api/blocklist') {
      const action = String(body.action ?? 'list')
      if (state.blockedMembers === null || typeof state.blockedMembers !== 'object') state.blockedMembers = {}
      if (state.blockedMentions === null || typeof state.blockedMentions !== 'object') state.blockedMentions = {}
      if (action === 'add-member' || action === 'remove-member') {
        const key = `${String(body.accountId ?? '')}:${String(body.groupOpenid ?? '')}`
        const openid = String(body.memberOpenid ?? '').trim()
        if (openid.length === 0) throw new Error('缺少成员 openid')
        const list = new Set(state.blockedMembers[key] ?? [])
        if (action === 'add-member') list.add(openid)
        else list.delete(openid)
        state.blockedMembers[key] = [...list]
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (action === 'add-mention' || action === 'remove-mention') {
        const key = `${String(body.accountId ?? '')}:${String(body.groupOpenid ?? '')}`
        const openid = String(body.memberOpenid ?? '').trim()
        if (openid.length === 0) throw new Error('缺少成员 openid')
        const list = new Set(state.blockedMentions[key] ?? [])
        if (action === 'add-mention') list.add(openid)
        else list.delete(openid)
        state.blockedMentions[key] = [...list]
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, blockedMembers: state.blockedMembers, blockedMentions: state.blockedMentions, state: snapshot() })
      return
    }

    // ── 代管 ─────────────────────────────────────────────────────────────
    if (url.pathname === '/api/managers') {
      const action = String(body.action ?? 'list')
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      if (!Array.isArray(state.groupManagers)) state.groupManagers = []
      if (action === 'add') {
        const memberOpenid = String(body.memberOpenid ?? '').trim()
        if (memberOpenid.length === 0) throw new Error('缺少成员 openid')
        if (!state.groupManagers.some((m) => m.accountId === accountId && m.groupOpenid === groupOpenid && m.memberOpenid === memberOpenid)) {
          state.groupManagers.push({
            accountId, groupOpenid, memberOpenid,
            name: String(body.name ?? '').slice(0, 40),
            at: new Date().toISOString(),
          })
        }
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (action === 'remove') {
        const memberOpenid = String(body.memberOpenid ?? '').trim()
        state.groupManagers = state.groupManagers.filter((m) => !(m.accountId === accountId && m.groupOpenid === groupOpenid && m.memberOpenid === memberOpenid))
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, managers: state.groupManagers, state: snapshot() })
      return
    }

    // ── 群板块（一次发多个群） ───────────────────────────────────────────
    if (url.pathname === '/api/boards') {
      const action = String(body.action ?? 'list')
      if (!Array.isArray(state.boards)) state.boards = []
      if (action === 'add') {
        const name = String(body.name ?? '').trim().slice(0, 40)
        const targets = Array.isArray(body.targets) ? body.targets.slice(0, 10) : []
        if (name.length === 0) throw new Error('板块名称不能为空')
        if (targets.length === 0) throw new Error('至少要选一个群')
        state.boards.push({ id: `board-${Date.now().toString(36)}`, name, targets, at: new Date().toISOString() })
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (action === 'remove') {
        state.boards = state.boards.filter((b) => b.id !== String(body.id ?? ''))
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (action === 'send') {
        const board = state.boards.find((b) => b.id === String(body.id ?? ''))
        if (board === undefined) throw new Error('板块不存在')
        const text = String(body.text ?? '').trim()
        if (text.length === 0) throw new Error('内容不能为空')
        const results = []
        for (const target of board.targets) {
          const bot = bots.get(target.accountId)
          if (bot === null) { results.push({ ok: false, error: '账号不存在' }); continue }
          try {
            await bot.sendGroupText(target.groupOpenid, text)
            results.push({ ok: true, groupOpenid: target.groupOpenid })
          } catch (error) {
            results.push({ ok: false, groupOpenid: target.groupOpenid, error: error instanceof Error ? error.message : String(error) })
          }
        }
        json(res, 200, { ok: true, results, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, boards: state.boards, state: snapshot() })
      return
    }

    // ── 群信息 ───────────────────────────────────────────────────────────
    if (url.pathname === '/api/group-info') {
      const text = await groupInfoText(String(body.accountId ?? ''), String(body.groupOpenid ?? '').trim())
      json(res, 200, { ok: true, text, state: snapshot() })
      return
    }

    // ── 群权限自检 ───────────────────────────────────────────────────────
    if (url.pathname === '/api/permission-check') {
      const result = await checkGroupPermissions(String(body.accountId ?? ''), String(body.groupOpenid ?? '').trim())
      json(res, 200, { ok: true, result, state: snapshot() })
      return
    }

    // ── 沉默成员清理：立即执行 / 保存设置 ────────────────────────────────
    if (url.pathname === '/api/cleanup') {
      const action = String(body.action ?? 'save')
      if (action === 'run') {
        const result = await runInactiveCleanup()
        json(res, 200, { ok: true, result, state: snapshot() })
        return
      }
      const patch = {}
      if (body.enabled !== undefined) patch.inactiveCleanupEnabled = body.enabled === true
      if (body.days !== undefined) patch.inactiveCleanupDays = Math.max(1, Math.min(3650, Number(body.days) || 30))
      if (body.maxLevel !== undefined) patch.inactiveCleanupMaxLevel = Math.max(0, Math.min(100, Number(body.maxLevel) || 1))
      if (typeof body.time === 'string' && /^\d{2}:\d{2}$/.test(body.time)) patch.inactiveCleanupTime = body.time
      if (Object.keys(patch).length > 0) saveConfigPatch(patch)
      json(res, 200, { ok: true, cleanup: {
        enabled: getConfig().inactiveCleanupEnabled === true,
        days: getConfig().inactiveCleanupDays,
        maxLevel: getConfig().inactiveCleanupMaxLevel,
        time: getConfig().inactiveCleanupTime,
        last: state.lastCleanup ?? null,
      }, state: snapshot() })
      return
    }

    // ── AI 设置 ──────────────────────────────────────────────────────────
    if (url.pathname === '/api/ai') {
      const patch = {}
      if (typeof body.provider === 'string') patch.aiProvider = body.provider.trim()
      if (typeof body.baseUrl === 'string') patch.aiBaseUrl = body.baseUrl.trim()
      if (typeof body.model === 'string') patch.aiModel = body.model.trim()
      if (typeof body.apiKey === 'string' && body.apiKey.length > 0) patch.aiApiKey = body.apiKey.trim()
      if (body.clearApiKey === true) patch.aiApiKey = ''
      if (typeof body.persona === 'string') patch.aiPersona = body.persona.slice(0, 2000)
      if (typeof body.privateChatEnabled === 'boolean') patch.privateChatEnabled = body.privateChatEnabled
      if (Object.keys(patch).length > 0) saveConfigPatch(patch)
      const config = getConfig()
      json(res, 200, { ok: true, ai: {
        provider: config.aiProvider,
        baseUrl: config.aiBaseUrl,
        model: config.aiModel,
        hasApiKey: String(config.aiApiKey ?? '').length > 0,
        persona: config.aiPersona,
        privateChatEnabled: config.privateChatEnabled !== false,
      }, state: snapshot() })
      return
    }

    // ── 自主发言设置 ─────────────────────────────────────────────────────
    if (url.pathname === '/api/auto-talk') {
      const patch = {}
      if (body.intervalMinutes !== undefined) patch.autoIntervalMinutes = Math.max(5, Math.min(1440, Number(body.intervalMinutes) || 120))
      if (typeof body.topics === 'string') patch.autoTopics = body.topics.slice(0, 2000)
      if (body.quietHoursEnabled !== undefined) patch.quietHoursEnabled = body.quietHoursEnabled === true
      if (typeof body.quietStart === 'string') patch.quietHoursStart = body.quietHoursStart
      if (typeof body.quietEnd === 'string') patch.quietHoursEnd = body.quietHoursEnd
      if (body.dailyLimit !== undefined) patch.dailyLimit = Math.max(0, Math.min(1000, Number(body.dailyLimit) || 0))
      if (Object.keys(patch).length > 0) saveConfigPatch(patch)
      if (body.runNow === true) {
        const result = await runAutoTalk()
        json(res, 200, { ok: true, result, state: snapshot() })
        return
      }
      const config = getConfig()
      json(res, 200, { ok: true, autoTalk: {
        intervalMinutes: config.autoIntervalMinutes,
        topics: config.autoTopics,
        quietHoursEnabled: config.quietHoursEnabled === true,
        quietStart: config.quietHoursStart,
        quietEnd: config.quietHoursEnd,
        dailyLimit: config.dailyLimit,
        lastAt: state.lastAutoTalkAt ?? 0,
        quietNow: isQuietHours(),
      }, state: snapshot() })
      return
    }

    // ── 公网地址 ─────────────────────────────────────────────────────────
    if (url.pathname === '/api/public-url') {
      if (typeof body.url === 'string') saveConfigPatch({ publicBaseUrl: body.url.trim().slice(0, 200) })
      if (body.funnelPort !== undefined) saveConfigPatch({ funnelPort: Math.max(1, Math.min(65535, Number(body.funnelPort) || 443)) })
      if (typeof body.funnelPath === 'string') saveConfigPatch({ funnelPath: body.funnelPath.trim().slice(0, 80) })
      if (body.repair === true) await ensureFunnel(getConfig().port)
      json(res, 200, {
        ok: true,
        publicBaseUrl: String(getConfig().publicBaseUrl ?? ''),
        funnelPort: Math.max(1, Number(getConfig().funnelPort) || 443),
        funnelPath: '/' + String(getConfig().funnelPath ?? '/qqbot').replace(/^\/+|\/+$/g, ''),
        funnelOk: FUNNEL_CHECK_FLAG.lastError.length === 0,
        funnelError: FUNNEL_CHECK_FLAG.lastError,
        state: snapshot(),
      })
      return
    }

    // ── 群功能绑定（账号维度隔离的违禁词） ───────────────────────────────
    if (url.pathname === '/api/moderation-scope') {
      if (Array.isArray(body.groups)) {
        state.moderation = { ...state.moderation, groups: body.groups.map((item) => String(item ?? '')).filter(Boolean).slice(0, 100) }
        applyModerationFeatureScope()
        persistNow()
      }
      json(res, 200, { ok: true, groups: state.moderation?.groups ?? [], state: snapshot() })
      return
    }

    // ── 违规次数清零 ─────────────────────────────────────────────────────
    if (url.pathname === '/api/moderation-reset') {
      if (typeof body.key === 'string' && body.key.length > 0) delete state.moderationStrikes[body.key]
      else state.moderationStrikes = {}
      persistNow()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    // ── 功能完整性自检 ───────────────────────────────────────────────────
    if (url.pathname === '/api/selfcheck') {
      json(res, 200, { ok: true, result: await selfCheck(), state: snapshot() })
      return
    }

    // ── OneBot 自动适配（掉线检测 + 自动重启） ─────────────────────────────
    if (url.pathname === '/api/onebot') {
      const action = String(body.action ?? 'status')
      if (action === 'save') {
        const patch = {}
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
        if (['llbot', 'napcat', 'custom'].includes(String(body.kind ?? ''))) patch.kind = String(body.kind)
        if (body.wsPort !== undefined) patch.wsPort = Math.max(1, Math.min(65535, Number(body.wsPort) || 3002))
        if (typeof body.webuiUrl === 'string') patch.webuiUrl = body.webuiUrl.trim().slice(0, 200)
        if (body.checkIntervalSec !== undefined) patch.checkIntervalSec = Math.max(15, Math.min(3600, Number(body.checkIntervalSec) || 60))
        if (Object.keys(patch).length > 0) saveConfigPatch({ onebot: { ...getConfig().onebot, ...patch } })
        onebot.start()
        // 保存后立刻检测一次，让面板马上看到最新状态
        await onebot.tick()
        json(res, 200, { ok: true, onebot: onebot.snapshot(), state: snapshot() })
        return
      }
      if (action === 'check') {
        const result = await onebot.healthCheck()
        // 顺便向 OneBot 要一次它自己的状态（online/good/收发统计），面板显示真实状态
        if (onebot.snapshot().channelConnected === true) await onebot.refreshStatus().catch(() => {})
        json(res, 200, { ok: true, onebot: onebot.snapshot(), state: snapshot() })
        return
      }
      if (action === 'restart') {
        const result = await onebot.restart(true)
        json(res, 200, { ok: true, onebot: result, state: snapshot() })
        return
      }
      json(res, 200, { ok: true, onebot: onebot.snapshot(), state: snapshot() })
      return
    }

    if (url.pathname === '/api/account') {
      const action = String(body.action ?? '')
      const accountId = String(body.accountId ?? '')
      if (action === 'start') {
        const result = await startAccount(accountId)
        json(res, 200, { ok: true, account: result, state: snapshot() })
        return
      }
      if (action === 'stop') {
        const result = stopAccount(accountId)
        json(res, 200, { ok: true, account: result, state: snapshot() })
        return
      }
      throw new Error('未知操作')
    }

    if (url.pathname === '/api/config') {
      const patch = {}
      if (typeof body.name === 'string' && typeof body.accountId === 'string') {
        const config = getConfig()
        const accounts = config.accounts.map((item) => (item.id === body.accountId
          ? { ...item, name: body.name.trim().slice(0, 40) || item.name }
          : item))
        patch.accounts = accounts
      }
      if (body.texts !== undefined && typeof body.texts === 'object') {
        if (typeof body.texts.needUsername === 'string') patch.textNeedUsername = body.texts.needUsername.slice(0, 500)
        if (typeof body.texts.userMissing === 'string') patch.textUserMissing = body.texts.userMissing.slice(0, 500)
        if (typeof body.texts.needStar === 'string') patch.textNeedStar = body.texts.needStar.slice(0, 500)
      }
      if (typeof body.githubToken === 'string') patch.githubToken = body.githubToken.trim()
      if (body.clearGithubToken === true) patch.githubToken = ''
      if (typeof body.autoRegisterGroups === 'boolean') patch.autoRegisterGroups = body.autoRegisterGroups
      if (Object.keys(patch).length > 0) saveConfigPatch(patch)
      auditor.github.clearCache()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/account-credentials') {
      // 保存账号凭据：改了就重建实例并按启用状态重连
      const accountId = String(body.accountId ?? '')
      const config = getConfig()
      const target = config.accounts.find((item) => item.id === accountId)
      if (target === undefined) throw new Error('账号不存在')
      const accounts = config.accounts.map((item) => (item.id === accountId
        ? {
          ...item,
          appId: String(body.appId ?? item.appId).trim(),
          appSecret: typeof body.appSecret === 'string' && body.appSecret.length > 0 ? body.appSecret.trim() : item.appSecret,
          enabled: body.enabled === undefined ? item.enabled : body.enabled === true,
        }
        : item))
      saveConfigPatch({ accounts })
      const bot = bots.get(accountId)
      if (bot !== null) bot.stop()
      bots.delete(accountId)
      createBots()
      const saved = getConfig().accounts.find((item) => item.id === accountId)
      if (saved !== undefined && saved.enabled === true && saved.appId.length > 0 && saved.appSecret.length > 0) {
        try {
          await startAccount(accountId)
        } catch (error) {
          logger.warn(`账号 ${accountId} 自动连接失败：${error instanceof Error ? error.message : String(error)}`)
        }
      }
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/group') {
      const accountId = String(body.accountId ?? '')
      const groupOpenid = String(body.groupOpenid ?? '').trim()
      if (accountId.length === 0) throw new Error('缺少账号')
      // ── 分群网页：生成链接 / 改权限 ──────────────────────────────────
      if (body.action === 'page-permissions') {
        const group = findGroup(state, accountId, groupOpenid)
        if (group === null) throw new Error('这个群还没登记')
        const perm = body.permissions !== null && typeof body.permissions === 'object' ? body.permissions : {}
        group.pagePermissions = {
          say: perm.say === true,
          joinApprove: perm.joinApprove === true,
          settings: perm.settings === true,
        }
        if (typeof body.expiresAt === 'string') group.pageExpiresAt = body.expiresAt
        if (body.rotateToken === true) group.pageToken = newToken()
        group.updatedAt = new Date().toISOString()
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (body.action === 'add') {
        if (!/^[A-Za-z0-9_-]{6,}$/.test(groupOpenid)) throw new Error('group_openid 不合法')
        if (findGroup(state, accountId, groupOpenid) !== null) throw new Error('这个群已经登记过了')
        state.groups.push({
          id: `grp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          accountId,
          groupOpenid,
          name: String(body.name ?? '').slice(0, 60),
          starEnabled: body.starEnabled === true,
          repoUrl: String(body.repoUrl ?? '').slice(0, 200),
          pageToken: newToken(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        })
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      const group = findGroup(state, accountId, groupOpenid)
      if (group === null) throw new Error('这个群还没登记')
      if (body.action === 'save') {
        if (body.starEnabled === true && parseRepo(body.repoUrl) === null) {
          throw new Error('要开启审核就必须填一个合法的 GitHub 项目链接，例如 https://github.com/owner/repo')
        }
        if (body.starEnabled === true && !String(body.repoUrl ?? '').trim().length) {
          throw new Error('要开启审核就必须填项目链接')
        }
        group.starEnabled = body.starEnabled === true
        if (typeof body.repoUrl === 'string') group.repoUrl = body.repoUrl.trim().slice(0, 200)
        if (typeof body.name === 'string') group.name = body.name.trim().slice(0, 60)
        group.updatedAt = new Date().toISOString()
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      if (body.action === 'remove') {
        state.groups = state.groups.filter((item) => !(item.accountId === accountId && item.groupOpenid === groupOpenid))
        persistNow()
        json(res, 200, { ok: true, state: snapshot() })
        return
      }
      throw new Error('未知操作')
    }

    if (url.pathname === '/api/test') {
      const username = String(body.username ?? '').trim()
      const repoUrl = String(body.repoUrl ?? '').trim()
      if (username.length === 0) throw new Error('填一个 GitHub username 来测试')
      const parsed = parseRepo(repoUrl)
      if (parsed === null) throw new Error('项目链接格式不对，例如 https://github.com/owner/repo')
      const result = await auditor.test(username, repoUrl)
      json(res, 200, { ok: true, result })
      return
    }

    if (url.pathname === '/api/preview') {
      // 预览提示文案（不发送）
      const config = getConfig()
      const vars = { user: String(body.username ?? 'octocat'), repo: String(body.repoUrl ?? 'https://github.com/owner/repo'), group: String(body.group ?? '示例群'), account: String(body.account ?? '机器人') }
      json(res, 200, {
        ok: true,
        preview: {
          needUsername: renderTemplate(config.textNeedUsername, vars),
          userMissing: renderTemplate(config.textUserMissing, vars),
          needStar: renderTemplate(config.textNeedStar, vars),
        },
      })
      return
    }

    if (url.pathname === '/api/clear-log') {
      state.log = []
      persistNow()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/clear-history') {
      state.history = []
      persistNow()
      json(res, 200, { ok: true, state: snapshot() })
      return
    }

    if (url.pathname === '/api/rotate-token') {
      const token = newToken()
      saveConfigPatch({ panelToken: token })
      json(res, 200, { ok: true, token })
      return
    }

    json(res, 404, { ok: false, error: 'not found' })
  } catch (error) {
    json(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})

function loginPage(supplied) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ Star Bot</title>
<style>
:root{color-scheme:light dark;--bg:#f4f6fb;--card:#fff;--text:#18202b;--muted:#6b7787;--line:#e4e8f0;--accent:#3b6ef6}
@media(prefers-color-scheme:dark){:root{--bg:#12161d;--card:#1c222b;--text:#eef2f7;--muted:#9aa7b6;--line:#2b3441}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:24px;max-width:420px;width:100%}
h1{font-size:18px;margin:0 0 6px}p{color:var(--muted);font-size:13px;margin:0 0 16px}
input{width:100%;padding:10px;border:1px solid var(--line);border-radius:9px;background:transparent;color:inherit;font:inherit;margin-bottom:10px}
button{width:100%;padding:10px;border:0;border-radius:9px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
.hint{font-size:12px;color:var(--muted);margin-top:10px}
</style></head><body>
<div class="card">
  <h1>QQ Star Bot 控制面板</h1>
  <p>粘贴面板 token 进入。token 在安装目录的 <code>config.json</code> 里，也可以用启动参数 <code>--token</code> 打印。</p>
  <input id="tk" placeholder="panel token" value="${String(supplied).replace(/[<>&"']/g, '')}">
  <button id="go">进入</button>
  <div class="hint" id="hint"></div>
</div>
<script>
document.getElementById('go').onclick = function () {
  var value = document.getElementById('tk').value.trim();
  if (!value) { document.getElementById('hint').textContent = '先填 token'; return; }
  location.href = location.pathname + '?token=' + encodeURIComponent(value);
};
</script></body></html>`
}

function panelHtml(token) {
  let template = ''
  try {
    template = readFileSync(join(APP_DIR, 'ui', 'panel.html'), 'utf8')
  } catch (error) {
    return `<!doctype html><meta charset="utf-8"><title>QQ Star Bot</title><body style="font:15px system-ui;padding:40px">面板文件缺失：${error instanceof Error ? error.message : String(error)}</body>`
  }
  return template.replace('__TOKEN__', token)
}

const requestedPort = Number(getConfig().port) || 8899
let actualPort = requestedPort

/**
 * 端口被占用时**等**，不换端口。
 *
 * 公网链接（Tailscale Funnel）固定指向这个端口：一旦漂移到 8900，公网地址就 502。
 * 重启时旧进程常常还没退干净，所以先探测端口，占着就等，可用再 listen。
 */
function probePort(port) {
  return new Promise((resolve) => {
    const socket = netConnect({ host: '127.0.0.1', port })
    let settled = false
    const finish = (inUse) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* ignore */ }
      resolve(inUse)
    }
    socket.setTimeout(600)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

async function startListening(port) {
  // 首次等待上限：短一点，失败了继续等（每轮重新计时），实在不行才报错
  const firstWaitMs = Math.max(2_000, Number(process.env.QQSTARBOT_PORT_WAIT_MS) || 20_000)
  let waited = 0
  let warned = false
  while (await probePort(port)) {
    if (waited >= firstWaitMs) {
      // 记一次警告，但**继续等**：旧进程迟早会退出，公网链接不能因为端口漂移而失效
      logger.error(`端口 ${port} 已被占用 ${Math.round(waited / 1000)} 秒，仍在等待（公网链接固定指向这个端口，不会换端口）`)
      waited = 0
    }
    if (!warned) {
      logger.warn(`端口 ${port} 暂时被占用（旧进程可能还没退出），等待中…`)
      warned = true
    }
    await new Promise((resolve) => setTimeout(resolve, 500))
    waited += 500
  }
  server.once('error', (error) => {
    logger.error(`HTTP 服务启动失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
  server.listen(port, '0.0.0.0', () => {
    actualPort = port
    logger.info(`QQ Star Bot ${VERSION} 已启动：http://127.0.0.1:${port}/?token=${getConfig().panelToken}`)
    // 启动时把 Tailscale Funnel 拉回指向本端口（重启后公网地址不变）
    void ensureFunnel(port)
    // 自动连已经配置好并且启用的账号
    const config = getConfig()
    for (const profile of config.accounts) {
      if (profile.enabled !== true) continue
      if (!profile.appId || !profile.appSecret) continue
      startAccount(profile.id).catch((error) => {
        logger.warn(`账号 ${profile.name} 启动连接失败：${error instanceof Error ? error.message : String(error)}`)
      })
    }
  })
}

void startListening(requestedPort)

// ── Tailscale Funnel：保证公网地址始终指向本端口 ──────────────────────
/**
 * 公网链接要是固定的，所以每次启动都检查一遍：
 *   1. tailscale 在不在
 *   2. funnel 有没有指向「本端口」
 *   3. 没有就补上（固定标准 443 + /qqbot，避免中继拦截非标准端口）
 *
 * 这些操作都是幂等的；失败只记日志，不影响本机使用。
 */
const FUNNEL_CHECK_FLAG = { done: false, lastError: '', publicUrl: '' }

function findTailscaleExe() {
  const candidates = [
    'C:/Program Files/Tailscale/tailscale.exe',
    'C:/Program Files (x86)/Tailscale/tailscale.exe',
  ]
  for (const path of candidates) {
    try { if (existsSync(path)) return path } catch { /* ignore */ }
  }
  return ''
}

async function ensureFunnel(port) {
  const config = getConfig()
  if (config.funnelAutoRepair === false) return
  if (process.env.QQSTARBOT_NO_FUNNEL === '1') {
    FUNNEL_CHECK_FLAG.lastError = ''
    return
  }
  const exe = findTailscaleExe()
  if (exe.length === 0) {
    FUNNEL_CHECK_FLAG.lastError = '没找到 Tailscale（公网地址不可用，本机仍可正常使用）'
    return
  }
  const funnelPort = Math.max(1, Number(config.funnelPort) || 443)
  const funnelPath = ('/' + String(config.funnelPath ?? '/qqbot').replace(/^\/+|\/+$/g, '')).replace(/^\/+/, '/')
  try {
    const raw = await runCommand(exe, ['funnel', 'status', '--json'])
    const status = JSON.parse(raw)
    const vhost = Object.keys(status?.Web ?? {}).find((key) => key.endsWith(`:${funnelPort}`))
    const handlers = vhost ? status.Web[vhost]?.Handlers ?? {} : {}
    const handler = handlers[funnelPath] ?? handlers[`${funnelPath}/`]
    const currentProxy = String(handler?.Proxy ?? '')
    const wantProxy = `http://127.0.0.1:${port}`
    const pathOk = handlers['/'] !== undefined || funnelPath === '/'
    const proxyOk = /^https?:\/\//.test(currentProxy) && new URL(currentProxy).port === String(port)
    if (pathOk && proxyOk) {
      FUNNEL_CHECK_FLAG.done = true
      FUNNEL_CHECK_FLAG.lastError = ''
      logger.info(`公网地址正常：funnel ${funnelPort}${funnelPath} → ${wantProxy}`)
      return
    }
    // 只加 /qqbot 这一条，根路径保持原样；用 CLI 设置单条路径最稳
    logger.info(`修正公网地址：funnel ${funnelPort}${funnelPath} → ${wantProxy}`)
    await runCommand(exe, ['funnel', '--bg', `--https=${funnelPort}`, `--set-path=${funnelPath}`, wantProxy])
    FUNNEL_CHECK_FLAG.done = true
    FUNNEL_CHECK_FLAG.lastError = ''
  } catch (error) {
    FUNNEL_CHECK_FLAG.lastError = error instanceof Error ? error.message : String(error)
    logger.warn(`公网地址检查失败：${FUNNEL_CHECK_FLAG.lastError}`)
  }
}

/** 跑一个命令并返回 stdout（超时就抛错）。 */
function runCommand(exe, args, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exe, args, { windowsHide: true })
    } catch (error) {
      reject(error)
      return
    }
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      reject(new Error(`${args.join(' ')} 超时`))
    }, timeoutMs)
    child.stdout?.on('data', (chunk) => { out += chunk.toString() })
    child.stderr?.on('data', (chunk) => { err += chunk.toString() })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(out)
      else reject(new Error(err.trim() || out.trim() || `退出码 ${code}`))
    })
  })
}

process.on('SIGINT', () => {
  for (const bot of bots.values()) bot.stop()
  persistNow()
  process.exit(0)
})
process.on('SIGTERM', () => {
  for (const bot of bots.values()) bot.stop()
  persistNow()
  process.exit(0)
})

export { server, snapshot, extractUsername, loadConfig }
