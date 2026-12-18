import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { PolyApi } from './api'

function on<T>(channel: string, cb: (v: T) => void): () => void {
  const h = (_e: IpcRendererEvent, v: T) => cb(v)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

const api: PolyApi = {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  getUpdateStatus: () => ipcRenderer.invoke('updates:status'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  onUpdateStatus: (cb) => on('ev:updates', cb),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch) => ipcRenderer.invoke('settings:update', patch),
  pickFolders: () => ipcRenderer.invoke('dialog:pickFolder'),
  getInventory: () => ipcRenderer.invoke('inv:get'),
  getScanStatus: () => ipcRenderer.invoke('scan:status'),
  scanNow: () => ipcRenderer.invoke('scan:now'),
  getProfiles: () => ipcRenderer.invoke('profiles:get'),
  profileMcp: (hashes, force) => ipcRenderer.invoke('profiles:run', hashes, force),
  getSkillUsage: () => ipcRenderer.invoke('usage:skills'),
  getSuggestions: () => ipcRenderer.invoke('rules:suggestions'),
  ignoreSuggestion: (id, ignored) => ipcRenderer.invoke('rules:ignore', id, ignored),
  reveal: (p) => ipcRenderer.invoke('shell:reveal', p),
  copilotState: (peek) => ipcRenderer.invoke('copilot:state', peek),
  copilotModels: () => ipcRenderer.invoke('copilot:models'),
  copilotSetOptions: (model, effort, engine) => ipcRenderer.invoke('copilot:options', model, effort, engine),
  copilotSay: (text, context, images) => ipcRenderer.invoke('copilot:say', text, context, images),
  copilotImage: (name) => ipcRenderer.invoke('copilot:image', name),
  copilotAnalyze: (context) => ipcRenderer.invoke('copilot:analyze', context),
  copilotSignal: () => ipcRenderer.invoke('copilot:signal'),
  copilotStop: () => ipcRenderer.invoke('copilot:stop'),
  copilotCompact: () => ipcRenderer.invoke('copilot:compact'),
  copilotReset: () => ipcRenderer.invoke('copilot:reset'),
  copilotHistory: () => ipcRenderer.invoke('copilot:history'),
  copilotArchived: (id) => ipcRenderer.invoke('copilot:archived', id),
  copilotResume: (id) => ipcRenderer.invoke('copilot:resume', id),
  copilotSetup: (cancel) => ipcRenderer.invoke('copilot:setup', cancel),
  copilotApplyPlan: (id, ids) => ipcRenderer.invoke('copilot:applyPlan', id, ids),
  copilotDiscardPlan: (id) => ipcRenderer.invoke('copilot:discardPlan', id),
  copilotRunScript: (id, lang, code) => ipcRenderer.invoke('copilot:runScript', id, lang, code),
  copilotRefreshPlan: (id) => ipcRenderer.invoke('copilot:refreshPlan', id),
  copilotUndoPlan: (id) => ipcRenderer.invoke('copilot:undoPlan', id),
  copilotToolSetup: (id, choice) => ipcRenderer.invoke('copilot:toolSetup', id, choice),
  agentSkillState: () => ipcRenderer.invoke('scout:agentSkillState'),
  planAgentSkill: () => ipcRenderer.invoke('scout:planAgentSkill'),
  scoutTools: () => ipcRenderer.invoke('scout:tools'),
  onCopilot: (cb) => on('ev:copilot', cb),
  getSyncStatus: () => ipcRenderer.invoke('sync:status'),
  verifySync: () => ipcRenderer.invoke('sync:verify'),
  getAdoptCandidates: () => ipcRenderer.invoke('sync:candidates'),
  planAdopt: (reqs) => ipcRenderer.invoke('sync:planAdopt', reqs),
  planRealign: () => ipcRenderer.invoke('sync:planRealign'),
  planUnmanage: (keys) => ipcRenderer.invoke('sync:planUnmanage', keys),
  planRemove: (keys) => ipcRenderer.invoke('sync:planRemove', keys),
  planRestore: (id) => ipcRenderer.invoke('sync:planRestore', id),
  planUninstall: (reqs) => ipcRenderer.invoke('sync:planUninstall', reqs),
  planScope: (changes) => ipcRenderer.invoke('sync:planScope', changes),
  getRepoScope: (repo) => ipcRenderer.invoke('sync:repoScope', repo),
  applyPlan: (planId, ids) => ipcRenderer.invoke('sync:apply', planId, ids),
  getSyncLog: () => ipcRenderer.invoke('sync:log'),
  getBackups: () => ipcRenderer.invoke('sync:backups'),
  onSyncStatus: (cb) => on('ev:syncStatus', cb),
  onSyncNotice: (cb) => on('ev:syncNotice', cb),
  onScanStatus: (cb) => on('ev:scanStatus', cb),
  onInventory: (cb) => on('ev:inventory', cb),
  onProfileProgress: (cb) => on('ev:profileProgress', cb),
  onSkillUsage: (cb) => on('ev:skillUsage', cb)
}

contextBridge.exposeInMainWorld('api', api)
