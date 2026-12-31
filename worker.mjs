import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const TAPD_API_BASE = 'https://api.tapd.cn'
const TAPD_DEFAULT_WEB_BASE = 'https://www.tapd.cn'
const REQUEST_TIMEOUT_MS = 20_000
const STATUS_MAP_TTL_MS = 5 * 60 * 1000
const STORY_BASE_FIELDS =
  'id,name,description,status,owner,creator,priority,iteration_id,workspace_id,workitem_type_id,created,modified,begin,due,release_id'

const STORAGE_WORKSPACES_KEY = 'tapd.workspaces.v1'
const STORAGE_LINKS_KEY = 'tapd.links.v1'
const STORAGE_ORDER_KEY = 'tapd.order.v1'
const STORAGE_PREFS_KEY = 'tapd.prefs.v1'

const SUPPORTED_RESUME_AGENTS = new Set([
  'claude',
  'codebuddy',
  'codex',
  'qoder',
  'qoder-cn',
  'qwen-code',
  'gemini',
  'antigravity',
  'opencode',
  'opencode2',
  'pi',
  'mimo-code',
  'droid',
  'grok',
  'devin',
  'omp',
  'prime-agent',
  'copilot',
  'cursor',
  'kimi',
  'muse',
  'zcode',
  'dsh',
  'jcode',
  'kiro',
  'hermes'
])

const statusMapCache = new Map()
const terminalStatusCache = new Map()
const fieldsInfoCache = new Map()
const transitionsCache = new Map()
const workspaceUsersCache = new Map()
const currentUserCache = new Map()
const pendingBranchOverrides = new Map()
let cachedStoriesByKey = new Map()
let notifyTimer = null

const RELEASE_FIELD_LABEL_RE = /(?:计划发布时间|发布时间|计划上线时间|上线时间)/
const RESERVED_TRANSITION_FIELDS = new Set([
  'id',
  'workspace_id',
  'status',
  'owner',
  'remarks',
  'enable_add_timesheet'
])

const KNOWN_TERMINAL_STATUS_KEYS = new Set([
  'resolved',
  'rejected',
  'closed',
  'done',
  'workflow_end',
  'workflow_suspended'
])
const TERMINAL_LABEL_RE = /(?:已完成|已实现|已关闭|已拒绝|已取消|验收通过|流程终止|流程挂起|挂起)/

function asString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function toJsonValue(value) {
  if (value === undefined) return null
  return JSON.parse(JSON.stringify(value))
}

