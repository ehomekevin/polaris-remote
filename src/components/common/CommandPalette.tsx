import React, { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, MonitorSmartphone, Moon, Search, Settings, Sun, Users } from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { MOD_KEY } from '../../utils/platformKeys'

export const CommandPalette: React.FC = () => {
  const {
    devices,
    localCodeId,
    setSelectedDeviceId,
    setActiveTab,
    startSession,
    openSettings,
    settings,
    updateSettings,
  } = useApp()

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const isDark = settings.theme === 'dark'

  useEffect(() => {
    const onOpenEvent = () => {
      setOpen(true)
      setQuery('')
      setActiveIndex(0)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setOpen((v) => !v)
        setQuery('')
        setActiveIndex(0)
      } else if (e.key === 'Escape' && open) {
        e.preventDefault()
        setOpen(false)
      }
    }
    window.addEventListener('easyremote:open-cmd', onOpenEvent)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('easyremote:open-cmd', onOpenEvent)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (open) {
      window.setTimeout(() => inputRef.current?.focus(), 20)
    }
  }, [open])

  const actions = useMemo(() => {
    const devItems = devices.map((d) => {
      const code = d.isLocal ? (localCodeId || d.codeId) : d.codeId
      return {
        id: `dev-${d.id}`,
        title: d.isLocal ? `查看本机工作站：${d.name}` : `进入桌面：${d.name}`,
        sub: `${code || '本机节点'} · ${d.specs.osVersion || d.os}`,
        keys: d.status === 'online' && !d.isLocal ? ['↵'] : ['查看'],
        icon: (
          <span
            className={`er-dot ${
              d.status === 'online' ? 'online' : d.status === 'sleeping' ? 'relay' : 'offline'
            }`}
          />
        ),
        run: () => {
          setSelectedDeviceId(d.id)
          setActiveTab('all')
          if (!d.isLocal && d.status === 'online') {
            startSession(d, { mode: 'control' })
          }
        },
      }
    })

    const navItems = [
      {
        id: 'nav-ss',
        title: '前往无线副屏拓扑设置',
        sub: 'CGVirtualDisplay · 空间氛围灯舱',
        keys: [MOD_KEY, 'S'],
        icon: <MonitorSmartphone className="h-3.5 w-3.5 text-[var(--er-accent)]" />,
        run: () => setActiveTab('secondScreen'),
      },
      {
        id: 'nav-assist',
        title: '前往远程协助与智能粘贴',
        sub: '跨账号 9 位设备码与通行证凭据',
        keys: [MOD_KEY, '3'],
        icon: <Users className="h-3.5 w-3.5 text-[var(--er-accent)]" />,
        run: () => setActiveTab('assist'),
      },
      {
        id: 'nav-settings',
        title: '打开偏好与安全设置中心',
        sub: '快捷键、安全锁、网络节点与关于',
        keys: [MOD_KEY, ','],
        icon: <Settings className="h-3.5 w-3.5 text-[var(--er-text-2)]" />,
        run: () => openSettings('general'),
      },
      {
        id: 'nav-theme',
        title: isDark ? '切换为明色陶瓷外观' : '切换为深空暗色外观',
        sub: '实时切换全局工作台外观主题',
        keys: ['主题'],
        icon: isDark ? (
          <Sun className="h-3.5 w-3.5 text-[var(--er-warn)]" />
        ) : (
          <Moon className="h-3.5 w-3.5 text-[var(--er-accent)]" />
        ),
        run: () => updateSettings({ theme: isDark ? 'light' : 'dark' }),
      },
    ]

    const all = [...devItems, ...navItems]
    const q = query.trim().toLowerCase()
    if (!q) return all
    return all.filter(
      (a) => a.title.toLowerCase().includes(q) || a.sub.toLowerCase().includes(q)
    )
  }, [
    devices,
    isDark,
    localCodeId,
    openSettings,
    query,
    setActiveTab,
    setSelectedDeviceId,
    startSession,
    updateSettings,
  ])

  useEffect(() => {
    setActiveIndex(0)
  }, [query, open])

  if (!open) return null

  const clampedIndex = Math.min(activeIndex, Math.max(0, actions.length - 1))

  return (
    <div
      onClick={() => setOpen(false)}
      className="er-backdrop-in fixed inset-0 z-[110] flex items-start justify-center bg-black/45 pt-20 backdrop-blur-sm"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="er-pop-in w-full max-w-[480px] overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)]/95 shadow-[var(--er-popover-shadow)] backdrop-blur-xl"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--er-border)] px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-[var(--er-accent)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                if (actions.length > 0) {
                  setActiveIndex((prev) => (prev + 1) % actions.length)
                }
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                if (actions.length > 0) {
                  setActiveIndex((prev) => (prev - 1 + actions.length) % actions.length)
                }
              } else if (e.key === 'Enter' && actions[clampedIndex]) {
                e.preventDefault()
                actions[clampedIndex].run()
                setOpen(false)
              }
            }}
            placeholder="搜索设备、切换视图或外观主题..."
            className="w-full bg-transparent text-[13.5px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none"
          />
          <kbd className="er-kbd">ESC</kbd>
        </div>

        <div className="max-h-[340px] space-y-1 overflow-y-auto p-2">
          {actions.length === 0 ? (
            <div className="py-10 text-center text-[12.5px] text-[var(--er-text-3)]">
              无匹配指令
            </div>
          ) : (
            actions.map((item, idx) => {
              const selected = idx === clampedIndex
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => {
                    item.run()
                    setOpen(false)
                  }}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition ${
                    selected
                      ? 'bg-[var(--er-accent-tint)] shadow-[inset_0_0_0_0.5px_var(--er-border-strong)]'
                      : 'hover:bg-[var(--er-hover)]'
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                        selected ? 'bg-[var(--er-surface)] shadow-[var(--er-btn-shadow)]' : 'bg-[var(--er-subtle)]'
                      }`}
                    >
                      {item.icon}
                    </span>
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium text-[var(--er-text)]">
                        {item.title}
                      </div>
                      <div className="font-metric truncate text-[11px] text-[var(--er-text-3)]">
                        {item.sub}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {item.keys.map((k) => (
                      <kbd key={k} className="er-kbd">
                        {k}
                      </kbd>
                    ))}
                    <ArrowUpRight
                      className={`h-3.5 w-3.5 transition ${
                        selected ? 'text-[var(--er-accent)]' : 'text-[var(--er-text-3)]'
                      }`}
                    />
                  </div>
                </button>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
