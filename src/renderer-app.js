/**
 * 「吸附到输入框」渲染层实现：只做纯 DOM（不 import Vue/Pinia、无第三方依赖）。
 *
 * 职责：
 *   1. 找 MIR 消息输入框（.composer-box 等），按 src/composer.js 的纯函数判定可见性；
 *   2. 只在 rect 变化 > 0.5px 或可见性翻转时通过 IPC 上报 `composer-rect`（空闲 0 IPC）；
 *   3. 监听主进程的 `dock-enabled` 开关，激活时发 `dock-hello` 让主进程回报当前开关
 *      （解决插件重载 / 渲染层晚于主进程激活的不同步）。
 *
 * 观察者只在 dock 开启时运行：ResizeObserver（.composer-box + body）+ window resize +
 * visibilitychange 立即测，再叠一条 rAF + 最小 80ms 间隔的轮询兜底。
 */

import {
  COMPOSER_SELECTORS,
  DOCK_POLL_MIN_MS,
  buildComposerPayload,
  composerPayloadChanged,
  isComposerVisible,
  pickComposer
} from './composer.js'

/** 与主进程 PET_CHANNELS 保持一致（ctx.ipc 自动加 plugin:mir-pet: 前缀）。 */
export const RENDERER_CHANNELS = {
  composerRect: 'composer-rect',
  dockEnabled: 'dock-enabled',
  dockHello: 'dock-hello'
}

function readEnv() {
  return {
    vw: typeof window !== 'undefined' ? window.innerWidth : 0,
    vh: typeof window !== 'undefined' ? window.innerHeight : 0,
    screenX: typeof window !== 'undefined' ? window.screenX : 0,
    screenY: typeof window !== 'undefined' ? window.screenY : 0,
    dpr: typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1
  }
}

function collectComposerNodes() {
  for (const selector of COMPOSER_SELECTORS) {
    let nodes = []
    try {
      nodes = Array.from(document.querySelectorAll(selector))
    } catch {
      nodes = []
    }
    if (nodes.length > 0) return nodes
  }
  return []
}

let active = null

/** 渲染层入口：ctx 来自 MIR 的 renderer plugin context。 */
export function activate(ctx) {
  if (active) return
  if (typeof document === 'undefined' || typeof window === 'undefined') return

  const state = {
    ctx,
    disposed: false,
    dockEnabled: false,
    lastPayload: null,
    observed: new Set(),
    resizeObserver: null,
    rafId: null,
    lastPollAt: 0,
    unsubDock: null
  }
  active = state

  function observeNodes(nodes) {
    const ro = state.resizeObserver
    if (!ro) return
    for (const el of nodes) {
      if (!el || state.observed.has(el)) continue
      state.observed.add(el)
      try {
        ro.observe(el)
      } catch {
        /* ignore */
      }
    }
  }

  function measure() {
    if (state.disposed) return
    const nodes = collectComposerNodes()
    observeNodes(nodes)
    const env = readEnv()
    const activeEl = document.activeElement || null
    const candidates = nodes.map((el) => {
      let rect = { left: 0, top: 0, width: 0, height: 0 }
      try {
        rect = el.getBoundingClientRect()
      } catch {
        /* ignore */
      }
      let checkVisible = true
      if (typeof el.checkVisibility === 'function') {
        try {
          // 非激活项目层是 visibility:hidden，rect 仍然非零，必须用 checkVisibility 才能判对
          checkVisible =
            el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }) === true
        } catch {
          checkVisible = true
        }
      }
      const visible = isComposerVisible({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        vw: env.vw,
        vh: env.vh,
        checkVisible
      })
      const focused = Boolean(activeEl && typeof el.contains === 'function' && el.contains(activeEl))
      return { visible, focused, x: rect.left, y: rect.top, width: rect.width, height: rect.height }
    })
    const index = pickComposer(candidates)
    const chosen = index >= 0 ? candidates[index] : null
    const payload = buildComposerPayload(chosen, env)
    if (!composerPayloadChanged(state.lastPayload, payload)) return
    state.lastPayload = payload
    try {
      ctx.ipc.send(RENDERER_CHANNELS.composerRect, payload)
    } catch (err) {
      ctx.logger?.warn?.('send composer-rect failed:', err?.message ?? err)
    }
  }

  function loop(ts) {
    if (state.disposed || !state.dockEnabled) {
      state.rafId = null
      return
    }
    const now =
      typeof ts === 'number'
        ? ts
        : typeof performance !== 'undefined'
          ? performance.now()
          : Date.now()
    if (now - state.lastPollAt >= DOCK_POLL_MIN_MS) {
      state.lastPollAt = now
      measure()
    }
    state.rafId = requestAnimationFrame(loop)
  }

  function onResize() {
    measure()
  }

  function startTracking() {
    if (state.disposed) return
    if (!state.resizeObserver && typeof ResizeObserver !== 'undefined') {
      state.resizeObserver = new ResizeObserver(() => measure())
    }
    if (state.resizeObserver) {
      if (document.body) {
        try {
          state.resizeObserver.observe(document.body)
        } catch {
          /* ignore */
        }
      }
      observeNodes(collectComposerNodes())
    }
    window.addEventListener('resize', onResize)
    document.addEventListener('visibilitychange', onResize)
    state.lastPollAt = 0
    measure()
    if (typeof requestAnimationFrame === 'function' && state.rafId === null) {
      state.rafId = requestAnimationFrame(loop)
    }
  }

  function stopTracking() {
    if (state.rafId !== null && typeof cancelAnimationFrame === 'function') {
      try {
        cancelAnimationFrame(state.rafId)
      } catch {
        /* ignore */
      }
    }
    state.rafId = null
    window.removeEventListener('resize', onResize)
    document.removeEventListener('visibilitychange', onResize)
    if (state.resizeObserver) {
      try {
        state.resizeObserver.disconnect()
      } catch {
        /* ignore */
      }
      state.resizeObserver = null
    }
    state.observed.clear()
    // 停用时如果之前上报过「可见」，补一条不可见，避免主进程留着过期坐标
    if (state.lastPayload && state.lastPayload.visible) {
      const payload = buildComposerPayload(null, readEnv())
      state.lastPayload = payload
      try {
        ctx.ipc.send(RENDERER_CHANNELS.composerRect, payload)
      } catch {
        /* ignore */
      }
    } else {
      state.lastPayload = null
    }
  }

  function setEnabled(next) {
    const on = next === true
    if (on === state.dockEnabled) return
    state.dockEnabled = on
    if (on) startTracking()
    else stopTracking()
  }

  // 供 deactivate 复用同一条停止路径（移除监听 / 断开观察者 / 取消 rAF）
  state.stopTracking = stopTracking

  state.unsubDock = ctx.ipc.on(RENDERER_CHANNELS.dockEnabled, (flag) => {
    setEnabled(flag === true)
  })

  // 主动问一次主进程当前开关（插件重载 / 渲染层晚于主进程激活时不同步）
  try {
    ctx.ipc.send(RENDERER_CHANNELS.dockHello)
  } catch {
    /* ignore */
  }
}

export function deactivate() {
  const state = active
  active = null
  if (!state) return
  try {
    if (typeof state.unsubDock === 'function') state.unsubDock()
  } catch {
    /* ignore */
  }
  state.unsubDock = null
  state.disposed = true
  if (state.dockEnabled) {
    state.dockEnabled = false
    try {
      state.stopTracking?.()
    } catch {
      /* ignore */
    }
  }
}
