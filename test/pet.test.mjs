import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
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
  DOCK_MOVE_EPSILON,
  DOCK_OFFSET,
  MIN_VISIBLE_PX,
  PET_FEET,
  PET_WINDOW,
  computeDefaultPosition,
  computeDockPosition,
  computeDragGrabOffset,
  hitTestPet,
  isDockPayloadUsable,
  isUsableContentBounds,
  isRectVisibleInDisplays,
  overlapSize,
  pointInRect,
  positionForDrag,
  resolveDockOrigin,
  resolveInitialPosition,
  shouldDockShow,
  shouldMovePet
} from '../src/geometry.js'
import {
  COMPOSER_CHANGE_EPSILON,
  COMPOSER_MIN_SIZE,
  COMPOSER_SELECTORS,
  DOCK_POLL_MIN_MS,
  buildComposerPayload,
  composerPayloadChanged,
  emptyComposerPayload,
  isComposerVisible,
  pickComposer
} from '../src/composer.js'
import {
  ACTION_CLASSES,
  ACTION_CLASS_PREFIX,
  CLICK_WINDOW_MS,
  DOUBLE_ACTIONS,
  SINGLE_ACTIONS,
  createActionRunner,
  createClickState,
  pickAction,
  resolveClickIntent,
  settleClickIntent
} from '../src/interaction.js'
import {
  DEFAULT_SKIN,
  DOCK_BLUR_HIDE_MS,
  DOCK_COMPOSER_HIDE_MS,
  DOCK_WINDOW_EVENT_THROTTLE_MS,
  PET_CHANNELS,
  PET_SKINS,
  STORE_DOCK_KEY,
  buildPetMenuTemplate,
  buildPetWindowOptions,
  normalizeSkin
} from '../src/main.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const NOW = 1_700_000_000_000
/** 比主进程的 400ms 穿透兑底轮询（POINTER_POLL_MS）略长：保证至少跑一拍 */
const POINTER_POLL_WAIT_MS = 450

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

test('右键菜单模板：菜单项清单 / 切换形象子菜单 / 勾选态 / 回调接线', () => {
  const calls = []
  const handlers = {
    onSelectSkin: (id) => calls.push(`skin:${id}`),
    onToggleAlwaysOnTop: () => calls.push('top'),
    onToggleClickThrough: () => calls.push('through'),
    onToggleDock: () => calls.push('dock'),
    onResetPosition: () => calls.push('reset'),
    onOpenMir: () => calls.push('open'),
    onQuit: () => calls.push('quit')
  }
  const template = buildPetMenuTemplate({
    alwaysOnTop: true,
    clickThrough: true,
    skin: 'lantern',
    dock: false,
    ...handlers
  })
  const labels = template.filter((item) => item.type !== 'separator').map((item) => item.label)
  assert.deepEqual(labels, [
    '切换形象',
    '置顶',
    '点击穿透',
    '吸附到输入框',
    '回到默认位置',
    '打开 MIR',
    '退出宠物'
  ])
  assert.equal(template.filter((item) => item.type === 'separator').length, 2)
  // 无菜单栏图标后不得再有「隐藏/显示宠物」项（隐藏了就没 UI 能叫回来）
  assert.equal(template.find((item) => item.id === 'toggle-visible'), undefined)

  const byId = Object.fromEntries(template.filter((item) => item.id).map((item) => [item.id, item]))
  assert.equal(byId['always-on-top'].type, 'checkbox')
  assert.equal(byId['always-on-top'].checked, true)
  assert.equal(byId['click-through'].type, 'checkbox')
  assert.equal(byId['click-through'].checked, true)
  assert.equal(byId['dock-composer'].type, 'checkbox')
  assert.equal(byId['dock-composer'].checked, false)
  assert.equal(byId['reset-position'].enabled, true, 'dock 关闭时「回到默认位置」可用')

  // 切换形象子菜单：只剩 2 套（棱镜术士 / 提灯道童），文案已改名
  const skinSub = byId['skin-menu'].submenu
  assert.equal(skinSub.length, 2)
  assert.deepEqual(
    skinSub.map((item) => [item.id, item.label]),
    [
      ['skin-prism', '棱镜术士'],
      ['skin-lantern', '提灯道童']
    ]
  )
  assert.equal(skinSub.find((item) => item.id === 'skin-lantern').checked, true)
  assert.equal(skinSub.find((item) => item.id === 'skin-prism').checked, false)
  assert.equal(skinSub.find((item) => item.id === 'skin-prism').type, 'radio', '切换形象是 radio 子菜单')
  assert.equal(skinSub.find((item) => item.id === 'skin-lantern').type, 'radio')
  skinSub.find((item) => item.id === 'skin-prism').click()

  byId['always-on-top'].click()
  byId['click-through'].click()
  byId['dock-composer'].click()
  byId['reset-position'].click()
  byId['open-mir'].click()
  byId.quit.click()
  assert.deepEqual(calls, ['skin:prism', 'top', 'through', 'dock', 'reset', 'open', 'quit'])
})

test('形象清单：只剩 prism / lantern 两套，名字已改为「棱镜术士 / 提灯道童」', () => {
  assert.equal(PET_SKINS.length, 2)
  assert.deepEqual(PET_SKINS, [
    { id: 'prism', label: '棱镜术士' },
    { id: 'lantern', label: '提灯道童' }
  ])
  assert.equal(DEFAULT_SKIN, 'prism')
  // 旧名字不得残留
  for (const old of ['棱镜折纸使', '提灯小掌柜']) {
    assert.ok(!JSON.stringify(PET_SKINS).includes(old), `PET_SKINS 不得再出现旧名「${old}」`)
  }
})

test('形象校验：合法 id 原样返回，非法值回落默认形象', () => {
  assert.equal(PET_SKINS.length, 2)
  assert.equal(DEFAULT_SKIN, 'prism')
  for (const skin of PET_SKINS) {
    assert.equal(normalizeSkin(skin.id), skin.id)
  }
  assert.equal(normalizeSkin('unknown'), DEFAULT_SKIN)
  assert.equal(normalizeSkin(null), DEFAULT_SKIN)
  assert.equal(normalizeSkin(undefined), DEFAULT_SKIN)
})

