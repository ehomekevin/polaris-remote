/**
 * Hub protocol core shared by the signaling server (`server/index.mjs`) and the device endpoint
 * (`runtime/subsystems/localLanHost.mjs`). See docs/architecture/networking.md D1.
 * Everything here is pure; sockets, peer tables and account authority stay with each host.
 */
export * from './envelope.mjs'
export * from './registerGate.mjs'
export * from './sessionGate.mjs'
export * from './peerVisibility.mjs'
export * from './rateLimit.mjs'
