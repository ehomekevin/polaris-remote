#!/usr/bin/env node
// Builds build/icon.ico (16–256 px, PNG-compressed entries) from public/brand/polaris-icon.png. macOS only: it
// resizes with sips. Rerun after the brand icon changes and commit the result; Windows builds just read the .ico.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'public', 'brand', 'polaris-icon.png')
const OUT = path.join(ROOT, 'build', 'icon.ico')
const SIZES = [16, 24, 32, 48, 64, 128, 256]

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'polaris-ico-'))
try {
  const pngs = SIZES.map((size) => {
    const out = path.join(tmp, `${size}.png`)
    execFileSync('sips', ['-z', String(size), String(size), SRC, '--out', out], { stdio: 'ignore' })
    return fs.readFileSync(out)
  })
  // ICONDIR (6 bytes) + one 16-byte ICONDIRENTRY per image, then the PNG streams.
  const header = Buffer.alloc(6 + 16 * SIZES.length)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(SIZES.length, 4)
  let offset = header.length
  SIZES.forEach((size, i) => {
    const e = 6 + 16 * i
    header.writeUInt8(size >= 256 ? 0 : size, e)
    header.writeUInt8(size >= 256 ? 0 : size, e + 1)
    header.writeUInt8(0, e + 2)
    header.writeUInt8(0, e + 3)
    header.writeUInt16LE(1, e + 4)
    header.writeUInt16LE(32, e + 6)
    header.writeUInt32LE(pngs[i].length, e + 8)
    header.writeUInt32LE(offset, e + 12)
    offset += pngs[i].length
  })
  fs.mkdirSync(path.dirname(OUT), { recursive: true })
  fs.writeFileSync(OUT, Buffer.concat([header, ...pngs]))
  console.log(`${path.relative(ROOT, OUT)}: ${SIZES.join(', ')} px, ${(offset / 1024).toFixed(1)} KB`)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}
