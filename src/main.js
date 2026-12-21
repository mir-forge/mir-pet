/**
 * MIR 桌宠插件主入口（ESM，运行在 MIR 主进程内，与 MIR 同进程）。
 *
 * 关键约束（实测/读码确认，勿改）：
 *   1. 不用 `type:'panel'`（focusable:false 时会刷 AppKit 噪音日志），用普通 frame:false 窗口。
 *   2. 不抢焦点：focusable:false + showInactive()（用户明确反感抢焦点）。
 *   3. `ctx.getWindow()` 不可靠（是「焦点窗口 ?? 第一个窗口」且 activate() 时窗口数为 0），
 *      所以自己从 BrowserWindow.getAllWindows() 里筛掉宠物窗口来找 MIR 主窗口。
 *   4. 宠物窗口必须跟随主窗口生死：主窗口 closed 时销毁宠物窗口，避免破坏 MIR 的
 *      `window-all-closed` / `app.on('activate')` 语义。
 *   5. 运行时禁用插件会立刻跑 onDispose → 必须销毁窗口 + 销毁 Tray + 清定时器。
 *   6. 窗口用默认 session（不传 partition）+ loadFile 加载插件目录里的 HTML。
 *
 * electron 采用**函数内动态加载**，因此本模块在纯 Node 环境下也能被 import（单测只测纯函数）。
 */

import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PET_STATE,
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
  DEFAULT_MARGIN,
  PET_WINDOW,
  computeDefaultPosition,
  computeDockPosition,
  computeDragGrabOffset,
  hitTestPet,
  isDockPayloadUsable,
  pointInRect,
  positionForDrag,
  resolveInitialPosition,
  shouldDockShow,
  shouldMovePet
} from './geometry.js'

export const PLUGIN_ID = 'mir-pet'

/** ctx.store 的键（实际落盘键为 `plugin:mir-pet:<key>`）。 */
export const STORE_POS_KEY = 'pos'
export const STORE_ENABLED_KEY = 'enabled'
export const STORE_SKIN_KEY = 'skin'
export const STORE_DOCK_KEY = 'dock'

/** 可选的 6 套宠物形象（与 src/pet.html 的 data-skin 一一对应）。 */
export const PET_SKINS = [
  { id: 'prism', label: '棱镜折纸使' },
  { id: 'lantern', label: '提灯小掌柜' },
  { id: 'cloud', label: '云朵星尘精灵' },
  { id: 'cat', label: '赛博软萌小猫' },
  { id: 'fox', label: '暖色系小狐狸' },
  { id: 'bot', label: '胶囊 OLED 机器人' }
]
export const DEFAULT_SKIN = 'prism'

export function normalizeSkin(skin) {
  return PET_SKINS.some((item) => item.id === skin) ? skin : DEFAULT_SKIN
}

/** 宠物页 ↔ 主进程的 IPC 通道（ctx.ipc 会自动加 `plugin:mir-pet:` 前缀）。 */
export const PET_CHANNELS = {
  pointer: 'pointer',
  hitbox: 'hitbox',
  dragStart: 'drag-start',
  dragEnd: 'drag-end',
  skin: 'skin',
  composerRect: 'composer-rect',
  dockEnabled: 'dock-enabled',
  dockHello: 'dock-hello'
}

/** 拖拽时跟随鼠标的轮询间隔（ms）。 */
export const DRAG_POLL_MS = 16
/** 点击穿透的兜底轮询间隔（ms）：只负责把 ignore 重新打开，不负责关闭。 */
export const POINTER_POLL_MS = 400

/** 吸附模式：输入框消失后延迟隐藏（ms），避免快速切 Tab 闪烁。 */
export const DOCK_COMPOSER_HIDE_MS = 100
/** 吸附模式：主窗口失焦后延迟隐藏（ms），避免点托盘/菜单闪隐。 */
export const DOCK_BLUR_HIDE_MS = 120
/** 吸附模式：主窗口 move/resize 等事件的重算节流（ms）。 */
export const DOCK_WINDOW_EVENT_THROTTLE_MS = 16

/** 16×16 托盘图标（内联 PNG，macOS 走 template image，不引外部资源文件）。 */
export const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAaUlEQVR42mNgoDH4D8VD0IAgBgaGbgYGhuVQ3A0VIwjcGBgYdiDZjI53QNVgBX54NKJjP3TNIgwMDPtJMGA/VA8cxKMpYMCiCV0sHtmAFjIMaMFnADG4BZ8XiMHxVA1EiqORKgmJrKQMABOId7OtsRYMAAAAAElFTkSuQmCC'

