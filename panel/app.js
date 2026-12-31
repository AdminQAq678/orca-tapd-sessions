const AGENTS = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'antigravity', label: 'Antigravity' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'gemini', label: 'Gemini CLI' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'none', label: '仅创建工作区（暂不启动 Agent）' }
]

const STATE_LABELS = {
  working: '运行中',
  blocked: '待处理',
  waiting: '等待回复',
  active: '活跃',
  done: '已完成',
  idle: '工作区',
  history: '历史会话'
}

const state = {
  bootstrapped: false,
  status: null,
  focusedWorkspace: null,
  focusedStory: null,
  projects: [],
  workspaces: [],
  sessions: [],
  stories: [],
  statusMap: {},
  terminalStatusKeys: [],
  effectiveOwner: '',
  cardsByStory: {},
  linkedStories: [],
  order: { storyOrder: [], cardOrderByStory: {} },
  storySort: 'release-asc', // 'release-asc' | 'release-desc' | 'modified-desc' | 'created-desc'
  summary: { runningCount: 0, totalLinkedCards: 0 },

  activeTab: 'my-todo', // 'my-todo' | 'stories' | 'cards'
  cardFilter: 'all', // 'all' | 'active' | 'history'
  storyFilterOnlyLinked: false,
  searchQuery: '',
  ownerQuery: '',
  statusFilter: 'all',
  selectedStoryKey: null,

  loadingStories: false,
  error: null,
  toastText: null,
  modal: null // null | { kind: 'connect' } | { kind: 'create', story } | { kind: 'bind', story }
}

let searchDebounce = null
let toastTimer = null
let isImeComposing = false
let deferredRenderAfterComposition = false

function getStoryStatusTone(status, statusLabel) {
  const key = String(status || '').toLowerCase()
  const label = String(statusLabel || '').toLowerCase()
  const text = `${key} ${label}`

  if (/rejected|拒绝|终止|取消|cancel|workflow_end/.test(text)) return 'rejected'
  if (/挂起|暂停|suspend|pause|closed|关闭/.test(text)) return 'paused'
  if (/验收通过|已实现|已完成|resolved|done|completed/.test(text)) return 'done'
  if (/发布|上线|release|deploy/.test(text)) return 'release'
  if (/验收|体验|uat|accept/.test(text)) return 'accept'
  if (/测试|提测|qa|test/.test(text)) return 'test'
  if (/开发中|实现中|进行中|developing|in_progress|coding/.test(text)) return 'dev'
  if (/评审通过|预审通过|已确认|approved|ready/.test(text)) return 'approved'
  if (/待评审|评审中|review|待确认/.test(text)) return 'review'
  if (/规划|排期|新建|待办|planning|new|backlog|todo/.test(text)) return 'plan'
  return 'paused'
}

function renderStoryStatusPill(story, { interactive = false } = {}) {
  const label = story?.statusLabel || story?.status || '未知状态'
  const tone = getStoryStatusTone(story?.status, label)
  if (interactive && story?.key) {
    return `<button type="button" class="status-pill status-pill-btn status-tone-${tone}" data-transition-story="${esc(story.key)}" title="点击流转状态"><span class="status-pill-dot"></span>${esc(label)}<span class="status-caret">▾</span></button>`
  }
  return `<span class="status-pill status-tone-${tone}"><span class="status-pill-dot"></span>${esc(label)}</span>`
}

function parseDateValue(dateStr) {
  if (!dateStr) return null
  const normalized = String(dateStr).trim().replace(' ', 'T')
  const ms = Date.parse(normalized.length === 10 ? `${normalized}T00:00:00` : normalized)
  return Number.isFinite(ms) ? ms : null
}

function renderReleaseChip(story) {
  const dateStr = story?.releaseDate || story?.plannedReleaseDate || story?.due
  if (!dateStr) return ''
  const labelPrefix = story?.releaseDateSource === 'planned' ? '发布' : '预计'
  const ms = parseDateValue(dateStr)
  let urgencyClass = ''
  if (ms !== null) {
    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)
    const diffDays = Math.floor((ms - todayStart.getTime()) / 86_400_000)
    if (diffDays < 0) urgencyClass = 'is-overdue'
    else if (diffDays <= 3) urgencyClass = 'is-soon'
  }
  const tip = story?.plannedReleaseDate
    ? `计划发布时间：${story.plannedReleaseDate}`
    : `预计结束时间：${story.due}`
  return `<span class="release-chip ${urgencyClass}" title="${esc(tip)}">📅 ${labelPrefix} ${esc(dateStr.slice(0, 10))}</span>`
}

function sortStories(stories, sortMode) {
  const copy = [...stories]
  if (sortMode === 'release-asc' || sortMode === 'release-desc') {
    const dir = sortMode === 'release-asc' ? 1 : -1
    return copy.sort((a, b) => {
      const ta = parseDateValue(a.releaseDate)
      const tb = parseDateValue(b.releaseDate)
      if (ta === null && tb === null) {
        return String(b.modified || '').localeCompare(String(a.modified || ''))
      }
      if (ta === null) return 1
      if (tb === null) return -1
      if (ta !== tb) return (ta - tb) * dir
      return String(b.modified || '').localeCompare(String(a.modified || ''))
    })
  }
  if (sortMode === 'created-desc') {
    return copy.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')))
  }
  return copy.sort((a, b) => String(b.modified || '').localeCompare(String(a.modified || '')))
}

function reorderArray(list, draggedId, targetId) {
  const from = list.indexOf(draggedId)
  const to = list.indexOf(targetId)
  if (from === -1 || to === -1 || from === to) return list
  const next = [...list]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatTokens(n) {
  if (!n || n <= 0) return ''
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M tokens`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k tokens`
  return `${n} tokens`
}

function formatRelativeTime(ts) {
  if (!ts || ts <= 0) return ''
  const diff = Math.max(0, Date.now() - ts)
  const mins = Math.floor(diff / 60_000)
  if (mins < 1) return '刚刚'
  if (mins < 60) return `${mins} 分钟前`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.floor(hours / 24)
  return `${days} 天前`
}

function showToast(text) {
  state.toastText = text
  render()
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    state.toastText = null
    render()
  }, 2400)
}

async function req(name, input) {
  if (input === undefined) {
    return window.orca.plugin.request(name)
  }
  const cleanInput = JSON.parse(JSON.stringify(input))
  return window.orca.plugin.request(name, cleanInput)
}

function getSelectedStory() {
  if (!state.selectedStoryKey) return null
  return (
    state.stories.find((s) => s.key === state.selectedStoryKey) ||
    state.linkedStories.find((s) => s.key === state.selectedStoryKey) ||
    (state.focusedStory?.key === state.selectedStoryKey ? state.focusedStory : null)
  )
}

async function refreshBootstrap({ reloadStories = false } = {}) {
  try {
    const data = await req('state.bootstrap')
    state.bootstrapped = true
    state.status = data.status
    state.effectiveOwner = data.status?.effectiveOwner || state.effectiveOwner
    state.focusedWorkspace = data.focusedWorkspace
    state.focusedStory = data.focusedStory
    state.projects = data.projects || []
    state.workspaces = data.workspaces || []
    state.sessions = data.sessions || []
    state.cardsByStory = data.cardsByStory || {}
    state.linkedStories = data.linkedStories || []
    if (data.order) state.order = data.order
    if (data.prefs?.storySort) state.storySort = data.prefs.storySort
    state.summary = data.summary || { runningCount: 0, totalLinkedCards: 0 }
    render()
    if (reloadStories && state.status?.connected) {
      await fetchStories()
    }
  } catch (err) {
    state.bootstrapped = true
    state.error = err?.message || '初始化插件失败。'
    render()
  }
}

async function fetchStories() {
  if (!state.status?.connected) return
  state.loadingStories = true
  state.error = null
  render()
  try {
    const scope = state.activeTab === 'my-todo' ? 'my-todo' : 'all'
    const res = await req('tapd.listStories', {
      workspaceId: state.status.activeWorkspaceId,
      scope,
      query: state.searchQuery.trim() || undefined,
      owner: scope === 'all' ? state.ownerQuery.trim() || undefined : undefined,
      status: state.statusFilter !== 'all' ? state.statusFilter : undefined,
      limit: 50
    })
    state.stories = res.stories || []
    state.statusMap = res.statusMap || {}
    state.terminalStatusKeys = res.terminalStatusKeys || []
    state.effectiveOwner = res.effectiveOwner || state.effectiveOwner
    state.cardsByStory = res.cardsByStory || state.cardsByStory
    if (res.order) state.order = res.order
    state.focusedStory = res.focusedStory ?? state.focusedStory
    state.summary = res.summary || state.summary
  } catch (err) {
    state.error = err?.message || '加载 TAPD 需求失败。'
  } finally {
    state.loadingStories = false
    render()
  }
}

