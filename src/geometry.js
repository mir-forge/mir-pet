/**
 * 桌宠几何计算（纯函数，无 electron 依赖，可单测）。
 *
 * 坐标约定：
 *   - 「屏幕坐标」= Electron 的 DIP 屏幕坐标（screen.getCursorScreenPoint / win.getBounds 同源）。
 *   - 「页面坐标」= 宠物窗口内 CSS 像素（窗口 zoom 固定 1，因此 CSS px === DIP）。
 */

/** 宠物窗口尺寸（DIP）。宽度给气泡留出换行空间，高度 = 气泡区 + 宠物区。 */
export const PET_WINDOW = { width: 168, height: 184 }

/** 距屏幕工作区边缘的默认边距。 */
export const DEFAULT_MARGIN = 24

/** 判定「窗口还在屏幕内」所需的最小可见尺寸（任一显示器工作区内的重叠宽/高下限）。 */
export const MIN_VISIBLE_PX = 32

function num(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function round(value) {
  return Math.round(num(value, 0))
}

/** 把 Electron 的 display 数组整理成 { workArea, primary } 形式（只留必需字段）。 */
export function normalizeDisplays(displays) {
  const list = Array.isArray(displays) ? displays : []
  const out = []
  for (const display of list) {
    if (!display || typeof display !== 'object') continue
    const area = display.workArea || display.bounds
    if (!area || typeof area !== 'object') continue
    out.push({
      primary: display.primary === true,
      workArea: {
        x: num(area.x),
        y: num(area.y),
        width: Math.max(0, num(area.width)),
        height: Math.max(0, num(area.height))
      }
    })
  }
  return out
}

/** 主显示器（无 primary 标记时退回第一个）。 */
export function primaryDisplay(displays) {
  const list = normalizeDisplays(displays)
  return list.find((item) => item.primary) || list[0] || null
}

/**
 * 默认位置：主屏工作区右下角，留 margin 边距。
 * 判决依据为 workArea（已扣掉菜单栏 / Dock），所以不会压住 Dock。
 */
export function computeDefaultPosition(workArea, size = PET_WINDOW, margin = DEFAULT_MARGIN) {
  const area = workArea || { x: 0, y: 0, width: 0, height: 0 }
  const width = Math.max(0, num(size?.width, PET_WINDOW.width))
  const height = Math.max(0, num(size?.height, PET_WINDOW.height))
  const gap = Math.max(0, num(margin, DEFAULT_MARGIN))
  return {
    x: round(num(area.x) + num(area.width) - width - gap),
    y: round(num(area.y) + num(area.height) - height - gap)
  }
}

/** 两个矩形在 x / y 轴上的重叠长度。 */
export function overlapSize(a, b) {
  if (!a || !b) return { width: 0, height: 0 }
  const width = Math.min(num(a.x) + num(a.width), num(b.x) + num(b.width)) - Math.max(num(a.x), num(b.x))
  const height = Math.min(num(a.y) + num(a.height), num(b.y) + num(b.height)) - Math.max(num(a.y), num(b.y))
  return { width: Math.max(0, width), height: Math.max(0, height) }
}

/** 矩形是否与某个显示器工作区有足够重叠（拔掉显示器 → false）。 */
export function isRectVisibleInDisplays(rect, displays, minVisible = MIN_VISIBLE_PX) {
  if (!rect) return false
  const need = Math.max(1, num(minVisible, MIN_VISIBLE_PX))
  for (const display of normalizeDisplays(displays)) {
    const overlap = overlapSize(rect, display.workArea)
    if (overlap.width >= Math.min(need, num(rect.width, need)) && overlap.height >= Math.min(need, num(rect.height, need))) {
      return true
    }
  }
  return false
}

/**
 * 启动时决定宠物落点：
 *   - 没有可用存档 / 坐标非法 → 主屏默认位置
 *   - 存档位置已不在任何显示器工作区内（比如外接屏拔了）→ 主屏默认位置
 *   - 否则沿用存档位置
 */
export function resolveInitialPosition(saved, displays, size = PET_WINDOW, margin = DEFAULT_MARGIN) {
  const list = normalizeDisplays(displays)
  const primary = primaryDisplay(list)
  const fallback = primary
    ? computeDefaultPosition(primary.workArea, size, margin)
    : computeDefaultPosition({ x: 0, y: 0, width: 0, height: 0 }, size, margin)
  const x = Number(saved?.x)
  const y = Number(saved?.y)
  const hasSaved = Boolean(saved) && Number.isFinite(x) && Number.isFinite(y)
  // 拿不到任何显示器信息（极少见）：没得校验，沿用存档（没有存档就退回兜底值）
  if (list.length === 0) return hasSaved ? { x: Math.round(x), y: Math.round(y) } : fallback
  if (!hasSaved) return fallback
  const rect = {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.max(0, num(size?.width, PET_WINDOW.width)),
    height: Math.max(0, num(size?.height, PET_WINDOW.height))
  }
  if (!isRectVisibleInDisplays(rect, list, MIN_VISIBLE_PX)) return fallback
  return { x: rect.x, y: rect.y }
}

/** 点到矩形包含判定（屏幕坐标）。 */
export function pointInRect(point, rect) {
  if (!point || !rect) return false
  const px = num(point.x, NaN)
  const py = num(point.y, NaN)
  if (!Number.isFinite(px) || !Number.isFinite(py)) return false
  const x = num(rect.x)
  const y = num(rect.y)
  const w = Math.max(0, num(rect.width))
  const h = Math.max(0, num(rect.height))
  return px >= x && py >= y && px <= x + w && py <= y + h
}

/**
 * 命中检测：屏幕坐标的鼠标点是否落在宠物身体上。
 *   winBounds: 宠物窗口的屏幕矩形 { x, y, width, height }
 *   hitBox:    宠物身体在**页面坐标**里的包围盒 { x, y, width, height }
 * 命中区域之外一律点击穿透。
 */
export function hitTestPet(point, winBounds, hitBox) {
  if (!point || !winBounds || !hitBox) return false
  const pagePoint = {
    x: num(point.x) - num(winBounds.x),
    y: num(point.y) - num(winBounds.y)
  }
  return pointInRect(pagePoint, hitBox)
}

/** 页面坐标 → 屏幕坐标（命中盒上报 / 调试用）。 */
export function pageToScreen(pagePoint, winBounds) {
  return {
    x: round(num(pagePoint?.x) + num(winBounds?.x)),
    y: round(num(pagePoint?.y) + num(winBounds?.y))
  }
}

/** 拖拽开始时记录「鼠标在窗口内的抓取偏移」。 */
export function computeDragGrabOffset(cursorPoint, winBounds) {
  return {
    x: round(num(cursorPoint?.x) - num(winBounds?.x)),
    y: round(num(cursorPoint?.y) - num(winBounds?.y))
  }
}

/** 拖拽中：由鼠标当前屏幕坐标 + 抓取偏移反算窗口应处的位置。 */
export function positionForDrag(cursorPoint, grabOffset) {
  return {
    x: round(num(cursorPoint?.x) - num(grabOffset?.x)),
    y: round(num(cursorPoint?.y) - num(grabOffset?.y))
  }
}

/* -------------------------------------------------------------------------- */
/* 吸附到输入框（dock）                                                       */
/* -------------------------------------------------------------------------- */

/** 宠物脚底在宠物窗口内的页面坐标（#pet 126×126、bottom:2px、水平居中 → 中心 x=84、脚底 y=182）。 */
export const PET_FEET = { x: 84, y: 182 }

/** 宠物脚底相对输入框右上角外侧的偏移（CSS px）。 */
export const DOCK_OFFSET = { dx: -10, dy: 6 }

/** 目标位置与当前位置 Δ 小于该值就不调 setPosition。 */
export const DOCK_MOVE_EPSILON = 1

/**
 * contentBounds 是否可作为定位锚点（有限坐标 + 正宽高）。
 */
export function isUsableContentBounds(contentBounds) {
  if (!contentBounds || typeof contentBounds !== 'object') return false
  const x = Number(contentBounds.x)
  const y = Number(contentBounds.y)
  const width = Number(contentBounds.width)
  const height = Number(contentBounds.height)
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  )
}

