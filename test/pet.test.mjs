import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import {
  BUBBLE_MAX_CHARS,
  DONE_HOLD_MS,
  DROWSY_AFTER_MS,
  PET_STATE,
  STATE_PRIORITY,
  TOAST_HOLD_MS,
  applyEvent,
  applyMonitor,
  applyPermissions,
  applySnapshot,
  applyTasks,
  applyToast,
  createModel,
  derivePetState,
  statePriority,
  truncate
} from '../src/state.js'
import {
  DEFAULT_MARGIN,
  MIN_VISIBLE_PX,
  PET_WINDOW,
  computeDefaultPosition,
  computeDragGrabOffset,
  hitTestPet,
  isRectVisibleInDisplays,
  overlapSize,
  pointInRect,
  positionForDrag,
  resolveInitialPosition
} from '../src/geometry.js'
import {
  DEFAULT_SKIN,
  PET_CHANNELS,
  PET_SKINS,
  TRAY_ICON_DATA_URL,
  buildPetWindowOptions,
  buildTrayMenuTemplate,
  normalizeSkin
} from '../src/main.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const NOW = 1_700_000_000_000

/* -------------------------------------------------------------------------- */
/* 测试夹具                                                                    */
/* -------------------------------------------------------------------------- */

function monitorEntry(overrides = {}) {
  return {
    sessionId: 'sess-1',
    agentId: 'mir-harness',
    agentName: 'MIR Harness',
    title: '主会话',
    cwd: '/tmp/work',
    role: 'assistant-main',
    runState: 'idle',
    lastActivityAt: NOW,
    ...overrides
  }
}

function task(overrides = {}) {
  return {
    taskId: 'task-1',
    goal: '把桌宠插件写完并跑通单测',
    status: 'open',
    waitingOn: 'none',
    attention: null,
    blockedReason: '',
    stage: 'implement',
    failure: null,
    updatedAt: NOW,
    ...overrides
  }
}

function snapshot(overrides = {}) {
  return {
    tasks: [],
    archivedCount: 0,
    knownSessionIds: [],
    outbox: { pending: 0, failed: 0, delivered: 0, total: 0 },
    updatedAt: NOW,
    ...overrides
  }
}

function modelAt(now = NOW) {
  return createModel(now)
}

/* -------------------------------------------------------------------------- */
/* 状态机：8 种状态判定                                                        */
/* -------------------------------------------------------------------------- */

test('状态优先级表严格按 spec 排序', () => {
  assert.deepEqual(STATE_PRIORITY, [
    'waiting_permission',
    'error',
    'retrying',
    'working',
    'thinking',
    'done',
    'idle',
    'drowsy'
  ])
  assert.equal(statePriority(PET_STATE.WAITING_PERMISSION), 0)
  assert.equal(statePriority(PET_STATE.DROWSY), 7)
  assert.equal(statePriority('not-a-state'), 8)
})

test('idle：空快照 + 刚启动 → idle', () => {
  const model = modelAt()
  assert.equal(derivePetState(model, NOW).key, PET_STATE.IDLE)
})

test('waiting_permission：挂起权限请求 > 0', () => {
  const model = applyPermissions(modelAt(), [
    { requestId: 'req-1', sessionId: 'sess-1', agentId: 'mir-harness', toolCall: { title: 'rm -rf' } }
  ])
  const state = derivePetState(model, NOW)
  assert.equal(state.key, PET_STATE.WAITING_PERMISSION)
  assert.equal(state.pendingPermissions, 1)
  assert.equal(state.detail, 'rm -rf')
})

test('waiting_permission：monitor runState=waiting_permission', () => {
  const model = applyMonitor(modelAt(), [monitorEntry({ runState: 'waiting_permission', title: '写文件' })])
  const state = derivePetState(model, NOW)
  assert.equal(state.key, PET_STATE.WAITING_PERMISSION)
  assert.equal(state.detail, '写文件')
})

test('waiting_permission：blocked 且 waitingOn=user / 有 attention', () => {
  const byWaitingOn = applyTasks(modelAt(), snapshot({ tasks: [task({ status: 'blocked', waitingOn: 'user' })] }), NOW)
  assert.equal(derivePetState(byWaitingOn, NOW).key, PET_STATE.WAITING_PERMISSION)

  const byAttention = applyTasks(
    modelAt(),
    snapshot({
      tasks: [
        task({
          status: 'blocked',
          waitingOn: 'none',
          attention: { kind: 'question', question: '要用哪个分支？', askedAt: NOW }
        })
      ]
    }),
    NOW
  )
  const state = derivePetState(byAttention, NOW)
  assert.equal(state.key, PET_STATE.WAITING_PERMISSION)
  assert.equal(state.detail, '要用哪个分支？')
})