function renderSessionCard(card, { showStoryChip = false } = {}) {
  const stateLabel = card.workspaceMissing ? '工作区已移除' : STATE_LABELS[card.liveState] || '会话'
  const agentLabel = card.agent ? card.agent : 'Workspace'
  const primaryActionLabel = card.workspaceMissing
    ? '工作区不存在'
    : card.terminalId
      ? '聚焦会话'
      : card.canResume
        ? '恢复会话'
        : '打开工作区'
  const primaryActionResume = !card.workspaceMissing && !card.terminalId && card.canResume
  const relTime = formatRelativeTime(card.updatedAt)
  const tokStr = formatTokens(card.totalTokens)

  return `
    <div
      class="session-card state-${esc(card.liveState)} ${card.workspaceMissing ? 'is-missing' : ''}"
      draggable="true"
      data-drag-card="${esc(card.cardId)}"
      data-drag-story="${esc(card.storyKey)}"
    >
      <div class="session-card-head">
        <div class="session-card-badges">
          <span class="drag-grip" title="拖动调整卡片顺序">⋮⋮</span>
          <span class="session-card-state">
            <span class="state-dot ${card.workspaceMissing ? 'missing' : esc(card.liveState)}"></span>
            ${esc(stateLabel)}
          </span>
          <span class="agent-badge">${esc(agentLabel)}</span>
          ${card.autoMatched ? '<span class="auto-tag" title="由分支名/名称中的需求编号自动匹配">自动识别</span>' : ''}
        </div>
        ${showStoryChip && card.story ? `<button class="id-chip" data-open-story="${esc(card.storyKey)}" title="${esc(card.story.name)}">${esc(card.story.shortId)}</button>` : ''}
      </div>

      <div class="session-card-title" title="${esc(card.title)}">${esc(card.title)}</div>

      <div class="session-card-meta">
        ${card.projectName ? `<span>📁 ${esc(card.projectName)}</span>` : ''}
        ${card.branch ? `<span class="branch-pill" title="${esc(card.branch)}">⎇ ${esc(card.branch)}</span>` : ''}
        ${card.workspaceMissing ? '<span class="missing-tag">对应工作区已删除或未托管在当前 Orca</span>' : ''}
      </div>

      ${
        card.messageCount > 0 || tokStr || relTime
          ? `<div class="session-card-stats">
              ${card.messageCount > 0 ? `<span>💬 ${card.messageCount} 条消息</span>` : ''}
              ${tokStr ? `<span>⚡ ${esc(tokStr)}</span>` : ''}
              ${relTime ? `<span>🕒 ${esc(relTime)}</span>` : ''}
            </div>`
          : ''
      }

      <div class="session-card-actions">
        <div class="session-card-actions-left">
          <button
            class="btn ${card.workspaceMissing ? '' : 'btn-primary'} btn-xs"
            data-open-card="${esc(card.cardId)}"
            data-story-key="${esc(card.storyKey)}"
            data-resume="${primaryActionResume ? '1' : '0'}"
            ${card.workspaceMissing ? 'disabled title="该会话没有可用的 Orca 工作区，可直接点击右侧取消关联"' : ''}
          >${esc(primaryActionLabel)}</button>
          ${
            primaryActionResume && card.workspaceId && !card.workspaceMissing
              ? `<button
                  class="btn btn-xs"
                  data-open-card="${esc(card.cardId)}"
                  data-story-key="${esc(card.storyKey)}"
                  data-resume="0"
                >仅打开工作区</button>`
              : ''
          }
        </div>
        <button
          class="btn btn-danger-ghost btn-xs"
          data-unbind-card="${esc(card.cardId)}"
          data-story-key="${esc(card.storyKey)}"
          data-workspace-id="${esc(card.workspaceId || '')}"
          data-session-id="${esc(card.sessionId || '')}"
          data-auto-matched="${card.autoMatched ? '1' : '0'}"
        >取消关联</button>
      </div>
    </div>
  `
}

function renderTopBar() {
  const connected = Boolean(state.status?.connected)
  const workspaces = state.status?.workspaces || []
  const activeWsId = state.status?.activeWorkspaceId

  return `
    <div class="topbar">
      <div class="topbar-left">
        <span class="brand-badge">TAPD 需求会话</span>
        ${
          connected && workspaces.length > 1
            ? `<select class="select" id="tapd-ws-select">
                ${workspaces
                  .map(
                    (ws) =>
                      `<option value="${esc(ws.workspaceId)}" ${ws.workspaceId === activeWsId ? 'selected' : ''}>${esc(ws.name)} (#${esc(ws.workspaceId)})</option>`
                  )
                  .join('')}
              </select>`
            : connected && workspaces[0]
              ? `<span class="status-pill">${esc(workspaces[0].name)}</span>`
              : ''
        }
      </div>
      <div class="topbar-actions">
        <button class="btn btn-ghost btn-icon" id="btn-refresh" title="刷新">↻</button>
        <button class="btn btn-ghost btn-icon" id="btn-connect" title="配置 TAPD 项目连接">⚙</button>
      </div>
    </div>
  `
}

function renderFocusedBanner() {
  if (!state.focusedStory) return ''
  return `
    <div class="focused-banner">
      <div class="focused-banner-info">
        <span class="id-chip">${esc(state.focusedStory.shortId)}</span>
        ${state.focusedStory.statusLabel ? renderStoryStatusPill(state.focusedStory, { interactive: true }) : ''}
        <span class="focused-banner-title" title="${esc(state.focusedStory.name)}">
          ${esc(state.focusedStory.name)}
        </span>
      </div>
      <button class="btn btn-xs" data-open-story="${esc(state.focusedStory.key)}">查看详情</button>
    </div>
  `
}

function renderTabs() {
  const showStoryCount = state.activeTab === 'my-todo' || state.activeTab === 'stories'
  return `
    <div class="tabs-bar">
      <button class="tab-btn ${state.activeTab === 'my-todo' ? 'active' : ''}" data-tab="my-todo">
        我的待办
        ${state.activeTab === 'my-todo' ? `<span class="tab-count">${state.stories.length}</span>` : ''}
      </button>
      <button class="tab-btn ${state.activeTab === 'stories' ? 'active' : ''}" data-tab="stories">
        全部需求
        ${showStoryCount && state.activeTab === 'stories' ? `<span class="tab-count">${state.stories.length}</span>` : ''}
      </button>
      <button class="tab-btn ${state.activeTab === 'cards' ? 'active' : ''}" data-tab="cards">
        关联会话卡片
        <span class="tab-count">${state.summary.totalLinkedCards}</span>
      </button>
    </div>
  `
}

