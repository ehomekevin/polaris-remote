import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowUpCircle,
  CheckCircle2,
  Command,
  Download,
  Globe,
  Info,
  Keyboard,
  Lock,
  Plus,
  RefreshCw,
  Settings,
  Shield,
  ShieldCheck,
  Trash2,
  Unlock,
  Upload,
  X,
} from 'lucide-react'
import type { UpdateViewModel } from '../../types/native'
import { useApp } from '../../context/AppContext'
import { AccountDeviceKeysPanel } from './AccountDevicePrompts'
import { NasLanAccessSetting } from './NasLanAccessSetting'
import { TvRemoteSetting } from './TvRemoteSetting'
import { DEFAULT_SETTINGS } from '../../data/mockData'
import { fetchHealth } from '../../services/apiClient'
import { API_PATHS } from '../../../shared/protocol.mjs'
import { formatAccountDisplay } from '../../../shared/accountIdentity.mjs'
import { DEFAULT_RELEASE_DOWNLOAD_URL } from '../../../shared/endpoints.mjs'
import { PrivacyMode, SettingCategory } from '../../types/remote'
import { PolarisBrandLockup } from '../common/BrandIcons'
import { ConnectedNavRail, SlidingSegmented } from '../common/SlidingControls'
import { PrivacyPermissionsChecklist } from '../common/PrivacyPermissionsChecklist'
import { NetworkMeshSettings } from './NetworkMeshSettings'
import { ShortcutKeyChip, ShortcutRecorder } from './ShortcutRecorder'
import { compressImageToDataUrl } from '../../utils/wallpaperCompress'
import { IS_MAC_UI } from '../../utils/platformKeys'

