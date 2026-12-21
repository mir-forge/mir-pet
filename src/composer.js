/**
 * 渲染进程「输入框吸附」纯逻辑（无 DOM / 无 electron 依赖，可在 Node 里单测）。
 *
 * 真正的 DOM 观察与 IPC 在 src/renderer-app.js；这里只放可断言的判定函数，
 * 保证「同一语义只有一处实现」。
 */

/** 输入框候选选择器（按优先级从高到低）。 */
export const COMPOSER_SELECTORS = [
  '[data-mir-composer-box]',
  '.composer-box',
  '[data-mir-composer]',
  '.composer'
]

/** 轮询兜底间隔（ms，另受 rAF 帧率约束）。 */
export const DOCK_POLL_MIN_MS = 80

/** 上报阈值：rect 变化超过该值才发 IPC。 */
export const COMPOSER_CHANGE_EPSILON = 0.5

/** 宽/高小于该值视为不可见（隐藏折叠的元素 rect 可能是 0）。 */
export const COMPOSER_MIN_SIZE = 2

/**
 * 单个候选元素是否「真的可见」。
 * @param {object} input { x, y, width, height, vw, vh, checkVisible }
 *   checkVisible: el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }) 的结果；
 *   为 false → 不可见（非激活项目层是 visibility:hidden，rect 仍然非零）；true / null / undefined 视为通过。
 */
export function isComposerVisible(input) {
  if (!input || typeof input !== 'object') return false
  const width = Number(input.width)
  const height = Number(input.height)
  if (!Number.isFinite(width) || !Number.isFinite(height)) return false
  if (width < COMPOSER_MIN_SIZE || height < COMPOSER_MIN_SIZE) return false
  if (input.checkVisible === false) return false
  const x = Number(input.x)
  const y = Number(input.y)
  const vw = Number(input.vw)
  const vh = Number(input.vh)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return false
  // 与视口无交集
  if (x + width <= 0 || y + height <= 0 || x >= vw || y >= vh) return false
  return true
}

/**
 * 多候选（分屏）选一个：优先「可见且包含 activeElement」，否则第一个可见。
 * @param {Array<{visible: boolean, focused?: boolean}>} candidates
 * @returns {number} 选中下标；没有可见候选返回 -1
 */
export function pickComposer(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return -1
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i]
    if (item && item.visible && item.focused) return i
  }
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i]
    if (item && item.visible) return i
  }
  return -1
}

/**
 * 比较两次上报载荷，判断是否需要发 IPC（rect 变化 > 0.5px 或可见性翻转）。
 */
export function composerPayloadChanged(prev, next, epsilon = COMPOSER_CHANGE_EPSILON) {
  if (!prev || !next) return true
  const prevVisible = prev.visible === true
  const nextVisible = next.visible === true
  if (prevVisible !== nextVisible) return true
  if (!nextVisible) return false
  // screenX/screenY 必须比：主窗口被拖动时输入框相对 rect 与视口尺寸不变，
  // 只有 window.screenX/screenY 变化；漏掉它们会导致宠物被钉在旧位置。
  const keys = ['x', 'y', 'width', 'height', 'vw', 'vh', 'screenX', 'screenY']
  for (const key of keys) {
    const a = Number(prev[key])
    const b = Number(next[key])
    if (!Number.isFinite(a) || !Number.isFinite(b)) return true
    if (Math.abs(a - b) > epsilon) return true
  }
  return false
}

/** 不可见时的标准载荷（保留视口尺寸与窗口屏幕原点）。 */
export function emptyComposerPayload(env = {}) {
  const vw = Number(env.vw) || 0
  const vh = Number(env.vh) || 0
  return {
    visible: false,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    vw,
    vh,
    screenX: Number(env.screenX) || 0,
    screenY: Number(env.screenY) || 0,
    dpr: Number(env.dpr) || 1
  }
}

/**
 * 由候选元素测量结果构造上报载荷（纯函数，DOM 侧只负责取 rect / checkVisibility / focused）。
 * @param {object|null} measured { x, y, width, height, visible }
 * @param {object} env { vw, vh, screenX, screenY, dpr }
 */
export function buildComposerPayload(measured, env = {}) {
  const base = emptyComposerPayload(env)
  if (!measured || measured.visible !== true) return base
  return {
    ...base,
    visible: true,
    x: Number(measured.x) || 0,
    y: Number(measured.y) || 0,
    width: Number(measured.width) || 0,
    height: Number(measured.height) || 0
  }
}