/**
 * 解析吸附定位使用的屏幕原点：**以主进程 getContentBounds() 为权威**（相对 rect 本就相对内容区，
 * 且主进程 move 事件不需要 renderer 参与就能跟手）；仅当 contentBounds 不可用（非有限值 / 宽高 ≤ 0）
 * 时才回退到 renderer 上报的 screenX/screenY。
 *
 * P2-1 防御：上报值缺失（null/undefined/NaN）或「上报 0,0 而 contentBounds 原点非 0,0」视为无效，
 * 不回退，避免把宠物甩到屏幕左上角。
 */
export function resolveDockOrigin(payload, contentBounds) {
  const bx = Number(contentBounds?.x)
  const by = Number(contentBounds?.y)
  if (isUsableContentBounds(contentBounds)) {
    return { x: bx, y: by, healed: false }
  }
  const rawSx = payload?.screenX
  const rawSy = payload?.screenY
  const sx = Number(rawSx)
  const sy = Number(rawSy)
  const screenFinite =
    rawSx !== null &&
    rawSx !== undefined &&
    rawSy !== null &&
    rawSy !== undefined &&
    Number.isFinite(sx) &&
    Number.isFinite(sy)
  const boundsOriginKnown = Number.isFinite(bx) || Number.isFinite(by)
  const boundsOriginNonZero = (Number.isFinite(bx) && bx !== 0) || (Number.isFinite(by) && by !== 0)
  const screenLooksInvalid = sx === 0 && sy === 0 && boundsOriginKnown && boundsOriginNonZero
  if (screenFinite && !screenLooksInvalid) {
    return { x: sx, y: sy, healed: true }
  }
  return {
    x: Number.isFinite(bx) ? bx : 0,
    y: Number.isFinite(by) ? by : 0,
    healed: false
  }
}

