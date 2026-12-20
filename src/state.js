/**
 * MIR 桌宠状态机（纯函数，无 electron 依赖，可被 node:test 直接单测）。
 *
 * 数据来源（全部来自 MIR 主进程的只读广播 / 只读 invoke）：
 *   - acp:agent-monitor        → AgentMonitorEntry[]
 *   - acp:event                → AcpEvent
 *   - acp:unread               → 未读快照（本插件只保存，不影响状态判定）
 *   - acp:get-permissions      → AcpPermissionRequest[]（挂起权限请求）
 *   - assistant:tasks-updated  → AssistantTasksSnapshot
 *   - assistant:toast          → { text, level }
 *
 * 约束：本文件里的函数**不接受隐式当前时间**，一律由调用方传入 `now`，
 * 也不修改入参（返回新对象），因此单测完全可确定性地断言。
 */

/** 8 种宠物状态（判定优先级从高到低，见 STATE_PRIORITY）。 */
export const PET_STATE = {
  WAITING_PERMISSION: 'waiting_permission',
  ERROR: 'error',
  RETRYING: 'retrying',
  WORKING: 'working',
  THINKING: 'thinking',
  DONE: 'done',
  IDLE: 'idle',
  DROWSY: 'drowsy'
}

/** 严格优先级表：数组下标越小优先级越高。 */
export const STATE_PRIORITY = [
  PET_STATE.WAITING_PERMISSION,
  PET_STATE.ERROR,
  PET_STATE.RETRYING,
  PET_STATE.WORKING,
  PET_STATE.THINKING,
  PET_STATE.DONE,
  PET_STATE.IDLE,
  PET_STATE.DROWSY
]

/** 状态中文标签（气泡兜底文案 / 无障碍 title）。 */
export const STATE_LABEL = {
  [PET_STATE.WAITING_PERMISSION]: '等待批准',
  [PET_STATE.ERROR]: '出错了',
  [PET_STATE.RETRYING]: '重试中',
  [PET_STATE.WORKING]: '干活中',
  [PET_STATE.THINKING]: '思考中',
  [PET_STATE.DONE]: '完成',
  [PET_STATE.IDLE]: '待机',
  [PET_STATE.DROWSY]: '打盹'
}

/** 完成庆祝持续时间（spec: 3~5 秒）。 */
export const DONE_HOLD_MS = 4000
/** toast 气泡自动展示时长。 */
export const TOAST_HOLD_MS = 4000
/** 空闲超过 10 分钟 → 打盹。 */
export const DROWSY_AFTER_MS = 10 * 60 * 1000
/** 气泡最多显示多少个字（任务 goal 取前 40 字）。 */
export const BUBBLE_MAX_CHARS = 40

const EMPTY_OUTBOX = { pending: 0, failed: 0, delivered: 0, total: 0 }

/** 把任意输入压成单行并按字数截断（用于气泡文案）。 */
export function truncate(text, max = BUBBLE_MAX_CHARS) {
  const s = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  if (!s) return ''
  if (s.length <= max) return s
  return `${s.slice(0, max)}…`
}

/** 初始模型。`now` 会作为「最近一次活动时间」的初始值，避免刚启动就被判成打盹。 */
export function createModel(now = 0) {
  return {
    createdAt: now,
    permissions: [],
    monitor: [],
    tasks: [],
    outbox: { ...EMPTY_OUTBOX },
    /** taskId → status，用于识别 working → done 的跳变 */
    taskStatusById: {},
    lastActivityAt: now,
    /** 完成庆祝的截止时间（0 表示没有） */
    doneUntil: 0,
    doneText: '',
    /**
     * outbox 历史失败基线（null = 还没收到过快照）。
     * MIR 的 outbox.summary().failed 统计的是**有史以来**所有 failed 条目（prune 只清 delivered），
     * 恒 > 0；所以首次快照只把它记成基线，只有「比基线更多」的新失败才算 error。
     */
    outboxFailedBaseline: null,
    /** 新增发件失败后的短时 error 截止时间（0 = 没有） */
    outboxErrorUntil: 0,
    toast: null,
    unread: null
  }
}

function toNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function asArray(value) {
  return Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []
}

function bumpActivity(model, ...stamps) {
  let latest = toNumber(model.lastActivityAt, 0)
  for (const stamp of stamps) {
    const n = toNumber(stamp, 0)
    if (n > latest) latest = n
  }
  return latest
}

/** 最近一次活动时间（monitor 的 lastActivityAt 与模型自身记录取最大）。 */
export function latestActivityAt(model) {
  const m = model || createModel(0)
  return bumpActivity(m, ...asArray(m.monitor).map((entry) => entry.lastActivityAt))
}

/** 应用 acp:agent-monitor 全量快照。 */
export function applyMonitor(model, entries) {
  const list = asArray(entries)
  return {
    ...model,
    monitor: list,
    lastActivityAt: bumpActivity(model, ...list.map((entry) => entry.lastActivityAt))
  }
}

/** 应用挂起权限请求全量快照（acp:get-permissions / permission-request 增量）。 */
export function applyPermissions(model, permissions) {
  const list = asArray(permissions)
  const seen = new Set()
  const deduped = []
  for (const item of list) {
    const id = typeof item.requestId === 'string' ? item.requestId : ''
    if (id) {
      if (seen.has(id)) continue
      seen.add(id)
    }
    deduped.push(item)
  }
  return { ...model, permissions: deduped }
}

function normalizeOutbox(outbox) {
  if (!outbox || typeof outbox !== 'object') return { ...EMPTY_OUTBOX }
  return {
    pending: toNumber(outbox.pending, 0),
    failed: toNumber(outbox.failed, 0),
    delivered: toNumber(outbox.delivered, 0),
    total: toNumber(outbox.total, 0)
  }
}

/**
 * 应用 assistant:tasks-updated / assistant:tasks-list 全量快照。
 * 同时识别 `working → done` 的跳变并触发「完成」庆祝。
 */
export function applyTasks(model, snapshot, now = 0) {
  if (!snapshot || typeof snapshot !== 'object') return model
  const tasks = asArray(snapshot.tasks)
  const prevStatus = model.taskStatusById || {}
  const nextStatus = {}
  let completedText = ''
  let latestTouch = 0

  for (const task of tasks) {
    const id = typeof task.taskId === 'string' ? task.taskId : typeof task.id === 'string' ? task.id : ''
    if (!id) continue
    const status = typeof task.status === 'string' ? task.status : 'open'
    if (prevStatus[id] === 'working' && status === 'done' && !completedText) {
      completedText = truncate(task.goal, BUBBLE_MAX_CHARS) || '任务完成'
    }
    nextStatus[id] = status
    const stamp = toNumber(task.updatedAt, 0)
    if (stamp > latestTouch) latestTouch = stamp
  }

  const nextOutbox = normalizeOutbox(snapshot.outbox)
  const baseline =
    model.outboxFailedBaseline == null ? nextOutbox.failed : model.outboxFailedBaseline
  const hasNewFailure = nextOutbox.failed > baseline

  return {
    ...model,
    tasks,
    taskStatusById: nextStatus,
    outbox: nextOutbox,
    outboxFailedBaseline: hasNewFailure ? nextOutbox.failed : baseline,
    outboxErrorUntil: hasNewFailure ? now + DONE_HOLD_MS : toNumber(model.outboxErrorUntil, 0),
    lastActivityAt: bumpActivity(model, latestTouch),
    doneUntil: completedText ? now + DONE_HOLD_MS : model.doneUntil,
    doneText: completedText || model.doneText
  }
}

