/**
 * 宠物窗口 preload（ESM .mjs —— 必须！插件 package.json 是 type:module，
 * 若叫 preload.js 会被 Electron 当成 ESM 却仍按 CJS 加载 → `require is not defined`（实测），
 * 而 .mjs 才可以 `import './state.js'` 复用同一份状态机，避免「同一语义两处实现」。）
 *
 * 职责：
 *   1. 监听 MIR 的只读广播（只认白名单里的 5 个通道，其它一律不监听）
 *   2. 首帧 + 之后用只读 invoke 拉快照（acp:agent-monitor-list / acp:get-permissions / assistant:tasks-list）
 *   3. 跑 src/state.js 的纯函数状态机，把派生状态推给页面
 *   4. 暴露指针 / 命中盒 / 拖拽上报给插件主进程
 *
 * 绝不调用 acp:mark-read / acp:cancel-prompt 这类有副作用的通道。
 */

import { contextBridge, ipcRenderer } from 'electron'
import {
  applyEvent,
  applyMonitor,
  applyPermissions,
  applySnapshot,
  applyTasks,
  applyToast,
  applyUnread,
  createModel,
  derivePetState
} from './state.js'
import {
  CLICK_WINDOW_MS,
  createActionRunner,
  resolveClickIntent,
  settleClickIntent
} from './interaction.js'

/** 允许订阅的 MIR 全窗口广播通道（白名单，其它一律忽略）。 */
const BROADCAST_CHANNELS = [
  'acp:agent-monitor',
  'acp:event',
  'acp:unread',
  'assistant:tasks-updated',
  'assistant:toast'
]

/** 只读快照 invoke 通道。 */
const SNAPSHOT_CHANNELS = ['acp:agent-monitor-list', 'acp:get-permissions', 'assistant:tasks-list']

/** 上报给插件主进程（ctx.ipc 自动加 plugin:mir-pet: 前缀）。 */
const PET_CHANNELS = {
  pointer: 'plugin:mir-pet:pointer',
  hitbox: 'plugin:mir-pet:hitbox',
  dragStart: 'plugin:mir-pet:drag-start',
  dragEnd: 'plugin:mir-pet:drag-end',
  skin: 'plugin:mir-pet:skin',
  menu: 'plugin:mir-pet:menu'
}

let model = createModel(Date.now())
let currentState = derivePetState(model, Date.now())

/**
 * 点击动作播放器：复用 src/interaction.js 的纯逻辑（同一语义只有一处实现），
 * 动作 class 挂在 #pet（4 套形象共用的容器）上 → cloud / cat / fox / bot 都能播。
 */
const actionRunner = createActionRunner({
  getTarget: () => (typeof document !== 'undefined' ? document.getElementById('pet') : null)
})
let currentSkin = 'prism'
const stateListeners = new Set()
const skinListeners = new Set()

function pushState(force = false) {
  const next = derivePetState(model, Date.now())
  if (
    !force &&
    currentState &&
    next.key === currentState.key &&
    next.bubble === currentState.bubble &&
    next.detail === currentState.detail
  ) {
    return
  }
  currentState = next
  for (const listener of [...stateListeners]) {
    try {
      listener(currentState)
    } catch (err) {
      console.error('[mir-pet] state listener failed:', err)
    }
  }
}

async function loadSnapshot() {
  try {
    const [monitor, permissions, tasks] = await Promise.all([
      ipcRenderer.invoke(SNAPSHOT_CHANNELS[0]).catch(() => null),
      ipcRenderer.invoke(SNAPSHOT_CHANNELS[1]).catch(() => null),
      ipcRenderer.invoke(SNAPSHOT_CHANNELS[2]).catch(() => null)
    ])
    model = applySnapshot(model, { monitor, permissions, tasks }, Date.now())
    pushState()
  } catch (err) {
    console.error('[mir-pet] snapshot failed:', err)
  }
}