test('blocked 但既非 waitingOn=user 也没有 attention → 不算等待批准', () => {
  const model = applyTasks(
    modelAt(),
    snapshot({ tasks: [task({ status: 'blocked', waitingOn: 'worker', blockedReason: '等 worker' })] }),
    NOW
  )
  assert.equal(derivePetState(model, NOW).key, PET_STATE.IDLE)
})

test('error：monitor runState=error / task failed', () => {
  const byMonitor = applyMonitor(modelAt(), [monitorEntry({ runState: 'error', error: '连接中断' })])
  const s1 = derivePetState(byMonitor, NOW)
  assert.equal(s1.key, PET_STATE.ERROR)
  assert.equal(s1.detail, '连接中断')

  const byTask = applyTasks(
    modelAt(),
    snapshot({ tasks: [task({ status: 'failed', failure: { code: 'x', message: '派发失败', at: NOW } })] }),
    NOW
  )
  assert.equal(derivePetState(byTask, NOW).key, PET_STATE.ERROR)
  assert.equal(derivePetState(byTask, NOW).detail, '派发失败')
})

test('error：outbox 历史失败（首次快照的基线）不产生 error', () => {
  // MIR 的 outbox.summary().failed 是累计值（prune 只清 delivered），首次快照只记基线
  const model = applyTasks(
    modelAt(),
    snapshot({ outbox: { pending: 0, failed: 24, delivered: 63, total: 87 } }),
    NOW
  )
  assert.equal(model.outboxFailedBaseline, 24)
  assert.equal(model.outboxErrorUntil, 0)
  const s = derivePetState(model, NOW)
  assert.equal(s.key, PET_STATE.IDLE)
  assert.equal(s.detail, '')
  assert.equal(s.failedOutbox, undefined)

  // 后续同值/更小值快照也不该触发 error
  const again = applyTasks(
    model,
    snapshot({ outbox: { pending: 0, failed: 24, delivered: 64, total: 88 } }),
    NOW + 1000
  )
  assert.equal(derivePetState(again, NOW + 1000).key, PET_STATE.IDLE)
})

test('error：相对基线新增的发件失败短时进入 error，超过 DONE_HOLD_MS 自动回落', () => {
  const base = applyTasks(
    modelAt(),
    snapshot({ outbox: { pending: 0, failed: 2, delivered: 5, total: 7 } }),
    NOW
  )
  assert.equal(derivePetState(base, NOW).key, PET_STATE.IDLE)

  const bumped = applyTasks(
    base,
    snapshot({ outbox: { pending: 0, failed: 3, delivered: 5, total: 8 } }),
    NOW + 1000
  )
  const s = derivePetState(bumped, NOW + 1000)
  assert.equal(s.key, PET_STATE.ERROR)
  assert.equal(s.detail, '发件失败 3')
  assert.equal(s.failedOutbox, 3)
  assert.equal(bumped.outboxErrorUntil, NOW + 1000 + DONE_HOLD_MS)

  // 窗口内仍是 error，过了 DONE_HOLD_MS 自动回落
  assert.equal(derivePetState(bumped, NOW + 1000 + DONE_HOLD_MS - 1).key, PET_STATE.ERROR)
  assert.equal(derivePetState(bumped, NOW + 1000 + DONE_HOLD_MS).key, PET_STATE.IDLE)
})

test('error：基线上移后再无新失败 → 不再 error', () => {
  const base = applyTasks(
    modelAt(),
    snapshot({ outbox: { pending: 0, failed: 24, delivered: 10, total: 34 } }),
    NOW
  )
  const bumped = applyTasks(
    base,
    snapshot({ outbox: { pending: 0, failed: 25, delivered: 10, total: 35 } }),
    NOW + 500
  )
  assert.equal(bumped.outboxFailedBaseline, 25)
  assert.equal(derivePetState(bumped, NOW + 500).key, PET_STATE.ERROR)

  // 庆祝窗口过后（下一次 tasks 快照仍是 25）不再 error，且基线保持 25
  const same = applyTasks(
    bumped,
    snapshot({ outbox: { pending: 0, failed: 25, delivered: 12, total: 37 } }),
    NOW + 500 + DONE_HOLD_MS
  )
  assert.equal(same.outboxFailedBaseline, 25)
  assert.equal(same.outboxErrorUntil, bumped.outboxErrorUntil)
  assert.equal(derivePetState(same, NOW + 500 + DONE_HOLD_MS).key, PET_STATE.IDLE)
})