/** 首帧快照（三个只读 invoke 的结果合并进模型）。 */
export function applySnapshot(model, snapshot, now = 0) {
  if (!snapshot || typeof snapshot !== 'object') return model
  let next = model
  if (Array.isArray(snapshot.monitor)) next = applyMonitor(next, snapshot.monitor)
  if (Array.isArray(snapshot.permissions)) next = applyPermissions(next, snapshot.permissions)
  if (snapshot.tasks && typeof snapshot.tasks === 'object') next = applyTasks(next, snapshot.tasks, now)
  if (Array.isArray(snapshot.unread)) next = applyUnread(next, snapshot.unread)
  return next
}

/** 应用 acp:unread 快照（只保存，不参与状态优先级判定）。 */
export function applyUnread(model, snapshot) {
  return { ...model, unread: snapshot ?? null }
}

/** 应用 assistant:toast。 */
export function applyToast(model, payload, now = 0) {
  const text = truncate(payload && typeof payload.text === 'string' ? payload.text : '', 60)
  if (!text) return model
  return {
    ...model,
    toast: {
      text,
      level: payload && typeof payload.level === 'string' ? payload.level : 'info',
      at: now
    },
    lastActivityAt: bumpActivity(model, now)
  }
}

/**
 * 应用 acp:event 增量事件。
 * 只处理与宠物状态相关的分支，未识别的事件原样返回（不产生新对象）。
 */
export function applyEvent(model, event, now = 0) {
  if (!event || typeof event !== 'object') return model
  switch (event.type) {
    case 'permission-request': {
      const request = event.request
      if (!request || typeof request !== 'object') return model
      const id = typeof request.requestId === 'string' ? request.requestId : ''
      const exists = id && asArray(model.permissions).some((item) => item.requestId === id)
      return {
        ...model,
        permissions: exists ? model.permissions : [...asArray(model.permissions), request],
        lastActivityAt: bumpActivity(model, now)
      }
    }
    case 'permission-resolved': {
      const id = typeof event.requestId === 'string' ? event.requestId : ''
      if (!id) return model
      return {
        ...model,
        permissions: asArray(model.permissions).filter((item) => item.requestId !== id),
        lastActivityAt: bumpActivity(model, now)
      }
    }
    case 'prompt-start':
      // 新的一轮开始：清掉上一轮的完成庆祝
      return { ...model, doneUntil: 0, lastActivityAt: bumpActivity(model, now) }
    case 'prompt-end':
      return {
        ...model,
        doneUntil: now + DONE_HOLD_MS,
        doneText: truncate(event.desktopPromptPreview, BUBBLE_MAX_CHARS) || model.doneText,
        lastActivityAt: bumpActivity(model, now)
      }
    case 'agent-status':
    case 'session-created':
    case 'session-updated':
    case 'session-removed':
    case 'session-update':
      return { ...model, lastActivityAt: bumpActivity(model, now) }
    default:
      return model
  }
}

function isAttentionTask(task) {
  return task && task.status === 'blocked' && (task.waitingOn === 'user' || task.attention != null)
}

function freshToastText(model, now) {
  const toast = model.toast
  if (!toast || typeof toast.text !== 'string' || !toast.text) return ''
  const at = toNumber(toast.at, 0)
  if (now - at >= TOAST_HOLD_MS) return ''
  return toast.text
}

/**
 * 状态判定 + 气泡文案（纯函数）。
 * 优先级严格按 STATE_PRIORITY：waiting_permission → error → retrying →
 * working → thinking → done → idle → drowsy。
 */
