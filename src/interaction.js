/**
 * 桌宠点击交互（纯函数模块：无 electron / 无 DOM 依赖，可直接单测）。
 *
 * 职责只有三件事：
 *   1. 单击 / 双击判定（延迟窗口，互斥，绝不一次点击触发两套动作）
 *   2. 动作池（单击 = 轻量小动作 300~500ms；双击 = 更明显 + 短气泡）
 *   3. 动作播放器（往**共用容器** #pet 上加 class → 到点自动摘掉，不叠加）
 *
 * 视觉实现在 src/pet.html：`#pet.<className>` 选择器 + CSS keyframes。
 * 因为动作挂在 #pet（4 套形象共用的容器）上，cloud / cat / fox / bot 都能正常播放；
 * 状态动画（.skin-art 上的 float / breathe …）仍在子元素上，两者是组合关系不互相覆盖。
 */

/** 单击判定窗口（ms）：窗口内收到第二次点击 → 双击，单击动作被取消。 */
export const CLICK_WINDOW_MS = 280

/** 动作 class 前缀（类名 = 前缀 + 动作 id）。 */
export const ACTION_CLASS_PREFIX = 'pet-act-'

/** 单击动作：轻量、300~500ms，无气泡。 */
export const SINGLE_ACTIONS = [
  { id: 'hop', label: '轻跳一下', className: 'pet-act-hop', durationMs: 420 },
  { id: 'wiggle', label: '左右摇摆', className: 'pet-act-wiggle', durationMs: 460 },
  { id: 'blink', label: '眨眼闪一下', className: 'pet-act-blink', durationMs: 340 }
]

/** 双击动作：更明显，并冒一个短气泡（tipMs 内自动收回，与状态气泡共用同一入口）。 */
export const DOUBLE_ACTIONS = [
  { id: 'spin', label: '原地转一圈', className: 'pet-act-spin', durationMs: 620, bubble: '转一圈～', tipMs: 1500 },
  {
    id: 'double-hop',
    label: '连跳两下',
    className: 'pet-act-double-hop',
    durationMs: 600,
    bubble: '嘿咻～',
    tipMs: 1500
  }
]

/** 全部动作 class（播放前统一清一遍，避免残留叠加）。 */
export const ACTION_CLASSES = [...SINGLE_ACTIONS, ...DOUBLE_ACTIONS].map((action) => action.className)

/** 从动作池里随机挑一个（rng 可注入，便于测试）。intent 非 single/double 时返回 null。 */
export function pickAction(intent, random = Math.random) {
  const pool = intent === 'double' ? DOUBLE_ACTIONS : intent === 'single' ? SINGLE_ACTIONS : null
  if (!pool) return null
  const raw = typeof random === 'function' ? Number(random()) : Number(random)
  const ratio = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 0.999999) : 0
  return pool[Math.floor(ratio * pool.length)] || pool[0]
}

/** 点击状态只有「有没有一个等待结算的单击」。 */
export function createClickState() {
  return { pendingAt: null }
}

function normalizeWindow(windowMs) {
  const ms = Number(windowMs)
  return Number.isFinite(ms) && ms > 0 ? ms : CLICK_WINDOW_MS
}

function pendingOf(state) {
  if (!state || typeof state !== 'object') return null
  const at = state.pendingAt
  if (typeof at !== 'number' || !Number.isFinite(at) || at < 0) return null
  return at
}

/**
 * 收到一次（非拖拽的）左键点击时调用。
 *
 *   - 窗口内没有挂起的单击 → {@link intent:'pending'}：开始计时，delayMs 后若没有第二次点击，
 *     再调 settleClickIntent 结算成 single。
 *   - 窗口内已有挂起的单击 → {@link intent:'double'}：state 立刻清空，
 *     调用方应取消那个定时器，因此这次点击**只会**跑双击动作。
 *
 * @returns {{ intent: 'pending' | 'double', delayMs: number, state: { pendingAt: number | null } }}
 */
export function resolveClickIntent(state, now, windowMs = CLICK_WINDOW_MS) {
  const t = Number(now)
  const at = Number.isFinite(t) && t >= 0 ? t : 0
  const window = normalizeWindow(windowMs)
  const pendingAt = pendingOf(state)
  if (pendingAt !== null && at >= pendingAt && at - pendingAt <= window) {
    return { intent: 'double', delayMs: 0, state: { pendingAt: null } }
  }
  return { intent: 'pending', delayMs: window, state: { pendingAt: at } }
}

/**
 * 单击窗口到期（定时器到点）时结算：还有挂起的单击 → 'single'；已被双击清空 → null。
 * @returns {{ intent: 'single' | null, state: { pendingAt: number | null } }}
 */
export function settleClickIntent(state) {
  const pendingAt = pendingOf(state)
  if (pendingAt !== null) return { intent: 'single', state: { pendingAt: null } }
  return { intent: null, state: { pendingAt: null } }
}

/**
 * 动作播放器：往目标元素上加动作 class，到点自动摘掉。
 * target / 定时器 / 随机数都可注入，所以能在纯 Node 里断言「class 加上后会被清除」。
 *
 * @param {object} options
 * @param {() => { classList?: { add(c: string): void, remove(c: string): void } } | null} [options.getTarget]
 * @param {(fn: () => void, ms: number) => unknown} [options.setTimer]
 * @param {(id: unknown) => void} [options.clearTimer]
 * @param {() => number} [options.random]
 */
export function createActionRunner(options = {}) {
  const getTarget = typeof options.getTarget === 'function' ? options.getTarget : () => null
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms)
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (id) => clearTimeout(id)
  const random = typeof options.random === 'function' ? options.random : Math.random
  let active = null

  function strip(el) {
    if (!el || !el.classList) return
    for (const cls of ACTION_CLASSES) el.classList.remove(cls)
  }

  /** 立刻停掉当前动作（清定时器 + 摘 class）。 */
  function clear() {
    if (!active) return null
    const { action, timer } = active
    active = null
    try {
      clearTimer(timer)
    } catch {
      /* ignore */
    }
    const el = getTarget()
    if (el && el.classList) el.classList.remove(action.className)
    return action
  }

  /** 播放一次动作：先清掉上一个（不叠加），再挂新 class + 到点自动摘掉。 */
  function play(intent) {
    const action = pickAction(intent, random)
    if (!action) return null
    clear()
    const el = getTarget()
    if (el && el.classList) {
      strip(el)
      // 强制回流：同一个 class 连着播也能重新触发 CSS 动画
      void el.offsetWidth
      el.classList.add(action.className)
    }
    const timer = setTimer(() => {
      if (!active || active.action !== action) return
      active = null
      const target = getTarget()
      if (target && target.classList) target.classList.remove(action.className)
    }, action.durationMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
    active = { action, timer }
    return action
  }

  return {
    play,
    clear,
    isPlaying: () => Boolean(active),
    current: () => (active ? active.action : null)
  }
}