/**
 * 宠物窗口参数（纯函数，单测只断言这个对象，不真的建窗）。
 * - 透明 / 无边框 / 无阴影 / 不可缩放不可移动（位置由主进程手动 setPosition 驱动）
 * - focusable:false → 激活时不抢焦点（连 focus() 都拿不到焦点）
 * - show:false → 由 showInactive() 在首帧后显示
 */
export function buildPetWindowOptions(preloadPath, size = PET_WINDOW) {
  return {
    width: size.width,
    height: size.height,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    roundedCorners: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    alwaysOnTop: true,
    acceptFirstMouse: false,
    show: false,
    title: 'MIR Pet',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      zoomFactor: 1
    }
  }
}

/**
 * 托盘菜单模板（纯函数：只构造菜单项对象，不创建 Tray）。
 * @param {object} options 状态快照 + 回调
 */
export function buildTrayMenuTemplate(options = {}) {
  const {
    visible = true,
    alwaysOnTop = true,
    clickThrough = true,
    skin = DEFAULT_SKIN,
    dock = false,
    onToggleVisible,
    onToggleAlwaysOnTop,
    onToggleClickThrough,
    onToggleDock,
    onSelectSkin,
    onResetPosition,
    onOpenMir,
    onQuit
  } = options
  const activeSkin = normalizeSkin(skin)
  return [
    {
      id: 'toggle-visible',
      label: visible ? '隐藏宠物' : '显示宠物',
      click: onToggleVisible
    },
    {
      id: 'skin-menu',
      label: '切换形象',
      submenu: PET_SKINS.map((item) => ({
        id: `skin-${item.id}`,
        label: item.label,
        type: 'radio',
        checked: activeSkin === item.id,
        click: () => onSelectSkin?.(item.id)
      }))
    },
    { type: 'separator' },
    {
      id: 'always-on-top',
      label: '置顶',
      type: 'checkbox',
      checked: alwaysOnTop === true,
      click: onToggleAlwaysOnTop
    },
    {
      id: 'click-through',
      label: '点击穿透',
      type: 'checkbox',
      checked: clickThrough === true,
      click: onToggleClickThrough
    },
    {
      id: 'dock-composer',
      label: '吸附到输入框',
      type: 'checkbox',
      checked: dock === true,
      click: onToggleDock
    },
    {
      // dock 开启时窗口位置由输入框决定，回到默认位置无意义 → 置灰
      id: 'reset-position',
      label: '回到默认位置',
      enabled: dock !== true,
      click: onResetPosition
    },
    { type: 'separator' },
    {
      id: 'open-mir',
      label: '打开 MIR',
      click: onOpenMir
    },
    {
      id: 'quit',
      label: '退出宠物',
      click: onQuit
    }
  ]
}

/** 动态加载 electron（纯 Node 环境下调用会抛错，符合预期）。 */
async function loadElectron(ctx) {
  if (ctx && typeof ctx.require === 'function') {
    try {
      return ctx.require('electron')
    } catch {
      /* 回落到 import */
    }
  }
  const mod = await import('electron')
  return mod.default ?? mod
}

function resolvePluginDir(ctx, options) {
  const fromCtx = ctx?.paths?.pluginDir
  if (typeof fromCtx === 'string' && fromCtx) return fromCtx
  if (typeof options.pluginDir === 'string' && options.pluginDir) return options.pluginDir
  // src/main.js 的上一级就是插件根目录
  return fileURLToPath(new URL('..', import.meta.url))
}

/* -------------------------------------------------------------------------- */
/* 运行时                                                                      */
/* -------------------------------------------------------------------------- */

/** 当前插件运行时（单实例；activate 幂等）。 */
let runtime = null

function safeDisplays(screen) {
  try {
    return screen.getAllDisplays()
  } catch {
    return []
  }
}

function safeCursor(screen) {
  try {
    return screen.getCursorScreenPoint()
  } catch {
    return null
  }
}

function findMainWindow(electron, petWindow) {
  let windows = []
  try {
    windows = electron.BrowserWindow.getAllWindows()
  } catch {
    windows = []
  }
  return windows.find((win) => win && !win.isDestroyed() && win !== petWindow) || null
}

/** 透传开关的唯一落点：由 clickThrough 总开关 + 命中状态 + 拖拽状态派生。 */
function applyIgnoreMouse(rt) {
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  const shouldIgnore = rt.clickThrough ? !(rt.pointerOnPet || rt.dragging) : false
  try {
    if (shouldIgnore) win.setIgnoreMouseEvents(true, { forward: true })
    else win.setIgnoreMouseEvents(false)
  } catch (err) {
    rt.logger?.warn('setIgnoreMouseEvents failed:', err?.message ?? err)
  }
}