function renderStoryListView() {
  const connected = Boolean(state.status?.connected)
  if (!connected) {
    return `
      <div class="scroll-body">
        <div class="empty-box">
          <div class="empty-title">连接 TAPD 需求管理</div>
          <div class="empty-desc">
            配置项目 Workspace ID 与 Bearer Token（支持自动读取本地 TAPD_TOKEN），即可在 Orca 内浏览需求并以卡片形式管理关联会话。
          </div>
          <button class="btn btn-primary" id="btn-empty-connect">立即连接 TAPD</button>
        </div>
      </div>
    `
  }

  const isMyTodo = state.activeTab === 'my-todo'
  const terminalSet = new Set(state.terminalStatusKeys || [])
  const statusEntries = Object.entries(state.statusMap || {}).filter(
    ([k]) => !isMyTodo || !terminalSet.has(k)
  )
  const filteredStories = sortStories(
    state.storyFilterOnlyLinked
      ? state.stories.filter((s) => (state.cardsByStory[s.key] || []).length > 0)
      : state.stories,
    state.storySort
  )

  return `
    <div class="filter-bar">
      ${
        isMyTodo
          ? `<span class="status-pill" title="已自动过滤当前账号负责的非终态待办需求">👤 ${esc(state.effectiveOwner || '未识别账号')} · 未完成</span>`
          : ''
      }
      <input
        class="input search-input"
        id="story-search"
        type="search"
        placeholder="搜索标题或 ID（如 ID1058501）"
        value="${esc(state.searchQuery)}"
      />
      ${
        !isMyTodo
          ? `<input
              class="input"
              id="story-owner"
              style="width: 92px"
              placeholder="负责人"
              value="${esc(state.ownerQuery)}"
            />`
          : ''
      }
      ${
        statusEntries.length > 0
          ? `<select class="select" id="story-status">
              <option value="all">${isMyTodo ? '全部待办状态' : '全部状态'}</option>
              ${statusEntries
                .map(
                  ([k, label]) =>
                    `<option value="${esc(k)}" ${state.statusFilter === k ? 'selected' : ''}>${esc(label)}</option>`
                )
                .join('')}
            </select>`
          : ''
      }
      <select class="select" id="story-sort" title="需求排序方式">
        <option value="release-asc" ${state.storySort === 'release-asc' ? 'selected' : ''}>发布时间 · 临近优先</option>
        <option value="release-desc" ${state.storySort === 'release-desc' ? 'selected' : ''}>发布时间 · 最晚优先</option>
        <option value="modified-desc" ${state.storySort === 'modified-desc' ? 'selected' : ''}>最近更新</option>
        <option value="created-desc" ${state.storySort === 'created-desc' ? 'selected' : ''}>创建时间</option>
      </select>
      <button
        class="btn btn-xs ${state.storyFilterOnlyLinked ? 'btn-primary' : ''}"
        id="btn-toggle-linked"
        title="仅显示已关联会话的需求"
      >仅已关联</button>
    </div>

    ${state.error ? `<div class="error-banner">${esc(state.error)}</div>` : ''}

    <div class="scroll-body">
      ${
        state.loadingStories && state.stories.length === 0
          ? '<div class="empty-box"><div class="empty-desc">正在加载 TAPD 需求...</div></div>'
          : filteredStories.length === 0
            ? `<div class="empty-box">
                <div class="empty-title">暂无匹配需求</div>
                <div class="empty-desc">${
                  state.storyFilterOnlyLinked
                    ? '当前筛选条件下还没有已关联会话的需求。'
                    : '尝试调整搜索词或筛选条件。'
                }</div>
              </div>`
            : `<div class="story-list">
                ${filteredStories
                  .map((story) => {
                    const cards = state.cardsByStory[story.key] || []
                    const tone = getStoryStatusTone(story.status, story.statusLabel)
                    return `
                      <div class="story-card status-tone-${tone}">
                        <div class="story-card-top" data-open-story="${esc(story.key)}">
                          <div class="story-card-main">
                            <div class="story-card-meta-row">
                              <span class="id-chip">${esc(story.shortId)}</span>
                              ${renderStoryStatusPill(story, { interactive: true })}
                              ${renderReleaseChip(story)}
                              ${cards.length > 0 ? `<span class="status-pill">🗂 ${cards.length} 会话</span>` : ''}
                            </div>
                            <div class="story-card-title">${esc(story.name)}</div>
                            <div class="story-card-sub">
                              <span>负责人：${esc(story.owner || '未指派')}</span>
                              ${story.modified ? `<span>更新：${esc(story.modified.slice(0, 16))}</span>` : ''}
                            </div>
                          </div>
                          <div class="story-card-actions">
                            <button class="btn btn-primary btn-xs" data-start-story="${esc(story.key)}" title="新建关联会话并派发 Agent">+ 会话</button>
                            <button class="btn btn-xs" data-bind-story="${esc(story.key)}" title="关联已有工作区或会话">关联</button>
                            <button class="btn btn-ghost btn-icon-xs" data-open-external="${esc(story.url)}" title="在 TAPD 打开">↗</button>
                          </div>
                        </div>

                        ${
                          cards.length > 0
                            ? `<div class="inline-session-strip">
                                ${cards
                                  .map(
                                    (card) => `
                                      <div
                                        class="mini-session-wrap ${card.workspaceMissing ? 'is-missing' : ''}"
                                        draggable="true"
                                        data-drag-card="${esc(card.cardId)}"
                                        data-drag-story="${esc(story.key)}"
                                      >
                                        <button
                                          class="mini-session-card"
                                          data-open-card="${esc(card.cardId)}"
                                          data-story-key="${esc(story.key)}"
                                          data-resume="${!card.workspaceMissing && !card.terminalId && card.canResume ? '1' : '0'}"
                                          ${card.workspaceMissing ? 'disabled title="对应工作区已移除，可点击右侧 × 取消关联"' : `title="${esc(card.title)}${card.branch ? ` (${card.branch})` : ''}"`}
                                        >
                                          <span class="state-dot ${card.workspaceMissing ? 'missing' : esc(card.liveState)}"></span>
                                          <span class="agent-badge">${esc(card.agent || 'WS')}</span>
                                          <span class="mini-session-title">${esc(card.title)}</span>
                                        </button>
                                        <button
                                          class="mini-session-unbind"
                                          data-unbind-card="${esc(card.cardId)}"
                                          data-story-key="${esc(story.key)}"
                                          data-workspace-id="${esc(card.workspaceId || '')}"
                                          data-session-id="${esc(card.sessionId || '')}"
                                          data-auto-matched="${card.autoMatched ? '1' : '0'}"
                                          title="取消关联"
                                        >×</button>
                                      </div>
                                    `
                                  )
                                  .join('')}
                              </div>`
                            : ''
                        }
                      </div>
                    `
                  })
                  .join('')}
              </div>`
      }
    </div>
  `
}

function renderCardsBoardView() {
  const storyOrder = Array.isArray(state.order?.storyOrder) ? state.order.storyOrder : []
  const storyOrderIndex = new Map(storyOrder.map((key, idx) => [key, idx]))

  const groups = Object.entries(state.cardsByStory)
    .map(([storyKey, cards]) => {
      const filteredCards = cards.filter((card) => {
        if (state.cardFilter === 'working') {
          return ['working', 'blocked', 'waiting'].includes(card.liveState)
        }
        if (state.cardFilter === 'done') {
          return ['done', 'active', 'idle'].includes(card.liveState)
        }
        return true
      })
      if (filteredCards.length === 0) return null
      const story =
        state.stories.find((s) => s.key === storyKey) ||
        state.linkedStories.find((s) => s.key === storyKey) ||
        filteredCards[0].story
      return { storyKey, story, cards: filteredCards }
    })
    .filter(Boolean)
    .sort((a, b) => {
      const idxA = storyOrderIndex.has(a.storyKey) ? storyOrderIndex.get(a.storyKey) : Number.POSITIVE_INFINITY
      const idxB = storyOrderIndex.has(b.storyKey) ? storyOrderIndex.get(b.storyKey) : Number.POSITIVE_INFINITY
      if (idxA !== idxB) return idxA - idxB
      return 0
    })

  return `
    <div class="filter-bar">
      <button class="btn btn-xs ${state.cardFilter === 'all' ? 'btn-primary' : ''}" data-card-filter="all">全部使用中</button>
      <button class="btn btn-xs ${state.cardFilter === 'working' ? 'btn-primary' : ''}" data-card-filter="working">执行中 / 待回复</button>
      <button class="btn btn-xs ${state.cardFilter === 'done' ? 'btn-primary' : ''}" data-card-filter="done">已就绪 / 空闲</button>
      <span class="field-hint" style="margin-left:auto;">支持拖动卡片或分组排序</span>
    </div>

    <div class="scroll-body">
      ${
        groups.length === 0
          ? `<div class="empty-box">
              <div class="empty-title">还没有关联会话卡片</div>
              <div class="empty-desc">
                在「我的待办」中点击任意需求的「+ 会话」或「关联」，或把分支命名为 feature/ID需求号，关联会话就会以卡片形式汇总在这里。
              </div>
              <button class="btn btn-primary btn-xs" data-tab="my-todo">前往我的待办</button>
            </div>`
          : groups
              .map(
                (group) => `
                  <div class="story-group" draggable="true" data-drag-group="${esc(group.storyKey)}">
                    <div class="story-group-header">
                      <div class="story-group-title-wrap" data-open-story="${esc(group.storyKey)}">
                        <span class="drag-grip" title="拖动调整需求分组顺序">⋮⋮</span>
                        <span class="id-chip">${esc(group.story.shortId)}</span>
                        <span class="story-group-title">${esc(group.story.name)}</span>
                        ${group.story.statusLabel ? renderStoryStatusPill(group.story, { interactive: true }) : ''}
                        ${renderReleaseChip(group.story)}
                      </div>
                      <div class="story-card-actions">
                        <button class="btn btn-xs" data-start-story="${esc(group.storyKey)}">+ 新建</button>
                        <button class="btn btn-ghost btn-icon-xs" data-open-external="${esc(group.story.url)}" title="在 TAPD 打开">↗</button>
                      </div>
                    </div>
                    <div class="session-cards-grid">
                      ${group.cards.map((card) => renderSessionCard(card)).join('')}
                    </div>
                  </div>
                `
              )
              .join('')
      }
    </div>
  `
}

function renderStoryDetailView(story) {
  const cards = state.cardsByStory[story.key] || []
  return `
    <div class="detail-header">
      <div class="topbar-left">
        <button class="btn btn-ghost btn-xs" id="btn-back-detail">← 返回</button>
        <span class="id-chip">${esc(story.shortId)}</span>
        ${story.statusLabel ? renderStoryStatusPill(story, { interactive: true }) : ''}
      </div>
      <div class="topbar-actions">
        <button class="btn btn-xs" data-transition-story="${esc(story.key)}">⇄ 流转状态</button>
        <button class="btn btn-xs" data-open-external="${esc(story.url)}">在 TAPD 打开 ↗</button>
        <button class="btn btn-primary btn-xs" data-start-story="${esc(story.key)}">+ 新建会话</button>
      </div>
    </div>

    <div class="scroll-body">
      <div class="detail-section">
        <div style="font-size: 15px; font-weight: 600; margin-bottom: 8px; line-height: 1.4;">
          ${esc(story.name)}
        </div>
        <div class="session-card-meta" style="margin-bottom: 8px;">
          <span>项目 #${esc(story.workspaceId)}</span>
          ${renderReleaseChip(story)}
          ${story.owner ? `<span>负责人：${esc(story.owner)}</span>` : ''}
          ${story.creator ? `<span>创建人：${esc(story.creator)}</span>` : ''}
          ${story.priority ? `<span>优先级：${esc(story.priority)}</span>` : ''}
        </div>
        ${story.suggestedBranch ? `<span class="branch-pill">推荐分支：${esc(story.suggestedBranch)}</span>` : ''}
      </div>

      <div class="detail-section">
        <div class="detail-section-head">
          <span class="section-label">关联会话卡片 (${cards.length})</span>
          <div class="story-card-actions">
            <button class="btn btn-xs" data-bind-story="${esc(story.key)}">🔗 关联已有</button>
            <button class="btn btn-primary btn-xs" data-start-story="${esc(story.key)}">+ 新建会话</button>
          </div>
        </div>
        ${
          cards.length === 0
            ? `<div class="empty-box" style="padding: 20px 14px;">
                <div class="empty-desc">暂无关联会话。点击「+ 新建会话」将自动按推荐分支创建工作区并带入需求上下文。</div>
              </div>`
            : `<div class="session-cards-grid">
                ${cards.map((card) => renderSessionCard(card)).join('')}
              </div>`
        }
      </div>

      <div class="detail-section">
        <div class="detail-section-head">
          <span class="section-label">需求描述</span>
        </div>
        <div class="desc-box">${esc(story.description || '该需求暂无描述内容。')}</div>
      </div>
    </div>
  `
}

