import { lstat, readdir, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import {
  AGENT_LOOP_CONFIG_FILE,
  AGENT_LOOP_DIR,
  AGENT_LOOP_LESSONS_FILE,
  AGENT_LOOP_LIMITS,
  AGENT_LOOP_RUNS_DIR,
  AGENT_MODEL_CATALOG,
  DEFAULT_AGENT_LOOP_CONFIG,
  DEFAULT_AGENT_LOOP_PROMPT,
  applyValueChecks,
  benchmarksFromProjectTargets,
  buildImplementerPrompt,
  buildMainTriagePrompt,
  buildReviewerPrompt,
  buildSecurityPrompt,
  createLoopRunId,
  detectReviewStagnation,
  isLoopRunning,
  isValidLoopRunId,
  mergeLoopLessons,
  mergedBenchmarks,
  normalizeGoalInput,
  parseImplementReport,
  parseMainTriage,
  parseStepVerdict,
  pickImplementerForRound,
  sanitizeAgentLoopConfig,
  type AgentLoopConfig,
  type AgentLoopState,
  type FerretFeedbackOverview,
  type LoopExecutionEngine,
  type LoopFinding,
  type LoopImplementResult,
  type LoopLiveLog,
  type LoopModelOption,
  type LoopRole,
  type LoopRound,
  type LoopRun,
  type LoopStepResult,
  type LoopTriageResult
} from '@shared/agentLoop'
import type { AgentPreferences, Project } from '@shared/types'
import { assertContained, mkdirContained, readFileNoFollow, writeFileNoFollow } from '../sessions/containment'
import { ensureGitExclude } from '../sessions/gitexclude'
import {
  collectLoopRoundContext,
  readFerretFeedbackOverview,
  readGitSnapshot,
  type LoopContextCollectorDeps
} from './context'
import { discoverAgentModels } from './models'
import { runHeadlessAgentStep, type AgentStepControls, type AgentStepRunner } from './runner'

export interface AgentLoopServiceDeps extends LoopContextCollectorDeps {
  getWorkspace: () => { root: string | null; project: Project | null }
  getAgentPrefs: () => AgentPreferences
  /** 設定（Settings.agentLoopPrompt）に保存された既定プロンプトを返す */
  getDefaultLoopPrompt?: () => string
  getBrowserEnv?: (projectId?: string) => Promise<Record<string, string>>
  clearBrowserErrors?: (projectId?: string | null) => void
  emitState: (state: AgentLoopState) => void
  emitLog: (log: LoopLiveLog | null) => void
  /** 並列実行時の複数ライブログ配信（任意） */
  emitLogs?: (logs: LoopLiveLog[]) => void
  /** テストで差し替え可能な Agent 実行関数 */
  runner?: AgentStepRunner
  /** テストで差し替え可能なモデル一覧取得 */
  discoverModels?: (refresh?: boolean) => Promise<Record<string, LoopModelOption[]>>
  /** テストで差し替え可能な他フィードバック概要の取得 */
  readFeedbackOverview?: () => Promise<FerretFeedbackOverview>
  /** テストで差し替え可能な現在時刻 */
  now?: () => Date
}

interface ActiveExecution {
  root: string
  runId: string
  controller: AbortController
}

/**
 * 自律マルチエージェント・ループのオーケストレーター本体（main プロセス）。
 *
 * - プロジェクトごとに `.ferret/agent-loop/` へ設定・履歴・スクショ・教訓（lessons.md）を保存する
 * - Reviewer（Fable）→ Implementer（Gemini 4 Neon）→ Reviewer → Security（Codex）を
 *   それぞれ独立した別 Agent として起動し、OK になるまで（または上限ラウンドまで）ループを回す
 * - supervised モードでは各判定で一時停止し、人のステアリング指示を受けて続行・承認できる
 */
export class AgentLoopService {
  private readonly runner: AgentStepRunner
  private readonly now: () => Date
  private readonly fetchModels: (refresh?: boolean) => Promise<Record<string, LoopModelOption[]>>
  private readonly fetchFeedbackOverview: () => Promise<FerretFeedbackOverview>
  private active: ActiveExecution | null = null
  private liveLogsMap = new Map<LoopRole, LoopLiveLog>()
  private stepControls = new Map<LoopRole, AgentStepControls>()
  private lastLogEmitAt = 0
  private logTimer: ReturnType<typeof setTimeout> | null = null
  /** 同一プロジェクトの JSON 読み書きを直列化する（Windows の rename と open の EPERM/EBUSY 衝突を防ぐ） */
  private readonly ioQueues = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: AgentLoopServiceDeps) {
    this.runner = deps.runner ?? runHeadlessAgentStep
    this.now = deps.now ?? (() => new Date())
    if (deps.discoverModels) {
      this.fetchModels = deps.discoverModels
    } else if (deps.runner) {
      // テスト用モック runner では外部 CLI を叩かず既知カタログだけを返す
      this.fetchModels = async () => Object.fromEntries(
        Object.entries(AGENT_MODEL_CATALOG).map(([k, v]) => [k, [...v]])
      )
    } else {
      this.fetchModels = (refresh) => discoverAgentModels(this.deps.getAgentPrefs(), { refresh })
    }
    this.fetchFeedbackOverview = deps.readFeedbackOverview ?? (
      deps.runner
        ? async () => ({ path: null, themesCount: 0, preview: '' })
        : () => readFerretFeedbackOverview()
    )
  }

  private currentLiveLogs(): LoopLiveLog[] {
    return Array.from(this.liveLogsMap.values())
  }

  private resolveDefaultPrompt(): string {
    const raw = this.deps.getDefaultLoopPrompt?.().trim()
    return raw || DEFAULT_AGENT_LOOP_PROMPT
  }

  /** 実行中の実ターミナルステップを手動で完了して次へ進める */
  completeStep(runId: string, role?: LoopRole): { ok: boolean; message?: string } {
    if (!this.active || this.active.runId !== runId) {
      return { ok: false, message: 'No active step for this run.' }
    }
    const ctrl = role ? this.stepControls.get(role) : this.stepControls.values().next().value
    if (!ctrl) return { ok: false, message: 'Step is not running in interactive terminal mode.' }
    ctrl.completeNow()
    return { ok: true }
  }

  /** 実行中の実ターミナルステップへ依頼プロンプトを再送する */
  async resendStepPrompt(runId: string, role?: LoopRole): Promise<{ ok: boolean; message?: string }> {
    if (!this.active || this.active.runId !== runId) {
      return { ok: false, message: 'No active step for this run.' }
    }
    const ctrl = role ? this.stepControls.get(role) : this.stepControls.values().next().value
    if (!ctrl) return { ok: false, message: 'Step is not running in interactive terminal mode.' }
    await ctrl.resendPrompt()
    return { ok: true }
  }

  /** Agent ごとの利用可能モデル一覧を再検出して返す */
  async refreshModels(): Promise<Record<string, LoopModelOption[]>> {
    const models = await this.fetchModels(true).catch(() => ({}))
    void this.publish().catch(() => undefined)
    return models
  }

  /** 今のワークスペースの状態一式を返す */
  async getState(): Promise<AgentLoopState> {
    const { root, project } = this.deps.getWorkspace()
    const projectId = project?.id ?? null
    const projectBenchmarks = benchmarksFromProjectTargets(project?.urls)
    const browserErrors = this.deps.getBrowserErrors ? this.deps.getBrowserErrors(projectId).slice(0, 50) : []
    const [agentModels, ferretFeedback] = await Promise.all([
      this.fetchModels(false).catch(() => ({})),
      this.fetchFeedbackOverview().catch(() => ({ path: null, themesCount: 0, preview: '' }))
    ])
    if (!root) {
      return {
        projectRoot: null,
        projectId,
        config: sanitizeAgentLoopConfig(DEFAULT_AGENT_LOOP_CONFIG),
        activeRunId: null,
        runs: [],
        lessons: '',
        browserErrors,
        projectBenchmarks,
        liveLog: null,
        liveLogs: [],
        agentModels,
        ferretFeedback,
        defaultPrompt: this.resolveDefaultPrompt()
      }
    }
    const [config, runs, lessons] = await Promise.all([
      this.readConfig(root),
      this.listRuns(root),
      this.readLessons(root)
    ])
    const activeRunId = this.active && this.active.root === root ? this.active.runId : null
    // アプリ再起動などで実行中のまま残ったランは stopped として扱う
    const normalizedRuns = runs.map((r) => (
      isLoopRunning(r.status) && r.id !== activeRunId
        ? { ...r, status: 'stopped' as const, error: r.error ?? 'Interrupted (app restarted)' }
        : r
    ))
    const activeLogs = this.active?.root === root ? this.currentLiveLogs() : []
    return {
      projectRoot: root,
      projectId,
      config,
      activeRunId,
      runs: normalizedRuns,
      lessons,
      browserErrors,
      projectBenchmarks,
      liveLog: activeLogs[0] ?? null,
      liveLogs: activeLogs,
      agentModels,
      ferretFeedback,
      defaultPrompt: this.resolveDefaultPrompt()
    }
  }

  async saveConfig(raw: unknown): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (!root) throw new Error('Open a project folder first.')
    const config = sanitizeAgentLoopConfig(raw)
    await this.writeConfig(root, config)
    return this.publish()
  }

  /** 新しい自律ループを開始する */
  async start(override?: Partial<AgentLoopConfig>): Promise<AgentLoopState> {
    const { root, project } = this.deps.getWorkspace()
    if (!root) throw new Error('Open a project folder first.')
    if (this.active) throw new Error('An Agent Loop is already running. Stop it first.')

    const saved = await this.readConfig(root)
    const rawConfig = sanitizeAgentLoopConfig(override ? { ...saved, ...override, roles: { ...saved.roles, ...(override.roles ?? {}) } } : saved)
    const normalizedGoal = normalizeGoalInput(rawConfig.goal)
    const effectiveGoal = normalizedGoal.goal || this.resolveDefaultPrompt()
    const config: AgentLoopConfig = {
      ...rawConfig,
      goal: normalizedGoal.goal,
      useGoalCommand: rawConfig.useGoalCommand || normalizedGoal.explicitGoalCommand
    }
    await this.writeConfig(root, config)

    const projectBenchmarks = benchmarksFromProjectTargets(project?.urls)
    const benchmarks = mergedBenchmarks(projectBenchmarks, config.benchmarks)
    const createdAt = this.now().toISOString()
    const runId = createLoopRunId(this.now())
    // 新しいランでは各価値要件を未確認（pending）から誠実に検証し直す
    const initialValueRequirements = config.valueRequirements.map((v) => ({
      id: v.id,
      text: v.text,
      status: 'pending' as const
    }))
    const run: LoopRun = {
      id: runId,
      projectId: project?.id ?? null,
      projectName: project?.name || basename(root),
      goal: effectiveGoal,
      systemValueStatement: config.systemValueStatement,
      valueRequirements: initialValueRequirements,
      continueUntilAllValuesMet: config.continueUntilAllValuesMet,
      useMainAgentTriage: config.useMainAgentTriage,
      executionEngine: config.executionEngine,
      status: 'collecting',
      createdAt,
      updatedAt: createdAt,
      currentRound: 1,
      maxRounds: config.maxRounds,
      executionMode: config.executionMode,
      securityMode: config.securityMode,
      useGoalCommand: config.useGoalCommand,
      useChrome: config.useChrome,
      autoFallbackOnStall: config.autoFallbackOnStall,
      fallbackImplementer: config.fallbackImplementer,
      roles: config.roles,
      benchmarks,
      steeringNotes: [],
      rounds: [],
      pendingNext: null
    }
    await this.writeRun(root, run)

    const controller = new AbortController()
    this.active = { root, runId, controller }
    const state = await this.publish()

    // バックグラウンドでループを進行させる
    void this.driveLoop(root, run, config, controller.signal).catch(() => undefined)
    return state
  }

  /** supervised モードで一時停止中のループを次のステップへ進める */
  async continueRun(runId: string, steeringNote?: string): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (!root) throw new Error('Open a project folder first.')
    if (this.active) throw new Error('An Agent Loop is already running.')
    const run = await this.readRun(root, runId)
    if (!run) throw new Error(`Run not found: ${runId}`)
    if (run.status !== 'awaiting_approval') throw new Error('This run is not waiting for approval.')

    if (steeringNote?.trim()) {
      run.steeringNotes.push({
        at: this.now().toISOString(),
        round: run.currentRound,
        text: steeringNote.trim().slice(0, AGENT_LOOP_LIMITS.maxSteeringChars)
      })
    }
    const config = await this.readConfig(root)
    const controller = new AbortController()
    this.active = { root, runId: run.id, controller }
    await this.writeRun(root, run)
    const state = await this.publish()

    void this.driveLoop(root, run, config, controller.signal, true).catch(() => undefined)
    return state
  }

  /** 人が今の状態で OK としてループを完了させる */
  async approveRun(runId: string, note?: string): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (!root) throw new Error('Open a project folder first.')
    if (this.active?.runId === runId) {
      this.active.controller.abort()
      this.active = null
      this.stepControls.clear()
      this.clearLiveLogs()
    }
    const run = await this.readRun(root, runId)
    if (!run) throw new Error(`Run not found: ${runId}`)
    if (note?.trim()) {
      run.steeringNotes.push({
        at: this.now().toISOString(),
        round: run.currentRound,
        text: note.trim().slice(0, AGENT_LOOP_LIMITS.maxSteeringChars)
      })
    }
    run.status = 'approved'
    run.pendingNext = null
    run.finishedAt = this.now().toISOString()
    run.updatedAt = run.finishedAt
    run.finalSummary = run.finalSummary || 'Approved by human.'
    await this.persistLessons(root, run)
    await this.writeRun(root, run)
    return this.publish()
  }

  /** 実行中または待機中のループへ人の指示（ステアリング）を差し込む */
  async steer(runId: string, text: string): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (!root) throw new Error('Open a project folder first.')
    const trimmed = text.trim().slice(0, AGENT_LOOP_LIMITS.maxSteeringChars)
    if (!trimmed) return this.getState()
    const run = await this.readRun(root, runId)
    if (!run) throw new Error(`Run not found: ${runId}`)
    run.steeringNotes.push({ at: this.now().toISOString(), round: run.currentRound, text: trimmed })
    run.updatedAt = this.now().toISOString()
    await this.writeRun(root, run)
    return this.publish()
  }

  /**
   * 長時間実行後の人間フィードバックを lessons.md と次ループの初期ステアリングへ踏襲し、新しいループを開始する。
   */
  async startFollowUp(previousRunId: string, feedbackText: string): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (!root) throw new Error('Open a project folder first.')
    if (this.active) throw new Error('An Agent Loop is already running. Stop it first.')
    const trimmed = feedbackText.trim().slice(0, AGENT_LOOP_LIMITS.maxSteeringChars)
    const prev = isValidLoopRunId(previousRunId) ? await this.readRun(root, previousRunId) : null
    if (prev && trimmed) {
      prev.steeringNotes.push({ at: this.now().toISOString(), round: prev.currentRound, text: trimmed })
      prev.updatedAt = this.now().toISOString()
      await this.writeRun(root, prev)
      await this.persistLessons(root, prev)
    } else if (trimmed) {
      const synthetic: Pick<LoopRun, 'id' | 'goal' | 'rounds' | 'steeringNotes'> = {
        id: previousRunId || 'feedback',
        goal: '',
        rounds: [],
        steeringNotes: [{ at: this.now().toISOString(), round: 1, text: trimmed }]
      }
      await this.persistLessons(root, synthetic as LoopRun)
    }
    const state = await this.start()
    if (trimmed && state.activeRunId) {
      return this.steer(state.activeRunId, trimmed)
    }
    return state
  }

  /** 実行中のループを停止する */
  async stop(): Promise<AgentLoopState> {
    const current = this.active
    if (current) {
      current.controller.abort()
      const run = await this.readRun(current.root, current.runId)
      if (run && isLoopRunning(run.status)) {
        run.status = 'stopped'
        run.pendingNext = null
        run.finishedAt = this.now().toISOString()
        run.updatedAt = run.finishedAt
        await this.writeRun(current.root, run)
        await this.persistLessons(current.root, run)
      }
      this.active = null
      this.stepControls.clear()
      this.clearLiveLogs()
    }
    return this.publish()
  }

  /** アプリ終了時に動いている Agent プロセスを確実に止める */
  shutdown(): void {
    if (this.active) {
      this.active.controller.abort()
      this.active = null
    }
    if (this.logTimer) clearTimeout(this.logTimer)
    this.logTimer = null
    this.stepControls.clear()
    this.liveLogsMap.clear()
  }

  async deleteRun(runId: string): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (!root || !isValidLoopRunId(runId)) return this.getState()
    if (this.active?.runId === runId) await this.stop()
    const file = join(root, ...AGENT_LOOP_RUNS_DIR.split('/'), `${runId}.json`)
    try {
      assertContained(root, file)
      const info = await lstat(file)
      if (info.isFile()) await unlink(file)
    } catch { /* 既に無い（想定内） */ }
    return this.publish()
  }

  clearBrowserErrors(): Promise<AgentLoopState> {
    const { project } = this.deps.getWorkspace()
    this.deps.clearBrowserErrors?.(project?.id ?? null)
    return this.publish()
  }

  /** テスト・UI 確認用: 現在の状態を購読者へ通知する */
  async publish(): Promise<AgentLoopState> {
    const state = await this.getState()
    this.deps.emitState(state)
    return state
  }

  // ───────────────────────── ループ進行エンジン ─────────────────────────

  private async driveLoop(
    root: string,
    run: LoopRun,
    config: AgentLoopConfig,
    signal: AbortSignal,
    resuming = false
  ): Promise<void> {
    try {
      let extraEnv: Record<string, string> = {}
      if (this.deps.getBrowserEnv) {
        extraEnv = await this.deps.getBrowserEnv(run.projectId ?? undefined).catch(() => ({}))
      }

      const useChrome = run.useChrome ?? config.useChrome
      const useGoalCommand = run.useGoalCommand ?? config.useGoalCommand
      const useMainTriage = run.useMainAgentTriage ?? config.useMainAgentTriage
      const executionEngine: LoopExecutionEngine = run.executionEngine ?? config.executionEngine ?? 'terminal'
      const requireAllHumanValues = run.continueUntilAllValuesMet ?? config.continueUntilAllValuesMet ?? true

      const unverifiedValueFindings = (): LoopFinding[] => {
        if (!requireAllHumanValues || !run.valueRequirements?.length) return []
        return run.valueRequirements
          .filter((req) => req.status !== 'verified')
          .map((req) => ({
            id: `VAL-${req.id}`,
            severity: 'high' as const,
            category: 'value' as const,
            title: `Unfulfilled human value requirement (${req.id}): ${req.text.slice(0, 120)}`,
            detail: req.lastNote
              ? `Requirement "${req.text}" is still ${req.status}. Note: ${req.lastNote}`
              : `Requirement "${req.text}" has not been verified as achieved yet.`,
            acceptanceCriteria: req.text
          }))
      }

      const effectiveReviewDecision = (roundObj: LoopRound): {
        verdict: 'ok' | 'needs_changes'
        findings: LoopFinding[]
        summary: string
      } => {
        const triage = roundObj.triage
        const review = roundObj.review
        let verdict: 'ok' | 'needs_changes' = triage ? triage.verdict : (review?.verdict ?? 'needs_changes')
        let findings: LoopFinding[] = triage ? [...triage.acceptedFindings] : [...(review?.findings ?? [])]
        let summary = triage ? triage.summary : (review?.summary ?? '')

        const pendingValues = unverifiedValueFindings()
        if (pendingValues.length > 0 || (triage && !triage.allHumanValuesSatisfied)) {
          verdict = 'needs_changes'
          if (findings.length === 0 && pendingValues.length > 0) {
            findings = pendingValues
          }
          if (!summary) {
            summary = `${pendingValues.length} human value requirement(s) still not verified.`
          }
        }
        return { verdict, findings, summary }
      }

      const combineRoundIssues = (roundObj: LoopRound): {
        source: 'review' | 'security' | 'both'
        findings: LoopFinding[]
        summary: string
      } => {
        const revDec = effectiveReviewDecision(roundObj)
        const revBad = revDec.verdict === 'needs_changes'
        const secBad = roundObj.security?.verdict === 'needs_changes'
        if (revBad && secBad) {
          return {
            source: 'both',
            findings: [...revDec.findings, ...(roundObj.security?.findings ?? [])],
            summary: [
              `[Review/Main] ${revDec.summary}`,
              `[Security] ${roundObj.security?.summary ?? ''}`
            ].filter(Boolean).join('\n')
          }
        }
        if (secBad) {
          return {
            source: 'security',
            findings: roundObj.security?.findings ?? [],
            summary: roundObj.security?.summary ?? ''
          }
        }
        return {
          source: 'review',
          findings: revDec.findings,
          summary: revDec.summary
        }
      }

      // 再開（supervised からの続行）の場合、pendingNext に従って今のラウンドの残りから動かす
      if (resuming && run.pendingNext) {
        const nextAction = run.pendingNext
        run.pendingNext = null
        const latest = run.rounds[run.rounds.length - 1]
        if (nextAction === 'implement' && latest) {
          const { source, findings, summary } = combineRoundIssues(latest)
          await this.runImplementStep(root, run, latest, source, findings, summary, extraEnv, signal, { useGoalCommand, executionEngine })
          if (signal.aborted) return
          if (config.securityMode === 'every-round' && source === 'review') {
            const sec = await this.runSecurityStep(root, run, latest, extraEnv, signal, { useGoalCommand, executionEngine })
            if (signal.aborted) return
            if (sec.verdict === 'needs_changes' && run.executionMode === 'supervised') {
              await this.pauseForApproval(root, run, 'implement')
              return
            }
          }
          latest.finishedAt = this.now().toISOString()
          if (run.currentRound >= run.maxRounds) {
            await this.finishRun(root, run, 'max_rounds', `Reached max rounds (${run.maxRounds}) without full approval.`)
            return
          }
          run.currentRound += 1
        } else if (nextAction === 'security' && latest) {
          const sec = await this.runSecurityStep(root, run, latest, extraEnv, signal, { useGoalCommand, executionEngine })
          if (signal.aborted) return
          if (sec.verdict === 'ok') {
            latest.finishedAt = this.now().toISOString()
            await this.finishRun(root, run, 'approved', latest.triage?.summary || latest.review?.summary || sec.summary)
            return
          }
          if (run.executionMode === 'supervised') {
            await this.pauseForApproval(root, run, 'implement')
            return
          }
          await this.runImplementStep(root, run, latest, 'security', sec.findings, sec.summary, extraEnv, signal, { useGoalCommand, executionEngine })
          if (signal.aborted) return
          latest.finishedAt = this.now().toISOString()
          if (run.currentRound >= run.maxRounds) {
            await this.finishRun(root, run, 'max_rounds', `Reached max rounds (${run.maxRounds}) after security findings.`)
            return
          }
          run.currentRound += 1
        }
      }

      while (run.currentRound <= run.maxRounds) {
        if (signal.aborted) return
        // 途中で差し込まれたステアリング指示を最新の保存状態から取り込む
        await this.syncSteeringFromDisk(root, run)

        // 1. コンテキスト収集（スクショ・ベンチマーク・エラーログ・Ferret他フィードバック・git 差分）
        run.status = 'collecting'
        run.updatedAt = this.now().toISOString()
        await this.writeRun(root, run)
        await this.publish()

        const lessonsText = await this.readLessons(root)
        const lessonsCount = lessonsText.split(/\r?\n/).filter((l) => l.trim().startsWith('- ')).length
        const context = await collectLoopRoundContext({
          root,
          projectId: run.projectId,
          projectName: run.projectName,
          runId: run.id,
          round: run.currentRound,
          benchmarks: run.benchmarks,
          autoCaptureBenchmarks: config.autoCaptureBenchmarks,
          includeErrorLogs: config.includeErrorLogs,
          includePreviousFeedback: config.includePreviousFeedback,
          lessonsCount,
          deps: this.deps
        })
        if (signal.aborted) return

        const roundObj: LoopRound = {
          round: run.currentRound,
          startedAt: this.now().toISOString(),
          context
        }
        run.rounds.push(roundObj)
        await this.writeRun(root, run)
        await this.publish()

        // 2-A. 並列モード（1. レビュー + 3. セキュリティを同時実行 → メイン精査 → まとめて 2. 実装で修正）
        if (run.securityMode === 'parallel') {
          run.status = 'reviewing_and_security'
          run.updatedAt = this.now().toISOString()
          await this.writeRun(root, run)
          await this.publish()

          const [review, sec] = await Promise.all([
            this.runReviewStep(root, run, roundObj, lessonsText, extraEnv, signal, {
              useChrome,
              useGoalCommand,
              executionEngine,
              manageStatus: false
            }),
            this.runSecurityStep(root, run, roundObj, extraEnv, signal, {
              useGoalCommand,
              executionEngine,
              manageStatus: false
            })
          ])
          if (signal.aborted) return

          if (useMainTriage) {
            await this.runMainTriageStep(root, run, roundObj, review, lessonsText, extraEnv, signal, {
              useChrome,
              useGoalCommand,
              executionEngine
            })
            if (signal.aborted) return
          }

          const decision = effectiveReviewDecision(roundObj)
          if (decision.verdict === 'ok' && sec.verdict === 'ok') {
            roundObj.finishedAt = this.now().toISOString()
            await this.finishRun(root, run, 'approved', decision.summary)
            return
          }

          const { source, findings, summary } = combineRoundIssues(roundObj)
          if (run.currentRound >= run.maxRounds) {
            roundObj.finishedAt = this.now().toISOString()
            await this.finishRun(root, run, 'max_rounds', summary)
            return
          }

          if (run.executionMode === 'supervised') {
            await this.pauseForApproval(root, run, 'implement')
            return
          }

          await this.runImplementStep(root, run, roundObj, source, findings, summary, extraEnv, signal, { useGoalCommand, executionEngine })
          if (signal.aborted) return
          roundObj.finishedAt = this.now().toISOString()
          run.currentRound += 1
          continue
        }

        // 2-B. 通常モード（1. Reviewer Subagent → 2. Main Agent 精査・価値確認 → 必要なら 3. Implementer Subagent → 最後に Security）
        const review = await this.runReviewStep(root, run, roundObj, lessonsText, extraEnv, signal, {
          useChrome,
          useGoalCommand,
          executionEngine
        })
        if (signal.aborted) return

        if (useMainTriage) {
          await this.runMainTriageStep(root, run, roundObj, review, lessonsText, extraEnv, signal, {
            useChrome,
            useGoalCommand,
            executionEngine
          })
          if (signal.aborted) return
        }

        const decision = effectiveReviewDecision(roundObj)
        if (decision.verdict === 'ok') {
          // レビュー＋メイン価値検証 OK → セキュリティチェックへ（on-approve または every-round）
          if (run.securityMode !== 'off') {
            if (run.executionMode === 'supervised') {
              await this.pauseForApproval(root, run, 'security')
              return
            }
            const sec = await this.runSecurityStep(root, run, roundObj, extraEnv, signal, { useGoalCommand, executionEngine })
            if (signal.aborted) return
            if (sec.verdict === 'ok') {
              roundObj.finishedAt = this.now().toISOString()
              await this.finishRun(root, run, 'approved', decision.summary)
              return
            }
            // セキュリティで指摘が出た → Implementer に修正させて次のラウンドで再レビュー！
            if (run.currentRound >= run.maxRounds) {
              roundObj.finishedAt = this.now().toISOString()
              await this.finishRun(root, run, 'max_rounds', `Security audit found issues on final round ${run.maxRounds}.`)
              return
            }
            await this.runImplementStep(root, run, roundObj, 'security', sec.findings, sec.summary, extraEnv, signal, { useGoalCommand, executionEngine })
            if (signal.aborted) return
            roundObj.finishedAt = this.now().toISOString()
            run.currentRound += 1
            continue
          }

          roundObj.finishedAt = this.now().toISOString()
          await this.finishRun(root, run, 'approved', decision.summary)
          return
        }

        // 要修正（needs_changes）または人間の価値要件が未達
        if (run.currentRound >= run.maxRounds) {
          roundObj.finishedAt = this.now().toISOString()
          await this.finishRun(root, run, 'max_rounds', decision.summary)
          return
        }

        if (run.executionMode === 'supervised') {
          await this.pauseForApproval(root, run, 'implement')
          return
        }

        // 3. Implementer Subagent（既定: Antigravity / Gemini 4 Neon High）で修正
        await this.runImplementStep(root, run, roundObj, 'review', decision.findings, decision.summary, extraEnv, signal, { useGoalCommand, executionEngine })
        if (signal.aborted) return

        // every-round なら修正直後にもセキュリティチェックを走らせる
        if (run.securityMode === 'every-round') {
          const sec = await this.runSecurityStep(root, run, roundObj, extraEnv, signal, { useGoalCommand, executionEngine })
          if (signal.aborted) return
          if (sec.verdict === 'needs_changes') {
            await this.runImplementStep(root, run, roundObj, 'security', sec.findings, sec.summary, extraEnv, signal, { useGoalCommand, executionEngine })
            if (signal.aborted) return
          }
        }

        roundObj.finishedAt = this.now().toISOString()
        run.currentRound += 1
      }

      await this.finishRun(root, run, 'max_rounds', `Reached max rounds (${run.maxRounds}).`)
    } catch (err) {
      if (signal.aborted) {
        if (isLoopRunning(run.status)) {
          run.status = 'stopped'
          run.finishedAt = this.now().toISOString()
          run.updatedAt = run.finishedAt
          await this.writeRun(root, run).catch(() => undefined)
        }
      } else {
        run.status = 'error'
        run.error = err instanceof Error ? err.message : String(err)
        run.finishedAt = this.now().toISOString()
        run.updatedAt = run.finishedAt
        await this.writeRun(root, run).catch(() => undefined)
        await this.persistLessons(root, run).catch(() => undefined)
      }
      await this.publish().catch(() => undefined)
    } finally {
      if (this.active?.runId === run.id) {
        this.active = null
      }
      this.clearLiveLogs()
    }
  }

  private async runReviewStep(
    root: string,
    run: LoopRun,
    roundObj: LoopRound,
    lessons: string,
    extraEnv: Record<string, string>,
    signal: AbortSignal,
    opts?: { useChrome?: boolean; useGoalCommand?: boolean; executionEngine?: LoopExecutionEngine; manageStatus?: boolean }
  ): Promise<LoopStepResult> {
    await this.syncSteeringFromDisk(root, run)
    const roleCfg = run.roles.reviewer
    if (opts?.manageStatus !== false) {
      run.status = 'reviewing'
      run.updatedAt = this.now().toISOString()
      await this.writeRun(root, run)
      await this.publish()
    }

    const roundRel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}`
    const promptFile = `${roundRel}/reviewer-prompt.md`
    const reviewReportFile = `${roundRel}/review-report.md`
    const resultFile = `${roundRel}/reviewer-result.json`

    const prompt = buildReviewerPrompt({
      projectName: run.projectName,
      goal: run.goal,
      round: roundObj.round,
      maxRounds: run.maxRounds,
      context: roundObj.context,
      previousRounds: run.rounds.slice(0, -1),
      steeringNotes: run.steeringNotes,
      lessons,
      useChrome: !!opts?.useChrome,
      systemValueStatement: run.systemValueStatement,
      valueRequirements: run.valueRequirements,
      reviewReportFile,
      resultFile
    })

    const startedAt = this.now().toISOString()
    this.startLiveLog(run.id, roundObj.round, 'reviewer', roleCfg.agent, roleCfg.model, startedAt, {
      promptFile,
      reportFile: reviewReportFile,
      resultFile,
      engine: opts?.executionEngine
    })
    const execRes = await this.runner({
      agent: roleCfg.agent,
      role: 'reviewer',
      model: roleCfg.model,
      extraArgs: roleCfg.extraArgs,
      prompt,
      cwd: root,
      agentsPrefs: this.deps.getAgentPrefs(),
      extraEnv,
      useChrome: !!opts?.useChrome,
      useGoalCommand: !!opts?.useGoalCommand,
      executionEngine: opts?.executionEngine,
      promptFile,
      resultFile,
      reportFile: reviewReportFile,
      signal,
      onChunk: (chunk) => this.appendLiveLog('reviewer', chunk),
      onPtyReady: (ptyId) => this.setLiveLogPty('reviewer', ptyId),
      registerControls: (ctrl) => this.stepControls.set('reviewer', ctrl)
    })
    this.stepControls.delete('reviewer')
    this.clearLiveLogs('reviewer')

    if (execRes.timedOut) throw new Error('Reviewer agent timed out.')
    if (execRes.aborted) throw new Error('Aborted')

    const logFile = await this.writeStepLog(root, run.id, roundObj.round, 'reviewer', execRes.output, execRes.stderr)
    const parsed = parseStepVerdict(execRes.output, 'reviewer')
    const ensuredReport = await this.ensureMarkdownReport(root, reviewReportFile, () =>
      this.formatFallbackReviewMarkdown(roundObj.round, roleCfg.agent, roleCfg.model, parsed.summary, parsed.findings, parsed.valueProofScore)
    )
    const step: LoopStepResult = {
      role: 'reviewer',
      agent: roleCfg.agent,
      model: roleCfg.model,
      verdict: parsed.verdict,
      ...(parsed.valueProofScore !== undefined ? { valueProofScore: parsed.valueProofScore } : {}),
      summary: parsed.summary,
      findings: parsed.findings,
      lessons: parsed.lessons,
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      ...(logFile ? { logFile } : {}),
      ...(ensuredReport ? { reportFile: ensuredReport } : {}),
      ...(parsed.parseFallback ? { parseFallback: true } : {})
    }
    roundObj.review = step
    run.updatedAt = step.finishedAt
    await this.writeRun(root, run)
    await this.publish()
    return step
  }

  private async runMainTriageStep(
    root: string,
    run: LoopRun,
    roundObj: LoopRound,
    review: LoopStepResult,
    lessons: string,
    extraEnv: Record<string, string>,
    signal: AbortSignal,
    opts?: { useChrome?: boolean; useGoalCommand?: boolean; executionEngine?: LoopExecutionEngine }
  ): Promise<LoopTriageResult> {
    await this.syncSteeringFromDisk(root, run)
    const roleCfg = run.roles.main ?? run.roles.implementer
    run.status = 'triaging'
    run.updatedAt = this.now().toISOString()
    await this.writeRun(root, run)
    await this.publish()

    const roundRel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}`
    const promptFile = `${roundRel}/main-prompt.md`
    const triageReportFile = `${roundRel}/triage.md`
    const resultFile = `${roundRel}/main-result.json`

    const prompt = buildMainTriagePrompt({
      projectName: run.projectName,
      goal: run.goal,
      round: roundObj.round,
      maxRounds: run.maxRounds,
      review,
      reviewReportFile: review.reportFile,
      triageReportFile,
      resultFile,
      context: roundObj.context,
      previousRounds: run.rounds.slice(0, -1),
      steeringNotes: run.steeringNotes,
      lessons,
      systemValueStatement: run.systemValueStatement,
      valueRequirements: run.valueRequirements
    })

    const startedAt = this.now().toISOString()
    this.startLiveLog(run.id, roundObj.round, 'main', roleCfg.agent, roleCfg.model, startedAt, {
      promptFile,
      reportFile: triageReportFile,
      resultFile,
      engine: opts?.executionEngine
    })
    const execRes = await this.runner({
      agent: roleCfg.agent,
      role: 'main',
      model: roleCfg.model,
      extraArgs: roleCfg.extraArgs,
      prompt,
      cwd: root,
      agentsPrefs: this.deps.getAgentPrefs(),
      extraEnv,
      useChrome: !!opts?.useChrome,
      useGoalCommand: !!opts?.useGoalCommand,
      executionEngine: opts?.executionEngine,
      promptFile,
      resultFile,
      reportFile: triageReportFile,
      signal,
      onChunk: (chunk) => this.appendLiveLog('main', chunk),
      onPtyReady: (ptyId) => this.setLiveLogPty('main', ptyId),
      registerControls: (ctrl) => this.stepControls.set('main', ctrl)
    })
    this.stepControls.delete('main')
    this.clearLiveLogs('main')

    if (execRes.timedOut) throw new Error('Main agent timed out during triage.')
    if (execRes.aborted) throw new Error('Aborted')

    const logFile = await this.writeStepLog(root, run.id, roundObj.round, 'main', execRes.output, execRes.stderr)
    const parsed = parseMainTriage(execRes.output, review.findings, run.valueRequirements ?? [])
    if (run.valueRequirements?.length && parsed.valueChecks.length > 0) {
      run.valueRequirements = applyValueChecks(run.valueRequirements, parsed.valueChecks, roundObj.round)
    }
    const ensuredTriage = await this.ensureMarkdownReport(root, triageReportFile, () =>
      this.formatFallbackTriageMarkdown(roundObj.round, roleCfg.agent, roleCfg.model, parsed)
    )
    const triage: LoopTriageResult = {
      agent: roleCfg.agent,
      model: roleCfg.model,
      verdict: parsed.verdict,
      allHumanValuesSatisfied: parsed.allHumanValuesSatisfied,
      summary: parsed.summary,
      acceptedFindings: parsed.acceptedFindings,
      dismissedFindings: parsed.dismissedFindings,
      valueChecks: parsed.valueChecks,
      lessons: parsed.lessons,
      ...(ensuredTriage ? { triageReportFile: ensuredTriage } : {}),
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      ...(logFile ? { logFile } : {}),
      ...(parsed.parseFallback ? { parseFallback: true } : {})
    }
    roundObj.triage = triage
    run.updatedAt = triage.finishedAt
    await this.writeRun(root, run)
    await this.publish()
    return triage
  }

  private async runImplementStep(
    root: string,
    run: LoopRun,
    roundObj: LoopRound,
    source: 'review' | 'security' | 'both',
    findings: readonly LoopFinding[],
    reviewSummary: string,
    extraEnv: Record<string, string>,
    signal: AbortSignal,
    opts?: { useGoalCommand?: boolean; executionEngine?: LoopExecutionEngine }
  ): Promise<LoopImplementResult> {
    await this.syncSteeringFromDisk(root, run)
    const stagnation = detectReviewStagnation(run.rounds.slice(0, -1), roundObj.review)
    const { roleCfg, escalated } = pickImplementerForRound(run, stagnation.stalled)
    run.status = 'implementing'
    run.updatedAt = this.now().toISOString()
    await this.writeRun(root, run)
    await this.publish()

    const roundRel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}`
    const promptFile = `${roundRel}/implementer-prompt.md`
    const resultFile = `${roundRel}/implementer-result.json`

    const lessons = await this.readLessons(root)
    const prompt = buildImplementerPrompt({
      projectName: run.projectName,
      goal: run.goal,
      round: roundObj.round,
      maxRounds: run.maxRounds,
      source,
      findings,
      reviewSummary,
      context: roundObj.context,
      steeringNotes: run.steeringNotes,
      lessons,
      systemValueStatement: run.systemValueStatement,
      valueRequirements: run.valueRequirements,
      reviewReportFile: roundObj.review?.reportFile,
      triageReportFile: roundObj.triage?.triageReportFile,
      dismissedFindings: roundObj.triage?.dismissedFindings,
      resultFile,
      ...(escalated && stagnation.reason
        ? {
            escalation: {
              previousAgent: run.roles.implementer.agent,
              previousModel: run.roles.implementer.model,
              reason: stagnation.reason
            }
          }
        : {})
    })

    const startedAt = this.now().toISOString()
    this.startLiveLog(run.id, roundObj.round, 'implementer', roleCfg.agent, roleCfg.model, startedAt, {
      promptFile,
      resultFile,
      engine: opts?.executionEngine
    })
    const execRes = await this.runner({
      agent: roleCfg.agent,
      role: 'implementer',
      model: roleCfg.model,
      extraArgs: roleCfg.extraArgs,
      prompt,
      cwd: root,
      agentsPrefs: this.deps.getAgentPrefs(),
      extraEnv,
      useGoalCommand: !!opts?.useGoalCommand,
      executionEngine: opts?.executionEngine,
      promptFile,
      resultFile,
      signal,
      onChunk: (chunk) => this.appendLiveLog('implementer', chunk),
      onPtyReady: (ptyId) => this.setLiveLogPty('implementer', ptyId),
      registerControls: (ctrl) => this.stepControls.set('implementer', ctrl)
    })
    this.stepControls.delete('implementer')
    this.clearLiveLogs('implementer')

    if (execRes.timedOut) throw new Error('Implementer agent timed out.')
    if (execRes.aborted) throw new Error('Aborted')

    const [logFile, git] = await Promise.all([
      this.writeStepLog(root, run.id, roundObj.round, 'implementer', execRes.output, execRes.stderr),
      readGitSnapshot(root)
    ])
    const parsed = parseImplementReport(execRes.output)
    const impl: LoopImplementResult = {
      agent: roleCfg.agent,
      model: roleCfg.model,
      summary: parsed.summary,
      filesChanged: parsed.filesChanged,
      ...(parsed.testsRun ? { testsRun: parsed.testsRun } : {}),
      ...(git.diffStat ? { gitDiffStat: git.diffStat } : {}),
      ...(git.diffSnippet ? { gitDiffSnippet: git.diffSnippet } : {}),
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      ...(logFile ? { logFile } : {}),
      ...(escalated ? { escalated: true, ...(stagnation.reason ? { escalationReason: stagnation.reason } : {}) } : {})
    }
    roundObj.implement = impl
    run.updatedAt = impl.finishedAt
    await this.writeRun(root, run)
    await this.publish()
    return impl
  }

  private async runSecurityStep(
    root: string,
    run: LoopRun,
    roundObj: LoopRound,
    extraEnv: Record<string, string>,
    signal: AbortSignal,
    opts?: { useGoalCommand?: boolean; executionEngine?: LoopExecutionEngine; manageStatus?: boolean }
  ): Promise<LoopStepResult> {
    const roleCfg = run.roles.security
    if (opts?.manageStatus !== false) {
      run.status = 'security'
      run.updatedAt = this.now().toISOString()
      await this.writeRun(root, run)
      await this.publish()
    }

    const roundRel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}`
    const promptFile = `${roundRel}/security-prompt.md`
    const resultFile = `${roundRel}/security-result.json`

    const git = await readGitSnapshot(root)
    const prompt = buildSecurityPrompt({
      projectName: run.projectName,
      goal: run.goal,
      round: roundObj.round,
      maxRounds: run.maxRounds,
      gitDiffStat: git.diffStat,
      gitDiffSnippet: git.diffSnippet,
      context: roundObj.context,
      previousRounds: run.rounds.slice(0, -1),
      resultFile
    })

    const startedAt = this.now().toISOString()
    this.startLiveLog(run.id, roundObj.round, 'security', roleCfg.agent, roleCfg.model, startedAt, {
      promptFile,
      resultFile,
      engine: opts?.executionEngine
    })
    const execRes = await this.runner({
      agent: roleCfg.agent,
      role: 'security',
      model: roleCfg.model,
      extraArgs: roleCfg.extraArgs,
      prompt,
      cwd: root,
      agentsPrefs: this.deps.getAgentPrefs(),
      extraEnv,
      useGoalCommand: !!opts?.useGoalCommand,
      executionEngine: opts?.executionEngine,
      promptFile,
      resultFile,
      signal,
      onChunk: (chunk) => this.appendLiveLog('security', chunk),
      onPtyReady: (ptyId) => this.setLiveLogPty('security', ptyId),
      registerControls: (ctrl) => this.stepControls.set('security', ctrl)
    })
    this.stepControls.delete('security')
    this.clearLiveLogs('security')

    if (execRes.timedOut) throw new Error('Security agent timed out.')
    if (execRes.aborted) throw new Error('Aborted')

    const logFile = await this.writeStepLog(root, run.id, roundObj.round, 'security', execRes.output, execRes.stderr)
    const parsed = parseStepVerdict(execRes.output, 'security')
    const sec: LoopStepResult = {
      role: 'security',
      agent: roleCfg.agent,
      model: roleCfg.model,
      verdict: parsed.verdict,
      summary: parsed.summary,
      findings: parsed.findings,
      lessons: parsed.lessons,
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      ...(logFile ? { logFile } : {}),
      ...(parsed.parseFallback ? { parseFallback: true } : {})
    }
    roundObj.security = sec
    run.updatedAt = sec.finishedAt
    await this.writeRun(root, run)
    await this.publish()
    return sec
  }

  private async pauseForApproval(root: string, run: LoopRun, next: 'implement' | 'security' | 'review'): Promise<void> {
    if (this.active?.runId === run.id) this.active = null
    this.clearLiveLogs()
    run.status = 'awaiting_approval'
    run.pendingNext = next
    run.updatedAt = this.now().toISOString()
    await this.writeRun(root, run)
    await this.publish()
  }

  private async finishRun(root: string, run: LoopRun, status: 'approved' | 'max_rounds', summary: string): Promise<void> {
    if (this.active?.runId === run.id) this.active = null
    this.clearLiveLogs()
    run.status = status
    run.pendingNext = null
    run.finalSummary = summary
    run.finishedAt = this.now().toISOString()
    run.updatedAt = run.finishedAt
    await this.persistLessons(root, run)
    await this.writeRun(root, run)
    await this.publish()
  }

  // ───────────────────────── ライブログ配信（並列対応・間引きあり） ─────────────────────────

  private emitCurrentLiveLogs(): void {
    const logs = this.currentLiveLogs()
    this.deps.emitLog(logs[0] ?? null)
    this.deps.emitLogs?.(logs)
  }

  private startLiveLog(
    runId: string,
    round: number,
    role: LoopRole,
    agent: LoopRun['roles'][LoopRole]['agent'],
    model: string,
    startedAt: string,
    meta?: { promptFile?: string; reportFile?: string; resultFile?: string; engine?: LoopExecutionEngine }
  ): void {
    this.liveLogsMap.set(role, {
      runId,
      round,
      role,
      agent,
      model,
      startedAt,
      tail: '',
      ...(meta?.promptFile ? { promptFile: meta.promptFile } : {}),
      ...(meta?.reportFile ? { reportFile: meta.reportFile } : {}),
      ...(meta?.resultFile ? { resultFile: meta.resultFile } : {}),
      ...(meta?.engine ? { engine: meta.engine } : {})
    })
    this.lastLogEmitAt = Date.now()
    this.emitCurrentLiveLogs()
  }

  private setLiveLogPty(role: LoopRole, ptyId: string): void {
    const existing = this.liveLogsMap.get(role)
    if (!existing) return
    this.liveLogsMap.set(role, { ...existing, ptyId })
    this.lastLogEmitAt = Date.now()
    this.emitCurrentLiveLogs()
  }

  private async ensureMarkdownReport(root: string, relPath: string, fallbackBuilder: () => string): Promise<string | null> {
    try {
      const full = join(root, ...relPath.split('/'))
      assertContained(root, full)
      try {
        const existing = await readFileNoFollow(full, 'utf8', { maxBytes: 512 * 1024 })
        if (existing.trim().length > 0) return relPath
      } catch { /* 未作成なら生成する */ }
      const dir = join(root, ...relPath.split('/').slice(0, -1))
      await mkdirContained(dir, { root })
      await this.writeTextSafe(full, fallbackBuilder())
      return relPath
    } catch {
      return null
    }
  }

  private formatFallbackReviewMarkdown(
    round: number,
    agent: string,
    model: string,
    summary: string,
    findings: readonly LoopFinding[],
    valueProofScore?: number
  ): string {
    const lines: string[] = [
      `# Round ${round} Review Report (${agent}${model ? ` / ${model}` : ''})`,
      '',
      ...(valueProofScore !== undefined ? [`- **Value Proof Score**: ${valueProofScore}/100`] : []),
      `- **Summary**: ${summary}`,
      '',
      '## Findings',
      ''
    ]
    if (findings.length === 0) {
      lines.push('- No findings reported.')
    } else {
      for (const f of findings) {
        lines.push(`### [${f.id}] [${f.severity}/${f.category}] ${f.title}`)
        lines.push(f.detail)
        if (f.file) lines.push(`- File: \`${f.file}\``)
        if (f.benchmarkGap) lines.push(`- Benchmark gap: ${f.benchmarkGap}`)
        if (f.acceptanceCriteria) lines.push(`- Acceptance criteria: ${f.acceptanceCriteria}`)
        lines.push('')
      }
    }
    return `${lines.join('\n')}\n`
  }

  private formatFallbackTriageMarkdown(
    round: number,
    agent: string,
    model: string,
    parsed: ReturnType<typeof parseMainTriage>
  ): string {
    const lines: string[] = [
      `# Round ${round} Main Agent Triage (${agent}${model ? ` / ${model}` : ''})`,
      '',
      `- **Verdict**: ${parsed.verdict}`,
      `- **All Human Values Satisfied**: ${parsed.allHumanValuesSatisfied ? 'Yes' : 'No'}`,
      `- **Summary**: ${parsed.summary}`,
      '',
      '## Accepted Findings for Implementation',
      ''
    ]
    if (parsed.acceptedFindings.length === 0) {
      lines.push('- None.')
    } else {
      for (const f of parsed.acceptedFindings) {
        lines.push(`- [${f.id}] [${f.severity}/${f.category}] **${f.title}**: ${f.detail}`)
      }
    }
    if (parsed.dismissedFindings.length > 0) {
      lines.push('', '## Dismissed / Handled by Main Agent', '')
      for (const d of parsed.dismissedFindings) {
        lines.push(`- [${d.id}] **${d.title}** (${d.action ?? 'dismissed'}): ${d.reason}`)
      }
    }
    if (parsed.valueChecks.length > 0) {
      lines.push('', '## Human Value Requirements Check', '')
      for (const vc of parsed.valueChecks) {
        lines.push(`- [${vc.id}] **${vc.status}**: ${vc.note}`)
      }
    }
    return `${lines.join('\n')}\n`
  }

  private appendLiveLog(role: LoopRole, chunk: string): void {
    const existing = this.liveLogsMap.get(role)
    if (!existing || !chunk) return
    const next = existing.tail + chunk
    this.liveLogsMap.set(role, {
      ...existing,
      tail: next.length > AGENT_LOOP_LIMITS.maxLiveLogChars ? next.slice(next.length - AGENT_LOOP_LIMITS.maxLiveLogChars) : next
    })
    const now = Date.now()
    if (now - this.lastLogEmitAt >= 120) {
      this.lastLogEmitAt = now
      this.emitCurrentLiveLogs()
    } else if (!this.logTimer) {
      this.logTimer = setTimeout(() => {
        this.logTimer = null
        this.lastLogEmitAt = Date.now()
        this.emitCurrentLiveLogs()
      }, 120)
      this.logTimer.unref?.()
    }
  }

  private clearLiveLogs(role?: LoopRole): void {
    if (this.logTimer) {
      clearTimeout(this.logTimer)
      this.logTimer = null
    }
    if (role) this.liveLogsMap.delete(role)
    else this.liveLogsMap.clear()
    this.lastLogEmitAt = Date.now()
    this.emitCurrentLiveLogs()
  }

  // ───────────────────────── ファイル永続化（.ferret/agent-loop/） ─────────────────────────

  private async syncSteeringFromDisk(root: string, run: LoopRun): Promise<void> {
    const saved = await this.readRun(root, run.id)
    if (saved && saved.steeringNotes.length > run.steeringNotes.length) {
      run.steeringNotes = saved.steeringNotes
    }
  }

  private async readConfig(root: string): Promise<AgentLoopConfig> {
    return this.withIoLock(root, async () => {
      const file = join(root, ...AGENT_LOOP_CONFIG_FILE.split('/'))
      try {
        assertContained(root, file)
        const text = await readFileNoFollow(file, 'utf8', { maxBytes: 128 * 1024 })
        return sanitizeAgentLoopConfig(JSON.parse(text))
      } catch {
        return sanitizeAgentLoopConfig(DEFAULT_AGENT_LOOP_CONFIG)
      }
    })
  }

  private withIoLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.ioQueues.get(root) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.catch(() => undefined)
    this.ioQueues.set(root, tail)
    void tail.then(() => { if (this.ioQueues.get(root) === tail) this.ioQueues.delete(root) })
    return next
  }

  /** Windows の Defender / 一時的なロックによる rename の EPERM・EBUSY を短くリトライして吸収する */
  private async writeTextSafe(file: string, text: string): Promise<void> {
    let lastErr: unknown
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await writeFileNoFollow(file, text)
        return
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | null)?.code
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err
        lastErr = err
        await new Promise((r) => setTimeout(r, 25 * (attempt + 1)))
      }
    }
    throw lastErr
  }

  private async writeConfig(root: string, config: AgentLoopConfig): Promise<void> {
    return this.withIoLock(root, async () => {
      const dir = join(root, ...AGENT_LOOP_DIR.split('/'))
      const file = join(root, ...AGENT_LOOP_CONFIG_FILE.split('/'))
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, file)
      await this.writeTextSafe(file, `${JSON.stringify(config, null, 2)}\n`)
    })
  }

  private async readLessons(root: string): Promise<string> {
    return this.withIoLock(root, async () => {
      const file = join(root, ...AGENT_LOOP_LESSONS_FILE.split('/'))
      try {
        assertContained(root, file)
        return await readFileNoFollow(file, 'utf8', { maxBytes: 64 * 1024 })
      } catch {
        return ''
      }
    })
  }

  private async persistLessons(root: string, run: LoopRun): Promise<void> {
    return this.withIoLock(root, async () => {
      const file = join(root, ...AGENT_LOOP_LESSONS_FILE.split('/'))
      let existing = ''
      try {
        assertContained(root, file)
        existing = await readFileNoFollow(file, 'utf8', { maxBytes: 64 * 1024 })
      } catch { /* 初回 */ }
      const next = mergeLoopLessons(existing, run)
      if (next === existing || !next.trim()) return
      const dir = join(root, ...AGENT_LOOP_DIR.split('/'))
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, file)
      await this.writeTextSafe(file, next)
    })
  }

  private async writeStepLog(root: string, runId: string, round: number, role: LoopRole, stdout: string, stderr: string): Promise<string | null> {
    try {
      const rel = `${AGENT_LOOP_DIR}/${runId}/round-${round}/${role}.log`
      const dir = join(root, ...`${AGENT_LOOP_DIR}/${runId}/round-${round}`.split('/'))
      const file = join(root, ...rel.split('/'))
      await mkdirContained(dir, { root })
      assertContained(root, file)
      const content = [stdout, stderr ? `\n--- stderr ---\n${stderr}` : ''].filter(Boolean).join('\n')
      await this.writeTextSafe(file, content.slice(0, 512 * 1024))
      return rel
    } catch {
      return null
    }
  }

  private async writeRun(root: string, run: LoopRun): Promise<void> {
    if (!isValidLoopRunId(run.id)) throw new Error('Invalid loop run id')
    return this.withIoLock(root, async () => {
      const dir = join(root, ...AGENT_LOOP_RUNS_DIR.split('/'))
      const file = join(dir, `${run.id}.json`)
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, file)
      await this.writeTextSafe(file, `${JSON.stringify(run, null, 2)}\n`)
    })
  }

  private async readRun(root: string, runId: string): Promise<LoopRun | null> {
    if (!isValidLoopRunId(runId)) return null
    return this.withIoLock(root, async () => this.readRunUnlocked(root, runId))
  }

  private async readRunUnlocked(root: string, runId: string): Promise<LoopRun | null> {
    const file = join(root, ...AGENT_LOOP_RUNS_DIR.split('/'), `${runId}.json`)
    try {
      assertContained(root, file)
      const text = await readFileNoFollow(file, 'utf8', { maxBytes: AGENT_LOOP_LIMITS.maxRunBytes })
      const parsed = JSON.parse(text) as LoopRun
      return parsed && typeof parsed === 'object' && parsed.id === runId ? parsed : null
    } catch {
      return null
    }
  }

  private async listRuns(root: string): Promise<LoopRun[]> {
    return this.withIoLock(root, async () => {
      const dir = join(root, ...AGENT_LOOP_RUNS_DIR.split('/'))
      try {
        assertContained(root, dir)
        const names = (await readdir(dir, { withFileTypes: true }))
          .filter((d) => d.isFile() && d.name.endsWith('.json'))
          .map((d) => d.name)
          .sort()
          .reverse()
          .slice(0, AGENT_LOOP_LIMITS.maxRunsStored)
        const runs = await Promise.all(names.map((name) => this.readRunUnlocked(root, name.replace(/\.json$/, ''))))
        return runs
          .filter((r): r is LoopRun => r !== null)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      } catch {
        return []
      }
    })
  }
}