function savePosition(rt) {
  // 吸附模式位置由输入框决定，不覆盖用户自由位置
  if (rt.dock) return
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  try {
    const [x, y] = win.getPosition()
    rt.ctx.store.set(STORE_POS_KEY, { x, y })
  } catch {
    /* ignore */
  }
}

function readSavedPosition(rt) {
  try {
    const saved = rt.ctx.store.get(STORE_POS_KEY)
    return saved && typeof saved === 'object' ? saved : null
  } catch {
    return null
  }
}

function readSavedSkin(rt) {
  try {
    return normalizeSkin(rt.ctx.store.get(STORE_SKIN_KEY))
  } catch {
    return DEFAULT_SKIN
  }
}

function sendSkinToWindow(rt) {
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  try {
    win.webContents.send(`plugin:${PLUGIN_ID}:${PET_CHANNELS.skin}`, rt.skin)
  } catch {
    /* ignore */
  }
}

function setSkin(rt, skin) {
  const next = normalizeSkin(skin)
  rt.skin = next
  try {
    rt.ctx.store.set(STORE_SKIN_KEY, next)
  } catch {
    /* ignore */
  }
  sendSkinToWindow(rt)
  refreshTrayMenu(rt)
}

function stopDrag(rt, { save = true } = {}) {
  if (rt.dragTimer) {
    clearInterval(rt.dragTimer)
    rt.dragTimer = null
  }
  if (rt.dragging) {
    rt.dragging = false
    if (save) savePosition(rt)
    applyIgnoreMouse(rt)
  }
}

function startDrag(rt, grabOffset) {
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  rt.pointerOnPet = true
  rt.dragging = true
  rt.grabOffset = {
    x: Number(grabOffset?.x) || 0,
    y: Number(grabOffset?.y) || 0
  }
  applyIgnoreMouse(rt)
  if (rt.dragTimer) clearInterval(rt.dragTimer)
  rt.dragTimer = setInterval(() => {
    const target = rt.petWindow
    if (!target || target.isDestroyed()) {
      stopDrag(rt, { save: false })
      return
    }
    const cursor = safeCursor(rt.electron.screen)
    if (!cursor) return
    const pos = positionForDrag(cursor, rt.grabOffset)
    try {
      target.setPosition(pos.x, pos.y, false)
    } catch {
      /* ignore */
    }
  }, DRAG_POLL_MS)
  rt.dragTimer.unref?.()
}

/** 归一化渲染进程上报的 composer-rect 载荷（防御非法值）。 */
function normalizeComposerPayload(payload) {
  const n = (value) => {
    const num = Number(value)
    return Number.isFinite(num) ? num : 0
  }
  // screenX/screenY 缺失/NaN 保留 null（不归一成 0，否则会被当成有效屏幕原点）
  const coordOrNull = (value) => {
    if (value === null || value === undefined) return null
    const num = Number(value)
    return Number.isFinite(num) ? num : null
  }
  if (!payload || typeof payload !== 'object') {
    return {
      visible: false,
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      vw: 0,
      vh: 0,
      screenX: null,
      screenY: null,
      dpr: 1
    }
  }
  const width = Math.max(0, n(payload.width))
  const height = Math.max(0, n(payload.height))
  const vw = Math.max(0, n(payload.vw))
  const vh = Math.max(0, n(payload.vh))
  // visible:true 时 width/height/vw/vh 必须 > 0，否则会算出 clamp 到工作区左上角的垃圾位置
  const claimedVisible = payload.visible === true
  const visible = claimedVisible && width > 0 && height > 0 && vw > 0 && vh > 0
  return {
    visible,
    x: n(payload.x),
    y: n(payload.y),
    width,
    height,
    vw,
    vh,
    screenX: coordOrNull(payload.screenX),
    screenY: coordOrNull(payload.screenY),
    dpr: n(payload.dpr) || 1
  }
}

function clearDockHideTimer(rt) {
  if (rt.dockHideTimer) {
    clearTimeout(rt.dockHideTimer)
    rt.dockHideTimer = null
  }
}

function clearDockTimers(rt) {
  clearDockHideTimer(rt)
  if (rt.dockEventTimer) {
    clearTimeout(rt.dockEventTimer)
    rt.dockEventTimer = null
  }
}

/** 主窗口的可见/最小化/聚焦状态（拿不到时按 false 处理）。 */
function readMainWindowState(rt) {
  const main = rt.mainWindow && !rt.mainWindow.isDestroyed() ? rt.mainWindow : null
  if (!main) return { visible: false, minimized: false, focused: false }
  try {
    return {
      visible: main.isVisible() === true,
      minimized: main.isMinimized() === true,
      focused: main.isFocused() === true
    }
  } catch {
    return { visible: false, minimized: false, focused: false }
  }
}

