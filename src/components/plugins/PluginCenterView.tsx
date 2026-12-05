import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Cpu,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  HardDrive,
  Laptop,
  Layers,
  Loader2,
  Monitor,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Save,
  Search,
  Settings2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Store,
  Terminal as TerminalIcon,
  Trash2,
  Wifi,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { Device, PluginDiscoveredTarget, PluginSessionView } from '../../types/remote'
import {
  PLUGIN_CATEGORIES,
  PLUGIN_PERMISSION_LABELS,
  PLUGIN_PERMISSIONS,
  type PluginConfigField,
  type PluginManifest,
} from '../../../shared/pluginProtocol.mjs'
import { BUILTIN_PLUGIN_CATALOG } from '../../../shared/pluginCatalog.mjs'
import { RPC_ACTIONS } from '../../../shared/protocol.mjs'
import { normalizeDirectWsUrl } from '../../services/peerTransportPool'

type CenterSubTab = 'installed' | 'marketplace' | 'developer'

interface PluginViewModel extends PluginManifest {
  isBuiltin: boolean
  pluginDir: string
  enabled: boolean
  config: Record<string, any>
  approvedPermissions: string[]
  source: string
  installedAt: number
  processRunning: boolean
  activeSessionCount: number
}

interface PluginLogEntry {
  ts: number
  level: string
  message: string
}

const CategoryIcon: React.FC<{ category: string; className?: string }> = ({
  category,
  className = 'h-4 w-4',
}) => {
  switch (category) {
    case 'app-remote':
      return <Bot className={className} />
    case 'mobile':
      return <Smartphone className={className} />
    case 'kvm-web':
      return <Cpu className={className} />
    case 'desktop-protocol':
      return <Monitor className={className} />
    case 'machine-headless':
      return <TerminalIcon className={className} />
    default:
      return <Code2 className={className} />
  }
}