function renderBindModalLists(story, query) {
  const q = (query || '').trim().toLowerCase()
  const wsById = new Map(state.workspaces.map((w) => [w.id, w]))
  const matchedSessions = state.sessions
    .filter((s) => {
      if (!q) return true
      const ws = s.workspaceId ? wsById.get(s.workspaceId) : null
      const haystack = `${s.title || ''} ${s.branch || ''} ${s.agent || ''} ${ws?.name || ''} ${ws?.project || ''}`.toLowerCase()
      return haystack.includes(q)
    })
    .slice(0, 30)
  const matchedWorkspaces = state.workspaces
    .filter((w) => !q || `${w.name || ''} ${w.branch || ''} ${w.project || ''}`.toLowerCase().includes(q))
    .slice(0, 30)

  return `
    <div class="field">
      <span class="field-label">正在使用的 Agent 会话 (${matchedSessions.length})</span>
      <div class="picker-list">
        ${
          matchedSessions.length === 0
            ? '<div class="field-hint">无匹配的使用中会话</div>'
            : matchedSessions
                .map((s) => {
                  const ws = s.workspaceId ? wsById.get(s.workspaceId) : null
                  return `
                    <div class="picker-item">
                      <div class="picker-item-main">
                        <div class="picker-item-title">${esc(s.title || s.sessionId)}</div>
                        <div class="picker-item-sub">${esc(s.agent)}${ws?.name ? ` · ${esc(ws.name)}` : ''} · ${esc(s.branch || '无分支')} · ${s.messageCount} 条消息</div>
                      </div>
                      <button class="btn btn-primary btn-xs" data-do-bind-session="${esc(s.sessionId)}">关联</button>
                    </div>
                  `
                })
                .join('')
        }
      </div>
    </div>

    <div class="field">
      <span class="field-label">活跃工作区 (${matchedWorkspaces.length})</span>
      <div class="picker-list">
        ${
          matchedWorkspaces.length === 0
            ? '<div class="field-hint">无匹配工作区</div>'
            : matchedWorkspaces
                .map(
                  (w) => `
                    <div class="picker-item">
                      <div class="picker-item-main">
                        <div class="picker-item-title">${esc(w.name)}</div>
                        <div class="picker-item-sub">${esc(w.project || '')} ${w.branch ? `· ${esc(w.branch)}` : ''}</div>
                      </div>
                      <button class="btn btn-xs" data-do-bind-workspace="${esc(w.id)}">关联</button>
                    </div>
                  `
                )
                .join('')
        }
      </div>
    </div>
  `
}

