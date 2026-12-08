import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { computeCaKid } from '../../shared/accountDeviceCert.mjs'

/**
 * The server's device-CA key (networking.md D2, P6): an Ed25519 key that signs account device certificates.
 * Kept apart from the HMAC account-token secret. Taken from POLARIS_DEVICE_CA_KEY (PKCS#8 PEM) when set, otherwise
 * generated once into <dataDir>/device-ca-key.pem with mode 0600. It never signs anything but device certificates.
 */
export function loadOrCreateDeviceCaKey({ dataDir }) {
  let privateKeyPem = String(process.env.POLARIS_DEVICE_CA_KEY || '').trim()
  if (!privateKeyPem) {
    const keyPath = path.join(dataDir, 'device-ca-key.pem')
    if (fs.existsSync(keyPath)) {
      privateKeyPem = fs.readFileSync(keyPath, 'utf8').trim()
    } else {
      const { privateKey } = crypto.generateKeyPairSync('ed25519')
      privateKeyPem = String(privateKey.export({ type: 'pkcs8', format: 'pem' })).trim()
      fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(keyPath, `${privateKeyPem}\n`, { encoding: 'utf8', mode: 0o600 })
    }
  }
  const keyObj = crypto.createPrivateKey(privateKeyPem)
  if (keyObj.asymmetricKeyType !== 'ed25519') throw new Error('POLARIS_DEVICE_CA_KEY must be an Ed25519 private key')
  const spki = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'der' })
  const publicKeyHex = spki.subarray(spki.length - 32).toString('hex')
  return { privateKeyPem, publicKeyHex, kid: computeCaKid(publicKeyHex), alg: 'ed25519' }
}
