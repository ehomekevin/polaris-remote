import { useCallback, useEffect, useRef, useState } from 'react'
import type React from 'react'
import { DEFAULT_LOCAL_HTTP_URL } from '../../shared/endpoints.mjs'
import { WS_TYPES } from '../../shared/protocol.mjs'
import { deviceKeyDecide, deviceKeyEnroll, deviceKeysList, type DeviceKeySummary } from '../services/apiClient'
import { SignalingClient } from '../services/signalingClient'
import { AppSettings, ToastItem } from '../types/remote'

/** Renew the certificate once less than this much validity is left (certificates last 30 days). */
const RENEW_BEFORE_MS = 15 * 24 * 60 * 60 * 1000

export type DeviceEnrollmentStatus = 'idle' | 'active' | 'pending' | 'unsupported' | 'revoked' | 'error'

export interface DeviceEnrollmentState {
  status: DeviceEnrollmentStatus
  shortCode?: string
  approversOnline?: number
  expiresAt?: number
  message?: string
}

export interface PendingDeviceApproval {
  publicKeyHex: string
  name: string
  os: string
  shortCode: string
  requestedAt: number
  /** This key was revoked before and is asking to join again. */
  previouslyRevoked?: boolean
}

export interface DeviceEnrollmentDeps {
  enabled: boolean
  signalingConnected: boolean
  signalingRef: React.MutableRefObject<SignalingClient | null>
  settingsRef: React.MutableRefObject<AppSettings>
  accountLoggedIn: boolean
  pushToast: (type: ToastItem['type'], message: string) => void
}

/**
 * P6 (D2): enrolls this device's key with the account's authority server and keeps the signed certificate, so a
 * same-account host can check it without trusting the cloud's word. Also handles the other side: approving a new
 * device of the account (matching 6-digit code), and revoking one. The device key stays in the main process.
 */
