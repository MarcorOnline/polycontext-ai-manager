// Genera le icone PNG (app e tray) senza dipendenze: tre cerchi sovrapposti, uno per strumento.
import { writeFileSync, mkdirSync } from 'node:fs'
import { deflateSync } from 'node:zlib'

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (buf) => {
  let c = 0xffffffff
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const td = Buffer.concat([Buffer.from(type), data])
  const c = Buffer.alloc(4); c.writeUInt32BE(crc(td))
  return Buffer.concat([len, td, c])
}

function png(size) {
  const circles = [
    { x: 0.5, y: 0.36, c: [217, 119, 87] },  // Claude
    { x: 0.36, y: 0.62, c: [76, 110, 245] },  // Codex
    { x: 0.64, y: 0.62, c: [32, 178, 140] }   // Orca
  ]
  const r = 0.27, ss = 4
  const raw = Buffer.alloc(size * (size * 4 + 1))
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0
    for (let x = 0; x < size; x++) {
      let acc = [0, 0, 0, 0]
      for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) {
        const px = (x + (sx + 0.5) / ss) / size, py = (y + (sy + 0.5) / ss) / size
        let col = null, n = 0, sum = [0, 0, 0]
        for (const ci of circles) if ((px - ci.x) ** 2 + (py - ci.y) ** 2 <= r * r) { n++; sum = sum.map((v, i) => v + ci.c[i]) }
        if (n) {
          col = sum.map((v) => v / n)
          if (n > 1) col = col.map((v) => Math.min(255, v * 0.8 + 40))
          acc = [acc[0] + col[0], acc[1] + col[1], acc[2] + col[2], acc[3] + 255]
        }
      }
      const k = ss * ss, a = acc[3] / k
      const o = y * (size * 4 + 1) + 1 + x * 4
      raw[o] = a ? acc[0] / (acc[3] / 255) : 0
      raw[o + 1] = a ? acc[1] / (acc[3] / 255) : 0
      raw[o + 2] = a ? acc[2] / (acc[3] / 255) : 0
      raw[o + 3] = a
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

mkdirSync('resources', { recursive: true })
writeFileSync('resources/icon.png', png(512))
writeFileSync('resources/tray.png', png(32))
writeFileSync('resources/tray@2x.png', png(64))
console.log('icone generate in resources/')