function renderModal() {
  if (!state.modal) return ''

  if (state.modal.kind === 'connect') {
    const envAvailable = Boolean(state.status?.envTokenAvailable)
    const envSource = state.status?.envTokenSource || '环境变量'
    const workspaces = state.status?.workspaces || []
    return `
      <div class="modal-backdrop" data-modal-backdrop="1">
        <div class="modal-card">
          <div class="modal-head">
            <span class="modal-title">连接 TAPD 项目</span>
            <button class="btn btn-ghost btn-icon-xs" data-close-modal="1">✕</button>
          </div>
          <form id="form-connect">
            <div class="modal-body">
              <div class="field">
                <label class="field-label" for="m-ws-id">项目 Workspace ID</label>
                <input class="input" id="m-ws-id" required placeholder="例如：67817348（从 TAPD URL 获取）" />
              </div>
              <div class="field">
                <label class="field-label" for="m-ws-name">项目名称（可选）</label>
                <input class="input" id="m-ws-name" placeholder="例如：核心业务" />
              </div>
              <div class="field">
                <label class="field-label" for="m-owner-override">我的 TAPD 账号名（可选，留空自动识别）</label>
                <input class="input" id="m-owner-override" placeholder="${esc(state.status?.currentUser?.nick ? `当前自动识别：${state.status.currentUser.nick}` : '例如：zhangsan')}" />
              </div>
              <label class="checkbox-row">
                <input type="checkbox" id="m-use-env" ${envAvailable ? 'checked' : ''} />
                <span>使用本地 TAPD_TOKEN ${envAvailable ? `（已从 ${esc(envSource)} 检测到）` : '（当前未检测到）'}</span>
              </label>
              <div class="field" id="m-token-wrap" style="${envAvailable ? 'display:none' : ''}">
                <label class="field-label" for="m-token">TAPD Bearer Token</label>
                <input class="input" id="m-token" type="password" placeholder="粘贴个人访问令牌" />
                <span class="field-hint">Token 通过 Orca 插件加密存储保管在本机。</span>
              </div>
              <div id="m-connect-error" class="error-banner" style="display:none; margin:0;"></div>
              ${
                workspaces.length > 0
                  ? `<div class="field">
                      <span class="field-label">已连接项目</span>
                      <div class="picker-list">
                        ${workspaces
                          .map(
                            (ws) => `
                              <div class="picker-item">
                                <div class="picker-item-main">
                                  <div class="picker-item-title">${esc(ws.name)}</div>
                                  <div class="picker-item-sub">#${esc(ws.workspaceId)} · ${ws.tokenSource === 'env' ? 'TAPD_TOKEN' : '加密 Token'}</div>
                                </div>
                                <button type="button" class="btn btn-danger-ghost btn-xs" data-disconnect-ws="${esc(ws.workspaceId)}">断开</button>
                              </div>
                            `
                          )
                          .join('')}
                      </div>
                    </div>`
                  : ''
              }
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-close-modal="1">取消</button>
              <button type="submit" class="btn btn-primary" id="m-connect-submit">连接并校验</button>
            </div>
          </form>
        </div>
      </div>
    `
  }

  if (state.modal.kind === 'create') {
    const story = state.modal.story
    const gitProjects = state.projects.filter((p) => p.kind === 'git')
    const defaultPrompt = [
      `请基于以下 TAPD 需求进行开发：`,
      `- 需求编号：${story.shortId} (Story ID: ${story.id})`,
      `- 需求标题：${story.name}`,
      `- 当前状态：${story.statusLabel}`,
      `- 需求链接：${story.url}`,
      ...(story.description ? ['', '需求描述：', story.description.slice(0, 3000)] : [])
    ].join('\n')

    return `
      <div class="modal-backdrop" data-modal-backdrop="1">
        <div class="modal-card">
          <div class="modal-head">
            <span class="modal-title">为 ${esc(story.shortId)} 新建关联会话</span>
            <button class="btn btn-ghost btn-icon-xs" data-close-modal="1">✕</button>
          </div>
          <form id="form-create">
            <div class="modal-body">
              <div class="field">
                <label class="field-label" for="c-project">目标代码仓库</label>
                ${
                  gitProjects.length === 0
                    ? '<div class="field-hint">请先在 Orca 中添加一个本地 Git 项目。</div>'
                    : `<select class="select" id="c-project" required>
                        ${gitProjects
                          .map(
                            (p) =>
                              `<option value="${esc(p.id)}" data-host-id="${esc(p.hostId || '')}">${esc(p.name)} (${esc(p.path)})</option>`
                          )
                          .join('')}
                      </select>`
                }
              </div>
              <div class="field">
                <label class="field-label" for="c-agent">启动 Agent</label>
                <select class="select" id="c-agent">
                  ${AGENTS.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join('')}
                </select>
              </div>
              <div class="field">
                <label class="field-label" for="c-name">工作区显示名</label>
                <input class="input" id="c-name" value="${esc(`${story.shortId} ${story.name}`.slice(0, 60))}" required />
              </div>
              <div class="field">
                <label class="field-label" for="c-branch">Git 分支名</label>
                <input class="input" id="c-branch" value="${esc(story.suggestedBranch || `feature/${story.shortId}`)}" required />
              </div>
              <div class="field">
                <label class="field-label" for="c-prompt">首条需求上下文 Prompt</label>
                <textarea class="textarea" id="c-prompt">${esc(defaultPrompt)}</textarea>
              </div>
              <div id="m-create-error" class="error-banner" style="display:none; margin:0;"></div>
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-close-modal="1">取消</button>
              <button type="submit" class="btn btn-primary" id="m-create-submit" ${gitProjects.length === 0 ? 'disabled' : ''}>创建并进入会话</button>
            </div>
          </form>
        </div>
      </div>
    `
  }

  if (state.modal.kind === 'bind') {
    const story = state.modal.story
    return `
      <div class="modal-backdrop" data-modal-backdrop="1">
        <div class="modal-card">
          <div class="modal-head">
            <span class="modal-title">关联已有会话 / 工作区到 ${esc(story.shortId)}</span>
            <button class="btn btn-ghost btn-icon-xs" data-close-modal="1">✕</button>
          </div>
          <div class="modal-body">
            <input class="input" id="b-search" placeholder="过滤会话标题、工作区名或分支..." value="${esc(state.modal.query || '')}" />
            <div id="b-picker-results" style="display:flex; flex-direction:column; gap:12px;">
              ${renderBindModalLists(story, state.modal.query)}
            </div>
          </div>
          <div class="modal-foot">
            <button type="button" class="btn" data-close-modal="1">完成</button>
          </div>
        </div>
      </div>
    `
  }

  if (state.modal.kind === 'transition') {
    const m = state.modal
    const story = m.story
    const data = m.data
    const nextTransitions = data?.nextTransitions || []
    const allStatuses = data?.allStatuses || []
    const extraStatuses = allStatuses.filter((item) => !item.isWorkflowNext)
    const selectedTransition = nextTransitions.find((t) => t.status === m.targetStatus) || null
    const selectedLabel =
      (m.targetStatus && data?.statusMap?.[m.targetStatus]) || selectedTransition?.label || ''
    const appendFields = selectedTransition?.appendFields || []
    const users = data?.workspaceUsers || []
    const effectiveOwner = data?.effectiveOwner || state.effectiveOwner || ''

    const renderExtraField = (field) => {
      const value =
        m.extraValues && Object.prototype.hasOwnProperty.call(m.extraValues, field.fieldName)
          ? m.extraValues[field.fieldName]
          : field.currentValue || ''
      const labelHtml = `
        <label class="field-label" for="ef-${esc(field.fieldName)}">
          ${esc(field.label)}
          ${field.required ? '<span class="required-tag">工作流建议填写</span>' : ''}
        </label>
      `
      if (field.htmlType === 'dateinput') {
        return `
          <div class="field">
            ${labelHtml}
            <input class="input" type="date" id="ef-${esc(field.fieldName)}" data-extra-field="${esc(field.fieldName)}" value="${esc(value.slice(0, 10))}" />
          </div>
        `
      }
      if (field.htmlType === 'checkbox' && Array.isArray(field.options) && field.options.length > 0) {
        const selectedSet = new Set(
          String(value || '')
            .split(/[|;,]/)
            .map((x) => x.trim())
            .filter(Boolean)
        )
        return `
          <div class="field">
            ${labelHtml}
            <div class="checkbox-chip-group" data-extra-checkbox-group="${esc(field.fieldName)}">
              ${field.options
                .map((opt) => {
                  const optVal = typeof opt === 'string' ? opt : opt.value
                  const optLabel = typeof opt === 'string' ? opt : opt.label
                  return `
                    <label class="checkbox-chip">
                      <input type="checkbox" value="${esc(optVal)}" ${selectedSet.has(optVal) ? 'checked' : ''} />
                      <span>${esc(optLabel)}</span>
                    </label>
                  `
                })
                .join('')}
            </div>
          </div>
        `
      }
      if ((field.htmlType === 'select' || field.htmlType === 'radio') && Array.isArray(field.options) && field.options.length > 0) {
        return `
          <div class="field">
            ${labelHtml}
            <select class="select" id="ef-${esc(field.fieldName)}" data-extra-field="${esc(field.fieldName)}">
              <option value="">-- 不修改 --</option>
              ${field.options
                .map((opt) => {
                  const optVal = typeof opt === 'string' ? opt : opt.value
                  const optLabel = typeof opt === 'string' ? opt : opt.label
                  return `<option value="${esc(optVal)}" ${value === optVal ? 'selected' : ''}>${esc(optLabel)}</option>`
                })
                .join('')}
            </select>
          </div>
        `
      }
      if (field.htmlType === 'textarea') {
        return `
          <div class="field">
            ${labelHtml}
            <textarea class="textarea" style="min-height:60px;" id="ef-${esc(field.fieldName)}" data-extra-field="${esc(field.fieldName)}" placeholder="${esc(field.memo || `输入${field.label}...`)}">${esc(value)}</textarea>
          </div>
        `
      }
      const listAttr = field.htmlType === 'user_chooser' && users.length > 0 ? 'list="t-users-datalist"' : ''
      return `
        <div class="field">
          ${labelHtml}
          <input class="input" id="ef-${esc(field.fieldName)}" data-extra-field="${esc(field.fieldName)}" ${listAttr} value="${esc(value)}" placeholder="${esc(field.memo || `输入${field.label}...`)}" />
        </div>
      `
    }

    return `
      <div class="modal-backdrop" data-modal-backdrop="1">
        <div class="modal-card">
          <div class="modal-head">
            <span class="modal-title">流转状态 · ${esc(story.shortId)}</span>
            <button type="button" class="btn btn-ghost btn-icon-xs" data-close-modal="1">✕</button>
          </div>
          <form id="form-transition">
            <div class="modal-body">
              <div class="transition-flow-bar">
                <div class="transition-story-name">${esc(story.name)}</div>
                ${renderStoryStatusPill(story)}
                <span class="transition-arrow">→</span>
                ${
                  m.targetStatus
                    ? renderStoryStatusPill({ status: m.targetStatus, statusLabel: selectedLabel })
                    : '<span class="field-hint">请选择目标状态</span>'
                }
              </div>

              ${
                m.loading
                  ? '<div class="empty-box" style="padding:20px 10px;"><div class="empty-desc">正在读取当前工作流配置...</div></div>'
                  : m.error
                    ? `<div class="error-banner" style="margin:0;">${esc(m.error)}</div>`
                    : `
                      <div class="field">
                        <div class="field-head-row">
                          <span class="field-label">可流转状态${nextTransitions.length > 0 ? '（当前工作流）' : ''}</span>
                          ${
                            extraStatuses.length > 0
                              ? `<button type="button" class="link-btn" id="btn-toggle-all-statuses">${m.showAllStatuses ? '收起其他状态' : `展开全部状态 (+${extraStatuses.length})`}</button>`
                              : ''
                          }
                        </div>
                        <div class="status-option-grid">
                          ${
                            nextTransitions.length === 0
                              ? '<span class="field-hint">当前状态无预设下一步流转，可展开全部状态选择。</span>'
                              : nextTransitions
                                  .map((item) => {
                                    const tone = getStoryStatusTone(item.status, item.label)
                                    const selected = m.targetStatus === item.status
                                    return `
                                      <button
                                        type="button"
                                        class="status-option-btn status-tone-${tone} ${selected ? 'is-selected' : ''}"
                                        data-select-target-status="${esc(item.status)}"
                                      >
                                        <span class="status-pill-dot"></span>
                                        ${esc(item.label)}
                                      </button>
                                    `
                                  })
                                  .join('')
                          }
                        </div>
                        ${
                          m.showAllStatuses && extraStatuses.length > 0
                            ? `<div class="status-option-grid" style="margin-top:6px; padding-top:8px; border-top:1px dashed var(--border);">
                                ${extraStatuses
                                  .map((item) => {
                                    const tone = getStoryStatusTone(item.status, item.label)
                                    const selected = m.targetStatus === item.status
                                    return `
                                      <button
                                        type="button"
                                        class="status-option-btn status-tone-${tone} ${selected ? 'is-selected' : ''}"
                                        data-select-target-status="${esc(item.status)}"
                                      >
                                        <span class="status-pill-dot"></span>
                                        ${esc(item.label)}
                                      </button>
                                    `
                                  })
                                  .join('')}
                              </div>`
                            : ''
                        }
                      </div>

                      <div class="field">
                        <label class="field-label" for="t-owner">处理人（可选修改，多人用分号分隔）</label>
                        <div class="owner-input-row">
                          <input
                            class="input"
                            id="t-owner"
                            list="t-users-datalist"
                            value="${esc(m.owner || '')}"
                            placeholder="留空则保持原处理人"
                          />
                          ${
                            effectiveOwner
                              ? `<button type="button" class="btn btn-xs" id="btn-assign-me" title="将处理人设为 ${esc(effectiveOwner)}">指派给我</button>`
                              : ''
                          }
                        </div>
                        ${
                          users.length > 0
                            ? `<datalist id="t-users-datalist">
                                ${users.map((u) => `<option value="${esc(u)}"></option>`).join('')}
                              </datalist>`
                            : ''
                        }
                      </div>

                      ${
                        appendFields.length > 0
                          ? `<div class="extra-fields-box">
                              <span class="field-hint">流转附加字段（可选填写，留空不修改原值）</span>
                              ${appendFields.map((f) => renderExtraField(f)).join('')}
                            </div>`
                          : ''
                      }

                      <div class="field">
                        <div class="field-head-row">
                          <label class="field-label" for="t-comment">流转评论 / 备注（可选）</label>
                          ${
                            selectedTransition?.defaultComment
                              ? '<button type="button" class="link-btn" id="btn-fill-template">填入默认流转模板</button>'
                              : ''
                          }
                        </div>
                        <textarea class="textarea" id="t-comment" style="min-height:74px;" placeholder="填写本次状态流转说明，将同步发布为 TAPD 评论...">${esc(m.comment || '')}</textarea>
                      </div>

                      <div id="m-transition-error" class="error-banner" style="display:none; margin:0;"></div>
                    `
              }
            </div>
            <div class="modal-foot">
              <button type="button" class="btn" data-close-modal="1">取消</button>
              <button type="submit" class="btn btn-primary" id="m-transition-submit" ${m.loading || m.submitting || !m.targetStatus ? 'disabled' : ''}>
                ${m.submitting ? '流转中...' : selectedLabel ? `流转至「${esc(selectedLabel)}」` : '确认流转'}
              </button>
            </div>
          </form>
        </div>
      </div>
    `
  }

  return ''
}

