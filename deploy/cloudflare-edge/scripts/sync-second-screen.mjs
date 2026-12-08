import { configureReceiverHtml } from '../../../scripts/second-screen-receiver-build.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const srcHtmlPath = path.resolve(__dirname, '../../../server/secondScreenClient.html')
const outTsPath = path.resolve(__dirname, '../src/secondScreenHtml.ts')

const html = configureReceiverHtml(fs.readFileSync(srcHtmlPath, 'utf8'), process.env.VITE_CLOUD_SECOND_SCREEN)
// P7: the page loads its trust script and the pure-JS crypto shim from the same origin.
const trustJs = fs.readFileSync(path.resolve(__dirname, '../../../server/secondScreenTrust.js'), 'utf8')
const softCryptoJs = fs.readFileSync(path.resolve(__dirname, '../../../server/secondScreenSubtleFallback.js'), 'utf8')
const banner = [
  '// Auto-generated from server/secondScreenClient.html, server/secondScreenTrust.js and',
  '// server/secondScreenSubtleFallback.js by scripts/sync-second-screen.mjs',
  '// Do not edit directly; run `npm run sync:html` to refresh.',
  '',
].join('\n')

fs.writeFileSync(
  outTsPath,
  `${banner}export const SECOND_SCREEN_HTML: string = ${JSON.stringify(html)}\n` +
    `export const SECOND_SCREEN_TRUST_JS: string = ${JSON.stringify(trustJs)}\n` +
    `export const SECOND_SCREEN_SOFT_CRYPTO_JS: string = ${JSON.stringify(softCryptoJs)}\n`,
  'utf8'
)
console.log(`Synced ${srcHtmlPath} (+ trust scripts) -> ${outTsPath} (${Buffer.byteLength(html, 'utf8')} bytes of HTML)`)