test('retrying：monitor runState=retrying，气泡带 attempt/maxAttempts', () => {
  const model = applyMonitor(modelAt(), [
    monitorEntry({
      runState: 'retrying',
      title: 'Worker',
      retryInfo: { attempt: 2, maxAttempts: 5, nextRetryAt: NOW + 1000, lastError: 'rate limit' }
    })
  ])
  const state = derivePetState(model, NOW)
  assert.equal(state.key, PET_STATE.RETRYING)
  assert.equal(state.attempt, 2)
  assert.equal(state.maxAttempts, 5)
  assert.equal(state.detail, 'Worker 2/5')
})

test('working：task status=working 或 worker running', () => {
  const byTask = applyTasks(modelAt(), snapshot({ tasks: [task({ status: 'working' })] }), NOW)
  const s1 = derivePetState(byTask, NOW)
  assert.equal(s1.key, PET_STATE.WORKING)
  assert.equal(s1.detail, '把桌宠插件写完并跑通单测')

  const byWorker = applyMonitor(modelAt(), [
    monitorEntry({ sessionId: 'sess-2', role: 'worker', runState: 'running', title: 'Worker A' })
  ])
  const s2 = derivePetState(byWorker, NOW)
  assert.equal(s2.key, PET_STATE.WORKING)
  assert.equal(s2.detail, 'Worker A')
})

test('thinking：只有 assistant-main running', () => {
  const model = applyMonitor(modelAt(), [monitorEntry({ runState: 'running', title: '主会话' })])
  const state = derivePetState(model, NOW)
  assert.equal(state.key, PET_STATE.THINKING)
  assert.equal(state.detail, '主会话')
})

test('done：prompt-end 触发，3~5 秒后自动回落 idle', () => {
  const model = applyEvent(modelAt(), { type: 'prompt-end', sessionId: 'sess-1' }, NOW)
  const celebrating = derivePetState(model, NOW + 100)
  assert.equal(celebrating.key, PET_STATE.DONE)
  assert.equal(celebrating.doneUntil, NOW + DONE_HOLD_MS)

  // 刚过 DONE_HOLD_MS 边界（且在 10 分钟打盹阈值内）→ idle
  const after = derivePetState(model, NOW + DONE_HOLD_MS + 1)
  assert.equal(after.key, PET_STATE.IDLE)
})

test('done：tasks 快照 diff 出现 working → done', () => {
  const working = applyTasks(modelAt(), snapshot({ tasks: [task({ status: 'working' })] }), NOW)
  assert.equal(derivePetState(working, NOW).key, PET_STATE.WORKING)

  const finished = applyTasks(working, snapshot({ tasks: [task({ status: 'done', updatedAt: NOW + 500 })] }), NOW + 500)
  const state = derivePetState(finished, NOW + 500)
  assert.equal(state.key, PET_STATE.DONE)
  assert.equal(state.doneText, '把桌宠插件写完并跑通单测')

  // 同一快照再来一次不应重复触发庆祝
  const again = applyTasks(finished, snapshot({ tasks: [task({ status: 'done', updatedAt: NOW + 900 })] }), NOW + 5000)
  assert.equal(derivePetState(again, NOW + 5000).key, PET_STATE.IDLE)
})

test('drowsy：idle 且最近活动距今 > 10 分钟', () => {
  const model = modelAt(NOW)
  assert.equal(derivePetState(model, NOW + DROWSY_AFTER_MS).key, PET_STATE.IDLE)
  assert.equal(derivePetState(model, NOW + DROWSY_AFTER_MS + 1).key, PET_STATE.DROWSY)

  // monitor 的 lastActivityAt 会刷新活动时间，避免刚干完活就打盹
  const active = applyMonitor(model, [monitorEntry({ lastActivityAt: NOW + 60_000 })])
  assert.equal(derivePetState(active, NOW + DROWSY_AFTER_MS + 1).key, PET_STATE.IDLE)
})

/* -------------------------------------------------------------------------- */
/* 状态机：优先级                                                              */
/* -------------------------------------------------------------------------- */