function findStoryByKey(key) {
  return (
    state.stories.find((s) => s.key === key) ||
    state.linkedStories.find((s) => s.key === key) ||
    (state.focusedStory?.key === key ? state.focusedStory : null) ||
    (state.cardsByStory[key]?.[0]?.story ?? null)
  )
}

function applyUpdatedStoryToState(updatedStory) {
  if (!updatedStory?.key) return
  state.stories = state.stories.map((s) => (s.key === updatedStory.key ? { ...s, ...updatedStory } : s))
  state.linkedStories = state.linkedStories.map((s) =>
    s.key === updatedStory.key ? { ...s, ...updatedStory } : s
  )
  if (state.focusedStory?.key === updatedStory.key) {
    state.focusedStory = { ...state.focusedStory, ...updatedStory }
  }
}

function captureTransitionDraft() {
  if (state.modal?.kind !== 'transition' || state.modal.loading) return
  const ownerEl = document.getElementById('t-owner')
  if (ownerEl) state.modal.owner = ownerEl.value
  const commentEl = document.getElementById('t-comment')
  if (commentEl) state.modal.comment = commentEl.value

  const nextExtra = { ...(state.modal.extraValues || {}) }
  for (const el of document.querySelectorAll('[data-extra-field]')) {
    const fieldName = el.getAttribute('data-extra-field')
    if (fieldName) nextExtra[fieldName] = el.value
  }
  for (const groupEl of document.querySelectorAll('[data-extra-checkbox-group]')) {
    const fieldName = groupEl.getAttribute('data-extra-checkbox-group')
    if (!fieldName) continue
    const checked = [...groupEl.querySelectorAll('input[type="checkbox"]:checked')].map((cb) => cb.value)
    nextExtra[fieldName] = checked.join('|')
  }
  state.modal.extraValues = nextExtra
}

async function openTransitionModal(story) {
  state.modal = {
    kind: 'transition',
    story,
    loading: true,
    error: null,
    data: null,
    targetStatus: '',
    owner: story.owner || '',
    extraValues: {},
    comment: '',
    showAllStatuses: false,
    submitting: false
  }
  render()

  try {
    const res = await req('tapd.getTransitions', {
      workspaceId: story.workspaceId,
      storyId: story.id
    })
    if (state.modal?.kind !== 'transition' || state.modal.story?.key !== story.key) return
    const freshStory = res.story || story
    applyUpdatedStoryToState(freshStory)
    const firstNext = res.nextTransitions?.[0] || null
    const extraValues = {}
    if (firstNext?.appendFields) {
      for (const f of firstNext.appendFields) {
        extraValues[f.fieldName] = f.currentValue || ''
      }
    }
    state.modal = {
      ...state.modal,
      story: freshStory,
      loading: false,
      error: null,
      data: res,
      targetStatus: firstNext?.status || '',
      owner: freshStory.owner || '',
      extraValues,
      showAllStatuses: !firstNext
    }
    render()
  } catch (err) {
    if (state.modal?.kind !== 'transition' || state.modal.story?.key !== story.key) return
    state.modal = {
      ...state.modal,
      loading: false,
      error: err?.message || '获取工作流状态失败，请稍后重试。'
    }
    render()
  }
}

function render() {
  if (isImeComposing) {
    deferredRenderAfterComposition = true
    return
  }
  captureTransitionDraft()
  const root = document.getElementById('app')
  if (!root) return

  const activeEl = document.activeElement
  const focusState =
    activeEl && activeEl.id && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA')
      ? {
          id: activeEl.id,
          start: typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null,
          end: typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null
        }
      : null

  const selectedStory = getSelectedStory()

  root.innerHTML = `
    ${renderTopBar()}
    ${renderFocusedBanner()}
    ${selectedStory ? renderStoryDetailView(selectedStory) : `${renderTabs()}${state.activeTab === 'cards' ? renderCardsBoardView() : renderStoryListView()}`}
    ${renderModal()}
    ${state.toastText ? `<div class="toast">${esc(state.toastText)}</div>` : ''}
  `

  bindEvents()

  if (focusState) {
    const nextEl = document.getElementById(focusState.id)
    if (nextEl && (nextEl.tagName === 'INPUT' || nextEl.tagName === 'TEXTAREA')) {
      nextEl.focus()
      if (focusState.start !== null && focusState.end !== null) {
        try {
          nextEl.setSelectionRange(focusState.start, focusState.end)
        } catch {}
      }
    }
  }
}