function normalizeWebBaseUrl(raw) {
  const trimmed = asString(raw)
  if (!trimmed) return TAPD_DEFAULT_WEB_BASE
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return TAPD_DEFAULT_WEB_BASE
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`
  } catch {
    return TAPD_DEFAULT_WEB_BASE
  }
}

function formatShortId(storyId, workspaceId) {
  const trimmed = asString(storyId)
  if (/^ID\d{4,12}$/i.test(trimmed)) return trimmed.toUpperCase()
  const digits = trimmed.replace(/\D+/g, '')
  if (!digits) return trimmed
  if (workspaceId) {
    const prefix = `11${asString(workspaceId)}`
    if (digits.startsWith(prefix) && digits.length > prefix.length) {
      const stripped = digits.slice(prefix.length).replace(/^0+/, '')
      if (stripped) return `ID${stripped}`
    }
  }
  if (digits.length >= 16) {
    const tail = digits.slice(-9).replace(/^0+/, '')
    if (tail) return `ID${tail}`
  }
  return `ID${digits.replace(/^0+/, '') || digits}`
}

function expandStoryId(storyIdOrShort, workspaceId) {
  const trimmed = asString(storyIdOrShort)
  const ws = asString(workspaceId)
  const shortMatch = /^ID(\d+)$/i.exec(trimmed)
  if (shortMatch && ws) {
    return `11${ws}${shortMatch[1].padStart(9, '0')}`
  }
  if (/^\d{5,10}$/.test(trimmed) && ws) {
    return `11${ws}${trimmed.padStart(9, '0')}`
  }
  return trimmed
}

function buildStoryUrl(workspaceId, storyId, baseUrl = TAPD_DEFAULT_WEB_BASE) {
  const fullId = expandStoryId(storyId, workspaceId)
  return `${normalizeWebBaseUrl(baseUrl)}/tapd_fe/${asString(workspaceId)}/story/detail/${fullId}`
}

function slugifyAscii(text) {
  return asString(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .replace(/-+$/g, '')
}

function buildBranchName(shortId, title) {
  const normalized = formatShortId(shortId)
  const slug = slugifyAscii(title)
  return slug ? `feature/${normalized}-${slug}` : `feature/${normalized}`
}

function storyKeyOf(workspaceId, shortId) {
  return `${asString(workspaceId)}:${formatShortId(shortId, workspaceId).toUpperCase()}`
}

function decodeHtmlEntities(input) {
  return input
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function plainTextToCommentHtml(text) {
  const trimmed = asString(text)
  if (!trimmed) return ''
  return `<div>${escapeHtml(trimmed).replace(/\r\n?/g, '\n').replace(/\n/g, '<br/>')}</div>`
}

function htmlToPlainText(html) {
  if (!html) return ''
  return decodeHtmlEntities(
    String(html)
      .replace(/<\s*br\s*\/?>/gi, '\n')
      .replace(/<\/\s*(?:p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n')
      .replace(/<\s*li[^>]*>/gi, '- ')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

const SHELL_RC_CANDIDATES = ['.zshrc', '.zprofile', '.zshenv', '.bashrc', '.bash_profile']

function parseShellEnvAssignment(content, varName) {
  let matched = null
  const pattern = new RegExp(`^\\s*(?:export\\s+)?${varName}\\s*=\\s*(.+?)\\s*$`)
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const m = pattern.exec(rawLine)
    if (!m) continue
    let val = m[1].trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim()
    } else {
      val = val.replace(/\s+#.*$/, '').trim()
    }
    if (val && !val.startsWith('$')) {
      matched = val
    }
  }
  return matched
}

function resolveEnvTokenWithSource() {
  const direct = asString(process.env.TAPD_TOKEN)
  if (direct) {
    return { token: direct, source: 'process.env' }
  }
  const home = homedir()
  if (!home) return { token: null, source: null }
  for (const filename of SHELL_RC_CANDIDATES) {
    try {
      const content = readFileSync(join(home, filename), 'utf8')
      const token = parseShellEnvAssignment(content, 'TAPD_TOKEN')
      if (token) {
        return { token, source: `~/${filename}` }
      }
    } catch {}
  }
  return { token: null, source: null }
}

function getEnvToken() {
  return resolveEnvTokenWithSource().token
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function textMentionsShortId(text, shortId) {
  if (!text || !shortId) return false
  const re = new RegExp(`(?:^|[^A-Z0-9])${escapeRegExp(shortId)}(?![0-9])`, 'i')
  return re.test(text)
}

async function tapdApiGet(path, token, params, signal) {
  const url = new URL(`${TAPD_API_BASE}${path}`)
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      url.searchParams.set(key, String(value))
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const resp = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json'
      },
      signal: controller.signal
    })
    const raw = await resp.text()
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      throw new Error(`TAPD API 返回非 JSON 响应 (HTTP ${resp.status})`)
    }
    if (!resp.ok || payload.status !== 1) {
      throw new Error(payload.info || `TAPD API 错误 (HTTP ${resp.status})`)
    }
    return payload.data
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function tapdApiPost(path, token, data, signal) {
  const url = `${TAPD_API_BASE}${path}`
  const form = new URLSearchParams()
  for (const [key, value] of Object.entries(data || {})) {
    if (value !== undefined && value !== null) {
      form.append(key, String(value))
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
  const onAbort = () => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8'
      },
      body: form.toString(),
      signal: controller.signal
    })
    const raw = await resp.text()
    let payload
    try {
      payload = JSON.parse(raw)
    } catch {
      throw new Error(`TAPD API 返回非 JSON 响应 (HTTP ${resp.status})`)
    }
    if (!resp.ok || payload.status !== 1) {
      throw new Error(payload.info || `TAPD API 错误 (HTTP ${resp.status})`)
    }
    return payload.data
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

async function fetchStatusMap(workspaceId, token, signal, force = false) {
  const cached = statusMapCache.get(workspaceId)
  if (!force && cached && Date.now() - cached.fetchedAt < STATUS_MAP_TTL_MS) {
    return cached.map
  }
  const data = await tapdApiGet(
    '/workflows/status_map',
    token,
    { workspace_id: workspaceId, type: 'story', system: 'story' },
    signal
  )
  const map = {}
  if (data && typeof data === 'object') {
    for (const [k, v] of Object.entries(data)) {
      if (typeof v === 'string' && v.trim()) {
        map[k] = v.trim()
      }
    }
  }
  statusMapCache.set(workspaceId, { fetchedAt: Date.now(), map })
  return map
}

async function fetchTerminalStatusKeys(workspaceId, token, statusMap, signal, force = false) {
  const cached = terminalStatusCache.get(workspaceId)
  if (!force && cached && Date.now() - cached.fetchedAt < STATUS_MAP_TTL_MS) {
    return cached.keys
  }
  const keys = new Set()
  try {
    const data = await tapdApiGet(
      '/workflows/last_steps',
      token,
      { workspace_id: workspaceId, system: 'story' },
      signal
    )
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      for (const k of Object.keys(data)) {
        if (k.trim()) keys.add(k.trim())
      }
    }
  } catch {}

  for (const [key, label] of Object.entries(statusMap || {})) {
    if (KNOWN_TERMINAL_STATUS_KEYS.has(key) || TERMINAL_LABEL_RE.test(label)) {
      keys.add(key)
    }
  }
  const list = [...keys]
  terminalStatusCache.set(workspaceId, { fetchedAt: Date.now(), keys: list })
  return list
}

async function fetchCurrentUser(token, signal) {
  if (!token) return null
  const cached = currentUserCache.get(token)
  if (cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
    return cached.user
  }
  try {
    const data = await tapdApiGet('/users/info', token, {}, signal)
    const nick = asString(data?.nick) || asString(data?.name)
    if (!nick) return null
    const user = {
      id: asString(data?.id),
      nick,
      name: asString(data?.name) || nick
    }
    currentUserCache.set(token, { fetchedAt: Date.now(), user })
    return user
  } catch {
    return null
  }
}

async function fetchStoryFieldsInfo(workspaceId, token, signal, force = false) {
  const cached = fieldsInfoCache.get(workspaceId)
  if (!force && cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
    return cached.fields
  }
  let fields = {}
  try {
    const data = await tapdApiGet(
      '/stories/get_fields_info',
      token,
      { workspace_id: workspaceId },
      signal
    )
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      fields = data
    }
  } catch {}
  fieldsInfoCache.set(workspaceId, { fetchedAt: Date.now(), fields })
  return fields
}

function findReleaseFieldKey(fieldsInfo) {
  for (const [key, meta] of Object.entries(fieldsInfo || {})) {
    const label = asString(meta?.label || meta?.name)
    if (label && RELEASE_FIELD_LABEL_RE.test(label)) {
      return key
    }
  }
  return null
}

async function fetchReleaseFieldKey(workspaceId, token, signal) {
  const fieldsInfo = await fetchStoryFieldsInfo(workspaceId, token, signal)
  return findReleaseFieldKey(fieldsInfo)
}

async function fetchWorkflowTransitions(workspaceId, workitemTypeId, token, signal, force = false) {
  const cacheKey = `${workspaceId}:${workitemTypeId || ''}`
  const cached = transitionsCache.get(cacheKey)
  if (!force && cached && Date.now() - cached.fetchedAt < 15 * 60 * 1000) {
    return cached.transitions
  }
  let transitions = []
  try {
    const params = { workspace_id: workspaceId, system: 'story' }
    if (workitemTypeId) params.workitem_type_id = workitemTypeId
    const data = await tapdApiGet('/workflows/all_transitions', token, params, signal)
    if (Array.isArray(data)) {
      transitions = data
    }
  } catch {}
  if (transitions.length === 0 && workitemTypeId) {
    return fetchWorkflowTransitions(workspaceId, '', token, signal, force)
  }
  transitionsCache.set(cacheKey, { fetchedAt: Date.now(), transitions })
  return transitions
}

async function fetchWorkspaceUsers(workspaceId, token, signal, force = false) {
  const cached = workspaceUsersCache.get(workspaceId)
  if (!force && cached && Date.now() - cached.fetchedAt < 30 * 60 * 1000) {
    return cached.users
  }
  let users = []
  try {
    const data = await tapdApiGet(
      '/workspaces/users',
      token,
      { workspace_id: workspaceId, fields: 'user' },
      signal
    )
    if (Array.isArray(data)) {
      const seen = new Set()
      for (const row of data) {
        const u = asString(row?.UserWorkspace?.user || row?.user)
        if (u && !seen.has(u)) {
          seen.add(u)
          users.push(u)
        }
      }
      users.sort((a, b) => a.localeCompare(b))
    }
  } catch {}
  workspaceUsersCache.set(workspaceId, { fetchedAt: Date.now(), users })
  return users
}

function normalizeFieldOptions(meta) {
  const raw = meta?.options
  if (!raw) return []
  if (Array.isArray(raw)) {
    return raw.map((v) => asString(v)).filter(Boolean)
  }
  if (typeof raw === 'object') {
    const entries = Object.entries(raw)
      .map(([k, v]) => ({ value: asString(k), label: asString(v) || asString(k) }))
      .filter((item) => item.value && item.value !== '为空' && item.value !== '不为空')
    return entries
  }
  return []
}

function mapRawStory(raw, wsConfig, statusMap, releaseFieldKey) {
  const id = asString(raw?.id)
  if (!id) return null
  const workspaceId = asString(raw.workspace_id) || wsConfig.workspaceId
  const shortId = formatShortId(id, workspaceId)
  const status = asString(raw.status)
  const plannedReleaseDate = releaseFieldKey ? asString(raw[releaseFieldKey]) : ''
  const due = asString(raw.due)
  const releaseDate = plannedReleaseDate || due || ''
  const releaseDateSource = plannedReleaseDate ? 'planned' : due ? 'due' : ''
  return {
    key: storyKeyOf(workspaceId, shortId),
    id,
    shortId,
    workspaceId,
    workitemTypeId: asString(raw.workitem_type_id),
    name: asString(raw.name) || shortId,
    description: htmlToPlainText(asString(raw.description)),
    status,
    statusLabel: statusMap[status] || status || '未知状态',
    owner: asString(raw.owner).replace(/;+$/g, ''),
    creator: asString(raw.creator),
    priority: asString(raw.priority),
    iterationId: asString(raw.iteration_id),
    begin: asString(raw.begin),
    due,
    plannedReleaseDate,
    releaseDate,
    releaseDateSource,
    created: asString(raw.created),
    modified: asString(raw.modified),
    url: buildStoryUrl(workspaceId, id, wsConfig.baseUrl),
    suggestedBranch: buildBranchName(shortId, asString(raw.name))
  }
}

function storyCardSummary(storyKey, story) {
  return {
    key: storyKey,
    id: story.id,
    shortId: story.shortId,
    workspaceId: story.workspaceId,
    workitemTypeId: story.workitemTypeId || '',
    name: story.name,
    status: story.status || '',
    statusLabel: story.statusLabel || '',
    owner: story.owner || '',
    releaseDate: story.releaseDate || '',
    releaseDateSource: story.releaseDateSource || '',
    plannedReleaseDate: story.plannedReleaseDate || '',
    due: story.due || '',
    url: story.url
  }
}

function buildDefaultStoryPrompt(story) {
  const lines = [
    `请基于以下 TAPD 需求进行开发：`,
    ``,
    `- 需求编号：${story.shortId} (Story ID: ${story.id})`,
    `- 需求标题：${story.name}`,
    `- 当前状态：${story.statusLabel}`,
    ...(story.owner ? [`- 负责人：${story.owner}`] : []),
    `- 需求链接：${story.url}`
  ]
  if (story.description) {
    lines.push('', '需求描述：', story.description.slice(0, 6000))
  }
  return lines.join('\n')
}

export default async function activate(orca) {
  async function readWorkspaceStore() {
    const raw = await orca.storage.get(STORAGE_WORKSPACES_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { activeWorkspaceId: null, workspaces: [] }
    }
    const workspaces = Array.isArray(raw.workspaces)
      ? raw.workspaces
          .filter((item) => item && typeof item === 'object' && /^\d+$/.test(asString(item.workspaceId)))
          .map((item) => ({
            workspaceId: asString(item.workspaceId),
            name: asString(item.name) || `TAPD ${asString(item.workspaceId)}`,
            baseUrl: normalizeWebBaseUrl(item.baseUrl),
            tokenSource: item.tokenSource === 'env' ? 'env' : 'stored',
            ownerOverride: asString(item.ownerOverride)
          }))
      : []
    const activeWorkspaceId =
      typeof raw.activeWorkspaceId === 'string' &&
      workspaces.some((ws) => ws.workspaceId === raw.activeWorkspaceId)
        ? raw.activeWorkspaceId
        : (workspaces[0]?.workspaceId ?? null)
    return { activeWorkspaceId, workspaces }
  }

  async function writeWorkspaceStore(store) {
    await orca.storage.set(STORAGE_WORKSPACES_KEY, toJsonValue(store))
  }

  async function readLinksStore() {
    const raw = await orca.storage.get(STORAGE_LINKS_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {}
    }
    return raw
  }

  async function writeLinksStore(links) {
    await orca.storage.set(STORAGE_LINKS_KEY, toJsonValue(links))
  }

  async function readOrderStore() {
    const raw = await orca.storage.get(STORAGE_ORDER_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { storyOrder: [], cardOrderByStory: {} }
    }
    return {
      storyOrder: Array.isArray(raw.storyOrder) ? raw.storyOrder.filter((x) => typeof x === 'string') : [],
      cardOrderByStory:
        raw.cardOrderByStory && typeof raw.cardOrderByStory === 'object' && !Array.isArray(raw.cardOrderByStory)
          ? raw.cardOrderByStory
          : {}
    }
  }

  async function writeOrderStore(order) {
    await orca.storage.set(STORAGE_ORDER_KEY, toJsonValue(order))
  }

  async function readPrefsStore() {
    const raw = await orca.storage.get(STORAGE_PREFS_KEY)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { storySort: 'release-asc' }
    }
    return {
      storySort: typeof raw.storySort === 'string' ? raw.storySort : 'release-asc'
    }
  }

  async function writePrefsStore(prefs) {
    await orca.storage.set(STORAGE_PREFS_KEY, toJsonValue(prefs))
  }

  function handlePanel(name, fn) {
    return orca.panels.handle(name, async (input, ctx) => {
      const result = await fn(input, ctx)
      return toJsonValue(result)
    })
  }

  async function resolveToken(ws) {
    if (ws.tokenSource === 'env') {
      return getEnvToken()
    }
    const saved = await orca.secrets.get(`token:${ws.workspaceId}`)
    return asString(saved) || getEnvToken()
  }

  async function getConnectionStatus() {
    const store = await readWorkspaceStore()
    const envInfo = resolveEnvTokenWithSource()
    const envTokenAvailable = envInfo.token !== null
    const usable = []
    for (const ws of store.workspaces) {
      const token = await resolveToken(ws)
      if (token) usable.push(ws)
    }
    const activeWs =
      usable.find((w) => w.workspaceId === store.activeWorkspaceId) ?? usable[0] ?? null
    let currentUser = null
    if (activeWs) {
      const token = await resolveToken(activeWs)
      if (token) {
        currentUser = await fetchCurrentUser(token)
      }
    }
    return {
      connected: usable.length > 0,
      workspaces: store.workspaces,
      activeWorkspaceId: activeWs?.workspaceId ?? store.activeWorkspaceId,
      envTokenAvailable,
      envTokenSource: envInfo.source,
      currentUser,
      effectiveOwner: activeWs?.ownerOverride || currentUser?.nick || ''
    }
  }

  async function resolveActiveWorkspace(workspaceId) {
    const store = await readWorkspaceStore()
    const targetId = asString(workspaceId) || store.activeWorkspaceId || store.workspaces[0]?.workspaceId
    const ws = store.workspaces.find((item) => item.workspaceId === targetId)
    if (!ws) {
      throw new Error('尚未连接 TAPD 项目，请先配置项目 Workspace ID 与 Token。')
    }
    const token = await resolveToken(ws)
    if (!token) {
      throw new Error(
        ws.tokenSource === 'env'
          ? '未检测到本地环境变量 TAPD_TOKEN，请检查环境或切换为手动输入 Token。'
          : `缺少项目 ${ws.workspaceId} 的 TAPD Token。`
      )
    }
    return { ws, token }
  }

  async function safeHostCall(method, params, fallback) {
    if (!orca.host.has(method)) return fallback
    try {
      return await orca.host.call(method, params)
    } catch (err) {
      orca.log(`[tapd-sessions] host call ${method} failed: ${err?.message || err}`)
      return fallback
    }
  }

  async function readOrcaSnapshot() {
    const [wsRes, projRes, sessRes, focusedRes, focusedAgentsRes] = await Promise.all([
      safeHostCall('workspace.list', { includeStatus: true }, { workspaces: [] }),
      safeHostCall('project.list', undefined, { projects: [] }),
      safeHostCall('agent.listSessions', { limit: 200 }, { sessions: [] }),
      safeHostCall('workspace.readContext', undefined, null),
      safeHostCall('agents.list', undefined, { agents: [] })
    ])

    const workspaces = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : []
    const projects = Array.isArray(projRes?.projects) ? projRes.projects : []
    const sessions = Array.isArray(sessRes?.sessions) ? sessRes.sessions : []
    const focusedAgents = Array.isArray(focusedAgentsRes?.agents) ? focusedAgentsRes.agents : []

    const activeAgentsByWorkspace = new Map()
    if (focusedRes?.workspaceId) {
      activeAgentsByWorkspace.set(focusedRes.workspaceId, focusedAgents)
    }

    // Fetch live agents for workspaces with open terminals so every running session gets its terminalId & live state.
    const candidateWorkspaces = workspaces
      .filter(
        (w) =>
          w.id !== focusedRes?.workspaceId &&
          (w.status?.state === 'working' ||
            w.status?.state === 'permission' ||
            w.status?.state === 'active' ||
            (w.status?.terminalCount ?? 0) > 0)
      )
      .slice(0, 48)

    if (orca.host.has('agents.list') && candidateWorkspaces.length > 0) {
      await Promise.all(
        candidateWorkspaces.map(async (w) => {
          const res = await safeHostCall('agents.list', { workspaceId: w.id }, { agents: [] })
          if (Array.isArray(res?.agents)) {
            activeAgentsByWorkspace.set(w.id, res.agents)
          }
        })
      )
    }

    return {
      workspaces,
      projects,
      sessions,
      focusedWorkspace: focusedRes,
      activeAgentsByWorkspace
    }
  }

  function normalizeLiveState(rawState, running) {
    if (rawState === 'working') return 'working'
    if (rawState === 'permission' || rawState === 'blocked') return 'blocked'
    if (rawState === 'waiting') return 'waiting'
    if (rawState === 'done') return 'done'
    if (running) return 'active'
    return 'history'
  }

  function buildSessionCardsForStories(storiesMap, linksStore, snapshot, orderStore = null) {
    const workspaceById = new Map(snapshot.workspaces.map((w) => [w.id, w]))
    const sessionById = new Map(snapshot.sessions.map((s) => [s.sessionId, s]))
    const projectById = new Map(snapshot.projects.map((p) => [p.id, p]))

    const allStoryKeys = new Set([...Object.keys(linksStore), ...storiesMap.keys()])
    const cardsByStory = {}
    const storyByWorkspaceId = {}
    let runningCount = 0
    let totalLinkedCards = 0

    for (const storyKey of allStoryKeys) {
      const linkEntry = linksStore[storyKey]
      const story = storiesMap.get(storyKey) || linkEntry?.story
      if (!story) continue

      const explicitWorkspaceIds = new Set(Array.isArray(linkEntry?.workspaceIds) ? linkEntry.workspaceIds : [])
      const explicitSessionIds = new Set(Array.isArray(linkEntry?.sessionIds) ? linkEntry.sessionIds : [])
      const dismissedWorkspaceIds = new Set(
        Array.isArray(linkEntry?.dismissedWorkspaceIds) ? linkEntry.dismissedWorkspaceIds : []
      )
      const dismissedSessionIds = new Set(
        Array.isArray(linkEntry?.dismissedSessionIds) ? linkEntry.dismissedSessionIds : []
      )
      const dismissedCardIds = new Set(
        Array.isArray(linkEntry?.dismissedCardIds) ? linkEntry.dismissedCardIds : []
      )

      const matchedWorkspaces = new Map()
      for (const wsId of explicitWorkspaceIds) {
        const ws = workspaceById.get(wsId)
        if (ws) matchedWorkspaces.set(ws.id, { workspace: ws, autoMatched: false })
      }
      for (const ws of snapshot.workspaces) {
        if (matchedWorkspaces.has(ws.id) || dismissedWorkspaceIds.has(ws.id)) continue
        if (textMentionsShortId(ws.branch, story.shortId) || textMentionsShortId(ws.name, story.shortId)) {
          matchedWorkspaces.set(ws.id, { workspace: ws, autoMatched: true })
        }
      }

      const cards = []
      const seenSessionIds = new Set()

      // 1) Only include currently active/running sessions (`session.running === true`)
      const candidateSessions = []
      for (const sId of explicitSessionIds) {
        const sess = sessionById.get(sId)
        if (sess && sess.running) {
          candidateSessions.push({ session: sess, autoMatched: false })
        }
      }
      for (const sess of snapshot.sessions) {
        if (!sess.running) continue
        if (explicitSessionIds.has(sess.sessionId) || dismissedSessionIds.has(sess.sessionId)) continue
        const wsMatch = sess.workspaceId ? matchedWorkspaces.get(sess.workspaceId) : null
        if (wsMatch) {
          candidateSessions.push({ session: sess, autoMatched: wsMatch.autoMatched })
        } else if (
          textMentionsShortId(sess.branch, story.shortId) ||
          textMentionsShortId(sess.title, story.shortId)
        ) {
          candidateSessions.push({ session: sess, autoMatched: true })
        }
      }

      const coveredWorkspaceIds = new Set()

      for (const { session, autoMatched } of candidateSessions) {
        if (seenSessionIds.has(session.sessionId)) continue
        const cardId = `session:${session.sessionId}`
        if (autoMatched && dismissedCardIds.has(cardId)) continue
        seenSessionIds.add(session.sessionId)
        const ws = session.workspaceId ? workspaceById.get(session.workspaceId) : null
        if (ws) {
          coveredWorkspaceIds.add(ws.id)
          if (!storyByWorkspaceId[ws.id]) storyByWorkspaceId[ws.id] = story
        }
        const liveAgents = ws ? snapshot.activeAgentsByWorkspace.get(ws.id) || [] : []
        const liveAgent =
          liveAgents.find((a) => a.sessionId && a.sessionId === session.sessionId) ||
          (session.running ? liveAgents.find((a) => a.agent === session.agent) : null)

        const liveState = normalizeLiveState(liveAgent?.state || (session.running ? ws?.status?.state : null), session.running)
        if (liveState === 'working' || liveState === 'waiting' || liveState === 'blocked') {
          runningCount += 1
        }
        const projectName = ws?.project || (ws?.projectId ? projectById.get(ws.projectId)?.name : null) || null
        const workspaceMissing = !ws && !liveAgent?.terminalId

        cards.push({
          cardId,
          kind: 'session',
          storyKey,
          story: storyCardSummary(storyKey, story),
          sessionId: session.sessionId,
          terminalId: liveAgent?.terminalId || null,
          agent: session.agent || liveAgent?.agent || 'agent',
          title: session.title || liveAgent?.title || ws?.name || `${story.shortId} 会话`,
          workspaceId: ws?.id || session.workspaceId || null,
          workspaceName: ws?.name || null,
          projectName,
          branch: session.branch || ws?.branch || null,
          liveState,
          running: Boolean(session.running || liveAgent),
          unread: Boolean(ws?.status?.unread),
          messageCount: session.messageCount ?? 0,
          totalTokens: session.totalTokens ?? 0,
          updatedAt: session.updatedAt || ws?.status?.lastActivityAt || linkEntry?.updatedAt || 0,
          autoMatched,
          workspaceMissing,
          canResume: Boolean(
            !session.running &&
              ws &&
              session.sessionId &&
              SUPPORTED_RESUME_AGENTS.has(session.agent)
          )
        })
      }

      // 2) Live agents or workspaces that don't yet have a recorded Agent Session History entry
      for (const [wsId, { workspace: ws, autoMatched }] of matchedWorkspaces.entries()) {
        if (!storyByWorkspaceId[wsId]) storyByWorkspaceId[wsId] = story
        const liveAgents = snapshot.activeAgentsByWorkspace.get(wsId) || []
        let addedLiveAgent = false
        for (const liveAgent of liveAgents) {
          if (liveAgent.sessionId && seenSessionIds.has(liveAgent.sessionId)) continue
          addedLiveAgent = true
          const liveState = normalizeLiveState(liveAgent.state, true)
          if (liveState === 'working' || liveState === 'waiting' || liveState === 'blocked') {
            runningCount += 1
          }
          cards.push({
            cardId: `live:${wsId}:${liveAgent.terminalId || liveAgent.agent || 'agent'}`,
            kind: 'session',
            storyKey,
            story: storyCardSummary(storyKey, story),
            sessionId: liveAgent.sessionId || null,
            terminalId: liveAgent.terminalId || null,
            agent: liveAgent.agent || 'agent',
            title: liveAgent.task?.title || liveAgent.title || ws.name || `${story.shortId} 会话`,
            workspaceId: ws.id,
            workspaceName: ws.name,
            projectName: ws.project || (ws.projectId ? projectById.get(ws.projectId)?.name : null) || null,
            branch: ws.branch || null,
            liveState,
            running: true,
            unread: Boolean(ws.status?.unread),
            messageCount: 0,
            totalTokens: 0,
            updatedAt: liveAgent.stateStartedAt || ws.status?.lastActivityAt || Date.now(),
            autoMatched,
            canResume: false
          })
        }

        if (!coveredWorkspaceIds.has(wsId) && !addedLiveAgent) {
          const liveState = normalizeLiveState(ws.status?.state, ws.status?.state === 'working' || ws.status?.state === 'active')
          if (liveState === 'working' || liveState === 'blocked') {
            runningCount += 1
          }
          cards.push({
            cardId: `workspace:${ws.id}`,
            kind: 'workspace',
            storyKey,
            story: storyCardSummary(storyKey, story),
            sessionId: null,
            terminalId: null,
            agent: null,
            title: ws.name || ws.branch || ws.path,
            workspaceId: ws.id,
            workspaceName: ws.name,
            projectName: ws.project || (ws.projectId ? projectById.get(ws.projectId)?.name : null) || null,
            branch: ws.branch || null,
            liveState: liveState === 'history' ? 'idle' : liveState,
            running: ws.status?.state === 'working' || ws.status?.state === 'active',
            unread: Boolean(ws.status?.unread),
            messageCount: 0,
            totalTokens: 0,
            updatedAt: ws.status?.lastActivityAt || linkEntry?.updatedAt || 0,
            autoMatched,
            workspaceMissing: false,
            canResume: false
          })
        }
      }

      // 3) Explicitly bound workspaces that no longer exist in Orca (allow user to inspect & unlink)
      for (const wsId of explicitWorkspaceIds) {
        if (workspaceById.has(wsId)) continue
        const cardId = `workspace:${wsId}`
        cards.push({
          cardId,
          kind: 'workspace',
          storyKey,
          story: storyCardSummary(storyKey, story),
          sessionId: null,
          terminalId: null,
          agent: null,
          title: wsId,
          workspaceId: wsId,
          workspaceName: null,
          projectName: null,
          branch: null,
          liveState: 'history',
          running: false,
          unread: false,
          messageCount: 0,
          totalTokens: 0,
          updatedAt: linkEntry?.updatedAt || 0,
          autoMatched: false,
          workspaceMissing: true,
          canResume: false
        })
      }

      const customCardOrder = Array.isArray(orderStore?.cardOrderByStory?.[storyKey])
        ? orderStore.cardOrderByStory[storyKey]
        : []
      const cardOrderIndex = new Map(customCardOrder.map((id, idx) => [id, idx]))

      cards.sort((a, b) => {
        const idxA = cardOrderIndex.has(a.cardId) ? cardOrderIndex.get(a.cardId) : Number.POSITIVE_INFINITY
        const idxB = cardOrderIndex.has(b.cardId) ? cardOrderIndex.get(b.cardId) : Number.POSITIVE_INFINITY
        if (idxA !== idxB) return idxA - idxB
        const rank = { working: 0, blocked: 1, waiting: 2, active: 3, done: 4, idle: 5, history: 6 }
        const diff = (rank[a.liveState] ?? 9) - (rank[b.liveState] ?? 9)
        return diff !== 0 ? diff : (b.updatedAt || 0) - (a.updatedAt || 0)
      })

      if (cards.length > 0) {
        cardsByStory[storyKey] = cards
        totalLinkedCards += cards.length
      }
    }

    const focusedStory = snapshot.focusedWorkspace?.workspaceId
      ? storyByWorkspaceId[snapshot.focusedWorkspace.workspaceId] || null
      : null

    return { cardsByStory, focusedStory, runningCount, totalLinkedCards }
  }

  async function refreshStatusBar() {
    try {
      const [links, snapshot] = await Promise.all([readLinksStore(), readOrcaSnapshot()])
      const { runningCount, totalLinkedCards } = buildSessionCardsForStories(
        cachedStoriesByKey,
        links,
        snapshot
      )
      const text =
        runningCount > 0
          ? `TAPD · ${runningCount} 进行中`
          : totalLinkedCards > 0
            ? `TAPD · ${totalLinkedCards} 会话`
            : 'TAPD'
      const tone = runningCount > 0 ? 'accent' : 'neutral'
      await safeHostCall('statusBar.update', {
        id: 'tapd-status',
        text,
        tone,
        tooltip: `TAPD 需求管理：${totalLinkedCards} 个关联会话卡片，${runningCount} 个进行中`
      })
    } catch (err) {
      orca.log(`[tapd-sessions] status bar update failed: ${err?.message || err}`)
    }
  }

  function schedulePanelNotify(reason) {
    if (notifyTimer) clearTimeout(notifyTimer)
    notifyTimer = setTimeout(() => {
      notifyTimer = null
      orca.panels.post('state.changed', { reason, at: Date.now() })
      void refreshStatusBar()
    }, 250)
  }

  // Branch override hook for workspaces created from TAPD stories
  orca.hooks.on('workspace.create.before', (event, next) => {
    const now = Date.now()
    for (const [k, entry] of pendingBranchOverrides.entries()) {
      if (now - entry.createdAt > 30_000) pendingBranchOverrides.delete(k)
    }
    const override = pendingBranchOverrides.get(`${event.projectId}::${event.name}`)
    if (override) {
      pendingBranchOverrides.delete(`${event.projectId}::${event.name}`)
      return next({ ...event, branch: override.branch })
    }
    return next()
  })

  orca.events.on('workspace.changed', () => schedulePanelNotify('workspace.changed'))
  orca.events.on('workspace.created', () => schedulePanelNotify('workspace.created'))
  orca.events.on('workspace.removed', () => schedulePanelNotify('workspace.removed'))
  orca.events.on('agent.status.changed', () => schedulePanelNotify('agent.status.changed'))

  orca.commands.register('tapd-sessions.refresh', async () => {
    await refreshStatusBar()
    orca.panels.post('state.changed', { reason: 'manual.refresh', at: Date.now() })
    return '已刷新 TAPD 需求与会话状态'
  })

  // Panel RPC handlers
  handlePanel('state.bootstrap', async () => {
    const [status, links, order, prefs, snapshot] = await Promise.all([
      getConnectionStatus(),
      readLinksStore(),
      readOrderStore(),
      readPrefsStore(),
      readOrcaSnapshot()
    ])
    const { cardsByStory, focusedStory, runningCount, totalLinkedCards } =
      buildSessionCardsForStories(cachedStoriesByKey, links, snapshot, order)

    const linkedStories = Object.entries(links)
      .map(([key, entry]) => {
        const story = cachedStoriesByKey.get(key) || entry?.story
        if (!story) return null
        return {
          ...story,
          cards: cardsByStory[key] || []
        }
      })
      .filter(Boolean)

    // Also include auto-matched stories that have cards even if not explicitly in links
    const linkedKeys = new Set(linkedStories.map((s) => s.key))
    for (const [key, cards] of Object.entries(cardsByStory)) {
      if (linkedKeys.has(key)) continue
      const story = cachedStoriesByKey.get(key) || cards[0]?.story
      if (story) {
        linkedStories.push({ ...story, cards })
      }
    }

    const activeSessions = snapshot.sessions.filter((s) => s.running)
    const activeWorkspaces = snapshot.workspaces.filter(
      (w) =>
        w.id === snapshot.focusedWorkspace?.workspaceId ||
        (w.status?.terminalCount ?? 0) > 0 ||
        w.status?.state === 'working' ||
        w.status?.state === 'permission' ||
        w.status?.state === 'active'
    )

    return {
      status,
      focusedWorkspace: snapshot.focusedWorkspace,
      focusedStory,
      projects: snapshot.projects.filter((p) => !p.hidden),
      workspaces: activeWorkspaces,
      sessions: activeSessions,
      cardsByStory,
      linkedStories,
      order,
      prefs,
      summary: { runningCount, totalLinkedCards }
    }
  })

  handlePanel('order.save', async (input) => {
    const current = await readOrderStore()
    const next = {
      storyOrder: Array.isArray(input?.storyOrder)
        ? input.storyOrder.filter((x) => typeof x === 'string')
        : current.storyOrder,
      cardOrderByStory: { ...current.cardOrderByStory }
    }
    if (typeof input?.storyKey === 'string' && Array.isArray(input?.cardIds)) {
      next.cardOrderByStory[input.storyKey] = input.cardIds.filter((x) => typeof x === 'string')
    }
    await writeOrderStore(next)
    return { ok: true, order: next }
  })

  handlePanel('prefs.save', async (input) => {
    const current = await readPrefsStore()
    const next = {
      ...current,
      ...(typeof input?.storySort === 'string' ? { storySort: input.storySort } : {})
    }
    await writePrefsStore(next)
    return { ok: true, prefs: next }
  })

  handlePanel('tapd.connect', async (input) => {
    const workspaceId = asString(input?.workspaceId)
    if (!/^\d+$/.test(workspaceId)) {
      return { ok: false, error: '请输入有效的数字项目 Workspace ID（例如 67817348）。' }
    }
    const useEnvToken = Boolean(input?.useEnvToken) || !asString(input?.apiToken)
    const token = useEnvToken ? getEnvToken() : asString(input?.apiToken)
    if (!token) {
      return { ok: false, error: '未提供 TAPD Token，且当前环境变量 TAPD_TOKEN 未设置。' }
    }
    try {
      await fetchStatusMap(workspaceId, token, undefined, true)
    } catch (err) {
      return { ok: false, error: err?.message || 'TAPD 鉴权或项目校验失败。' }
    }

    if (!useEnvToken) {
      await orca.secrets.set(`token:${workspaceId}`, token)
    }
    const store = await readWorkspaceStore()
    const nextWs = {
      workspaceId,
      name: asString(input?.name) || `TAPD ${workspaceId}`,
      baseUrl: normalizeWebBaseUrl(input?.baseUrl),
      tokenSource: useEnvToken ? 'env' : 'stored',
      ownerOverride: asString(input?.ownerOverride)
    }
    const nextStore = {
      activeWorkspaceId: workspaceId,
      workspaces: [...store.workspaces.filter((w) => w.workspaceId !== workspaceId), nextWs]
    }
    await writeWorkspaceStore(nextStore)
    const status = await getConnectionStatus()
    return { ok: true, workspace: nextWs, status }
  })

  handlePanel('tapd.disconnect', async (input) => {
    const workspaceId = asString(input?.workspaceId)
    const store = await readWorkspaceStore()
    const targets = workspaceId
      ? store.workspaces.filter((w) => w.workspaceId === workspaceId)
      : store.workspaces
    for (const target of targets) {
      statusMapCache.delete(target.workspaceId)
      await orca.secrets.delete(`token:${target.workspaceId}`).catch(() => {})
    }
    const remaining = workspaceId
      ? store.workspaces.filter((w) => w.workspaceId !== workspaceId)
      : []
    await writeWorkspaceStore({
      activeWorkspaceId:
        remaining.find((w) => w.workspaceId === store.activeWorkspaceId)?.workspaceId ??
        remaining[0]?.workspaceId ??
        null,
      workspaces: remaining
    })
    return getConnectionStatus()
  })

  handlePanel('tapd.selectWorkspace', async (input) => {
    const workspaceId = asString(input?.workspaceId)
    const store = await readWorkspaceStore()
    if (store.workspaces.some((w) => w.workspaceId === workspaceId)) {
      await writeWorkspaceStore({ ...store, activeWorkspaceId: workspaceId })
    }
    return getConnectionStatus()
  })

  handlePanel('tapd.listStories', async (input, ctx) => {
    const { ws, token } = await resolveActiveWorkspace(input?.workspaceId)
    const [statusMap, currentUser, releaseFieldKey] = await Promise.all([
      fetchStatusMap(ws.workspaceId, token, ctx.signal).catch(() => ({})),
      fetchCurrentUser(token, ctx.signal),
      fetchReleaseFieldKey(ws.workspaceId, token, ctx.signal)
    ])
    const terminalStatusKeys = await fetchTerminalStatusKeys(
      ws.workspaceId,
      token,
      statusMap,
      ctx.signal
    )
    const terminalSet = new Set(terminalStatusKeys)
    const effectiveOwner = ws.ownerOverride || currentUser?.nick || ''
    const scope = input?.scope === 'all' ? 'all' : 'my-todo'
    const storyFields = releaseFieldKey ? `${STORY_BASE_FIELDS},${releaseFieldKey}` : STORY_BASE_FIELDS

    const query = asString(input?.query)
    const explicitOwner = asString(input?.owner)
    const explicitStatus = asString(input?.status)
    const params = {
      workspace_id: ws.workspaceId,
      limit: Math.min(Math.max(1, Number(input?.limit) || 50), 200),
      page: Math.max(1, Number(input?.page) || 1),
      order: 'modified desc',
      fields: storyFields
    }

    if (scope === 'my-todo') {
      const targetOwner = explicitOwner || effectiveOwner
      if (targetOwner) {
        params.owner = targetOwner
      }
      if (explicitStatus && explicitStatus !== 'all') {
        params.status = explicitStatus
      } else {
        const openStatusKeys = Object.keys(statusMap).filter((k) => !terminalSet.has(k))
        if (openStatusKeys.length > 0) {
          params.status = openStatusKeys.join('|')
        }
      }
    } else {
      if (explicitOwner) params.owner = explicitOwner
      if (explicitStatus && explicitStatus !== 'all') params.status = explicitStatus
    }

    if (query) {
      if (/^ID\d{4,12}$/i.test(query) || /^\d{5,24}$/.test(query)) {
        params.id = expandStoryId(query, ws.workspaceId)
      } else {
        params.name = query
      }
    }

    const rows = await tapdApiGet('/stories', token, params, ctx.signal)
    let stories = Array.isArray(rows)
      ? rows
          .map((row) => (row?.Story ? mapRawStory(row.Story, ws, statusMap, releaseFieldKey) : null))
          .filter(Boolean)
      : []

    if (scope === 'my-todo' && (!explicitStatus || explicitStatus === 'all')) {
      stories = stories.filter((s) => !terminalSet.has(s.status))
    }

    for (const story of stories) {
      cachedStoriesByKey.set(story.key, story)
    }

    const [links, order, snapshot] = await Promise.all([
      readLinksStore(),
      readOrderStore(),
      readOrcaSnapshot()
    ])
    const { cardsByStory, focusedStory, runningCount, totalLinkedCards } =
      buildSessionCardsForStories(cachedStoriesByKey, links, snapshot, order)

    void refreshStatusBar()
    return {
      stories,
      statusMap,
      terminalStatusKeys,
      currentUser,
      effectiveOwner,
      scope,
      order,
      cardsByStory,
      focusedStory,
      summary: { runningCount, totalLinkedCards }
    }
  })

  handlePanel('tapd.getTransitions', async (input, ctx) => {
    const { ws, token } = await resolveActiveWorkspace(input?.workspaceId)
    const fullStoryId = expandStoryId(input?.storyId, ws.workspaceId)
    if (!fullStoryId) {
      throw new Error('缺少 TAPD 需求 ID。')
    }

    const [statusMap, fieldsInfo, workspaceUsers, currentUser, storyRows] = await Promise.all([
      fetchStatusMap(ws.workspaceId, token, ctx.signal),
      fetchStoryFieldsInfo(ws.workspaceId, token, ctx.signal),
      fetchWorkspaceUsers(ws.workspaceId, token, ctx.signal),
      fetchCurrentUser(token, ctx.signal),
      tapdApiGet('/stories', token, { workspace_id: ws.workspaceId, id: fullStoryId }, ctx.signal)
    ])

    const rawStory = Array.isArray(storyRows) ? storyRows[0]?.Story : null
    if (!rawStory) {
      throw new Error(`未找到 TAPD 需求：${fullStoryId}`)
    }

    const releaseFieldKey = findReleaseFieldKey(fieldsInfo)
    const story = mapRawStory(rawStory, ws, statusMap, releaseFieldKey)
    if (!story) {
      throw new Error(`无法解析 TAPD 需求：${fullStoryId}`)
    }
    cachedStoriesByKey.set(story.key, story)

    const transitions = await fetchWorkflowTransitions(
      ws.workspaceId,
      story.workitemTypeId,
      token,
      ctx.signal
    )

    const nextTransitions = []
    const seenNext = new Set()
    for (const item of transitions) {
      const prev = asString(item?.StepPrevious)
      const next = asString(item?.StepNext)
      if (prev !== story.status || !next || next === story.status || seenNext.has(next)) continue
      if (!Object.prototype.hasOwnProperty.call(statusMap, next)) continue
      seenNext.add(next)

      const rawAppend = Array.isArray(item?.Appendfield) ? item.Appendfield : []
      let defaultComment = ''
      const appendFields = []
      const seenFields = new Set()

      for (const af of rawAppend) {
        const fieldName = asString(af?.FieldName)
        if (!fieldName || seenFields.has(fieldName)) continue
        seenFields.add(fieldName)

        if (fieldName === 'remarks') {
          const defObj = Array.isArray(af?.DefaultValue) ? af.DefaultValue[0] : null
          const defHtml = asString(defObj?.Value)
          if (defHtml) {
            defaultComment = htmlToPlainText(defHtml)
          }
          continue
        }
        if (RESERVED_TRANSITION_FIELDS.has(fieldName)) continue

        const meta = fieldsInfo[fieldName]
        if (!meta || meta.readonly || meta.is_formula_field) continue

        appendFields.push({
          fieldName,
          label: asString(af?.FieldLabel) || asString(meta.label) || fieldName,
          required: asString(af?.Notnull).toLowerCase() === 'yes',
          htmlType: asString(meta.html_type) || 'input',
          options: normalizeFieldOptions(meta),
          memo: asString(meta.memo),
          currentValue: asString(rawStory[fieldName]).replace(/;+$/g, '')
        })
      }

      nextTransitions.push({
        status: next,
        label: statusMap[next],
        appendFields,
        defaultComment
      })
    }

    const allStatuses = Object.entries(statusMap)
      .filter(([key]) => key !== story.status)
      .map(([key, label]) => ({
        status: key,
        label,
        isWorkflowNext: seenNext.has(key)
      }))

    const effectiveOwner = ws.ownerOverride || currentUser?.nick || ''

    return {
      story,
      statusMap,
      nextTransitions,
      allStatuses,
      workspaceUsers,
      effectiveOwner
    }
  })

  handlePanel('tapd.transitionStory', async (input, ctx) => {
    const { ws, token } = await resolveActiveWorkspace(input?.workspaceId)
    const fullStoryId = expandStoryId(input?.storyId, ws.workspaceId)
    const targetStatus = asString(input?.targetStatus)
    if (!fullStoryId) {
      throw new Error('缺少 TAPD 需求 ID。')
    }
    if (!targetStatus) {
      throw new Error('请选择目标流转状态。')
    }

    const [statusMap, fieldsInfo, currentUser] = await Promise.all([
      fetchStatusMap(ws.workspaceId, token, ctx.signal),
      fetchStoryFieldsInfo(ws.workspaceId, token, ctx.signal),
      fetchCurrentUser(token, ctx.signal)
    ])

    // Strict validation: never send arbitrary or unverified status keys to TAPD
    if (!Object.prototype.hasOwnProperty.call(statusMap, targetStatus)) {
      throw new Error(`无效的目标状态 (${targetStatus})，请从当前项目的工作流状态中选择。`)
    }

    const postData = {
      workspace_id: ws.workspaceId,
      id: fullStoryId,
      status: targetStatus
    }

    if (typeof input?.owner === 'string' && input.owner.trim() !== '') {
      postData.owner = input.owner.trim()
    }

    const extraFields = input?.extraFields
    if (extraFields && typeof extraFields === 'object' && !Array.isArray(extraFields)) {
      for (const [fieldKey, rawVal] of Object.entries(extraFields)) {
        if (RESERVED_TRANSITION_FIELDS.has(fieldKey)) continue
        const meta = fieldsInfo[fieldKey]
        if (!meta || meta.readonly || meta.is_formula_field) continue
        const val = asString(rawVal)
        if (val !== '') {
          postData[fieldKey] = val
        }
      }
    }

    const updateRes = await tapdApiPost('/stories', token, postData, ctx.signal)
    let rawUpdated = updateRes?.Story || null
    if (!rawUpdated || !rawUpdated.id) {
      const refetch = await tapdApiGet(
        '/stories',
        token,
        { workspace_id: ws.workspaceId, id: fullStoryId },
        ctx.signal
      )
      rawUpdated = Array.isArray(refetch) ? refetch[0]?.Story : null
    }

    const releaseFieldKey = findReleaseFieldKey(fieldsInfo)
    const updatedStory = rawUpdated
      ? mapRawStory(rawUpdated, ws, statusMap, releaseFieldKey)
      : null
    if (!updatedStory) {
      throw new Error('状态已提交，但未能读取更新后的需求详情。')
    }

    let commentAdded = false
    let commentError = null
    const commentText = asString(input?.comment)
    if (commentText) {
      try {
        const commentPayload = {
          workspace_id: ws.workspaceId,
          entry_type: 'stories',
          entry_id: fullStoryId,
          description: plainTextToCommentHtml(commentText)
        }
        const author = ws.ownerOverride || currentUser?.nick || ''
        if (author) commentPayload.author = author
        await tapdApiPost('/comments', token, commentPayload, ctx.signal)
        commentAdded = true
      } catch (err) {
        commentError = err?.message || '流转评论写入失败'
      }
    }

    cachedStoriesByKey.set(updatedStory.key, updatedStory)
    const links = await readLinksStore()
    if (links[updatedStory.key]) {
      links[updatedStory.key] = {
        ...links[updatedStory.key],
        story: {
          ...(links[updatedStory.key].story || {}),
          ...updatedStory
        },
        updatedAt: Date.now()
      }
      await writeLinksStore(links)
    }

    const [order, snapshot] = await Promise.all([readOrderStore(), readOrcaSnapshot()])
    const { cardsByStory, focusedStory, runningCount, totalLinkedCards } =
      buildSessionCardsForStories(cachedStoriesByKey, links, snapshot, order)
    void refreshStatusBar()

    return {
      ok: true,
      story: updatedStory,
      commentAdded,
      commentError,
      cardsByStory,
      focusedStory,
      summary: { runningCount, totalLinkedCards }
    }
  })

  handlePanel('links.bind', async (input) => {
    const story = input?.story
    if (!story?.workspaceId || !story?.shortId) {
      throw new Error('缺少 TAPD 需求信息。')
    }
    const key = storyKeyOf(story.workspaceId, story.shortId)
    const links = await readLinksStore()
    const existing = links[key] || { story, workspaceIds: [], sessionIds: [], updatedAt: Date.now() }
    const workspaceIds = new Set(Array.isArray(existing.workspaceIds) ? existing.workspaceIds : [])
    const sessionIds = new Set(Array.isArray(existing.sessionIds) ? existing.sessionIds : [])
    const dismissedWorkspaceIds = new Set(
      Array.isArray(existing.dismissedWorkspaceIds) ? existing.dismissedWorkspaceIds : []
    )
    const dismissedSessionIds = new Set(
      Array.isArray(existing.dismissedSessionIds) ? existing.dismissedSessionIds : []
    )
    const dismissedCardIds = new Set(
      Array.isArray(existing.dismissedCardIds) ? existing.dismissedCardIds : []
    )

    const bindWsId = asString(input?.workspaceId)
    const bindSessId = asString(input?.sessionId)
    if (bindWsId) {
      workspaceIds.add(bindWsId)
      dismissedWorkspaceIds.delete(bindWsId)
      dismissedCardIds.delete(`workspace:${bindWsId}`)
    }
    if (bindSessId) {
      sessionIds.add(bindSessId)
      dismissedSessionIds.delete(bindSessId)
      dismissedCardIds.delete(`session:${bindSessId}`)
    }

    links[key] = {
      story: {
        key,
        id: story.id,
        shortId: formatShortId(story.shortId, story.workspaceId),
        workspaceId: story.workspaceId,
        name: story.name,
        description: story.description || '',
        status: story.status || '',
        statusLabel: story.statusLabel || '',
        owner: story.owner || '',
        creator: story.creator || '',
        url: story.url || buildStoryUrl(story.workspaceId, story.id),
        suggestedBranch: story.suggestedBranch || buildBranchName(story.shortId, story.name)
      },
      workspaceIds: [...workspaceIds],
      sessionIds: [...sessionIds],
      dismissedWorkspaceIds: [...dismissedWorkspaceIds],
      dismissedSessionIds: [...dismissedSessionIds],
      dismissedCardIds: [...dismissedCardIds],
      updatedAt: Date.now()
    }
    cachedStoriesByKey.set(key, links[key].story)
    await writeLinksStore(links)
    void refreshStatusBar()
    return { ok: true }
  })

  handlePanel('links.unbind', async (input) => {
    const storyKey = asString(input?.storyKey)
    if (!storyKey) return { ok: true }
    const links = await readLinksStore()
    const existing = links[storyKey] || {
      story: cachedStoriesByKey.get(storyKey) || input?.story || null,
      workspaceIds: [],
      sessionIds: [],
      dismissedWorkspaceIds: [],
      dismissedSessionIds: [],
      dismissedCardIds: [],
      updatedAt: Date.now()
    }

    const wsId = asString(input?.workspaceId)
    const sessId = asString(input?.sessionId)
    const cardId = asString(input?.cardId)
    const autoMatched = Boolean(input?.autoMatched)

    const nextWs = (existing.workspaceIds || []).filter((id) => !wsId || id !== wsId)
    const nextSess = (existing.sessionIds || []).filter((id) => !sessId || id !== sessId)
    const dismissedWorkspaceIds = new Set(
      Array.isArray(existing.dismissedWorkspaceIds) ? existing.dismissedWorkspaceIds : []
    )
    const dismissedSessionIds = new Set(
      Array.isArray(existing.dismissedSessionIds) ? existing.dismissedSessionIds : []
    )
    const dismissedCardIds = new Set(
      Array.isArray(existing.dismissedCardIds) ? existing.dismissedCardIds : []
    )

    // Always record dismissal for the unbound target so branch/name auto-match doesn't immediately re-add it.
    if (sessId) {
      dismissedSessionIds.add(sessId)
      dismissedCardIds.add(`session:${sessId}`)
    }
    if (wsId && (!sessId || autoMatched)) {
      dismissedWorkspaceIds.add(wsId)
      dismissedCardIds.add(`workspace:${wsId}`)
    }
    if (cardId) {
      dismissedCardIds.add(cardId)
    }

    if (
      nextWs.length === 0 &&
      nextSess.length === 0 &&
      dismissedWorkspaceIds.size === 0 &&
      dismissedSessionIds.size === 0 &&
      dismissedCardIds.size === 0
    ) {
      delete links[storyKey]
    } else {
      links[storyKey] = {
        ...existing,
        workspaceIds: nextWs,
        sessionIds: nextSess,
        dismissedWorkspaceIds: [...dismissedWorkspaceIds],
        dismissedSessionIds: [...dismissedSessionIds],
        dismissedCardIds: [...dismissedCardIds],
        updatedAt: Date.now()
      }
    }
    await writeLinksStore(links)
    void refreshStatusBar()
    return { ok: true }
  })

  handlePanel('session.open', async (input) => {
    const terminalId = asString(input?.terminalId)
    const workspaceId = asString(input?.workspaceId)
    const sessionId = asString(input?.sessionId)
    const agent = asString(input?.agent)
    const resume = Boolean(input?.resume)

    if (terminalId && orca.host.has('terminal.focus')) {
      try {
        const res = await orca.host.call('terminal.focus', { terminalId })
        if (res?.focused) return { ok: true, mode: 'terminal.focus' }
      } catch {}
    }

    if (resume && workspaceId && sessionId && SUPPORTED_RESUME_AGENTS.has(agent) && orca.host.has('agent.resume')) {
      await orca.host.call('workspace.open', { workspaceId })
      const resumed = await orca.host.call('agent.resume', { workspaceId, agent, sessionId })
      if (resumed?.terminalId && orca.host.has('terminal.focus')) {
        await safeHostCall('terminal.focus', { terminalId: resumed.terminalId })
      }
      return { ok: true, mode: 'agent.resume', terminalId: resumed?.terminalId }
    }

    if (workspaceId && orca.host.has('workspace.open')) {
      await orca.host.call('workspace.open', { workspaceId })
      return { ok: true, mode: 'workspace.open' }
    }

    throw new Error('找不到可打开的目标工作区或会话。')
  })

  handlePanel('session.createFromStory', async (input) => {
    const story = input?.story
    const projectId = asString(input?.projectId)
    if (!story?.workspaceId || !story?.shortId) {
      throw new Error('缺少 TAPD 需求信息。')
    }
    if (!projectId) {
      throw new Error('请先选择一个本地 Git 项目。')
    }

    const hostId = asString(input?.hostId) || undefined
    const agent = asString(input?.agent) || undefined
    const workspaceName = asString(input?.workspaceName) || `${story.shortId} ${story.name}`.slice(0, 60)
    const branchName = asString(input?.branchName) || buildBranchName(story.shortId, story.name)
    const prompt = asString(input?.prompt) || buildDefaultStoryPrompt(story)

    pendingBranchOverrides.set(`${projectId}::${workspaceName}`, {
      branch: branchName,
      createdAt: Date.now()
    })

    let created
    try {
      created = await orca.host.call('workspace.create', {
        projectId,
        ...(hostId ? { hostId } : {}),
        name: workspaceName,
        ...(agent && agent !== 'none' ? { agent, prompt } : {}),
        open: true
      })
    } finally {
      pendingBranchOverrides.delete(`${projectId}::${workspaceName}`)
    }

    if (created?.workspaceId) {
      const key = storyKeyOf(story.workspaceId, story.shortId)
      const links = await readLinksStore()
      const existing = links[key] || { story, workspaceIds: [], sessionIds: [], updatedAt: Date.now() }
      const workspaceIds = new Set(Array.isArray(existing.workspaceIds) ? existing.workspaceIds : [])
      workspaceIds.add(created.workspaceId)
      links[key] = {
        story: {
          ...story,
          key
        },
        workspaceIds: [...workspaceIds],
        sessionIds: Array.isArray(existing.sessionIds) ? existing.sessionIds : [],
        updatedAt: Date.now()
      }
      cachedStoriesByKey.set(key, links[key].story)
      await writeLinksStore(links)
      void refreshStatusBar()
    }

    return { ok: true, workspaceId: created?.workspaceId, terminalId: created?.terminalId }
  })

  void refreshStatusBar()
}

export async function deactivate() {
  if (notifyTimer) {
    clearTimeout(notifyTimer)
    notifyTimer = null
  }
}
