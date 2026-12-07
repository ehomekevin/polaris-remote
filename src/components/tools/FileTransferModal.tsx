import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  Copy,
  Download,
  Edit3,
  File,
  Folder,
  FolderPlus,
  HardDrive,
  Pause,
  Play,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { useApp } from '../../context/AppContext'
import { FileNode } from '../../types/remote'
import {
  advanceTransferCheckpoint,
  createTransferCheckpoint,
  executeChunkWithRetry,
} from '../../../shared/resumableTransfer.mjs'

function formatSize(bytes: number): string {
  if (bytes === 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function uint8ToBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 8192))
  }
  return btoa(bin)
}

function base64ToUint8(base64: string): Uint8Array {
  const bin = atob(base64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** Parent of a host path in either style: /Volumes/share/x, C:\\Users\\x or \\\\host\\share\\x. */
function parentDirOf(dir: string): string {
  const win = /\\/.test(dir) && !dir.includes('/')
  const sep = win ? '\\' : '/'
  const parts = dir.split(sep)
  if (win && dir.startsWith('\\\\')) {
    // UNC: keep \\host\share as the top.
    return parts.length > 4 ? parts.slice(0, -1).join(sep) : dir
  }
  if (win) return parts.length > 2 ? parts.slice(0, -1).join(sep) : `${parts[0]}\\`
  return parts.slice(0, -1).join(sep) || '/'
}

export const FileTransferModal: React.FC = () => {
  const {
    fileTransferDeviceId,
    fileTransferStart,
    closeFileTransfer,
    findDevice,
    settings,
    localFiles,
    remoteFiles,
    transferTasks,
    enqueueTransfer,
    updateTransferTask,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    getTransferStatus,
    clearCompletedTransfers,
    requestRemoteRpc,
    pushToast,
  } = useApp()

  const [localPath, setLocalPath] = useState<string[]>([])
  const [remotePath, setRemotePath] = useState<string[]>([])
  const [realLocalDir, setRealLocalDir] = useState<string>('~')
  const [realRemoteDir, setRealRemoteDir] = useState<string>('~')
  const [realLocalList, setRealLocalList] = useState<FileNode[] | null>(null)
  const [realRemoteList, setRealRemoteList] = useState<FileNode[] | null>(null)
  const [remoteTruncated, setRemoteTruncated] = useState<number>(0)

  const [localSelected, setLocalSelected] = useState<string[]>([])
  const [remoteSelected, setRemoteSelected] = useState<string[]>([])
  const [searchLocal, setSearchLocal] = useState('')
  const [searchRemote, setSearchRemote] = useState('')
  const [conflictModal, setConflictModal] = useState<{
    file: FileNode
    direction: 'upload' | 'download'
  } | null>(null)
  const [newFolderSide, setNewFolderSide] = useState<null | 'local' | 'remote'>(null)
  const [newFolderName, setNewFolderName] = useState('')
  const [renamingItem, setRenamingItem] = useState<{
    side: 'local' | 'remote'
    id: string
    name: string
  } | null>(null)
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
    side: 'local' | 'remote'
    item: FileNode
  } | null>(null)
  const browserUploadRef = useRef<HTMLInputElement>(null)

  const device = findDevice(fileTransferDeviceId)
  const isRealLocal = Boolean(window.easyRemoteNative?.isElectron)
  const isRealRemote = Boolean(device?.isLivePeer && device?.clientId && device?.capabilities?.realFs)

  const loadRealLocal = async (dir: string, silentFallbackHome = false) => {
    const bridge = window.easyRemoteNative
    if (!bridge) return
    try {
      const res = await bridge.fsList(dir)
      setRealLocalDir(res.path)
      setRealLocalList(res.items)
    } catch (err: any) {
      if (silentFallbackHome && dir !== '~') {
        await loadRealLocal('~', false)
        return
      }
      pushToast('error', `读取本地目录失败：${err?.message || '未知错误'}`)
    }
  }

  const loadRealRemote = async (dir: string) => {
    if (!device?.clientId) return
    try {
      const res = await requestRemoteRpc<{ path: string; items: FileNode[]; truncated?: boolean; total?: number }>(
        device.clientId,
        'fs:list',
        { path: dir }
      )
      setRealRemoteDir(res.path)
      setRealRemoteList(res.items)
      setRemoteTruncated(res.truncated ? Number(res.total) || 0 : 0)
    } catch (err: any) {
      pushToast('error', `读取远端目录失败：${err?.message || '无权限'}`)
    }
  }

  useEffect(() => {
    if (!fileTransferDeviceId || !device) return
    if (isRealLocal) {
      const initialDir = settings.fileReceiveDir?.trim() || '~'
      loadRealLocal(initialDir, true)
    } else setRealLocalList(null)
    if (isRealRemote) loadRealRemote(fileTransferStart?.remoteDir || '~')
    else setRealRemoteList(null)
  }, [fileTransferDeviceId, device?.id, fileTransferStart?.remoteDir])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setContextMenu(null)
    }
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKey)
    }
  }, [contextMenu])

  const resolveList = (root: FileNode[], path: string[]): FileNode[] => {
    let curr = root
    for (const seg of path) {
      const found = curr.find((n) => n.isDir && n.name === seg)
      if (!found?.children) return []
      curr = found.children
    }
    return curr
  }

  const currentLocal = useMemo(() => {
    const src = realLocalList ?? resolveList(localFiles, localPath)
    return src.filter((f) => f.name.toLowerCase().includes(searchLocal.toLowerCase()))
  }, [localFiles, localPath, realLocalList, searchLocal])

  const currentRemote = useMemo(() => {
    const src = realRemoteList ?? resolveList(remoteFiles, remotePath)
    return src.filter((f) => f.name.toLowerCase().includes(searchRemote.toLowerCase()))
  }, [realRemoteList, remoteFiles, remotePath, searchRemote])

  if (!fileTransferDeviceId || !device) return null

  const insertFileIntoTree = (
    tree: FileNode[],
    path: string[],
    node: FileNode,
    strategy: 'override' | 'reserve'
  ): FileNode[] => {
    if (path.length === 0) {
      const exists = tree.find((f) => f.name === node.name)
      if (exists && strategy === 'override') {
        return tree.map((f) => (f.name === node.name ? node : f))
      }
      if (exists && strategy === 'reserve') {
        return [...tree, { ...node, id: `${node.id}_copy`, name: `${node.name} (副本)` }]
      }
      return [node, ...tree]
    }
    return tree.map((f) =>
      f.isDir && f.name === path[0]
        ? { ...f, children: insertFileIntoTree(f.children ?? [], path.slice(1), node, strategy) }
        : f
    )
  }

  const waitIfPausedOrCancelled = async (taskId: string): Promise<'running' | 'cancelled'> => {
    while (true) {
      const st = getTransferStatus(taskId)
      if (st === 'cancelled') return 'cancelled'
      if (st === 'running') return 'running'
      await new Promise((r) => setTimeout(r, 120))
    }
  }

  const executeTransfer = async (
    file: FileNode,
    direction: 'upload' | 'download',
    strategy: 'override' | 'reserve' = 'override'
  ) => {
    const CHUNK_SIZE = 128 * 1024
    const conflictMode = strategy === 'override' ? 'overwrite' : 'rename'

    // 1. Real Electron -> Remote Electron upload (single file OR recursive folder)
    if (direction === 'upload' && isRealLocal && isRealRemote && device.clientId && window.easyRemoteNative) {
      let taskId = ''
      try {
        if (file.isDir && window.easyRemoteNative.fsListRecursive) {
          const listing = await window.easyRemoteNative.fsListRecursive(file.id)
          const totalBytes = listing.files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0)
          taskId = enqueueTransfer(file.name, 'upload', totalBytes, realRemoteDir, false, {
            isFolder: true,
            isRealTransfer: true,
          })
          await requestRemoteRpc(device.clientId, 'fs:mkdir', {
            parentDir: realRemoteDir,
            name: listing.rootName,
          })
          for (const emptyRel of listing.emptyDirs || []) {
            const parts = emptyRel.split('/').filter(Boolean)
            let parent = `${realRemoteDir.replace(/\/$/, '')}/${listing.rootName}`
            for (const seg of parts) {
              await requestRemoteRpc(device.clientId, 'fs:mkdir', { parentDir: parent, name: seg })
              parent = `${parent}/${seg}`
            }
          }
          let uploadedTotal = 0
          const startedAt = Date.now()
          for (const entry of listing.files) {
            if ((await waitIfPausedOrCancelled(taskId)) === 'cancelled') return
            const subTxId = `${taskId}_${Math.random().toString(36).slice(2, 6)}`
            const relSubdir = entry.relSubdir ? `${listing.rootName}/${entry.relSubdir}` : listing.rootName
            const initRes = await requestRemoteRpc<{ offset?: number; skipped?: boolean }>(
              device.clientId,
              'fs:transfer_init',
              {
                transferId: subTxId,
                targetDir: realRemoteDir,
                relSubdir,
                fileName: entry.name,
                totalBytes: entry.sizeBytes,
                conflict: conflictMode,
              }
            )
            if (!initRes?.skipped) {
              let offset = Number(initRes?.offset || 0)
              let checkpoint = createTransferCheckpoint({
                transferId: subTxId,
                fileName: entry.name,
                fileSize: entry.sizeBytes,
                chunkSize: CHUNK_SIZE,
              })
              let chunkIdx = Math.floor(offset / CHUNK_SIZE)
              while (true) {
                if ((await waitIfPausedOrCancelled(taskId)) === 'cancelled') return
                const chunk = await window.easyRemoteNative.fsRead(entry.fullPath, offset, CHUNK_SIZE)
                await executeChunkWithRetry(
                  () =>
                    requestRemoteRpc(device.clientId!, 'fs:transfer_chunk', {
                      transferId: subTxId,
                      offset,
                      base64: chunk.base64,
                    }),
                  { isAborted: () => getTransferStatus(taskId) === 'cancelled' }
                )
                const prevAcked = checkpoint.bytesAcked
                const adv = Math.min(CHUNK_SIZE, Math.max(0, chunk.sizeBytes - offset))
                checkpoint = advanceTransferCheckpoint(checkpoint, chunkIdx++, adv)
                const delta = Math.max(adv, checkpoint.bytesAcked - prevAcked)
                offset += adv
                uploadedTotal += delta
                const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000)
                const speed = Number((uploadedTotal / 1048576 / elapsedSec).toFixed(1))
                const pct = totalBytes > 0 ? Math.min(99, Math.round((uploadedTotal / totalBytes) * 100)) : 99
                updateTransferTask(taskId, { progress: pct, speedMBps: speed })
                if (chunk.eof || offset >= chunk.sizeBytes) break
              }
              await requestRemoteRpc(device.clientId, 'fs:transfer_complete', { transferId: subTxId })
            }
          }
          updateTransferTask(taskId, { progress: 100, speedMBps: 0, status: 'done' })
          loadRealRemote(realRemoteDir)
          pushToast('success', `已发送文件夹「${file.name}」（共 ${listing.files.length} 个文件）`)
          return
        }

        const totalBytes = file.sizeBytes || 0
        taskId = enqueueTransfer(file.name, 'upload', totalBytes, realRemoteDir, false, {
          isRealTransfer: true,
        })
        const initRes = await requestRemoteRpc<{ offset?: number; skipped?: boolean }>(
          device.clientId,
          'fs:transfer_init',
          {
            transferId: taskId,
            targetDir: realRemoteDir,
            fileName: file.name,
            totalBytes,
            conflict: conflictMode,
          }
        )
        if (!initRes?.skipped) {
          let offset = Number(initRes?.offset || 0)
          let checkpoint = createTransferCheckpoint({
            transferId: taskId,
            fileName: file.name,
            fileSize: totalBytes,
            chunkSize: CHUNK_SIZE,
          })
          let chunkIdx = Math.floor(offset / CHUNK_SIZE)
          const startedAt = Date.now()
          while (true) {
            if ((await waitIfPausedOrCancelled(taskId)) === 'cancelled') return
            const chunk = await window.easyRemoteNative.fsRead(file.id, offset, CHUNK_SIZE)
            await executeChunkWithRetry(
              () =>
                requestRemoteRpc(device.clientId!, 'fs:transfer_chunk', {
                  transferId: taskId,
                  offset,
                  base64: chunk.base64,
                }),
              { isAborted: () => getTransferStatus(taskId) === 'cancelled' }
            )
            const adv = Math.min(CHUNK_SIZE, Math.max(0, chunk.sizeBytes - offset))
            checkpoint = advanceTransferCheckpoint(checkpoint, chunkIdx++, adv)
            offset += adv
            const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000)
            const speed = Number((checkpoint.bytesAcked / 1048576 / elapsedSec).toFixed(1))
            const pct = chunk.sizeBytes > 0 ? Math.min(99, Math.round((offset / chunk.sizeBytes) * 100)) : 99
            updateTransferTask(taskId, { progress: pct, speedMBps: speed })
            if (chunk.eof || offset >= chunk.sizeBytes) break
          }
          await requestRemoteRpc(device.clientId, 'fs:transfer_complete', { transferId: taskId })
        }
        updateTransferTask(taskId, { progress: 100, speedMBps: 0, status: 'done' })
        loadRealRemote(realRemoteDir)
        pushToast('success', `已分块发送真实文件「${file.name}」`)
        return
      } catch (err: any) {
        if (taskId) updateTransferTask(taskId, { status: 'cancelled', speedMBps: 0 })
        pushToast('error', `真实发送失败：${err?.message || '未知错误'}`)
        return
      }
    }

    // 2. Real Remote -> Local download (chunked >30MB support + recursive folders)
    if (direction === 'download' && isRealRemote && device.clientId) {
      let taskId = ''
      try {
        if (file.isDir) {
          if (!isRealLocal || !window.easyRemoteNative) {
            pushToast('warning', '浏览器模式暂不支持整文件夹下载，请使用桌面客户端')
            return
          }
          const listing = await requestRemoteRpc<{
            rootName: string
            files: Array<{ relSubdir: string; name: string; fullPath: string; sizeBytes: number }>
            emptyDirs: string[]
          }>(device.clientId, 'fs:list_recursive', { path: file.id })
          const totalBytes = listing.files.reduce((sum, f) => sum + (f.sizeBytes || 0), 0)
          taskId = enqueueTransfer(file.name, 'download', totalBytes, realLocalDir, false, {
            isFolder: true,
            isRealTransfer: true,
          })
          await window.easyRemoteNative.fsMkdir(realLocalDir, listing.rootName)
          for (const emptyRel of listing.emptyDirs || []) {
            const parts = emptyRel.split('/').filter(Boolean)
            let parent = `${realLocalDir.replace(/\/$/, '')}/${listing.rootName}`
            for (const seg of parts) {
              await window.easyRemoteNative.fsMkdir(parent, seg)
              parent = `${parent}/${seg}`
            }
          }
          let downloadedTotal = 0
          const startedAt = Date.now()
          for (const entry of listing.files) {
            if ((await waitIfPausedOrCancelled(taskId)) === 'cancelled') return
            const subTxId = `${taskId}_${Math.random().toString(36).slice(2, 6)}`
            const relSubdir = entry.relSubdir ? `${listing.rootName}/${entry.relSubdir}` : listing.rootName
            const initRes = await window.easyRemoteNative.fsTransferInit({
              transferId: subTxId,
              targetDir: realLocalDir,
              relSubdir,
              fileName: entry.name,
              totalBytes: entry.sizeBytes,
              conflict: conflictMode,
            })
            if (!initRes?.skipped) {
              let offset = Number(initRes?.offset || 0)
              let checkpoint = createTransferCheckpoint({
                transferId: subTxId,
                fileName: entry.name,
                fileSize: entry.sizeBytes,
                chunkSize: CHUNK_SIZE,
              })
              let chunkIdx = Math.floor(offset / CHUNK_SIZE)
              while (true) {
                if ((await waitIfPausedOrCancelled(taskId)) === 'cancelled') return
                const chunk = await executeChunkWithRetry(
                  () =>
                    requestRemoteRpc<{
                      name: string
                      sizeBytes: number
                      eof: boolean
                      base64: string
                    }>(device.clientId!, 'fs:read_file', {
                      path: entry.fullPath,
                      offset,
                      length: CHUNK_SIZE,
                    }),
                  { isAborted: () => getTransferStatus(taskId) === 'cancelled' }
                )
                await window.easyRemoteNative.fsTransferChunk({
                  transferId: subTxId,
                  offset,
                  base64: chunk.base64,
                })
                const prevAcked = checkpoint.bytesAcked
                const adv = Math.min(CHUNK_SIZE, Math.max(0, chunk.sizeBytes - offset))
                checkpoint = advanceTransferCheckpoint(checkpoint, chunkIdx++, adv)
                const delta = Math.max(adv, checkpoint.bytesAcked - prevAcked)
                offset += adv
                downloadedTotal += delta
                const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000)
                const speed = Number((downloadedTotal / 1048576 / elapsedSec).toFixed(1))
                const pct = totalBytes > 0 ? Math.min(99, Math.round((downloadedTotal / totalBytes) * 100)) : 99
                updateTransferTask(taskId, { progress: pct, speedMBps: speed })
                if (chunk.eof || offset >= chunk.sizeBytes) break
              }
              await window.easyRemoteNative.fsTransferComplete({ transferId: subTxId })
            }
          }
          updateTransferTask(taskId, { progress: 100, speedMBps: 0, status: 'done' })
          loadRealLocal(realLocalDir)
          pushToast('success', `已下载文件夹「${file.name}」（共 ${listing.files.length} 个文件）`)
          return
        }

        const totalBytes = file.sizeBytes || 0
        taskId = enqueueTransfer(file.name, 'download', totalBytes, realLocalDir, false, {
          isRealTransfer: true,
        })
        if (isRealLocal && window.easyRemoteNative) {
          const initRes = await window.easyRemoteNative.fsTransferInit({
            transferId: taskId,
            targetDir: realLocalDir,
            fileName: file.name,
            totalBytes,
            conflict: conflictMode,
          })
          if (!initRes?.skipped) {
            let offset = Number(initRes?.offset || 0)
            let checkpoint = createTransferCheckpoint({
              transferId: taskId,
              fileName: file.name,
              fileSize: totalBytes,
              chunkSize: CHUNK_SIZE,
            })
            let chunkIdx = Math.floor(offset / CHUNK_SIZE)
            const startedAt = Date.now()
            while (true) {
              if ((await waitIfPausedOrCancelled(taskId)) === 'cancelled') return
              const chunk = await executeChunkWithRetry(
                () =>
                  requestRemoteRpc<{
                    name: string
                    sizeBytes: number
                    eof: boolean
                    base64: string
                  }>(device.clientId!, 'fs:read_file', {
                    path: file.id,
                    offset,
                    length: CHUNK_SIZE,
                  }),
                { isAborted: () => getTransferStatus(taskId) === 'cancelled' }
              )
              await window.easyRemoteNative.fsTransferChunk({
                transferId: taskId,
                offset,
                base64: chunk.base64,
              })
              const adv = Math.min(CHUNK_SIZE, Math.max(0, chunk.sizeBytes - offset))
              checkpoint = advanceTransferCheckpoint(checkpoint, chunkIdx++, adv)
              offset += adv
              const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000)
              const speed = Number((checkpoint.bytesAcked / 1048576 / elapsedSec).toFixed(1))
              const pct = chunk.sizeBytes > 0 ? Math.min(99, Math.round((offset / chunk.sizeBytes) * 100)) : 99
              updateTransferTask(taskId, { progress: pct, speedMBps: speed })
              if (chunk.eof || offset >= chunk.sizeBytes) break
            }
            await window.easyRemoteNative.fsTransferComplete({ transferId: taskId })
          }
          updateTransferTask(taskId, { progress: 100, speedMBps: 0, status: 'done' })
          loadRealLocal(realLocalDir)
          pushToast('success', `已分块下载真实文件「${file.name}」`)
        } else {
          // Browser chunked download trigger
          const parts: Uint8Array[] = []
          let offset = 0
          let checkpoint = createTransferCheckpoint({
            transferId: taskId,
            fileName: file.name,
            fileSize: totalBytes,
            chunkSize: CHUNK_SIZE,
          })
          let chunkIdx = 0
          const startedAt = Date.now()
          while (true) {
            if ((await waitIfPausedOrCancelled(taskId)) === 'cancelled') return
            const chunk = await executeChunkWithRetry(
              () =>
                requestRemoteRpc<{
                  name: string
                  sizeBytes: number
                  eof: boolean
                  base64: string
                }>(device.clientId!, 'fs:read_file', {
                  path: file.id,
                  offset,
                  length: CHUNK_SIZE,
                }),
              { isAborted: () => getTransferStatus(taskId) === 'cancelled' }
            )
            if (chunk.base64) parts.push(base64ToUint8(chunk.base64))
            const adv = Math.min(CHUNK_SIZE, Math.max(0, chunk.sizeBytes - offset))
            checkpoint = advanceTransferCheckpoint(checkpoint, chunkIdx++, adv)
            offset += adv
            const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000)
            const speed = Number((checkpoint.bytesAcked / 1048576 / elapsedSec).toFixed(1))
            const pct = chunk.sizeBytes > 0 ? Math.min(99, Math.round((offset / chunk.sizeBytes) * 100)) : 99
            updateTransferTask(taskId, { progress: pct, speedMBps: speed })
            if (chunk.eof || offset >= chunk.sizeBytes) break
          }
          const blob = new Blob(parts.map((u) => u.slice().buffer as ArrayBuffer))
          const url = URL.createObjectURL(blob)
          const a = document.createElement('a')
          a.href = url
          a.download = file.name
          a.click()
          URL.revokeObjectURL(url)
          updateTransferTask(taskId, { progress: 100, speedMBps: 0, status: 'done' })
          pushToast('success', `已接收真实文件「${file.name}」`)
        }
        return
      } catch (err: any) {
        if (taskId) updateTransferTask(taskId, { status: 'cancelled', speedMBps: 0 })
        pushToast('error', `真实接收失败：${err?.message || '未知错误'}`)
        return
      }
    }

    if (direction === 'download') {
      pushToast('warning', '目标设备当前离线或不支持真实文件系统，请确认对方桌面端在线后重试')
      return
    }
    pushToast('warning', '目标设备当前离线或未开启桌面端，无法执行真实文件发送')
  }

  const handleBrowserUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || [])
    if (files.length === 0) return
    if (!isRealRemote || !device.clientId) {
      pushToast('warning', '目标设备当前离线或不支持真实文件系统，请先确保目标桌面端在线')
      e.target.value = ''
      return
    }
    for (const f of files) {
      const buf = await f.arrayBuffer()
      const base64 = uint8ToBase64(new Uint8Array(buf))
      await requestRemoteRpc(device.clientId, 'fs:write_file', {
        targetDir: realRemoteDir,
        fileName: f.name,
        base64,
      })
      enqueueTransfer(f.name, 'upload', f.size, realRemoteDir, true)
    }
    loadRealRemote(realRemoteDir)
    pushToast('success', `已上传 ${files.length} 个本地文件`)
    e.target.value = ''
  }

  const handleSendSelected = (direction: 'upload' | 'download') => {
    if (!isRealRemote) {
      pushToast('warning', '目标设备当前离线或不支持真实文件系统')
      return
    }
    const list = direction === 'upload' ? currentLocal : currentRemote
    const selectedIds = direction === 'upload' ? localSelected : remoteSelected
    const allowFolder = direction === 'upload' ? isRealLocal && isRealRemote : isRealRemote
    const chosen = list.filter((f) => selectedIds.includes(f.id) && (!f.isDir || allowFolder))

    if (chosen.length === 0) {
      pushToast('warning', '请先勾选至少一个文件或文件夹')
      return
    }

    for (const file of chosen) {
      executeTransfer(file, direction)
    }
    if (direction === 'upload') setLocalSelected([])
    else setRemoteSelected([])
  }

  const handleDeleteEntry = async (side: 'local' | 'remote', item: FileNode) => {
    if (!window.confirm(`确定删除${item.isDir ? '文件夹' : '文件'}「${item.name}」吗？此操作不可撤销。`)) {
      return
    }
    try {
      if (side === 'local' && isRealLocal && window.easyRemoteNative?.fsRemove) {
        await window.easyRemoteNative.fsRemove(item.id)
        loadRealLocal(realLocalDir)
      } else if (side === 'remote' && isRealRemote && device.clientId) {
        await requestRemoteRpc(device.clientId, 'fs:remove', { path: item.id })
        loadRealRemote(realRemoteDir)
      } else {
        pushToast('warning', '当前端不支持真实文件系统删除')
        return
      }
      pushToast('success', `已删除「${item.name}」`)
    } catch (err: any) {
      pushToast('error', `删除失败：${err?.message || '未知错误'}`)
    }
  }

  const handleConfirmRename = async () => {
    if (!renamingItem) return
    const nextName = renamingItem.name.trim()
    if (!nextName) return
    try {
      if (renamingItem.side === 'local' && isRealLocal && window.easyRemoteNative?.fsRename) {
        await window.easyRemoteNative.fsRename(renamingItem.id, nextName)
        loadRealLocal(realLocalDir)
      } else if (renamingItem.side === 'remote' && isRealRemote && device.clientId) {
        await requestRemoteRpc(device.clientId, 'fs:rename', {
          path: renamingItem.id,
          newName: nextName,
        })
        loadRealRemote(realRemoteDir)
      } else {
        pushToast('warning', '当前端不支持真实文件系统重命名')
        setRenamingItem(null)
        return
      }
      setRenamingItem(null)
      pushToast('success', `已重命名为「${nextName}」`)
    } catch (err: any) {
      pushToast('error', `重命名失败：${err?.message || '未知错误'}`)
    }
  }

  const handleCreateFolder = async () => {
    if (!newFolderName.trim() || !newFolderSide) return
    const name = newFolderName.trim()
    if (newFolderSide === 'local' && isRealLocal && window.easyRemoteNative) {
      await window.easyRemoteNative.fsMkdir(realLocalDir, name)
      loadRealLocal(realLocalDir)
    } else if (newFolderSide === 'remote' && isRealRemote && device.clientId) {
      await requestRemoteRpc(device.clientId, 'fs:mkdir', { parentDir: realRemoteDir, name })
      loadRealRemote(realRemoteDir)
    } else {
      pushToast('warning', '当前端不支持真实文件系统新建文件夹')
      setNewFolderName('')
      setNewFolderSide(null)
      return
    }
    setNewFolderName('')
    setNewFolderSide(null)
    pushToast('success', '已新建文件夹')
  }

  return (
    <div className="er-backdrop-in fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4 backdrop-blur-sm">
      <div className="er-pop-in flex h-[84vh] w-full max-w-[1040px] flex-col overflow-hidden rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--er-border)] bg-[var(--er-sidebar)] px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <ArrowLeftRight className="h-4 w-4 text-[var(--er-accent)]" />
            <h2 className="er-t-card text-[var(--er-text)]">
              文件传输 · 此电脑 ↔ {device.name}
            </h2>
            {(isRealLocal || isRealRemote) && (
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--er-online)]/25 bg-[var(--er-online-tint)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--er-online)]">
                <HardDrive className="h-3 w-3" /> 真实磁盘直通
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={browserUploadRef}
              type="file"
              multiple
              onChange={handleBrowserUpload}
              className="hidden"
            />
            <button
              onClick={() => browserUploadRef.current?.click()}
              className="flex items-center gap-1.5 rounded-lg border border-[var(--er-border-strong)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px] font-medium text-[var(--er-text)] shadow-[var(--er-btn-shadow)] transition hover:bg-[var(--er-hover)]"
            >
              <Upload className="h-3.5 w-3.5 text-[var(--er-accent)]" /> 选择本地真实文件上传
            </button>
            <button
              onClick={closeFileTransfer}
              className="rounded-lg p-1.5 text-[var(--er-text-3)] transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Dual Pane Browser */}
        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--er-border)] md:grid-cols-2 md:divide-x md:divide-y-0">
          {/* Local Pane */}
          <div className="flex min-h-0 flex-col p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[var(--er-text)]">
                此电脑（{isRealLocal ? '真实目录' : '主控端'}）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setNewFolderSide('local')}
                  className="rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] p-1.5 text-[var(--er-text-2)] transition hover:border-[var(--er-border-strong)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  title="新建文件夹"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={() => handleSendSelected('upload')}
                  className="flex items-center gap-1 rounded-lg bg-[var(--er-cta-bg)] px-2.5 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
                >
                  <Upload className="h-3.5 w-3.5" /> 发送 ({localSelected.length})
                </button>
              </div>
            </div>

            <div className="mb-2 flex items-center justify-between gap-2">
              {isRealLocal ? (
                <div className="flex items-center gap-1 overflow-x-auto text-[12px] text-[var(--er-text-2)]">
                  <button
                    onClick={() => loadRealLocal('~')}
                    className="rounded px-1.5 py-0.5 font-medium hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  >
                    主目录
                  </button>
                  <button
                    onClick={() => {
                      const parent = realLocalDir.split('/').slice(0, -1).join('/') || '/'
                      loadRealLocal(parent)
                    }}
                    className="rounded px-1.5 py-0.5 hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  >
                    上级
                  </button>
                  <span className="truncate font-mono text-[11px] text-[var(--er-text-3)]">{realLocalDir}</span>
                </div>
              ) : (
                <div className="flex items-center gap-1 overflow-x-auto text-[12px] text-[var(--er-text-2)]">
                  <button
                    onClick={() => setLocalPath([])}
                    className="rounded px-1.5 py-0.5 font-medium hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  >
                    根目录
                  </button>
                  {localPath.map((seg, idx) => (
                    <React.Fragment key={seg}>
                      <ChevronRight className="h-3 w-3 shrink-0" />
                      <button
                        onClick={() => setLocalPath(localPath.slice(0, idx + 1))}
                        className="rounded px-1.5 py-0.5 hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                      >
                        {seg}
                      </button>
                    </React.Fragment>
                  ))}
                </div>
              )}
              <div className="relative w-32 shrink-0">
                <Search className="absolute left-2 top-2 h-3 w-3 text-[var(--er-text-3)]" />
                <input
                  value={searchLocal}
                  onChange={(e) => setSearchLocal(e.target.value)}
                  placeholder="过滤..."
                  className="w-full rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] py-1 pl-6 pr-2 text-[11px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)]">
              {currentLocal.map((item) => {
                const checked = localSelected.includes(item.id)
                const isRenaming = renamingItem?.side === 'local' && renamingItem.id === item.id
                return (
                  <div
                    key={item.id}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      const x = Math.min(e.clientX, window.innerWidth - 196)
                      const y = Math.min(e.clientY, window.innerHeight - 176)
                      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), side: 'local', item })
                    }}
                    onClick={() => {
                      if (isRenaming) return
                      if (item.isDir) {
                        if (isRealLocal) loadRealLocal(item.id)
                        else setLocalPath((p) => [...p, item.name])
                      } else {
                        setLocalSelected((prev) =>
                          prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id]
                        )
                      }
                    }}
                    className={`group flex cursor-pointer items-center justify-between border-b border-[var(--er-border)] px-3 py-2 text-[12px] last:border-b-0 ${
                      checked ? 'bg-[var(--er-accent-tint)]' : 'hover:bg-[var(--er-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {(!item.isDir || (isRealLocal && isRealRemote)) && (
                        <input
                          type="checkbox"
                          checked={checked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() =>
                            setLocalSelected((prev) =>
                              prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id]
                            )
                          }
                          className="h-3.5 w-3.5 shrink-0 accent-[var(--er-accent)]"
                        />
                      )}
                      {item.isDir ? (
                        <Folder className="h-4 w-4 shrink-0 text-[var(--er-accent)]" />
                      ) : (
                        <File className="h-4 w-4 shrink-0 text-[var(--er-text-3)]" />
                      )}
                      {isRenaming ? (
                        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          <input
                            autoFocus
                            value={renamingItem.name}
                            onChange={(e) => setRenamingItem({ ...renamingItem, name: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleConfirmRename()
                              if (e.key === 'Escape') setRenamingItem(null)
                            }}
                            className="rounded border border-[var(--er-accent)] bg-[var(--er-surface)] px-1.5 py-0.5 text-[12px] text-[var(--er-text)] outline-none"
                          />
                          <button
                            onClick={handleConfirmRename}
                            className="rounded bg-[var(--er-cta-bg)] p-1 text-[var(--er-cta-text)]"
                          >
                            <Check className="h-3 w-3" />
                          </button>
                        </div>
                      ) : (
                        <span className="truncate font-medium text-[var(--er-text)]">{item.name}</span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 pl-2">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          setRenamingItem({ side: 'local', id: item.id, name: item.name })
                        }}
                        title="重命名"
                        className="rounded p-1 text-[var(--er-text-3)] opacity-0 transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] group-hover:opacity-100"
                      >
                        <Edit3 className="h-3 w-3" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDeleteEntry('local', item)
                        }}
                        title="删除"
                        className="rounded p-1 text-[var(--er-text-3)] opacity-0 transition hover:bg-[var(--er-danger-tint)] hover:text-[var(--er-danger)] group-hover:opacity-100"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                      <span className="font-metric w-16 text-right text-[11px] text-[var(--er-text-3)]">
                        {formatSize(item.sizeBytes)}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>

          {/* Remote Pane */}
          <div className="flex min-h-0 flex-col p-4">
            <div className="mb-3 flex items-center justify-between">
              <span className="text-[13px] font-semibold text-[var(--er-text)]">
                {device.name}（{isRealRemote ? '真实远端磁盘' : '被控端'}）
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setNewFolderSide('remote')}
                  className="rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] p-1.5 text-[var(--er-text-2)] transition hover:border-[var(--er-border-strong)] hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  title="新建文件夹"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                </button>
                <button
                  onClick={() => handleSendSelected('download')}
                  className="flex items-center gap-1 rounded-lg bg-[var(--er-accent)] px-2.5 py-1.5 text-[12px] font-semibold text-white transition hover:opacity-90"
                >
                  <Download className="h-3.5 w-3.5" /> 接收 ({remoteSelected.length})
                </button>
              </div>
            </div>

            <div className="mb-2 flex items-center justify-between gap-2">
              {isRealRemote ? (
                <div className="flex items-center gap-1 overflow-x-auto text-[12px] text-[var(--er-text-2)]">
                  <button
                    onClick={() => loadRealRemote('~')}
                    className="rounded px-1.5 py-0.5 font-medium hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  >
                    主目录
                  </button>
                  {fileTransferStart && (
                    <button
                      onClick={() => loadRealRemote(fileTransferStart.remoteDir)}
                      title={fileTransferStart.remoteDir}
                      className="rounded bg-[var(--er-accent-soft,rgba(59,130,246,0.12))] px-1.5 py-0.5 font-medium text-[var(--er-accent)] hover:opacity-80"
                    >
                      NAS：{fileTransferStart.label || '共享'}
                    </button>
                  )}
                  <button
                    onClick={() => loadRealRemote(parentDirOf(realRemoteDir))}
                    className="rounded px-1.5 py-0.5 hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  >
                    上级
                  </button>
                  <span className="truncate font-mono text-[11px] text-[var(--er-text-3)]">{realRemoteDir}</span>
                </div>
              ) : (
                <div className="flex items-center gap-1 overflow-x-auto text-[12px] text-[var(--er-text-2)]">
                  <button
                    onClick={() => setRemotePath([])}
                    className="rounded px-1.5 py-0.5 font-medium hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                  >
                    根目录
                  </button>
                  {remotePath.map((seg, idx) => (
                    <React.Fragment key={seg}>
                      <ChevronRight className="h-3 w-3 shrink-0" />
                      <button
                        onClick={() => setRemotePath(remotePath.slice(0, idx + 1))}
                        className="rounded px-1.5 py-0.5 hover:bg-[var(--er-hover)] hover:text-[var(--er-text)]"
                      >
                        {seg}
                      </button>
                    </React.Fragment>
                  ))}
                </div>
              )}
              <div className="relative w-32 shrink-0">
                <Search className="absolute left-2 top-2 h-3 w-3 text-[var(--er-text-3)]" />
                <input
                  value={searchRemote}
                  onChange={(e) => setSearchRemote(e.target.value)}
                  placeholder="过滤..."
                  className="w-full rounded-lg border border-[var(--er-border)] bg-[var(--er-subtle)] py-1 pl-6 pr-2 text-[11px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
                />
              </div>
            </div>

            <div className="flex-1 overflow-y-auto rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)]">
              {!isRealRemote ? (
                <div className="flex h-full flex-col items-center justify-center p-6 text-center text-[12px] text-[var(--er-text-3)]">
                  <p className="font-medium text-[var(--er-text)]">目标设备当前离线或不支持实时文件系统</p>
                  <p className="mt-1">请先确保对方 EasyRemote 桌面端在线并接入同一信令节点</p>
                </div>
              ) : currentRemote.map((item) => {
                const checked = remoteSelected.includes(item.id)
                const isRenaming = renamingItem?.side === 'remote' && renamingItem.id === item.id
                return (
                  <div
                    key={item.id}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      const x = Math.min(e.clientX, window.innerWidth - 196)
                      const y = Math.min(e.clientY, window.innerHeight - 176)
                      setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), side: 'remote', item })
                    }}
                    onClick={() => {
                      if (isRenaming) return
                      if (item.isDir) {
                        if (isRealRemote) loadRealRemote(item.id)
                        else setRemotePath((p) => [...p, item.name])
                      } else {
                        setRemoteSelected((prev) =>
                          prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id]
                        )
                      }
                    }}
                    className={`group flex cursor-pointer items-center justify-between border-b border-[var(--er-border)] px-3 py-2 text-[12px] last:border-b-0 ${
                      checked ? 'bg-[var(--er-accent-tint)]' : 'hover:bg-[var(--er-hover)]'
                    }`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {(!item.isDir || isRealRemote) && (
                        <input
                          type="checkbox"
                          checked={checked}
                          onClick={(e) => e.stopPropagation()}
                          onChange={() =>
                            setRemoteSelected((prev) =>
                              prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id]
                            )
                          }
                          className="h-3.5 w-3.5 shrink-0 accent-[var(--er-accent)]"
                        />
                      )}
                      {item.isDir ? (
                        <Folder className="h-4 w-4 shrink-0 text-[var(--er-accent)]" />
                      ) : (
                        <File className="h-4 w-4 shrink-0 text-[var(--er-text-3)]" />
                      )}
                      {isRenaming ? (
                        <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                          <input
                            autoFocus
                            value={renamingItem.name}
                            onChange={(e) => setRenamingItem({ ...renamingItem, name: e.target.value })}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') handleConfirmRename()
                              if (e.key === 'Escape') setRenamingItem(null)
                            }}
                            className="rounded border border-[var(--er-accent)] bg-[var(--er-surface)] px-1.5 py-0.5 text-[12px] text-[var(--er-text)] outline-none"
                          />
                          <button
                            onClick={handleConfirmRename}
                            className="rounded bg-[var(--er-cta-bg)] p-1 text-[var(--er-cta-text)]"
                          >
                            <Check className="h-3 w-3" />
                          </button>
                        </div>
                      ) : (
                        <span className="truncate font-medium text-[var(--er-text)]">{item.name}</span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 pl-2">
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          setRenamingItem({ side: 'remote', id: item.id, name: item.name })
                        }}
                        title="重命名"
                        className="rounded p-1 text-[var(--er-text-3)] opacity-0 transition hover:bg-[var(--er-hover)] hover:text-[var(--er-text)] group-hover:opacity-100"
                      >
                        <Edit3 className="h-3 w-3" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation()
                          handleDeleteEntry('remote', item)
                        }}
                        title="删除"
                        className="rounded p-1 text-[var(--er-text-3)] opacity-0 transition hover:bg-[var(--er-danger-tint)] hover:text-[var(--er-danger)] group-hover:opacity-100"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                      <span className="font-metric w-16 text-right text-[11px] text-[var(--er-text-3)]">
                        {formatSize(item.sizeBytes)}
                      </span>
                    </div>
                  </div>
                )
              })}
            </div>
            {isRealRemote && remoteTruncated > 0 && (
              <p className="mt-1 text-[11px] text-[var(--er-text-3)]">
                这个文件夹有 {remoteTruncated} 项，只显示了前 200 项
              </p>
            )}
          </div>
        </div>

        {/* Transfer Queue */}
        <div className="flex h-40 flex-col border-t border-[var(--er-border)] bg-[var(--er-sidebar)] px-5 py-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[12px] font-semibold text-[var(--er-text)]">
              传输任务队列 ({transferTasks.length})
            </span>
            {transferTasks.some((t) => t.status !== 'running' && t.status !== 'paused') && (
              <button
                onClick={clearCompletedTransfers}
                className="flex items-center gap-1 text-[11px] text-[var(--er-text-3)] hover:text-[var(--er-text)]"
              >
                <Trash2 className="h-3 w-3" /> 清除已完结任务
              </button>
            )}
          </div>
          <div className="flex-1 space-y-1.5 overflow-y-auto">
            {transferTasks.length === 0 ? (
              <div className="flex h-full items-center justify-center text-[12px] text-[var(--er-text-3)]">
                勾选左侧或右侧文件/文件夹，点击「发送」或「接收」开始高速文件传输
              </div>
            ) : (
              transferTasks.map((task) => (
                <div
                  key={task.id}
                  className="flex items-center justify-between gap-4 rounded-xl border border-[var(--er-border)] bg-[var(--er-surface)] px-3 py-1.5 text-[12px]"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-semibold ${
                        task.direction === 'upload'
                          ? 'bg-[var(--er-accent-tint)] text-[var(--er-accent)]'
                          : 'bg-[var(--er-online-tint)] text-[var(--er-online)]'
                      }`}
                    >
                      {task.direction === 'upload' ? '发送' : '接收'}
                    </span>
                    {task.isFolder && (
                      <span className="rounded bg-[var(--er-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--er-text-2)]">
                        文件夹
                      </span>
                    )}
                    <span className="truncate font-medium text-[var(--er-text)]">{task.fileName}</span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <div className="h-1.5 w-28 overflow-hidden rounded-full bg-[var(--er-subtle)]">
                      <div
                        className={`h-full transition-all ${
                          task.status === 'cancelled'
                            ? 'bg-[var(--er-text-3)]'
                            : task.status === 'done'
                              ? 'bg-[var(--er-online)]'
                              : task.status === 'paused'
                                ? 'bg-[var(--er-warn)]'
                                : 'bg-[var(--er-accent)]'
                        }`}
                        style={{ width: `${task.progress}%` }}
                      />
                    </div>
                    <span className="font-metric w-24 text-right text-[11px] text-[var(--er-text-2)]">
                      {task.status === 'done'
                        ? '已完成'
                        : task.status === 'cancelled'
                          ? '已取消'
                          : task.status === 'paused'
                            ? `已暂停 · ${task.progress}%`
                            : `${task.progress}% · ${task.speedMBps} MB/s`}
                    </span>
                    {task.status === 'running' && (
                      <button
                        onClick={() => pauseTransfer(task.id)}
                        title="暂停"
                        className="rounded p-1 text-[var(--er-text-2)] hover:bg-[var(--er-hover)]"
                      >
                        <Pause className="h-3 w-3" />
                      </button>
                    )}
                    {task.status === 'paused' && (
                      <button
                        onClick={() => resumeTransfer(task.id)}
                        title="继续"
                        className="rounded p-1 text-[var(--er-accent)] hover:bg-[var(--er-accent-tint)]"
                      >
                        <Play className="h-3 w-3" />
                      </button>
                    )}
                    {(task.status === 'running' || task.status === 'paused') && (
                      <button
                        onClick={() => cancelTransfer(task.id)}
                        className="text-[11px] text-[var(--er-danger)] hover:underline"
                      >
                        取消
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Conflict Modal */}
      {conflictModal && (
        <div className="er-backdrop-in fixed inset-0 z-[70] flex items-center justify-center bg-black/45 backdrop-blur-sm">
          <div className="er-pop-in w-[380px] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-6 shadow-[var(--er-popover-shadow)]">
            <h3 className="er-t-card text-[var(--er-text)]">
              「{conflictModal.file.name}」文件已存在
            </h3>
            <p className="mt-1.5 text-[12px] text-[var(--er-text-2)]">请选择处理冲突文件的方式：</p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                onClick={() => setConflictModal(null)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3.5 py-2 text-[12px] font-medium text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                跳过
              </button>
              <button
                onClick={() => {
                  executeTransfer(conflictModal.file, conflictModal.direction, 'reserve')
                  setConflictModal(null)
                }}
                className="rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-subtle)] px-3.5 py-2 text-[12px] font-medium text-[var(--er-text)] hover:bg-[var(--er-hover)]"
              >
                保留两者
              </button>
              <button
                onClick={() => {
                  executeTransfer(conflictModal.file, conflictModal.direction, 'override')
                  setConflictModal(null)
                }}
                className="rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-2 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
              >
                覆盖
              </button>
            </div>
          </div>
        </div>
      )}

      {/* New Folder Modal */}
      {newFolderSide && (
        <div className="er-backdrop-in fixed inset-0 z-[70] flex items-center justify-center bg-black/45 backdrop-blur-sm">
          <div className="er-pop-in w-[340px] rounded-2xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-5 shadow-[var(--er-popover-shadow)]">
            <h3 className="mb-3 text-[14px] font-semibold text-[var(--er-text)]">新建文件夹</h3>
            <input
              value={newFolderName}
              onChange={(e) => setNewFolderName(e.target.value)}
              autoFocus
              placeholder="输入文件夹名称"
              onKeyDown={(e) => e.key === 'Enter' && handleCreateFolder()}
              className="w-full rounded-xl border border-[var(--er-border)] bg-[var(--er-bg)] px-3 py-2 text-[13px] text-[var(--er-text)] placeholder:text-[var(--er-text-3)] outline-none focus:border-[var(--er-accent)]"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setNewFolderSide(null)}
                className="rounded-xl border border-[var(--er-border)] bg-[var(--er-subtle)] px-3.5 py-1.5 text-[12px] text-[var(--er-text-2)] hover:text-[var(--er-text)]"
              >
                取消
              </button>
              <button
                onClick={handleCreateFolder}
                className="rounded-xl bg-[var(--er-cta-bg)] px-3.5 py-1.5 text-[12px] font-semibold text-[var(--er-cta-text)] transition hover:opacity-90"
              >
                创建
              </button>
            </div>
          </div>
        </div>
      )}

      {/* File Context Menu */}
      {contextMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
          className="er-pop-in fixed z-[75] w-44 rounded-xl border border-[var(--er-border-strong)] bg-[var(--er-surface)] p-1.5 text-[12px] text-[var(--er-text)] shadow-[var(--er-popover-shadow)]"
        >
          <button
            onClick={() => {
              const { side, item } = contextMenu
              setContextMenu(null)
              void executeTransfer(item, side === 'local' ? 'upload' : 'download')
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            {contextMenu.side === 'local' ? (
              <>
                <Upload className="h-3.5 w-3.5 text-[var(--er-accent)]" /> 发送到远端
              </>
            ) : (
              <>
                <Download className="h-3.5 w-3.5 text-[var(--er-online)]" /> 下载到本地
              </>
            )}
          </button>
          <button
            onClick={() => {
              const { side, item } = contextMenu
              setContextMenu(null)
              const fullPath =
                item.id.startsWith('/') || item.id.includes(':\\')
                  ? item.id
                  : side === 'local'
                    ? `${realLocalDir.replace(/\/$/, '')}/${item.name}`
                    : `${realRemoteDir.replace(/\/$/, '')}/${item.name}`
              navigator.clipboard?.writeText(fullPath).catch(() => {})
              pushToast('success', `已复制路径：${fullPath}`)
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <Copy className="h-3.5 w-3.5 text-[var(--er-text-2)]" /> 复制路径
          </button>
          <button
            onClick={() => {
              const { side, item } = contextMenu
              setContextMenu(null)
              setRenamingItem({ side, id: item.id, name: item.name })
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--er-hover)]"
          >
            <Edit3 className="h-3.5 w-3.5 text-[var(--er-text-2)]" /> 重命名
          </button>
          <div className="my-1 border-t border-[var(--er-border)]" />
          <button
            onClick={() => {
              const { side, item } = contextMenu
              setContextMenu(null)
              void handleDeleteEntry(side, item)
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-[var(--er-danger)] hover:bg-[var(--er-danger-tint)]"
          >
            <Trash2 className="h-3.5 w-3.5" /> 删除
          </button>
        </div>
      )}
    </div>
  )
}