/** 统一显隐判定入口（纯函数 shouldDockShow 的运行时接线）。 */
function computeDockShouldShow(rt) {
  if (!rt) return false
  const main = readMainWindowState(rt)
  return shouldDockShow({
    userVisible: rt.visible === true,
    dock: rt.dock === true,
    composerVisible: Boolean(rt.lastComposer && rt.lastComposer.visible === true),
    windowVisible: main.visible,
    windowMinimized: main.minimized,
    windowFocused: main.focused
  })
}

function hideDockPet(rt) {
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  try {
    if (win.isVisible()) win.hide()
  } catch {
    /* ignore */
  }
}

/** 隐藏去抖时长：用户手动隐藏 / 最小化立刻藏；输入框消失 100ms、失焦 120ms。 */
function dockHideDelay(rt) {
  if (!rt.visible) return 0
  if (!(rt.lastComposer && rt.lastComposer.visible === true)) return DOCK_COMPOSER_HIDE_MS
  const main = readMainWindowState(rt)
  if (!main.focused) return DOCK_BLUR_HIDE_MS
  return 0
}

/** 吸附定位：宠物脚底贴在输入框右上角外侧（主窗口 contentBounds 原点 + workArea clamp）。 */
function positionDock(rt) {
  const win = rt.petWindow
  const main = rt.mainWindow
  if (!win || win.isDestroyed() || !main || main.isDestroyed()) return
  const payload = rt.lastComposer
  if (!isDockPayloadUsable(payload)) return
  let contentBounds = null
  try {
    contentBounds = main.getContentBounds()
  } catch {
    contentBounds = null
  }
  if (!contentBounds) return
  let workArea = null
  try {
    const center = {
      x: contentBounds.x + contentBounds.width / 2,
      y: contentBounds.y + contentBounds.height / 2
    }
    const display = rt.electron.screen.getDisplayNearestPoint(center)
    workArea = display?.workArea || null
  } catch {
    workArea = null
  }
  const target = computeDockPosition(payload, contentBounds, workArea, PET_WINDOW)
  rt.dockTarget = { x: target.x, y: target.y }
  let current = null
  try {
    const [x, y] = win.getPosition()
    current = { x, y }
  } catch {
    return
  }
  if (!shouldMovePet(current, target)) return
  try {
    win.setPosition(target.x, target.y, false)
  } catch (err) {
    rt.logger?.warn('dock setPosition failed:', err?.message ?? err)
  }
}

/**
 * 吸附模式统一判定入口：showPet / hidePet / resetPosition / 主窗口事件 / 输入框上报全部走这里。
 * 与 rt.visible（用户手动显隐）解耦：shouldShow = rt.visible && dock && composer 可见 && 主窗口可见未最小化且聚焦。
 */
function evaluateDockVisibility(rt, { immediate = false } = {}) {
  if (!rt || rt.disposed || !rt.dock) return
  // 用户已「退出宠物」（enabled=false，窗口与托盘都销毁）：不得被输入框/窗口事件复活
  if (rt.enabled === false) return
  if (computeDockShouldShow(rt)) {
    clearDockHideTimer(rt)
    const win = rt.petWindow && !rt.petWindow.isDestroyed() ? rt.petWindow : ensurePetWindow(rt)
    if (win && !win.isDestroyed()) {
      try {
        if (!win.isVisible()) win.showInactive()
      } catch {
        /* ignore */
      }
      positionDock(rt)
    }
    return
  }
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  let winVisible = false
  try {
    winVisible = win.isVisible() === true
  } catch {
    winVisible = false
  }
  if (!winVisible) return
  const delay = immediate ? 0 : dockHideDelay(rt)
  if (delay <= 0) {
    clearDockHideTimer(rt)
    hideDockPet(rt)
    return
  }
  if (rt.dockHideTimer) return
  rt.dockHideTimer = setTimeout(() => {
    rt.dockHideTimer = null
    if (!rt || rt.disposed || !rt.dock) return
    if (computeDockShouldShow(rt)) return
    hideDockPet(rt)
  }, delay)
  rt.dockHideTimer.unref?.()
}

/** 主窗口 move/resize 等高频事件：16ms 节流重算（用缓存的 lastComposer，不需要 renderer 参与）。 */
function scheduleDockWindowEval(rt) {
  if (!rt || rt.disposed || !rt.dock) return
  if (rt.dockEventTimer) return
  rt.dockEventTimer = setTimeout(() => {
    rt.dockEventTimer = null
    if (!rt || rt.disposed || !rt.dock) return
    evaluateDockVisibility(rt)
  }, DOCK_WINDOW_EVENT_THROTTLE_MS)
  rt.dockEventTimer.unref?.()
}