function bindEvents() {
  const wsSelect = document.getElementById('tapd-ws-select')
  if (wsSelect) {
    wsSelect.onchange = async () => {
      state.selectedStoryKey = null
      state.statusFilter = 'all'
      state.status = await req('tapd.selectWorkspace', { workspaceId: wsSelect.value })
      await fetchStories()
    }
  }

  const btnRefresh = document.getElementById('btn-refresh')
  if (btnRefresh) {
    btnRefresh.onclick = () => void refreshBootstrap({ reloadStories: true })
  }

  const btnConnect = document.getElementById('btn-connect')
  if (btnConnect) {
    btnConnect.onclick = () => {
      state.modal = { kind: 'connect' }
      render()
    }
  }

  const btnEmptyConnect = document.getElementById('btn-empty-connect')
  if (btnEmptyConnect) {
    btnEmptyConnect.onclick = () => {
      state.modal = { kind: 'connect' }
      render()
    }
  }

  const btnBack = document.getElementById('btn-back-detail')
  if (btnBack) {
    btnBack.onclick = () => {
      state.selectedStoryKey = null
      render()
    }
  }

  for (const el of document.querySelectorAll('[data-tab]')) {
    el.onclick = () => {
      const nextTab = el.getAttribute('data-tab')
      const prevTab = state.activeTab
      state.activeTab = nextTab
      state.selectedStoryKey = null
      if ((nextTab === 'my-todo' || nextTab === 'stories') && nextTab !== prevTab) {
        state.statusFilter = 'all'
        void fetchStories()
      } else {
        render()
      }
    }
  }

  for (const el of document.querySelectorAll('[data-card-filter]')) {
    el.onclick = () => {
      state.cardFilter = el.getAttribute('data-card-filter')
      render()
    }
  }

  const attachImeSafeInput = (el, onCommit, { deferFullRender = true } = {}) => {
    let localComposing = false
    el.addEventListener('compositionstart', () => {
      localComposing = true
      if (deferFullRender) isImeComposing = true
    })
    el.addEventListener('compositionend', () => {
      localComposing = false
      if (deferFullRender) isImeComposing = false
      onCommit()
      if (deferFullRender && deferredRenderAfterComposition) {
        deferredRenderAfterComposition = false
        render()
      }
    })
    el.addEventListener('blur', () => {
      if (localComposing) {
        localComposing = false
        if (deferFullRender) isImeComposing = false
        onCommit()
      }
    })
    el.addEventListener('input', (e) => {
      if (localComposing || e.isComposing) return
      onCommit()
    })
  }

  const storySearch = document.getElementById('story-search')
  if (storySearch) {
    attachImeSafeInput(storySearch, () => {
      state.searchQuery = storySearch.value
      if (searchDebounce) clearTimeout(searchDebounce)
      searchDebounce = setTimeout(() => void fetchStories(), 320)
    })
  }

  const storyOwner = document.getElementById('story-owner')
  if (storyOwner) {
    attachImeSafeInput(storyOwner, () => {
      state.ownerQuery = storyOwner.value
      if (searchDebounce) clearTimeout(searchDebounce)
      searchDebounce = setTimeout(() => void fetchStories(), 320)
    })
  }

  const storyStatus = document.getElementById('story-status')
  if (storyStatus) {
    storyStatus.onchange = () => {
      state.statusFilter = storyStatus.value
      void fetchStories()
    }
  }

  const storySort = document.getElementById('story-sort')
  if (storySort) {
    storySort.onchange = () => {
      state.storySort = storySort.value
      render()
      void req('prefs.save', { storySort: state.storySort }).catch(() => {})
    }
  }

  const btnToggleLinked = document.getElementById('btn-toggle-linked')
  if (btnToggleLinked) {
    btnToggleLinked.onclick = () => {
      state.storyFilterOnlyLinked = !state.storyFilterOnlyLinked
      render()
    }
  }

  for (const el of document.querySelectorAll('[data-open-story]')) {
    el.onclick = (e) => {
      if (
        e.target.closest(
          'button[data-start-story], button[data-bind-story], button[data-open-external], button[data-transition-story]'
        )
      ) {
        return
      }
      state.selectedStoryKey = el.getAttribute('data-open-story')
      render()
    }
  }

  for (const el of document.querySelectorAll('[data-transition-story]')) {
    el.onclick = (e) => {
      e.stopPropagation()
      const story = findStoryByKey(el.getAttribute('data-transition-story'))
      if (!story) return
      void openTransitionModal(story)
    }
  }

  for (const el of document.querySelectorAll('[data-open-external]')) {
    el.onclick = (e) => {
      e.stopPropagation()
      const url = el.getAttribute('data-open-external')
      if (url && window.orca.shell?.openExternal) {
        void window.orca.shell.openExternal(url)
      }
    }
  }

  for (const el of document.querySelectorAll('[data-start-story]')) {
    el.onclick = (e) => {
      e.stopPropagation()
      const story = findStoryByKey(el.getAttribute('data-start-story'))
      if (!story) return
      state.modal = { kind: 'create', story }
      render()
    }
  }

  for (const el of document.querySelectorAll('[data-bind-story]')) {
    el.onclick = (e) => {
      e.stopPropagation()
      const story = findStoryByKey(el.getAttribute('data-bind-story'))
      if (!story) return
      state.modal = { kind: 'bind', story, query: '' }
      render()
    }
  }

  for (const el of document.querySelectorAll('[data-open-card]')) {
    el.onclick = async (e) => {
      e.stopPropagation()
      const cardId = el.getAttribute('data-open-card')
      const storyKey = el.getAttribute('data-story-key')
      const resume = el.getAttribute('data-resume') === '1'
      const card = (state.cardsByStory[storyKey] || []).find((c) => c.cardId === cardId)
      if (!card) return
      try {
        await req('session.open', {
          terminalId: card.terminalId,
          workspaceId: card.workspaceId,
          sessionId: card.sessionId,
          agent: card.agent,
          resume
        })
        showToast(resume ? '已恢复并打开会话' : '已切换到目标会话')
      } catch (err) {
        showToast(err?.message || '打开会话失败')
      }
    }
  }

  for (const el of document.querySelectorAll('[data-unbind-card]')) {
    el.onclick = async (e) => {
      e.stopPropagation()
      const cardId = el.getAttribute('data-unbind-card') || undefined
      const storyKey = el.getAttribute('data-story-key')
      const workspaceId = el.getAttribute('data-workspace-id') || undefined
      const sessionId = el.getAttribute('data-session-id') || undefined
      const autoMatched = el.getAttribute('data-auto-matched') === '1'
      await req('links.unbind', { storyKey, cardId, workspaceId, sessionId, autoMatched })
      showToast('已取消关联')
      await refreshBootstrap()
    }
  }

  for (const el of document.querySelectorAll('[data-close-modal]')) {
    el.onclick = () => {
      isImeComposing = false
      deferredRenderAfterComposition = false
      state.modal = null
      render()
    }
  }

  for (const el of document.querySelectorAll('[data-modal-backdrop]')) {
    el.onclick = (e) => {
      if (e.target === el) {
        isImeComposing = false
        deferredRenderAfterComposition = false
        state.modal = null
        render()
      }
    }
  }

  // Connect Modal
  const useEnvCheckbox = document.getElementById('m-use-env')
  const tokenWrap = document.getElementById('m-token-wrap')
  if (useEnvCheckbox && tokenWrap) {
    useEnvCheckbox.onchange = () => {
      tokenWrap.style.display = useEnvCheckbox.checked ? 'none' : ''
    }
  }

  const formConnect = document.getElementById('form-connect')
  if (formConnect) {
    formConnect.onsubmit = async (e) => {
      e.preventDefault()
      const errBox = document.getElementById('m-connect-error')
      const submitBtn = document.getElementById('m-connect-submit')
      submitBtn.disabled = true
      errBox.style.display = 'none'
      try {
        const res = await req('tapd.connect', {
          workspaceId: document.getElementById('m-ws-id').value.trim(),
          name: document.getElementById('m-ws-name').value.trim(),
          ownerOverride: document.getElementById('m-owner-override').value.trim(),
          useEnvToken: document.getElementById('m-use-env').checked,
          apiToken: document.getElementById('m-token').value.trim()
        })
        if (!res.ok) {
          errBox.textContent = res.error || '连接失败'
          errBox.style.display = ''
          return
        }
        state.status = res.status
        state.modal = null
        showToast(`已连接 TAPD 项目 ${res.workspace.name}`)
        await fetchStories()
      } catch (err) {
        errBox.textContent = err?.message || '连接失败'
        errBox.style.display = ''
      } finally {
        submitBtn.disabled = false
      }
    }
  }

  for (const el of document.querySelectorAll('[data-disconnect-ws]')) {
    el.onclick = async () => {
      const wsId = el.getAttribute('data-disconnect-ws')
      state.status = await req('tapd.disconnect', { workspaceId: wsId })
      showToast(`已断开项目 #${wsId}`)
      render()
    }
  }

  // Create Session Modal
  const formCreate = document.getElementById('form-create')
  if (formCreate && state.modal?.kind === 'create') {
    const story = state.modal.story
    formCreate.onsubmit = async (e) => {
      e.preventDefault()
      const errBox = document.getElementById('m-create-error')
      const submitBtn = document.getElementById('m-create-submit')
      const projSelect = document.getElementById('c-project')
      const selectedOpt = projSelect.options[projSelect.selectedIndex]
      submitBtn.disabled = true
      errBox.style.display = 'none'
      try {
        await req('session.createFromStory', {
          story,
          projectId: projSelect.value,
          hostId: selectedOpt?.getAttribute('data-host-id') || undefined,
          agent: document.getElementById('c-agent').value,
          workspaceName: document.getElementById('c-name').value.trim(),
          branchName: document.getElementById('c-branch').value.trim(),
          prompt: document.getElementById('c-prompt').value
        })
        state.modal = null
        showToast(`已创建并打开 ${story.shortId} 关联会话`)
        await refreshBootstrap()
      } catch (err) {
        errBox.textContent = err?.message || '创建会话失败'
        errBox.style.display = ''
      } finally {
        submitBtn.disabled = false
      }
    }
  }

  // Transition Story Status Modal
  const formTransition = document.getElementById('form-transition')
  if (formTransition && state.modal?.kind === 'transition') {
    for (const el of formTransition.querySelectorAll('input:not([type="checkbox"]), textarea')) {
      el.addEventListener('compositionstart', () => {
        isImeComposing = true
      })
      el.addEventListener('compositionend', () => {
        isImeComposing = false
        if (deferredRenderAfterComposition) {
          deferredRenderAfterComposition = false
          render()
        }
      })
      el.addEventListener('blur', () => {
        if (isImeComposing) isImeComposing = false
      })
    }

    for (const btn of formTransition.querySelectorAll('[data-select-target-status]')) {
      btn.onclick = () => {
        if (state.modal?.kind !== 'transition') return
        captureTransitionDraft()
        const nextStatus = btn.getAttribute('data-select-target-status')
        state.modal.targetStatus = nextStatus
        const matched = (state.modal.data?.nextTransitions || []).find((t) => t.status === nextStatus)
        if (matched?.appendFields) {
          const nextExtra = { ...(state.modal.extraValues || {}) }
          for (const f of matched.appendFields) {
            if (!Object.prototype.hasOwnProperty.call(nextExtra, f.fieldName)) {
              nextExtra[f.fieldName] = f.currentValue || ''
            }
          }
          state.modal.extraValues = nextExtra
        }
        render()
      }
    }

    const btnToggleAll = document.getElementById('btn-toggle-all-statuses')
    if (btnToggleAll) {
      btnToggleAll.onclick = () => {
        if (state.modal?.kind !== 'transition') return
        captureTransitionDraft()
        state.modal.showAllStatuses = !state.modal.showAllStatuses
        render()
      }
    }

    const btnAssignMe = document.getElementById('btn-assign-me')
    if (btnAssignMe) {
      btnAssignMe.onclick = () => {
        const me = state.modal?.data?.effectiveOwner || state.effectiveOwner || ''
        const ownerEl = document.getElementById('t-owner')
        if (me && ownerEl) {
          ownerEl.value = me
          state.modal.owner = me
        }
      }
    }

    const btnFillTemplate = document.getElementById('btn-fill-template')
    if (btnFillTemplate) {
      btnFillTemplate.onclick = () => {
        const matched = (state.modal?.data?.nextTransitions || []).find(
          (t) => t.status === state.modal?.targetStatus
        )
        const commentEl = document.getElementById('t-comment')
        if (matched?.defaultComment && commentEl) {
          commentEl.value = matched.defaultComment
          state.modal.comment = matched.defaultComment
          commentEl.focus()
        }
      }
    }

    formTransition.onsubmit = async (e) => {
      e.preventDefault()
      if (state.modal?.kind !== 'transition' || state.modal.submitting) return
      captureTransitionDraft()
      const m = state.modal
      if (!m.targetStatus) return

      const errBox = document.getElementById('m-transition-error')
      const submitBtn = document.getElementById('m-transition-submit')
      m.submitting = true
      if (submitBtn) {
        submitBtn.disabled = true
        submitBtn.textContent = '流转中...'
      }
      if (errBox) errBox.style.display = 'none'

      try {
        const originalOwner = (m.story.owner || '').replace(/;+$/g, '').trim()
        const editedOwner = (m.owner || '').replace(/;+$/g, '').trim()
        const ownerPayload = editedOwner && editedOwner !== originalOwner ? editedOwner : undefined

        const matched = (m.data?.nextTransitions || []).find((t) => t.status === m.targetStatus)
        const extraFields = {}
        if (matched?.appendFields) {
          for (const f of matched.appendFields) {
            const val = String(m.extraValues?.[f.fieldName] ?? '').trim()
            const orig = String(f.currentValue ?? '').trim()
            if (val && val !== orig) {
              extraFields[f.fieldName] = val
            }
          }
        }

        const res = await req('tapd.transitionStory', {
          workspaceId: m.story.workspaceId,
          storyId: m.story.id,
          targetStatus: m.targetStatus,
          owner: ownerPayload,
          extraFields: Object.keys(extraFields).length > 0 ? extraFields : undefined,
          comment: (m.comment || '').trim() || undefined
        })

        if (res.story) applyUpdatedStoryToState(res.story)
        if (res.cardsByStory) state.cardsByStory = res.cardsByStory
        if (res.focusedStory !== undefined) state.focusedStory = res.focusedStory
        if (res.summary) state.summary = res.summary
        state.modal = null
        isImeComposing = false
        deferredRenderAfterComposition = false

        const label = res.story?.statusLabel || m.targetStatus
        const msg = res.commentError
          ? `已流转至「${label}」，但评论失败：${res.commentError}`
          : `已将 ${m.story.shortId} 流转至「${label}」${res.commentAdded ? '并发布评论' : ''}`
        showToast(msg)

        // If viewing 'my-todo' and story moved to terminal status or reassigned away, refresh list
        const terminalSet = new Set(state.terminalStatusKeys || [])
        const newOwner = (res.story?.owner || '').toLowerCase()
        const me = (state.effectiveOwner || '').toLowerCase()
        const movedOutOfMyTodo =
          state.activeTab === 'my-todo' &&
          (terminalSet.has(res.story?.status) || (me && newOwner && !newOwner.includes(me)))
        if (movedOutOfMyTodo) {
          void fetchStories()
        }
      } catch (err) {
        m.submitting = false
        if (errBox) {
          errBox.textContent = err?.message || '流转状态失败'
          errBox.style.display = ''
        }
        if (submitBtn) {
          submitBtn.disabled = false
          const selectedLabel = m.data?.statusMap?.[m.targetStatus] || ''
          submitBtn.textContent = selectedLabel ? `流转至「${selectedLabel}」` : '确认流转'
        }
      }
    }
  }

  // Bind Modal: update only the candidate list container so the input element & IME composition stay untouched.
  const bindPickerButtons = (container) => {
    for (const el of container.querySelectorAll('[data-do-bind-session]')) {
      el.onclick = async () => {
        if (state.modal?.kind !== 'bind') return
        await req('links.bind', {
          story: state.modal.story,
          sessionId: el.getAttribute('data-do-bind-session')
        })
        showToast('已关联该会话')
        await refreshBootstrap()
      }
    }
    for (const el of container.querySelectorAll('[data-do-bind-workspace]')) {
      el.onclick = async () => {
        if (state.modal?.kind !== 'bind') return
        await req('links.bind', {
          story: state.modal.story,
          workspaceId: el.getAttribute('data-do-bind-workspace')
        })
        showToast('已关联该工作区')
        await refreshBootstrap()
      }
    }
  }

  const bindResults = document.getElementById('b-picker-results')
  if (bindResults) {
    bindPickerButtons(bindResults)
  }

  const bindSearch = document.getElementById('b-search')
  if (bindSearch && state.modal?.kind === 'bind') {
    const updateBindList = () => {
      if (state.modal?.kind !== 'bind') return
      state.modal.query = bindSearch.value
      const resultsEl = document.getElementById('b-picker-results')
      if (resultsEl) {
        resultsEl.innerHTML = renderBindModalLists(state.modal.story, state.modal.query)
        bindPickerButtons(resultsEl)
      }
    }
    attachImeSafeInput(bindSearch, updateBindList, { deferFullRender: true })
  }

  // Drag-and-drop reordering for Session Cards (within a story) and Story Groups (on Cards Board)
  let dragContext = null

  for (const cardEl of document.querySelectorAll('[data-drag-card]')) {
    cardEl.addEventListener('dragstart', (e) => {
      const isMini = cardEl.classList.contains('mini-session-wrap')
      if (
        isMini
          ? e.target.closest('button[data-unbind-card]')
          : e.target.closest('button, a, input, select, textarea')
      ) {
        e.preventDefault()
        return
      }
      e.stopPropagation()
      const cardId = cardEl.getAttribute('data-drag-card')
      const storyKey = cardEl.getAttribute('data-drag-story')
      dragContext = { kind: 'card', cardId, storyKey }
      cardEl.classList.add('is-dragging')
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', cardId)
    })
    cardEl.addEventListener('dragend', () => {
      cardEl.classList.remove('is-dragging')
      for (const x of document.querySelectorAll('.is-drag-over')) x.classList.remove('is-drag-over')
      dragContext = null
    })
    cardEl.addEventListener('dragover', (e) => {
      if (!dragContext || dragContext.kind !== 'card') return
      const targetStory = cardEl.getAttribute('data-drag-story')
      const targetCard = cardEl.getAttribute('data-drag-card')
      if (targetStory !== dragContext.storyKey || targetCard === dragContext.cardId) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'move'
      cardEl.classList.add('is-drag-over')
    })
    cardEl.addEventListener('dragleave', (e) => {
      if (!cardEl.contains(e.relatedTarget)) {
        cardEl.classList.remove('is-drag-over')
      }
    })
    cardEl.addEventListener('drop', (e) => {
      if (!dragContext || dragContext.kind !== 'card') return
      const targetStory = cardEl.getAttribute('data-drag-story')
      const targetCard = cardEl.getAttribute('data-drag-card')
      if (targetStory !== dragContext.storyKey || targetCard === dragContext.cardId) return
      e.preventDefault()
      e.stopPropagation()
      const currentCards = state.cardsByStory[targetStory] || []
      const currentIds = currentCards.map((c) => c.cardId)
      const nextIds = reorderArray(currentIds, dragContext.cardId, targetCard)
      const cardById = new Map(currentCards.map((c) => [c.cardId, c]))
      state.cardsByStory[targetStory] = nextIds.map((id) => cardById.get(id)).filter(Boolean)
      state.order = {
        ...state.order,
        cardOrderByStory: {
          ...(state.order?.cardOrderByStory || {}),
          [targetStory]: nextIds
        }
      }
      render()
      void req('order.save', { storyKey: targetStory, cardIds: nextIds }).catch(() => {})
    })
  }

  for (const groupEl of document.querySelectorAll('[data-drag-group]')) {
    groupEl.addEventListener('dragstart', (e) => {
      if (e.target.closest('[data-drag-card]')) return
      if (e.target.closest('button, a, input, select, textarea')) {
        e.preventDefault()
        return
      }
      const storyKey = groupEl.getAttribute('data-drag-group')
      dragContext = { kind: 'group', storyKey }
      groupEl.classList.add('is-dragging')
      e.dataTransfer.effectAllowed = 'move'
      e.dataTransfer.setData('text/plain', storyKey)
    })
    groupEl.addEventListener('dragend', () => {
      groupEl.classList.remove('is-dragging')
      for (const x of document.querySelectorAll('.is-drag-over')) x.classList.remove('is-drag-over')
      dragContext = null
    })
    groupEl.addEventListener('dragover', (e) => {
      if (!dragContext || dragContext.kind !== 'group') return
      const targetKey = groupEl.getAttribute('data-drag-group')
      if (targetKey === dragContext.storyKey) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'move'
      groupEl.classList.add('is-drag-over')
    })
    groupEl.addEventListener('dragleave', (e) => {
      if (!groupEl.contains(e.relatedTarget)) {
        groupEl.classList.remove('is-drag-over')
      }
    })
    groupEl.addEventListener('drop', (e) => {
      if (!dragContext || dragContext.kind !== 'group') return
      const targetKey = groupEl.getAttribute('data-drag-group')
      if (targetKey === dragContext.storyKey) return
      e.preventDefault()
      const domKeys = [...document.querySelectorAll('[data-drag-group]')].map((el) =>
        el.getAttribute('data-drag-group')
      )
      const nextOrder = reorderArray(domKeys, dragContext.storyKey, targetKey)
      state.order = {
        ...state.order,
        storyOrder: nextOrder
      }
      render()
      void req('order.save', { storyOrder: nextOrder }).catch(() => {})
    })
  }
}

// Listen for real-time worker push events
window.orca.plugin.on('state.changed', () => {
  void refreshBootstrap()
})

render()
void refreshBootstrap({ reloadStories: true })