export function derivePetState(model, now = 0) {
  const m = model || createModel(now)
  const monitors = asArray(m.monitor)
  const tasks = asArray(m.tasks)
  const permissions = asArray(m.permissions)
  const outbox = normalizeOutbox(m.outbox)
  const toastText = freshToastText(m, now)

  const build = (key, detail = '', extra = {}) => {
    const cleanDetail = truncate(detail, BUBBLE_MAX_CHARS)
    return {
      key,
      label: STATE_LABEL[key] || key,
      detail: cleanDetail,
      /** 气泡文案：新鲜 toast 优先，其次状态细节，最后退回状态标签 */
      bubble: toastText || cleanDetail || STATE_LABEL[key] || '',
      toast: toastText,
      now,
      ...extra
    }
  }

  // 1) 等待批准
  const attentionTask = tasks.find((task) => isAttentionTask(task))
  const permissionMonitor = monitors.find((entry) => entry.runState === 'waiting_permission')
  if (permissions.length > 0 || permissionMonitor || attentionTask) {
    const firstPermission = permissions[0]
    const detail =
      (attentionTask &&
        (attentionTask.attention?.question || attentionTask.blockedReason || attentionTask.goal)) ||
      (firstPermission &&
        (firstPermission.toolCall?.title || firstPermission.toolCall?.toolCallId)) ||
      (permissionMonitor && (permissionMonitor.title || permissionMonitor.currentTool)) ||
      ''
    return build(PET_STATE.WAITING_PERMISSION, detail, { pendingPermissions: permissions.length })
  }

  // 2) 出错（outbox 只在「相对基线新增失败」的短时窗口内算 error）
  const outboxError = toNumber(m.outboxErrorUntil, 0) > now
  const errorMonitor = monitors.find((entry) => entry.runState === 'error')
  const failedTask = tasks.find((task) => task.status === 'failed')
  if (errorMonitor || failedTask || outboxError) {
    const detail =
      (failedTask && (failedTask.failure?.message || failedTask.goal)) ||
      (errorMonitor && (errorMonitor.error || errorMonitor.title)) ||
      (outboxError ? `发件失败 ${outbox.failed}` : '')
    return build(PET_STATE.ERROR, detail, { failedOutbox: outboxError ? outbox.failed : 0 })
  }

  // 3) 重试中
  const retryMonitor = monitors.find((entry) => entry.runState === 'retrying')
  if (retryMonitor) {
    const info = retryMonitor.retryInfo || {}
    const attempt = toNumber(info.attempt, 0)
    const maxAttempts = toNumber(info.maxAttempts, 0)
    const progress = attempt > 0 ? `${attempt}/${maxAttempts || '?'}` : ''
    const detail =
      (retryMonitor.title && `${retryMonitor.title} ${progress}`.trim()) ||
      (progress && `重试 ${progress}`) ||
      info.lastError ||
      ''
    return build(PET_STATE.RETRYING, detail, { attempt, maxAttempts })
  }

  // 4) 干活中
  const workingTask = tasks.find((task) => task.status === 'working')
  const workerEntry = monitors.find((entry) => entry.role === 'worker' && entry.runState === 'running')
  if (workingTask || workerEntry) {
    const detail =
      (workingTask && (workingTask.goal || workingTask.stage)) ||
      (workerEntry && (workerEntry.title || workerEntry.currentTool || workerEntry.agentName)) ||
      ''
    return build(PET_STATE.WORKING, detail, {
      currentTool: workerEntry?.currentTool || workingTask?.stage || ''
    })
  }

  // 5) 思考中
  const mainEntry = monitors.find(
    (entry) => entry.role === 'assistant-main' && entry.runState === 'running'
  )
  if (mainEntry) {
    return build(
      PET_STATE.THINKING,
      mainEntry.title || mainEntry.currentTool || '',
      { currentTool: mainEntry.currentTool || '' }
    )
  }

  // 6) 完成（短时庆祝，随后自动回落）
  if (toNumber(m.doneUntil, 0) > now) {
    return build(PET_STATE.DONE, m.doneText || '', { doneUntil: m.doneUntil, doneText: m.doneText })
  }

  // 7) / 8) 空闲 / 打盹
  const lastActivity = latestActivityAt(m)
  if (now - lastActivity > DROWSY_AFTER_MS) {
    return build(PET_STATE.DROWSY, '')
  }
  return build(PET_STATE.IDLE, '')
}

/** 状态在优先级表里的位置（0 = 最高优先级），测试与调试用。 */
export function statePriority(key) {
  const index = STATE_PRIORITY.indexOf(key)
  return index === -1 ? STATE_PRIORITY.length : index
}