function disposeMainWindowEvents(rt) {
  for (const off of rt.mainWinDisposers.splice(0)) {
    try {
      off()
    } catch {
      /* ignore */
    }
  }
}

function bindMainWindowEvents(rt, win) {
  disposeMainWindowEvents(rt)
  if (!win || win.isDestroyed()) return
  const on = (event, handler) => {
    try {
      win.on(event, handler)
      rt.mainWinDisposers.push(() => {
        try {
          win.removeListener(event, handler)
        } catch {
          /* ignore */
        }
      })
    } catch {
      /* ignore */
    }
  }
  for (const event of [
    'move',
    'resize',
    'minimize',
    'restore',
    'hide',
    'show',
    'enter-full-screen',
    'leave-full-screen'
  ]) {
    on(event, () => scheduleDockWindowEval(rt))
  }
  // 聚焦立刻显示；失焦走去抖（点托盘/菜单不闪隐）
  on('focus', () => {
    if (rt.dock) evaluateDockVisibility(rt, { immediate: true })
  })
  on('blur', () => {
    if (rt.dock) evaluateDockVisibility(rt)
  })
}

/** 关闭 dock：窗口挪回用户保存的自由位置并恢复原显隐逻辑。 */
function leaveDockMode(rt) {
  const win = rt.petWindow && !rt.petWindow.isDestroyed() ? rt.petWindow : null
  rt.dockTarget = null
  if (win) {
    const displays = safeDisplays(rt.electron.screen)
    const position = resolveInitialPosition(readSavedPosition(rt), displays, PET_WINDOW, DEFAULT_MARGIN)
    try {
      win.setPosition(position.x, position.y, false)
    } catch {
      /* ignore */
    }
  }
  if (rt.visible) {
    const target = win || ensurePetWindow(rt)
    if (target && !target.isDestroyed()) {
      try {
        target.showInactive()
      } catch {
        /* ignore */
      }
    }
  } else if (win) {
    try {
      win.hide()
    } catch {
      /* ignore */
    }
  }
}

/** 切换「吸附到输入框」：写 store → 广播 renderer → 重建托盘 → 立刻生效。 */
function setDock(rt, on) {
  const next = on === true
  if (rt.dock === next) {
    refreshTrayMenu(rt)
    return
  }
  rt.dock = next
  clearDockTimers(rt)
  try {
    rt.ctx.store.set(STORE_DOCK_KEY, next)
  } catch {
    /* ignore */
  }
  try {
    rt.ctx.ipc.send(PET_CHANNELS.dockEnabled, next)
  } catch {
    /* ignore */
  }
  refreshTrayMenu(rt)
  if (next) {
    // 先清算旧坐标并隐藏窗口，等 renderer 发来首个 composer-rect 再走统一显隐判定（不闪跳）
    rt.lastComposer = null
    rt.dockTarget = null
    const win = rt.petWindow
    if (win && !win.isDestroyed()) {
      try {
        win.hide()
      } catch {
        /* ignore */
      }
    }
  } else {
    leaveDockMode(rt)
  }
}

function destroyPetWindow(rt) {
  stopDrag(rt, { save: true })
  rt.pointerOnPet = false
  rt.hitBox = null
  const win = rt.petWindow
  rt.petWindow = null
  if (!win) return
  try {
    if (!win.isDestroyed()) win.destroy()
  } catch {
    /* ignore */
  }
}

function ensurePetWindow(rt) {
  if (rt.petWindow && !rt.petWindow.isDestroyed()) return rt.petWindow
  const { BrowserWindow, screen } = rt.electron
  const displays = safeDisplays(screen)
  const position = resolveInitialPosition(readSavedPosition(rt), displays, PET_WINDOW, DEFAULT_MARGIN)
  const options = buildPetWindowOptions(rt.preloadPath, PET_WINDOW)
  const win = new BrowserWindow({ ...options, x: position.x, y: position.y })
  rt.petWindow = win
  rt.pointerOnPet = false

  // 透明区域默认整窗穿透，页面命中宠物身体后再关掉（forward 让页面仍能收到 mousemove）
  try {
    win.setIgnoreMouseEvents(true, { forward: true })
  } catch (err) {
    rt.logger?.warn('initial setIgnoreMouseEvents failed:', err?.message ?? err)
  }
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  } catch (err) {
    rt.logger?.warn('setVisibleOnAllWorkspaces failed:', err?.message ?? err)
  }
  if (rt.alwaysOnTop) {
    try {
      win.setAlwaysOnTop(true, 'screen-saver')
    } catch (err) {
      rt.logger?.warn('setAlwaysOnTop failed:', err?.message ?? err)
    }
  }

  win.on('closed', () => {
    if (rt.petWindow === win) {
      rt.petWindow = null
      rt.pointerOnPet = false
      rt.hitBox = null
      stopDrag(rt, { save: false })
    }
  })
  win.webContents.on('did-finish-load', () => {
    if (win.isDestroyed()) return
    sendSkinToWindow(rt)
    if (rt.dock) {
      evaluateDockVisibility(rt, { immediate: true })
    } else if (rt.visible) {
      try {
        win.showInactive()
      } catch {
        /* ignore */
      }
    }
  })

  win.loadFile(rt.htmlPath).catch((err) => {
    rt.logger?.warn('loadFile pet.html failed:', err?.message ?? err)
  })
  return win
}

