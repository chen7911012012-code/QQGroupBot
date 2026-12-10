/**
 * 入群验证码图片：纯 Node 生成 PNG，不依赖 canvas / 第三方库。
 *
 * 做法：画一张带干扰线和噪点的位图，6 位数字用简单的 5x7 点阵放大绘制，
 * 每个数字随机偏移/变色，人眼能认、OCR 稍难。最后按 PNG 规范打包（zlib deflate）。
 */

import { deflateSync } from 'node:zlib'

/** 5x7 数字点阵。 */
const DIGITS = {
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11111', '00010', '00100', '00010', '00001', '10001', '01110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i]
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const body = Buffer.concat([typeBuf, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

/** 生成验证码（6 位数字）。 */
export function createCode(length = 6) {
  let code = ''
  for (let i = 0; i < length; i += 1) code += String(Math.floor(Math.random() * 10))
  return code
}

/**
 * 渲染验证码 PNG。
 * @param {string} code 数字串
 * @returns {Buffer} PNG 字节
 */
export function renderCodeImage(code) {
  const digits = String(code).replace(/\D/g, '')
  const scale = 6
  const digitWidth = 5 * scale
  const gap = 8
  const width = Math.max(160, digits.length * (digitWidth + gap) + 24)
  const height = 64
  const pixels = Buffer.alloc(width * height * 3)

  // 背景：淡色渐变 + 噪点
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const base = 235 + Math.floor((y / height) * 12)
      const noise = Math.floor(Math.random() * 14)
      const offset = (y * width + x) * 3
      pixels[offset] = Math.min(255, base + noise)
      pixels[offset + 1] = Math.min(255, base - 4 + noise)
      pixels[offset + 2] = Math.min(255, base + 6 + noise)
    }
  }

  const setPixel = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    const offset = (y * width + x) * 3
    pixels[offset] = r
    pixels[offset + 1] = g
    pixels[offset + 2] = b
  }

  // 干扰线
  const lineCount = 4
  for (let i = 0; i < lineCount; i += 1) {
    const color = [80 + Math.random() * 100, 80 + Math.random() * 100, 80 + Math.random() * 100]
    let y = Math.random() * height
    const slope = (Math.random() - 0.5) * 1.6
    for (let x = 0; x < width; x += 1) {
      y += slope + (Math.random() - 0.5) * 0.8
      setPixel(Math.round(x), Math.round(y), color[0], color[1], color[2])
      setPixel(Math.round(x), Math.round(y) + 1, color[0] * 0.7, color[1] * 0.7, color[2] * 0.7)
    }
  }

  // 数字
  let cursorX = 12
  for (let index = 0; index < digits.length; index += 1) {
    const pattern = DIGITS[digits[index]]
    const color = [30 + Math.random() * 80, 30 + Math.random() * 80, 90 + Math.random() * 90]
    const jitterY = Math.round((Math.random() - 0.5) * 10)
    for (let row = 0; row < pattern.length; row += 1) {
      for (let col = 0; col < pattern[row].length; col += 1) {
        if (pattern[row][col] !== '1') continue
        for (let dy = 0; dy < scale; dy += 1) {
          for (let dx = 0; dx < scale; dx += 1) {
            setPixel(
              cursorX + col * scale + dx,
              16 + jitterY + row * scale + dy,
              color[0], color[1], color[2],
            )
          }
        }
      }
    }
    cursorX += digitWidth + gap
  }

  // 噪点
  for (let i = 0; i < 300; i += 1) {
    const x = Math.floor(Math.random() * width)
    const y = Math.floor(Math.random() * height)
    setPixel(x, y, 60 + Math.random() * 120, 60 + Math.random() * 120, 60 + Math.random() * 120)
  }

  // 打包 PNG：每行前面加 filter byte 0
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 3 + 1)] = 0
    pixels.copy(raw, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3)
  }
  const compressed = deflateSync(raw, { level: 9 })

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8    // bit depth
  ihdr[9] = 2    // color type: truecolor
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', compressed),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