/* ---------- 广播订阅（白名单） ---------- */
ipcRenderer.on('acp:agent-monitor', (_event, entries) => {
  model = applyMonitor(model, entries)
  pushState()
})
ipcRenderer.on('acp:event', (_event, event) => {
  model = applyEvent(model, event, Date.now())
  pushState()
})
ipcRenderer.on('acp:unread', (_event, snapshot) => {
  model = applyUnread(model, snapshot)
})
ipcRenderer.on('assistant:tasks-updated', (_event, snapshot) => {
  model = applyTasks(model, snapshot, Date.now())
  pushState()
})
ipcRenderer.on('assistant:toast', (_event, payload) => {
  model = applyToast(model, payload, Date.now())
  pushState()
})
ipcRenderer.on(PET_CHANNELS.skin, (_event, skin) => {
  if (typeof skin !== 'string' || !skin) return
  currentSkin = skin
  for (const listener of [...skinListeners]) {
    try {
      listener(currentSkin)
    } catch (err) {
      console.error('[mir-pet] skin listener failed:', err)
    }
  }
})

void loadSnapshot()

/* ---------- 定时重算：完成庆祝回落 / 打盹判定 ---------- */
setInterval(() => pushState(), 1000)

contextBridge.exposeInMainWorld('mirPet', {
  channels: BROADCAST_CHANNELS.slice(),
  /** 订阅派生状态（注册时立刻回调一次当前值） */
  onState(callback) {
    if (typeof callback !== 'function') return
    stateListeners.add(callback)
    try {
      callback(currentState)
    } catch (err) {
      console.error('[mir-pet] initial state callback failed:', err)
    }
  },
  offState(callback) {
    stateListeners.delete(callback)
  },
  /** 订阅形象切换（注册时立刻回调一次当前值） */
  onSkin(callback) {
    if (typeof callback !== 'function') return
    skinListeners.add(callback)
    try {
      callback(currentSkin)
    } catch (err) {
      console.error('[mir-pet] initial skin callback failed:', err)
    }
  },
  /** 切换形象（持久化由主进程负责，然后广播回页面） */
  selectSkin: (skin) => ipcRenderer.send(PET_CHANNELS.skin, skin),
  /** 重新拉一次只读快照（页面按需调用） */
  refresh: loadSnapshot,
  /* ---------- 点击交互（纯函数在 src/interaction.js，页面只负责接线） ---------- */
  /** 单击判定窗口（ms） */
  clickWindowMs: CLICK_WINDOW_MS,
  /** 收到一次左键点击：返回 { intent: 'pending' | 'double', delayMs, state } */
  resolveClickIntent: (state, now) =>
    resolveClickIntent(state, typeof now === 'number' ? now : Date.now(), CLICK_WINDOW_MS),
  /** 单击窗口到期结算：返回 { intent: 'single' | null, state } */
  settleClickIntent: (state) => settleClickIntent(state),
  /** 播放动作（'single' | 'double'）：返回 { id, label, className, durationMs, bubble?, tipMs? } */
  playAction: (intent) => actionRunner.play(intent === 'double' ? 'double' : intent === 'single' ? 'single' : null),
  /** 立刻停止当前动作（class 摘掉 + 清定时器） */
  clearAction: () => actionRunner.clear(),
  /** 指针是否停在宠物身体上 */
  reportPointer: (onPet) => ipcRenderer.send(PET_CHANNELS.pointer, onPet === true),
  /** 右键：请求主进程在宠物窗口上弹原生菜单（Menu.popup） */
  openPetMenu: () => ipcRenderer.send(PET_CHANNELS.menu),
  /** 宠物身体命中盒（页面坐标） */
  reportHitBox: (box) => ipcRenderer.send(PET_CHANNELS.hitbox, box),
  dragStart: (grabOffset) => ipcRenderer.send(PET_CHANNELS.dragStart, grabOffset),
  dragEnd: () => ipcRenderer.send(PET_CHANNELS.dragEnd)
})

/** 供调试/单测断言使用（不暴露给页面） */
export const __internals = {
  BROADCAST_CHANNELS,
  SNAPSHOT_CHANNELS,
  PET_CHANNELS,
  actionRunner,
  getModel: () => model,
  getState: () => currentState,
  applyPermissions: (permissions) => {
    model = applyPermissions(model, permissions)
    pushState()
  }
}