export const SettingsModal: React.FC = () => {
  const {
    settingsOpen,
    closeSettings,
    settingsCategory,
    openSettings,
    settings,
    updateSettings,
    pushToast,
    isElectronRuntime,
    accessibilityTrusted,
    screenRecordingGranted,
    getSignalingHttpUrl,
  } = useApp()
  const [newShortcut, setNewShortcut] = useState('')
  const [lockPwdInput, setLockPwdInput] = useState('')
  const [unlockPwdInput, setUnlockPwdInput] = useState('')
  const [disableProxyConfirm, setDisableProxyConfirm] = useState(false)
  const [diagnostics, setDiagnostics] = useState<Record<string, any> | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const [downloadingUpdate, setDownloadingUpdate] = useState(false)
  const [installingUpdate, setInstallingUpdate] = useState(false)
  const [updateState, setUpdateState] = useState<UpdateViewModel | null>(null)
  const [webLatestManifest, setWebLatestManifest] = useState<{ latestVersion: string; releaseNotes: string; downloadUrl: string } | null>(null)
  const [serverHealthInfo, setServerHealthInfo] = useState<Record<string, any> | null>(null)
  const wallpaperInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (settingsOpen && settingsCategory === 'about') {
      window.easyRemoteNative?.getDiagnostics?.().then(setDiagnostics).catch(() => {})
      window.easyRemoteNative
        ?.updateGetState?.()
        .then((res) => {
          if (res?.ok && res.update) setUpdateState(res.update)
        })
        .catch(() => {})
    }
  }, [settingsOpen, settingsCategory])

  useEffect(() => {
    if (!isElectronRuntime || !window.easyRemoteNative?.onUpdateStateChanged) return
    const off = window.easyRemoteNative.onUpdateStateChanged((next) => setUpdateState(next))
    return () => {
      off?.()
    }
  }, [isElectronRuntime])

  if (!settingsOpen) return null

  const categories: { id: SettingCategory; label: string; icon: React.ReactNode }[] = [
    { id: 'general', label: '常规', icon: <Settings className="h-4 w-4" /> },
    { id: 'keyboard', label: '键盘', icon: <Keyboard className="h-4 w-4" /> },
    { id: 'shortcut', label: '快捷键', icon: <Command className="h-4 w-4" /> },
    { id: 'security', label: '安全', icon: <Shield className="h-4 w-4" /> },
    { id: 'network', label: '组网与连接', icon: <Globe className="h-4 w-4" /> },
    { id: 'about', label: '关于北极星', icon: <Info className="h-4 w-4" /> },
  ]

  const isLocked = settings.clientSecurityLockEnabled && !settings.clientSecurityLockUnlocked

  const Toggle = ({ checked, onChange }: { checked: boolean; onChange: (val: boolean) => void }) => (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className={`er-switch ${checked ? 'on' : ''}`}
    />
  )

  return (
    <div className="er-backdrop-in fixed inset-0 z-[65] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm">
      <div className="er-pop-in flex h-[600px] w-full max-w-[820px] overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-sidebar)] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
        {/* Left Nav Rail */}
        <div className="relative z-10 flex w-52 shrink-0 flex-col overflow-visible py-2 pl-2.5 pr-0">
          <div className="er-t-card mb-2 flex h-[50px] items-center px-2.5 text-[var(--er-text)]">设置中心</div>
          <ConnectedNavRail
            activeId={settingsCategory}
            onSelect={openSettings}
            items={categories}
          />
        </div>

        {/* Right Elevated Document Panel */}
        <div className="relative z-[1] my-2 mr-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-[var(--er-border-strong)] bg-[var(--er-bg)]">
          <div className="flex h-[50px] shrink-0 items-center justify-between border-b border-[var(--er-border)] px-6">
            <h3 className="er-t-card text-[var(--er-text)]">
              {categories.find((c) => c.id === settingsCategory)?.label}
            </h3>
            <button
              onClick={closeSettings}
              className="rounded-lg p-1 text-[var(--er-text-3)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-6">
            {isLocked && settingsCategory !== 'about' ? (
              <div className="flex h-full flex-col items-center justify-center text-center">
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
                  <Lock className="h-6 w-6" />
                </div>
                <h4 className="text-[15px] font-semibold text-[var(--er-text)]">客户端安全锁已开启</h4>
                <p className="mt-1 text-[12px] text-[var(--er-text-3)]">
                  为防止客户端设置被修改，请输入安全密码解锁后操作
                </p>
                <div className="mt-4 flex gap-2">
                  <input
                    type="password"
                    value={unlockPwdInput}
                    onChange={(e) => setUnlockPwdInput(e.target.value)}
                    placeholder="输入安全密码"
                    className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                  />
                  <button
                    onClick={() => {
                      if (unlockPwdInput === settings.clientSecurityLockPassword) {
                        updateSettings({ clientSecurityLockUnlocked: true })
                        setUnlockPwdInput('')
                        pushToast('success', '安全锁已临时解锁')
                      } else {
                        pushToast('error', '安全密码错误')
                      }
                    }}
                    className="flex items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[13px] font-semibold text-[var(--er-cta-text)] hover:opacity-90"
                  >
                    <Unlock className="h-3.5 w-3.5" /> 解锁
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-5 text-[13px]">
                {settingsCategory === 'general' && (
                  <>
                    <div className="flex items-center justify-between pb-1">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">界面外观</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">在陶瓷明色与深空暗色主题间切换</div>
                      </div>
                      <SlidingSegmented
                        variant="surface"
                        ariaLabel="界面外观主题"
                        className="w-[224px]"
                        value={settings.theme === 'dark' ? 'dark' : 'light'}
                        onChange={(theme) => updateSettings({ theme })}
                        options={[
                          { value: 'light', label: '明色陶瓷' },
                          { value: 'dark', label: '深空暗色' },
                        ]}
                      />
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">自动启动</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">开机自启动 EasyRemote 被控服务</div>
                      </div>
                      <Toggle
                        checked={settings.autoStart}
                        onChange={(v) => updateSettings({ autoStart: v })}
                      />
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">关闭窗口时</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">点击主窗口关闭按钮后的行为</div>
                      </div>
                      <select
                        value={settings.closeAction}
                        onChange={(e) =>
                          updateSettings({ closeAction: e.target.value as 'hide' | 'quit' })
                        }
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
                      >
                        <option value="hide">隐藏到菜单栏</option>
                        <option value="quit">退出主程序</option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">防止系统睡眠</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">防止电脑进入睡眠状态导致无法远程访问</div>
                      </div>
                      <select
                        value={settings.preventSleep}
                        onChange={(e) =>
                          updateSettings({
                            preventSleep: e.target.value as 'always' | 'power' | 'never',
                          })
                        }
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
                      >
                        <option value="always">始终</option>
                        <option value="power">仅使用电源适配器时</option>
                        <option value="never">永不</option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">自动创建虚拟屏</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">
                          发起远程时将创建虚拟屏，远程断开后被控端恢复原状（注意：macOS 虚拟屏可能阻断苹果「通用控制」边缘跨屏，双 Mac 协同建议关闭）
                        </div>
                      </div>
                      <Toggle
                        checked={settings.autoVirtualDisplay}
                        onChange={(v) => updateSettings({ autoVirtualDisplay: v })}
                      />
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">优先原生 ScreenCaptureKit + VideoToolbox 引擎</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">
                          macOS 对端连接时默认自动开启低延迟硬件 H.265/4:4:4/HDR10 编码与 48kHz 系统声
                        </div>
                      </div>
                      <Toggle
                        checked={settings.preferNativeEngine}
                        onChange={(v) => updateSettings({ preferNativeEngine: v })}
                      />
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">被控时拖拽文件显示发送浮窗</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">
                          开启后，可在被控时向主控端快速发送文件
                        </div>
                      </div>
                      <Toggle
                        checked={settings.dragDropOverlay}
                        onChange={(v) => updateSettings({ dragDropOverlay: v })}
                      />
                    </div>

                    <div className="border-t border-[var(--er-border)] pt-4">
                      <div className="mb-1.5 font-medium text-[var(--er-text)]">文件传输接收路径</div>
                      <div className="flex gap-2">
                        <input
                          value={settings.fileReceiveDir}
                          onChange={(e) => updateSettings({ fileReceiveDir: e.target.value })}
                          className="font-metric flex-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
                        />
                        <button
                          onClick={async () => {
                            if (window.easyRemoteNative?.openPath) {
                              const r = await window.easyRemoteNative.openPath(settings.fileReceiveDir)
                              if (!r.ok) pushToast('error', `无法打开目录：${r.error || settings.fileReceiveDir}`)
                            } else {
                              pushToast('info', `文件接收目录：${settings.fileReceiveDir}`)
                            }
                          }}
                          className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] text-[var(--er-text)] hover:border-[var(--er-border-strong)] hover:bg-[var(--er-subtle)]"
                        >
                          打开文件夹
                        </button>
                      </div>
                    </div>
                  </>
                )}

                {settingsCategory === 'keyboard' && (
                  <>
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">发送系统快捷键到被控端</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">
                          开启时，系统快捷键（如 Command+Tab）将传给被控端
                        </div>
                      </div>
                      <select
                        value={settings.systemShortcutPriority}
                        onChange={(e) =>
                          updateSettings({
                            systemShortcutPriority: e.target.value as 'controller' | 'remote',
                          })
                        }
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
                      >
                        <option value="remote">优先在被控端响应</option>
                        <option value="controller">优先在控制端响应</option>
                      </select>
                    </div>

                    <div className="border-t border-[var(--er-border)] pt-4">
                      <div className="mb-2 font-medium text-[var(--er-text)]">macOS → Windows 按键映射</div>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] p-2.5">
                          <span className="text-[12px] text-[var(--er-text-2)]">Command (⌘)</span>
                          <select
                            value={settings.macToWinMapping.command}
                            onChange={(e) =>
                              updateSettings({
                                macToWinMapping: {
                                  ...settings.macToWinMapping,
                                  command: e.target.value as 'Win' | 'Ctrl',
                                },
                              })
                            }
                            className="rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-2 py-1 text-[12px] text-[var(--er-text)]"
                          >
                            <option value="Ctrl">Ctrl</option>
                            <option value="Win">Win</option>
                          </select>
                        </div>
                        <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] p-2.5">
                          <span className="text-[12px] text-[var(--er-text-2)]">Option (⌥)</span>
                          <select
                            value={settings.macToWinMapping.option}
                            onChange={(e) =>
                              updateSettings({
                                macToWinMapping: {
                                  ...settings.macToWinMapping,
                                  option: e.target.value as 'Alt' | 'Win',
                                },
                              })
                            }
                            className="rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] px-2 py-1 text-[12px] text-[var(--er-text)]"
                          >
                            <option value="Alt">Alt</option>
                            <option value="Win">Win</option>
                          </select>
                        </div>
                      </div>
                    </div>

                    <div className="border-t border-[var(--er-border)] pt-4">
                      <div className="mb-1.5 font-medium text-[var(--er-text)]">仅控制端响应的快捷键</div>
                      <div className="mb-2.5 flex items-center justify-between gap-2">
                        <ShortcutRecorder
                          compact
                          value={newShortcut}
                          onChange={setNewShortcut}
                          existingShortcuts={settings.controllerOnlyShortcuts}
                          placeholder="点击录制仅控制端快捷键"
                        />
                        <button
                          onClick={() => {
                            if (!newShortcut.trim()) return
                            if (settings.controllerOnlyShortcuts.includes(newShortcut.trim())) {
                              pushToast('warning', '该快捷键已在列表中')
                              return
                            }
                            updateSettings({
                              controllerOnlyShortcuts: [
                                ...settings.controllerOnlyShortcuts,
                                newShortcut.trim(),
                              ],
                            })
                            setNewShortcut('')
                          }}
                          className="flex items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] hover:opacity-90"
                        >
                          <Plus className="h-3.5 w-3.5" /> 添加
                        </button>
                      </div>
                      <div className="space-y-1.5">
                        {settings.controllerOnlyShortcuts.map((sc) => (
                          <div
                            key={sc}
                            className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px]"
                          >
                            <ShortcutKeyChip shortcut={sc} />
                            <button
                              onClick={() =>
                                updateSettings({
                                  controllerOnlyShortcuts: settings.controllerOnlyShortcuts.filter(
                                    (s) => s !== sc
                                  ),
                                })
                              }
                              className="text-[var(--er-text-3)] hover:text-[var(--er-danger)]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                )}

                {settingsCategory === 'shortcut' && (
                  <div className="space-y-4">
                    {(
                      [
                        ['被控时解除防窥模式', 'unlockPrivacyShortcut'],
                        ['远控全屏切换快捷键', 'toggleFullscreenShortcut'],
                        ['解锁被控端鼠标快捷键', 'unlockMouseShortcut'],
                        ['工具栏 / 悬浮球显隐', 'toggleToolbarShortcut'],
                        ['循环切换多显示器', 'cycleDisplayShortcut'],
                      ] as const
                    ).map(([label, key]) => {
                      const allOtherShortcuts = [
                        settings.unlockPrivacyShortcut,
                        settings.toggleFullscreenShortcut,
                        settings.unlockMouseShortcut,
                        settings.toggleToolbarShortcut,
                        settings.cycleDisplayShortcut,
                        ...settings.controllerOnlyShortcuts,
                      ].filter((v) => v !== settings[key])
                      return (
                        <div
                          key={key}
                          className="flex items-center justify-between gap-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] p-3.5"
                        >
                          <span className="font-medium text-[var(--er-text)]">{label}</span>
                          <ShortcutRecorder
                            value={settings[key]}
                            defaultValue={DEFAULT_SETTINGS[key]}
                            existingShortcuts={allOtherShortcuts}
                            onChange={(next) => updateSettings({ [key]: next })}
                          />
                        </div>
                      )
                    })}
                  </div>
                )}

                {settingsCategory === 'security' && (
                  <>
                    <div className="rounded-2xl border border-[var(--er-accent)]/30 bg-[var(--er-accent-tint)] p-4">
                      <div className="mb-2 text-[12px] font-semibold text-[var(--er-accent)]">
                        同账号免确认无人值守就绪状态
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-[12px]">
                        <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2">
                          <span className="shrink-0 text-[var(--er-text-2)]">当前登录账号</span>
                          <span
                            className="font-metric truncate pl-2 font-semibold text-[var(--er-text)]"
                            title={settings.account?.loggedIn ? `账号 ID: ${settings.account.accountId}` : undefined}
                          >
                            {settings.account?.loggedIn ? formatAccountDisplay(settings.account) : '未登录'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2">
                          <span className="text-[var(--er-text-2)]">同账号免确认</span>
                          <span className={`font-semibold ${settings.allowSameAccountControl ? 'text-[var(--er-online)]' : 'text-[var(--er-warn)]'}`}>
                            {settings.allowSameAccountControl ? '已开启' : '已关闭'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2">
                          <span className="text-[var(--er-text-2)]">macOS 屏幕录制</span>
                          <span className={`font-semibold ${screenRecordingGranted ? 'text-[var(--er-online)]' : 'text-[var(--er-warn)]'}`}>
                            {isElectronRuntime ? (screenRecordingGranted ? '已一次性授权' : '待系统勾选') : '浏览器受限'}
                          </span>
                        </div>
                        <div className="flex items-center justify-between rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-2">
                          <span className="text-[var(--er-text-2)]">macOS 辅助功能</span>
                          <span className={`font-semibold ${accessibilityTrusted ? 'text-[var(--er-online)]' : 'text-[var(--er-warn)]'}`}>
                            {isElectronRuntime ? (accessibilityTrusted ? '已一次性授权' : '待系统勾选') : '浏览器受限'}
                          </span>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">允许同账号免确认控制本设备</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">
                          当前账号 ID {settings.account?.loggedIn ? settings.account.accountId : '未登录'}；开启后同账号设备直接静默进入桌面，关闭后将拒绝同账号控制请求
                        </div>
                      </div>
                      <Toggle
                        checked={settings.allowSameAccountControl}
                        onChange={(v) => updateSettings({ allowSameAccountControl: v })}
                      />
                    </div>

                    {isElectronRuntime && <TvRemoteSetting />}

                    {isElectronRuntime && <AccountDeviceKeysPanel />}

                    {isElectronRuntime && <NasLanAccessSetting />}

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">默认防窥模式</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">发起远控连接时自动应用的被控端防窥策略</div>
                      </div>
                      <select
                        value={settings.defaultPrivacyMode}
                        onChange={(e) =>
                          updateSettings({ defaultPrivacyMode: e.target.value as PrivacyMode })
                        }
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] text-[var(--er-text)]"
                      >
                        <option value="off">不启用</option>
                        <option value="blank">黑屏防护</option>
                        <option value="closeScreen">关闭显示屏</option>
                        <option value="screensaver">隐私屏保</option>
                      </select>
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">自定义隐私屏保壁纸</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">
                          上传图片作为被控端「隐私屏保」遮罩背景（自动压缩并同步远端渲染）
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          ref={wallpaperInputRef}
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={async (e) => {
                            const file = e.target.files?.[0]
                            e.target.value = ''
                            if (!file) return
                            try {
                              const dataUrl = await compressImageToDataUrl(file)
                              updateSettings({ customPrivacyWallpaper: dataUrl })
                              pushToast('success', '已更新自定义隐私屏保壁纸')
                            } catch (err: any) {
                              pushToast('error', err?.message || '壁纸处理失败')
                            }
                          }}
                        />
                        {settings.customPrivacyWallpaper && (
                          <div
                            className="h-8 w-14 rounded-lg border border-[var(--er-border-strong)] bg-cover bg-center"
                            style={{ backgroundImage: `url("${settings.customPrivacyWallpaper}")` }}
                          />
                        )}
                        <button
                          onClick={() => wallpaperInputRef.current?.click()}
                          className="flex items-center gap-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-text)] hover:border-[var(--er-border-strong)] hover:bg-[var(--er-subtle)]"
                        >
                          <Upload className="h-3.5 w-3.5 text-[var(--er-accent)]" />
                          <span>{settings.customPrivacyWallpaper ? '更换壁纸' : '上传壁纸'}</span>
                        </button>
                        {settings.customPrivacyWallpaper && (
                          <button
                            onClick={() => {
                              updateSettings({ customPrivacyWallpaper: '' })
                              pushToast('info', '已恢复默认内置壁纸')
                            }}
                            className="rounded-xl p-1.5 text-[var(--er-text-3)] hover:bg-[var(--er-danger-tint)] hover:text-[var(--er-danger)]"
                            title="清除自定义壁纸"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between border-t border-[var(--er-border)] pt-4">
                      <div>
                        <div className="font-medium text-[var(--er-text)]">结束远程自动锁屏</div>
                        <div className="text-[12px] text-[var(--er-text-3)]">断开远控时自动锁定被控端操作系统</div>
                      </div>
                      <Toggle
                        checked={settings.defaultAutoLock}
                        onChange={(v) => updateSettings({ defaultAutoLock: v })}
                      />
                    </div>

                    <div className="space-y-3">
                      <PrivacyPermissionsChecklist />
                      <div className="rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3.5 py-2.5 text-[11px] text-[var(--er-text-2)]">
                        <div className="font-semibold text-[var(--er-text)]">macOS 锁屏 / LoginWindow 后台无人值守安装</div>
                        <div className="mt-1">
                          执行 <code className="rounded bg-[var(--er-subtle)] px-1.5 py-0.5 font-mono text-[var(--er-accent)]">npm run install:launchd</code> 可安装开机/锁屏常驻服务，支持重启到登录窗后直接远程解锁。
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)] p-4">
                      <div>
                        <div className="font-semibold text-[var(--er-text)]">
                          设备组根 CA、Tailscale 与信任设备已整合至「组网与连接」
                        </div>
                        <div className="mt-0.5 text-[12px] text-[var(--er-text-3)]">
                          包含 6 位快速配对码、二维码加入、隔空发现白名单及永久信任管理
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => openSettings('network')}
                        className="shrink-0 rounded-xl border border-[var(--er-accent)]/40 bg-[var(--er-accent-tint)] px-3 py-1.5 text-[12px] font-semibold text-[var(--er-accent)] hover:opacity-90"
                      >
                        前往组网与连接
                      </button>
                    </div>

                    <div className="rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)] p-4">
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="font-semibold text-[var(--er-text)]">客户端安全锁</div>
                          <div className="text-[12px] text-[var(--er-text-3)]">
                            防止客户端设置被他人修改，保障数据与使用安全
                          </div>
                        </div>
                        {settings.clientSecurityLockEnabled ? (
                          <button
                            onClick={() => {
                              updateSettings({
                                clientSecurityLockEnabled: false,
                                clientSecurityLockPassword: '',
                              })
                              pushToast('info', '已关闭客户端安全锁')
                            }}
                            className="rounded-xl bg-[var(--er-danger)] px-3 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                          >
                            关闭锁定
                          </button>
                        ) : null}
                      </div>
                      {!settings.clientSecurityLockEnabled && (
                        <div className="mt-3 flex gap-2">
                          <input
                            type="password"
                            value={lockPwdInput}
                            onChange={(e) => setLockPwdInput(e.target.value)}
                            placeholder="设置 4 位以上安全密码"
                            className="flex-1 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                          />
                          <button
                            onClick={() => {
                              if (lockPwdInput.length < 4) {
                                pushToast('error', '请设置至少 4 位安全密码')
                                return
                              }
                              updateSettings({
                                clientSecurityLockEnabled: true,
                                clientSecurityLockPassword: lockPwdInput,
                                clientSecurityLockUnlocked: false,
                              })
                              setLockPwdInput('')
                              pushToast('success', '客户端安全锁已启用')
                            }}
                            className="rounded-xl bg-[var(--er-cta-bg)] px-4 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                          >
                            开启锁定
                          </button>
                        </div>
                      )}
                    </div>
                  </>
                )}

                {settingsCategory === 'network' && (
                  <NetworkMeshSettings onRequestDisableProxy={() => setDisableProxyConfirm(true)} />
                )}

                {settingsCategory === 'about' && (
                  <div className="flex flex-col items-center py-6 text-center">
                    <PolarisBrandLockup variant="hero" className="object-center" />
                    <h4 className="sr-only">北极星 · Polaris</h4>
                    <p className="font-metric mt-3 text-[12px] text-[var(--er-text-3)]">
                      Version {updateState?.currentVersion || '1.0.9'} (Obsidian Titanium v2.0) · macOS Universal
                    </p>
                    <p className="mt-3 max-w-md text-[12px] leading-relaxed text-[var(--er-text-2)]">
                      面向专业开发者与协作团队的新一代极简远程桌面工作台，支持 4K 144Hz 硬件串流、四通道控制、Coturn TURN 60fps 加速中继、真彩 4:4:4、防窥遮罩与加密存储。
                    </p>

                    {updateState && (updateState.status === 'available' || updateState.status === 'required' || updateState.download?.phase !== 'idle' || updateState.status === 'latest' || updateState.status === 'rejected') && (
                      <div className="mt-4 w-full max-w-md rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 text-left shadow-[var(--er-card-shadow)]">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {updateState.verifiedSignature === false && updateState.releaseUrl ? (
                              <button
                                type="button"
                                onClick={() => {
                                  if (window.easyRemoteNative?.openPath) {
                                    void window.easyRemoteNative.openPath(updateState.releaseUrl!)
                                  } else {
                                    window.open(updateState.releaseUrl!, '_blank', 'noopener,noreferrer')
                                  }
                                }}
                                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                              >
                                <Download className="h-3.5 w-3.5" />
                                <span>前往 GitHub Release 下载 v{updateState.latestVersion}</span>
                              </button>
                            ) : updateState.download?.phase === 'ready' ? (
                              <CheckCircle2 className="h-4 w-4 text-[var(--er-online)]" />
                            ) : (
                              <ArrowUpCircle className="h-4 w-4 text-[var(--er-accent)]" />
                            )}
                            <span className="text-[12.5px] font-semibold text-[var(--er-text)]">
                              {updateState.statusText}
                            </span>
                          </div>
                          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--er-accent-tint)] px-2 py-0.5 text-[10px] font-semibold text-[var(--er-accent)]">
                            <ShieldCheck className="h-3 w-3" />
                            Ed25519 + 公证
                          </span>
                        </div>

                        {updateState.releaseNotes && (
                          <div className="mt-2 whitespace-pre-line rounded-xl bg-[var(--er-subtle)] p-2.5 text-[11.5px] leading-relaxed text-[var(--er-text-2)]">
                            {updateState.releaseNotes}
                          </div>
                        )}

                        {['downloading', 'verifying_hash', 'verifying_signature', 'installing'].includes(updateState.download?.phase || '') && (
                          <div className="mt-3">
                            <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--er-text-2)]">
                              <span>
                                {updateState.download.phase === 'downloading'
                                  ? '正在断点续传下载 DMG 安装包...'
                                  : updateState.download.phase === 'verifying_hash'
                                    ? '正在校验 SHA-256 完整性...'
                                    : updateState.download.phase === 'verifying_signature'
                                      ? '正在挂载验证 Apple Developer ID 签名...'
                                      : '正在原子替换应用准备重启...'}
                              </span>
                              <span className="font-metric font-semibold text-[var(--er-text)]">
                                {updateState.download.percent || 0}%
                                {updateState.download.totalBytes > 0
                                  ? ` · ${(updateState.download.receivedBytes / 1048576).toFixed(1)}/${(updateState.download.totalBytes / 1048576).toFixed(1)} MB`
                                  : ''}
                              </span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--er-subtle)]">
                              <div
                                className="h-full rounded-full bg-[var(--er-accent)] transition-all duration-200"
                                style={{ width: `${Math.max(4, updateState.download.percent || 0)}%` }}
                              />
                            </div>
                          </div>
                        )}

                        {updateState.download?.phase === 'failed' && updateState.download.error && (
                          <div className="mt-2.5 rounded-xl border border-[var(--er-danger)]/30 bg-[var(--er-danger)]/10 px-3 py-2 text-[11px] text-[var(--er-danger)]">
                            {updateState.download.error}
                          </div>
                        )}

                        {(updateState.status === 'available' || updateState.status === 'required') && (
                          <div className="mt-3 flex flex-wrap gap-2">
                            {updateState.verifiedSignature === false && updateState.releaseUrl ? (
                              <button
                                type="button"
                                onClick={() => {
                                  if (window.easyRemoteNative?.openPath) {
                                    void window.easyRemoteNative.openPath(updateState.releaseUrl!)
                                  } else {
                                    window.open(updateState.releaseUrl!, '_blank', 'noopener,noreferrer')
                                  }
                                }}
                                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                              >
                                <Download className="h-3.5 w-3.5" />
                                <span>前往 GitHub Release 下载 v{updateState.latestVersion}</span>
                              </button>
                            ) : updateState.download?.phase === 'ready' ? (
                              <>
                                <button
                                  type="button"
                                  disabled={installingUpdate}
                                  onClick={async () => {
                                    setInstallingUpdate(true)
                                    try {
                                      const res = await window.easyRemoteNative?.updateInstall?.()
                                      if (!res?.ok) {
                                        pushToast('error', res?.error || '安装更新失败')
                                      } else if ((res.mode === 'finder' || res.mode === 'installer') && res.message) {
                                        pushToast('info', res.message)
                                      }
                                    } finally {
                                      setInstallingUpdate(false)
                                    }
                                  }}
                                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-online)] px-3.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
                                >
                                  <RefreshCw className={`h-3.5 w-3.5 ${installingUpdate ? 'animate-spin' : ''}`} />
                                  <span>{installingUpdate ? '安装中...' : `立即重启安装 v${updateState.latestVersion}`}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    const res = await window.easyRemoteNative?.updateOpenDmg?.()
                                    if (!res?.ok) pushToast('error', res?.error || '打开安装包失败')
                                  }}
                                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                                >
                                  {IS_MAC_UI ? '打开 DMG 手动安装' : '手动运行安装包'}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                disabled={downloadingUpdate || updateState.download?.phase === 'downloading'}
                                onClick={async () => {
                                  setDownloadingUpdate(true)
                                  try {
                                    const res = await window.easyRemoteNative?.updateDownload?.()
                                    if (res?.update) setUpdateState(res.update)
                                    if (!res?.ok) {
                                      pushToast('error', res?.error || '下载更新失败')
                                    } else {
                                      pushToast('success', `v${res.update?.latestVersion || updateState.latestVersion} 下载并校验通过`)
                                    }
                                  } finally {
                                    setDownloadingUpdate(false)
                                  }
                                }}
                                className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-60"
                              >
                                <Download className="h-3.5 w-3.5" />
                                <span>
                                  {downloadingUpdate || updateState.download?.phase === 'downloading'
                                    ? '下载并校验中...'
                                    : `下载更新 v${updateState.latestVersion}`}
                                </span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {!isElectronRuntime && webLatestManifest && (
                      <div className="mt-4 w-full max-w-md rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 text-left">
                        <div className="flex items-center justify-between">
                          <span className="text-[12.5px] font-semibold text-[var(--er-text)]">
                            最新签名发行版：v{webLatestManifest.latestVersion}
                          </span>
                          <a
                            href={webLatestManifest.downloadUrl || DEFAULT_RELEASE_DOWNLOAD_URL}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-cta-text)]"
                          >
                            <Download className="h-3 w-3" />
                            下载 DMG
                          </a>
                        </div>
                        {webLatestManifest.releaseNotes && (
                          <div className="mt-2 whitespace-pre-line text-[11.5px] text-[var(--er-text-2)]">
                            {webLatestManifest.releaseNotes}
                          </div>
                        )}
                      </div>
                    )}

                    {diagnostics && (
                      <div className="mt-4 w-full max-w-md space-y-1 rounded-2xl border border-[var(--er-border)] bg-[var(--er-surface)] p-3.5 text-left text-[11px] text-[var(--er-text-2)]">
                        <div className="font-semibold text-[var(--er-text)]">多进程架构实时诊断</div>
                        <div>Daemon (守护): {diagnostics.daemon?.ok ? `运行中 (PID ${diagnostics.daemon.pid})` : '独立/未启动'}</div>
                        <div>Service (仲裁): {diagnostics.service?.ok ? `运行中 (PID ${diagnostics.service.pid})` : '未启动'}</div>
                        <div>配置目录: <span className="font-mono text-[var(--er-text)]">{diagnostics.dataDir?.baseDir}</span></div>
                        <div>H.265 策略: {diagnostics.streamerPolicy?.allowH265 ? '允许硬件优先' : '已策略降级 H.264'} (v{diagnostics.streamerPolicy?.configVersion})</div>
                      </div>
                    )}
                    {serverHealthInfo && (
                      <div className="mt-3 w-full max-w-md space-y-1 rounded-2xl border border-[var(--er-accent)]/30 bg-[var(--er-accent-tint)] p-3.5 text-left text-[11px] text-[var(--er-accent)]">
                        <div className="font-semibold text-[var(--er-text)]">当前信令服务端在线校验</div>
                        <div>客户端版本: {updateState?.currentVersion || '1.0.9'} · 服务端版本: {serverHealthInfo.version || '未知'}</div>
                        <div>服务类型: {serverHealthInfo.edge || serverHealthInfo.service || 'easyremote-signaling'} · 延迟: {serverHealthInfo.rttMs} ms</div>
                        <div>当前节点在线设备: {serverHealthInfo.clients ?? 0} · TURN 中继: {serverHealthInfo.turnEnabled ? '已启用' : '未启用'}</div>
                      </div>
                    )}
                    <div className="mt-6 flex gap-3">
                      <button
                        disabled={checkingUpdate}
                        onClick={async () => {
                          setCheckingUpdate(true)
                          const st = Date.now()
                          try {
                            const httpBase = getSignalingHttpUrl()
                            const [res, updRes] = await Promise.all([
                              fetchHealth({
                                baseUrl: httpBase,
                                signalingToken: settings.signalingToken,
                                accountToken: settings.account?.token,
                              }),
                              isElectronRuntime && window.easyRemoteNative?.updateCheck
                                ? window.easyRemoteNative.updateCheck({ endpoint: httpBase, trigger: 'manual' })
                                : fetch(`${httpBase}${API_PATHS.UPDATE_MANIFEST}`)
                                    .then(async (r) => (r.ok ? r.json() : null))
                                    .catch(() => null),
                            ])
                            const rttMs = Math.max(1, Date.now() - st)
                            if (res.ok && res.data) {
                              setServerHealthInfo({ ...res.data, rttMs })
                            }
                            if (isElectronRuntime && updRes && 'update' in updRes && updRes.update) {
                              setUpdateState(updRes.update)
                              if (updRes.update.status === 'available' || updRes.update.status === 'required') {
                                pushToast('info', `发现新版本 v${updRes.update.latestVersion}（已通过 Ed25519 验签）`)
                              } else if (updRes.update.status === 'rejected') {
                                pushToast('error', '更新清单签名校验失败，已安全拦截')
                              } else if (res.ok) {
                                pushToast('success', `当前已是最新版 v${updRes.update.currentVersion}（节点延迟 ${rttMs}ms）`)
                              } else {
                                pushToast('warning', updRes.update.statusText)
                              }
                            } else {
                              const manifestPayload = (updRes as any)?.manifest?.payload
                              if (manifestPayload?.latestVersion) {
                                setWebLatestManifest({
                                  latestVersion: manifestPayload.latestVersion,
                                  releaseNotes: manifestPayload.releaseNotes || '',
                                  downloadUrl: manifestPayload.downloadUrl || DEFAULT_RELEASE_DOWNLOAD_URL,
                                })
                              }
                              if (!res.ok) {
                                pushToast(
                                  res.status === 0 ? 'error' : 'warning',
                                  res.status === 0
                                    ? '无法连接当前信令服务端校验版本，请检查网络与节点设置'
                                    : `信令节点校验失败 (HTTP ${res.status})`
                                )
                                return
                              }
                              pushToast(
                                'success',
                                `已连通服务端 v${res.data?.version || '1.0.9'}（${rttMs}ms${manifestPayload?.latestVersion ? ` · 最新客户端 v${manifestPayload.latestVersion}` : ''}）`
                              )
                            }
                          } finally {
                            setCheckingUpdate(false)
                          }
                        }}
                        className="rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90 disabled:opacity-60"
                      >
                        {checkingUpdate ? '检测中...' : '检查更新与节点状态'}
                      </button>
                      <button
                        onClick={async () => {
                          const logDir = diagnostics?.dataDir?.baseDir ? `${diagnostics.dataDir.baseDir}/logs` : '~/.easyremote/logs'
                          if (window.easyRemoteNative?.openPath) {
                            const res = await window.easyRemoteNative.openPath(logDir)
                            if (res?.ok) {
                              pushToast('success', `已打开本地诊断日志目录：${res.path || logDir}`)
                              return
                            }
                          }
                          const summary = diagnostics
                            ? JSON.stringify(diagnostics, null, 2)
                            : JSON.stringify({ version: '1.0.9', signalingUrl: settings.signalingUrl }, null, 2)
                          navigator.clipboard?.writeText(summary)
                          pushToast('success', '已复制实时诊断信息到剪贴板')
                        }}
                        className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-4 py-2 text-[12px] font-medium text-[var(--er-text)] hover:border-[var(--er-border-strong)] hover:bg-[var(--er-hover)]"
                      >
                        打开诊断日志
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {disableProxyConfirm && (
        <div className="er-backdrop-in fixed inset-0 z-[75] flex items-center justify-center bg-black/45 backdrop-blur-sm">
          <div className="er-pop-in w-[340px] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-5 shadow-[var(--er-popover-shadow)]">
            <h4 className="er-t-card text-[var(--er-text)]">确定要停用代理吗?</h4>
            <p className="mt-1.5 text-[12px] text-[var(--er-text-2)]">停用后将恢复直连或本地网络通道。</p>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setDisableProxyConfirm(false)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-4 py-1.5 text-[12px] text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                取消
              </button>
              <button
                onClick={() => {
                  updateSettings({ proxyMode: 'none' })
                  setDisableProxyConfirm(false)
                }}
                className="rounded-xl bg-[var(--er-cta-bg)] px-4 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
