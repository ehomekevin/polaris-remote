import dgram from 'node:dgram'
import os from 'node:os'
import { collectDirectConnectEndpoints } from '../../shared/directConnect.mjs'
import { hashAccountForDiscovery } from '../../runtime/subsystems/lanDiscovery.mjs'
import { buildDiscoveryBeacon } from '../../shared/discoveryBeacon.mjs'

/**
 * Starts the UDP LAN discovery beacon responding to `easyremote:discover` probes with live peer account info.
 */
export function startDiscoveryBeacon({
  port,
  discoveryPort,
  authToken = '',
  getLanIps,
  peersByClientId,
}) {
  try {
    const udpBeacon = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    udpBeacon.on('error', (err) => {
      console.warn(`[EasyRemote Discovery] UDP beacon disabled: ${err?.message || err}`)
      try {
        udpBeacon.close()
      } catch {
        // ignore close error
      }
    })
    udpBeacon.on('message', (buf, rinfo) => {
      let msg
      try {
        msg = JSON.parse(buf.toString('utf8'))
      } catch {
        return
      }
      if (msg?.type !== 'easyremote:discover') return
      const onlineAccounts = Array.from(
        new Set(
          Array.from(peersByClientId.values())
            .map((p) => String(p?.accountId || '').trim())
            .filter(Boolean)
        )
      )
      const reqAccount = String(msg.accountId || '').trim()
      const reqSalt = String(msg.accountSalt || '').slice(0, 64)
      const reqHash = String(msg.accountHash || '').toLowerCase()
      // Answer only the "same account?" question; never broadcast the list of online account IDs.
      const sameAccountMatch = Boolean(
        (reqAccount && onlineAccounts.includes(reqAccount)) ||
          (reqSalt && reqHash && onlineAccounts.some((acc) => hashAccountForDiscovery(reqSalt, acc) === reqHash))
      )
      const reply = Buffer.from(
        JSON.stringify(
          buildDiscoveryBeacon({
            hostname: os.hostname(),
            port,
            lanIps: getLanIps(),
            directEndpoints: collectDirectConnectEndpoints({ port, interfaces: os.networkInterfaces() }),
            clients: peersByClientId.size,
            sameAccountMatch,
            requiresAuth: Boolean(authToken),
            // The public/self-hosted server never queues token-less receivers for approval.
            capabilities: { secondScreenPairing: false },
            ts: msg.ts || Date.now(),
          })
        )
      )
      udpBeacon.send(reply, rinfo.port, rinfo.address)
    })
    udpBeacon.bind(discoveryPort, '0.0.0.0', () => {
      console.log(`[EasyRemote Discovery] UDP LAN beacon listening on 0.0.0.0:${discoveryPort}`)
    })
    return udpBeacon
  } catch (err) {
    console.warn(`[EasyRemote Discovery] failed to start UDP beacon: ${err?.message || err}`)
    return null
  }
}