/**
 * 吸附载荷是否可用于定位：visible 时必须 width/height/vw/vh 都 > 0
 * （否则 visible:true + 全 0 会被 clamp 到工作区左上角）。
 */
export function isDockPayloadUsable(payload) {
  if (!payload || typeof payload !== 'object' || payload.visible !== true) return false
  const width = Number(payload.width)
  const height = Number(payload.height)
  const vw = Number(payload.vw)
  const vh = Number(payload.vh)
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    Number.isFinite(vw) &&
    Number.isFinite(vh) &&
    width > 0 &&
    height > 0 &&
    vw > 0 &&
    vh > 0
  )
}

/** 把点 clamp 到工作区内的窗口左上角合法范围（工作区比窗口还小时贴左上）。 */
function clampToWorkArea(pos, size, workArea) {
  if (!workArea || typeof workArea !== 'object') return pos
  const areaX = num(workArea.x)
  const areaY = num(workArea.y)
  const areaW = Math.max(0, num(workArea.width))
  const areaH = Math.max(0, num(workArea.height))
  const winW = Math.max(0, num(size?.width, PET_WINDOW.width))
  const winH = Math.max(0, num(size?.height, PET_WINDOW.height))
  const minX = areaX
  const minY = areaY
  const maxX = Math.max(minX, areaX + areaW - winW)
  const maxY = Math.max(minY, areaY + areaH - winH)
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, pos.x))),
    y: Math.round(Math.min(maxY, Math.max(minY, pos.y)))
  }
}

/**
 * 吸附定位：宠物脚底落在输入框右上角外侧。
 * @param {object} payload composer-rect 载荷 { x, y, width, height, vw, vh, screenX, screenY }
 * @param {object} contentBounds 主窗口内容区 { x, y, width, height }（getContentBounds）
 * @param {object|null} workArea 目标显示器工作区（用于 clamp）
 * @param {object} size 宠物窗口尺寸
 * @returns {{ x: number, y: number, healed: boolean }}
 */
export function computeDockPosition(payload, contentBounds, workArea = null, size = PET_WINDOW) {
  const bounds = contentBounds || { x: 0, y: 0, width: 0, height: 0 }
  const vw = num(payload?.vw)
  const vh = num(payload?.vh)
  // contentBounds 不可用（宽高 ≤ 0）时按 1:1 处理，否则 0 宽会把坐标压塌
  const boundsUsable = isUsableContentBounds(bounds)
  const scaleX = boundsUsable && vw > 0 ? num(bounds.width) / vw : 1
  const scaleY = boundsUsable && vh > 0 ? num(bounds.height) / vh : 1
  const origin = resolveDockOrigin(payload, bounds)
  const feetX = origin.x + (num(payload?.x) + num(payload?.width) + DOCK_OFFSET.dx) * scaleX
  const feetY = origin.y + (num(payload?.y) + DOCK_OFFSET.dy) * scaleY
  const raw = {
    x: round(feetX - PET_FEET.x),
    y: round(feetY - PET_FEET.y)
  }
  const clamped = clampToWorkArea(raw, size, workArea)
  return { x: clamped.x, y: clamped.y, healed: origin.healed }
}

/** 是否需要调用 setPosition：任一轴 Δ >= 1px 才移动。 */
export function shouldMovePet(current, target, epsilon = DOCK_MOVE_EPSILON) {
  if (!current || !target) return true
  const dx = Math.abs(num(target.x) - num(current.x))
  const dy = Math.abs(num(target.y) - num(current.y))
  return dx >= epsilon || dy >= epsilon
}

/**
 * 吸附模式下窗口是否应该显示（真值表，纯函数）。
 * 与用户手动显隐 rt.visible 解耦：rt.visible 是总开关，其余条件全满足才显示。
 */
export function shouldDockShow(state = {}) {
  return Boolean(
    state.userVisible === true &&
      state.dock === true &&
      state.composerVisible === true &&
      state.windowVisible === true &&
      state.windowMinimized !== true &&
      state.windowFocused === true
  )
}
