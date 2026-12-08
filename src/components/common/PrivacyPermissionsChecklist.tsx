import React, { useCallback, useEffect, useState } from 'react'
import { Download, FolderSearch, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { DEFAULT_RELEASE_DOWNLOAD_URL } from '../../../shared/endpoints.mjs'
import { PrivacyPermissionStatus, PrivacyPermissionsReport } from '../../types/native'

interface PrivacyPermissionsChecklistProps {
  compact?: boolean
}

export const PrivacyPermissionsChecklist: React.FC<PrivacyPermissionsChecklistProps> = ({
  compact = false,
}) => {
  const {
    isElectronRuntime,
    screenRecordingGranted,
    accessibilityTrusted,
    refreshPrivacyPermissions,
    pushToast,
  } = useApp()

  const [report, setReport] = useState<PrivacyPermissionsReport | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [requestingAll, setRequestingAll] = useState(false)

  const refresh = useCallback(async () => {
    if (!isElectronRuntime) return
    setRefreshing(true)
    try {
      const res = await refreshPrivacyPermissions()
      if (res?.ok) setReport(res)
    } finally {
      setRefreshing(false)
    }
  }, [isElectronRuntime, refreshPrivacyPermissions])

  useEffect(() => {
    void refresh()
  }, [refresh, screenRecordingGranted, accessibilityTrusted])

  const perms = report?.permissions || {
    screenRecording: screenRecordingGranted ? 'granted' : 'denied',
    accessibility: accessibilityTrusted ? 'granted' : 'denied',
    inputMonitoring: accessibilityTrusted ? 'granted' : 'unknown',
    fullDiskAccess: 'unknown',
  }

  const renderBadge = (status: PrivacyPermissionStatus) => {
    if (!isElectronRuntime) {
      return (
        <span className="rounded-full border border-[var(--er-border)] bg-[var(--er-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--er-text-2)]">
          桌面端专属
        </span>
      )
    }
    if (status === 'granted') {
      return (
        <span className="rounded-full bg-[var(--er-online-tint)] px-2 py-0.5 text-[10px] font-semibold text-[var(--er-online)]">
          已授权
        </span>
      )
    }
    if (status === 'unknown') {
      return (
        <span className="rounded-full border border-[var(--er-border)] bg-[var(--er-subtle)] px-2 py-0.5 text-[10px] font-medium text-[var(--er-text-2)]">
          需在系统核验
        </span>
      )
    }
    return (
      <span className="rounded-full bg-[var(--er-warn-tint)] px-2 py-0.5 text-[10px] font-semibold text-[var(--er-warn)]">
        待开启
      </span>
    )
  }

  const items: Array<{
    key: string
    title: string
    desc: string
    status: PrivacyPermissionStatus
    hint: string
    onOpen?: () => Promise<{ ok: boolean; error?: string }> | undefined
  }> = [
    {
      key: 'screenRecording',
      title: '屏幕录制（Screen Recording）',
      desc: '作为被控端静默采集真实桌面与虚拟扩展屏画面',
      status: perms.screenRecording,
      hint: '已打开系统「屏幕录制」设置，勾选「北极星 Polaris」后请重启应用生效',
      onOpen: () => window.easyRemoteNative?.openScreenRecordingSettings(),
    },
    {
      key: 'accessibility',
      title: '辅助功能（Accessibility）',
      desc: '注入真实鼠标点击、滚轮、拖拽与快捷键控制指令',
      status: perms.accessibility,
      hint: '已打开系统「辅助功能」设置，勾选「北极星 Polaris」后切回窗口即可生效',
      onOpen: () => window.easyRemoteNative?.openAccessibilitySettings(),
    },
    {
      key: 'inputMonitoring',
      title: '输入监控（Input Monitoring）',
      desc: '作为主控端拦截并转发 ⌘Tab / ⌘Space 等系统热键',
      status: perms.inputMonitoring,
      hint: '已打开系统「输入监控」设置，确认已勾选「北极星 Polaris」后切回窗口即可生效',
      onOpen: () => window.easyRemoteNative?.openInputMonitoringSettings?.(),
    },
    {
      key: 'fullDiskAccess',
      title: '完全磁盘访问（Full Disk Access）',
      desc: '跨机访问 ~/Desktop、下载目录及受保护路径文件传输',
      status: perms.fullDiskAccess,
      hint: '已打开系统「完全磁盘访问权限」设置，勾选后切回窗口即可生效',
      onOpen: () => window.easyRemoteNative?.openFullDiskAccessSettings?.(),
    },
  ]

  return (
    <div className="er-card p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          {perms.screenRecording === 'granted' && perms.accessibility === 'granted' ? (
            <ShieldCheck className="h-4 w-4 text-[var(--er-online)]" />
          ) : (
            <ShieldAlert className="h-4 w-4 text-[var(--er-warn)]" />
          )}
          <div>
            <div className="text-[13px] font-semibold text-[var(--er-text)]">
              macOS 隐私与控制权限清单（4 项）
            </div>
            {!compact && (
              <div className="text-[11px] text-[var(--er-text-3)]">
                {isElectronRuntime
                  ? '点击「一键添加权限」可自动将应用注册进 macOS 隐私列表，只需拨动开关即可免手动拖拽添加'
                  : '浏览器网页仅作控制端；在被控 Mac 上安装北极星 Polaris 桌面客户端即可开启下列系统权限'}
              </div>
            )}
          </div>
        </div>

        {isElectronRuntime ? (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={requestingAll}
              onClick={async () => {
                setRequestingAll(true)
                try {
                  const res = await window.easyRemoteNative?.requestAllPrivacyPermissions?.()
                  if (res?.permissions) {
                    setReport((prev) => ({
                      ok: true,
                      platform: prev?.platform || 'darwin',
                      appPath: res.appPath || prev?.appPath || '',
                      permissions: res.permissions!,
                    }))
                  }
                  if (res?.openedPane) {
                    pushToast('success', '已自动向系统注册应用，请在弹出的隐私设置中打开开关即可')
                  } else {
                    pushToast('success', '全部 macOS 核心控制权限均已就绪')
                  }
                  window.setTimeout(() => {
                    void refresh()
                  }, 1500)
                } finally {
                  setRequestingAll(false)
                }
              }}
              className="flex items-center gap-1.5 rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-60"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              <span>{requestingAll ? '自动注册中...' : '一键添加权限'}</span>
            </button>
            <button
              type="button"
              onClick={async () => {
                const res = await window.easyRemoteNative?.revealAppInFinder?.()
                if (res?.ok) {
                  pushToast('info', `已在 Finder 中定位：${res.path || '北极星 Polaris'}`)
                } else {
                  pushToast('error', '无法在 Finder 中打开应用目录')
                }
              }}
              className="flex items-center gap-1 rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text)] transition hover:bg-[var(--er-hover)]"
            >
              <FolderSearch className="h-3.5 w-3.5 text-[var(--er-accent)]" />
              <span>在 Finder 中显示</span>
            </button>
            <button
              type="button"
              disabled={refreshing}
              onClick={refresh}
              className="flex items-center gap-1 rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text-2)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] disabled:opacity-60"
            >
              <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
              <span>刷新检测</span>
            </button>
          </div>
        ) : (
          <a
            href={DEFAULT_RELEASE_DOWNLOAD_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-1.5 rounded-lg bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
          >
            <Download className="h-3.5 w-3.5" />
            <span>下载 macOS 客户端 (.dmg)</span>
          </a>
        )}
      </div>

      <div className={`grid gap-2 ${compact ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'}`}>
        {items.map((item) => (
          <div
            key={item.key}
            className="flex items-center justify-between gap-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2.5"
          >
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-[12px] font-semibold text-[var(--er-text)]">{item.title}</span>
                {renderBadge(item.status)}
              </div>
              <div className="mt-0.5 truncate text-[11px] text-[var(--er-text-3)]">{item.desc}</div>
            </div>
            {isElectronRuntime && (
              <button
                type="button"
                onClick={async () => {
                  const res = await item.onOpen?.()
                  if (res && !res.ok) {
                    pushToast('error', `无法自动跳转系统设置：${res.error || '请手动打开系统设置 -> 隐私与安全性'}`)
                    return
                  }
                  pushToast('info', item.hint)
                  window.setTimeout(() => {
                    void refresh()
                  }, 1500)
                }}
                className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition ${
                  item.status === 'granted'
                    ? 'border border-[var(--er-border)] bg-[var(--er-subtle)] text-[var(--er-text-2)] hover:text-[var(--er-text)]'
                    : 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)] hover:opacity-90'
                }`}
              >
                {item.status === 'granted' ? '查看' : '去开启'}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}
