import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const mod = require('./updateManifest.cjs')

export const {
  UPDATE_SIGNATURE_TAG,
  PLATFORMS_SIGNATURE_TAG,
  PRODUCTION_UPDATE_ED25519_PUBKEY_HEX,
  POLARIS_BUNDLE_ID,
  POLARIS_TEAM_ID,
  isValidVersion,
  compareVersions,
  isValidSha256Hex,
  isSafeHttpsUrl,
  canonicalUpdateString,
  deriveEd25519PublicKeyHex,
  buildPublicKeyFromHex,
  validateUpdatePayload,
  signUpdateManifest,
  verifyUpdateManifest,
  validatePlatforms,
  canonicalPlatformsString,
  selectPlatformAsset,
  canonicalVerifiedManifest,
} = mod