export function useDeviceEnrollment({
  enabled,
  signalingConnected,
  signalingRef,
  settingsRef,
  accountLoggedIn,
  pushToast,
}: DeviceEnrollmentDeps) {
  const [enrollment, setEnrollment] = useState<DeviceEnrollmentState>({ status: 'idle' })
  const [pendingApprovals, setPendingApprovals] = useState<PendingDeviceApproval[]>([])
  const [accountDevices, setAccountDevices] = useState<DeviceKeySummary[]>([])
  const ownKeyRef = useRef('')
  const enrollingRef = useRef(false)
  const wasLoggedInRef = useRef(accountLoggedIn)

  const apiCtx = useCallback(() => {
    const baseUrl = signalingRef.current?.getHttpBaseUrl() || DEFAULT_LOCAL_HTTP_URL
    return {
      ctx: {
        baseUrl,
        signalingToken: settingsRef.current.signalingToken,
        accountToken: String(settingsRef.current.account?.token || '').trim(),
      },
      origin: (() => {
        try {
          return new URL(baseUrl).origin
        } catch {
          return baseUrl
        }
      })(),
      accountId: String(settingsRef.current.account?.accountId || ''),
    }
  }, [settingsRef, signalingRef])

  const enroll = useCallback(
    async (opts: { password?: string; reapply?: boolean } = {}) => {
      const bridge = window.easyRemoteNative
      if (!bridge?.deviceCertSignProof || !bridge.deviceCertSave || enrollingRef.current) return
      const { ctx, origin, accountId } = apiCtx()
      if (!ctx.accountToken || !accountId) return
      enrollingRef.current = true
      try {
        const signed = await bridge.deviceCertSignProof({ purpose: 'enroll', accountId })
        if (!signed?.ok || !signed.proof) {
          setEnrollment({ status: 'error', message: '无法用本机设备密钥签名' })
          return
        }
        ownKeyRef.current = String(signed.publicKeyHex || '')
        const info = await bridge.getSystemInfo?.().catch(() => null)
        const res = await deviceKeyEnroll(ctx, {
          proof: signed.proof,
          name: String(info?.hostname || ''),
          os: String(info?.os || ''),
          ...(opts.password !== undefined ? { password: opts.password } : {}),
          ...(opts.reapply ? { reapply: true } : {}),
        })
        if (res.status === 501 || res.status === 404) {
          setEnrollment({ status: 'unsupported' })
          return
        }
        if (!res.ok) {
          if (res.data?.code === 'DEVICE_REVOKED') setEnrollment({ status: 'revoked', message: res.message })
          else setEnrollment((prev) => ({ ...prev, status: prev.status === 'pending' ? 'pending' : 'error', message: res.message }))
          if (opts.password !== undefined) pushToast('error', res.message || '确认失败')
          return
        }
        if (res.data?.status === 'active' && res.data.cert && res.data.ca) {
          const saved = await bridge.deviceCertSave({ cert: res.data.cert, ca: res.data.ca, origin })
          if (!saved?.ok) {
            setEnrollment({
              status: 'error',
              message: saved?.reason === 'ca-changed' ? '服务器的设备签名密钥变了，已拒绝更新设备凭证' : '设备凭证校验失败',
            })
            return
          }
          setEnrollment({ status: 'active', expiresAt: saved.expiresAt })
          if (opts.password !== undefined) pushToast('success', '本设备已加入账号，其他设备会收到通知')
          return
        }
        if (res.data?.status === 'pending') {
          setEnrollment({
            status: 'pending',
            shortCode: res.data.shortCode,
            approversOnline: Number(res.data.approversOnline || 0),
          })
        }
      } finally {
        enrollingRef.current = false
      }
    },
    [apiCtx, pushToast]
  )

  // Enroll (or renew) whenever this device is signed in on its authority server.
  useEffect(() => {
    if (!enabled || !signalingConnected || !accountLoggedIn) return
    let cancelled = false
    void (async () => {
      const own = await window.easyRemoteNative?.deviceCertGet?.().catch(() => null)
      if (cancelled) return
      const accountId = String(settingsRef.current.account?.accountId || '')
      // Know our own key even when no enroll call happens, so account events about this device (revoked,
      // approved) are recognized after a restart.
      const ownPub = String(own?.cert?.payload?.devicePublicKeyHex || '')
      if (ownPub) ownKeyRef.current = ownPub
      if (own?.cert && own.accountId === accountId && Number(own.expiresAt) - Date.now() > RENEW_BEFORE_MS) {
        setEnrollment({ status: 'active', expiresAt: own.expiresAt })
        // A revoke may have happened while this device was offline: the server's list is the truth.
        const { ctx } = apiCtx()
        const res = await deviceKeysList(ctx).catch(() => null)
        if (cancelled || !res?.ok || !Array.isArray(res.data?.devices)) return
        setAccountDevices(res.data.devices)
        const mine = res.data.devices.find((d) => d.publicKeyHex === ownPub)
        if (mine?.status === 'revoked') {
          void window.easyRemoteNative?.deviceCertClear?.()
          setEnrollment({ status: 'revoked', message: '本设备已被你的其他设备撤销' })
        }
        return
      }
      await enroll()
    })()
    return () => {
      cancelled = true
    }
  }, [accountLoggedIn, apiCtx, enabled, enroll, settingsRef, signalingConnected])

  // Signing out drops the certificate (the CA pin stays).
  useEffect(() => {
    if (wasLoggedInRef.current && !accountLoggedIn) {
      void window.easyRemoteNative?.deviceCertClear?.().catch(() => {})
      setEnrollment({ status: 'idle' })
      setPendingApprovals([])
      setAccountDevices([])
    }
    wasLoggedInRef.current = accountLoggedIn
  }, [accountLoggedIn])

  const refreshAccountDevices = useCallback(async () => {
    const { ctx } = apiCtx()
    if (!ctx.accountToken) return
    const res = await deviceKeysList(ctx)
    if (res.ok && Array.isArray(res.data?.devices)) setAccountDevices(res.data.devices)
  }, [apiCtx])

  const decide = useCallback(
    async (decision: 'approve' | 'revoke', devicePublicKeyHex: string) => {
      const bridge = window.easyRemoteNative
      const { ctx, accountId } = apiCtx()
      if (!bridge?.deviceCertSignProof || !ctx.accountToken) return false
      const signed = await bridge.deviceCertSignProof({ purpose: decision, accountId, devicePublicKeyHex })
      if (!signed?.ok || !signed.proof) return false
      const res = await deviceKeyDecide(ctx, decision, { devicePublicKeyHex, proof: signed.proof })
      if (!res.ok) {
        pushToast('error', res.message || (decision === 'approve' ? '允许失败' : '撤销失败'))
        return false
      }
      if (Array.isArray(res.data?.devices)) setAccountDevices(res.data.devices)
      setPendingApprovals((list) => list.filter((p) => p.publicKeyHex !== devicePublicKeyHex))
      if (decision === 'revoke') void bridge.deviceCertNoteRevoked?.(devicePublicKeyHex)
      pushToast('success', decision === 'approve' ? '已允许该设备加入账号' : '已撤销该设备')
      return true
    },
    [apiCtx, pushToast]
  )

  const approveDevice = useCallback((pub: string) => decide('approve', pub), [decide])
  const revokeDevice = useCallback((pub: string) => decide('revoke', pub), [decide])
  const dismissPendingApproval = useCallback((pub: string) => {
    setPendingApprovals((list) => list.filter((p) => p.publicKeyHex !== pub))
  }, [])

  /** Account device events from the authority hub. Returns true when handled. */
  const handleAccountMessage = useCallback(
    (msg: Record<string, any>): boolean => {
      const dev = msg?.device || {}
      const pub = String(dev.publicKeyHex || '')
      if (msg.type === WS_TYPES.ACCOUNT_DEVICE_PENDING) {
        if (!pub || pub === ownKeyRef.current) return true
        setPendingApprovals((list) => [
          ...list.filter((p) => p.publicKeyHex !== pub),
          {
            publicKeyHex: pub,
            name: String(dev.name || '新设备'),
            os: String(dev.os || ''),
            shortCode: String(dev.shortCode || ''),
            requestedAt: Number(dev.requestedAt) || Date.now(),
            previouslyRevoked: Boolean(dev.previouslyRevoked),
          },
        ])
        void refreshAccountDevices()
        return true
      }
      if (msg.type === WS_TYPES.ACCOUNT_DEVICE_APPROVED) {
        setPendingApprovals((list) => list.filter((p) => p.publicKeyHex !== pub))
        if (pub && pub === ownKeyRef.current) {
          pushToast('success', '本设备已被你的其他设备允许加入账号')
          void enroll()
        }
        void refreshAccountDevices()
        return true
      }
      if (msg.type === WS_TYPES.ACCOUNT_DEVICE_JOINED) {
        if (pub && pub !== ownKeyRef.current) {
          pushToast('warning', `新设备「${dev.name || '未知设备'}」已用账号密码加入。不是你？可在设置的「账号设备」里撤销`)
          void refreshAccountDevices()
        }
        return true
      }
      if (msg.type === WS_TYPES.ACCOUNT_DEVICE_REVOKED) {
        if (pub) void window.easyRemoteNative?.deviceCertNoteRevoked?.(pub)
        if (pub && pub === ownKeyRef.current) {
          void window.easyRemoteNative?.deviceCertClear?.()
          setEnrollment({ status: 'revoked', message: '本设备已被你的其他设备撤销' })
          pushToast('warning', '本设备已被同账号的其他设备撤销，同账号免确认控制已停用')
        }
        void refreshAccountDevices()
        return true
      }
      return false
    },
    [enroll, pushToast, refreshAccountDevices]
  )

  return {
    enrollment,
    pendingApprovals,
    accountDevices,
    // reapply rides along so a revoked device can also come back with the password (ignored for other keys).
    enrollWithPassword: (password: string) => enroll({ password, reapply: true }),
    retryEnrollment: () => enroll(),
    reapplyEnrollment: () => enroll({ reapply: true }),
    approveDevice,
    revokeDevice,
    dismissPendingApproval,
    refreshAccountDevices,
    handleAccountMessage,
  }
}