function showPet(rt) {
  rt.visible = true
  if (rt.dock) {
    clearDockHideTimer(rt)
    evaluateDockVisibility(rt, { immediate: true })
    refreshTrayMenu(rt)
    return
  }
  const win = rt.petWindow && !rt.petWindow.isDestroyed() ? rt.petWindow : ensurePetWindow(rt)
  if (win && !win.isDestroyed()) {
    try {
      win.showInactive()
    } catch {
      /* ignore */
    }
  }
  refreshTrayMenu(rt)
}

function hidePet(rt) {
  rt.visible = false
  clearDockHideTimer(rt)
  const win = rt.petWindow
  if (win && !win.isDestroyed()) {
    try {
      win.hide()
    } catch {
      /* ignore */
    }
  }
  refreshTrayMenu(rt)
}

function resetPosition(rt) {
  // dock 开启时托盘项置灰，这里再兜一道
  if (rt.dock) return
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  const displays = safeDisplays(rt.electron.screen)
  const position = resolveInitialPosition(null, displays, PET_WINDOW, DEFAULT_MARGIN)
  try {
    win.setPosition(position.x, position.y, false)
  } catch {
    /* ignore */
  }
  savePosition(rt)
}

function openMir(rt) {
  const main = rt.mainWindow && !rt.mainWindow.isDestroyed()
    ? rt.mainWindow
    : findMainWindow(rt.electron, rt.petWindow)
  if (!main) return
  try {
    if (main.isMinimized()) main.restore()
    main.show()
    main.focus()
  } catch {
    /* ignore */
  }
}

function quitPet(rt) {
  rt.enabled = false
  try {
    rt.ctx.store.set(STORE_ENABLED_KEY, false)
  } catch {
    /* ignore */
  }
  destroyPetWindow(rt)
  destroyTray(rt)
}

function refreshTrayMenu(rt) {
  const { Menu } = rt.electron
  if (!rt.tray || rt.trayDestroyed) return
  const template = buildTrayMenuTemplate({
    visible: rt.visible,
    alwaysOnTop: rt.alwaysOnTop,
    clickThrough: rt.clickThrough,
    skin: rt.skin,
    dock: rt.dock,
    onToggleVisible: () => {
      if (rt.visible) hidePet(rt)
      else showPet(rt)
    },
    onSelectSkin: (skin) => setSkin(rt, skin),
    onToggleAlwaysOnTop: () => {
      rt.alwaysOnTop = !rt.alwaysOnTop
      const win = rt.petWindow
      if (win && !win.isDestroyed()) {
        try {
          win.setAlwaysOnTop(rt.alwaysOnTop, 'screen-saver')
        } catch {
          /* ignore */
        }
      }
      refreshTrayMenu(rt)
    },
    onToggleClickThrough: () => {
      rt.clickThrough = !rt.clickThrough
      applyIgnoreMouse(rt)
      refreshTrayMenu(rt)
    },
    onToggleDock: () => setDock(rt, !rt.dock),
    onResetPosition: () => resetPosition(rt),
    onOpenMir: () => openMir(rt),
    onQuit: () => quitPet(rt)
  })
  try {
    rt.tray.setContextMenu(Menu.buildFromTemplate(template))
  } catch (err) {
    rt.logger?.warn('setContextMenu failed:', err?.message ?? err)
  }
}

function createTray(rt) {
  const { Tray, nativeImage } = rt.electron
  try {
    const image = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL)
    if (process.platform === 'darwin' && typeof image.setTemplateImage === 'function') {
      image.setTemplateImage(true)
    }
    const tray = new Tray(image)
    tray.setToolTip('MIR 桌宠')
    rt.tray = tray
    rt.trayDestroyed = false
    refreshTrayMenu(rt)
  } catch (err) {
    // 降级：托盘建不起来时宠物窗口照常工作（日志里说明原因）
    rt.tray = null
    rt.logger?.warn('Tray creation failed, pet window still works:', err?.message ?? err)
  }
}

function destroyTray(rt) {
  rt.trayDestroyed = true
  const tray = rt.tray
  rt.tray = null
  if (!tray) return
  try {
    tray.destroy()
  } catch {
    /* ignore */
  }
}