export const PluginCenterView: React.FC = () => {
  const {
    devices,
    pluginTargetDeviceId,
    preferredPluginId,
    openPluginSession,
    requestDeviceRpc,
    startSession,
    peerPoolEntries,
    pushToast,
  } = useApp()

  const controllableNodes = useMemo(
    () =>
      devices.filter(
        (d) =>
          d.isLocal ||
          (d.isLivePeer && (d.status === 'online' || d.status === 'controlled')) ||
          Boolean(d.directWsUrl && d.status !== 'offline')
      ),
    [devices]
  )

  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => {
    return pluginTargetDeviceId || devices.find((d) => d.isLocal)?.id || devices[0]?.id || ''
  })

  useEffect(() => {
    if (pluginTargetDeviceId && controllableNodes.some((d) => d.id === pluginTargetDeviceId)) {
      setSelectedDeviceId(pluginTargetDeviceId)
    } else if (
      !controllableNodes.some((d) => d.id === selectedDeviceId) &&
      controllableNodes.length > 0
    ) {
      setSelectedDeviceId(
        controllableNodes.find((d) => d.isLocal)?.id || controllableNodes[0].id
      )
    }
  }, [pluginTargetDeviceId, controllableNodes, selectedDeviceId])

  const activeNode: Device | undefined = useMemo(
    () =>
      controllableNodes.find((d) => d.id === selectedDeviceId) ||
      controllableNodes.find((d) => d.isLocal) ||
      controllableNodes[0],
    [controllableNodes, selectedDeviceId]
  )

  const isLocalNode = Boolean(activeNode?.isLocal)
  const isElectron = Boolean(window.easyRemoteNative?.isElectron)

  const [subTab, setSubTab] = useState<CenterSubTab>('installed')
  const [plugins, setPlugins] = useState<PluginViewModel[]>([])
  const [selectedPluginId, setSelectedPluginId] = useState<string>('polaris.app.remote')
  const [loadingPlugins, setLoadingPlugins] = useState(false)
  const [needsTrustAuth, setNeedsTrustAuth] = useState(false)

  const [healthState, setHealthState] = useState<{
    status: string
    summary: string
    loading: boolean
  }>({ status: 'unknown', summary: '待检测', loading: false })

  const [targets, setTargets] = useState<PluginDiscoveredTarget[]>([])
  const [discovering, setDiscovering] = useState(false)
  const [screenCapturePreflight, setScreenCapturePreflight] = useState<boolean | null>(null)
  const [quickConnectInput, setQuickConnectInput] = useState('')
  const [connectingTargetId, setConnectingTargetId] = useState<string | null>(null)

  const [configOpen, setConfigOpen] = useState(false)
  const [configDraft, setConfigDraft] = useState<Record<string, any>>({})
  const [jsonTextDrafts, setJsonTextDrafts] = useState<Record<string, string>>({})
  const [savingConfig, setSavingConfig] = useState(false)

  const [logsOpen, setLogsOpen] = useState(false)
  const [logs, setLogs] = useState<PluginLogEntry[]>([])

  // Marketplace states
  const [catalog, setCatalog] = useState<any[]>(BUILTIN_PLUGIN_CATALOG)
  const [catalogRemoteFetched, setCatalogRemoteFetched] = useState(false)
  const [loadingCatalog, setLoadingCatalog] = useState(false)
  const [marketSearch, setMarketSearch] = useState('')
  const [marketCategory, setMarketCategory] = useState<string>('all')
  const [installSourceType, setInstallSourceType] = useState<'github' | 'local'>('github')
  const [installSourceInput, setInstallSourceInput] = useState('')
  const [installing, setInstalling] = useState(false)

  // Developer scaffold wizard states
  const [devId, setDevId] = useState('dev.my.screen')
  const [devName, setDevName] = useState('我的万能远控插件')
  const [devDesc, setDevDesc] = useState('通过 Polaris PUPP v1 协议远控任意设备、窗口或屏幕')
  const [devCategory, setDevCategory] = useState('custom')
  const [devDriverType, setDevDriverType] = useState<'stdio-driver' | 'webview-bridge'>('stdio-driver')
  const [devRuntime, setDevRuntime] = useState<'node' | 'python3'>('node')
  const [devTargetUrl, setDevTargetUrl] = useState('http://127.0.0.1:8080')
  const [devPerms, setDevPerms] = useState<string[]>(['screen-capture', 'input-control', 'network'])
  const [scaffolding, setScaffolding] = useState(false)

  const selectedPlugin = useMemo(
    () => plugins.find((p) => p.id === selectedPluginId) || plugins[0] || null,
    [plugins, selectedPluginId]
  )

  const invokeNodePluginRpc = useCallback(
    async <T = any>(
      localFn: (() => Promise<T>) | undefined,
      remoteAction: string,
      payload: Record<string, any> = {}
    ): Promise<T> => {
      if (!activeNode) {
        throw new Error('当前没有可用的受控节点')
      }
      if (activeNode.isLocal) {
        if (!localFn) {
          throw new Error('当前运行环境（非桌面宿主）不支持直接调用本机插件，请在上方选择在线桌面节点')
        }
        return localFn()
      }
      return requestDeviceRpc<T>(activeNode, remoteAction, payload)
    },
    [activeNode, requestDeviceRpc]
  )

  const refreshPlugins = useCallback(
    async (preferId?: string) => {
      if (!activeNode) return
      setLoadingPlugins(true)
      setNeedsTrustAuth(false)
      try {
        const res: any = await invokeNodePluginRpc(
          window.easyRemoteNative?.pluginList ? () => window.easyRemoteNative!.pluginList!() : undefined,
          RPC_ACTIONS.PLUGIN_LIST
        )
        const list: PluginViewModel[] = Array.isArray(res?.plugins) ? res.plugins : []
        setPlugins(list)
        const targetSelect =
          preferId ||
          (preferredPluginId && list.some((p) => p.id === preferredPluginId) ? preferredPluginId : '') ||
          (list.some((p) => p.id === selectedPluginId) ? selectedPluginId : '') ||
          (list.some((p) => p.id === 'polaris.app.remote') ? 'polaris.app.remote' : list[0]?.id || '')
        if (targetSelect) {
          setSelectedPluginId(targetSelect)
        }
      } catch (err: any) {
        const msg = String(err?.message || err)
        if (msg.includes('NEED_PEER_TRUST') || msg.includes('未授权')) {
          setNeedsTrustAuth(true)
        } else {
          pushToast('warning', `获取插件列表失败：${msg}`)
        }
        setPlugins([])
      } finally {
        setLoadingPlugins(false)
      }
    },
    [activeNode, invokeNodePluginRpc, preferredPluginId, selectedPluginId, pushToast]
  )

  useEffect(() => {
    void refreshPlugins()
  }, [activeNode?.id])

  useEffect(() => {
    if (preferredPluginId && plugins.some((p) => p.id === preferredPluginId)) {
      setSelectedPluginId(preferredPluginId)
    }
  }, [preferredPluginId, plugins])

  const checkHealthAndDiscover = useCallback(
    async (plugin: PluginViewModel | null) => {
      if (!plugin || !activeNode) return
      if (!plugin.enabled) {
        setHealthState({ status: 'disabled', summary: '插件已禁用，点击右上开关即可启用', loading: false })
        setTargets([])
        return
      }
      setHealthState((prev) => ({ ...prev, loading: true }))
      setDiscovering(true)
      try {
        const [hRes, dRes]: [any, any] = await Promise.all([
          invokeNodePluginRpc(
            window.easyRemoteNative?.pluginHealth
              ? () => window.easyRemoteNative!.pluginHealth!(plugin.id)
              : undefined,
            RPC_ACTIONS.PLUGIN_HEALTH,
            { pluginId: plugin.id }
          ).catch((e) => ({ ok: false, status: 'error', summary: e?.message || '检测失败' })),
          invokeNodePluginRpc(
            window.easyRemoteNative?.pluginDiscover
              ? () => window.easyRemoteNative!.pluginDiscover!(plugin.id)
              : undefined,
            RPC_ACTIONS.PLUGIN_DISCOVER,
            { pluginId: plugin.id }
          ).catch((e) => ({ ok: false, targets: [], error: e?.message || '扫描失败' })),
        ])

        setHealthState({
          status: String(hRes?.status || (hRes?.ok ? 'ready' : 'error')),
          summary: String(hRes?.summary || hRes?.error || (hRes?.ok ? '插件运行就绪' : '驱动状态异常')),
          loading: false,
        })
        if (typeof dRes?.screenCapturePreflight === 'boolean') {
          setScreenCapturePreflight(dRes.screenCapturePreflight)
        } else {
          setScreenCapturePreflight(null)
        }
        setTargets(Array.isArray(dRes?.targets) ? dRes.targets : [])
      } finally {
        setDiscovering(false)
      }
    },
    [activeNode, invokeNodePluginRpc]
  )

  useEffect(() => {
    if (!selectedPlugin) return
    setConfigDraft({ ...(selectedPlugin.config || {}) })
    const jsonMap: Record<string, string> = {}
    for (const field of selectedPlugin.configSchema || []) {
      if (field.type === 'json') {
        try {
          jsonMap[field.key] = JSON.stringify(selectedPlugin.config?.[field.key] ?? field.default ?? [], null, 2)
        } catch {
          jsonMap[field.key] = '[]'
        }
      }
    }
    setJsonTextDrafts(jsonMap)
    setQuickConnectInput('')
    void checkHealthAndDiscover(selectedPlugin)
  }, [selectedPlugin?.id, selectedPlugin?.enabled, activeNode?.id])

  // Local plugin logs subscription
  useEffect(() => {
    if (!logsOpen || !selectedPlugin || !isLocalNode || !isElectron) return
    window.easyRemoteNative
      ?.pluginLogs?.(selectedPlugin.id)
      .then((res: any) => {
        if (Array.isArray(res?.logs)) setLogs(res.logs)
      })
      .catch(() => {})

    const unsub = window.easyRemoteNative?.onPluginLog?.((entry) => {
      if (entry?.pluginId === selectedPlugin.id) {
        setLogs((prev) => [...prev.slice(-149), { ts: entry.ts, level: entry.level, message: entry.message }])
      }
    })
    return () => {
      unsub?.()
    }
  }, [logsOpen, selectedPlugin?.id, isLocalNode, isElectron])

  const loadMarketplace = useCallback(async () => {
    if (!isElectron || !window.easyRemoteNative?.pluginCatalog) {
      setCatalog(BUILTIN_PLUGIN_CATALOG)
      return
    }
    setLoadingCatalog(true)
    try {
      const res: any = await window.easyRemoteNative.pluginCatalog({})
      if (Array.isArray(res?.plugins)) {
        setCatalog(res.plugins)
        setCatalogRemoteFetched(Boolean(res.remoteFetched))
      }
    } catch {
      setCatalog(BUILTIN_PLUGIN_CATALOG)
    } finally {
      setLoadingCatalog(false)
    }
  }, [isElectron])

  useEffect(() => {
    if (subTab === 'marketplace') {
      void loadMarketplace()
    }
  }, [subTab, loadMarketplace])

  const handleToggleEnabled = async (plugin: PluginViewModel) => {
    try {
      const res: any = await invokeNodePluginRpc(
        window.easyRemoteNative?.pluginSetEnabled
          ? () => window.easyRemoteNative!.pluginSetEnabled!(plugin.id, !plugin.enabled, plugin.permissions)
          : undefined,
        RPC_ACTIONS.PLUGIN_SET_ENABLED,
        {
          pluginId: plugin.id,
          enabled: !plugin.enabled,
          approvedPermissions: plugin.permissions,
        }
      )
      if (res?.ok) {
        pushToast('success', `${plugin.enabled ? '已停用' : '已启用'}插件「${plugin.name}」`)
        await refreshPlugins(plugin.id)
      }
    } catch (err: any) {
      pushToast('error', `切换状态失败：${err?.message || err}`)
    }
  }

  const handleSaveConfig = async () => {
    if (!selectedPlugin) return
    const nextPatch: Record<string, any> = { ...configDraft }
    for (const field of selectedPlugin.configSchema || []) {
      if (field.type === 'json' && jsonTextDrafts[field.key] !== undefined) {
        try {
          nextPatch[field.key] = JSON.parse(jsonTextDrafts[field.key])
        } catch {
          pushToast('error', `配置项「${field.label}」不是合法的 JSON 格式`)
          return
        }
      }
    }
    setSavingConfig(true)
    try {
      const res: any = await invokeNodePluginRpc(
        window.easyRemoteNative?.pluginSaveConfig
          ? () => window.easyRemoteNative!.pluginSaveConfig!(selectedPlugin.id, nextPatch)
          : undefined,
        RPC_ACTIONS.PLUGIN_SAVE_CONFIG,
        { pluginId: selectedPlugin.id, configPatch: nextPatch }
      )
      if (res?.ok) {
        pushToast('success', `已保存「${selectedPlugin.name}」配置`)
        await refreshPlugins(selectedPlugin.id)
        if (res.plugin) {
          await checkHealthAndDiscover(res.plugin)
        }
      } else {
        pushToast('error', res?.error || '保存配置失败')
      }
    } catch (err: any) {
      pushToast('error', `保存配置失败：${err?.message || err}`)
    } finally {
      setSavingConfig(false)
    }
  }

  const startTargetSession = async (target: PluginDiscoveredTarget) => {
    if (!selectedPlugin || !activeNode) return
    setConnectingTargetId(target.id)
    try {
      const res: any = await invokeNodePluginRpc(
        window.easyRemoteNative?.pluginSessionStart
          ? () =>
              window.easyRemoteNative!.pluginSessionStart!(selectedPlugin.id, {
                ...target,
                targetId: target.id,
              })
          : undefined,
        RPC_ACTIONS.PLUGIN_SESSION_START,
        {
          ...target,
          pluginId: selectedPlugin.id,
          targetId: target.id,
        }
      )
      if (!res?.ok || !res?.sessionId) {
        pushToast('error', res?.error || '启动插件远控会话失败')
        return
      }
      const resolvedClientId =
        activeNode.clientId ||
        (activeNode.directWsUrl
          ? peerPoolEntries.find(
              (e) => normalizeDirectWsUrl(e.wsUrl) === normalizeDirectWsUrl(activeNode.directWsUrl!)
            )?.hostClientId
          : undefined)
      const view: PluginSessionView = {
        sessionId: String(res.sessionId),
        pluginId: selectedPlugin.id,
        pluginName: selectedPlugin.name,
        targetId: String(target.id),
        targetName: String(target.name || res.title || target.id),
        deviceId: activeNode.id,
        deviceName: activeNode.name,
        clientId: resolvedClientId,
        isLocal: Boolean(activeNode.isLocal),
        streamMode: (res.streamMode || selectedPlugin.streamMode || 'frames') as any,
        transport: res.transport || target.transport,
        url: res.url || target.url,
        width: res.width || target.width,
        height: res.height || target.height,
        quickActions: selectedPlugin.quickActions || [],
      }
      openPluginSession(view)
    } catch (err: any) {
      pushToast('error', `建立插件控制会话失败：${err?.message || err}`)
    } finally {
      setConnectingTargetId(null)
    }
  }

  const handleQuickConnect = async () => {
    if (!selectedPlugin || !quickConnectInput.trim()) return
    const val = quickConnectInput.trim()
    if (selectedPlugin.driverType === 'webview-bridge') {
      const normalizedUrl = /^https?:\/\//i.test(val) ? val : `http://${val}`
      await startTargetSession({
        id: `quick_${Date.now()}`,
        name: normalizedUrl,
        kind: 'webview',
        status: 'online',
        transport: 'webview',
        url: normalizedUrl,
      })
      return
    }
    setDiscovering(true)
    try {
      const res: any = await invokeNodePluginRpc(
        window.easyRemoteNative?.pluginLaunch
          ? () => window.easyRemoteNative!.pluginLaunch!(selectedPlugin.id, { input: val })
          : undefined,
        RPC_ACTIONS.PLUGIN_LAUNCH,
        { pluginId: selectedPlugin.id, input: val }
      )
      if (res?.ok && res?.target) {
        await startTargetSession(res.target)
      } else if (res?.ok) {
        pushToast('success', res?.message || '已触发连接/启动')
        await checkHealthAndDiscover(selectedPlugin)
      } else {
        pushToast('error', res?.error || '快捷直连失败')
      }
    } catch (err: any) {
      pushToast('error', `快捷直连失败：${err?.message || err}`)
    } finally {
      setDiscovering(false)
    }
  }

  const handleLaunchAppCdp = async (target: PluginDiscoveredTarget) => {
    if (!selectedPlugin) return
    setConnectingTargetId(target.id)
    try {
      const res: any = await invokeNodePluginRpc(
        window.easyRemoteNative?.pluginLaunch
          ? () =>
              window.easyRemoteNative!.pluginLaunch!(selectedPlugin.id, {
                appPath: target.appPath,
                appName: target.appName || target.name,
                cdpMode: true,
              })
          : undefined,
        RPC_ACTIONS.PLUGIN_LAUNCH,
        {
          pluginId: selectedPlugin.id,
          appPath: target.appPath,
          appName: target.appName || target.name,
          cdpMode: true,
        }
      )
      if (res?.ok) {
        pushToast(
          'success',
          `已启动「${target.appName || target.name}」${res.cdpPort ? ` (CDP 端口 ${res.cdpPort})` : ''}，正在刷新可接管窗口...`
        )
        window.setTimeout(() => {
          void checkHealthAndDiscover(selectedPlugin)
        }, 1200)
      } else {
        pushToast('error', res?.error || '以 CDP 模式启动失败')
      }
    } catch (err: any) {
      pushToast('error', `启动失败：${err?.message || err}`)
    } finally {
      setConnectingTargetId(null)
    }
  }

  const handleReloadPlugin = async () => {
    if (!selectedPlugin || !isLocalNode || !isElectron) return
    const res: any = await window.easyRemoteNative?.pluginReload?.(selectedPlugin.id)
    if (res?.ok) {
      pushToast('success', `已热重载「${selectedPlugin.name}」`)
      await refreshPlugins(selectedPlugin.id)
      await checkHealthAndDiscover(res.plugin || selectedPlugin)
    }
  }

  const handleUninstallPlugin = async () => {
    if (!selectedPlugin || selectedPlugin.isBuiltin || !isLocalNode || !isElectron) return
    const res: any = await window.easyRemoteNative?.pluginUninstall?.(selectedPlugin.id)
    if (res?.ok) {
      pushToast('success', `已卸载插件「${selectedPlugin.name}」`)
      await refreshPlugins('polaris.app.remote')
    } else {
      pushToast('error', res?.error || '卸载失败')
    }
  }

  const handleInstallExternal = async () => {
    if (!isElectron || !window.easyRemoteNative?.pluginInstall) {
      pushToast('warning', '安装新插件需在 Polaris 桌面客户端中执行')
      return
    }
    const clean = installSourceInput.trim()
    if (!clean) {
      pushToast('warning', installSourceType === 'github' ? '请输入 GitHub 仓库（如 owner/repo）' : '请输入本地插件目录路径')
      return
    }
    setInstalling(true)
    try {
      const res: any = await window.easyRemoteNative.pluginInstall({
        sourceType: installSourceType,
        source: clean,
      })
      if (res?.ok && res?.plugin) {
        pushToast('success', `插件「${res.plugin.name}」安装成功`)
        setInstallSourceInput('')
        await refreshPlugins(res.plugin.id)
        setSubTab('installed')
      } else {
        pushToast('error', res?.error || '安装失败')
      }
    } catch (err: any) {
      pushToast('error', `安装异常：${err?.message || err}`)
    } finally {
      setInstalling(false)
    }
  }

  const handleScaffoldSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!isElectron || !window.easyRemoteNative?.pluginScaffold) {
      pushToast('warning', '脚手架生成请在 Polaris 桌面客户端中使用，或运行 cli init 命令')
      return
    }
    setScaffolding(true)
    try {
      const res: any = await window.easyRemoteNative.pluginScaffold({
        id: devId.trim(),
        name: devName.trim(),
        description: devDesc.trim(),
        category: devCategory,
        driverType: devDriverType,
        runtime: devRuntime,
        permissions: devPerms,
        targetUrl: devTargetUrl.trim(),
      })
      if (res?.ok && res?.plugin) {
        pushToast('success', `插件脚手架生成成功！目录：${res.pluginDir}`)
        await refreshPlugins(res.plugin.id)
        setSubTab('installed')
      } else {
        pushToast('error', res?.error || '生成失败，请检查插件 ID 和字段格式')
      }
    } catch (err: any) {
      pushToast('error', `生成失败：${err?.message || err}`)
    } finally {
      setScaffolding(false)
    }
  }

  const runningAppTargets = useMemo(
    () => targets.filter((t) => t.status !== 'installed'),
    [targets]
  )
  const installedAppTargets = useMemo(
    () => targets.filter((t) => t.status === 'installed'),
    [targets]
  )

  const filteredCatalog = useMemo(() => {
    const q = marketSearch.trim().toLowerCase()
    return catalog.filter((item) => {
      if (marketCategory !== 'all' && item.category !== marketCategory) return false
      if (!q) return true
      const haystack = `${item.id} ${item.name} ${item.description} ${(item.tags || []).join(' ')}`.toLowerCase()
      return haystack.includes(q)
    })
  }, [catalog, marketCategory, marketSearch])

  const renderConfigField = (field: PluginConfigField) => {
    const value = configDraft[field.key] ?? field.default
    if (field.type === 'boolean') {
      return (
        <label key={field.key} className="flex items-start justify-between gap-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2.5">
          <div>
            <div className="text-[12.5px] font-medium text-[var(--er-text)]">{field.label}</div>
            {field.description && <div className="mt-0.5 text-[11px] text-[var(--er-text-3)]">{field.description}</div>}
          </div>
          <input
            type="checkbox"
            checked={Boolean(value)}
            onChange={(e) => setConfigDraft((prev) => ({ ...prev, [field.key]: e.target.checked }))}
            className="mt-1 h-4 w-4 accent-[var(--er-accent)]"
          />
        </label>
      )
    }
    if (field.type === 'json') {
      return (
        <div key={field.key} className="space-y-1.5">
          <div className="text-[12px] font-medium text-[var(--er-text)]">{field.label}</div>
          {field.description && <div className="text-[11px] text-[var(--er-text-3)]">{field.description}</div>}
          <textarea
            rows={4}
            value={jsonTextDrafts[field.key] ?? ''}
            onChange={(e) => setJsonTextDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))}
            className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-2 font-mono text-[11.5px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
          />
        </div>
      )
    }
    return (
      <div key={field.key} className="space-y-1">
        <label className="block text-[12px] font-medium text-[var(--er-text)]">{field.label}</label>
        {field.description && <div className="text-[11px] text-[var(--er-text-3)]">{field.description}</div>}
        <input
          type={field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text'}
          value={value ?? ''}
          placeholder={field.placeholder || ''}
          onChange={(e) =>
            setConfigDraft((prev) => ({
              ...prev,
              [field.key]: field.type === 'number' ? Number(e.target.value) : e.target.value,
            }))
          }
          className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12.5px] text-[var(--er-text)] outline-none focus:border-[var(--er-accent)]"
        />
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--er-bg)] text-[var(--er-text)]">
      {/* Header Bar */}
      <header className="shrink-0 border-b border-[var(--er-border)] bg-[var(--er-surface)] px-5 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <span className="inline-flex h-7 w-7 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
                <Sparkles className="h-4 w-4" />
              </span>
              <h1 className="text-[16px] font-semibold tracking-tight">插件中心与万能远控</h1>
              <span className="rounded-full border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--er-text-2)]">
                PUPP v1 开放协议
              </span>
            </div>
            <p className="mt-0.5 text-[12px] text-[var(--er-text-3)]">
              像远控 Chrome 一样独立控制 Claude / Codex / Orca / T3 等任意软件，或通过开放插件控制手机、KVM 与任何设备屏幕
            </p>
          </div>

          {/* Target Node Selector + SubTab Switch */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex items-center gap-1.5 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5">
              {isLocalNode ? (
                <Laptop className="h-3.5 w-3.5 text-[var(--er-accent)]" />
              ) : (
                <Wifi className="h-3.5 w-3.5 text-emerald-500" />
              )}
              <span className="text-[11px] text-[var(--er-text-3)]">控制节点</span>
              <select
                value={activeNode?.id || ''}
                onChange={(e) => setSelectedDeviceId(e.target.value)}
                className="bg-transparent text-[12px] font-medium text-[var(--er-text)] outline-none"
              >
                {controllableNodes.map((node) => {
                  const routeLabel =
                    node.transportBadge === 'lan'
                      ? '局域网直连'
                      : node.transportBadge === 'tailscale'
                        ? 'Tailscale 专线'
                        : '云端在线'
                  const stateSuffix = node.status === 'controlled' ? ' · 远控中' : ''
                  return (
                    <option key={node.id} value={node.id}>
                      {node.isLocal ? `本机 (${node.name})` : `${node.name} (${routeLabel}${stateSuffix})`}
                    </option>
                  )
                })}
              </select>
            </div>

            <div className="flex rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] p-0.5 text-[12px]">
              {[
                { id: 'installed' as const, label: '已安装与发现', icon: <Layers className="h-3.5 w-3.5" /> },
                { id: 'marketplace' as const, label: '插件市场', icon: <Store className="h-3.5 w-3.5" /> },
                { id: 'developer' as const, label: '开发者工作台', icon: <Code2 className="h-3.5 w-3.5" /> },
              ].map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setSubTab(t.id)}
                  className={`flex items-center gap-1.5 rounded-[10px] px-3 py-1 font-medium transition ${
                    subTab === t.id
                      ? 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)] shadow-sm'
                      : 'text-[var(--er-text-2)] hover:text-[var(--er-text)]'
                  }`}
                >
                  {t.icon}
                  <span>{t.label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      </header>

      {/* Main Content */}
      {subTab === 'installed' && (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Left Rail: Installed Plugins */}
          <aside className="flex w-72 shrink-0 flex-col border-r border-[var(--er-border)] bg-[var(--er-surface)]/70">
            <div className="flex items-center justify-between border-b border-[var(--er-border)] px-3.5 py-2.5">
              <span className="text-[11.5px] font-semibold text-[var(--er-text-2)]">
                可用插件 ({plugins.length})
              </span>
              <button
                type="button"
                onClick={() => void refreshPlugins()}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] text-[var(--er-text-2)] hover:bg-[var(--er-hover)]"
              >
                <RefreshCw className={`h-3 w-3 ${loadingPlugins ? 'animate-spin' : ''}`} />
                刷新
              </button>
            </div>

            <div className="flex-1 space-y-1.5 overflow-y-auto p-2.5">
              {!isLocalNode && !needsTrustAuth && (
                <div className="mb-2 rounded-xl border border-emerald-500/25 bg-emerald-500/8 px-2.5 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                  正在通过{activeNode?.transportBadge === 'lan' ? '局域网直连 PeerChannel' : activeNode?.transportBadge === 'tailscale' ? 'Tailscale 专线' : '信令/P2P'}调用「{activeNode?.name}」宿主上的插件能力
                </div>
              )}
              {!isLocalNode && needsTrustAuth && activeNode && (
                <div className="mb-2 space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-[11.5px] text-amber-700 dark:text-amber-300">
                  <div className="font-semibold">首次直连需对端确认授权</div>
                  <div>「{activeNode.name}」尚未与本机完成双向永久信任，发起一次只读授权即可解锁其插件与远程操控。</div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => startSession(activeNode, { mode: 'view' })}
                      className="rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1 text-[11px] font-semibold text-[var(--er-cta-text)] hover:opacity-90"
                    >
                      发起双向信任授权
                    </button>
                    <button
                      type="button"
                      onClick={() => void refreshPlugins()}
                      className="rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2.5 py-1 text-[11px] text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                    >
                      授权后重试
                    </button>
                  </div>
                </div>
              )}

              {plugins.map((plugin) => {
                const active = selectedPlugin?.id === plugin.id
                const isAiHighlight = plugin.id === 'polaris.app.remote'
                return (
                  <button
                    key={plugin.id}
                    type="button"
                    onClick={() => setSelectedPluginId(plugin.id)}
                    className={`w-full rounded-xl border p-2.5 text-left transition ${
                      active
                        ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)]/60 shadow-sm'
                        : 'border-[var(--er-border)] bg-[var(--er-surface)] hover:border-[var(--er-border-strong)] hover:bg-[var(--er-hover)]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                            isAiHighlight
                              ? 'bg-sky-500/15 text-sky-600'
                              : 'bg-[var(--er-bg)] text-[var(--er-text-2)]'
                          }`}
                        >
                          <CategoryIcon category={plugin.category} className="h-3.5 w-3.5" />
                        </span>
                        <div className="min-w-0">
                          <div className="truncate text-[12.5px] font-semibold text-[var(--er-text)]">
                            {plugin.name}
                          </div>
                          <div className="flex items-center gap-1.5 text-[10.5px] text-[var(--er-text-3)]">
                            <span className="truncate">{plugin.id}</span>
                          </div>
                        </div>
                      </div>
                      <span
                        className={`mt-1 h-2 w-2 shrink-0 rounded-full ${
                          plugin.enabled ? 'bg-emerald-500' : 'bg-slate-400'
                        }`}
                        title={plugin.enabled ? '已启用' : '已停用'}
                      />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1">
                      {plugin.isBuiltin ? (
                        <span className="rounded-md bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                          官方内置
                        </span>
                      ) : (
                        <span className="rounded-md bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                          扩展插件
                        </span>
                      )}
                      <span className="rounded-md bg-[var(--er-bg)] px-1.5 py-0.5 text-[10px] text-[var(--er-text-3)]">
                        {plugin.driverType === 'webview-bridge' ? 'WebView' : plugin.runtime}
                      </span>
                      {plugin.activeSessionCount > 0 && (
                        <span className="rounded-md bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          {plugin.activeSessionCount} 会话
                        </span>
                      )}
                    </div>
                  </button>
                )
              })}

              {plugins.length === 0 && !loadingPlugins && (
                <div className="rounded-xl border border-dashed border-[var(--er-border-strong)] p-4 text-center text-[12px] text-[var(--er-text-3)]">
                  暂未加载插件。如当前运行在纯网页环境，请在顶部切换至在线的桌面宿主节点。
                </div>
              )}
            </div>
          </aside>

          {/* Right Panel: Plugin Inspector & Target Discovery */}
          <section className="flex-1 overflow-y-auto p-5">
            {selectedPlugin ? (
              <div className="mx-auto max-w-5xl space-y-4">
                {/* Plugin Header Card */}
                <div className="rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 shadow-sm">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-[16px] font-semibold">{selectedPlugin.name}</h2>
                        <span className="rounded-full bg-[var(--er-bg)] px-2 py-0.5 font-mono text-[11px] text-[var(--er-text-2)]">
                          v{selectedPlugin.version}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                            healthState.status === 'ready'
                              ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                              : healthState.status === 'disabled'
                                ? 'bg-slate-500/12 text-slate-600 dark:text-slate-300'
                                : 'bg-amber-500/12 text-amber-700 dark:text-amber-300'
                          }`}
                        >
                          <Activity className={`h-3 w-3 ${healthState.loading ? 'animate-pulse' : ''}`} />
                          <span>{healthState.summary}</span>
                        </span>
                      </div>
                      <p className="text-[12.5px] text-[var(--er-text-2)]">{selectedPlugin.description}</p>
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        {selectedPlugin.permissions.map((perm) => (
                          <span
                            key={perm}
                            title={PLUGIN_PERMISSION_LABELS[perm]?.desc || perm}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--er-border)] bg-[var(--er-bg)] px-2 py-0.5 text-[10.5px] text-[var(--er-text-2)]"
                          >
                            <ShieldCheck className="h-3 w-3 text-[var(--er-accent)]" />
                            {PLUGIN_PERMISSION_LABELS[perm]?.label || perm}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleEnabled(selectedPlugin)}
                        className={`rounded-xl px-3 py-1.5 text-[12px] font-medium transition ${
                          selectedPlugin.enabled
                            ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                            : 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)]'
                        }`}
                      >
                        {selectedPlugin.enabled ? '已启用（点击停用）' : '立即启用'}
                      </button>

                      {isLocalNode && isElectron && (
                        <>
                          <button
                            type="button"
                            onClick={() => void handleReloadPlugin()}
                            className="inline-flex items-center gap-1 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[12px] text-[var(--er-text-2)] hover:bg-[var(--er-hover)]"
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            热重载
                          </button>
                          <button
                            type="button"
                            onClick={() => void window.easyRemoteNative?.pluginOpenDir?.(selectedPlugin.id)}
                            className="inline-flex items-center gap-1 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[12px] text-[var(--er-text-2)] hover:bg-[var(--er-hover)]"
                          >
                            <FolderOpen className="h-3.5 w-3.5" />
                            目录
                          </button>
                          <button
                            type="button"
                            onClick={() => setLogsOpen((v) => !v)}
                            className="inline-flex items-center gap-1 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[12px] text-[var(--er-text-2)] hover:bg-[var(--er-hover)]"
                          >
                            日志
                          </button>
                          {!selectedPlugin.isBuiltin && (
                            <button
                              type="button"
                              onClick={() => void handleUninstallPlugin()}
                              className="inline-flex items-center gap-1 rounded-xl border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-[12px] text-rose-600 hover:bg-rose-500/20"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              卸载
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                </div>

                {/* Permission notice if SCK needs Screen Recording */}
                {selectedPlugin.id === 'polaris.app.remote' && screenCapturePreflight === false && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-[12px] text-amber-800 dark:text-amber-200">
                    <span>
                      本节点尚未授予「屏幕录制」权限：CDP 调试端口应用可正常无干扰控制，原生窗口抓帧需先在系统设置中开启屏幕录制授权。
                    </span>
                    {isLocalNode && isElectron && (
                      <button
                        type="button"
                        onClick={() => void window.easyRemoteNative?.openScreenRecordingSettings?.()}
                        className="rounded-lg bg-amber-600 px-3 py-1 text-[11.5px] font-medium text-white hover:bg-amber-700"
                      >
                        打开系统授权设置
                      </button>
                    )}
                  </div>
                )}

                {/* Quick Launch / Direct Connect Input */}
                {(selectedPlugin.launchHint || selectedPlugin.driverType === 'webview-bridge') && (
                  <div className="flex flex-wrap items-center gap-2 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-4 py-3">
                    <Rocket className="h-4 w-4 shrink-0 text-[var(--er-accent)]" />
                    <input
                      type="text"
                      value={quickConnectInput}
                      onChange={(e) => setQuickConnectInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void handleQuickConnect()
                      }}
                      placeholder={
                        selectedPlugin.launchHint ||
                        '输入 Web 控制台 / PiKVM / noVNC 地址（如 http://192.168.1.20）并直连'
                      }
                      className="min-w-[240px] flex-1 bg-transparent text-[12.5px] text-[var(--er-text)] outline-none placeholder:text-[var(--er-text-3)]"
                    />
                    <button
                      type="button"
                      disabled={discovering || !quickConnectInput.trim()}
                      onClick={() => void handleQuickConnect()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-1.5 text-[12px] font-medium text-[var(--er-cta-text)] disabled:opacity-45"
                    >
                      <Play className="h-3.5 w-3.5" />
                      立即直连
                    </button>
                  </div>
                )}

                {/* Discovered Targets */}
                <div className="rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 shadow-sm">
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-[13.5px] font-semibold">
                        可远控目标 ({targets.length})
                      </h3>
                      <p className="text-[11px] text-[var(--er-text-3)]">
                        {selectedPlugin.id === 'polaris.app.remote'
                          ? '优先展示 AI 软件与运行中窗口；开启 CDP 的应用支持零抢占本机鼠标后台操作'
                          : '点击任意目标即可打开独立低延迟交互窗口'}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={discovering || !selectedPlugin.enabled}
                      onClick={() => void checkHealthAndDiscover(selectedPlugin)}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)] disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${discovering ? 'animate-spin' : ''}`} />
                      重新扫描
                    </button>
                  </div>

                  {discovering && targets.length === 0 ? (
                    <div className="flex items-center justify-center gap-2 py-10 text-[12.5px] text-[var(--er-text-3)]">
                      <Loader2 className="h-4 w-4 animate-spin" />
                      正在扫描可远控窗口与设备...
                    </div>
                  ) : targets.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--er-border-strong)] px-4 py-8 text-center text-[12.5px] text-[var(--er-text-3)]">
                      当前未发现可直接连接的目标。你可以先在下方配置目标参数，或使用上方快捷直连框接入。
                    </div>
                  ) : selectedPlugin.id === 'polaris.app.remote' ? (
                    <div className="space-y-4">
                      {/* Running Windows / CDP Targets */}
                      <div>
                        <div className="mb-2 flex items-center gap-2 text-[11.5px] font-semibold text-[var(--er-text-2)]">
                          <span>AI 软件与运行中窗口 ({runningAppTargets.length})</span>
                        </div>
                        <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                          {runningAppTargets.map((target) => {
                            const isCdp = target.transport === 'cdp'
                            const busy = connectingTargetId === target.id
                            return (
                              <div
                                key={target.id}
                                className="flex items-center justify-between gap-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3 transition hover:border-[var(--er-accent)]/50"
                              >
                                <div className="min-w-0 space-y-1">
                                  <div className="flex items-center gap-1.5">
                                    {target.isAiPriority && (
                                      <span className="rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                                        AI 优先
                                      </span>
                                    )}
                                    <span
                                      className={`rounded-md px-1.5 py-0.5 text-[10px] font-medium ${
                                        isCdp
                                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                          : 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300'
                                      }`}
                                    >
                                      {isCdp ? 'CDP 零抢占' : '单窗口直采'}
                                    </span>
                                    <span className="truncate text-[12.5px] font-semibold text-[var(--er-text)]">
                                      {target.name}
                                    </span>
                                  </div>
                                  <div className="truncate text-[11px] text-[var(--er-text-3)]">
                                    {target.description || target.url || target.appName}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void startTargetSession(target)}
                                  className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--er-cta-text)] hover:opacity-90 disabled:opacity-50"
                                >
                                  {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                                  连接操控
                                </button>
                              </div>
                            )
                          })}
                        </div>
                      </div>

                      {/* Installed Apps Ready to Launch */}
                      {installedAppTargets.length > 0 && (
                        <div>
                          <div className="mb-2 flex items-center gap-2 text-[11.5px] font-semibold text-[var(--er-text-2)]">
                            <span>本机已安装应用（一键拉起并接管 · {installedAppTargets.length}）</span>
                          </div>
                          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
                            {installedAppTargets.map((target) => {
                              const busy = connectingTargetId === target.id
                              return (
                                <div
                                  key={target.id}
                                  className="flex items-center justify-between gap-2 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2.5"
                                >
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      {target.isAiPriority && (
                                        <span className="rounded-md bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-700 dark:text-sky-300">
                                          AI
                                        </span>
                                      )}
                                      <span className="truncate text-[12.5px] font-medium">{target.name}</span>
                                    </div>
                                    <div className="truncate text-[10.5px] text-[var(--er-text-3)]">
                                      {target.appPath || target.description}
                                    </div>
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleLaunchAppCdp(target)}
                                      title="附带 --remote-debugging-port 启动，支持后台不抢本机鼠标"
                                      className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                                    >
                                      CDP 启动
                                    </button>
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void startTargetSession(target)}
                                      className="rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
                                    >
                                      启动并连接
                                    </button>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
                      {targets.map((target) => {
                        const busy = connectingTargetId === target.id
                        return (
                          <div
                            key={target.id}
                            className="flex items-center justify-between gap-3 rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3"
                          >
                            <div className="min-w-0 space-y-1">
                              <div className="flex items-center gap-1.5">
                                <span
                                  className={`h-2 w-2 rounded-full ${
                                    target.status === 'offline' ? 'bg-slate-400' : 'bg-emerald-500'
                                  }`}
                                />
                                <span className="truncate text-[12.5px] font-semibold">{target.name}</span>
                                {target.transport && (
                                  <span className="rounded-md bg-[var(--er-surface)] px-1.5 py-0.5 text-[10px] text-[var(--er-text-3)]">
                                    {target.transport}
                                  </span>
                                )}
                              </div>
                              <div className="truncate text-[11px] text-[var(--er-text-3)]">
                                {target.description || target.url || target.id}
                              </div>
                            </div>
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void startTargetSession(target)}
                              className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--er-cta-text)] hover:opacity-90 disabled:opacity-50"
                            >
                              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                              连接操控
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Plugin Config Accordion */}
                {selectedPlugin.configSchema?.length > 0 && (
                  <div className="rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)]">
                    <button
                      type="button"
                      onClick={() => setConfigOpen((v) => !v)}
                      className="flex w-full items-center justify-between px-4 py-3 text-left"
                    >
                      <div className="flex items-center gap-2 text-[13px] font-semibold">
                        <Settings2 className="h-4 w-4 text-[var(--er-accent)]" />
                        <span>插件参数配置 ({selectedPlugin.configSchema.length})</span>
                      </div>
                      {configOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
                    </button>
                    {configOpen && (
                      <div className="space-y-3 border-t border-[var(--er-border)] p-4">
                        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                          {selectedPlugin.configSchema.map((field) => renderConfigField(field))}
                        </div>
                        <div className="flex justify-end">
                          <button
                            type="button"
                            disabled={savingConfig}
                            onClick={() => void handleSaveConfig()}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-4 py-1.5 text-[12px] font-medium text-[var(--er-cta-text)] disabled:opacity-50"
                          >
                            <Save className="h-3.5 w-3.5" />
                            {savingConfig ? '保存中...' : '保存并应用配置'}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Live Logs Drawer */}
                {logsOpen && (
                  <div className="rounded-2xl border border-[var(--er-border-strong)] bg-slate-950 p-4 text-slate-200">
                    <div className="mb-2 flex items-center justify-between text-[12px]">
                      <span className="font-semibold">插件运行日志 · {selectedPlugin.id}</span>
                      <button
                        type="button"
                        onClick={() => setLogs([])}
                        className="rounded-md bg-slate-800 px-2 py-0.5 text-[11px] hover:bg-slate-700"
                      >
                        清空
                      </button>
                    </div>
                    <div className="max-h-52 space-y-1 overflow-y-auto font-mono text-[11px]">
                      {logs.length === 0 ? (
                        <div className="text-slate-500">暂无日志输出</div>
                      ) : (
                        logs.map((item, idx) => (
                          <div key={idx} className={item.level === 'error' ? 'text-rose-400' : 'text-slate-300'}>
                            [{new Date(item.ts).toLocaleTimeString()}] [{item.level}] {item.message}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </section>
        </div>
      )}

      {/* Marketplace Sub-Tab */}
      {subTab === 'marketplace' && (
        <div className="flex-1 overflow-y-auto p-5">
          <div className="mx-auto max-w-5xl space-y-4">
            {/* Install from GitHub or Local Path */}
            <div className="rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 shadow-sm">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Download className="h-4 w-4 text-[var(--er-accent)]" />
                  <h2 className="text-[13.5px] font-semibold">从 GitHub 仓库或本地目录安装第三方插件</h2>
                </div>
                <div className="flex rounded-lg border border-[var(--er-border)] bg-[var(--er-bg)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setInstallSourceType('github')}
                    className={`rounded-md px-2.5 py-0.5 font-medium ${
                      installSourceType === 'github' ? 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)]' : 'text-[var(--er-text-2)]'
                    }`}
                  >
                    GitHub 仓库
                  </button>
                  <button
                    type="button"
                    onClick={() => setInstallSourceType('local')}
                    className={`rounded-md px-2.5 py-0.5 font-medium ${
                      installSourceType === 'local' ? 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)]' : 'text-[var(--er-text-2)]'
                    }`}
                  >
                    本地目录
                  </button>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={installSourceInput}
                  onChange={(e) => setInstallSourceInput(e.target.value)}
                  placeholder={
                    installSourceType === 'github'
                      ? '输入 owner/repo 或 https://github.com/owner/repo（支持 #branch）'
                      : '输入包含 polaris-plugin.json 的本地文件夹绝对路径'
                  }
                  className="min-w-[240px] flex-1 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-2 text-[12.5px] outline-none focus:border-[var(--er-accent)]"
                />
                <button
                  type="button"
                  disabled={installing || !installSourceInput.trim()}
                  onClick={() => void handleInstallExternal()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] px-4 py-2 text-[12px] font-medium text-[var(--er-cta-text)] disabled:opacity-45"
                >
                  {installing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                  安装并启用
                </button>
              </div>
            </div>

            {/* Search & Category Filter */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setMarketCategory('all')}
                  className={`rounded-full px-3 py-1 text-[11.5px] font-medium ${
                    marketCategory === 'all'
                      ? 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)]'
                      : 'border border-[var(--er-border)] bg-[var(--er-surface)] text-[var(--er-text-2)]'
                  }`}
                >
                  全部能力
                </button>
                {PLUGIN_CATEGORIES.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setMarketCategory(cat.id)}
                    className={`rounded-full px-3 py-1 text-[11.5px] font-medium ${
                      marketCategory === cat.id
                        ? 'bg-[var(--er-cta-bg)] text-[var(--er-cta-text)]'
                        : 'border border-[var(--er-border)] bg-[var(--er-surface)] text-[var(--er-text-2)]'
                    }`}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-2 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-3 py-1.5">
                <Search className="h-3.5 w-3.5 text-[var(--er-text-3)]" />
                <input
                  type="text"
                  value={marketSearch}
                  onChange={(e) => setMarketSearch(e.target.value)}
                  placeholder="搜索插件名称、协议或硬件..."
                  className="w-44 bg-transparent text-[12px] outline-none"
                />
                {loadingCatalog && <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--er-accent)]" />}
              </div>
            </div>

            <div className="text-[11px] text-[var(--er-text-3)]">
              索引来源：{catalogRemoteFetched ? 'Polaris 官方云端插件仓库 (已在线同步)' : '内置离线官方仓库与开发模板'}
            </div>

            {/* Catalog Grid */}
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {filteredCatalog.map((entry) => {
                const isInstalled = Boolean(entry.installed || plugins.some((p) => p.id === entry.id))
                const isTemplate = entry.installKind === 'scaffold-template'
                return (
                  <div
                    key={entry.id}
                    className="flex flex-col justify-between rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-4 shadow-sm"
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5">
                          <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--er-accent-tint)] text-[var(--er-accent)]">
                            <CategoryIcon category={entry.category} className="h-4.5 w-4.5" />
                          </span>
                          <div>
                            <div className="text-[13.5px] font-semibold">{entry.name}</div>
                            <div className="text-[11px] text-[var(--er-text-3)]">
                              {entry.author} · v{entry.version}
                            </div>
                          </div>
                        </div>
                        {isInstalled ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                            <CheckCircle2 className="h-3 w-3" />
                            已就绪
                          </span>
                        ) : (
                          <span className="rounded-full bg-violet-500/12 px-2 py-0.5 text-[10.5px] font-medium text-violet-700 dark:text-violet-300">
                            {isTemplate ? '开发模板' : '社区插件'}
                          </span>
                        )}
                      </div>

                      <p className="text-[12px] leading-relaxed text-[var(--er-text-2)]">{entry.description}</p>

                      {Array.isArray(entry.tags) && entry.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {entry.tags.map((tag: string) => (
                            <span
                              key={tag}
                              className="rounded-md bg-[var(--er-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--er-text-2)]"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="mt-4 flex items-center justify-between border-t border-[var(--er-border)] pt-3">
                      <span className="font-mono text-[10.5px] text-[var(--er-text-3)]">{entry.id}</span>
                      {isInstalled ? (
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPluginId(entry.id)
                            setSubTab('installed')
                          }}
                          className="rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--er-cta-text)]"
                        >
                          打开使用
                        </button>
                      ) : entry.sourceUrl ? (
                        <button
                          type="button"
                          onClick={() => {
                            setInstallSourceType('github')
                            setInstallSourceInput(String(entry.sourceUrl))
                          }}
                          className="inline-flex items-center gap-1 rounded-xl bg-[var(--er-cta-bg)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--er-cta-text)]"
                        >
                          <Download className="h-3.5 w-3.5" />
                          一键安装
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => {
                            setDevId(entry.id.replace(/^community\./, 'dev.'))
                            setDevName(entry.name.replace(/模板$/, ''))
                            setDevDesc(entry.description)
                            setDevCategory(entry.category || 'custom')
                            setDevDriverType(entry.driverType === 'webview-bridge' ? 'webview-bridge' : 'stdio-driver')
                            setDevRuntime(entry.runtime === 'python3' ? 'python3' : 'node')
                            setDevPerms(Array.isArray(entry.permissions) ? entry.permissions : ['screen-capture', 'input-control'])
                            setSubTab('developer')
                          }}
                          className="inline-flex items-center gap-1 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[11.5px] font-medium hover:bg-[var(--er-hover)]"
                        >
                          <Code2 className="h-3.5 w-3.5" />
                          生成此模板骨架
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}

      {/* Developer Workbench Sub-Tab */}
      {subTab === 'developer' && (
        <div className="flex-1 overflow-y-auto p-5">
          <div className="mx-auto grid max-w-5xl grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Left: Interactive Scaffold Generator */}
            <form
              onSubmit={handleScaffoldSubmit}
              className="space-y-3.5 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-5 shadow-sm lg:col-span-7"
            >
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="text-[14.5px] font-semibold">一键生成开发者插件脚手架</h2>
                  <p className="text-[11.5px] text-[var(--er-text-3)]">
                    生成即包含完整的 polaris-plugin.json 与可立即测试推流的驱动代码
                  </p>
                </div>
                {isElectron && (
                  <button
                    type="button"
                    onClick={() => void window.easyRemoteNative?.pluginOpenDir?.()}
                    className="inline-flex items-center gap-1 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1 text-[11.5px] hover:bg-[var(--er-hover)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    打开插件目录
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[12px] font-medium">插件唯一 ID</label>
                  <input
                    type="text"
                    required
                    value={devId}
                    onChange={(e) => setDevId(e.target.value)}
                    placeholder="例如 dev.my.capture"
                    className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 font-mono text-[12px] outline-none focus:border-[var(--er-accent)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium">插件显示名称</label>
                  <input
                    type="text"
                    required
                    value={devName}
                    onChange={(e) => setDevName(e.target.value)}
                    className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] outline-none focus:border-[var(--er-accent)]"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[12px] font-medium">能力描述</label>
                <input
                  type="text"
                  value={devDesc}
                  onChange={(e) => setDevDesc(e.target.value)}
                  className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-3 py-1.5 text-[12px] outline-none focus:border-[var(--er-accent)]"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[12px] font-medium">能力分类</label>
                  <select
                    value={devCategory}
                    onChange={(e) => setDevCategory(e.target.value)}
                    className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[12px] outline-none"
                  >
                    {PLUGIN_CATEGORIES.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[12px] font-medium">驱动模型</label>
                  <select
                    value={devDriverType}
                    onChange={(e) => setDevDriverType(e.target.value as any)}
                    className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[12px] outline-none"
                  >
                    <option value="stdio-driver">外部进程驱动 (stdio JSON-RPC)</option>
                    <option value="webview-bridge">WebView 控制台桥接 (零代码)</option>
                  </select>
                </div>
                {devDriverType === 'stdio-driver' ? (
                  <div>
                    <label className="mb-1 block text-[12px] font-medium">运行语言</label>
                    <select
                      value={devRuntime}
                      onChange={(e) => setDevRuntime(e.target.value as any)}
                      className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[12px] outline-none"
                    >
                      <option value="node">Node.js (driver.mjs)</option>
                      <option value="python3">Python 3 (driver.py)</option>
                    </select>
                  </div>
                ) : (
                  <div>
                    <label className="mb-1 block text-[12px] font-medium">默认目标 URL</label>
                    <input
                      type="text"
                      value={devTargetUrl}
                      onChange={(e) => setDevTargetUrl(e.target.value)}
                      className="w-full rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-bg)] px-2.5 py-1.5 text-[12px] outline-none"
                    />
                  </div>
                )}
              </div>

              <div>
                <div className="mb-1.5 text-[12px] font-medium">声明系统权限</div>
                <div className="flex flex-wrap gap-1.5">
                  {PLUGIN_PERMISSIONS.map((perm) => {
                    const checked = devPerms.includes(perm)
                    return (
                      <button
                        key={perm}
                        type="button"
                        onClick={() =>
                          setDevPerms((prev) =>
                            checked ? prev.filter((p) => p !== perm) : [...prev, perm]
                          )
                        }
                        className={`rounded-lg border px-2.5 py-1 text-[11px] transition ${
                          checked
                            ? 'border-[var(--er-accent)] bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                            : 'border-[var(--er-border)] bg-[var(--er-bg)] text-[var(--er-text-2)]'
                        }`}
                      >
                        {PLUGIN_PERMISSION_LABELS[perm]?.label || perm}
                      </button>
                    )
                  })}
                </div>
              </div>

              <button
                type="submit"
                disabled={scaffolding}
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--er-cta-bg)] py-2 text-[12.5px] font-semibold text-[var(--er-cta-text)] hover:opacity-90 disabled:opacity-50"
              >
                {scaffolding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                生成并立即装载测试
              </button>
            </form>

            {/* Right: PUPP v1 Protocol Quick Reference */}
            <div className="space-y-3 rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-5 shadow-sm lg:col-span-5">
              <div className="flex items-center gap-2">
                <HardDrive className="h-4 w-4 text-[var(--er-accent)]" />
                <h3 className="text-[14px] font-semibold">PUPP v1 协议速览</h3>
              </div>
              <p className="text-[12px] text-[var(--er-text-2)]">
                任何语言（Node.js / Python / Rust / Go）只要通过 stdin/stdout 换行 JSON-RPC 2.0 实现以下方法，即可接入 Polaris 并自动拥有跨网点 P2P 中继能力：
              </p>
              <div className="space-y-1.5 rounded-xl bg-slate-950 p-3 font-mono text-[11px] text-slate-200">
                <div><span className="text-sky-400">plugin.health</span> → 返回驱动就绪状态</div>
                <div><span className="text-sky-400">plugin.discover</span> → 返回可操控目标列表</div>
                <div><span className="text-sky-400">plugin.launch</span> → 启动目标应用/设备连接</div>
                <div><span className="text-emerald-400">session.start</span> → 开启帧/终端会话</div>
                <div><span className="text-amber-300">session.frame</span> → 推送 base64 dataUrl 画面</div>
                <div><span className="text-amber-300">session.terminal</span> → 推送 PTY 字符流</div>
                <div><span className="text-violet-300">session.input</span> → 接收归一化键鼠/触控事件</div>
                <div><span className="text-violet-300">session.action</span> → 执行快捷动作按钮</div>
                <div><span className="text-rose-300">session.stop</span> → 关闭会话并清理资源</div>
              </div>
              <div className="rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] p-3 text-[11.5px] text-[var(--er-text-2)]">
                <div className="font-semibold text-[var(--er-text)]">CLI 开发者命令行</div>
                <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-[var(--er-text-2)]">
                  node cli/easyremote-cli.mjs plugin list{'\n'}
                  node cli/easyremote-cli.mjs plugin init dev.my.screen
                </pre>
              </div>
              <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--er-text-3)]">
                <Globe className="h-3.5 w-3.5" />
                <span>完整规范文档位于仓库 docs/PLUGIN_SDK.md</span>
                <ExternalLink className="h-3 w-3" />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
