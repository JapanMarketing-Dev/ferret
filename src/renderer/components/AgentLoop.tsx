import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Code2,
  Copy,
  Crown,
  ExternalLink,
  Eye,
  FileText,
  FolderOpen,
  Globe,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  ShieldCheck,
  SkipForward,
  Sparkles,
  Square,
  Target,
  Terminal,
  Trash2,
  X,
  XCircle
} from 'lucide-react'
import { summarizeAcceptance, type LoopMode } from '@shared/agentLoopAcceptance'
import {
  AGENT_LOOP_LIMITS,
  DEFAULT_AGENT_LOOP_CONFIG,
  DEFAULT_AGENT_LOOP_PROMPT,
  DEFAULT_DETERMINISTIC_TOOLS,
  RECOMMENDED_EFFICIENCY_STRATEGY,
  computeRunQualityPassRate,
  defaultModelForAgent,
  formatModelDisplay,
  isLoopRunning,
  mergedBenchmarks,
  modelsForAgent,
  roundStepArtifactPath,
  sanitizeBenchmarkUrl,
  summarizeLiveAgentActivity,
  summarizeRunProgress,
  type AgentLoopConfig,
  type AgentLoopState,
  type LoopChromeReviewCadence,
  type LoopDeterministicToolId,
  type LoopDocRequest,
  type LoopExecutionEngine,
  type LoopExecutionMode,
  type LoopGitCheckpointMode,
  type LoopLiveLog,
  type LoopModelOption,
  type LoopRole,
  type LoopRound,
  type LoopRoundDelta,
  type LoopRun,
  type LoopSecurityMode,
  type LoopStatus,
  type LoopValueRequirement
} from '@shared/agentLoop'
import type { AgentOption, TuiAgent } from '@shared/types'
import { Badge, Button, EmptyState, IconButton, Spinner, useToast, type BadgeTone } from '../ui'
import { AgentIcon } from './AgentIcon'
import { useT } from '../lib/i18n'
import { errorMessage } from '../lib/errors'
import { acquireTerminal, releaseTerminal } from '../terminal/terminalClient'
import '../styles/agentLoop.css'

const STATUS_TONE: Record<LoopStatus, BadgeTone> = {
  idle: 'neutral',
  collecting: 'brand',
  reviewing: 'brand',
  reviewing_and_security: 'brand',
  triaging: 'brand',
  implementing: 'brand',
  security: 'brand',
  awaiting_approval: 'warning',
  approved: 'success',
  max_rounds: 'warning',
  time_limit: 'warning',
  quota_exhausted: 'danger',
  stopped: 'neutral',
  error: 'danger'
}

const CUSTOM_MODEL_SENTINEL = '__custom__'

const ROLE_ICON: Record<LoopRole, typeof Sparkles> = {
  main: Crown,
  reviewer: Sparkles,
  implementer: Code2,
  security: ShieldCheck
}