/** 兜底轮询：鼠标已经离开窗口（页面还没来得及回报）时强制恢复穿透。 */
function pollPointer(rt) {
  if (rt.dragging || !rt.clickThrough || !rt.visible) return
  const win = rt.petWindow
  if (!win || win.isDestroyed()) return
  const cursor = safeCursor(rt.electron.screen)
  if (!cursor) return
  let bounds = null
  try {
    bounds = win.getBounds()
  } catch {
    bounds = null
  }
  if (!bounds) return
  const inside = rt.hitBox ? hitTestPet(cursor, bounds, rt.hitBox) : pointInRect(cursor, bounds)
  if (!inside && rt.pointerOnPet) {
    rt.pointerOnPet = false
    applyIgnoreMouse(rt)
  }
}

function bindMainWindow(rt, win) {
  if (!win || win.isDestroyed() || win === rt.petWindow) return
  if (rt.mainWindow && !rt.mainWindow.isDestroyed()) return
  rt.mainWindow = win
  bindMainWindowEvents(rt, win)
  win.once('closed', () => {
    disposeMainWindowEvents(rt)
    if (rt.mainWindow === win) rt.mainWindow = null
    // 主窗口关闭：销毁宠物窗口，别破坏 MIR 的 window-all-closed / activate 语义
    destroyPetWindow(rt)
  })
}

/** 对外暴露的主入口：activate(ctx)。 */
export async function activate(ctx, options = {}) {
  if (runtime) return
  const electron = options.electron || (await loadElectron(ctx))
  const pluginDir = resolvePluginDir(ctx, options)
  const rt = {
    ctx,
    electron,
    pluginDir,
    // 注意：必须是 .mjs（package.json 为 type:module，.js preload 会被 Electron 按 CJS 加载而报
    // `require is not defined`，实测见 README「踩坑」）
    preloadPath: join(pluginDir, 'src', 'preload.mjs'),
    htmlPath: join(pluginDir, 'src', 'pet.html'),
    logger: ctx?.logger ?? console,
    petWindow: null,
    mainWindow: null,
    tray: null,
    trayDestroyed: false,
    enabled: true,
    visible: true,
    alwaysOnTop: true,
    clickThrough: true,
    skin: DEFAULT_SKIN,
    dock: false,
    lastComposer: null,
    dockTarget: null,
    dockHideTimer: null,
    dockEventTimer: null,
    mainWinDisposers: [],
    pointerOnPet: false,
    dragging: false,
    grabOffset: { x: 0, y: 0 },
    dragTimer: null,
    pointerTimer: null,
    disposers: [],
    disposed: false
  }
  runtime = rt

  try {
    rt.enabled = ctx.store.get(STORE_ENABLED_KEY) !== false
  } catch {
    rt.enabled = true
  }
  rt.skin = readSavedSkin(rt)
  try {
    rt.dock = ctx.store.get(STORE_DOCK_KEY) === true
  } catch {
    rt.dock = false
  }

  // 1) 宠物页上报的指针状态 / 命中盒 / 拖拽
  ctx.ipc.registerOn(PET_CHANNELS.pointer, (payload) => {
    if (rt.disposed) return
    rt.pointerOnPet = payload === true
    applyIgnoreMouse(rt)
  })
  ctx.ipc.registerOn(PET_CHANNELS.hitbox, (payload) => {
    if (!payload || typeof payload !== 'object') return
    rt.hitBox = {
      x: Number(payload.x) || 0,
      y: Number(payload.y) || 0,
      width: Math.max(0, Number(payload.width) || 0),
      height: Math.max(0, Number(payload.height) || 0)
    }
  })
  ctx.ipc.registerOn(PET_CHANNELS.dragStart, (payload) => {
    if (rt.disposed) return
    // 吸附模式下窗口位置由输入框决定，忽略拖拽
    if (rt.dock) return
    const cursor = safeCursor(electron.screen)
    const win = rt.petWindow
    if (!win || win.isDestroyed()) return
    let grab = payload
    if (cursor) {
      try {
        grab = computeDragGrabOffset(cursor, win.getBounds())
      } catch {
        /* 用页面传的偏移 */
      }
    }
    startDrag(rt, grab)
  })
  ctx.ipc.registerOn(PET_CHANNELS.dragEnd, () => {
    if (rt.disposed) return
    stopDrag(rt)
  })
  ctx.ipc.registerOn(PET_CHANNELS.skin, (payload) => {
    if (rt.disposed) return
    setSkin(rt, payload)
  })
  // 渲染层激活时问一次当前开关（解决插件重载 / 渲染层晚于主进程激活的不同步）
  ctx.ipc.registerOn(PET_CHANNELS.dockHello, () => {
    if (rt.disposed) return
    try {
      ctx.ipc.send(PET_CHANNELS.dockEnabled, rt.dock === true)
    } catch {
      /* ignore */
    }
  })
  // 渲染层上报输入框矩形（仅变化时发，空闲 0 IPC）
  ctx.ipc.registerOn(PET_CHANNELS.composerRect, (payload) => {
    if (rt.disposed) return
    rt.lastComposer = normalizeComposerPayload(payload)
    if (rt.dock) evaluateDockVisibility(rt)
  })
  // teardown 时注销本插件新增的 IPC 监听，避免插件重载泄漏
  rt.disposers.push(() => {
    try {
      electron.ipcMain?.removeAllListeners?.(`plugin:${PLUGIN_ID}:${PET_CHANNELS.composerRect}`)
    } catch {
      /* ignore */
    }
    try {
      electron.ipcMain?.removeAllListeners?.(`plugin:${PLUGIN_ID}:${PET_CHANNELS.dockHello}`)
    } catch {
      /* ignore */
    }
  })

  // 2) 托盘（先建托盘，「显示宠物」可以在宠物被关掉后把它拉回来）
  createTray(rt)

  // 3) 宠物窗口
  if (rt.enabled) ensurePetWindow(rt)
  if (rt.enabled && rt.dock) evaluateDockVisibility(rt, { immediate: true })

  // 4) 主窗口生命周期跟踪
  const { app } = electron
  const onWindowCreated = (_event, win) => {
    if (rt.disposed) return
    if (win && win === rt.petWindow) return
    bindMainWindow(rt, win)
    if (rt.dock) evaluateDockVisibility(rt, { immediate: true })
    if (rt.enabled && rt.visible && (!rt.petWindow || rt.petWindow.isDestroyed())) {
      ensurePetWindow(rt)
    }
  }
  const onBeforeQuit = () => {
    teardown()
  }
  try {
    app.on('browser-window-created', onWindowCreated)
    app.on('before-quit', onBeforeQuit)
    rt.disposers.push(() => app.removeListener('browser-window-created', onWindowCreated))
    rt.disposers.push(() => app.removeListener('before-quit', onBeforeQuit))
    // 已存在的窗口（运行时重新启用插件的场景）
    for (const win of electron.BrowserWindow.getAllWindows()) bindMainWindow(rt, win)
  } catch {
    /* ignore */
  }

  // 5) 兜底轮询
  rt.pointerTimer = setInterval(() => pollPointer(rt), POINTER_POLL_MS)
  rt.pointerTimer.unref?.()

  // 6) 释放钩子（运行时禁用插件会立刻跑）
  ctx.onDispose(() => teardown())
}

