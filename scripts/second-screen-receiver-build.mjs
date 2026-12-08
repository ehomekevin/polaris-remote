import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

/** Node/LocalLanHost serve this static page verbatim. Workers embed the same page at build time. */
export function configureReceiverHtml(html, flag) {
  const marker = /const cloudSecondScreenEnabled = (?:false|true); \/\/ VITE_CLOUD_SECOND_SCREEN/
  if (!marker.test(html)) throw new Error('Missing second-screen receiver feature marker')
  return html.replace(marker, `const cloudSecondScreenEnabled = ${flag === 'true'}; // VITE_CLOUD_SECOND_SCREEN`)
}

export function receiverFeaturePlugin() {
  return {
    name: 'second-screen-receiver-feature',
    configResolved({ root, env }) {
      const page = path.join(root, 'server/secondScreenClient.html')
      const html = fs.readFileSync(page, 'utf8')
      const configured = configureReceiverHtml(html, env.VITE_CLOUD_SECOND_SCREEN)
      if (configured !== html) fs.writeFileSync(page, configured)
      const sync = path.join(root, 'deploy/cloudflare-edge/scripts/sync-second-screen.mjs')
      execFileSync(process.execPath, [sync], {
        env: { ...process.env, VITE_CLOUD_SECOND_SCREEN: env.VITE_CLOUD_SECOND_SCREEN ?? 'false' },
        stdio: 'pipe',
      })
      const worker = fs.readFileSync(path.join(root, 'deploy/cloudflare-edge/src/secondScreenHtml.ts'), 'utf8')
      if (!worker.includes('export const SECOND_SCREEN_HTML: string = ' + JSON.stringify(configured) + '\n')) {
        throw new Error('Worker receiver does not match the current build')
      }
    },
  }
}