export function AgentLoop({
  state,
  liveLog,
  liveLogs,
  folderPath,
  onOpenBrowser,
  onOpenFile
}: {
  state: AgentLoopState
  liveLog: LoopLiveLog | null
  liveLogs?: LoopLiveLog[]
  folderPath: string | null
  onOpenBrowser?: () => void
  onOpenFile?: (relPath: string) => void
}) {
  const t = useT()
  const toast = useToast()
  const [agents, setAgents] = useState<AgentOption[]>([])
  const [draft, setDraft] = useState<AgentLoopConfig>(state.config)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const [showAdvancedSetup, setShowAdvancedSetup] = useState(false)
  const [showValuesDetail, setShowValuesDetail] = useState(false)
  const [bmLabel, setBmLabel] = useState('')
  const [bmUrl, setBmUrl] = useState('')
  const [bmNote, setBmNote] = useState('')
  const [newValueReq, setNewValueReq] = useState('')
  const [editingPrompt, setEditingPrompt] = useState(false)
  const [globalPromptDraft, setGlobalPromptDraft] = useState(state.defaultPrompt ?? DEFAULT_AGENT_LOOP_PROMPT)
  const [customModelRoles, setCustomModelRoles] = useState<Partial<Record<LoopRole | 'fallback', boolean>>>({})
  const [refreshingModels, setRefreshingModels] = useState(false)
  const [steerText, setSteerText] = useState('')
  const [questionNotes, setQuestionNotes] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [lightbox, setLightbox] = useState<string | null>(null)
  const [logPreview, setLogPreview] = useState<{ title: string; relPath: string; text: string } | null>(null)

  useEffect(() => {
    setDraft(state.config)
  }, [state.config, state.projectRoot])

  useEffect(() => {
    setGlobalPromptDraft(state.defaultPrompt ?? DEFAULT_AGENT_LOOP_PROMPT)
  }, [state.defaultPrompt])

  useEffect(() => {
    void window.ade.invoke('agents:list', false).then(setAgents).catch(() => undefined)
  }, [])

  useEffect(() => {
    if (state.activeRunId && !creatingNew) {
      setSelectedRunId(state.activeRunId)
    }
  }, [state.activeRunId, creatingNew])

  const selectedRun: LoopRun | null = useMemo(() => {
    if (creatingNew) return null
    if (selectedRunId) {
      const hit = state.runs.find((r) => r.id === selectedRunId)
      if (hit) return hit
    }
    return state.runs[0] ?? null
  }, [creatingNew, selectedRunId, state.runs])

  const allBenchmarks = useMemo(
    () => mergedBenchmarks(state.projectBenchmarks, draft.benchmarks),
    [state.projectBenchmarks, draft.benchmarks]
  )

  const lessonsCount = useMemo(
    () => state.lessons.split(/\r?\n/).filter((l) => l.trim().startsWith('- ')).length,
    [state.lessons]
  )

  const agentInstalledMap = useMemo(() => {
    const map = new Map<string, boolean>()
    for (const opt of agents) map.set(opt.id, opt.installed)
    return map
  }, [agents])

  const anyRunning = state.runs.some((r) => isLoopRunning(r.status))

  if (!folderPath) {
    return (
      <div className="aloop aloop--empty" data-testid="agent-loop">
        <EmptyState title={t('agentLoop.noProject.title')} description={t('agentLoop.noProject.description')} />
      </div>
    )
  }

  const persistDraft = (next: AgentLoopConfig) => {
    setDraft(next)
    void window.ade.invoke('agentLoop:saveConfig', next).catch(() => undefined)
  }

  const updateRole = (role: LoopRole, patch: Partial<AgentLoopConfig['roles'][LoopRole]>) => {
    persistDraft({
      ...draft,
      roles: {
        ...draft.roles,
        [role]: { ...draft.roles[role], ...patch }
      }
    })
  }

  const changeRoleAgent = (role: LoopRole, nextAgent: TuiAgent) => {
    setCustomModelRoles((prev) => ({ ...prev, [role]: false }))
    updateRole(role, {
      agent: nextAgent,
      model: defaultModelForAgent(nextAgent, state.agentModels)
    })
  }

  const refreshModels = async () => {
    setRefreshingModels(true)
    try {
      await window.ade.invoke('agentLoop:refreshModels')
    } catch {
      // ignore
    } finally {
      setRefreshingModels(false)
    }
  }

  const saveGlobalPrompt = async () => {
    try {
      await window.ade.invoke('settings:agentLoopPrompt', globalPromptDraft.trim())
      setEditingPrompt(false)
      toast({ tone: 'success', message: t('agentLoop.prompt.saved') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    }
  }

  const resetGlobalPrompt = async () => {
    setGlobalPromptDraft(DEFAULT_AGENT_LOOP_PROMPT)
    try {
      await window.ade.invoke('settings:agentLoopPrompt', '')
      toast({ tone: 'info', message: t('agentLoop.prompt.saved') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    }
  }

  const addValueRequirements = (raw: string) => {
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*•・\d.)\s]+/, '').trim())
      .filter(Boolean)
    if (lines.length === 0) return
    const existing = draft.valueRequirements ?? []
    let seq = existing.length
    const additions: LoopValueRequirement[] = []
    for (const line of lines) {
      if (existing.length + additions.length >= AGENT_LOOP_LIMITS.maxValueRequirements) break
      seq += 1
      let id = `V${seq}`
      while (existing.some((v) => v.id === id) || additions.some((v) => v.id === id)) {
        seq += 1
        id = `V${seq}`
      }
      additions.push({ id, text: line.slice(0, AGENT_LOOP_LIMITS.maxValueReqChars), status: 'pending' })
    }
    if (additions.length === 0) return
    persistDraft({ ...draft, valueRequirements: [...existing, ...additions] })
    setNewValueReq('')
  }

  const updateValueReqText = (id: string, text: string) => {
    persistDraft({
      ...draft,
      valueRequirements: (draft.valueRequirements ?? []).map((v) => (v.id === id ? { ...v, text } : v))
    })
  }

  const removeValueReq = (id: string) => {
    persistDraft({
      ...draft,
      valueRequirements: (draft.valueRequirements ?? []).filter((v) => v.id !== id)
    })
  }

  const addBenchmark = () => {
    const url = sanitizeBenchmarkUrl(bmUrl)
    if (!url) {
      toast({ tone: 'warning', message: t('agentLoop.benchmarks.invalidUrl') })
      return
    }
    const label = bmLabel.trim() || new URL(url).hostname.replace(/^www\./, '')
    const exploreNote = bmNote.trim() || undefined
    persistDraft({
      ...draft,
      benchmarks: [
        ...draft.benchmarks.filter((b) => b.url !== url),
        { id: `bm-${Date.now().toString(36)}`, label, url, ...(exploreNote ? { exploreNote } : {}) }
      ]
    })
    setBmLabel('')
    setBmUrl('')
    setBmNote('')
  }

  const removeBenchmark = (url: string) => {
    persistDraft({ ...draft, benchmarks: draft.benchmarks.filter((b) => b.url !== url) })
  }

  const openBenchmarkInChrome = async (url: string) => {
    const res = await window.ade.invoke('agentLoop:openInChrome', url).catch((err) => ({ ok: false, message: errorMessage(err) }))
    if (res.ok) toast({ tone: 'info', message: t('agentLoop.benchmarks.openedChrome') })
    else toast({ tone: 'warning', message: res.message || t('agentLoop.benchmarks.invalidUrl') })
  }

  const openAllBenchmarksInChrome = async () => {
    for (const bm of allBenchmarks) {
      await window.ade.invoke('agentLoop:openInChrome', bm.url).catch(() => undefined)
    }
    toast({ tone: 'info', message: t('agentLoop.benchmarks.openedChrome') })
  }

  const openBenchmarkInBrowser = async (url: string) => {
    const res = await window.ade.invoke('agentLoop:captureUrl', url).catch((err) => ({ ok: false, message: errorMessage(err) }))
    if (res.ok) onOpenBrowser?.()
    else toast({ tone: 'warning', message: res.message || t('agentLoop.benchmarks.invalidUrl') })
  }

  const startLoop = async () => {
    setBusy(true)
    try {
      const next = await window.ade.invoke('agentLoop:start', draft)
      setCreatingNew(false)
      if (next.activeRunId) setSelectedRunId(next.activeRunId)
      toast({ tone: 'success', message: t('agentLoop.toast.started') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const stopLoop = async () => {
    setBusy(true)
    try {
      await window.ade.invoke('agentLoop:stop')
      toast({ tone: 'info', message: t('agentLoop.toast.stopped') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const continueRun = async (runId: string) => {
    setBusy(true)
    try {
      const note = steerText.trim() || undefined
      await window.ade.invoke('agentLoop:continue', runId, note)
      if (note) setSteerText('')
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const resumeRun = async (runId: string) => {
    setBusy(true)
    try {
      const note = steerText.trim() || undefined
      const next = await window.ade.invoke('agentLoop:resume', runId, { extraRounds: 5, note })
      if (note) setSteerText('')
      setCreatingNew(false)
      if (next.activeRunId) setSelectedRunId(next.activeRunId)
      toast({ tone: 'success', message: t('agentLoop.toast.resumed') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const approveRun = async (runId: string) => {
    setBusy(true)
    try {
      const note = steerText.trim() || undefined
      await window.ade.invoke('agentLoop:approve', runId, note)
      if (note) setSteerText('')
      toast({ tone: 'success', message: t('agentLoop.toast.approved') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const answerQuestion = async (questionId: string, answer: string) => {
    if (!answer.trim()) return
    setBusy(true)
    try {
      await window.ade.invoke('agentLoop:answerQuestion', questionId, answer.trim())
      setQuestionNotes((prev) => ({ ...prev, [questionId]: '' }))
      toast({ tone: 'success', message: t('agentLoop.questions.answered') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const sendSteer = async () => {
    if (!selectedRun || !steerText.trim()) return
    setBusy(true)
    try {
      await window.ade.invoke('agentLoop:steer', selectedRun.id, steerText.trim())
      setSteerText('')
      toast({ tone: 'success', message: t('agentLoop.toast.steered') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const startFollowUp = async () => {
    if (!selectedRun || !steerText.trim() || anyRunning) return
    setBusy(true)
    try {
      const next = await window.ade.invoke('agentLoop:followUp', selectedRun.id, steerText.trim())
      setSteerText('')
      setCreatingNew(false)
      if (next.activeRunId) setSelectedRunId(next.activeRunId)
      toast({ tone: 'success', message: t('agentLoop.toast.followUp') })
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    } finally {
      setBusy(false)
    }
  }

  const deleteRun = async (runId: string) => {
    try {
      await window.ade.invoke('agentLoop:deleteRun', runId)
      if (selectedRunId === runId) setSelectedRunId(null)
    } catch (err) {
      toast({ tone: 'danger', message: errorMessage(err) })
    }
  }

  const clearErrors = async () => {
    await window.ade.invoke('agentLoop:clearErrors').catch(() => undefined)
  }

  const openPreparedDoc = async (req: LoopDocRequest, fallbackTitle: string) => {
    const relPath = await window.ade.invoke('agentLoop:prepareDoc', req).catch(() => null)
    if (!relPath) {
      toast({ tone: 'warning', message: t('agentLoop.logUnavailable') })
      return
    }
    if (onOpenFile) {
      onOpenFile(relPath)
      return
    }
    const text = await window.ade.invoke('agentLoop:readReport', relPath).catch(() => null)
    if (text === null) {
      toast({ tone: 'warning', message: t('agentLoop.logUnavailable') })
      return
    }
    setLogPreview({ title: fallbackTitle, relPath, text })
  }

  const openStepFile = async (title: string, relPath?: string) => {
    if (!relPath) return
    if (onOpenFile) {
      if (/\.(png|jpe?g|webp|gif|svg)$/i.test(relPath)) {
        onOpenFile(relPath)
        return
      }
      const text = await window.ade.invoke('agentLoop:readReport', relPath).catch(() => null)
      if (text === null) {
        toast({ tone: 'warning', message: t('agentLoop.logUnavailable') })
        return
      }
      onOpenFile(relPath)
      return
    }
    const text = await window.ade.invoke('agentLoop:readReport', relPath).catch(() => null)
    if (text === null) {
      toast({ tone: 'warning', message: t('agentLoop.logUnavailable') })
      return
    }
    setLogPreview({ title, relPath, text })
  }

  const copyPreviewText = async () => {
    if (!logPreview) return
    try {
      await navigator.clipboard.writeText(logPreview.text)
      toast({ tone: 'success', message: t('agentLoop.audit.copied') })
    } catch {
      // ignore
    }
  }

  const completeStep = async (runId: string, role: LoopRole) => {
    const res = await window.ade.invoke('agentLoop:completeStep', runId, role).catch((err) => ({ ok: false, message: errorMessage(err) }))
    if (res.ok) toast({ tone: 'info', message: t('agentLoop.terminal.completed') })
    else if (res.message) toast({ tone: 'warning', message: res.message })
  }

  const resendStepPrompt = async (runId: string, role: LoopRole) => {
    const res = await window.ade.invoke('agentLoop:resendStepPrompt', runId, role).catch((err) => ({ ok: false, message: errorMessage(err) }))
    if (res.ok) toast({ tone: 'success', message: t('agentLoop.terminal.resent') })
    else if (res.message) toast({ tone: 'warning', message: res.message })
  }

  const activeRolesNow = new Set<LoopRole>()
  if (selectedRun && isLoopRunning(selectedRun.status)) {
    if (selectedRun.status === 'reviewing') activeRolesNow.add('reviewer')
    else if (selectedRun.status === 'triaging') activeRolesNow.add('main')
    else if (selectedRun.status === 'reviewing_and_security') {
      activeRolesNow.add('reviewer')
      activeRolesNow.add('security')
    } else if (selectedRun.status === 'implementing') activeRolesNow.add('implementer')
    else if (selectedRun.status === 'security') activeRolesNow.add('security')
  }

  const resolvedLiveLogs: LoopLiveLog[] = useMemo(() => {
    const source = liveLogs && liveLogs.length > 0 ? liveLogs : liveLog ? [liveLog] : []
    return selectedRun ? source.filter((l) => l.runId === selectedRun.id) : []
  }, [liveLogs, liveLog, selectedRun])

  const renderRoleCard = (role: LoopRole) => {
    const Icon = ROLE_ICON[role]
    const roleCfg = draft.roles[role]
    const installed = agentInstalledMap.get(roleCfg.agent)
    const modelOptions = modelsForAgent(roleCfg.agent, state.agentModels)
    const knownModel = modelOptions.find((m) => m.id === roleCfg.model)
    const isCustomMode = !!customModelRoles[role] || (!!roleCfg.model && !knownModel)
    const selectValue = isCustomMode ? CUSTOM_MODEL_SENTINEL : roleCfg.model
    const isSecurityOff = role === 'security' && draft.securityMode === 'off'
    const isMainOff = role === 'main' && !draft.useMainAgentTriage

    return (
      <div
        key={role}
        className={`aloop__role${role === 'main' ? ' aloop__role--main' : ''}${activeRolesNow.has(role) ? ' aloop__role--active' : ''}${isSecurityOff || isMainOff ? ' aloop__role--muted' : ''}`}
        data-testid={`agent-loop-role-${role}`}
      >
        <div className="aloop__role-head">
          <span className="aloop__role-name">
            <Icon size={12} strokeWidth={1.75} />
            {t(`agentLoop.role.${role}`)}
          </span>
          {installed === false && <Badge tone="warning">{t('agentLoop.cliMissing')}</Badge>}
        </div>
        <div className="aloop__role-fields">
          <select
            className="aloop__select"
            value={roleCfg.agent}
            aria-label={t('agentLoop.agentLabel')}
            onChange={(e) => changeRoleAgent(role, e.target.value as TuiAgent)}
            data-testid={`agent-loop-agent-${role}`}
          >
            {(agents.length ? agents : fallbackAgentOptions()).map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}{opt.installed ? '' : ' (!)'}
              </option>
            ))}
          </select>
          <select
            className="aloop__select"
            value={selectValue}
            aria-label={t('agentLoop.modelLabel')}
            onChange={(e) => {
              const val = e.target.value
              if (val === CUSTOM_MODEL_SENTINEL) {
                setCustomModelRoles((prev) => ({ ...prev, [role]: true }))
              } else {
                setCustomModelRoles((prev) => ({ ...prev, [role]: false }))
                updateRole(role, { model: val })
              }
            }}
            data-testid={`agent-loop-model-select-${role}`}
          >
            <option value="">{t('agentLoop.modelDefault')}</option>
            {modelOptions.map((m) => (
              <option key={m.id} value={m.id}>
                {formatModelOptionLabel(m)}
              </option>
            ))}
            <option value={CUSTOM_MODEL_SENTINEL}>{t('agentLoop.modelCustom')}</option>
          </select>
          {isCustomMode && (
            <input
              className="aloop__input"
              value={roleCfg.model}
              placeholder={t('agentLoop.modelCustomPlaceholder')}
              aria-label={t('agentLoop.modelLabel')}
              onChange={(e) => updateRole(role, { model: e.target.value })}
              data-testid={`agent-loop-model-${role}`}
            />
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="aloop" data-testid="agent-loop">
      <aside className="aloop__rail" aria-label={t('agentLoop.history')}>
        <div className="aloop__rail-head">
          <span className="aloop__rail-title">{t('agentLoop.history')}</span>
          <Button
            variant="default"
            icon={<Plus size={12} />}
            onClick={() => setCreatingNew(true)}
            data-testid="agent-loop-new"
          >
            {t('agentLoop.newRun')}
          </Button>
        </div>
        <div className="aloop__rail-list">
          {state.runs.length === 0 ? (
            <div className="aloop__rail-empty">{t('agentLoop.noRuns')}</div>
          ) : (
            state.runs.map((run) => {
              const latestScore = [...run.rounds].reverse().find((r) => r.review?.valueProofScore !== undefined)?.review?.valueProofScore
              const reqs = run.valueRequirements ?? []
              const verifiedReqs = reqs.filter((v) => v.status === 'verified').length
              return (
                <button
                  key={run.id}
                  type="button"
                  className="aloop__run-item"
                  aria-current={!creatingNew && selectedRun?.id === run.id ? 'true' : undefined}
                  onClick={() => { setCreatingNew(false); setSelectedRunId(run.id) }}
                  data-testid={`agent-loop-run-${run.id}`}
                >
                  <div className="aloop__run-top">
                    <span className="aloop__run-goal">{run.systemValueStatement || run.goal || t('agentLoop.defaultGoalTitle')}</span>
                    <Badge tone={STATUS_TONE[run.status]}>{t(`agentLoop.status.${run.status}`)}</Badge>
                  </div>
                  <div className="aloop__run-meta">
                    <span>R{run.currentRound}/{run.maxRounds}</span>
                    {reqs.length > 0 && <span>{verifiedReqs}/{reqs.length}</span>}
                    {latestScore !== undefined && <span>{latestScore}/100</span>}
                    <span>{formatShortTime(run.createdAt)}</span>
                  </div>
                </button>
              )
            })
          )}
        </div>
      </aside>

      <div className="aloop__main">
        <div className="aloop__scroll">
          {/* ── 共通のスリム1行ドキュメント帯 ── */}
          <div className="aloop__context-bar">
            <button
              type="button"
              className="aloop__pill-btn"
              onClick={() => void openPreparedDoc({ kind: 'index' }, t('agentLoop.openDocsIndex'))}
              data-testid="agent-loop-docs-index"
            >
              <FolderOpen size={12} />
              {t('agentLoop.openDocsIndex')}
            </button>
            <button
              type="button"
              className={`aloop__pill-btn${state.browserErrors.length > 0 ? ' aloop__pill-btn--error' : ''}`}
              onClick={() => void openPreparedDoc({ kind: 'errors' }, t('agentLoop.context.errorsTitle'))}
              data-testid="agent-loop-errors-toggle"
            >
              <AlertTriangle size={12} />
              {t('agentLoop.context.errors', { count: state.browserErrors.length })}
            </button>
            {state.browserErrors.length > 0 && (
              <Button variant="ghost" onClick={() => void clearErrors()} data-testid="agent-loop-errors-clear">
                {t('agentLoop.context.clearErrors')}
              </Button>
            )}
            <button
              type="button"
              className="aloop__pill-btn"
              onClick={() => void openPreparedDoc({ kind: 'lessons' }, t('agentLoop.context.lessonsTitle'))}
              data-testid="agent-loop-lessons-toggle"
            >
              <BookOpen size={12} />
              {t('agentLoop.context.lessons', { count: lessonsCount })}
            </button>
            <button
              type="button"
              className="aloop__pill-btn"
              onClick={() => void openPreparedDoc({ kind: 'feedback' }, t('agentLoop.context.ferretFeedbackTitle'))}
              data-testid="agent-loop-feedback-toggle"
            >
              <Sparkles size={12} />
              {t('agentLoop.context.ferretFeedback', { count: state.ferretFeedback?.themesCount ?? 0 })}
            </button>
          </div>

          {/* ── 新規作成カード（コンパクト：求める価値＋Agent選択のみ常時表示、詳細は折りたたみ） ── */}
          {(creatingNew || !selectedRun) && (
            <section className="aloop__card" data-testid="agent-loop-setup">
              <div className="aloop__card-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <h2 className="aloop__card-title">
                    <RefreshCw size={14} strokeWidth={1.75} />
                    {t('agentLoop.title')}
                  </h2>
                  <Badge tone="success">{t('agentLoop.subscriptionBadge')}</Badge>
                </div>
                <div className="aloop__run-actions">
                  <IconButton
                    size="sm"
                    icon={<RefreshCw size={13} />}
                    label={t('agentLoop.refreshModels')}
                    title={t('agentLoop.refreshModels')}
                    disabled={refreshingModels}
                    onClick={() => void refreshModels()}
                    data-testid="agent-loop-refresh-models"
                  />
                  <Button
                    variant="primary"
                    icon={<Play size={14} />}
                    busy={busy}
                    disabled={anyRunning}
                    onClick={() => void startLoop()}
                    data-testid="agent-loop-start"
                  >
                    {t('agentLoop.start')}
                  </Button>
                </div>
              </div>

              {state.skipPermissions === false && (
                <div className="aloop__warn-banner" role="status" data-testid="agent-loop-skip-perm-warning">
                  <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                  <span>{t('agentLoop.skipPermissionsWarning')}</span>
                </div>
              )}

              {/* 1. 求める価値（コンパクト） */}
              <div className="aloop__values-box" data-testid="agent-loop-human-values">
                <div className="aloop__card-head">
                  <span className="aloop__role-name">
                    <Target size={13} strokeWidth={1.75} />
                    {t('agentLoop.values.title')}
                  </span>
                  {(draft.valueRequirements?.length ?? 0) > 0 && (
                    <Badge tone="brand">{draft.valueRequirements.length}</Badge>
                  )}
                </div>
                <textarea
                  className="aloop__textarea aloop__textarea--values"
                  rows={2}
                  value={draft.systemValueStatement}
                  onChange={(e) => persistDraft({ ...draft, systemValueStatement: e.target.value })}
                  placeholder={t('agentLoop.values.statementPlaceholder')}
                  aria-label={t('agentLoop.values.statementLabel')}
                  data-testid="agent-loop-system-value"
                />
                {(draft.valueRequirements?.length ?? 0) > 0 && (
                  <div className="aloop__req-list" data-testid="agent-loop-value-reqs">
                    {draft.valueRequirements.map((req) => (
                      <div key={req.id} className="aloop__req-row">
                        <Badge tone="neutral">{req.id}</Badge>
                        <input
                          className="aloop__input aloop__req-input"
                          value={req.text}
                          onChange={(e) => updateValueReqText(req.id, e.target.value)}
                          aria-label={req.id}
                        />
                        <IconButton size="sm" icon={<X size={12} />} label={t('common.delete')} onClick={() => removeValueReq(req.id)} />
                      </div>
                    ))}
                  </div>
                )}
                <div className="aloop__req-add">
                  <input
                    className="aloop__input"
                    value={newValueReq}
                    onChange={(e) => setNewValueReq(e.target.value)}
                    onPaste={(e) => {
                      const pasted = e.clipboardData.getData('text')
                      if (pasted.includes('\n')) {
                        e.preventDefault()
                        addValueRequirements(pasted)
                      }
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        addValueRequirements(newValueReq)
                      }
                    }}
                    placeholder={t('agentLoop.values.reqPlaceholder')}
                    data-testid="agent-loop-value-req-input"
                  />
                  <Button variant="default" icon={<Plus size={12} />} onClick={() => addValueRequirements(newValueReq)} data-testid="agent-loop-value-req-add">
                    {t('agentLoop.values.addReq')}
                  </Button>
                </div>
              </div>

              {/* 2. Agent 横並び1行構成 */}
              <div
                className={`aloop__compact-roles${draft.securityMode !== 'off' ? ' aloop__compact-roles--four' : ''}`}
                data-testid="agent-loop-pipeline"
              >
                {draft.manager === 'in-loop' && renderRoleCard('main')}
                {renderRoleCard('reviewer')}
                {renderRoleCard('implementer')}
                {draft.securityMode !== 'off' && renderRoleCard('security')}
              </div>

              {/* 3. 詳細設定（既定で折りたたみ：スクロール量を激減） */}
              <div className="aloop__advanced-box">
                <button
                  type="button"
                  className="aloop__advanced-toggle"
                  onClick={() => setShowAdvancedSetup((v) => !v)}
                  data-testid="agent-loop-advanced-toggle"
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {showAdvancedSetup ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    {t('agentLoop.compact.advancedSettings')}
                  </span>
                  <span className="aloop__run-meta">
                    <Badge tone="neutral">max {draft.maxRounds}</Badge>
                    {draft.maxDurationHours > 0 && <Badge tone="neutral">{draft.maxDurationHours}h</Badge>}
                    {draft.enforceDeterministicGate && <Badge tone="success">{t('agentLoop.gate.ok')}</Badge>}
                    {allBenchmarks.length > 0 && <Badge tone="neutral">{t('agentLoop.context.benchmarks', { count: allBenchmarks.length })}</Badge>}
                  </span>
                </button>

                {showAdvancedSetup && (
                  <div className="aloop__advanced-body">
                    {/* 固定ループプロンプト */}
                    <div className="aloop__prompt-box" data-testid="agent-loop-prompt-box">
                      <div className="aloop__card-head">
                        <span className="aloop__role-name">
                          <FileText size={12} />
                          {t('agentLoop.prompt.title')}
                        </span>
                        <Button variant="ghost" onClick={() => setEditingPrompt((v) => !v)} data-testid="agent-loop-prompt-toggle">
                          {editingPrompt ? t('agentLoop.prompt.hide') : t('agentLoop.prompt.edit')}
                        </Button>
                      </div>
                      {!editingPrompt ? (
                        <p className="aloop__prompt-preview" data-testid="agent-loop-prompt-preview">
                          {draft.goal || state.defaultPrompt || DEFAULT_AGENT_LOOP_PROMPT}
                        </p>
                      ) : (
                        <div className="aloop__prompt-editor">
                          <textarea
                            className="aloop__textarea"
                            value={globalPromptDraft}
                            onChange={(e) => setGlobalPromptDraft(e.target.value)}
                            placeholder={DEFAULT_AGENT_LOOP_PROMPT}
                            aria-label={t('agentLoop.prompt.title')}
                            data-testid="agent-loop-goal"
                          />
                          <div className="aloop__run-actions">
                            <Button variant="primary" onClick={() => void saveGlobalPrompt()} data-testid="agent-loop-prompt-save">
                              {t('agentLoop.prompt.saveGlobal')}
                            </Button>
                            <Button variant="ghost" onClick={() => void resetGlobalPrompt()}>
                              {t('agentLoop.prompt.resetGlobal')}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* 数値・モード・チェックボックス */}
                    <div className="aloop__controls">
                      <label className="aloop__control-group">
                        <span>{t('agentLoop.engineLabel')}</span>
                        <select
                          className="aloop__select"
                          value={draft.executionEngine ?? 'terminal'}
                          onChange={(e) => persistDraft({ ...draft, executionEngine: e.target.value as LoopExecutionEngine })}
                          data-testid="agent-loop-engine"
                        >
                          <option value="terminal">{t('agentLoop.engine.terminal')}</option>
                          <option value="headless">{t('agentLoop.engine.headless')}</option>
                        </select>
                      </label>
                      <label className="aloop__control-group">
                        <span>{t('agentLoop.modeLabel')}</span>
                        <select
                          className="aloop__select"
                          value={draft.executionMode}
                          onChange={(e) => persistDraft({ ...draft, executionMode: e.target.value as LoopExecutionMode })}
                          data-testid="agent-loop-mode"
                        >
                          <option value="auto">{t('agentLoop.mode.auto')}</option>
                          <option value="supervised">{t('agentLoop.mode.supervised')}</option>
                        </select>
                      </label>
                      <label className="aloop__control-group">
                        <span>{t('agentLoop.securityModeLabel')}</span>
                        <select
                          className="aloop__select"
                          value={draft.securityMode}
                          onChange={(e) => persistDraft({ ...draft, securityMode: e.target.value as LoopSecurityMode })}
                          data-testid="agent-loop-security-mode"
                        >
                          <option value="on-approve">{t('agentLoop.securityMode.onApprove')}</option>
                          <option value="parallel">{t('agentLoop.securityMode.parallel')}</option>
                          <option value="off">{t('agentLoop.securityMode.off')}</option>
                          <option value="every-round">{t('agentLoop.securityMode.everyRound')}</option>
                        </select>
                      </label>
                      <label className="aloop__control-group">
                        <span>{t('agentLoop.loopModeLabel')}</span>
                        <select
                          className="aloop__select"
                          value={draft.loopMode ?? 'acceptance-first'}
                          onChange={(e) => persistDraft({ ...draft, loopMode: e.target.value as LoopMode })}
                          data-testid="agent-loop-mode"
                        >
                          <option value="acceptance-first">{t('agentLoop.loopMode.acceptanceFirst')}</option>
                          <option value="review-fix">{t('agentLoop.loopMode.reviewFix')}</option>
                        </select>
                      </label>
                      <label className="aloop__control-group">
                        <span>{t('agentLoop.chromeCadenceLabel')}</span>
                        <select
                          className="aloop__select"
                          value={draft.chromeReviewCadence ?? 'smart'}
                          onChange={(e) => persistDraft({ ...draft, chromeReviewCadence: e.target.value as LoopChromeReviewCadence })}
                          data-testid="agent-loop-chrome-cadence"
                        >
                          <option value="smart">{t('agentLoop.chromeCadence.smart')}</option>
                          <option value="final-only">{t('agentLoop.chromeCadence.finalOnly')}</option>
                          <option value="every-round">{t('agentLoop.chromeCadence.everyRound')}</option>
                        </select>
                      </label>
                      <label className="aloop__control-group">
                        <span>{t('agentLoop.maxRoundsLabel')}</span>
                        <input
                          type="number"
                          min={AGENT_LOOP_LIMITS.minRounds}
                          max={AGENT_LOOP_LIMITS.maxRounds}
                          className="aloop__input"
                          value={draft.maxRounds}
                          onChange={(e) => persistDraft({
                            ...draft,
                            maxRounds: Math.max(AGENT_LOOP_LIMITS.minRounds, Math.min(AGENT_LOOP_LIMITS.maxRounds, Number(e.target.value) || 30))
                          })}
                          data-testid="agent-loop-max-rounds"
                        />
                      </label>
                      <label className="aloop__control-group" title={t('agentLoop.maxDurationHint')}>
                        <span>{t('agentLoop.maxDurationLabel')}</span>
                        <input
                          type="number"
                          min={AGENT_LOOP_LIMITS.minDurationHours}
                          max={AGENT_LOOP_LIMITS.maxDurationHours}
                          step={1}
                          className="aloop__input"
                          value={draft.maxDurationHours}
                          onChange={(e) => {
                            const raw = Number(e.target.value)
                            persistDraft({
                              ...draft,
                              maxDurationHours: Number.isFinite(raw)
                                ? Math.max(AGENT_LOOP_LIMITS.minDurationHours, Math.min(AGENT_LOOP_LIMITS.maxDurationHours, raw))
                                : 0
                            })
                          }}
                          data-testid="agent-loop-max-hours"
                        />
                      </label>
                      <label className="aloop__control-group" title={t('agentLoop.maxFindingsHint')}>
                        <span>{t('agentLoop.maxFindingsLabel')}</span>
                        <input
                          type="number"
                          min={AGENT_LOOP_LIMITS.minFindingsPerRound}
                          max={AGENT_LOOP_LIMITS.maxFindingsPerRound}
                          step={1}
                          className="aloop__input"
                          value={draft.maxFindingsPerRound ?? AGENT_LOOP_LIMITS.defaultFindingsPerRound}
                          onChange={(e) => {
                            const raw = Number(e.target.value)
                            persistDraft({
                              ...draft,
                              maxFindingsPerRound: Number.isFinite(raw)
                                ? Math.max(AGENT_LOOP_LIMITS.minFindingsPerRound, Math.min(AGENT_LOOP_LIMITS.maxFindingsPerRound, Math.round(raw)))
                                : AGENT_LOOP_LIMITS.defaultFindingsPerRound
                            })
                          }}
                          data-testid="agent-loop-max-findings"
                        />
                      </label>
                      <label className="aloop__control-group">
                        <span>{t('agentLoop.gitCheckpointLabel')}</span>
                        <select
                          className="aloop__select"
                          value={draft.gitCheckpointMode}
                          onChange={(e) => persistDraft({ ...draft, gitCheckpointMode: e.target.value as LoopGitCheckpointMode })}
                          data-testid="agent-loop-git-checkpoint"
                        >
                          <option value="branch">{t('agentLoop.gitCheckpoint.branch')}</option>
                          <option value="commit">{t('agentLoop.gitCheckpoint.commit')}</option>
                          <option value="off">{t('agentLoop.gitCheckpoint.off')}</option>
                        </select>
                      </label>
                      <div className="aloop__check" data-testid="agent-loop-manager-hint">
                        {t('agentLoop.managerTerminalHint')}
                        {draft.subagents.filter((sa) => sa.enabled).length > 0 && ` ${t('agentLoop.subagentsHint', { names: draft.subagents.filter((sa) => sa.enabled).map((sa) => sa.name).join(', ') })}`}
                      </div>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.continueUntilAllValuesMet} onChange={(e) => persistDraft({ ...draft, continueUntilAllValuesMet: e.target.checked })} data-testid="agent-loop-opt-until-values" />
                        {t('agentLoop.optUntilAllValues')}
                      </label>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.useChrome} onChange={(e) => persistDraft({ ...draft, useChrome: e.target.checked })} data-testid="agent-loop-opt-chrome" />
                        {t('agentLoop.optChrome')}
                      </label>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.useGoalCommand} onChange={(e) => persistDraft({ ...draft, useGoalCommand: e.target.checked })} data-testid="agent-loop-opt-goal" />
                        {t('agentLoop.optGoalCommand')}
                      </label>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.autoFallbackOnStall} onChange={(e) => persistDraft({ ...draft, autoFallbackOnStall: e.target.checked })} data-testid="agent-loop-opt-fallback" />
                        {t('agentLoop.optAutoFallback')}
                      </label>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.requireFindingScreenshots ?? true} onChange={(e) => persistDraft({ ...draft, requireFindingScreenshots: e.target.checked })} data-testid="agent-loop-opt-require-shots" />
                        {t('agentLoop.optRequireScreenshots')}
                      </label>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.enforceDeterministicGate ?? true} onChange={(e) => persistDraft({ ...draft, enforceDeterministicGate: e.target.checked })} data-testid="agent-loop-opt-deterministic-gate" />
                        {t('agentLoop.optDeterministicGate')}
                      </label>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.rollbackOnRegression ?? true} onChange={(e) => persistDraft({ ...draft, rollbackOnRegression: e.target.checked })} data-testid="agent-loop-opt-rollback-regression" />
                        {t('agentLoop.optRollbackOnRegression')}
                      </label>
                      <label className="aloop__check">
                        <input type="checkbox" checked={draft.lockValuesWithDeterministicTests ?? true} onChange={(e) => persistDraft({ ...draft, lockValuesWithDeterministicTests: e.target.checked })} data-testid="agent-loop-opt-lock-values" />
                        {t('agentLoop.optLockValuesTests')}
                      </label>
                    </div>

                    {/* ネイティブ決定論ツール群 */}
                    {(() => {
                      const det = draft.deterministicTools ?? DEFAULT_DETERMINISTIC_TOOLS
                      const avail = state.availableDeterministicTools
                      const items: Array<{ key: LoopDeterministicToolId; labelKey: 'agentLoop.detTools.gitleaks' | 'agentLoop.detTools.osv' | 'agentLoop.detTools.semgrep' | 'agentLoop.detTools.trivy' | 'agentLoop.detTools.lighthouse' | 'agentLoop.detTools.lint' }> = [
                        { key: 'gitleaks', labelKey: 'agentLoop.detTools.gitleaks' },
                        { key: 'osv', labelKey: 'agentLoop.detTools.osv' },
                        { key: 'semgrep', labelKey: 'agentLoop.detTools.semgrep' },
                        { key: 'trivy', labelKey: 'agentLoop.detTools.trivy' },
                        { key: 'lighthouse', labelKey: 'agentLoop.detTools.lighthouse' },
                        { key: 'lint', labelKey: 'agentLoop.detTools.lint' }
                      ]
                      const updateDet = (patch: Partial<typeof det>) => {
                        persistDraft({ ...draft, deterministicTools: { ...det, ...patch } })
                      }
                      return (
                        <div className="aloop__benchmarks" data-testid="agent-loop-deterministic-tools">
                          <span className="aloop__role-name">
                            <ShieldCheck size={12} />
                            {t('agentLoop.detTools.title')}
                          </span>
                          <div className="aloop__controls">
                            {items.map(({ key, labelKey }) => (
                              <label key={key} className="aloop__check">
                                <input
                                  type="checkbox"
                                  checked={det[key]}
                                  onChange={(e) => updateDet({ [key]: e.target.checked })}
                                  data-testid={`agent-loop-det-${key}`}
                                />
                                {t(labelKey)}
                                {avail && avail[key] === false && (
                                  <span className="aloop__muted">({t('agentLoop.detTools.notInstalled')})</span>
                                )}
                              </label>
                            ))}
                            {det.lighthouse && (
                              <>
                                <label className="aloop__control-group">
                                  <span>{t('agentLoop.detTools.lhPerf')}</span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={100}
                                    className="aloop__input"
                                    style={{ width: 58 }}
                                    value={det.lighthouseMinPerformance}
                                    onChange={(e) => updateDet({ lighthouseMinPerformance: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })}
                                    data-testid="agent-loop-det-lh-perf"
                                  />
                                </label>
                                <label className="aloop__control-group">
                                  <span>{t('agentLoop.detTools.lhA11y')}</span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={100}
                                    className="aloop__input"
                                    style={{ width: 58 }}
                                    value={det.lighthouseMinAccessibility}
                                    onChange={(e) => updateDet({ lighthouseMinAccessibility: Math.max(0, Math.min(100, Number(e.target.value) || 0)) })}
                                    data-testid="agent-loop-det-lh-a11y"
                                  />
                                </label>
                              </>
                            )}
                          </div>
                        </div>
                      )
                    })()}

                    {/* 代替 Implementer */}
                    {draft.autoFallbackOnStall && (() => {
                      const fb = draft.fallbackImplementer
                      const fbModels = modelsForAgent(fb.agent, state.agentModels)
                      const fbKnown = fbModels.find((m) => m.id === fb.model)
                      const fbCustom = !!customModelRoles.fallback || (!!fb.model && !fbKnown)
                      const fbSelectValue = fbCustom ? CUSTOM_MODEL_SENTINEL : fb.model
                      return (
                        <div className="aloop__fallback-row" data-testid="agent-loop-fallback-config">
                          <span className="aloop__role-name">{t('agentLoop.fallbackLabel')}</span>
                          <select
                            className="aloop__select"
                            value={fb.agent}
                            onChange={(e) => {
                              const nextAgent = e.target.value as TuiAgent
                              setCustomModelRoles((prev) => ({ ...prev, fallback: false }))
                              persistDraft({
                                ...draft,
                                fallbackImplementer: { ...fb, agent: nextAgent, model: defaultModelForAgent(nextAgent, state.agentModels) }
                              })
                            }}
                            data-testid="agent-loop-fallback-agent"
                          >
                            {(agents.length ? agents : fallbackAgentOptions()).map((opt) => (
                              <option key={opt.id} value={opt.id}>{opt.label}{opt.installed ? '' : ' (!)'}</option>
                            ))}
                          </select>
                          <select
                            className="aloop__select"
                            value={fbSelectValue}
                            onChange={(e) => {
                              const val = e.target.value
                              if (val === CUSTOM_MODEL_SENTINEL) setCustomModelRoles((prev) => ({ ...prev, fallback: true }))
                              else {
                                setCustomModelRoles((prev) => ({ ...prev, fallback: false }))
                                persistDraft({ ...draft, fallbackImplementer: { ...fb, model: val } })
                              }
                            }}
                            data-testid="agent-loop-fallback-model-select"
                          >
                            <option value="">{t('agentLoop.modelDefault')}</option>
                            {fbModels.map((m) => <option key={m.id} value={m.id}>{formatModelOptionLabel(m)}</option>)}
                            <option value={CUSTOM_MODEL_SENTINEL}>{t('agentLoop.modelCustom')}</option>
                          </select>
                          {fbCustom && (
                            <input
                              className="aloop__input"
                              value={fb.model}
                              placeholder={t('agentLoop.modelCustomPlaceholder')}
                              onChange={(e) => persistDraft({ ...draft, fallbackImplementer: { ...fb, model: e.target.value } })}
                              data-testid="agent-loop-fallback-model"
                            />
                          )}
                        </div>
                      )
                    })()}

                    {/* 検証・実機反映コマンド＆方針 */}
                    <div className="aloop__benchmarks">
                      <div className="aloop__card-head">
                        <span className="aloop__role-name">
                          <RefreshCw size={12} />
                          {t('agentLoop.health.title')}
                        </span>
                        <Button
                          variant="ghost"
                          icon={<Sparkles size={12} />}
                          onClick={() => persistDraft({ ...draft, efficiencyStrategy: RECOMMENDED_EFFICIENCY_STRATEGY })}
                          data-testid="agent-loop-apply-recommended-strategy"
                        >
                          {t('agentLoop.strategy.applyRecommended')}
                        </Button>
                      </div>
                      <div className="aloop__health-row">
                        <input className="aloop__input" value={draft.healthCheckUrl} onChange={(e) => persistDraft({ ...draft, healthCheckUrl: e.target.value })} placeholder={t('agentLoop.health.urlPlaceholder')} data-testid="agent-loop-health-url" />
                        <input className="aloop__input" value={draft.devServerCommand} onChange={(e) => persistDraft({ ...draft, devServerCommand: e.target.value })} placeholder={t('agentLoop.health.cmdPlaceholder')} data-testid="agent-loop-dev-cmd" />
                        <input className="aloop__input" value={draft.verifyCommand ?? ''} onChange={(e) => persistDraft({ ...draft, verifyCommand: e.target.value })} placeholder={t('agentLoop.verifyCommandPlaceholder')} data-testid="agent-loop-verify-cmd" />
                        <input className="aloop__input" value={draft.postImplementCommand ?? ''} onChange={(e) => persistDraft({ ...draft, postImplementCommand: e.target.value })} placeholder={t('agentLoop.postImplementPlaceholder')} data-testid="agent-loop-post-impl-cmd" />
                      </div>
                      <textarea
                        className="aloop__textarea"
                        rows={2}
                        value={draft.efficiencyStrategy ?? ''}
                        onChange={(e) => persistDraft({ ...draft, efficiencyStrategy: e.target.value })}
                        placeholder={t('agentLoop.strategy.placeholder')}
                        data-testid="agent-loop-efficiency-strategy"
                      />
                    </div>

                    {/* ベンチマーク */}
                    <div className="aloop__benchmarks">
                      <div className="aloop__card-head">
                        <span className="aloop__role-name">
                          <Globe size={12} />
                          {t('agentLoop.benchmarks.title')}
                        </span>
                        {allBenchmarks.length > 0 && (
                          <Button variant="ghost" icon={<ExternalLink size={11} />} onClick={() => void openAllBenchmarksInChrome()} data-testid="agent-loop-open-all-chrome">
                            {t('agentLoop.benchmarks.openAllChrome')}
                          </Button>
                        )}
                      </div>
                      {allBenchmarks.length > 0 && (
                        <div className="aloop__bm-list">
                          {allBenchmarks.map((bm) => (
                            <span key={bm.url} className="aloop__bm-chip">
                              <span>{bm.label}</span>
                              <span className="aloop__muted">{shortHost(bm.url)}</span>
                              <IconButton size="sm" icon={<ExternalLink size={11} />} label={t('agentLoop.benchmarks.openChrome')} onClick={() => void openBenchmarkInChrome(bm.url)} />
                              <IconButton size="sm" icon={<Globe size={11} />} label={t('agentLoop.benchmarks.open')} onClick={() => void openBenchmarkInBrowser(bm.url)} />
                              {!bm.fromTarget && <IconButton size="sm" icon={<X size={11} />} label={t('common.delete')} onClick={() => removeBenchmark(bm.url)} />}
                            </span>
                          ))}
                        </div>
                      )}
                      <div className="aloop__bm-add aloop__bm-add--with-note">
                        <input className="aloop__input" value={bmLabel} onChange={(e) => setBmLabel(e.target.value)} placeholder={t('agentLoop.benchmarks.labelPlaceholder')} />
                        <input className="aloop__input" value={bmUrl} onChange={(e) => setBmUrl(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addBenchmark() }} placeholder="https://benchmark-site.example.com" data-testid="agent-loop-benchmark-url" />
                        <input className="aloop__input" value={bmNote} onChange={(e) => setBmNote(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') addBenchmark() }} placeholder={t('agentLoop.benchmarks.notePlaceholder')} data-testid="agent-loop-benchmark-note" />
                        <Button variant="default" icon={<Plus size={12} />} onClick={addBenchmark} data-testid="agent-loop-benchmark-add">{t('agentLoop.benchmarks.add')}</Button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* ── 選択中のラン（1画面で全体と今の動きが分かるコンパクト設計） ── */}
          {selectedRun && (() => {
            const progress = summarizeRunProgress(selectedRun)
            const passRate = computeRunQualityPassRate(selectedRun.rounds)
            const kb = state.knowledge
            const deltaByRound = new Map<number, LoopRoundDelta>(progress.roundDeltas.map((d) => [d.round, d]))
            const scoreText = progress.latestScore !== undefined
              ? (progress.firstScore !== undefined && progress.roundDeltas.length > 1
                  ? `${progress.firstScore} → ${progress.latestScore}`
                  : `${progress.latestScore}/100`)
              : null
            const findingsText = progress.latestFindings !== undefined
              ? (progress.firstFindings !== undefined && progress.roundDeltas.length > 1
                  ? `${progress.firstFindings} → ${progress.latestFindings}`
                  : `${progress.latestFindings}`)
              : null
            const running = isLoopRunning(selectedRun.status)
            const reversedRounds = [...selectedRun.rounds].reverse()

            return (
              <>
                <section className="aloop__card aloop__card--compact" data-testid="agent-loop-run-detail">
                  <div className="aloop__run-header">
                    <h2 className="aloop__run-heading" title={selectedRun.systemValueStatement || selectedRun.goal}>
                      {selectedRun.systemValueStatement || selectedRun.goal || t('agentLoop.defaultGoalTitle')}
                    </h2>

                    <div className="aloop__run-actions">
                      {(selectedRun.summaryFile || selectedRun.rounds.length > 0) && (
                        <Button
                          variant={running ? 'default' : 'primary'}
                          icon={<FileText size={13} />}
                          onClick={() => void openPreparedDoc(
                            { kind: 'summary', runId: selectedRun.id },
                            `${selectedRun.projectName} — ${t('agentLoop.compact.openSummaryMd')}`
                          )}
                          data-testid="agent-loop-morning-summary"
                        >
                          {t('agentLoop.compact.openSummaryMd')}
                        </Button>
                      )}
                      {running && (
                        <Button variant="danger" icon={<Square size={13} />} busy={busy} onClick={() => void stopLoop()} data-testid="agent-loop-stop">
                          {t('agentLoop.stop')}
                        </Button>
                      )}
                      {selectedRun.status === 'awaiting_approval' && (
                        <>
                          <Button variant="primary" icon={<Play size={13} />} busy={busy} onClick={() => void continueRun(selectedRun.id)} data-testid="agent-loop-continue">
                            {selectedRun.pendingNext === 'security' ? t('agentLoop.runSecurity') : t('agentLoop.continueFix')}
                          </Button>
                          <Button variant="default" icon={<Check size={13} />} busy={busy} onClick={() => void approveRun(selectedRun.id)} data-testid="agent-loop-approve">
                            {t('agentLoop.approveNow')}
                          </Button>
                        </>
                      )}
                      {!running && selectedRun.status !== 'awaiting_approval' && (
                        <>
                          {(selectedRun.status === 'stopped' || selectedRun.status === 'error' || selectedRun.status === 'max_rounds' || selectedRun.status === 'time_limit' || selectedRun.status === 'quota_exhausted') && (
                            <Button
                              variant="primary"
                              icon={<Play size={13} />}
                              busy={busy}
                              disabled={anyRunning}
                              onClick={() => void resumeRun(selectedRun.id)}
                              data-testid="agent-loop-resume"
                            >
                              {selectedRun.status === 'max_rounds' || selectedRun.currentRound >= selectedRun.maxRounds
                                ? t('agentLoop.resumeMore')
                                : t('agentLoop.resume')}
                            </Button>
                          )}
                          <IconButton
                            size="sm"
                            icon={<Trash2 size={13} />}
                            label={t('common.delete')}
                            onClick={() => void deleteRun(selectedRun.id)}
                          />
                        </>
                      )}
                    </div>
                  </div>

                  {/* 1行 KPI ストリップ（品質合格率KPI・スコア変化・解消数・変更ファイル・知識ベース・価値進捗を1行に集約） */}
                  <div className="aloop__kpi-strip" data-testid="agent-loop-progress-ledger">
                    <Badge tone={STATUS_TONE[selectedRun.status]}>{t(`agentLoop.status.${selectedRun.status}`)}</Badge>
                    <span>R{selectedRun.currentRound}/{selectedRun.maxRounds}</span>
                    {passRate.total > 0 && (
                      <Badge
                        tone={passRate.rate >= 80 && passRate.rolledBack === 0 ? 'success' : passRate.rate >= 50 ? 'warning' : 'danger'}
                        data-testid="agent-loop-kpi-pass-rate"
                      >
                        {t('agentLoop.kpi.passRate', { rate: passRate.rate, passed: passRate.passed, total: passRate.total })}
                        {passRate.rolledBack > 0 ? ` · ${t('agentLoop.kpi.rollbacks', { count: passRate.rolledBack })}` : ''}
                      </Badge>
                    )}
                    {scoreText && (
                      <Badge tone={progress.scoreDelta && progress.scoreDelta > 0 ? 'success' : 'neutral'}>
                        {t('agentLoop.progress.score')}: {scoreText}
                        {progress.scoreDelta ? ` (${progress.scoreDelta > 0 ? '+' : ''}${progress.scoreDelta})` : ''}
                      </Badge>
                    )}
                    {findingsText !== null && (
                      <Badge tone={progress.latestFindings === 0 ? 'success' : 'neutral'}>
                        {t('agentLoop.progress.findings')}: {findingsText}
                        {progress.resolvedTotal > 0 ? ` (${t('agentLoop.progress.resolvedCount', { count: progress.resolvedTotal })})` : ''}
                      </Badge>
                    )}
                    {progress.totalFilesTouched.length > 0 && (
                      <Badge tone="brand">
                        {t('agentLoop.progress.filesCount', { count: progress.totalFilesTouched.length })}
                      </Badge>
                    )}
                    {kb && (kb.invariants.length > 0 || kb.failurePatterns.length > 0 || kb.frontierQueue.length > 0 || kb.stats.totalRounds > 0) && (
                      <button
                        type="button"
                        className="aloop__pill-btn"
                        onClick={() => void openPreparedDoc({ kind: 'knowledge' }, t('agentLoop.knowledge.docTitle'))}
                        data-testid="agent-loop-open-knowledge"
                      >
                        <BookOpen size={11} />
                        {t('agentLoop.knowledge.pill', {
                          invariants: kb.invariants.length,
                          failures: kb.failurePatterns.length,
                          frontier: kb.frontierQueue.length
                        })}
                      </button>
                    )}
                    {progress.totalValues > 0 && (
                      <button
                        type="button"
                        className="aloop__pill-btn"
                        onClick={() => setShowValuesDetail((v) => !v)}
                        data-testid="agent-loop-run-values"
                      >
                        <Target size={11} />
                        {t('agentLoop.compact.showValues', { verified: progress.verifiedValues, total: progress.totalValues })}
                        {showValuesDetail ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                      </button>
                    )}
                    {selectedRun.deadlineAt && running && <RemainingBudgetBadge deadlineAt={selectedRun.deadlineAt} />}
                    {selectedRun.workingBranch && <span className="aloop__mono-tag">{selectedRun.workingBranch}</span>}
                  </div>

                  {/* 価値要件の内訳（押したときだけ展開） */}
                  {showValuesDetail && (selectedRun.valueRequirements?.length ?? 0) > 0 && (
                    <div className="aloop__val-checklist">
                      {selectedRun.valueRequirements!.map((req) => (
                        <div key={req.id} className="aloop__val-item">
                          {req.status === 'verified' ? (
                            <CheckCircle2 size={13} className="aloop__val-icon--ok" />
                          ) : req.status === 'failed' ? (
                            <XCircle size={13} className="aloop__val-icon--fail" />
                          ) : (
                            <Circle size={13} className="aloop__val-icon--pending" />
                          )}
                          <strong>{req.id}</strong>
                          <span className="aloop__val-text">{req.text}</span>
                          {req.lastNote && <span className="aloop__muted">— {req.lastNote}</span>}
                        </div>
                      ))}
                    </div>
                  )}

                  {selectedRun.error && (
                    <div className="aloop__error-banner" role="alert">{selectedRun.error}</div>
                  )}
                  {selectedRun.finalSummary && !running && (
                    <div className="aloop__final-line">{selectedRun.finalSummary}</div>
                  )}
                </section>

                {/* 実行中 Agent のライブバー（端的な1行の今の動き＋必要時のみターミナル展開） */}
                {resolvedLiveLogs.length > 0 && (
                  <div className="aloop__live-stack" data-testid="agent-loop-live-log">
                    {resolvedLiveLogs.map((log) => (
                      <CompactLiveAgentBar
                        key={`${log.runId}-${log.round}-${log.role}-${log.ptyId ?? 'headless'}`}
                        log={log}
                        runStatus={selectedRun.status}
                        useMainTriage={selectedRun.useMainAgentTriage !== false}
                        agentModels={state.agentModels}
                        onResend={() => void resendStepPrompt(log.runId, log.role)}
                        onComplete={() => void completeStep(log.runId, log.role)}
                        onOpenFile={openStepFile}
                      />
                    ))}
                  </div>
                )}

                {/* ラウンド一覧（アコーディオン：最新1件のみ簡潔展開、過去ラウンドは1行で折りたたみ） */}
                <div className="aloop__rounds-list">
                  {reversedRounds.map((round, idx) => (
                    <CompactRoundRow
                      key={round.round}
                      runId={selectedRun.id}
                      round={round}
                      defaultExpanded={idx === 0}
                      roundDelta={deltaByRound.get(round.round)}
                      nextRoundDelta={deltaByRound.get(round.round + 1)}
                      onOpenImage={(relPath, dataUrl) => {
                        if (onOpenFile) onOpenFile(relPath)
                        else setLightbox(dataUrl)
                      }}
                      onOpenPreparedDoc={(req, title) => void openPreparedDoc(req, title)}
                      onOpenLog={openStepFile}
                    />
                  ))}
                </div>
              </>
            )
          })()}
        </div>

        {/* ── 受け入れテスト先行: 人間への確認事項（選択肢つき） ── */}
        {state.acceptance && (state.acceptance.tests.length > 0 || state.acceptance.questions.length > 0) && (() => {
          const acc = state.acceptance
          const sum = summarizeAcceptance(acc)
          const open = acc.questions.filter((q) => !q.answer)
          return (
            <div className="aloop__questions" data-testid="agent-loop-questions">
              <div className="aloop__questions-summary">
                {t('agentLoop.questions.summary', {
                  total: sum.total,
                  passing: sum.passing,
                  pending: sum.pending,
                  onHold: sum.onHold,
                  disputed: sum.disputed
                })}
              </div>
              {open.map((q) => (
                <div key={q.id} className="aloop__question" data-testid={`agent-loop-question-${q.id}`}>
                  <div className="aloop__question-text">{q.question}</div>
                  <div className="aloop__question-options">
                    {q.options.map((opt, i) => (
                      <button
                        key={`${q.id}-${i}`}
                        type="button"
                        className={`aloop__pill-btn${i === q.recommended ? ' aloop__pill-btn--recommended' : ''}`}
                        disabled={busy}
                        onClick={() => void answerQuestion(q.id, opt)}
                        data-testid={`agent-loop-question-${q.id}-option-${i}`}
                      >
                        {opt}{i === q.recommended ? ` ${t('agentLoop.questions.recommended')}` : ''}
                      </button>
                    ))}
                  </div>
                  <div className="aloop__question-free">
                    <input
                      className="aloop__input"
                      value={questionNotes[q.id] ?? ''}
                      onChange={(e) => setQuestionNotes((prev) => ({ ...prev, [q.id]: e.target.value }))}
                      placeholder={t('agentLoop.questions.freePlaceholder')}
                      aria-label={t('agentLoop.questions.freePlaceholder')}
                    />
                    <Button
                      variant="ghost"
                      disabled={busy || !(questionNotes[q.id] ?? '').trim()}
                      onClick={() => void answerQuestion(q.id, questionNotes[q.id] ?? '')}
                    >
                      {t('agentLoop.questions.send')}
                    </Button>
                  </div>
                </div>
              ))}
              {open.length > 0 && <div className="aloop__questions-hint">{t('agentLoop.questions.hint')}</div>}
            </div>
          )
        })()}

        {/* ── 下部ステアリング / 実行後フィードバック踏襲バー ── */}
        {selectedRun && (() => {
          const finished = !isLoopRunning(selectedRun.status) && selectedRun.status !== 'awaiting_approval'
          return (
            <div className="aloop__steer">
              <input
                className="aloop__input aloop__steer-input"
                value={steerText}
                onChange={(e) => setSteerText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault()
                    if (finished) void startFollowUp()
                    else void sendSteer()
                  }
                }}
                placeholder={finished ? t('agentLoop.followUpPlaceholder') : t('agentLoop.steerPlaceholder')}
                aria-label={finished ? t('agentLoop.followUpPlaceholder') : t('agentLoop.steerPlaceholder')}
                data-testid="agent-loop-steer-input"
              />
              {finished ? (
                <Button
                  variant="primary"
                  icon={<Play size={13} />}
                  disabled={!steerText.trim() || busy || anyRunning}
                  onClick={() => void startFollowUp()}
                  data-testid="agent-loop-followup-start"
                >
                  {t('agentLoop.followUpStart')}
                </Button>
              ) : (
                <Button
                  variant="default"
                  icon={<Send size={13} />}
                  disabled={!steerText.trim() || busy}
                  onClick={() => void sendSteer()}
                  data-testid="agent-loop-steer-send"
                >
                  {t('agentLoop.steerSend')}
                </Button>
              )}
            </div>
          )
        })()}
      </div>

      {lightbox && (
        <div className="aloop__lightbox" onClick={() => setLightbox(null)} role="dialog" aria-modal="true">
          <img src={lightbox} alt="Screenshot preview" />
        </div>
      )}

      {logPreview && (
        <div className="aloop__lightbox" onClick={() => setLogPreview(null)} role="dialog" aria-modal="true">
          <div className="aloop__card" style={{ maxWidth: 960, width: '94vw', maxHeight: '86vh', cursor: 'default' }} onClick={(e) => e.stopPropagation()}>
            <div className="aloop__card-head">
              <div style={{ minWidth: 0, flex: 1 }}>
                <h3 className="aloop__card-title">{logPreview.title}</h3>
                <div className="aloop__modal-path" title={logPreview.relPath}>{logPreview.relPath}</div>
              </div>
              <div className="aloop__run-actions">
                <Button variant="ghost" icon={<Copy size={12} />} onClick={() => void copyPreviewText()}>
                  {t('agentLoop.audit.copy')}
                </Button>
                <IconButton size="sm" icon={<X size={14} />} label={t('common.cancel')} onClick={() => setLogPreview(null)} />
              </div>
            </div>
            <pre className="aloop__diff" style={{ maxHeight: '72vh', whiteSpace: 'pre-wrap' }}>{logPreview.text}</pre>
          </div>
        </div>
      )}
    </div>
  )
}

function RemainingBudgetBadge({ deadlineAt }: { deadlineAt: string }) {
  const t = useT()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(id)
  }, [deadlineAt])
  const deadlineMs = Date.parse(deadlineAt)
  if (!Number.isFinite(deadlineMs)) return null
  const remMin = Math.max(0, Math.ceil((deadlineMs - now) / 60_000))
  const text = remMin >= 60 ? `${Math.floor(remMin / 60)}h ${remMin % 60}m` : `${remMin}m`
  return (
    <Badge tone={remMin <= 15 ? 'warning' : 'brand'}>
      <Clock size={10} style={{ marginRight: 3, verticalAlign: '-1px' }} />
      {t('agentLoop.timeRemaining', { time: text })}
    </Badge>
  )
}

function useElapsedText(startedAt: string): string {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [startedAt])
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return '0:00'
  const sec = Math.max(0, Math.floor((now - startMs) / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

/**
 * 実行中 Agent の動きを2行で端的に表示するコンパクトバー。
 * 普段は ~56px の高さで「今どの段階で何をしているか」だけを見せ、押したときだけ内蔵ターミナルを開く。
 */
function CompactLiveAgentBar({
  log,
  runStatus,
  useMainTriage,
  agentModels,
  onResend,
  onComplete,
  onOpenFile
}: {
  log: LoopLiveLog
  runStatus: LoopStatus
  useMainTriage: boolean
  agentModels?: Record<string, LoopModelOption[]>
  onResend: () => void
  onComplete: () => void
  onOpenFile: (title: string, relPath?: string) => void
}) {
  const t = useT()
  const [showTerminal, setShowTerminal] = useState(false)
  const elapsed = useElapsedText(log.startedAt)
  const liveLine = useMemo(() => summarizeLiveAgentActivity(log.tail), [log.tail])

  const stepIndex = runStatus === 'implementing' ? 2 : runStatus === 'triaging' ? 1 : 0

  return (
    <section className="aloop__live-compact" data-testid={`agent-loop-live-${log.role}`}>
      <div className="aloop__live-head">
        <div className="aloop__live-title-row">
          <Spinner size={12} />
          <span className="aloop__step-pills">
            <span className={`aloop__step-pill${stepIndex === 0 ? ' is-active' : stepIndex > 0 ? ' is-done' : ''}`}>
              {t('agentLoop.compact.stepReview')}
            </span>
            {useMainTriage && (
              <span className={`aloop__step-pill${stepIndex === 1 ? ' is-active' : stepIndex > 1 ? ' is-done' : ''}`}>
                {t('agentLoop.compact.stepTriage')}
              </span>
            )}
            <span className={`aloop__step-pill${stepIndex === 2 ? ' is-active' : ''}`}>
              {t('agentLoop.compact.stepImplement')}
            </span>
          </span>
          <AgentIcon agent={log.agent} size={13} />
          <span>
            R{log.round} · {t(`agentLoop.role.${log.role}`)} ({formatModelDisplay(log.model, log.agent, agentModels)})
          </span>
          <Badge tone="neutral">{elapsed}</Badge>
        </div>

        <div className="aloop__run-actions">
          {log.promptFile && (
            <Button variant="ghost" icon={<FileText size={11} />} onClick={() => onOpenFile(`R${log.round} ${log.role} Prompt`, log.promptFile)} data-testid="agent-loop-live-prompt">
              {t('agentLoop.viewPrompt')}
            </Button>
          )}
          {log.ptyId && (
            <>
              <Button variant="ghost" icon={<RotateCw size={11} />} onClick={onResend} data-testid="agent-loop-term-resend">
                {t('agentLoop.terminal.resend')}
              </Button>
              <Button variant="ghost" icon={<SkipForward size={11} />} onClick={onComplete} data-testid="agent-loop-term-complete">
                {t('agentLoop.terminal.completeStep')}
              </Button>
            </>
          )}
          <Button
            variant="default"
            icon={<Terminal size={11} />}
            onClick={() => setShowTerminal((v) => !v)}
            data-testid="agent-loop-toggle-terminal"
          >
            {showTerminal ? t('agentLoop.compact.hideTerminal') : t('agentLoop.compact.showTerminal')}
          </Button>
        </div>
      </div>

      <div className="aloop__live-digest">
        <span className="aloop__live-now-label">{t('agentLoop.compact.liveNow')}</span>
        <span className="aloop__live-now-text">{liveLine || t('agentLoop.liveWaiting')}</span>
      </div>

      {showTerminal && (
        log.ptyId ? (
          <EmbeddedPtyBox ptyId={log.ptyId} />
        ) : (
          <pre className="aloop__live-pre">{log.tail || t('agentLoop.liveWaiting')}</pre>
        )
      )}
    </section>
  )
}

function EmbeddedPtyBox({ ptyId }: { ptyId: string }) {
  const hostRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const key = `agent-loop:${ptyId}`
    const handle = acquireTerminal(key)
    let cancelled = false
    void window.ade.invoke('terminal:attach', ptyId).then((info) => {
      if (cancelled) return
      if (info) handle.reattach(info.id, info.history, info.size)
      else handle.bindPty(ptyId)
      if (hostRef.current) handle.open(hostRef.current)
    }).catch(() => {
      if (cancelled) return
      handle.bindPty(ptyId)
      if (hostRef.current) handle.open(hostRef.current)
    })
    return () => {
      cancelled = true
      releaseTerminal(key, { closePty: false })
    }
  }, [ptyId])

  return (
    <div
      ref={hostRef}
      className="aloop__live-term-host"
      onClick={() => {
        const handle = acquireTerminal(`agent-loop:${ptyId}`)
        handle.focus()
      }}
    />
  )
}

/**
 * 1ラウンドを1行ヘッダー＋最小限の要点だけで見せるコンパクト・アコーディオン。
 * 詳細な文章・差分・全指摘はすべて `.md` ファイル（プレビュー）側で快適に読める。
 */
function CompactRoundRow({
  runId,
  round,
  defaultExpanded,
  roundDelta,
  nextRoundDelta,
  onOpenImage,
  onOpenPreparedDoc,
  onOpenLog
}: {
  runId: string
  round: LoopRound
  defaultExpanded: boolean
  roundDelta?: LoopRoundDelta
  nextRoundDelta?: LoopRoundDelta
  onOpenImage: (relPath: string, dataUrl: string) => void
  onOpenPreparedDoc: (req: LoopDocRequest, title: string) => void
  onOpenLog: (title: string, relPath?: string) => void
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [shots, setShots] = useState<Record<string, string>>({})

  const allShots = useMemo(
    () => [...round.context.appShots, ...round.context.benchmarkShots].slice(0, 8),
    [round.context.appShots, round.context.benchmarkShots]
  )

  useEffect(() => {
    if (!expanded) return
    let cancelled = false
    for (const s of allShots) {
      if (shots[s.image]) continue
      void window.ade.invoke('agentLoop:image', s.image).then((url) => {
        if (!cancelled && url) setShots((prev) => ({ ...prev, [s.image]: url }))
      }).catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [expanded, allShots])

  const filesCount = useMemo(() => {
    return new Set([
      ...(round.implement?.filesChanged ?? []),
      ...(round.implement?.gitChangedFiles ?? [])
    ]).size
  }, [round.implement])

  const effectiveFindings = round.triage ? round.triage.acceptedFindings : (round.review?.findings ?? [])
  const resolvedCount = (roundDelta?.resolvedFromPrevious.length ?? 0) || (nextRoundDelta?.resolvedFromPrevious.length ?? 0)
  const headline = round.implement?.summary
    || round.triage?.summary
    || round.review?.summary
    || round.error
    || t('agentLoop.compact.noSummaryYet')

  const detChecks = round.context.deterministicChecks?.filter((c) => c.status !== 'skipped') ?? []
  const detFailed = detChecks.filter((c) => c.status === 'failed').length
  const detPassed = detChecks.filter((c) => c.status === 'passed').length

  return (
    <section className="aloop__round-compact" data-testid={`agent-loop-round-${round.round}`}>
      <div
        className="aloop__round-summary-bar"
        onClick={() => setExpanded((v) => !v)}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            setExpanded((v) => !v)
          }
        }}
      >
        <span className="aloop__round-left">
          {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <strong>R{round.round}</strong>
          {round.qualityGate && (
            <Badge tone={round.qualityGate.passed ? 'success' : round.qualityGate.rolledBack ? 'danger' : 'warning'}>
              {round.qualityGate.passed
                ? t('agentLoop.kpi.roundPass')
                : round.qualityGate.rolledBack
                  ? t('agentLoop.kpi.roundRolledBack')
                  : t('agentLoop.kpi.roundFail')}
            </Badge>
          )}
          {round.review?.valueProofScore !== undefined && (
            <Badge tone={round.review.valueProofScore >= 85 ? 'success' : 'neutral'}>
              {round.review.valueProofScore}/100
              {roundDelta?.scoreDelta ? ` (${roundDelta.scoreDelta > 0 ? '+' : ''}${roundDelta.scoreDelta})` : ''}
            </Badge>
          )}
          {resolvedCount > 0 && (
            <Badge tone="success">{t('agentLoop.progress.roundResolved', { count: resolvedCount })}</Badge>
          )}
          {filesCount > 0 && (
            <Badge tone="brand">{t('agentLoop.progress.filesCount', { count: filesCount })}</Badge>
          )}
          {round.context.deterministicGate && !round.context.deterministicGate.ok && (
            <Badge tone="danger">{t('agentLoop.gate.failedFastTrack')}</Badge>
          )}
          {round.e2eSkippedChrome && (
            <Badge tone="brand">{t('agentLoop.e2eFastBadge')}</Badge>
          )}
          {detChecks.length > 0 && (
            <Badge tone={detFailed > 0 ? 'danger' : 'success'}>
              {detFailed > 0
                ? t('agentLoop.detTools.roundFailed', { failed: detFailed })
                : `${detPassed}/${detChecks.length} OK`}
            </Badge>
          )}
          <span className="aloop__round-headline" title={headline}>{headline}</span>
        </span>

        <span className="aloop__round-right" onClick={(e) => e.stopPropagation()}>
          {detChecks.length > 0 && (
            <button
              type="button"
              className="aloop__pill-btn"
              onClick={() => onOpenPreparedDoc({ kind: 'deterministic', runId, round: round.round }, `R${round.round} Deterministic Checks`)}
              data-testid={`agent-loop-round-det-${round.round}`}
            >
              <ShieldCheck size={11} />
              MD
            </button>
          )}
          <Button
            variant="ghost"
            icon={<FileText size={12} />}
            onClick={() => onOpenPreparedDoc({ kind: 'round', runId, round: round.round }, `Round ${round.round} README (MD)`)}
            data-testid={`agent-loop-round-readme-${round.round}`}
          >
            {t('agentLoop.viewRoundReadme')}
          </Button>
        </span>
      </div>

      {expanded && (
        <div className="aloop__round-compact-body">
          {round.error && <div className="aloop__error-banner" role="alert">{round.error}</div>}

          {/* 1. 検証・判断（1〜2行） */}
          {(round.review || round.triage) && (
            <div className="aloop__compact-row">
              <span className="aloop__compact-label">
                <Eye size={12} />
                {t('agentLoop.audit.verified')}
              </span>
              <div className="aloop__compact-content">
                <span className="aloop__compact-text">{round.triage?.summary || round.review?.summary}</span>
                {effectiveFindings.length > 0 && (
                  <div className="aloop__compact-chips">
                    {effectiveFindings.slice(0, 5).map((f) => (
                      <Badge key={f.id} tone={f.severity === 'critical' || f.severity === 'high' ? 'danger' : 'neutral'}>
                        {f.id}: {f.title.slice(0, 36)}
                      </Badge>
                    ))}
                    {effectiveFindings.length > 5 && <span className="aloop__muted">+{effectiveFindings.length - 5}</span>}
                  </div>
                )}
              </div>
              <div className="aloop__compact-links">
                {round.review?.reportFile && (
                  <Button variant="ghost" icon={<FileText size={11} />} onClick={() => onOpenLog(`R${round.round} Review (MD)`, round.review?.reportFile)}>
                    {t('agentLoop.role.reviewer')}
                  </Button>
                )}
                {round.triage?.triageReportFile && (
                  <Button variant="ghost" icon={<FileText size={11} />} onClick={() => onOpenLog(`R${round.round} Triage (MD)`, round.triage?.triageReportFile)}>
                    {t('agentLoop.role.main')}
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* 2. 改善内容（箇条書き最大4件＋コミット/差分リンク） */}
          {round.implement && (
            <div className="aloop__compact-row">
              <span className="aloop__compact-label">
                <Code2 size={12} />
                {t('agentLoop.audit.improved')}
              </span>
              <div className="aloop__compact-content">
                {round.implement.completedItems && round.implement.completedItems.length > 0 ? (
                  <ul className="aloop__audit-list">
                    {round.implement.completedItems.slice(0, 4).map((item, i) => (
                      <li key={i}>✓ {item}</li>
                    ))}
                    {round.implement.completedItems.length > 4 && (
                      <li className="aloop__muted">… +{round.implement.completedItems.length - 4}</li>
                    )}
                  </ul>
                ) : (
                  <span className="aloop__compact-text">{round.implement.summary}</span>
                )}
              </div>
              <div className="aloop__compact-links">
                {round.implement.commitSha && (
                  <span className="aloop__mono-tag">{round.implement.commitSha.slice(0, 7)}</span>
                )}
                <Button
                  variant="ghost"
                  icon={<FileText size={11} />}
                  onClick={() => onOpenPreparedDoc({ kind: 'implement', runId, round: round.round }, `R${round.round} Implement (MD)`)}
                >
                  {t('agentLoop.viewImplementReport')}
                </Button>
                {round.implement.diffFile && (
                  <Button variant="ghost" onClick={() => onOpenLog(`R${round.round} Diff`, round.implement?.diffFile)}>
                    .diff
                  </Button>
                )}
              </div>
            </div>
          )}

          {/* 3. スクショ（横1列の小さいサムネイル帯） */}
          {allShots.length > 0 && (
            <div className="aloop__thumbs-strip">
              {allShots.map((s) => (
                <button
                  key={s.image}
                  type="button"
                  className="aloop__thumb"
                  title={s.label}
                  onClick={() => onOpenImage(s.image, shots[s.image] ?? '')}
                >
                  {shots[s.image] ? (
                    <img src={shots[s.image]} alt={s.label} />
                  ) : (
                    <span className="aloop__muted">{s.label.slice(0, 10)}</span>
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}

function formatModelOptionLabel(opt: LoopModelOption): string {
  if (opt.version && opt.version !== opt.id) return `${opt.label} (${opt.id} → ${opt.version})`
  if (opt.label !== opt.id) return `${opt.label} (${opt.id})`
  return opt.id
}

function fallbackAgentOptions(): Array<Pick<AgentOption, 'id' | 'label' | 'installed'>> {
  return [
    { id: 'claude', label: 'Claude Code', installed: true },
    { id: 'antigravity', label: 'Antigravity', installed: true },
    { id: 'codex', label: 'Codex', installed: true },
    { id: 'gemini', label: 'Gemini CLI', installed: false }
  ]
}

function formatShortTime(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function shortHost(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, '') } catch { return url }
}

// 未使用警告防止のため参照用パスヘルパーを再エクスポート可能に保つ
void roundStepArtifactPath

export { DEFAULT_AGENT_LOOP_CONFIG }