function teardown() {
  const rt = runtime
  if (!rt || rt.disposed) return
  rt.disposed = true
  runtime = null
  if (rt.pointerTimer) {
    clearInterval(rt.pointerTimer)
    rt.pointerTimer = null
  }
  clearDockTimers(rt)
  disposeMainWindowEvents(rt)
  stopDrag(rt, { save: false })
  destroyPetWindow(rt)
  destroyTray(rt)
  for (const dispose of rt.disposers.splice(0)) {
    try {
      dispose()
    } catch {
      /* ignore */
    }
  }
  rt.mainWindow = null
}

/** MIR 若调用 deactivate 也走同一条清理路径（与 onDispose 幂等）。 */
export function deactivate() {
  teardown()
}

/** 测试/调试用：读取当前运行时快照（只读拷贝）。 */
export function getPetRuntime() {
  if (!runtime) return null
  return {
    enabled: runtime.enabled,
    visible: runtime.visible,
    alwaysOnTop: runtime.alwaysOnTop,
    clickThrough: runtime.clickThrough,
    skin: runtime.skin,
    dragging: runtime.dragging,
    pointerOnPet: runtime.pointerOnPet,
    dock: runtime.dock === true,
    dockShouldShow: computeDockShouldShow(runtime),
    composerVisible: Boolean(runtime.lastComposer && runtime.lastComposer.visible === true),
    dockTarget: runtime.dockTarget ? { x: runtime.dockTarget.x, y: runtime.dockTarget.y } : null,
    hasWindow: Boolean(runtime.petWindow && !runtime.petWindow.isDestroyed()),
    hasTray: Boolean(runtime.tray),
    hasMainWindow: Boolean(runtime.mainWindow && !runtime.mainWindow.isDestroyed())
  }
}

export { PET_STATE, createModel, derivePetState, computeDefaultPosition }
export { applyEvent, applyMonitor, applyPermissions, applySnapshot, applyTasks, applyToast, applyUnread }
