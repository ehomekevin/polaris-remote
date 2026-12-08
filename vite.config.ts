import { receiverFeaturePlugin } from './scripts/second-screen-receiver-build.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const commercialCapsulePath = path.resolve(__dirname, 'private/commercial/AccountCapsule.tsx')
const communityCapsulePath = path.resolve(__dirname, 'src/components/layout/CommunityEditionBadge.tsx')

function resolveUseCommercialCapsule() {
  const requestedEdition = String(process.env.POLARIS_EDITION || '')
    .trim()
    .toLowerCase()

  if (!['', 'auto', 'community', 'commercial'].includes(requestedEdition)) {
    throw new Error(`Invalid POLARIS_EDITION: ${requestedEdition} (expected community|commercial|auto)`)
  }
  if (requestedEdition === 'community') {
    return false
  }
  if (requestedEdition === 'commercial') {
    if (!fs.existsSync(commercialCapsulePath)) {
      throw new Error(`POLARIS_EDITION=commercial requires ${commercialCapsulePath}`)
    }
    return true
  }
  return fs.existsSync(commercialCapsulePath)
}

const useCommercialCapsule = resolveUseCommercialCapsule()

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), receiverFeaturePlugin()],
  resolve: {
    alias: {
      '@commercial/account-capsule': useCommercialCapsule
        ? commercialCapsulePath
        : communityCapsulePath,
    },
  },
  server: {
    watch: {
      ignored: ['**/aoci*.txt', '**/.aoci/**'],
    },
  },
})
