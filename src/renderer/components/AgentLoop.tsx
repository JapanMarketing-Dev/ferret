import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  Circle,
  Code2,
  Crown,
  ExternalLink,
  FileText,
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
import {
  AGENT_LOOP_LIMITS,
  DEFAULT_AGENT_LOOP_CONFIG,
  DEFAULT_AGENT_LOOP_PROMPT,
  computeFindingsTrend,
  defaultModelForAgent,
  formatModelDisplay,
  isLoopRunning,
  mergedBenchmarks,
  modelsForAgent,
  sanitizeBenchmarkUrl,
  type AgentLoopConfig,
  type AgentLoopState,
  type LoopExecutionEngine,
  type LoopExecutionMode,
  type LoopFinding,
  type LoopLiveLog,
  type LoopModelOption,
  type LoopRole,
  type LoopRound,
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

/**
 * 中央の「エージェントループ」タブ。
 *
 * - メイン Agent（統括・指摘精査・価値判定）＋ 配下のサブエージェント（Chrome レビュー → MD レポート作成 / 実装 / セキュリティ）を選択して構成。
 * - すべてサブスク CLI 枠内で実行し、設定に保存された固定プロンプトを毎回自動で呼び出す。
 * - 「人間がこのシステムに求める価値」フォームを完全に言語化し、全項目が達成されるまでループを回す。
 * - 実行中は本物の内蔵ターミナル（PTY + xterm.js）でリアルタイムに中身を確認・直接操作できる。
 */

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
  onOpenBrowser
}: {
  state: AgentLoopState
  liveLog: LoopLiveLog | null
  liveLogs?: LoopLiveLog[]
  folderPath: string | null
  onOpenBrowser?: () => void
}) {
  const t = useT()
  const toast = useToast()
  const [agents, setAgents] = useState<AgentOption[]>([])
  const [draft, setDraft] = useState<AgentLoopConfig>(state.config)
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const [bmLabel, setBmLabel] = useState('')
  const [bmUrl, setBmUrl] = useState('')
  const [bmNote, setBmNote] = useState('')
  const [newValueReq, setNewValueReq] = useState('')
  const [editingPrompt, setEditingPrompt] = useState(false)
  const [globalPromptDraft, setGlobalPromptDraft] = useState(state.defaultPrompt ?? DEFAULT_AGENT_LOOP_PROMPT)
  const [showErrors, setShowErrors] = useState(false)
  const [showLessons, setShowLessons] = useState(false)
  const [showFerretFeedback, setShowFerretFeedback] = useState(false)
  const [customModelRoles, setCustomModelRoles] = useState<Partial<Record<LoopRole | 'fallback', boolean>>>({})
  const [refreshingModels, setRefreshingModels] = useState(false)
  const [steerText, setSteerText] = useState('')
  const [busy, setBusy] = useState(false)
  const [lightbox, setLightbox] = useState<string | null>(null)
  const [logPreview, setLogPreview] = useState<{ title: string; text: string } | null>(null)

  useEffect(() => {
    setDraft(state.config)
  }, [state.config, state.projectRoot])

  useEffect(() => {
    setGlobalPromptDraft(state.defaultPrompt ?? DEFAULT_AGENT_LOOP_PROMPT)
  }, [state.defaultPrompt])

  useEffect(() => {
    void window.ade.invoke('agents:list', false).then(setAgents).catch(() => undefined)
  }, [])

  // 実行中のランがあれば自動的に選択する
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
    const next: AgentLoopConfig = {
      ...draft,
      roles: {
        ...draft.roles,
        [role]: { ...draft.roles[role], ...patch }
      }
    }
    persistDraft(next)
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
      // 既知カタログをそのまま使う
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
    const next: AgentLoopConfig = {
      ...draft,
      benchmarks: [
        ...draft.benchmarks.filter((b) => b.url !== url),
        { id: `bm-${Date.now().toString(36)}`, label, url, ...(exploreNote ? { exploreNote } : {}) }
      ]
    }
    persistDraft(next)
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

  const openStepFile = async (title: string, relPath?: string) => {
    if (!relPath) return
    const text = await window.ade.invoke('agentLoop:readReport', relPath).catch(() => null)
    if (!text) {
      toast({ tone: 'warning', message: t('agentLoop.logUnavailable') })
      return
    }
    setLogPreview({ title, text })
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

  const renderRoleCard = (role: LoopRole, highlightMain = false) => {
    const Icon = ROLE_ICON[role]
    const roleCfg = draft.roles[role]
    const installed = agentInstalledMap.get(roleCfg.agent)
    const modelOptions = modelsForAgent(roleCfg.agent, state.agentModels)
    const knownModel = modelOptions.find((m) => m.id === roleCfg.model)
    const isCustomMode = !!customModelRoles[role] || (!!roleCfg.model && !knownModel)
    const selectValue = isCustomMode ? CUSTOM_MODEL_SENTINEL : roleCfg.model
    const isSecurityOff = role === 'security' && draft.securityMode === 'off'
    const isMainOff = role === 'main' && !draft.useMainAgentTriage
    const securityBadge =
      role === 'security'
        ? draft.securityMode === 'parallel'
          ? t('agentLoop.securityBadge.parallel')
          : draft.securityMode === 'on-approve'
            ? t('agentLoop.securityBadge.onApprove')
            : draft.securityMode === 'off'
              ? t('agentLoop.securityBadge.off')
              : null
        : null
    const versionReadout = knownModel?.version && knownModel.version !== knownModel.id
      ? `${knownModel.id} → ${knownModel.version}`
      : roleCfg.model || t('agentLoop.modelDefault')

    return (
      <div
        className={`aloop__role${highlightMain ? ' aloop__role--main' : ''}${activeRolesNow.has(role) ? ' aloop__role--active' : ''}${isSecurityOff || isMainOff ? ' aloop__role--muted' : ''}`}
        data-testid={`agent-loop-role-${role}`}
      >
        <div className="aloop__role-head">
          <span className="aloop__role-name">
            <Icon size={13} strokeWidth={1.75} />
            {t(`agentLoop.role.${role}`)}
          </span>
          <span className="aloop__role-badges">
            {securityBadge && (
              <Badge tone={draft.securityMode === 'parallel' ? 'brand' : 'neutral'}>
                {securityBadge}
              </Badge>
            )}
            {installed !== undefined && (
              <Badge tone={installed ? 'success' : 'warning'}>
                {installed ? t('agentLoop.cliReady') : t('agentLoop.cliMissing')}
              </Badge>
            )}
          </span>
        </div>
        <div className={highlightMain ? 'aloop__role-fields aloop__role-fields--row' : 'aloop__role-fields'}>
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
          {isCustomMode ? (
            <input
              className="aloop__input"
              value={roleCfg.model}
              placeholder={t('agentLoop.modelCustomPlaceholder')}
              aria-label={t('agentLoop.modelLabel')}
              onChange={(e) => updateRole(role, { model: e.target.value })}
              data-testid={`agent-loop-model-${role}`}
            />
          ) : (
            <div className="aloop__model-version" title={versionReadout} data-testid={`agent-loop-model-version-${role}`}>
              {versionReadout}
            </div>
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
            icon={<Plus size={13} />}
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
                    <span>{t('agentLoop.roundProgress', { current: run.currentRound, max: run.maxRounds })}</span>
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
          {/* ── コントロールプレーン設定カード（新規作成中、またはランが無いときに展開） ── */}
          {(creatingNew || !selectedRun) && (
            <section className="aloop__card" data-testid="agent-loop-setup">
              <div className="aloop__card-head">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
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

              {/* ── 1. 人間がこのシステムに求める価値フォーム（すべてできるまで回る） ── */}
              <div className="aloop__values-box" data-testid="agent-loop-human-values">
                <div className="aloop__card-head">
                  <span className="aloop__role-name">
                    <Target size={14} strokeWidth={1.75} />
                    {t('agentLoop.values.title')}
                  </span>
                  <span className="aloop__muted">{t('agentLoop.values.hint')}</span>
                </div>
                <div className="aloop__muted" data-testid="agent-loop-skill-tip">{t('agentLoop.values.skillTip')}</div>

                <textarea
                  className="aloop__textarea aloop__textarea--values"
                  value={draft.systemValueStatement}
                  onChange={(e) => persistDraft({ ...draft, systemValueStatement: e.target.value })}
                  placeholder={t('agentLoop.values.statementPlaceholder')}
                  aria-label={t('agentLoop.values.statementLabel')}
                  data-testid="agent-loop-system-value"
                />

                <div className="aloop__req-head">
                  <span className="aloop__muted">{t('agentLoop.values.reqLabel')}</span>
                  {(draft.valueRequirements?.length ?? 0) > 0 && (
                    <Badge tone="brand">{draft.valueRequirements.length} 件</Badge>
                  )}
                </div>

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
                        <IconButton
                          size="sm"
                          icon={<X size={12} />}
                          label={t('common.delete')}
                          onClick={() => removeValueReq(req.id)}
                        />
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
                  <Button
                    variant="default"
                    icon={<Plus size={13} />}
                    onClick={() => addValueRequirements(newValueReq)}
                    data-testid="agent-loop-value-req-add"
                  >
                    {t('agentLoop.values.addReq')}
                  </Button>
                </div>
              </div>

              {/* ── 2. 固定ループプロンプト（設定から毎回自動で呼ばれる） ── */}
              <div className="aloop__prompt-box" data-testid="agent-loop-prompt-box">
                <div className="aloop__card-head">
                  <span className="aloop__role-name">
                    <FileText size={13} strokeWidth={1.75} />
                    {t('agentLoop.prompt.title')}
                  </span>
                  <div className="aloop__run-actions">
                    <span className="aloop__muted">{t('agentLoop.prompt.hint')}</span>
                    <Button variant="ghost" onClick={() => setEditingPrompt((v) => !v)} data-testid="agent-loop-prompt-toggle">
                      {editingPrompt ? t('agentLoop.prompt.hide') : t('agentLoop.prompt.edit')}
                    </Button>
                  </div>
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

              {/* ── 3. Main Agent ＋ 配下 Subagents 構成 ── */}
              <div className="aloop__hierarchy" data-testid="agent-loop-pipeline">
                {renderRoleCard('main', true)}

                <div className="aloop__subagents-header">
                  <span className="aloop__muted">{t('agentLoop.subagentsLabel')}</span>
                </div>

                <div className={`aloop__pipeline${draft.securityMode === 'off' ? ' aloop__pipeline--two' : ''}`}>
                  {(draft.securityMode === 'off' ? (['reviewer', 'implementer'] as const) : (['reviewer', 'implementer', 'security'] as const)).map((role, idx) => (
                    <div key={role} style={{ display: 'contents' }}>
                      {idx > 0 && (
                        <div className="aloop__pipe-arrow" aria-hidden="true">
                          <ArrowRight size={15} />
                        </div>
                      )}
                      {renderRoleCard(role, false)}
                    </div>
                  ))}
                </div>
              </div>

              {/* ── 4. ループ動作オプション ── */}
              <div className="aloop__controls">
                <label className="aloop__control-group">
                  <span>{t('agentLoop.engineLabel')}</span>
                  <select
                    className="aloop__select"
                    value={draft.executionEngine}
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
                  <span>{t('agentLoop.maxRoundsLabel')}</span>
                  <input
                    type="number"
                    min={AGENT_LOOP_LIMITS.minRounds}
                    max={AGENT_LOOP_LIMITS.maxRounds}
                    className="aloop__input"
                    value={draft.maxRounds}
                    onChange={(e) => persistDraft({
                      ...draft,
                      maxRounds: Math.max(AGENT_LOOP_LIMITS.minRounds, Math.min(AGENT_LOOP_LIMITS.maxRounds, Number(e.target.value) || 15))
                    })}
                    data-testid="agent-loop-max-rounds"
                  />
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.useMainAgentTriage}
                    onChange={(e) => persistDraft({ ...draft, useMainAgentTriage: e.target.checked })}
                    data-testid="agent-loop-opt-main-triage"
                  />
                  {t('agentLoop.optMainTriage')}
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.continueUntilAllValuesMet}
                    onChange={(e) => persistDraft({ ...draft, continueUntilAllValuesMet: e.target.checked })}
                    data-testid="agent-loop-opt-until-values"
                  />
                  {t('agentLoop.optUntilAllValues')}
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.useChrome}
                    onChange={(e) => persistDraft({ ...draft, useChrome: e.target.checked })}
                    data-testid="agent-loop-opt-chrome"
                  />
                  {t('agentLoop.optChrome')}
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.useGoalCommand}
                    onChange={(e) => persistDraft({ ...draft, useGoalCommand: e.target.checked })}
                    data-testid="agent-loop-opt-goal"
                  />
                  {t('agentLoop.optGoalCommand')}
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.autoFallbackOnStall}
                    onChange={(e) => persistDraft({ ...draft, autoFallbackOnStall: e.target.checked })}
                    data-testid="agent-loop-opt-fallback"
                  />
                  {t('agentLoop.optAutoFallback')}
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.includeErrorLogs}
                    onChange={(e) => persistDraft({ ...draft, includeErrorLogs: e.target.checked })}
                  />
                  {t('agentLoop.optErrorLogs')}
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.includePreviousFeedback}
                    onChange={(e) => persistDraft({ ...draft, includePreviousFeedback: e.target.checked })}
                  />
                  {t('agentLoop.optPrevFeedback')}
                </label>

                <label className="aloop__check">
                  <input
                    type="checkbox"
                    checked={draft.autoCaptureBenchmarks}
                    onChange={(e) => persistDraft({ ...draft, autoCaptureBenchmarks: e.target.checked })}
                  />
                  {t('agentLoop.optAutoBenchmarks')}
                </label>
              </div>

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
                      aria-label={t('agentLoop.fallbackLabel')}
                      onChange={(e) => {
                        const nextAgent = e.target.value as TuiAgent
                        setCustomModelRoles((prev) => ({ ...prev, fallback: false }))
                        persistDraft({
                          ...draft,
                          fallbackImplementer: {
                            ...fb,
                            agent: nextAgent,
                            model: defaultModelForAgent(nextAgent, state.agentModels)
                          }
                        })
                      }}
                      data-testid="agent-loop-fallback-agent"
                    >
                      {(agents.length ? agents : fallbackAgentOptions()).map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}{opt.installed ? '' : ' (!)'}
                        </option>
                      ))}
                    </select>
                    <select
                      className="aloop__select"
                      value={fbSelectValue}
                      aria-label={t('agentLoop.modelLabel')}
                      onChange={(e) => {
                        const val = e.target.value
                        if (val === CUSTOM_MODEL_SENTINEL) {
                          setCustomModelRoles((prev) => ({ ...prev, fallback: true }))
                        } else {
                          setCustomModelRoles((prev) => ({ ...prev, fallback: false }))
                          persistDraft({ ...draft, fallbackImplementer: { ...fb, model: val } })
                        }
                      }}
                      data-testid="agent-loop-fallback-model-select"
                    >
                      <option value="">{t('agentLoop.modelDefault')}</option>
                      {fbModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {formatModelOptionLabel(m)}
                        </option>
                      ))}
                      <option value={CUSTOM_MODEL_SENTINEL}>{t('agentLoop.modelCustom')}</option>
                    </select>
                    {fbCustom ? (
                      <input
                        className="aloop__input"
                        value={fb.model}
                        placeholder={t('agentLoop.modelCustomPlaceholder')}
                        onChange={(e) => persistDraft({ ...draft, fallbackImplementer: { ...fb, model: e.target.value } })}
                        data-testid="agent-loop-fallback-model"
                      />
                    ) : (
                      <span className="aloop__model-version">
                        {formatModelDisplay(fb.model, fb.agent, state.agentModels)}
                      </span>
                    )}
                  </div>
                )
              })()}

              {/* ── 5. ベンチマークサイト（Chrome で開いてログイン → サブエージェントが全画面探索） ── */}
              <div className="aloop__benchmarks">
                <div className="aloop__card-head">
                  <span className="aloop__role-name">
                    <Globe size={13} strokeWidth={1.75} />
                    {t('agentLoop.benchmarks.title')}
                  </span>
                  <div className="aloop__run-actions">
                    <span className="aloop__muted">{t('agentLoop.benchmarks.hint')}</span>
                    {allBenchmarks.length > 0 && (
                      <Button variant="default" icon={<ExternalLink size={12} />} onClick={() => void openAllBenchmarksInChrome()} data-testid="agent-loop-open-all-chrome">
                        {t('agentLoop.benchmarks.openAllChrome')}
                      </Button>
                    )}
                  </div>
                </div>
                {allBenchmarks.length > 0 && (
                  <div className="aloop__bm-list">
                    {allBenchmarks.map((bm) => (
                      <span key={bm.url} className="aloop__bm-chip">
                        <span>{bm.label}</span>
                        <span className="aloop__muted">{shortHost(bm.url)}</span>
                        {bm.exploreNote && <span className="aloop__bm-note" title={bm.exploreNote}>({bm.exploreNote})</span>}
                        <Button
                          variant="ghost"
                          icon={<ExternalLink size={11} />}
                          onClick={() => void openBenchmarkInChrome(bm.url)}
                          data-testid={`agent-loop-bm-chrome-${bm.id}`}
                        >
                          {t('agentLoop.benchmarks.openChrome')}
                        </Button>
                        <IconButton
                          size="sm"
                          icon={<Globe size={12} />}
                          label={t('agentLoop.benchmarks.open')}
                          title={t('agentLoop.benchmarks.open')}
                          onClick={() => void openBenchmarkInBrowser(bm.url)}
                        />
                        {!bm.fromTarget && (
                          <IconButton
                            size="sm"
                            icon={<X size={12} />}
                            label={t('common.delete')}
                            onClick={() => removeBenchmark(bm.url)}
                          />
                        )}
                      </span>
                    ))}
                  </div>
                )}
                <div className="aloop__bm-add aloop__bm-add--with-note">
                  <input
                    className="aloop__input"
                    value={bmLabel}
                    onChange={(e) => setBmLabel(e.target.value)}
                    placeholder={t('agentLoop.benchmarks.labelPlaceholder')}
                  />
                  <input
                    className="aloop__input"
                    value={bmUrl}
                    onChange={(e) => setBmUrl(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') addBenchmark() }}
                    placeholder="https://benchmark-site.example.com"
                    data-testid="agent-loop-benchmark-url"
                  />
                  <input
                    className="aloop__input"
                    value={bmNote}
                    onChange={(e) => setBmNote(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') addBenchmark() }}
                    placeholder={t('agentLoop.benchmarks.notePlaceholder')}
                    data-testid="agent-loop-benchmark-note"
                  />
                  <Button variant="default" icon={<Plus size={13} />} onClick={addBenchmark} data-testid="agent-loop-benchmark-add">
                    {t('agentLoop.benchmarks.add')}
                  </Button>
                </div>
              </div>
            </section>
          )}

          {/* ── 収集済みコンテキスト帯 ── */}
          <div className="aloop__context-bar">
            <button
              type="button"
              className={`aloop__pill-btn${state.browserErrors.length > 0 ? ' aloop__pill-btn--error' : ''}`}
              onClick={() => setShowErrors((v) => !v)}
              data-testid="agent-loop-errors-toggle"
            >
              <AlertTriangle size={13} />
              {t('agentLoop.context.errors', { count: state.browserErrors.length })}
            </button>
            <button
              type="button"
              className="aloop__pill-btn"
              onClick={() => setShowLessons((v) => !v)}
              data-testid="agent-loop-lessons-toggle"
            >
              <BookOpen size={13} />
              {t('agentLoop.context.lessons', { count: lessonsCount })}
            </button>
            <button
              type="button"
              className="aloop__pill-btn"
              onClick={() => setShowFerretFeedback((v) => !v)}
              data-testid="agent-loop-feedback-toggle"
            >
              <Sparkles size={13} />
              {t('agentLoop.context.ferretFeedback', { count: state.ferretFeedback?.themesCount ?? 0 })}
            </button>
            <span className="aloop__muted">
              {t('agentLoop.context.benchmarks', { count: allBenchmarks.length })}
            </span>
          </div>

          {showErrors && (
            <section className="aloop__drawer" data-testid="agent-loop-errors-drawer">
              <div className="aloop__card-head">
                <strong>{t('agentLoop.context.errorsTitle')}</strong>
                {state.browserErrors.length > 0 && (
                  <Button variant="ghost" onClick={() => void clearErrors()}>
                    {t('agentLoop.context.clearErrors')}
                  </Button>
                )}
              </div>
              {state.browserErrors.length === 0 ? (
                <span className="aloop__muted">{t('agentLoop.context.noErrors')}</span>
              ) : (
                state.browserErrors.slice(0, 30).map((err) => (
                  <div key={err.id} className="aloop__err-row">
                    <Badge tone={err.kind === 'console-warn' ? 'warning' : 'danger'}>{err.kind}</Badge>{' '}
                    <span>{err.message}</span>
                    {err.url && <span className="aloop__muted"> ({err.url})</span>}
                  </div>
                ))
              )}
            </section>
          )}

          {showLessons && (
            <section className="aloop__drawer" data-testid="agent-loop-lessons-drawer">
              <div className="aloop__card-head">
                <strong>{t('agentLoop.context.lessonsTitle')}</strong>
              </div>
              {state.lessons.trim() ? (
                <pre className="aloop__lessons-pre">{state.lessons}</pre>
              ) : (
                <span className="aloop__muted">{t('agentLoop.context.noLessons')}</span>
              )}
            </section>
          )}

          {showFerretFeedback && (
            <section className="aloop__drawer" data-testid="agent-loop-feedback-drawer">
              <div className="aloop__card-head">
                <strong>{t('agentLoop.context.ferretFeedbackTitle')}</strong>
                {state.ferretFeedback?.path && (
                  <code className="aloop__muted">{state.ferretFeedback.path}</code>
                )}
              </div>
              {state.ferretFeedback?.preview ? (
                <pre className="aloop__lessons-pre">{state.ferretFeedback.preview}</pre>
              ) : (
                <span className="aloop__muted">{t('agentLoop.context.noFerretFeedback')}</span>
              )}
            </section>
          )}

          {/* ── 選択中のランの詳細 ── */}
          {selectedRun && (
            <>
              <section className="aloop__card" data-testid="agent-loop-run-detail">
                <div className="aloop__run-header">
                  <div>
                    <h2 className="aloop__run-heading">{selectedRun.goal || t('agentLoop.defaultGoalTitle')}</h2>
                    <div className="aloop__run-meta" style={{ marginTop: 4 }}>
                      <Badge tone={STATUS_TONE[selectedRun.status]}>{t(`agentLoop.status.${selectedRun.status}`)}</Badge>
                      <span>{t('agentLoop.roundProgress', { current: selectedRun.currentRound, max: selectedRun.maxRounds })}</span>
                      {selectedRun.executionEngine !== 'headless' && <Badge tone="brand">Terminal</Badge>}
                      {selectedRun.useGoalCommand && <Badge tone="brand">/goal</Badge>}
                      {selectedRun.useChrome && <Badge tone="neutral">Chrome</Badge>}
                      {selectedRun.securityMode === 'parallel' && <Badge tone="brand">{t('agentLoop.securityBadge.parallel')}</Badge>}
                      {(() => {
                        const trend = computeFindingsTrend(selectedRun.rounds)
                        if (trend.length === 0) return null
                        const last = trend[trend.length - 1]!
                        const prev = trend.length >= 2 ? trend[trend.length - 2]! : null
                        const tone: BadgeTone = last === 0 ? 'success' : prev !== null && last >= prev ? 'warning' : 'neutral'
                        return (
                          <Badge tone={tone} data-testid="agent-loop-findings-trend">
                            {t('agentLoop.findingsTrend', { trend: trend.join(' → ') })}
                          </Badge>
                        )
                      })()}
                      <span>
                        {selectedRun.useMainAgentTriage !== false && selectedRun.roles.main
                          ? `Main ${selectedRun.roles.main.agent}:${formatModelDisplay(selectedRun.roles.main.model, selectedRun.roles.main.agent, state.agentModels)} | `
                          : ''}
                        {selectedRun.roles.reviewer.agent}:{formatModelDisplay(selectedRun.roles.reviewer.model, selectedRun.roles.reviewer.agent, state.agentModels)}
                        {' → '}
                        {selectedRun.roles.implementer.agent}:{formatModelDisplay(selectedRun.roles.implementer.model, selectedRun.roles.implementer.agent, state.agentModels)}
                        {selectedRun.securityMode !== 'off'
                          ? ` → ${selectedRun.roles.security.agent}:${formatModelDisplay(selectedRun.roles.security.model, selectedRun.roles.security.agent, state.agentModels)}`
                          : ''}
                      </span>
                    </div>
                  </div>

                  <div className="aloop__run-actions">
                    {isLoopRunning(selectedRun.status) && (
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
                    {!isLoopRunning(selectedRun.status) && (
                      <>
                        <Button variant="default" icon={<RefreshCw size={13} />} disabled={anyRunning} onClick={() => setCreatingNew(true)}>
                          {t('agentLoop.newRun')}
                        </Button>
                        <IconButton
                          size="sm"
                          icon={<Trash2 size={14} />}
                          label={t('common.delete')}
                          onClick={() => void deleteRun(selectedRun.id)}
                        />
                      </>
                    )}
                  </div>
                </div>

                {/* 人間が求める価値の達成進捗カード */}
                {(selectedRun.systemValueStatement || (selectedRun.valueRequirements?.length ?? 0) > 0) && (
                  <div className="aloop__run-values" data-testid="agent-loop-run-values">
                    <div className="aloop__card-head">
                      <span className="aloop__role-name">
                        <Target size={13} />
                        {t('agentLoop.values.title')}
                      </span>
                      {(selectedRun.valueRequirements?.length ?? 0) > 0 && (() => {
                        const total = selectedRun.valueRequirements!.length
                        const verified = selectedRun.valueRequirements!.filter((v) => v.status === 'verified').length
                        return (
                          <Badge tone={verified === total ? 'success' : 'brand'}>
                            {t('agentLoop.values.progress', { verified, total })}
                          </Badge>
                        )
                      })()}
                    </div>
                    {selectedRun.systemValueStatement && (
                      <p className="aloop__step-summary">{selectedRun.systemValueStatement}</p>
                    )}
                    {(selectedRun.valueRequirements?.length ?? 0) > 0 && (
                      <div className="aloop__val-checklist">
                        {selectedRun.valueRequirements!.map((req) => (
                          <div key={req.id} className={`aloop__val-item aloop__val-item--${req.status}`}>
                            {req.status === 'verified' ? (
                              <CheckCircle2 size={14} className="aloop__val-icon--ok" />
                            ) : req.status === 'failed' ? (
                              <XCircle size={14} className="aloop__val-icon--fail" />
                            ) : (
                              <Circle size={14} className="aloop__val-icon--pending" />
                            )}
                            <Badge tone={req.status === 'verified' ? 'success' : req.status === 'failed' ? 'danger' : 'neutral'}>
                              {req.id}: {t(`agentLoop.values.status.${req.status}`)}
                            </Badge>
                            <span className="aloop__val-text">{req.text}</span>
                            {req.lastNote && <span className="aloop__muted">— {req.lastNote}</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {selectedRun.error && (
                  <div className="aloop__error-banner" role="alert">{selectedRun.error}</div>
                )}
                {selectedRun.finalSummary && (
                  <p className="aloop__step-summary">{selectedRun.finalSummary}</p>
                )}
              </section>

              {/* 実行中 Agent のライブターミナル（実 PTY xterm.js またはストリームログ） */}
              {resolvedLiveLogs.length > 0 && (
                <div className="aloop__live-grid" data-testid="agent-loop-live-log">
                  {resolvedLiveLogs.map((log) => (
                    log.ptyId ? (
                      <LiveTerminalPanel
                        key={`${log.runId}-${log.round}-${log.role}-${log.ptyId}`}
                        log={log}
                        agentModels={state.agentModels}
                        onResend={() => void resendStepPrompt(log.runId, log.role)}
                        onComplete={() => void completeStep(log.runId, log.role)}
                      />
                    ) : (
                      <LiveLogPanel
                        key={`${log.runId}-${log.round}-${log.role}`}
                        log={log}
                        agentModels={state.agentModels}
                      />
                    )
                  ))}
                </div>
              )}

              {/* ラウンドごとの履歴（新しいラウンドを上に表示） */}
              {[...selectedRun.rounds].reverse().map((round) => (
                <RoundCard
                  key={round.round}
                  round={round}
                  agentModels={state.agentModels}
                  onZoom={setLightbox}
                  onOpenLog={openStepFile}
                />
              ))}
            </>
          )}
        </div>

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
          <div className="aloop__card" style={{ maxWidth: 880, width: '92vw', maxHeight: '84vh', cursor: 'default' }} onClick={(e) => e.stopPropagation()}>
            <div className="aloop__card-head">
              <h3 className="aloop__card-title">{logPreview.title}</h3>
              <IconButton size="sm" icon={<X size={14} />} label={t('common.cancel')} onClick={() => setLogPreview(null)} />
            </div>
            <pre className="aloop__diff" style={{ maxHeight: '70vh', whiteSpace: 'pre-wrap' }}>{logPreview.text}</pre>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * 実行中の Agent Loop ステップを本物の内蔵ターミナル（node-pty + xterm.js）でライブ表示・直接操作するパネル。
 */
function LiveTerminalPanel({
  log,
  agentModels,
  onResend,
  onComplete
}: {
  log: LoopLiveLog
  agentModels?: Record<string, LoopModelOption[]>
  onResend: () => void
  onComplete: () => void
}) {
  const t = useT()
  const hostRef = useRef<HTMLDivElement>(null)
  const ptyId = log.ptyId!

  useLayoutEffect(() => {
    const key = `agent-loop:${ptyId}`
    const handle = acquireTerminal(key)
    let cancelled = false

    // 既存の履歴を取り直して接続する（別タブから戻ってきたときも全出力を復元）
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
    <section className="aloop__live aloop__live--terminal" data-testid={`agent-loop-live-${log.role}`}>
      <div className="aloop__live-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Spinner size={12} />
          <Terminal size={13} />
          <AgentIcon agent={log.agent} size={13} />
          {t('agentLoop.liveRunning', {
            round: log.round,
            role: t(`agentLoop.role.${log.role}`),
            agent: log.agent,
            model: formatModelDisplay(log.model, log.agent, agentModels)
          })}
        </span>
        <div className="aloop__run-actions">
          <Button variant="ghost" icon={<RotateCw size={12} />} onClick={onResend} data-testid="agent-loop-term-resend">
            {t('agentLoop.terminal.resend')}
          </Button>
          <Button variant="default" icon={<SkipForward size={12} />} onClick={onComplete} data-testid="agent-loop-term-complete">
            {t('agentLoop.terminal.completeStep')}
          </Button>
        </div>
      </div>
      <div className="aloop__live-subhead">{t('agentLoop.terminal.hint')}</div>
      <div
        ref={hostRef}
        className="aloop__live-term-host"
        onClick={() => {
          const handle = acquireTerminal(`agent-loop:${ptyId}`)
          handle.focus()
        }}
      />
    </section>
  )
}

function LiveLogPanel({
  log,
  agentModels
}: {
  log: LoopLiveLog
  agentModels?: Record<string, LoopModelOption[]>
}) {
  const t = useT()
  const preRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    if (preRef.current) {
      preRef.current.scrollTop = preRef.current.scrollHeight
    }
  }, [log.tail])

  return (
    <section className="aloop__live" data-testid={`agent-loop-live-${log.role}`}>
      <div className="aloop__live-head">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Spinner size={12} />
          <AgentIcon agent={log.agent} size={13} />
          {t('agentLoop.liveRunning', {
            round: log.round,
            role: t(`agentLoop.role.${log.role}`),
            agent: log.agent,
            model: formatModelDisplay(log.model, log.agent, agentModels)
          })}
        </span>
      </div>
      <pre ref={preRef} className="aloop__live-pre">
        {log.tail || t('agentLoop.liveWaiting')}
      </pre>
    </section>
  )
}

function RoundCard({
  round,
  agentModels,
  onZoom,
  onOpenLog
}: {
  round: LoopRound
  agentModels?: Record<string, LoopModelOption[]>
  onZoom: (src: string) => void
  onOpenLog: (title: string, relPath?: string) => void
}) {
  const t = useT()
  const [shots, setShots] = useState<Record<string, string>>({})
  const [showDiff, setShowDiff] = useState(false)

  const allShots = useMemo(
    () => [...round.context.appShots, ...round.context.benchmarkShots],
    [round.context.appShots, round.context.benchmarkShots]
  )

  useEffect(() => {
    let cancelled = false
    for (const s of allShots) {
      if (shots[s.image]) continue
      void window.ade.invoke('agentLoop:image', s.image).then((url) => {
        if (!cancelled && url) setShots((prev) => ({ ...prev, [s.image]: url }))
      }).catch(() => undefined)
    }
    return () => { cancelled = true }
  }, [allShots])

  return (
    <section className="aloop__round" data-testid={`agent-loop-round-${round.round}`}>
      <div className="aloop__round-head">
        <strong>{t('agentLoop.roundLabel', { n: round.round })}</strong>
        <div className="aloop__run-meta">
          {round.review?.valueProofScore !== undefined && (
            <span className="aloop__score">
              {t('agentLoop.valueScore', { score: round.review.valueProofScore })}
              <span className="aloop__score-bar">
                <span
                  className={`aloop__score-fill${round.review.valueProofScore >= 85 ? ' aloop__score-fill--ok' : ''}`}
                  style={{ width: `${round.review.valueProofScore}%` }}
                />
              </span>
            </span>
          )}
          {round.context.errors.length > 0 && (
            <Badge tone="danger">{t('agentLoop.context.errors', { count: round.context.errors.length })}</Badge>
          )}
          {round.context.gitBranch && <span>{round.context.gitBranch}</span>}
        </div>
      </div>

      <div className="aloop__round-body">
        {/* アプリ & ベンチマークのスクショ */}
        {allShots.length > 0 && (
          <div className="aloop__shots">
            {allShots.map((s) => (
              <div key={s.image} className="aloop__shot">
                {shots[s.image] ? (
                  <img src={shots[s.image]} alt={s.label} onClick={() => onZoom(shots[s.image]!)} />
                ) : (
                  <div style={{ height: 130, display: 'flex', alignItems: 'center', justifyContent: 'center' }} className="aloop__muted">…</div>
                )}
                <div className="aloop__shot-cap">
                  <Badge tone={s.kind === 'benchmark' ? 'warning' : 'neutral'}>
                    {s.kind === 'benchmark' ? t('agentLoop.shotBenchmark') : t('agentLoop.shotApp')}
                  </Badge>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.label}</span>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 1. Review Subagent (Chrome → MD Report) */}
        {round.review && (
          <div className="aloop__step" data-testid={`agent-loop-review-${round.round}`}>
            <div className="aloop__step-head">
              <span className="aloop__role-name">
                <AgentIcon agent={round.review.agent} size={14} />
                {t('agentLoop.role.reviewer')} ({round.review.agent} / {formatModelDisplay(round.review.model, round.review.agent, agentModels)})
              </span>
              <div className="aloop__run-meta">
                <Badge tone={round.review.verdict === 'ok' ? 'success' : 'warning'}>
                  {round.review.verdict === 'ok' ? t('agentLoop.verdict.ok') : t('agentLoop.verdict.needsChanges')}
                </Badge>
                <span>{(round.review.durationMs / 1000).toFixed(1)}s</span>
                {round.review.reportFile && (
                  <Button variant="default" icon={<FileText size={12} />} onClick={() => onOpenLog(`Round ${round.round} Review Report (MD)`, round.review?.reportFile)}>
                    {t('agentLoop.viewReport')}
                  </Button>
                )}
                {round.review.logFile && (
                  <Button variant="ghost" icon={<FileText size={12} />} onClick={() => onOpenLog(`Round ${round.round} Review Log`, round.review?.logFile)}>
                    {t('agentLoop.viewLog')}
                  </Button>
                )}
              </div>
            </div>
            <p className="aloop__step-summary">{round.review.summary}</p>
            {round.review.findings.length > 0 && <FindingsListView findings={round.review.findings} />}
          </div>
        )}

        {/* 2. Main Agent Triage & Value Verification */}
        {round.triage && (
          <div className="aloop__step aloop__step--triage" data-testid={`agent-loop-triage-${round.round}`}>
            <div className="aloop__step-head">
              <span className="aloop__role-name">
                <Crown size={14} />
                <AgentIcon agent={round.triage.agent} size={14} />
                {t('agentLoop.triage.title')} ({round.triage.agent} / {formatModelDisplay(round.triage.model, round.triage.agent, agentModels)})
              </span>
              <div className="aloop__run-meta">
                <Badge tone={round.triage.allHumanValuesSatisfied ? 'success' : 'warning'}>
                  {round.triage.allHumanValuesSatisfied ? t('agentLoop.triage.allMet') : t('agentLoop.triage.notAllMet')}
                </Badge>
                <Badge tone={round.triage.verdict === 'ok' ? 'success' : 'warning'}>
                  {round.triage.verdict === 'ok' ? t('agentLoop.verdict.ok') : t('agentLoop.verdict.needsChanges')}
                </Badge>
                <span>{(round.triage.durationMs / 1000).toFixed(1)}s</span>
                {round.triage.triageReportFile && (
                  <Button variant="default" icon={<FileText size={12} />} onClick={() => onOpenLog(`Round ${round.round} Main Agent Triage (MD)`, round.triage?.triageReportFile)}>
                    {t('agentLoop.viewReport')}
                  </Button>
                )}
                {round.triage.logFile && (
                  <Button variant="ghost" icon={<FileText size={12} />} onClick={() => onOpenLog(`Round ${round.round} Main Agent Log`, round.triage?.logFile)}>
                    {t('agentLoop.viewLog')}
                  </Button>
                )}
              </div>
            </div>
            <p className="aloop__step-summary">{round.triage.summary}</p>
            {round.triage.acceptedFindings.length > 0 && (
              <div>
                <div className="aloop__muted" style={{ marginBottom: 4 }}>
                  {t('agentLoop.triage.accepted', { count: round.triage.acceptedFindings.length })}
                </div>
                <FindingsListView findings={round.triage.acceptedFindings} />
              </div>
            )}
            {round.triage.dismissedFindings.length > 0 && (
              <div className="aloop__dismissed-list">
                <div className="aloop__muted">
                  {t('agentLoop.triage.dismissed', { count: round.triage.dismissedFindings.length })}
                </div>
                {round.triage.dismissedFindings.map((d) => (
                  <div key={d.id} className="aloop__dismissed-item">
                    <Badge tone={d.action === 'handled_by_main' ? 'brand' : 'neutral'}>
                      {d.action === 'handled_by_main' ? t('agentLoop.triage.handledByMain') : t('agentLoop.triage.dismissedBadge')}
                    </Badge>
                    <strong>{d.title}</strong>
                    <span className="aloop__muted">— {d.reason}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 3. Implementer Subagent (Gemini 4 Neon) */}
        {round.implement && (
          <div className="aloop__step" data-testid={`agent-loop-implement-${round.round}`}>
            <div className="aloop__step-head">
              <span className="aloop__role-name">
                <AgentIcon agent={round.implement.agent} size={14} />
                {t('agentLoop.role.implementer')} ({round.implement.agent} / {formatModelDisplay(round.implement.model, round.implement.agent, agentModels)})
                {round.implement.escalated && (
                  <span title={round.implement.escalationReason}>
                    <Badge tone="warning">
                      {t('agentLoop.escalatedBadge')}
                    </Badge>
                  </span>
                )}
              </span>
              <div className="aloop__run-meta">
                <span>{(round.implement.durationMs / 1000).toFixed(1)}s</span>
                {round.implement.gitDiffSnippet && (
                  <Button variant="ghost" onClick={() => setShowDiff((v) => !v)}>
                    {showDiff ? t('agentLoop.hideDiff') : t('agentLoop.showDiff')}
                  </Button>
                )}
                {round.implement.logFile && (
                  <Button variant="ghost" icon={<FileText size={12} />} onClick={() => onOpenLog(`Round ${round.round} Implement`, round.implement?.logFile)}>
                    {t('agentLoop.viewLog')}
                  </Button>
                )}
              </div>
            </div>
            <p className="aloop__step-summary">{round.implement.summary}</p>
            {round.implement.testsRun && (
              <div className="aloop__muted">{t('agentLoop.testsRun')}: {round.implement.testsRun}</div>
            )}
            {round.implement.filesChanged.length > 0 && (
              <div className="aloop__bm-list">
                {round.implement.filesChanged.map((f) => <Badge key={f} tone="neutral">{f}</Badge>)}
              </div>
            )}
            {showDiff && round.implement.gitDiffSnippet && (
              <UnifiedDiffView diff={round.implement.gitDiffSnippet} />
            )}
          </div>
        )}

        {/* 4. Security Subagent (Codex) */}
        {round.security && (
          <div className="aloop__step" data-testid={`agent-loop-security-${round.round}`}>
            <div className="aloop__step-head">
              <span className="aloop__role-name">
                <AgentIcon agent={round.security.agent} size={14} />
                {t('agentLoop.role.security')} ({round.security.agent} / {formatModelDisplay(round.security.model, round.security.agent, agentModels)})
              </span>
              <div className="aloop__run-meta">
                <Badge tone={round.security.verdict === 'ok' ? 'success' : 'danger'}>
                  {round.security.verdict === 'ok' ? t('agentLoop.verdict.ok') : t('agentLoop.verdict.needsChanges')}
                </Badge>
                <span>{(round.security.durationMs / 1000).toFixed(1)}s</span>
                {round.security.logFile && (
                  <Button variant="ghost" icon={<FileText size={12} />} onClick={() => onOpenLog(`Round ${round.round} Security`, round.security?.logFile)}>
                    {t('agentLoop.viewLog')}
                  </Button>
                )}
              </div>
            </div>
            <p className="aloop__step-summary">{round.security.summary}</p>
            {round.security.findings.length > 0 && <FindingsListView findings={round.security.findings} />}
          </div>
        )}
      </div>
    </section>
  )
}

function FindingsListView({ findings }: { findings: readonly LoopFinding[] }) {
  return (
    <div className="aloop__findings">
      {findings.map((f) => (
        <div key={f.id} className={`aloop__finding aloop__finding--${f.severity}`}>
          <div className="aloop__finding-head">
            <Badge tone={f.severity === 'critical' || f.severity === 'high' ? 'danger' : f.severity === 'medium' ? 'warning' : 'neutral'}>
              {f.severity}
            </Badge>
            <Badge tone="neutral">{f.category}</Badge>
            <span>{f.title}</span>
            {f.file && <code className="aloop__muted">{f.file}</code>}
          </div>
          <p className="aloop__finding-detail">{f.detail}</p>
          {f.benchmarkGap && <div className="aloop__finding-extra">Benchmark gap: {f.benchmarkGap}</div>}
          {f.acceptanceCriteria && <div className="aloop__finding-extra">OK when: {f.acceptanceCriteria}</div>}
        </div>
      ))}
    </div>
  )
}

function UnifiedDiffView({ diff }: { diff: string }) {
  return (
    <pre className="aloop__diff">
      {diff.split('\n').map((line, i) => {
        const cls = line.startsWith('+') && !line.startsWith('+++')
          ? 'aloop__diff-add'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'aloop__diff-del'
            : line.startsWith('@@')
              ? 'aloop__diff-hunk'
              : undefined
        return <div key={i} className={cls}>{line}</div>
      })}
    </pre>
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

export { DEFAULT_AGENT_LOOP_CONFIG }
