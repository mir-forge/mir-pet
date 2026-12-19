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
