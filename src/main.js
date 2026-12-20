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
  computeDragGrabOffset,
  hitTestPet,
  pointInRect,
  positionForDrag,
  resolveInitialPosition
} from './geometry.js'

export const PLUGIN_ID = 'mir-pet'

/** ctx.store 的键（实际落盘键为 `plugin:mir-pet:<key>`）。 */
export const STORE_POS_KEY = 'pos'
export const STORE_ENABLED_KEY = 'enabled'
export const STORE_SKIN_KEY = 'skin'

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
  skin: 'skin'
}

/** 拖拽时跟随鼠标的轮询间隔（ms）。 */
export const DRAG_POLL_MS = 16
/** 点击穿透的兜底轮询间隔（ms）：只负责把 ignore 重新打开，不负责关闭。 */
export const POINTER_POLL_MS = 400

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
    onToggleVisible,
    onToggleAlwaysOnTop,
    onToggleClickThrough,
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
      id: 'reset-position',
      label: '回到默认位置',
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
    if (rt.visible) {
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
  win.once('closed', () => {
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

  // 2) 托盘（先建托盘，「显示宠物」可以在宠物被关掉后把它拉回来）
  createTray(rt)

  // 3) 宠物窗口
  if (rt.enabled) ensurePetWindow(rt)

  // 4) 主窗口生命周期跟踪
  const { app } = electron
  const onWindowCreated = (_event, win) => {
    if (rt.disposed) return
    if (win && win === rt.petWindow) return
    bindMainWindow(rt, win)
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
    hasWindow: Boolean(runtime.petWindow && !runtime.petWindow.isDestroyed()),
    hasTray: Boolean(runtime.tray),
    hasMainWindow: Boolean(runtime.mainWindow && !runtime.mainWindow.isDestroyed())
  }
}

export { PET_STATE, createModel, derivePetState, computeDefaultPosition }
export { applyEvent, applyMonitor, applyPermissions, applySnapshot, applyTasks, applyToast, applyUnread }