test('优先级：同时 waiting_permission 和 working → waiting_permission', () => {
  let model = applyTasks(modelAt(), snapshot({ tasks: [task({ status: 'working' })] }), NOW)
  model = applyPermissions(model, [{ requestId: 'req-1', toolCall: { title: '写文件' } }])
  model = applyMonitor(model, [monitorEntry({ runState: 'running' })])
  assert.equal(derivePetState(model, NOW).key, PET_STATE.WAITING_PERMISSION)
})

test('优先级：error 压过 retrying / working', () => {
  let model = applyMonitor(modelAt(), [
    monitorEntry({ sessionId: 'a', runState: 'retrying', retryInfo: { attempt: 1, maxAttempts: 3 } }),
    monitorEntry({ sessionId: 'b', role: 'worker', runState: 'error', error: 'boom' })
  ])
  model = applyTasks(model, snapshot({ tasks: [task({ status: 'working' })] }), NOW)
  assert.equal(derivePetState(model, NOW).key, PET_STATE.ERROR)
})

test('优先级：retrying 压过 working / thinking', () => {
  let model = applyMonitor(modelAt(), [
    monitorEntry({ sessionId: 'a', role: 'assistant-main', runState: 'running' }),
    monitorEntry({ sessionId: 'b', role: 'worker', runState: 'retrying', retryInfo: { attempt: 1, maxAttempts: 2 } })
  ])
  model = applyTasks(model, snapshot({ tasks: [task({ status: 'working' })] }), NOW)
  assert.equal(derivePetState(model, NOW).key, PET_STATE.RETRYING)
})

test('优先级：working 压过 thinking', () => {
  let model = applyMonitor(modelAt(), [monitorEntry({ runState: 'running', role: 'assistant-main' })])
  model = applyTasks(model, snapshot({ tasks: [task({ status: 'working' })] }), NOW)
  assert.equal(derivePetState(model, NOW).key, PET_STATE.WORKING)
})

test('优先级：thinking 压过 done 庆祝', () => {
  let model = applyEvent(modelAt(), { type: 'prompt-end', sessionId: 'sess-1' }, NOW)
  model = applyMonitor(model, [monitorEntry({ runState: 'running' })])
  assert.equal(derivePetState(model, NOW + 100).key, PET_STATE.THINKING)
})

test('优先级：done 压过 idle / drowsy', () => {
  const model = applyEvent(modelAt(), { type: 'prompt-end', sessionId: 'sess-1' }, NOW)
  // 时间推到打盹阈值之后，但 done 窗口仍在 → 仍是 done
  const late = NOW + DROWSY_AFTER_MS + 1
  const stillDone = applyEvent(model, { type: 'prompt-end', sessionId: 'sess-1' }, late)
  assert.equal(derivePetState(stillDone, late + 10).key, PET_STATE.DONE)
})

test('prompt-start 会清掉上一轮完成庆祝', () => {
  let model = applyEvent(modelAt(), { type: 'prompt-end', sessionId: 'sess-1' }, NOW)
  assert.equal(derivePetState(model, NOW + 10).key, PET_STATE.DONE)
  model = applyEvent(model, { type: 'prompt-start', sessionId: 'sess-1' }, NOW + 20)
  assert.equal(derivePetState(model, NOW + 30).key, PET_STATE.IDLE)
})

/* -------------------------------------------------------------------------- */
/* 状态机：事件与气泡                                                          */
/* -------------------------------------------------------------------------- */

test('permission-request / permission-resolved 增量维护挂起请求', () => {
  let model = applyEvent(
    modelAt(),
    { type: 'permission-request', request: { requestId: 'req-9', toolCall: { title: 'bash' } } },
    NOW
  )
  assert.equal(derivePetState(model, NOW).key, PET_STATE.WAITING_PERMISSION)

  // 同一个 requestId 重复到达不应重复计数
  model = applyEvent(
    model,
    { type: 'permission-request', request: { requestId: 'req-9', toolCall: { title: 'bash' } } },
    NOW
  )
  assert.equal(model.permissions.length, 1)

  model = applyEvent(model, { type: 'permission-resolved', requestId: 'req-9' }, NOW)
  assert.equal(model.permissions.length, 0)
  assert.equal(derivePetState(model, NOW).key, PET_STATE.IDLE)
})

test('toast 文案进气泡，并在 TOAST_HOLD_MS 后过期', () => {
  const model = applyToast(modelAt(), { text: '后台任务已派发', level: 'info' }, NOW)
  const state = derivePetState(model, NOW + 10)
  assert.equal(state.toast, '后台任务已派发')
  assert.equal(state.bubble, '后台任务已派发')

  const expired = derivePetState(model, NOW + TOAST_HOLD_MS + 1)
  assert.equal(expired.toast, '')
  assert.equal(expired.key, PET_STATE.IDLE)
})