test('旧存档兼容：已删除的 4 个形象 id 一律回落 prism（不落进非法 data-skin）', () => {
  for (const removed of ['cloud', 'cat', 'fox', 'bot']) {
    assert.equal(normalizeSkin(removed), 'prism', `已删形象 ${removed} 必须回落默认形象`)
  }
  // pet.html 的 SKINS 表也只剩 2 套（页面侧合法值域与主进程一致）
  const skinsTable = petHtml.slice(petHtml.indexOf('var SKINS = ['), petHtml.indexOf('var state = {'))
  assert.equal((skinsTable.match(/\{ id: '/g) || []).length, 2, 'pet.html 的 SKINS 只能剩 2 项')
  for (const removed of ['cloud', 'cat', 'fox', 'bot']) {
    assert.ok(!skinsTable.includes(`id: '${removed}'`), `pet.html SKINS 不得再包含 ${removed}`)
  }
  for (const label of ['棱镜术士', '提灯道童']) {
    assert.ok(petHtml.includes(`label: '${label}'`), `pet.html SKINS 缺少新名字 ${label}`)
  }
  for (const old of ['棱镜折纸使', '提灯小掌柜', '云朵星尘精灵', '赛博软萌小猫', '暖色系小狐狸', '胶囊 OLED 机器人']) {
    assert.ok(!petHtml.includes(old), `pet.html 不得再出现旧形象名「${old}」`)
  }
  // 已删形象不得在 SVG / CSS 里留下残余 data-skin
  for (const removed of ['cloud', 'cat', 'fox', 'bot']) {
    assert.ok(!petHtml.includes(`data-skin="${removed}"`), `pet.html 不应再有 ${removed} 的 SVG`)
    assert.ok(!petHtml.includes(`data-skin='${removed}'`), `pet.html 不应再有 ${removed} 的 CSS`)
  }
})

test('右键菜单模板：未置顶 / 关闭穿透时的文案与勾选态', () => {
  const template = buildPetMenuTemplate({ alwaysOnTop: false, clickThrough: false })
  const byId = Object.fromEntries(template.filter((item) => item.id).map((item) => [item.id, item]))
  assert.equal(byId['always-on-top'].checked, false)
  assert.equal(byId['click-through'].checked, false)
})

test('右键菜单模板：非法 skin 回落默认形象，且只有一项 radio 被勾上', () => {
  const template = buildPetMenuTemplate({ skin: 'not-a-skin' })
  const skinSub = template.find((item) => item.id === 'skin-menu').submenu
  assert.equal(skinSub.filter((item) => item.checked).length, 1)
  assert.equal(skinSub.find((item) => item.id === `skin-${DEFAULT_SKIN}`).checked, true)
})

/* -------------------------------------------------------------------------- */
/* 点击交互：单击 / 双击判定（纯函数）                                         */
/* -------------------------------------------------------------------------- */

test('点击判定：窗口内只点一次 → pending，窗口到期结算为 single', () => {
  const first = resolveClickIntent(createClickState(), 1000)
  assert.equal(first.intent, 'pending')
  assert.equal(first.delayMs, CLICK_WINDOW_MS)
  assert.deepEqual(first.state, { pendingAt: 1000 })

  const settled = settleClickIntent(first.state)
  assert.equal(settled.intent, 'single')
  assert.equal(settled.state.pendingAt, null)

  // 结算之后不会重复触发，也不会再结算出第二个动作
  assert.equal(settleClickIntent(settled.state).intent, null)
  assert.equal(settleClickIntent(null).intent, null)
})

test('点击判定：窗口内连点两次 → double，且绝不触发 single', () => {
  const first = resolveClickIntent(createClickState(), 1000)
  const second = resolveClickIntent(first.state, 1000 + CLICK_WINDOW_MS - 1)
  assert.equal(second.intent, 'double')
  assert.equal(second.delayMs, 0)
  assert.equal(second.state.pendingAt, null)

  // 双击已把挂起的单击清掉 → 即使旧的单击定时器再到点也结算不出 single
  assert.equal(settleClickIntent(second.state).intent, null)
})

test('点击判定：边界 —— 恰好落在窗口边缘算双击，超出 1ms 算新的单击', () => {
  const first = resolveClickIntent(createClickState(), 1000)
  assert.equal(resolveClickIntent(first.state, 1000 + CLICK_WINDOW_MS).intent, 'double')

  const late = resolveClickIntent(first.state, 1000 + CLICK_WINDOW_MS + 1)
  assert.equal(late.intent, 'pending')
  assert.deepEqual(late.state, { pendingAt: 1000 + CLICK_WINDOW_MS + 1 })
})

test('点击判定：连续多次点击的边界（双击后归零重开、脏状态也能兜住）', () => {
  // 单击（等窗口过去结算掉）
  let r = resolveClickIntent(createClickState(), 0)
  assert.equal(settleClickIntent(r.state).intent, 'single')

  // 100 / 200 连点 → double
  r = resolveClickIntent(createClickState(), 100)
  const dbl = resolveClickIntent(r.state, 200)
  assert.equal(dbl.intent, 'double')
  assert.equal(settleClickIntent(dbl.state).intent, null)

  // 双击之后的第三次点击重新开一个窗口 → single
  const third = resolveClickIntent(dbl.state, 260)
  assert.equal(third.intent, 'pending')
  assert.equal(settleClickIntent(third.state).intent, 'single')

  // 缺参 / 脏数据不报错：回退成一次新的 pending
  assert.equal(resolveClickIntent(null, 500).intent, 'pending')
  assert.deepEqual(resolveClickIntent(null, 500).state, { pendingAt: 500 })
  assert.deepEqual(resolveClickIntent(createClickState(), 0).state, { pendingAt: 0 })
})

test('点击判定：纯函数不改入参（状态总是返回新对象）', () => {
  const state = createClickState()
  const frozen = JSON.stringify(state)
  resolveClickIntent(state, 1000)
  settleClickIntent(state)
  assert.equal(JSON.stringify(state), frozen)
  const pending = { pendingAt: 1000 }
  const r = resolveClickIntent(pending, 1100)
  assert.equal(r.intent, 'double')
  assert.equal(pending.pendingAt, 1000, '不得就地修改传入的点击状态')
})

test('动作池：单击 3 个轻量动作（300~500ms）、双击更明显且带气泡，类名不重名', () => {
  assert.equal(CLICK_WINDOW_MS, 280)
  assert.ok(CLICK_WINDOW_MS >= 250 && CLICK_WINDOW_MS <= 300, '单击窗口应在 250~300ms')
  assert.equal(SINGLE_ACTIONS.length, 3)

  for (const action of SINGLE_ACTIONS) {
    assert.equal(action.className, ACTION_CLASS_PREFIX + action.id)
    assert.ok(action.durationMs >= 300 && action.durationMs <= 500, `单击动作 ${action.id} 时长应在 300~500ms`)
    assert.ok(!action.bubble, '单击动作不冒气泡')
  }

  assert.ok(DOUBLE_ACTIONS.length >= 2)
  for (const action of DOUBLE_ACTIONS) {
    assert.equal(action.className, ACTION_CLASS_PREFIX + action.id)
    assert.ok(action.durationMs > 500, '双击动作应比单击更明显（更长）')
    assert.ok(typeof action.bubble === 'string' && action.bubble.length > 0 && action.bubble.length <= 8)
    assert.ok(action.tipMs >= 1000 && action.tipMs <= 1800, '气泡应在 1.8s 内自动收回')
  }

  const singleIds = new Set(SINGLE_ACTIONS.map((a) => a.id))
  for (const action of DOUBLE_ACTIONS) assert.ok(!singleIds.has(action.id), '双击动作不得与单击重名')
  assert.equal(new Set(ACTION_CLASSES).size, ACTION_CLASSES.length)
})

test('pickAction：随机挑一个，rng 可注入（0 → 第一个，接近 1 → 最后一个）', () => {
  assert.equal(pickAction('single', () => 0).id, SINGLE_ACTIONS[0].id)
  assert.equal(pickAction('single', () => 0.999999).id, SINGLE_ACTIONS[SINGLE_ACTIONS.length - 1].id)
  assert.equal(
    pickAction('double', () => 0.5).id,
    DOUBLE_ACTIONS[Math.floor(0.5 * DOUBLE_ACTIONS.length)].id
  )
  // rng 越界 / 脏值也不能越池
  assert.equal(pickAction('single', () => -3).id, SINGLE_ACTIONS[0].id)
  assert.equal(pickAction('single', () => 9).id, SINGLE_ACTIONS[SINGLE_ACTIONS.length - 1].id)
  assert.equal(pickAction('single', () => NaN).id, SINGLE_ACTIONS[0].id)
  // 未知 intent 不抛错，返回 null
  assert.equal(pickAction('nope'), null)
  assert.equal(pickAction(null), null)
  assert.equal(pickAction(undefined), null)
})

test('动作 class 应用后会被清除（到点摘掉 / 不叠加 / clear 兜底）', () => {
  const classes = new Set()
  const target = {
    classList: {
      add: (cls) => classes.add(cls),
      remove: (cls) => classes.delete(cls),
      contains: (cls) => classes.has(cls)
    }
  }
  const timers = new Map()
  let seq = 0
  const runner = createActionRunner({
    getTarget: () => target,
    setTimer: (fn, ms) => {
      const id = ++seq
      timers.set(id, {
        ms,
        // 模拟真定时器：到时先出队再执行
        fire: () => {
          timers.delete(id)
          fn()
        }
      })
      return id
    },
    clearTimer: (id) => {
      timers.delete(id)
    },
    random: () => 0
  })

  // 1) 播一次：class 挂上去，定时器按动作时长登记
  const first = runner.play('single')
  assert.equal(first.className, SINGLE_ACTIONS[0].className)
  assert.equal(classes.has(first.className), true, '动作 class 应已应用')
  assert.equal(timers.size, 1)
  assert.equal([...timers.values()][0].ms, first.durationMs)
  assert.equal(runner.isPlaying(), true)

  // 2) 定时器到点：class 被摘掉，不再有当前动作
  ;[...timers.values()][0].fire()
  assert.equal(classes.has(first.className), false, '动作 class 到期必须被清除')
  assert.equal(runner.isPlaying(), false)
  assert.equal(runner.current(), null)
  assert.equal(classes.size, 0)

  // 3) 连续触发不叠加：旧的先被清掉，且旧定时器不会误伤新动作
  const a = runner.play('single')
  const b = runner.play('double')
  assert.equal(classes.has(a.className), false, '上一个动作的 class 必须被清掉')
  assert.equal(classes.has(b.className), true)
  assert.equal(classes.size, 1)
  assert.equal(timers.size, 1, '只剩新动作的定时器')

  // 4) clear() 兜底立刻清除
  runner.clear()
  assert.equal(classes.size, 0)
  assert.equal(timers.size, 0)
  assert.equal(runner.play('nope'), null)
  assert.equal(classes.size, 0)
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
  // 宠物页 preload 只负责指针/命中盒/拖拽/形象/右键菜单；composer-rect 等由渲染层入口（src/renderer-app.js）使用
  const petPageChannels = ['pointer', 'hitbox', 'dragStart', 'dragEnd', 'skin', 'menu']
  assert.equal(petPageChannels.length, 6)
  assert.deepEqual(
    Object.keys(PET_CHANNELS).filter((key) => !['composerRect', 'dockEnabled', 'dockHello'].includes(key)),
    petPageChannels
  )
  for (const key of petPageChannels) {
    const channel = PET_CHANNELS[key]
    assert.ok(preloadSource.includes(`plugin:mir-pet:${channel}`), `preload 缺少 plugin:mir-pet:${channel}`)
  }
  assert.ok(preloadSource.includes('openPetMenu'), 'preload 必须暴露 openPetMenu')
})

test('主进程不调用 ctx.getWindow()（不可靠），而是自己筛窗口', () => {
  assert.ok(!/ctx\.getWindow\s*\(/.test(mainSource))
  assert.ok(mainSource.includes('BrowserWindow.getAllWindows'))
  assert.ok(mainSource.includes('browser-window-created'))
})

test('主进程在 onDispose 里销毁窗口；托盘已彻底移除（源码不得再出现 Tray/tray）', () => {
  assert.ok(mainSource.includes('ctx.onDispose'))
  assert.ok(mainSource.includes('win.destroy()'))
  assert.ok(!/tray/i.test(mainSource), '菜单栏托盘已彻底移除，main.js 不得再出现 Tray/tray')
  for (const rel of ['src/main.js', 'src/preload.mjs', 'src/pet.html']) {
    const source = stripComments(readFileSync(join(ROOT, rel), 'utf8'))
    assert.ok(!/tray/i.test(source), `${rel} 不得再出现 Tray/tray`)
  }
  assert.equal(PET_CHANNELS.menu, 'menu', '右键菜单 IPC 通道存在')
})

test('pet.html 为 8 种状态和全部形象都写了样式规则，本地精灵图齐备且无外部网络引用', () => {
  for (const key of STATE_PRIORITY) {
    assert.ok(petHtml.includes(`data-state='${key}'`), `pet.html 缺少状态样式 ${key}`)
  }
  for (const skin of PET_SKINS) {
    assert.ok(petHtml.includes(`data-skin='${skin.id}'`), `pet.html 缺少形象样式 ${skin.id}`)
    assert.ok(petHtml.includes(`data-skin="${skin.id}"`), `pet.html 缺少形象 SVG ${skin.id}`)
  }
  assert.ok(!/https?:\/\//.test(petHtml), 'pet.html 不应引用外部网络资源')
  const assetRefs = [...petHtml.matchAll(/href="\.\/(assets\/[^"]+)"/g)].map((m) => m[1])
  assert.equal(assetRefs.length, 8, '2 套立绘 × 4 姿态 = 8 张本地透明底 PNG 资产')
  for (const rel of assetRefs) {
    assert.ok(/^assets\/(prism|lantern)-(idle|working|waiting|drowsy)\.png$/.test(rel), `只应引用 prism/lantern 的立绘：${rel}`)
  }
  for (const rel of assetRefs) {
    assert.ok(existsSync(join(ROOT, 'src', rel)), `缺少本地精灵图资产 src/${rel}`)
  }
})

test('plugin.json 清单字段齐备（无 build，源码即产物）', () => {
  assert.equal(manifest.id, 'mir-pet')
  assert.equal(manifest.name, 'Pet')
  assert.equal(manifest.version, '0.3.3')
  assert.equal(manifest.mainMain, 'main-main.js')
  assert.equal(manifest.engines.mir, '>=0.3.33')
  assert.equal(manifest.main, 'src/renderer.js', '渲染层入口：吸附到输入框需要 DOM 侧上报输入框矩形')

  // package.json 与 plugin.json 版本必须一致
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(pkg.version, manifest.version)
})

test('形象动作：pet.html 为每个动作 class 写了 CSS，且都挂在共用容器 #pet 上（2 套形象通用）', () => {
  for (const action of [...SINGLE_ACTIONS, ...DOUBLE_ACTIONS]) {
    assert.ok(petHtml.includes(`#pet.${action.className}`), `pet.html 缺少动作样式 #pet.${action.className}`)
  }
  // 关键是 #pet（所有 .skin 的共用父容器），不是某个单一形象
  assert.ok(petHtml.includes('<svg id="pet"'), '动作必须作用在共用容器 #pet 上')
  // 眨眼动作靠 .eyes-open → 每套现存形象各一个（删掉 4 套后 = 2）
  assert.equal((petHtml.match(/class="eyes-open"/g) || []).length, PET_SKINS.length, '2 套形象都要有 .eyes-open 才能眨眼')
  assert.equal((petHtml.match(/class="eyes-open"/g) || []).length, 2)
})

test('点击交互接线：pet.html 调 preload 暴露的共享纯函数，double 与 single 互斥，无常驻气泡', () => {
  assert.ok(petHtml.includes('api.resolveClickIntent'), 'pet.html 必须用共享判定函数 resolveClickIntent')
  assert.ok(petHtml.includes('api.settleClickIntent'), 'pet.html 必须用共享结算函数 settleClickIntent')
  assert.ok(petHtml.includes('api.playAction'), 'pet.html 必须由 preload 的 actionRunner 播动作')
  assert.ok(!petHtml.includes('bubblePinned'), '常驻气泡（bubblePinned）必须去掉，气泡统一定时自动收回')
  // 页面自己不许再写一套“连点两次”的判定
  assert.ok(!/dblclick[\s\S]{0,200}runAction\(/.test(petHtml), 'dblclick 不得再单独触发一套动作')
  // 右键：不再循环切形象，而是弹主进程的原生菜单（仍保留 hitsPet 守门）
  assert.ok(petHtml.includes("window.addEventListener('contextmenu'"), '右键监听必须还在')
  assert.ok(petHtml.includes('api.openPetMenu()'), '右键必须走 api.openPetMenu()')
  assert.ok(!petHtml.includes('cycleSkin'), '循环切形象的 cycleSkin 已移除（改成右键菜单）')
  assert.ok(
    /contextmenu[\s\S]{0,400}hitsPet\(event\.clientX, event\.clientY\)[\s\S]{0,200}openPetMenu/.test(petHtml),
    '关掉穿透时透明区右键不得弹菜单（hitsPet 守门必须在 openPetMenu 之前）'
  )
})

test('preload：点击判定/动作播放复用 src/interaction.js（同一语义只有一处实现）', () => {
  assert.ok(preloadSource.includes("from './interaction.js'"), 'preload 必须 import interaction.js')
  assert.ok(preloadSource.includes('resolveClickIntent'))
  assert.ok(preloadSource.includes('settleClickIntent'))
  assert.ok(preloadSource.includes('createActionRunner'))
  assert.ok(preloadSource.includes("getElementById('pet')"), '动作目标必须是共用容器 #pet')
})

/* -------------------------------------------------------------------------- */
/* 吸附到输入框（dock）：纯函数 + 静态接线                                     */
/* -------------------------------------------------------------------------- */

test('PET_FEET 由 pet.html 的 #pet 几何推出（126×126、bottom:2px、水平居中）', () => {
  // 窗口 168×184：#pet 宽 126 居中 → 中心 x = 84；脚底 = 184 - 2 = 182
  assert.equal(PET_FEET.x, 84)
  assert.equal(PET_FEET.y, 182)
  assert.equal(PET_FEET.x, PET_WINDOW.width / 2)
  assert.equal(PET_FEET.y, PET_WINDOW.height - 2)
  assert.deepEqual(DOCK_OFFSET, { dx: -10, dy: 6 })
})

test('computeDockPosition：scale=1 时脚底落在输入框右上角外侧', () => {
  const contentBounds = { x: 100, y: 50, width: 1200, height: 800 }
  const payload = {
    visible: true,
    x: 200,
    y: 600,
    width: 800,
    height: 60,
    vw: 1200,
    vh: 800,
    screenX: 100,
    screenY: 50
  }
  const pos = computeDockPosition(payload, contentBounds, null, PET_WINDOW)
  const expectedFeetX = 100 + (200 + 800 + DOCK_OFFSET.dx)
  const expectedFeetY = 50 + (600 + DOCK_OFFSET.dy)
  assert.equal(pos.x, Math.round(expectedFeetX - PET_FEET.x))
  assert.equal(pos.y, Math.round(expectedFeetY - PET_FEET.y))
  assert.equal(pos.x, 1006)
  assert.equal(pos.y, 474)
  assert.equal(pos.healed, false)
  assert.ok(Number.isInteger(pos.x) && Number.isInteger(pos.y), '整数坐标（不乘 scaleFactor）')
})

test('computeDockPosition：scale != 1（缩放 / HiDPI 内容区）按比例换算', () => {
  const contentBounds = { x: 0, y: 0, width: 1800, height: 1200 }
  const payload = {
    visible: true,
    x: 200,
    y: 600,
    width: 800,
    height: 60,
    vw: 1200,
    vh: 800,
    screenX: 0,
    screenY: 0
  }
  const pos = computeDockPosition(payload, contentBounds, null, PET_WINDOW)
  const scaleX = 1800 / 1200
  const scaleY = 1200 / 800
  assert.equal(pos.x, Math.round((200 + 800 + DOCK_OFFSET.dx) * scaleX - PET_FEET.x))
  assert.equal(pos.y, Math.round((600 + DOCK_OFFSET.dy) * scaleY - PET_FEET.y))
  // 反证：如果错误地忽略 scale（按 scale=1 算），结果必然不同
  const unscaled = computeDockPosition({ ...payload, vw: 0, vh: 0 }, contentBounds, null, PET_WINDOW)
  assert.notEqual(pos.x, unscaled.x)
  assert.notEqual(pos.y, unscaled.y)
})

test('computeDockPosition：结果 clamp 到目标显示器 workArea', () => {
  const contentBounds = { x: 0, y: 0, width: 1200, height: 800 }
  // 输入框贴到视口最右下 → 算出的窗口会超出 workArea
  const payload = {
    visible: true,
    x: 1100,
    y: 790,
    width: 100,
    height: 10,
    vw: 1200,
    vh: 800,
    screenX: 0,
    screenY: 0
  }
  const workArea = { x: 0, y: 0, width: 1200, height: 640 }
  const raw = computeDockPosition(payload, contentBounds, null, PET_WINDOW)
  const clamped = computeDockPosition(payload, contentBounds, workArea, PET_WINDOW)
  assert.ok(raw.x > workArea.x + workArea.width - PET_WINDOW.width, '原始值确实越界')
  assert.ok(raw.y > workArea.y + workArea.height - PET_WINDOW.height, '原始值确实越界')
  assert.ok(clamped.x <= workArea.x + workArea.width - PET_WINDOW.width)
  assert.ok(clamped.y <= workArea.y + workArea.height - PET_WINDOW.height)
  assert.equal(clamped.x, 1200 - PET_WINDOW.width)
  assert.equal(clamped.y, 640 - PET_WINDOW.height)

  // 左上越界同样 clamp
  const topLeft = computeDockPosition(
    { ...payload, x: 0, y: 0, width: 0, height: 0 },
    contentBounds,
    { x: 100, y: 100, width: 1440, height: 900 },
    PET_WINDOW
  )
  assert.ok(topLeft.x >= 100)
  assert.ok(topLeft.y >= 100)
})

test('resolveDockOrigin：contentBounds 为权威；仅不可用时回退上报 screenX/screenY', () => {
  const contentBounds = { x: 100, y: 50, width: 1200, height: 800 }
  const base = { visible: true, x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800 }
  // 权威分支：即使上报的 screenX/screenY 不同（比如旧值），也以 contentBounds 为准
  assert.deepEqual(resolveDockOrigin({ ...base, screenX: 999, screenY: 888 }, contentBounds), {
    x: 100,
    y: 50,
    healed: false
  })
  // 权威分支：缺少 screenX/screenY 也不受影响
  assert.deepEqual(resolveDockOrigin(base, contentBounds), { x: 100, y: 50, healed: false })
  // 回退分支：contentBounds 不可用（宽高 ≤ 0 / 非有限）→ 用上报值
  const badBounds = { x: 0, y: 0, width: 0, height: 0 }
  assert.equal(isUsableContentBounds(contentBounds), true)
  assert.equal(isUsableContentBounds(badBounds), false)
  assert.equal(isUsableContentBounds({ x: NaN, y: 0, width: 100, height: 100 }), false)
  assert.deepEqual(resolveDockOrigin({ ...base, screenX: 300, screenY: 200 }, badBounds), {
    x: 300,
    y: 200,
    healed: true
  })
  // P2-1：回退分支里缺失/NaN 的 screenX/screenY 不得被当成 0,0 原点
  const originKnownBadBounds = { x: 100, y: 50, width: 0, height: 0 }
  assert.deepEqual(resolveDockOrigin({ ...base, screenX: null, screenY: null }, originKnownBadBounds), {
    x: 100,
    y: 50,
    healed: false
  })
  assert.deepEqual(resolveDockOrigin({ ...base, screenX: NaN, screenY: NaN }, originKnownBadBounds), {
    x: 100,
    y: 50,
    healed: false
  })
  // 上报 0,0 而 contentBounds 原点非 0,0 → 视为无效上报，不用它
  assert.deepEqual(resolveDockOrigin({ ...base, screenX: 0, screenY: 0 }, originKnownBadBounds), {
    x: 100,
    y: 50,
    healed: false
  })
  // computeDockPosition 透传 healed 并用回退原点计算
  const healedPos = computeDockPosition({ ...base, screenX: 200, screenY: 150 }, badBounds, null, PET_WINDOW)
  assert.equal(healedPos.healed, true)
  assert.equal(healedPos.x, Math.round(200 + (200 + 800 + DOCK_OFFSET.dx) - PET_FEET.x))
  assert.equal(healedPos.y, Math.round(150 + (600 + DOCK_OFFSET.dy) - PET_FEET.y))
})

test('P2-1：isDockPayloadUsable 拒绝 visible:true 但尺寸/视口为 0 的载荷', () => {
  const ok = { visible: true, x: 10, y: 10, width: 100, height: 40, vw: 1200, vh: 800 }
  assert.equal(isDockPayloadUsable(ok), true)
  assert.equal(isDockPayloadUsable({ ...ok, visible: false }), false)
  assert.equal(isDockPayloadUsable({ ...ok, width: 0 }), false)
  assert.equal(isDockPayloadUsable({ ...ok, height: 0 }), false)
  assert.equal(isDockPayloadUsable({ ...ok, vw: 0 }), false)
  assert.equal(isDockPayloadUsable({ ...ok, vh: 0 }), false)
  assert.equal(isDockPayloadUsable(null), false)
})

test('shouldMovePet：Δ<1px 不调系统 API，≥1px 才移动', () => {
  assert.equal(shouldMovePet({ x: 100, y: 100 }, { x: 100, y: 100 }), false)
  assert.equal(shouldMovePet({ x: 100, y: 100 }, { x: 100.9, y: 100 }), false)
  assert.equal(shouldMovePet({ x: 100, y: 100 }, { x: 100, y: 100.9 }), false)
  assert.equal(shouldMovePet({ x: 100, y: 100 }, { x: 101, y: 100 }), true)
  assert.equal(shouldMovePet({ x: 100, y: 100 }, { x: 100, y: 99 }), true)
  assert.equal(DOCK_MOVE_EPSILON, 1)
})

test('shouldDockShow 真值表：6 个条件全满足才显示', () => {
  const keys = ['userVisible', 'dock', 'composerVisible', 'windowVisible', 'windowMinimized', 'windowFocused']
  // windowMinimized 是反向条件：true 表示最小化（应隐藏）
  for (let mask = 0; mask < 64; mask += 1) {
    const state = {}
    keys.forEach((key, i) => {
      state[key] = Boolean((mask >> i) & 1)
    })
    const expected =
      state.userVisible &&
      state.dock &&
      state.composerVisible &&
      state.windowVisible &&
      state.windowMinimized === false &&
      state.windowFocused
    assert.equal(shouldDockShow(state), expected, `mask=${mask} ${JSON.stringify(state)}`)
  }
  // 每个条件都是必要的：只翻转一个条件 → 从 true 变 false
  const allGood = {
    userVisible: true,
    dock: true,
    composerVisible: true,
    windowVisible: true,
    windowMinimized: false,
    windowFocused: true
  }
  assert.equal(shouldDockShow(allGood), true)
  assert.equal(shouldDockShow({ ...allGood, userVisible: false }), false, '用户手动隐藏优先')
  assert.equal(shouldDockShow({ ...allGood, dock: false }), false)
  assert.equal(shouldDockShow({ ...allGood, composerVisible: false }), false)
  assert.equal(shouldDockShow({ ...allGood, windowVisible: false }), false)
  assert.equal(shouldDockShow({ ...allGood, windowMinimized: true }), false)
  assert.equal(shouldDockShow({ ...allGood, windowFocused: false }), false)
  assert.equal(shouldDockShow(), false, '缺省参数一律不显示')
})

test('变异自证：去掉 windowFocused 条件的错误实现会被真值表抓到', () => {
  const mutated = (state = {}) =>
    Boolean(
      state.userVisible === true &&
        state.dock === true &&
        state.composerVisible === true &&
        state.windowVisible === true &&
        state.windowMinimized !== true
      // 故意漏掉 windowFocused
    )
  const allGood = {
    userVisible: true,
    dock: true,
    composerVisible: true,
    windowVisible: true,
    windowMinimized: false,
    windowFocused: true
  }
  const unfocused = { ...allGood, windowFocused: false }
  assert.equal(shouldDockShow(unfocused), false)
  assert.equal(mutated(unfocused), true, '变异实现会在失焦时误显示')
  assert.notEqual(mutated(unfocused), shouldDockShow(unfocused))

  // 坐标公式变异：忘记减去 PET_FEET 会被断言抓到
  const mutatedPos = (payload, bounds) => ({
    x: Math.round(bounds.x + (payload.x + payload.width + DOCK_OFFSET.dx)),
    y: Math.round(bounds.y + (payload.y + DOCK_OFFSET.dy))
  })
  const bounds = { x: 100, y: 50, width: 1200, height: 800 }
  const payload = { x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800, screenX: 100, screenY: 50 }
  const real = computeDockPosition(payload, bounds, null, PET_WINDOW)
  const bad = mutatedPos(payload, bounds)
  assert.notEqual(bad.x, real.x)
  assert.equal(bad.x - real.x, PET_FEET.x)
})

test('输入框可见性：rect 过小 / checkVisibility=false / 出视口 → 不可见', () => {
  const base = { x: 100, y: 500, width: 600, height: 80, vw: 1200, vh: 800, checkVisible: true }
  assert.equal(isComposerVisible(base), true)
  assert.equal(isComposerVisible({ ...base, width: COMPOSER_MIN_SIZE - 1 }), false)
  assert.equal(isComposerVisible({ ...base, height: COMPOSER_MIN_SIZE - 1 }), false)
  assert.equal(isComposerVisible({ ...base, width: COMPOSER_MIN_SIZE, height: COMPOSER_MIN_SIZE }), true)
  // 非激活项目层：rect 非零但 visibility:hidden
  assert.equal(isComposerVisible({ ...base, checkVisible: false }), false)
  assert.equal(isComposerVisible({ ...base, checkVisible: null }), true)
  // 与视口无交集
  assert.equal(isComposerVisible({ ...base, x: -700 }), false)
  assert.equal(isComposerVisible({ ...base, y: -100 }), false)
  assert.equal(isComposerVisible({ ...base, x: 1200 }), false)
  assert.equal(isComposerVisible({ ...base, y: 800 }), false)
  assert.equal(isComposerVisible({ ...base, x: 1199 }), true)
  // 非法输入
  assert.equal(isComposerVisible(null), false)
  assert.equal(isComposerVisible({ ...base, width: NaN }), false)
  assert.equal(isComposerVisible({ ...base, vw: 0, vh: 0 }), false)
})

test('pickComposer：多候选（分屏）优先包含 activeElement 的可见候选，否则第一个可见', () => {
  const candidates = [
    { visible: false, focused: true, id: 'hidden-focused' },
    { visible: true, focused: false, id: 'a' },
    { visible: true, focused: true, id: 'b' }
  ]
  assert.equal(pickComposer(candidates), 2, '优先可见且聚焦的候选')
  assert.equal(pickComposer([{ visible: false, focused: true }, { visible: true, focused: false }, { visible: true, focused: false }]), 1)
  assert.equal(pickComposer([{ visible: false, focused: false }, { visible: false, focused: true }]), -1)
  assert.equal(pickComposer([]), -1)
  assert.equal(pickComposer(null), -1)
})

test('composerPayloadChanged：仅 rect 变化 > 0.5px 或可见性翻转才算变化', () => {
  const env = { vw: 1200, vh: 800, screenX: 0, screenY: 0, dpr: 2 }
  const p1 = buildComposerPayload({ visible: true, x: 100, y: 500, width: 600, height: 80 }, env)
  assert.equal(p1.visible, true)
  assert.equal(p1.dpr, 2)
  assert.equal(composerPayloadChanged(p1, { ...p1 }), false)
  assert.equal(composerPayloadChanged(p1, { ...p1, x: 100.4 }), false, '0.4px 抖动不触发 IPC')
  assert.equal(composerPayloadChanged(p1, { ...p1, x: 100.6 }), true, '> 0.5px 才发 IPC')
  assert.equal(composerPayloadChanged(p1, { ...p1, width: 601 }), true)
  assert.equal(composerPayloadChanged(p1, emptyComposerPayload(env)), true, '可见性翻转必发')
  const hidden = emptyComposerPayload(env)
  assert.equal(hidden.visible, false)
  assert.equal(composerPayloadChanged(hidden, { ...hidden }), false)
  assert.equal(composerPayloadChanged(null, p1), true, '首次上报必发')
  assert.equal(COMPOSER_CHANGE_EPSILON, 0.5)
  // buildComposerPayload(null) 也产出不可见载荷
  assert.equal(buildComposerPayload(null, env).visible, false)
})

test('composerPayloadChanged：只有 screenX/screenY 变化（主窗口被拖动）也必须返回 true', () => {
  const env = { vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 }
  const p0 = buildComposerPayload({ visible: true, x: 200, y: 600, width: 800, height: 60 }, env)
  const p1 = buildComposerPayload({ visible: true, x: 200, y: 600, width: 800, height: 60 }, {
    ...env,
    screenX: 150
  })
  // 相对 rect / 视口尺寸完全一致，只有 screenX 变了
  assert.equal(p0.x, p1.x)
  assert.equal(p0.width, p1.width)
  assert.equal(p1.screenX, 150)
  assert.equal(composerPayloadChanged(p0, p1), true, '主窗口拖动后 renderer 必须重发 payload')
  assert.equal(composerPayloadChanged(p0, { ...p0, screenY: 80 }), true, 'screenY 变化同样必须重发')
  // 变异自证：把 screenX/screenY 从比较字段里去掉的错误实现会漏发
  const mutatedChanged = (prev, next) => {
    if (!prev || !next) return true
    if (prev.visible !== next.visible) return true
    if (!next.visible) return false
    for (const key of ['x', 'y', 'width', 'height', 'vw', 'vh']) {
      if (Math.abs(Number(prev[key]) - Number(next[key])) > COMPOSER_CHANGE_EPSILON) return true
    }
    return false
  }
  assert.equal(mutatedChanged(p0, p1), false, '去掉 screenX/screenY 比较的变异实现会漏报')
  assert.notEqual(mutatedChanged(p0, p1), composerPayloadChanged(p0, p1))
})

test('渲染层纯逻辑常量：选择器优先级 / 轮询兜底间隔', () => {
  assert.deepEqual(COMPOSER_SELECTORS, [
    '[data-mir-composer-box]',
    '.composer-box',
    '[data-mir-composer]',
    '.composer'
  ])
  assert.equal(DOCK_POLL_MIN_MS, 80)
})

test('静态接线：plugin.json 声明渲染入口 + 破缓存 shim + 零 Vue/Pinia + 主进程通道齐备', () => {
  assert.equal(manifest.main, 'src/renderer.js')
  const shim = readFileSync(join(ROOT, 'src', 'renderer.js'), 'utf8')
  assert.ok(/import\(entryUrl\)/.test(shim), 'renderer.js 必须走带 ?t= 的动态 import 破缓存')
  assert.ok(shim.includes('?t=${Date.now()}'), 'renderer.js 必须拼 ?t= 时间戳')
  assert.ok(shim.includes("export function activate") && shim.includes("export function deactivate"))

  const app = stripComments(readFileSync(join(ROOT, 'src', 'renderer-app.js'), 'utf8'))
  assert.ok(!/from ['"]vue['"]/.test(app) && !/from ['"]pinia['"]/.test(app), '渲染入口不得 import Vue/Pinia')
  assert.ok(app.includes('checkVisibility') && app.includes('visibilityProperty: true'), '必须用 checkVisibility 判可见性')
  assert.ok(app.includes('ResizeObserver') && app.includes('visibilitychange'), '触发源必须含 ResizeObserver + visibilitychange')
  assert.ok(app.includes('requestAnimationFrame'), '必须有 rAF 轮询兜底')
  assert.ok(app.includes('composer-rect') && app.includes('dock-enabled') && app.includes('dock-hello'))

  // 主进程侧：IPC 通道 / store 键 / 统一判定入口 / 事件节流
  for (const channel of ['composer-rect', 'dock-enabled', 'dock-hello']) {
    assert.ok(mainSource.includes(`'${channel}'`), `main.js 缺少通道 ${channel}`)
  }
  assert.equal(STORE_DOCK_KEY, 'dock')
  assert.ok(mainSource.includes('getContentBounds'), '必须用主窗口内容区（不是 getBounds）')
  assert.ok(mainSource.includes('getDisplayNearestPoint'), '必须按主窗口中心找显示器 workArea')
  assert.ok(mainSource.includes('win.setPosition(target.x, target.y, false)'), '定位用 setPosition(x, y, false)')
  assert.ok(mainSource.includes('removeAllListeners'), 'teardown 需注销新增 IPC 监听')
  assert.ok(mainSource.includes('evaluateDockVisibility'), '统一判定入口')
  assert.ok(mainSource.includes('bindMainWindowEvents'))
  assert.equal(DOCK_COMPOSER_HIDE_MS, 100)
  assert.equal(DOCK_BLUR_HIDE_MS, 120)
  assert.equal(DOCK_WINDOW_EVENT_THROTTLE_MS, 16)
})

test('右键菜单模板：dock 开启时「回到默认位置」置灰，dock 勾选态跟随', () => {
  const template = buildPetMenuTemplate({ dock: true })
  const byId = Object.fromEntries(template.filter((item) => item.id).map((item) => [item.id, item]))
  assert.equal(byId['dock-composer'].checked, true)
  assert.equal(byId['reset-position'].enabled, false)
})

/* -------------------------------------------------------------------------- */
/* 主进程 dock 运行时（假 electron stub，不建真窗）                            */
/* -------------------------------------------------------------------------- */

function createFakeElectron() {
  const state = {
    ipcHandlers: new Map(),
    ipcSent: [],
    popups: [],
    createdWindows: []
  }
  class FakeWebContents {
    constructor() { this._listeners = new Map() }
    on(event, fn) { this._listeners.set(event, fn) }
    send(channel, ...args) { state.ipcSent.push({ channel, args }) }
  }
  class FakeBrowserWindow {
    constructor(options = {}) {
      this.options = options
      this._bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width, height: options.height }
      this._contentBounds = { ...this._bounds }
      this._visible = options.show === true
      this._destroyed = false
      this._minimized = false
      this._focused = true
      this._listeners = new Map()
      this.webContents = new FakeWebContents()
      this.setPositionCalls = []
      this.showInactiveCalls = 0
      this.hideCalls = 0
      this.ignoreCalls = []
      state.createdWindows.push(this)
    }
    static getAllWindows() { return state.createdWindows.filter((w) => !w.isDestroyed()) }
    isDestroyed() { return this._destroyed }
    destroy() { this._destroyed = true }
    on(event, fn) { if (!this._listeners.has(event)) this._listeners.set(event, []); this._listeners.get(event).push(fn) }
    once(event, fn) { this.on(event, fn) }
    removeListener(event, fn) {
      const list = this._listeners.get(event) || []
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    }
    emit(event, ...args) { for (const fn of [...(this._listeners.get(event) || [])]) fn(...args) }
    setIgnoreMouseEvents(...args) { this.ignoreCalls.push(args) }
    setVisibleOnAllWorkspaces() {}
    setAlwaysOnTop() {}
    loadFile() { return Promise.resolve() }
    showInactive() { this._visible = true; this.showInactiveCalls += 1 }
    hide() { this._visible = false; this.hideCalls += 1 }
    isVisible() { return this._visible }
    isMinimized() { return this._minimized }
    isFocused() { return this._focused }
    getPosition() { return [this._bounds.x, this._bounds.y] }
    setPosition(x, y) { this._bounds = { ...this._bounds, x, y }; this.setPositionCalls.push({ x, y }) }
    getBounds() { return { ...this._bounds } }
    getContentBounds() { return { ...this._contentBounds } }
  }
  const electron = {
    BrowserWindow: FakeBrowserWindow,
    // 右键菜单：buildFromTemplate 返回带 popup 的假 Menu；popup 只记录，不自动回调（callback 由用例手动触发）
    Menu: {
      buildFromTemplate: (template) => ({
        popup: (opts) => {
          state.popups.push({ template, opts })
        }
      })
    },
    ipcMain: { removeAllListeners: (channel) => state.ipcHandlers.delete(channel) },
    app: { on() {}, removeListener() {} },
    screen: {
      getAllDisplays: () => [{ primary: true, workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } })
    }
  }
  return { electron, state }
}

function createFakeCtx() {
  const store = new Map()
  const handlers = new Map()
  const sent = []
  return {
    store,
    handlers,
    sent,
    ctx: {
      paths: { pluginDir: ROOT },
      logger: { info() {}, warn() {}, error() {} },
      store: {
        get: (key) => store.get(`plugin:mir-pet:${key}`),
        set: (key, value) => store.set(`plugin:mir-pet:${key}`, value)
      },
      ipc: {
        registerOn: (channel, fn) => handlers.set(`plugin:mir-pet:${channel}`, fn),
        registerHandler: (channel, fn) => handlers.set(`plugin:mir-pet:${channel}`, fn),
        send: (channel, ...args) => sent.push({ channel, args })
      },
      onDispose: () => {}
    }
  }
}

test('主进程运行：dock 开关 → 输入框上报 → 显示/定位/隐藏/关闭还原（假 electron）', async () => {
  const { activate, deactivate, getPetRuntime, STORE_DOCK_KEY } = await import('../src/main.js')
  const { electron, state } = createFakeElectron()
  // 先造一个「MIR 主窗口」，再把主窗口内容区设成与宠物窗口不同的坐标
  const mainWin = new electron.BrowserWindow({ x: 100, y: 50, width: 1200, height: 800 })
  mainWin._contentBounds = { x: 100, y: 50, width: 1200, height: 800 }
  mainWin._visible = true
  const fake = createFakeCtx()
  await activate(fake.ctx, { electron, pluginDir: ROOT })
  try {
    const rt0 = getPetRuntime()
    assert.equal(rt0.dock, false)
    assert.equal(rt0.hasWindow, true)
    const petWin = state.createdWindows.find((w) => w !== mainWin)
    assert.ok(petWin, '宠物窗口已创建')

    // 右键菜单：页面 contextmenu → IPC menu → Menu.buildFromTemplate(...).popup({ window })
    const openMenu = () => {
      fake.handlers.get('plugin:mir-pet:menu')()
      const popup = state.popups.at(-1)
      assert.ok(popup, '右键 IPC 必须触发 Menu.popup')
      return popup
    }
    const closeMenu = (popup) => popup.opts.callback?.()
    const clickMenuItem = (id) => {
      const popup = openMenu()
      const item = popup.template.find((i) => i.id === id)
      assert.ok(item, `右键菜单里缺少 ${id}`)
      item.click()
      closeMenu(popup)
      return popup
    }

    // 右键菜单点「吸附到输入框」
    const inspect = openMenu()
    assert.equal(inspect.opts.window, petWin, 'popup 必须显式绑定宠物窗口（不能用 ctx.getWindow()）')
    const dockItem = inspect.template.find((item) => item.id === 'dock-composer')
    assert.equal(dockItem.checked, false)
    closeMenu(inspect)
    clickMenuItem('dock-composer')
    assert.equal(fake.store.get('plugin:mir-pet:dock'), true)
    assert.equal(STORE_DOCK_KEY, 'dock')
    assert.ok(fake.sent.some((m) => m.channel === 'dock-enabled' && m.args[0] === true), '切换后必须广播 dock-enabled')
    assert.equal(getPetRuntime().dock, true)
    // P2-2：从自由模式切到 dock 的瞬间先隐藏，等首个 composer-rect 到达（不闪跳）
    assert.equal(petWin.isVisible(), false, '开启 dock 瞬间先 hide，等首个输入框上报')
    assert.ok(petWin.hideCalls >= 1)
    // 还没有输入框上报 → 不显示
    assert.equal(getPetRuntime().composerVisible, false)
    assert.equal(getPetRuntime().dockShouldShow, false)
    assert.equal(petWin.isVisible(), false)
    // 再次弹右键菜单：reset-position 置灰 + dock 勾选
    const menu2 = openMenu()
    assert.equal(menu2.template.find((i) => i.id === 'dock-composer').checked, true)
    assert.equal(menu2.template.find((i) => i.id === 'reset-position').enabled, false)
    closeMenu(menu2)

    // 渲染层上报输入框可见（composer-rect 载荷）
    const rectHandler = fake.handlers.get('plugin:mir-pet:composer-rect')
    assert.ok(rectHandler, '主进程必须注册 composer-rect 监听')
    rectHandler({ visible: true, x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 })
    assert.equal(getPetRuntime().composerVisible, true)
    assert.equal(getPetRuntime().dockShouldShow, true)
    assert.equal(petWin.isVisible(), true, '输入框可见 → 立即 showInactive')
    assert.equal(petWin.showInactiveCalls, 1)
    // 期望位置：feetX = 100+(200+800-10)=1090 → x=1006；feetY=50+(600+6)=656 → y=474
    assert.deepEqual(petWin.setPositionCalls.at(-1), { x: 1006, y: 474 })
    assert.deepEqual(getPetRuntime().dockTarget, { x: 1006, y: 474 })

    // 相同坐标再上报一次：Δ=0 不再调 setPosition（幂等）
    const callsBefore = petWin.setPositionCalls.length
    rectHandler({ visible: true, x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 })
    assert.equal(petWin.setPositionCalls.length, callsBefore)

    // 主窗口被拖动（contentBounds.x 100 → 150）：只 emit move，不需要 renderer 重发，
    // 宠物必须按 contentBounds 跟手（不能被旧 screenX 的「自愈」钉在 1006）
    mainWin._contentBounds = { x: 150, y: 50, width: 1200, height: 800 }
    mainWin.emit('move')
    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(petWin.setPositionCalls.at(-1), { x: 1056, y: 474 }, 'move 后宠物 x 跟随 +50')
    assert.deepEqual(getPetRuntime().dockTarget, { x: 1056, y: 474 })
    // 再把主窗口挪回去，宠物跟回 1006
    mainWin._contentBounds = { x: 100, y: 50, width: 1200, height: 800 }
    mainWin.emit('move')
    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(petWin.setPositionCalls.at(-1), { x: 1006, y: 474 })

    // P2-1：visible:true 但 width/height/vw/vh 全 0 的脏载荷 → 视为不可见，不甩到工作区左上角
    const callsBeforeDirty = petWin.setPositionCalls.length
    rectHandler({ visible: true, x: 0, y: 0, width: 0, height: 0, vw: 0, vh: 0 })
    assert.equal(getPetRuntime().composerVisible, false)
    assert.equal(petWin.setPositionCalls.length, callsBeforeDirty)
    // P2-1：缺失 screenX/screenY 的载荷不得把宠物甩到错误位置（contentBounds 仍是权威锚点）
    rectHandler({ visible: true, x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800 })
    assert.deepEqual(petWin.setPositionCalls.at(-1), { x: 1006, y: 474 })

    // dock 期间忽略拖拽
    fake.handlers.get('plugin:mir-pet:drag-start')({ x: 1, y: 1 })
    assert.equal(getPetRuntime().dragging, false, 'dock 期间 dragStart 直接 return')
    // dock 期间不覆盖用户自由位置：先写一个自由位置，再切 dock 关，应回到它
    fake.store.set('plugin:mir-pet:pos', { x: 300, y: 400 })

    // 输入框不可见 → 100ms 去抖后隐藏
    rectHandler({ visible: false, x: 0, y: 0, width: 0, height: 0, vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 })
    assert.equal(petWin.isVisible(), true, '去抖窗口内不立刻隐藏（避免切 Tab 闪烁）')
    await new Promise((r) => setTimeout(r, 160))
    assert.equal(petWin.isVisible(), false, '~100ms 后隐藏')
    // 恢复可见 → 立即显示
    rectHandler({ visible: true, x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 })
    assert.equal(petWin.isVisible(), true)

    // 主窗口失焦 → 120ms 去抖后隐藏；重新聚焦立刻显示
    mainWin._focused = false
    mainWin.emit('blur')
    assert.equal(petWin.isVisible(), true, '失焦去抖窗口内不隐藏')
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(petWin.isVisible(), false, '~120ms 后因失焦隐藏')
    mainWin._focused = true
    mainWin.emit('focus')
    assert.equal(petWin.isVisible(), true, 'focus 且 composer 可见立刻显示')

    // 关闭 dock：窗口挪回保存的自由位置 { x: 300, y: 400 }，并恢复原显隐逻辑
    clickMenuItem('dock-composer')
    assert.equal(getPetRuntime().dock, false)
    assert.ok(fake.sent.some((m) => m.channel === 'dock-enabled' && m.args[0] === false))
    assert.deepEqual(petWin.getPosition(), [300, 400])
    assert.equal(petWin.isVisible(), true)
    assert.equal(getPetRuntime().dockTarget, null)
    // dock 关闭后拖拽重新生效
    fake.handlers.get('plugin:mir-pet:drag-start')({ x: 10, y: 10 })
    assert.equal(getPetRuntime().dragging, true)
    fake.handlers.get('plugin:mir-pet:drag-end')()
    assert.equal(getPetRuntime().dragging, false)

    // dock-hello 回报当前开关
    const beforeHello = fake.sent.filter((m) => m.channel === 'dock-enabled').length
    fake.handlers.get('plugin:mir-pet:dock-hello')()
    assert.equal(fake.sent.filter((m) => m.channel === 'dock-enabled').length, beforeHello + 1)

    // 再次开启 dock 后点「退出宠物」：输入框上报不得把窗口复活
    clickMenuItem('dock-composer')
    assert.equal(getPetRuntime().dock, true)
    clickMenuItem('quit')
    assert.equal(getPetRuntime().hasWindow, false, '退出宠物销毁窗口')
    assert.equal(fake.store.get('plugin:mir-pet:enabled'), undefined, '退出宠物不得落盘 enabled=false（否则永远回不来）')
    const windowsBefore = state.createdWindows.length
    rectHandler({ visible: true, x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 })
    mainWin.emit('focus')
    assert.equal(state.createdWindows.length, windowsBefore, 'enabled=false 后 dock 不得复活宠物窗口')
    assert.equal(getPetRuntime().dockShouldShow, true, '纯判定仍为 true，但入口被 enabled 拦住')
  } finally {
    deactivate()
  }
})

test('右键菜单：popup 绑定宠物窗口；menuOpen 期间 pollPointer 不得恢复穿透，关闭后恢复', async () => {
  const { activate, deactivate, getPetRuntime } = await import('../src/main.js')
  const { electron, state } = createFakeElectron()
  const fake = createFakeCtx()
  await activate(fake.ctx, { electron, pluginDir: ROOT })
  try {
    const petWin = state.createdWindows[0]
    assert.ok(petWin, '宠物窗口已创建')
    assert.equal(PET_CHANNELS.menu, 'menu')

    // 指针在宠物身上 → 整窗不穿透
    fake.handlers.get('plugin:mir-pet:pointer')(true)
    assert.equal(petWin.ignoreCalls.at(-1)[0], false, '指针在宠物上 → setIgnoreMouseEvents(false)')
    petWin.ignoreCalls.length = 0

    // 右键 → 弹菜单
    fake.handlers.get('plugin:mir-pet:menu')()
    const popup = state.popups.at(-1)
    assert.ok(popup, '右键 IPC 必须调用 Menu.popup')
    assert.equal(popup.opts.window, petWin, 'popup 必须显式传 window: 宠物窗口')
    assert.equal(typeof popup.opts.callback, 'function', 'popup 必须带 callback 复位 menuOpen')
    assert.equal(getPetRuntime().menuOpen, true)
    assert.equal(petWin.ignoreCalls.at(-1)[0], false, '菜单打开时立刻重算穿透 = 不穿透')

    // 400ms 兜底轮询跑一拍：菜单期间不得打开穿透
    petWin.ignoreCalls.length = 0
    await new Promise((r) => setTimeout(r, POINTER_POLL_WAIT_MS))
    assert.ok(
      petWin.ignoreCalls.every((args) => args[0] === false),
      `菜单打开期间 pollPointer 不得打开穿透：${JSON.stringify(petWin.ignoreCalls)}`
    )

    // 指针已离开宠物（现实里就是移到菜单项上）→ 菜单还开着，仍不穿透
    fake.handlers.get('plugin:mir-pet:pointer')(false)
    assert.equal(petWin.ignoreCalls.at(-1)[0], false, 'menuOpen 期间即便 pointer=false 也不穿透')

    // 菜单关闭 → 复位 menuOpen 并恢复穿透（forward 让页面继续收 mousemove 做命中检测）
    popup.opts.callback()
    assert.equal(getPetRuntime().menuOpen, false)
    const last = petWin.ignoreCalls.at(-1)
    assert.equal(last[0], true, '菜单关闭后恢复穿透')
    assert.equal(last[1] && last[1].forward, true, '恢复穿透时保留 forward:true')
  } finally {
    deactivate()
  }
})

test('退出宠物 = 本次会话退出：不落盘 enabled=false，重新 activate 能重建窗口', async () => {
  const { activate, deactivate, getPetRuntime } = await import('../src/main.js')
  const { electron, state } = createFakeElectron()
  const fake = createFakeCtx()
  await activate(fake.ctx, { electron, pluginDir: ROOT })
  let killed = false
  try {
    assert.equal(getPetRuntime().hasWindow, true)
    // 右键菜单点「退出宠物」
    fake.handlers.get('plugin:mir-pet:menu')()
    const popup = state.popups.at(-1)
    assert.ok(popup, '右键 IPC 必须调用 Menu.popup')
    const quit = popup.template.find((i) => i.id === 'quit')
    assert.ok(quit, '菜单里应有「退出宠物」')
    assert.equal(quit.label, '退出宠物')
    quit.click()
    popup.opts.callback()
    killed = true
    assert.equal(getPetRuntime().hasWindow, false, '退出宠物销毁窗口')
    assert.equal(getPetRuntime().enabled, false, '本次会话内不再复活')
    assert.equal(fake.store.get('plugin:mir-pet:enabled'), undefined, '不得落盘 enabled=false')
  } finally {
    if (!killed) deactivate()
  }
  // 退出后即使再收到输入框上报 / 窗口事件也不得复活（会话内）
  const windowsBefore = state.createdWindows.length
  fake.handlers.get('plugin:mir-pet:composer-rect')({ visible: true, x: 0, y: 0, width: 800, height: 60, vw: 1200, vh: 800 })
  assert.equal(state.createdWindows.length, windowsBefore, '会话内退出后不得被 composer-rect 复活')
  deactivate()

  // 重新 activate（插件重载 / MIR 下次启动）→ 宠物回来
  const fake2 = createFakeCtx()
  await activate(fake2.ctx, { electron, pluginDir: ROOT })
  try {
    assert.equal(getPetRuntime().hasWindow, true, '重新 activate 必须重建宠物窗口')
    assert.equal(fake2.store.get('plugin:mir-pet:enabled'), undefined, '正常路径不会写 enabled')
  } finally {
    deactivate()
  }

  // 老版本遗留的 enabled=false：忽略 + 一次性清理成 true（升级后能看到宠物）
  const fake3 = createFakeCtx()
  fake3.store.set('plugin:mir-pet:enabled', false)
  await activate(fake3.ctx, { electron, pluginDir: ROOT })
  try {
    assert.equal(getPetRuntime().hasWindow, true, '必须忽略历史遗留的 enabled=false')
    assert.equal(fake3.store.get('plugin:mir-pet:enabled'), true, '历史 enabled=false 应被一次性清理为 true')
  } finally {
    deactivate()
  }
})

test('右键菜单打开期间：dock 的 blur / 输入框不可见都不得把宠物和菜单一起藏了', async () => {
  const { activate, deactivate, getPetRuntime } = await import('../src/main.js')
  const { electron, state } = createFakeElectron()
  const mainWin = new electron.BrowserWindow({ x: 100, y: 50, width: 1200, height: 800 })
  mainWin._contentBounds = { x: 100, y: 50, width: 1200, height: 800 }
  mainWin._visible = true
  const fake = createFakeCtx()
  await activate(fake.ctx, { electron, pluginDir: ROOT })
  try {
    const petWin = state.createdWindows.find((w) => w !== mainWin)
    assert.ok(petWin, '宠物窗口已创建')
    const rectHandler = fake.handlers.get('plugin:mir-pet:composer-rect')
    assert.ok(rectHandler)

    // 先开启 dock 并让宠物显示出来（此时菜单是关着的）
    fake.handlers.get('plugin:mir-pet:menu')()
    const firstPopup = state.popups.at(-1)
    firstPopup.template.find((i) => i.id === 'dock-composer').click()
    firstPopup.opts.callback()
    assert.equal(getPetRuntime().dock, true)
    rectHandler({ visible: true, x: 200, y: 600, width: 800, height: 60, vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 })
    assert.equal(petWin.isVisible(), true, 'dock 开启 + 输入框可见 → 宠物显示')

    // 打开右键菜单但**不调 callback**：模拟菜单还开着（menuOpen=true）
    fake.handlers.get('plugin:mir-pet:menu')()
    const popup = state.popups.at(-1)
    assert.equal(getPetRuntime().menuOpen, true)

    // 菜单还开着时主窗口失焦 → 120ms 去抖不得隐藏宠物
    mainWin._focused = false
    mainWin.emit('blur')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(petWin.isVisible(), true, 'menuOpen 期间 blur 不得隐藏宠物（否则菜单跟着窗口一起消失）')

    // 菜单还开着时输入框消失 → 也不得隐藏（evaluateDockVisibility 早退）
    rectHandler({ visible: false, x: 0, y: 0, width: 0, height: 0, vw: 1200, vh: 800, screenX: 100, screenY: 50, dpr: 1 })
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(petWin.isVisible(), true, 'menuOpen 期间输入框消失也不得隐藏宠物')

    // 菜单关闭 → 复位 menuOpen，重新走统一显隐判定（此时主窗口失焦 → 120ms 后隐藏）
    popup.opts.callback()
    assert.equal(getPetRuntime().menuOpen, false)
    await new Promise((r) => setTimeout(r, 180))
    assert.equal(petWin.isVisible(), false, '菜单关闭后按真实状态（失焦）隐藏')
  } finally {
    deactivate()
  }
})