test('气泡：任务 goal 截断到 40 字', () => {
  const longGoal = '一'.repeat(80)
  const model = applyTasks(modelAt(), snapshot({ tasks: [task({ status: 'working', goal: longGoal })] }), NOW)
  const state = derivePetState(model, NOW)
  assert.equal(state.detail.length, BUBBLE_MAX_CHARS + 1)
  assert.ok(state.detail.endsWith('…'))
  assert.equal(truncate('  a \n  b  '), 'a b')
})

test('未识别事件原样返回同一对象（纯函数，不产生垃圾对象）', () => {
  const model = modelAt()
  assert.equal(applyEvent(model, { type: 'history-updated' }, NOW), model)
  assert.equal(applyEvent(model, null, NOW), model)
})

test('reducer 不修改入参（不可变）', () => {
  const model = modelAt()
  const frozen = JSON.stringify(model)
  applyMonitor(model, [monitorEntry({ runState: 'running' })])
  applyTasks(model, snapshot({ tasks: [task({ status: 'working' })] }), NOW)
  applyPermissions(model, [{ requestId: 'r1' }])
  applyEvent(model, { type: 'prompt-end', sessionId: 's' }, NOW)
  applyToast(model, { text: 'hi' }, NOW)
  assert.equal(JSON.stringify(model), frozen)
})

test('applySnapshot 合并首帧三份快照', () => {
  const model = applySnapshot(
    modelAt(),
    {
      monitor: [monitorEntry({ runState: 'running' })],
      permissions: [{ requestId: 'req-1', toolCall: { title: '写文件' } }],
      tasks: snapshot({ tasks: [task({ status: 'working' })] })
    },
    NOW
  )
  assert.equal(model.monitor.length, 1)
  assert.equal(model.permissions.length, 1)
  assert.equal(model.tasks.length, 1)
  assert.equal(derivePetState(model, NOW).key, PET_STATE.WAITING_PERMISSION)
})

/* -------------------------------------------------------------------------- */
/* 几何：默认位置 / 越界校验 / 拖拽                                            */
/* -------------------------------------------------------------------------- */

const DISPLAY_PRIMARY = { primary: true, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
const DISPLAY_SECOND = { primary: false, workArea: { x: 1440, y: 0, width: 1920, height: 1080 } }

test('默认位置：主屏工作区右下角，留 24px 边距', () => {
  const pos = computeDefaultPosition(DISPLAY_PRIMARY.workArea, PET_WINDOW, DEFAULT_MARGIN)
  assert.deepEqual(pos, {
    x: 0 + 1440 - PET_WINDOW.width - 24,
    y: 25 + 875 - PET_WINDOW.height - 24
  })
})

test('默认位置：margin 可覆盖，且不会为负', () => {
  const pos = computeDefaultPosition({ x: 0, y: 0, width: 200, height: 200 }, PET_WINDOW, 0)
  assert.deepEqual(pos, { x: 200 - PET_WINDOW.width, y: 200 - PET_WINDOW.height })
  const clamped = computeDefaultPosition({ x: 0, y: 0, width: 200, height: 200 }, PET_WINDOW, -50)
  assert.equal(clamped.x, 200 - PET_WINDOW.width)
})

test('越界校验：存档在主屏内 → 沿用', () => {
  const saved = { x: 300, y: 200 }
  const pos = resolveInitialPosition(saved, [DISPLAY_PRIMARY], PET_WINDOW)
  assert.deepEqual(pos, saved)
})

test('越界校验：外接屏拔掉后回到主屏默认位置', () => {
  const savedOnSecond = { x: 1600, y: 300 }
  // 两块屏都在：存档位置有效
  assert.deepEqual(resolveInitialPosition(savedOnSecond, [DISPLAY_PRIMARY, DISPLAY_SECOND], PET_WINDOW), savedOnSecond)
  // 拔掉外接屏：只剩主屏 → 回默认位置
  assert.deepEqual(
    resolveInitialPosition(savedOnSecond, [DISPLAY_PRIMARY], PET_WINDOW),
    computeDefaultPosition(DISPLAY_PRIMARY.workArea, PET_WINDOW, DEFAULT_MARGIN)
  )
})

test('越界校验：存档完全跑到屏幕外 / 非法值 → 回默认位置', () => {
  const fallback = computeDefaultPosition(DISPLAY_PRIMARY.workArea, PET_WINDOW, DEFAULT_MARGIN)
  assert.deepEqual(resolveInitialPosition({ x: -9999, y: -9999 }, [DISPLAY_PRIMARY], PET_WINDOW), fallback)
  assert.deepEqual(resolveInitialPosition({ x: 'oops', y: 10 }, [DISPLAY_PRIMARY], PET_WINDOW), fallback)
  assert.deepEqual(resolveInitialPosition(null, [DISPLAY_PRIMARY], PET_WINDOW), fallback)
  // 拿不到任何显示器信息时没得校验，沿用存档
  assert.deepEqual(resolveInitialPosition({ x: 100, y: 100 }, [], PET_WINDOW), { x: 100, y: 100 })
  assert.deepEqual(
    resolveInitialPosition(null, [], PET_WINDOW),
    computeDefaultPosition({ x: 0, y: 0, width: 0, height: 0 }, PET_WINDOW, DEFAULT_MARGIN)
  )
})

test('越界校验：只露 1px 的窗口不算「可见」', () => {
  const rect = { x: 1440 - 1, y: 100, width: PET_WINDOW.width, height: PET_WINDOW.height }
  assert.equal(isRectVisibleInDisplays(rect, [DISPLAY_PRIMARY], MIN_VISIBLE_PX), false)
  const overlap = overlapSize(rect, DISPLAY_PRIMARY.workArea)
  assert.equal(overlap.width, 1)
})

test('拖拽：抓取偏移 + 位置换算', () => {
  const winBounds = { x: 1200, y: 700, width: PET_WINDOW.width, height: PET_WINDOW.height }
  const cursorAtPress = { x: 1240, y: 760 }
  const grab = computeDragGrabOffset(cursorAtPress, winBounds)
  assert.deepEqual(grab, { x: 40, y: 60 })

  // 鼠标移动到新位置 → 窗口跟着走，抓取偏移保持不变
  const pos = positionForDrag({ x: 400, y: 300 }, grab)
  assert.deepEqual(pos, { x: 360, y: 240 })

  // 浮点坐标四舍五入（setPosition 只接受整数）
  assert.deepEqual(positionForDrag({ x: 400.6, y: 300.4 }, { x: 40.2, y: 60.7 }), { x: 360, y: 240 })
})

/* -------------------------------------------------------------------------- */
/* 命中检测（点击穿透）                                                        */
/* -------------------------------------------------------------------------- */

const HIT_BOX = { x: 24, y: 68, width: 82, height: 76 } // 页面坐标（宠物身体椭圆包围盒）
const WIN_BOUNDS = { x: 1200, y: 700, width: PET_WINDOW.width, height: PET_WINDOW.height }

test('命中检测：鼠标落在宠物身体内 → 命中', () => {
  assert.equal(hitTestPet({ x: 1200 + 60, y: 700 + 100 }, WIN_BOUNDS, HIT_BOX), true)
})

test('命中检测：鼠标在透明区域（气泡区 / 边缘）→ 不命中（穿透）', () => {
  assert.equal(hitTestPet({ x: 1200 + 60, y: 700 + 20 }, WIN_BOUNDS, HIT_BOX), false)
  assert.equal(hitTestPet({ x: 1200 + 5, y: 700 + 5 }, WIN_BOUNDS, HIT_BOX), false)
})

test('命中检测：鼠标在窗口之外 → 不命中', () => {
  assert.equal(hitTestPet({ x: 0, y: 0 }, WIN_BOUNDS, HIT_BOX), false)
  assert.equal(hitTestPet({ x: 1200 + 167, y: 700 + 100 }, WIN_BOUNDS, HIT_BOX), false)
})

test('命中检测：边界点包含在内（闭区间）', () => {
  assert.equal(hitTestPet({ x: 1200 + HIT_BOX.x, y: 700 + HIT_BOX.y }, WIN_BOUNDS, HIT_BOX), true)
  assert.equal(
    hitTestPet({ x: 1200 + HIT_BOX.x + HIT_BOX.width, y: 700 + HIT_BOX.y + HIT_BOX.height }, WIN_BOUNDS, HIT_BOX),
    true
  )
})

test('命中检测：缺参数 / NaN 一律不命中', () => {
  assert.equal(hitTestPet(null, WIN_BOUNDS, HIT_BOX), false)
  assert.equal(hitTestPet({ x: 1, y: 1 }, null, HIT_BOX), false)
  assert.equal(hitTestPet({ x: NaN, y: 1 }, WIN_BOUNDS, HIT_BOX), false)
})

test('pointInRect 基础行为', () => {
  assert.equal(pointInRect({ x: 5, y: 5 }, { x: 0, y: 0, width: 10, height: 10 }), true)
  assert.equal(pointInRect({ x: 11, y: 5 }, { x: 0, y: 0, width: 10, height: 10 }), false)
})

/* -------------------------------------------------------------------------- */
/* 窗口 / 托盘参数（纯函数，不真的建窗）                                       */
/* -------------------------------------------------------------------------- */

test('窗口参数：透明置顶不抢焦点 + 走默认 session + 隔离 preload', () => {
  const options = buildPetWindowOptions('/plugin/src/preload.mjs')
  assert.equal(options.transparent, true)
  assert.equal(options.frame, false)
  assert.equal(options.hasShadow, false)
  assert.equal(options.roundedCorners, false)
  assert.equal(options.focusable, false, 'focusable 必须为 false（不抢焦点）')
  assert.equal(options.alwaysOnTop, true)
  assert.equal(options.backgroundColor, '#00000000')
  assert.equal(options.show, false)
  assert.equal(options.width, PET_WINDOW.width)
  assert.equal(options.height, PET_WINDOW.height)
  assert.equal(options.type, undefined, '不能用 type:panel（focusable:false 会刷 AppKit 噪音日志）')
  assert.equal(options.webPreferences.preload, '/plugin/src/preload.mjs')
  assert.equal(options.webPreferences.contextIsolation, true)
  assert.equal(options.webPreferences.nodeIntegration, false)
  assert.equal(options.webPreferences.backgroundThrottling, false)
  assert.equal(options.webPreferences.partition, undefined, '必须用默认 session 才能用 mir-plugin:// 协议')
  assert.equal(options.webPreferences.zoomFactor, 1)
})

test('托盘菜单：菜单项 / 切换形象子菜单 / 勾选态 / 回调接线', () => {
  const calls = []
  const handlers = {
    onToggleVisible: () => calls.push('visible'),
    onSelectSkin: (id) => calls.push(`skin:${id}`),
    onToggleAlwaysOnTop: () => calls.push('top'),
    onToggleClickThrough: () => calls.push('through'),
    onResetPosition: () => calls.push('reset'),
    onOpenMir: () => calls.push('open'),
    onQuit: () => calls.push('quit')
  }
  const template = buildTrayMenuTemplate({
    visible: true,
    alwaysOnTop: true,
    clickThrough: true,
    skin: 'bot',
    ...handlers
  })
  const labels = template.filter((item) => item.type !== 'separator').map((item) => item.label)
  assert.deepEqual(labels, ['隐藏宠物', '切换形象', '置顶', '点击穿透', '回到默认位置', '打开 MIR', '退出宠物'])
  assert.equal(template.filter((item) => item.type === 'separator').length, 2)

  const byId = Object.fromEntries(template.filter((item) => item.id).map((item) => [item.id, item]))
  assert.equal(byId['always-on-top'].type, 'checkbox')
  assert.equal(byId['always-on-top'].checked, true)
  assert.equal(byId['click-through'].type, 'checkbox')
  assert.equal(byId['click-through'].checked, true)

  const skinSub = byId['skin-menu'].submenu
  assert.equal(skinSub.length, PET_SKINS.length)
  assert.equal(skinSub.find((item) => item.id === 'skin-bot').checked, true)
  assert.equal(skinSub.find((item) => item.id === 'skin-cloud').checked, false)
  skinSub.find((item) => item.id === 'skin-fox').click()

  byId['toggle-visible'].click()
  byId['always-on-top'].click()
  byId['click-through'].click()
  byId['reset-position'].click()
  byId['open-mir'].click()
  byId.quit.click()
  assert.deepEqual(calls, ['skin:fox', 'visible', 'top', 'through', 'reset', 'open', 'quit'])
})

test('形象校验：合法 id 原样返回，非法值回落默认形象', () => {
  assert.equal(PET_SKINS.length, 4)
  for (const skin of PET_SKINS) {
    assert.equal(normalizeSkin(skin.id), skin.id)
  }
  assert.equal(normalizeSkin('unknown'), DEFAULT_SKIN)
  assert.equal(normalizeSkin(null), DEFAULT_SKIN)
})

test('托盘菜单：隐藏 / 未置顶 / 关闭穿透时的文案与勾选态', () => {
  const template = buildTrayMenuTemplate({ visible: false, alwaysOnTop: false, clickThrough: false })
  const byId = Object.fromEntries(template.filter((item) => item.id).map((item) => [item.id, item]))
  assert.equal(byId['toggle-visible'].label, '显示宠物')
  assert.equal(byId['always-on-top'].checked, false)
  assert.equal(byId['click-through'].checked, false)
})

test('托盘图标：内联 PNG data URL（不引外部文件、不含本机路径）', () => {
  assert.ok(TRAY_ICON_DATA_URL.startsWith('data:image/png;base64,'))
  assert.ok(TRAY_ICON_DATA_URL.length > 100)
  assert.ok(!TRAY_ICON_DATA_URL.includes('http'))
  assert.ok(!TRAY_ICON_DATA_URL.includes('/Users'))
})

/* -------------------------------------------------------------------------- */
/* 源码契约：preload 白名单 / pet.html 状态样式 / 无副作用通道                 */
/* -------------------------------------------------------------------------- */

/** 去掉行注释与块注释，避免「注释里提了某通道」被误判成代码里真的用了 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

const preloadSource = readFileSync(join(ROOT, 'src', 'preload.mjs'), 'utf8')
const preloadCode = stripComments(preloadSource)
const petHtml = readFileSync(join(ROOT, 'src', 'pet.html'), 'utf8')
const mainSource = stripComments(readFileSync(join(ROOT, 'src', 'main.js'), 'utf8'))
const manifest = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'))

test('preload 只订阅 spec 里那 5 个广播通道 + 3 个只读 invoke', () => {
  for (const channel of [
    'acp:agent-monitor',
    'acp:event',
    'acp:unread',
    'assistant:tasks-updated',
    'assistant:toast'
  ]) {
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 缺少广播通道 ${channel}`)
  }
  for (const channel of ['acp:agent-monitor-list', 'acp:get-permissions', 'assistant:tasks-list']) {
    assert.ok(preloadSource.includes(`'${channel}'`), `preload 缺少只读快照通道 ${channel}`)
  }
})

test('preload 不含任何有副作用的通道（mark-read / cancel-prompt 等）', () => {
  for (const forbidden of ['mark-read', 'cancel-prompt', 'task-action', 'send-message', 'write-file']) {
    assert.ok(!preloadCode.includes(forbidden), `preload 不应出现 ${forbidden}`)
  }
})

test('preload 的宠物上报通道与主进程 PET_CHANNELS 一致', () => {
  for (const channel of Object.values(PET_CHANNELS)) {
    assert.ok(preloadSource.includes(`plugin:mir-pet:${channel}`), `preload 缺少 plugin:mir-pet:${channel}`)
  }
})

test('主进程不调用 ctx.getWindow()（不可靠），而是自己筛窗口', () => {
  assert.ok(!/ctx\.getWindow\s*\(/.test(mainSource))
  assert.ok(mainSource.includes('BrowserWindow.getAllWindows'))
  assert.ok(mainSource.includes('browser-window-created'))
})

test('主进程在 onDispose 里销毁窗口 + 托盘', () => {
  assert.ok(mainSource.includes('ctx.onDispose'))
  assert.ok(mainSource.includes('tray.destroy()'))
  assert.ok(mainSource.includes('win.destroy()'))
})

test('pet.html 为 8 种状态和 4 套形象都写了样式规则，且不含外部资源引用', () => {
  for (const key of STATE_PRIORITY) {
    assert.ok(petHtml.includes(`data-state='${key}'`), `pet.html 缺少状态样式 ${key}`)
  }
  for (const skin of PET_SKINS) {
    assert.ok(petHtml.includes(`data-skin='${skin.id}'`), `pet.html 缺少形象样式 ${skin.id}`)
    assert.ok(petHtml.includes(`data-skin="${skin.id}"`), `pet.html 缺少形象 SVG ${skin.id}`)
  }
  assert.ok(!/https?:\/\//.test(petHtml), 'pet.html 不应引用外部资源')
  assert.ok(!/<img\b/i.test(petHtml), '宠物视觉必须是纯 SVG + CSS，不用图片')
})

test('plugin.json 清单字段齐备（无 build，源码即产物）', () => {
  assert.equal(manifest.id, 'mir-pet')
  assert.equal(manifest.name, 'Pet')
  assert.equal(manifest.version, '0.2.1')
  assert.equal(manifest.mainMain, 'main-main.js')
  assert.equal(manifest.engines.mir, '>=0.3.33')
  assert.equal(manifest.main, undefined, '不声明 main（渲染层入口），避免触发不必要的 build')
})
