import { spawn, type ChildProcess } from 'node:child_process'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { lstat, readdir, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  AGENT_LOOP_CONFIG_FILE,
  AGENT_LOOP_DIR,
  AGENT_LOOP_ERRORS_FILE,
  AGENT_LOOP_FEEDBACK_FILE,
  AGENT_LOOP_INDEX_FILE,
  AGENT_LOOP_KNOWLEDGE_JSON,
  AGENT_LOOP_KNOWLEDGE_MD,
  AGENT_LOOP_LESSONS_FILE,
  AGENT_LOOP_LIMITS,
  AGENT_LOOP_RUNS_DIR,
  AGENT_MODEL_CATALOG,
  DEFAULT_AGENT_LOOP_CONFIG,
  DEFAULT_AGENT_LOOP_PROMPT,
  DEFAULT_DETERMINISTIC_TOOLS,
  applyValueChecks,
  sanitizeRoleConfig,
  type LoopRoleConfig,
  benchmarksFromProjectTargets,
  buildImplementerPrompt,
  buildMainTriagePrompt,
  buildReviewerPrompt,
  buildSecurityPrompt,
  createEmptyExplorationKnowledge,
  createLoopRunId,
  detectNetworkError,
  detectGateInfraFailure,
  detectQuotaExhausted,
  detectReviewStagnation,
  enrichFindingsWithRoundScreenshots,
  evaluateRoundQualityGate,
  findingsFromDeterministicChecks,
  formatAgentLoopIndexMarkdown,
  formatBrowserErrorsMarkdown,
  formatDeterministicChecksMarkdown,
  formatExplorationKnowledgeMarkdown,
  formatFerretFeedbackMarkdown,
  formatImplementReportMarkdown,
  formatMorningSummaryMarkdown,
  formatRoundOverviewMarkdown,
  isLoopRunning,
  isValidLoopRunId,
  localHealthUrlFromTargets,
  mergeLoopLessons,
  mergedBenchmarks,
  normalizeGoalInput,
  parseImplementReport,
  parseMainTriage,
  parseStepVerdict,
  pickImplementerForRound,
  sanitizeAgentLoopConfig,
  sanitizeExplorationKnowledge,
  sanitizeLocalHealthUrl,
  selectPrioritizedFindingsBatch,
  summarizeRunProgress,
  updateExplorationKnowledge,
  type AgentLoopConfig,
  type AgentLoopState,
  type FerretFeedbackOverview,
  type LoopDeterministicCheckResult,
  type LoopDeterministicToolId,
  type LoopDocRequest,
  type LoopExecutionEngine,
  type LoopExplorationKnowledge,
  type LoopFinding,
  type LoopImplementResult,
  type LoopLiveLog,
  type LoopModelOption,
  type LoopPostCommandResult,
  type LoopRole,
  type LoopRound,
  type LoopRun,
  type LoopServerHealth,
  type LoopStepResult,
  type LoopTriageResult
} from '@shared/agentLoop'
import {
  AGENT_LOOP_ACCEPTANCE_FILE,
  AGENT_LOOP_ACCEPTANCE_SNAPSHOT_DIR,
  AGENT_LOOP_QUESTIONS_MD,
  answerAcceptanceQuestion,
  applyQuestionDefaults,
  createEmptyAcceptanceState,
  extractTestObjections,
  findingsFromAcceptanceTests,
  formatQuestionsMarkdown,
  mergeAuthoredAcceptance,
  recordAcceptanceResults,
  refreshAcceptanceHolds,
  sanitizeAcceptanceState,
  selectAcceptanceWork,
  summarizeAcceptance,
  type AcceptanceRunResult,
  type LoopAcceptanceState,
  type LoopAcceptanceTest
} from '@shared/agentLoopAcceptance'
import {
  AGENT_LOOP_SCREENS_FILE,
  COVERAGE_LIMITS,
  buildCoverageContinuationPrompt,
  createEmptyScreenInventory,
  mergeReportedScreens,
  sanitizeScreenInventory,
  summarizeCoverage,
  type LoopScreenInventory,
  type ReportedScreen
} from '@shared/agentLoopCoverage'
import {
  AGENT_LOOP_MANAGER_ITEMS_FILE,
  MANAGER_FINDING_PREFIX,
  addManagerItems,
  applyManagerItemChecks,
  buildSubagentPrompt,
  findingsFromManagerItems,
  formatReviewerManagerBlock,
  insertAfterFirstLine,
  markManagerItemsHanded,
  parseManagerItemChecks,
  sanitizeManagerItems,
  type LoopManagerItemsState,
  type LoopSubagent
} from '@shared/agentLoopManager'
import {
  AGENT_LOOP_CONTROL_FILE,
  AGENT_LOOP_CONTROL_MAX_AGE_MS,
  AGENT_LOOP_CONTROL_RESULT_FILE,
  DEFAULT_LOOP_GUARDRAILS,
  applyPromptGuardrails,
  parseLoopControlRequest,
  type LoopControlResult,
  type GuardrailRole,
  type LoopGuardrails
} from '@shared/agentLoopGuardrails'
import { tokenizeStartupCommand } from '@shared/agentLaunch'
import { e2eTerminalEnv, type E2ETestingPreferences } from '@shared/e2eSettings'
import type { AgentPreferences, Project } from '@shared/types'
import { searchDirs } from '../agentDetection'
import { resolveTrustedExecutable } from '../agentExecutable'
import { resolveSpawn } from '../platform/windowsSpawn'
import { assertContained, mkdirContained, readFileNoFollow, writeFileNoFollow } from '../sessions/containment'
import { ensureGitExclude } from '../sessions/gitexclude'
import {
  collectLoopRoundContext,
  collectSavedRoundScreenshots,
  captureFullWorkspacePatch,
  createGitCheckpointCommit,
  detectDefaultPostImplementCommand,
  detectDefaultVerifyCommand,
  ensureExistingGitBranch,
  ensureProjectDeterministicE2E,
  listUntrackedFiles,
  adoptPreexistingWork,
  prepareGitCheckpointBranch,
  probeLocalHealth,
  readFerretFeedbackOverview,
  readGitSnapshot,
  rollbackUncommittedChanges,
  type DeterministicE2EBootstrapResult,
  type LoopContextCollectorDeps
} from './context'
import {
  detectAvailableDeterministicTools,
  runDeterministicToolSuite,
  type RunDeterministicSuiteInput
} from './deterministicTools'
import { discoverAgentModels } from './models'
import { runHeadlessAgentStep, type AgentStepControls, type AgentStepRunner } from './runner'

export interface AgentLoopServiceDeps extends LoopContextCollectorDeps {
  getWorkspace: () => { root: string | null; project: Project | null }
  getAgentPrefs: () => AgentPreferences
  /** Ferret のターミナルに渡している合言葉（$FERRET_LOOP_TOKEN）と合うか（開始・停止の依頼が、Ferret の中から出たものかを確かめる） */
  isLoopControlToken?: (token: string) => boolean
  /** 設定（Settings.agentLoopPrompt）に保存された既定プロンプトを返す */
  getDefaultLoopPrompt?: () => string
  /** 設定（Settings.e2eTesting）に保存された Ferret 全体の E2E AI / 実行設定を返す */
  getE2EPreferences?: () => E2ETestingPreferences | undefined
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
  /** 長時間実行中の OS スリープ防止（Wake Lock）を取得し、解除関数を返す */
  acquireWakeLock?: () => (() => void) | null
  /** テストで差し替え可能な localhost 死活監視 */
  probeHealth?: (url: string) => Promise<LoopServerHealth>
  /** テストで差し替え可能な開発サーバー自動再起動 */
  restartDevServer?: (root: string, command: string) => Promise<boolean>
  /** テストで差し替え可能な実装後ビルド・実機反映コマンド実行 */
  runPostImplementCommand?: (root: string, command: string, signal: AbortSignal) => Promise<LoopPostCommandResult>
  /** テストで差し替え可能な決定論的プレゲート（verifyCommand）実行 */
  runDeterministicGate?: (root: string, command: string, signal: AbortSignal) => Promise<LoopPostCommandResult>
  /** テストで差し替え可能な決定論ツール利用可否検出 */
  detectDeterministicTools?: (cwd: string) => Promise<Partial<Record<LoopDeterministicToolId, boolean>>>
  /** テストで差し替え可能な決定論ツール群並列実行 */
  runDeterministicTools?: (input: RunDeterministicSuiteInput) => Promise<LoopDeterministicCheckResult[]>
  /** ステップ失敗時のリトライ回数（既定 2） */
  stepRetryCount?: number
  /** リトライ待機ミリ秒（既定 5000。テスト時は短縮可） */
  retryDelayMs?: number
  /** テストで差し替え可能な現在時刻 */
  now?: () => Date
}

interface ActiveExecution {
  root: string
  projectId: string | null
  runId: string
  controller: AbortController
}

/** Agent CLI のクォータ枯渇を検出したときに即時ループ停止させるための専用エラー */
class QuotaExhaustedError extends Error {
  readonly role: LoopRole
  readonly agent: string
  readonly model: string
  readonly quotaDetail: string

  constructor(role: LoopRole, agent: string, model: string, quotaDetail: string) {
    const label = model ? `${agent} / ${model}` : agent
    super(`Quota exhausted during ${role} (${label}): ${quotaDetail}`)
    this.name = 'QuotaExhaustedError'
    this.role = role
    this.agent = agent
    this.model = model
    this.quotaDetail = quotaDetail
  }
}

/** インターネット切断・通信エラーを検出したときに途中成果を保持して再開可能な状態で停止させる専用エラー */
class NetworkInterruptedError extends Error {
  readonly role: LoopRole
  readonly agent: string
  readonly model: string
  readonly networkDetail: string

  constructor(role: LoopRole, agent: string, model: string, networkDetail: string) {
    const label = model ? `${agent} / ${model}` : agent
    super(`Network interrupted during ${role} (${label}): ${networkDetail} — Reconnect and click Resume to continue from this step.`)
    this.name = 'NetworkInterruptedError'
    this.role = role
    this.agent = agent
    this.model = model
    this.networkDetail = networkDetail
  }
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
  /** 実行中に変えられるガードレール。各ステップの依頼文を書く直前とラウンドの頭で config.json から読み直す */
  private guardrails: LoopGuardrails = DEFAULT_LOOP_GUARDRAILS
  /** レビューの依頼文へ足す段落（統括が足した項目の確認・統括がループの外にいるときの価値要件の判定） */
  private reviewerManagerBlock = ''
  private readonly now: () => Date
  private readonly fetchModels: (refresh?: boolean) => Promise<Record<string, LoopModelOption[]>>
  private readonly fetchFeedbackOverview: () => Promise<FerretFeedbackOverview>
  private active: ActiveExecution | null = null
  private shuttingDown = false
  private wakeLockRelease: (() => void) | null = null
  private managedDevServer: ChildProcess | null = null
  private liveLogsMap = new Map<LoopRole, LoopLiveLog>()
  private stepControls = new Map<LoopRole, AgentStepControls>()
  private lastLogEmitAt = 0
  private logTimer: ReturnType<typeof setTimeout> | null = null
  /** 同一プロジェクトの JSON 読み書きを直列化する（Windows の rename と open の EPERM/EBUSY 衝突を防ぐ） */
  private readonly ioQueues = new Map<string, Promise<unknown>>()

  constructor(private readonly deps: AgentLoopServiceDeps) {
    const baseRunner = deps.runner ?? runHeadlessAgentStep
    // 依頼文は必ずここを通る: 実行中に変えたガードレール（差し込み・削除・置き換え）を当ててから Agent へ渡す
    this.runner = (input) => baseRunner({
      ...input,
      prompt: applyPromptGuardrails(
        input.role === 'reviewer' ? insertAfterFirstLine(input.prompt, this.reviewerManagerBlock) : input.prompt,
        input.role as GuardrailRole,
        this.guardrails
      )
    })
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
    const [agentModels, ferretFeedback, availableDeterministicTools] = await Promise.all([
      this.fetchModels(false).catch(() => ({})),
      this.fetchFeedbackOverview().catch(() => ({ path: null, themesCount: 0, preview: '' })),
      this.detectDeterministicToolsAvailability(root ?? process.cwd()).catch(() => ({}))
    ])
    const runningProjectIds = this.active?.projectId ? [this.active.projectId] : []
    const runningProjectRoots = this.active?.root ? [this.active.root] : []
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
        defaultPrompt: this.resolveDefaultPrompt(),
        skipPermissions: Boolean(this.deps.getAgentPrefs().skipPermissions),
        runningProjectIds,
        runningProjectRoots,
        availableDeterministicTools
      }
    }
    const [config, runs, lessons, knowledge, acceptance] = await Promise.all([
      this.readConfig(root),
      this.listRuns(root),
      this.readLessons(root),
      this.readKnowledge(root),
      this.readAcceptance(root)
    ])
    const activeRunId = this.active && this.active.root === root ? this.active.runId : null
    // アプリ再起動などで実行中のまま残ったランは stopped として扱う
    const normalizedRuns = runs.map((r) => (
      isLoopRunning(r.status) && r.id !== activeRunId
        ? { ...r, status: 'stopped' as const, wakeLockActive: false, error: r.error ?? 'Interrupted (app restarted)' }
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
      knowledge,
      acceptance,
      browserErrors,
      projectBenchmarks,
      liveLog: activeLogs[0] ?? null,
      liveLogs: activeLogs,
      agentModels,
      ferretFeedback,
      defaultPrompt: this.resolveDefaultPrompt(),
      skipPermissions: Boolean(this.deps.getAgentPrefs().skipPermissions),
      runningProjectIds,
      runningProjectRoots,
      availableDeterministicTools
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
    const effectiveHealthUrl = sanitizeLocalHealthUrl(config.healthCheckUrl) || localHealthUrlFromTargets(project?.urls)
    const effectiveVerifyCommand = config.verifyCommand
      || (config.enforceDeterministicGate ? await detectDefaultVerifyCommand(root).catch(() => '') : '')
    const effectivePostImplementCommand = config.postImplementCommand
      || await detectDefaultPostImplementCommand(root).catch(() => '')
    const nowDate = this.now()
    const createdAt = nowDate.toISOString()
    const deadlineAt = config.maxDurationHours > 0
      ? new Date(nowDate.getTime() + config.maxDurationHours * 3600_000).toISOString()
      : undefined
    const runId = createLoopRunId(nowDate)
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
      maxDurationHours: config.maxDurationHours,
      ...(deadlineAt ? { deadlineAt } : {}),
      gitCheckpointMode: config.gitCheckpointMode,
      ...(effectiveHealthUrl ? { healthCheckUrl: effectiveHealthUrl } : {}),
      ...(config.devServerCommand ? { devServerCommand: config.devServerCommand } : {}),
      maxFindingsPerRound: config.maxFindingsPerRound,
      ...(effectiveVerifyCommand ? { verifyCommand: effectiveVerifyCommand } : {}),
      ...(effectivePostImplementCommand ? { postImplementCommand: effectivePostImplementCommand } : {}),
      requireFindingScreenshots: config.requireFindingScreenshots,
      enforceDeterministicGate: config.enforceDeterministicGate,
      rollbackOnRegression: config.rollbackOnRegression,
      lockValuesWithDeterministicTests: config.lockValuesWithDeterministicTests,
      deterministicTools: config.deterministicTools,
      ...(config.efficiencyStrategy ? { efficiencyStrategy: config.efficiencyStrategy } : {}),
      executionMode: config.executionMode,
      securityMode: config.securityMode,
      useGoalCommand: config.useGoalCommand,
      useChrome: config.useChrome,
      chromeReviewCadence: config.chromeReviewCadence,
      loopMode: config.loopMode,
      autoFallbackOnStall: config.autoFallbackOnStall,
      fallbackImplementer: config.fallbackImplementer,
      roles: config.roles,
      benchmarks,
      steeringNotes: [],
      rounds: [],
      pendingNext: null
    }
    await this.writeRun(root, run)
    await this.syncSharedMarkdownDocs(root, run.projectId, run.projectName).catch(() => undefined)

    const controller = new AbortController()
    this.active = { root, projectId: run.projectId ?? project?.id ?? null, runId, controller }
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
    this.active = { root, projectId: run.projectId ?? this.deps.getWorkspace().project?.id ?? null, runId: run.id, controller }
    await this.writeRun(root, run)
    const state = await this.publish()

    void this.driveLoop(root, run, config, controller.signal, true).catch(() => undefined)
    return state
  }

  /**
   * 停止・エラー・上限到達で止まったランを続きから再開する（必要なら最大ラウンド数を自動延長）。
   * 実装ステップが途中で止まっていても、作業ツリーに実変更があれば途中経過として記録し次ラウンドの検証から続行する。
   */
  async resumeRun(runId: string, opts?: { extraRounds?: number; note?: string }): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (!root) throw new Error('Open a project folder first.')
    if (this.active) throw new Error('An Agent Loop is already running.')
    const run = await this.readRun(root, runId)
    if (!run) throw new Error(`Run not found: ${runId}`)
    // アプリ終了・クラッシュ等でディスク上の status が実行中のまま残っていても、this.active が空なので安全に再開できる
    if (run.status === 'awaiting_approval') {
      return this.continueRun(runId, opts?.note)
    }

    const previousStatus = run.status
    const note = opts?.note?.trim()
    if (note) {
      run.steeringNotes.push({
        at: this.now().toISOString(),
        round: run.currentRound,
        text: note.slice(0, AGENT_LOOP_LIMITS.maxSteeringChars)
      })
    }

    // 元の作業ブランチが存在する場合は再開前に安全に戻す
    if (run.workingBranch && (run.gitCheckpointMode ?? 'branch') === 'branch') {
      await ensureExistingGitBranch(root, run.workingBranch).catch(() => undefined)
    }

    const latest = run.rounds[run.rounds.length - 1]
    let resumePending = false
    if (latest) {
      const useTriage = run.useMainAgentTriage ?? true
      const triageDone = !useTriage || Boolean(latest.triage)
      if (latest.implement || latest.finishedAt) {
        run.currentRound = latest.round + 1
        run.pendingNext = null
      } else if (latest.review && useTriage && !latest.triage) {
        // Chrome レビュー完了後に Main Agent 精査の途中で中断された場合は、完了済みのレビュー結果を捨てずに精査から再開する
        run.currentRound = latest.round
        run.pendingNext = 'triage'
        resumePending = true
      } else if (latest.review && triageDone) {
        // 前回が実装の途中で止まった場合（アプリの再起動・停止）は、同じラウンドの実装ステップをやり直す。
        // 作業ツリーに残った途中成果は未検証（型検査すら通らないことがある）なので、ここではコミットしない。
        // 実装 Agent に続きから仕上げさせ、通常どおりゲート → 修復 → ロールバックの判定を通ったものだけを反映する。
        run.currentRound = latest.round
        run.pendingNext = 'implement'
        resumePending = true
      } else if (!latest.review && !latest.triage && !latest.implement && !latest.security) {
        // 情報収集・レビュー完了前に中断された空ラウンドはゴミを残さず同じラウンド番号からやり直す
        run.rounds.pop()
        run.currentRound = latest.round
        run.pendingNext = null
      } else {
        latest.finishedAt = this.now().toISOString()
        run.currentRound = latest.round + 1
        run.pendingNext = null
      }
    }

    const extra = typeof opts?.extraRounds === 'number' && Number.isFinite(opts.extraRounds)
      ? Math.max(0, Math.min(20, Math.round(opts.extraRounds)))
      : 5
    if (run.currentRound > run.maxRounds || previousStatus === 'max_rounds' || (extra > 0 && run.currentRound >= run.maxRounds)) {
      const targetMax = Math.max(run.currentRound, run.maxRounds + Math.max(1, extra))
      run.maxRounds = Math.min(AGENT_LOOP_LIMITS.maxRounds, targetMax)
    }

    const config = await this.readConfig(root)
    // 中断・エラー・クォータ枯渇から再開するときは、停止中に変更したモデルや設定をそのまま反映する
    if (
      previousStatus === 'quota_exhausted'
      || previousStatus === 'stopped'
      || previousStatus === 'error'
      || isLoopRunning(previousStatus)
    ) {
      run.roles = config.roles
      run.fallbackImplementer = config.fallbackImplementer
      run.maxFindingsPerRound = config.maxFindingsPerRound
      if (config.verifyCommand) run.verifyCommand = config.verifyCommand
      if (config.postImplementCommand) run.postImplementCommand = config.postImplementCommand
      run.requireFindingScreenshots = config.requireFindingScreenshots
      run.enforceDeterministicGate = config.enforceDeterministicGate
      run.lockValuesWithDeterministicTests = config.lockValuesWithDeterministicTests
      run.deterministicTools = config.deterministicTools
      if (config.efficiencyStrategy) run.efficiencyStrategy = config.efficiencyStrategy
    }
    const hours = run.maxDurationHours ?? config.maxDurationHours
    if (hours > 0) {
      const nowMs = this.now().getTime()
      const existingDeadline = run.deadlineAt ? Date.parse(run.deadlineAt) : 0
      if (!Number.isFinite(existingDeadline) || existingDeadline <= nowMs + 60_000) {
        run.deadlineAt = new Date(nowMs + hours * 3600_000).toISOString()
      }
    }

    run.status = 'collecting'
    delete run.error
    delete run.finishedAt
    delete run.finalSummary
    run.updatedAt = this.now().toISOString()

    const controller = new AbortController()
    this.active = { root, projectId: run.projectId ?? this.deps.getWorkspace().project?.id ?? null, runId: run.id, controller }
    await this.writeRun(root, run)
    const state = await this.publish()

    void this.driveLoop(root, run, config, controller.signal, resumePending).catch(() => undefined)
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
    run.wakeLockActive = false
    run.finishedAt = this.now().toISOString()
    run.updatedAt = run.finishedAt
    run.finalSummary = run.finalSummary || 'Approved by human.'
    await this.persistMorningSummary(root, run)
    await this.persistLessons(root, run)
    await this.writeRun(root, run)
    return this.publish()
  }

  /** 実行中または待機中のループへ人の指示（ステアリング）を差し込む */
  private controlQueue: Promise<void> = Promise.resolve()

  /**
   * ターミナル（ferret-agent-loop skill）からの依頼ファイル `.ferret/agent-loop/control.json` を読み、
   * 開始・停止・再開・追加指示・確認事項への回答を実行する。結果は `control-result.json` に書く。
   * - Ferret のターミナルにだけ渡している合言葉が書かれた依頼だけを受ける（リポジトリに置かれたファイルでは動かない）
   * - 10分より古い依頼、すでに処理した依頼（同じ id）は実行しない
   */
  handleControlFile(): Promise<void> {
    this.controlQueue = this.controlQueue.then(() => this.processControlFile()).catch(() => undefined)
    return this.controlQueue
  }

  private async processControlFile(): Promise<void> {
    const { root } = this.deps.getWorkspace()
    if (!root) return
    const rawText = await this.readContainedOptional(root, AGENT_LOOP_CONTROL_FILE)
    if (!rawText.trim()) return
    let parsed: unknown
    try { parsed = JSON.parse(rawText) } catch { return }
    const req = parseLoopControlRequest(parsed)
    if (!req) return
    let lastId = ''
    try { lastId = String((JSON.parse(await this.readContainedOptional(root, AGENT_LOOP_CONTROL_RESULT_FILE)) as { id?: unknown }).id ?? '') } catch { /* まだ結果なし */ }
    if (lastId === req.id) return

    const finish = async (ok: boolean, message: string, runId?: string): Promise<void> => {
      const result: LoopControlResult = { id: req.id, action: req.action, ok, message, ...(runId ? { runId } : {}), handledAt: this.now().toISOString() }
      await this.writeContainedMarkdown(root, AGENT_LOOP_CONTROL_RESULT_FILE, `${JSON.stringify(result, null, 2)}\n`)
    }
    const age = this.now().getTime() - Date.parse(req.at)
    if (!Number.isFinite(age) || age > AGENT_LOOP_CONTROL_MAX_AGE_MS || age < -60_000) {
      await finish(false, 'Request is too old (or its "at" is not a valid current time). Write a new request with a new id and the current time.')
      return
    }
    if (!this.deps.isLoopControlToken?.(req.token)) {
      await finish(false, 'token does not match. Use the value of $FERRET_LOOP_TOKEN from a terminal opened in this Ferret session (it changes when Ferret restarts).')
      return
    }
    try {
      if (req.action === 'start') {
        if (this.active) { await finish(false, 'A loop is already running. Stop it first, or steer it.', this.active.runId); return }
        const state = await this.start(req.config ? (req.config as Partial<AgentLoopConfig>) : undefined)
        await finish(Boolean(state.activeRunId), state.activeRunId ? 'Started.' : 'Start was not accepted (see the Agent Loop tab).', state.activeRunId ?? undefined)
      } else if (req.action === 'stop') {
        const runId = this.active?.runId
        await this.stop()
        await finish(true, runId ? 'Stopped.' : 'No loop was running.', runId)
      } else if (req.action === 'resume') {
        if (this.active) { await finish(false, 'A loop is already running.', this.active.runId); return }
        const runs = await this.listRuns(root)
        const target = req.runId ? runs.find((r) => r.id === req.runId) : runs.find((r) => r.status !== 'approved')
        if (!target) { await finish(false, 'No run to resume.'); return }
        const state = await this.resumeRun(target.id, req.note ? { note: req.note } : undefined)
        await finish(state.activeRunId === target.id, state.activeRunId === target.id ? 'Resumed.' : 'Resume was not accepted.', target.id)
      } else if (req.action === 'steer') {
        const runId = req.runId ?? this.active?.runId
        if (!runId || !req.note) { await finish(false, 'steer needs a note and a running loop (or runId).'); return }
        await this.steer(runId, req.note)
        await finish(true, 'Steering note added; agents see it from their next step.', runId)
      } else if (req.action === 'add-items') {
        const { state, added } = addManagerItems(await this.readManagerItems(root), req.items ?? [], this.now().toISOString())
        if (added.length === 0) { await finish(false, 'add-items needs "items": [{ "title": "...", "detail": "...", "acceptanceCriteria": "..." }].'); return }
        await this.writeManagerItems(root, state)
        await finish(true, `Added ${added.length} item(s): ${added.map((i) => i.id).join(', ')}. They go to the implementer in the next implementation step and are verified by the next review.`, this.active?.runId)
      } else {
        if (!req.questionId || !req.answer) { await finish(false, 'answer needs questionId and answer.'); return }
        const before = (await this.readAcceptance(root)).questions.find((q) => q.id === req.questionId)
        if (!before) { await finish(false, `Unknown question ${req.questionId}.`); return }
        await this.answerQuestion(req.questionId, req.answer)
        await finish(true, 'Answer saved.')
      }
    } catch (err) {
      await finish(false, err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500))
    }
  }

  /** エージェントループが実行中か（「再起動して更新」の前の確認に使う） */
  isRunning(): boolean {
    return this.active !== null
  }

  /** 受け入れテスト先行モード: 人間が確認事項に答える（保留していたテストが実装の対象に戻る） */
  async answerQuestion(questionId: string, answer: string): Promise<AgentLoopState> {
    const { root } = this.deps.getWorkspace()
    if (root && typeof questionId === 'string' && typeof answer === 'string') {
      const current = await this.readAcceptance(root)
      const next = answerAcceptanceQuestion(current, questionId, answer, this.now().toISOString())
      if (next !== current) await this.writeAcceptance(root, next)
    }
    await this.publish()
    return this.getState()
  }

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
        run.wakeLockActive = false
        run.finishedAt = this.now().toISOString()
        run.updatedAt = run.finishedAt
        await this.persistMorningSummary(current.root, run)
        await this.writeRun(current.root, run)
        await this.persistLessons(current.root, run)
      }
      this.releaseLoopWakeLock()
      this.active = null
      this.stepControls.clear()
      this.clearLiveLogs()
    }
    return this.publish()
  }

  /** アプリ終了時に動いている Agent プロセス・管理 dev サーバー・Wake Lock を確実に止め、ランを同期的に stopped として保存する */
  shutdown(): void {
    this.shuttingDown = true
    if (this.active) {
      const { root, runId, controller } = this.active
      this.markRunInterruptedSync(root, runId)
      controller.abort()
      this.active = null
    }
    this.releaseLoopWakeLock()
    this.stopManagedDevServer()
    if (this.logTimer) clearTimeout(this.logTimer)
    this.logTimer = null
    this.stepControls.clear()
    this.liveLogsMap.clear()
  }

  /** Ferret 終了時に非同期 I/O を待てない状況でもラン JSON を安全に stopped で残す（自動再開はせず手動再開可能にする） */
  private markRunInterruptedSync(root: string, runId: string): void {
    if (!isValidLoopRunId(runId)) return
    const file = join(root, ...AGENT_LOOP_RUNS_DIR.split('/'), `${runId}.json`)
    try {
      assertContained(root, file)
      const st = lstatSync(file)
      if (!st.isFile() || st.isSymbolicLink() || st.size > AGENT_LOOP_LIMITS.maxRunBytes) return
      const run = JSON.parse(readFileSync(file, 'utf8')) as LoopRun
      if (!run || !isLoopRunning(run.status)) return
      const now = this.now().toISOString()
      run.status = 'stopped'
      run.wakeLockActive = false
      run.error = 'Interrupted (Ferret closed) — click Resume to continue from where it stopped.'
      run.finishedAt = now
      run.updatedAt = now
      writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`, 'utf8')
    } catch { /* 終了時のベストエフォート保存 */ }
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

  async clearBrowserErrors(): Promise<AgentLoopState> {
    const { root, project } = this.deps.getWorkspace()
    this.deps.clearBrowserErrors?.(project?.id ?? null)
    if (root) {
      await this.syncSharedMarkdownDocs(root, project?.id ?? null, project?.name || basename(root)).catch(() => undefined)
    }
    return this.publish()
  }

  /**
   * エディタ／Markdown プレビューで開くために、指定ドキュメントを `.ferret/agent-loop/` 配下の実 .md ファイルとして最新化・生成して相対パスを返す。
   * Ferret 内部のモーダルに閉じ込めず、常にファイルツリー上の実ファイルとして閲覧・外部編集できるようにする。
   */
  async prepareDoc(req: LoopDocRequest): Promise<string | null> {
    const { root, project } = this.deps.getWorkspace()
    if (!root || !req || typeof req !== 'object') return null
    const projectId = project?.id ?? null
    const projectName = project?.name || basename(root)

    if (req.kind === 'lessons') {
      await this.ensureLessonsFile(root)
      return AGENT_LOOP_LESSONS_FILE
    }
    if (req.kind === 'knowledge') {
      const kb = await this.readKnowledge(root)
      await this.writeContainedMarkdown(root, AGENT_LOOP_KNOWLEDGE_MD, formatExplorationKnowledgeMarkdown(kb))
      return AGENT_LOOP_KNOWLEDGE_MD
    }
    if (req.kind === 'errors') {
      const errors = this.deps.getBrowserErrors ? this.deps.getBrowserErrors(projectId).slice(0, 100) : []
      await this.writeContainedMarkdown(root, AGENT_LOOP_ERRORS_FILE, formatBrowserErrorsMarkdown(errors))
      return AGENT_LOOP_ERRORS_FILE
    }
    if (req.kind === 'feedback') {
      const fb = await this.fetchFeedbackOverview().catch(() => ({ path: null, themesCount: 0, preview: '' }))
      await this.writeContainedMarkdown(root, AGENT_LOOP_FEEDBACK_FILE, formatFerretFeedbackMarkdown(fb))
      return AGENT_LOOP_FEEDBACK_FILE
    }
    if (req.kind === 'index') {
      await this.syncSharedMarkdownDocs(root, projectId, projectName)
      return AGENT_LOOP_INDEX_FILE
    }
    if (req.kind === 'summary') {
      if (!isValidLoopRunId(req.runId)) return null
      const run = await this.readRun(root, req.runId)
      if (!run) return null
      await this.persistAllRunMarkdown(root, run)
      return run.summaryFile ?? `${AGENT_LOOP_DIR}/${run.id}/summary.md`
    }
    if (req.kind === 'round') {
      if (!isValidLoopRunId(req.runId)) return null
      const run = await this.readRun(root, req.runId)
      if (!run) return null
      const roundObj = run.rounds.find((r) => r.round === req.round)
      if (!roundObj) return null
      return this.persistRoundReadme(root, run, roundObj)
    }
    if (req.kind === 'implement') {
      if (!isValidLoopRunId(req.runId)) return null
      const run = await this.readRun(root, req.runId)
      if (!run) return null
      const roundObj = run.rounds.find((r) => r.round === req.round)
      if (!roundObj?.implement) return null
      return this.persistImplementReport(root, run.id, roundObj.round, roundObj.implement)
    }
    if (req.kind === 'deterministic') {
      if (!isValidLoopRunId(req.runId)) return null
      const run = await this.readRun(root, req.runId)
      if (!run) return null
      const roundObj = run.rounds.find((r) => r.round === req.round)
      if (!roundObj?.context.deterministicChecks?.length) return null
      const rel = roundObj.context.deterministicChecksFile ?? `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}/deterministic-checks.md`
      await this.writeContainedMarkdown(root, rel, formatDeterministicChecksMarkdown(roundObj.round, roundObj.context.deterministicChecks))
      return rel
    }
    return null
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
    this.acquireLoopWakeLock()
    run.wakeLockActive = Boolean(this.wakeLockRelease)
    try {
      let extraEnv: Record<string, string> = {
        ...e2eTerminalEnv(this.deps.getE2EPreferences?.())
      }
      if (this.deps.getBrowserEnv) {
        const bEnv = await this.deps.getBrowserEnv(run.projectId ?? undefined).catch(() => ({}))
        extraEnv = { ...extraEnv, ...bEnv }
      }

      const useChrome = run.useChrome ?? config.useChrome
      const useGoalCommand = run.useGoalCommand ?? config.useGoalCommand
      const useMainTriage = run.useMainAgentTriage ?? config.useMainAgentTriage
      const executionEngine: LoopExecutionEngine = run.executionEngine ?? config.executionEngine ?? 'terminal'
      const requireAllHumanValues = run.continueUntilAllValuesMet ?? config.continueUntilAllValuesMet ?? true
      const gitMode = run.gitCheckpointMode ?? config.gitCheckpointMode ?? 'branch'

      // 初回開始時に安全ブランチ＆ベースラインコミット＆既存の未追跡ファイル一覧を準備（失敗してもループは止めない）
      if (gitMode !== 'off' && !run.workingBranch) {
        const prep: { startBranch?: string; startCommit?: string; workingBranch?: string } =
          await prepareGitCheckpointBranch(root, run.id, gitMode).catch(() => ({}))
        if (prep.startBranch) run.startBranch = prep.startBranch
        if (prep.startCommit) run.startCommit = prep.startCommit
        if (prep.workingBranch) run.workingBranch = prep.workingBranch
      }
      // どの状態から始めても同じ土台にそろえる: 開始時に残っている未コミットの作業（前の実行が残した新規ファイルを含む）を
      // 最初のコミットとして取り込む。以前の版で始めて再開した実行（未追跡ファイルを除外したまま）も、ここで取り込む。
      await this.refreshGuardrails(root)
      if (gitMode !== 'off' && this.guardrails.adoptUncommittedWorkAtStart && run.baselineSnapshotSha === undefined && run.rounds.every((r) => !r.implement || r.finishedAt)) {
        const adopted = await adoptPreexistingWork(root, run.id).catch(() => null)
        if (adopted) {
          run.baselineSnapshotSha = adopted.sha ?? ''
          run.baselineUntrackedFiles = adopted.leftUntracked
        }
      }
      if (!run.baselineUntrackedFiles) {
        const untracked = await listUntrackedFiles(root).catch(() => [])
        run.baselineUntrackedFiles = untracked
      }

      const isTimeBudgetExceeded = (): boolean => {
        if (!run.deadlineAt) return false
        const deadline = Date.parse(run.deadlineAt)
        return Number.isFinite(deadline) && this.now().getTime() >= deadline
      }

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

      let e2eBootstrapFindings: LoopFinding[] = []
      // 統括が足した項目と、失敗している追加の確認コマンド（どちらも残っている間は承認せず、実装へ渡す）
      let managerFindings: LoopFinding[] = []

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
        // 決定論ツール群（gitleaks / osv-scanner / semgrep / trivy / lighthouse / oxlint）および E2E 導入チェックが失敗している間は承認せず必ず修正へ渡す
        const detFindings = [
          ...findingsFromDeterministicChecks(roundObj.context.deterministicChecks ?? []),
          ...e2eBootstrapFindings,
          ...managerFindings
        ]
        if (detFindings.length > 0) {
          verdict = 'needs_changes'
          const existingIds = new Set(findings.map((f) => f.id))
          const missing = detFindings.filter((f) => !existingIds.has(f.id))
          findings = [...missing, ...findings]
          const detNote = `Deterministic checks and manager items flagged ${detFindings.length} item(s): ${detFindings.map((f) => f.id).join(', ')}.`
          summary = summary ? `${summary} / ${detNote}` : detNote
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

      // 再開（supervised からの続行、または中断ステップからの手動再開）の場合、pendingNext に従って今のラウンドの残りから動かす
      if (resuming && run.pendingNext) {
        const nextAction = run.pendingNext
        run.pendingNext = null
        const latest = run.rounds[run.rounds.length - 1]
        if (nextAction === 'triage' && latest && latest.review) {
          const lessonsText = await this.readLessons(root)
          await this.runStepWithRetry(
            () => this.runMainTriageStep(root, run, latest, latest.review!, lessonsText, extraEnv, signal, {
              useChrome,
              useGoalCommand,
              executionEngine
            }),
            signal
          )
          if (signal.aborted) return
          const decision = effectiveReviewDecision(latest)
          if (decision.verdict === 'ok') {
            if (run.securityMode === 'on-approve') {
              if (run.executionMode === 'supervised') {
                await this.pauseForApproval(root, run, 'security')
                return
              }
              const sec = await this.runStepWithRetry(
                () => this.runSecurityStep(root, run, latest, extraEnv, signal, { useGoalCommand, executionEngine }),
                signal
              )
              if (signal.aborted) return
              if (sec.verdict === 'ok') {
                latest.finishedAt = this.now().toISOString()
                await this.finishRun(root, run, 'approved', decision.summary)
                return
              }
              await this.runImplementStep(root, run, latest, 'security', sec.findings, sec.summary, extraEnv, signal, { useGoalCommand, executionEngine })
              if (signal.aborted) return
            } else {
              latest.finishedAt = this.now().toISOString()
              await this.finishRun(root, run, 'approved', decision.summary)
              return
            }
          } else {
            if (run.executionMode === 'supervised') {
              await this.pauseForApproval(root, run, 'implement')
              return
            }
            await this.runImplementStep(root, run, latest, 'review', decision.findings, decision.summary, extraEnv, signal, { useGoalCommand, executionEngine })
            if (signal.aborted) return
          }
          latest.finishedAt = this.now().toISOString()
          await this.persistMorningSummary(root, run)
          run.currentRound += 1
        } else if (nextAction === 'implement' && latest) {
          const { source, findings, summary } = combineRoundIssues(latest)
          const leftover = await readGitSnapshot(root).catch(() => null)
          const leftoverCount = leftover && leftover.diffStat !== latest.context.gitDiffStat ? (leftover.changedFiles?.length ?? 0) : 0
          await this.runImplementStep(root, run, latest, source, findings, summary, extraEnv, signal, {
            useGoalCommand,
            executionEngine,
            ...(leftoverCount > 0 ? { interruptedResume: { changedFiles: leftoverCount } } : {})
          })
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

      let consecutiveRoundErrors = 0
      let consecutiveStagnantGateSkips = 0
      const enforceGate = run.enforceDeterministicGate ?? config.enforceDeterministicGate ?? true

      while (run.currentRound <= run.maxRounds) {
        if (signal.aborted) return
        // 途中で差し込まれたステアリング指示と config.json の変更を最新化する
        await this.syncSteeringFromDisk(root, run)
        await this.syncRunConfigFromDisk(root, run)

        // 時間予算（明示設定されている場合のみ）に達していたら、進行中ラウンドを壊さずここで綺麗に完了して成果レポートを保存する
        if (run.rounds.length > 0 && isTimeBudgetExceeded()) {
          await this.finishRun(
            root,
            run,
            'time_limit',
            `Reached time budget (${run.maxDurationHours ?? config.maxDurationHours}h) after ${run.rounds.length} round(s).`
          )
          return
        }

        // 途中から開始・再開したリポジトリでも e2e 決定論テスト基盤が入っているか毎ラウンド確認・自動整備する
        e2eBootstrapFindings = []
        if (!this.deps.runner || this.deps.getE2EPreferences) {
          const e2eBoot = await ensureProjectDeterministicE2E(root, {
            e2ePrefs: this.deps.getE2EPreferences?.(),
            healthUrl: run.healthCheckUrl,
            lockValuesWithDeterministicTests: run.lockValuesWithDeterministicTests ?? config.lockValuesWithDeterministicTests
          }).catch((): DeterministicE2EBootstrapResult => ({ scaffoldedConfig: false }))
          if (e2eBoot.needsBootstrapFinding) {
            e2eBootstrapFindings = [e2eBoot.needsBootstrapFinding]
          }
          // e2e 整備後に config.verifyCommand が未指定（自動検出モード）なら、追加された .e2e/cache を即座に verifyCommand へ反映する
          const savedCfg = await this.readConfig(root).catch(() => null)
          if (!savedCfg?.verifyCommand && (run.enforceDeterministicGate ?? true)) {
            const refreshedCmd = await detectDefaultVerifyCommand(root, {
              strictCache: this.deps.getE2EPreferences?.()?.strictCacheInGate !== false
            }).catch(() => '')
            if (refreshedCmd) run.verifyCommand = refreshedCmd
          }
        }

        // 1. コンテキスト収集（スクショ・ベンチマーク・エラーログ・Ferret他フィードバック・git 差分・localhost 死活監視）
        run.status = 'collecting'
        run.updatedAt = this.now().toISOString()
        await this.writeRun(root, run)
        await this.publish()

        const [lessonsText, serverHealth] = await Promise.all([
          this.readLessons(root),
          this.ensureServerHealthy(root, run, signal)
        ])
        if (signal.aborted) return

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
          staleScreenCacheHours: this.guardrails.staleScreenCacheHours,
          deps: this.deps
        })
        if (serverHealth) context.serverHealth = serverHealth
        if (signal.aborted) return

        const roundObj: LoopRound = {
          round: run.currentRound,
          startedAt: this.now().toISOString(),
          context
        }
        run.rounds.push(roundObj)
        await this.writeRun(root, run)
        await this.publish()

        try {
          // 1.5 決定論的プレゲート（型チェック / 単体テスト / npx e2e run --strict-cache 等）
          // 途中から e2e が導入された場合も自動で検出して組み込む
          const strictCache = this.deps.getE2EPreferences?.()?.strictCacheInGate !== false
          const autoDetectedCmd = enforceGate
            ? await detectDefaultVerifyCommand(root, { strictCache }).catch(() => '')
            : ''
          const gateCmd = run.verifyCommand?.trim() || autoDetectedCmd

          // 1.35 統括が足した項目と追加の確認コマンド（設定は毎ラウンド読み直すので、実行中に足せる）
          managerFindings = findingsFromManagerItems(await this.readManagerItems(root))
          const liveChecks = ((await this.readConfig(root).catch(() => null))?.customChecks ?? []).filter((c) => c.enabled)
          if (liveChecks.length > 0) {
            const checkResults: NonNullable<LoopRound['customChecks']> = []
            for (const check of liveChecks) {
              const res = await this.executeDeterministicGate(root, check.command, signal)
              if (signal.aborted) return
              checkResults.push({ id: check.id, name: check.name, command: check.command, ok: res.ok, ...(res.outputTail ? { outputTail: res.outputTail.slice(-1500) } : {}) })
              if (!res.ok) {
                managerFindings.push({
                  id: `CHK-${check.id.toUpperCase()}`,
                  severity: 'high',
                  category: 'bug',
                  title: `Check "${check.name}" fails`,
                  detail: `The manager added this check; it must pass before the loop can be approved.${res.outputTail ? `\n\`\`\`\n${res.outputTail.slice(-1400)}\n\`\`\`` : ''}`,
                  acceptanceCriteria: `Running \`${check.command}\` exits 0.`
                })
              }
            }
            roundObj.customChecks = checkResults
          }

          // 1.4 受け入れテスト先行: まだ通っていない受け入れテストがある間は、レビューも精査も呼ばずに実装だけを回す。
          // 全部通ったら（または残りが保留・要見直しだけになったら）通常の流れに戻り、レビュー Agent が Chrome で見て次のテストを書く。
          if (run.loopMode === 'acceptance-first' && run.executionMode !== 'supervised') {
            const defaults = applyQuestionDefaults(await this.readAcceptance(root), run.currentRound, this.now().toISOString(), this.guardrails.questionDefaultAfterRounds)
            const accNow = defaults.defaulted.length > 0
              ? await this.writeAcceptanceKeepingAnswers(root, defaults.state)
              : defaults.state
            const pendingWork = selectAcceptanceWork(accNow, this.guardrails.acceptanceMaxAttempts)
            if (pendingWork.length > 0) {
              if (enforceGate && gateCmd) {
                // まだ通していないテストがあるので赤が前提。実装後と比べるための基準として記録するだけ
                roundObj.context.deterministicGate = await this.executeDeterministicGate(root, gateCmd, signal, run.healthCheckUrl)
                if (signal.aborted) return
              }
              roundObj.acceptance = { kind: 'fix' }
              const prevForRedo = run.rounds.length >= 2 ? run.rounds[run.rounds.length - 2] : undefined
              const redoGate = this.guardrails.redoAfterRollback && prevForRedo?.qualityGate?.rolledBack === true && prevForRedo.redoOfRound === undefined
                ? prevForRedo.qualityGate
                : undefined
              const carried = [...(redoGate && prevForRedo ? combineRoundIssues(prevForRedo).findings : []), ...managerFindings]
              if (redoGate && prevForRedo) roundObj.redoOfRound = prevForRedo.round
              const sum = summarizeAcceptance(accNow)
              await this.runImplementStep(
                root,
                run,
                roundObj,
                'review',
                carried,
                `Acceptance-test-first: ${sum.passing}/${sum.total} acceptance test(s) pass. Make the remaining ${pendingWork.length} pending test(s) pass; no review this round.`,
                extraEnv,
                signal,
                {
                  useGoalCommand,
                  executionEngine,
                  ...(redoGate && prevForRedo
                    ? {
                        rollbackRedo: {
                          round: prevForRedo.round,
                          reason: redoGate.reason,
                          ...(redoGate.failedPatchFile ? { failedPatchFile: redoGate.failedPatchFile } : {}),
                          ...(redoGate.gateOutputTail ? { gateOutputTail: redoGate.gateOutputTail } : {}),
                          ...(redoGate.gateInfraSuspected ? { infraHint: 'gate environment (network / missing command / rebuild)' } : {})
                        }
                      }
                    : {})
                }
              )
              if (signal.aborted) return
              roundObj.finishedAt = this.now().toISOString()
              consecutiveRoundErrors = 0
              await this.persistMorningSummary(root, run)
              run.currentRound += 1
              continue
            }
          }

          if (enforceGate && gateCmd && consecutiveStagnantGateSkips < 2) {
            const gateRes = await this.executeDeterministicGate(root, gateCmd, signal, run.healthCheckUrl)
            if (signal.aborted) return
            roundObj.context.deterministicGate = gateRes
            if (!gateRes.ok) {
              roundObj.gateSkippedReview = true
              await this.persistRoundReadme(root, run, roundObj)
              await this.writeRun(root, run)
              await this.publish()

              const gateFinding: LoopFinding = {
                id: 'GATE-1',
                severity: 'critical',
                category: 'error',
                title: `Deterministic verification gate failed: ${gateRes.command}`,
                detail: gateRes.outputTail
                  ? `Deterministic pre-gate failed (exit ${gateRes.exitCode ?? '?'}):\n${gateRes.outputTail.slice(-1400)}`
                  : `Deterministic pre-gate command \`${gateRes.command}\` failed with exit code ${gateRes.exitCode ?? '?'}.`,
                acceptanceCriteria: `Command \`${gateRes.command}\` exits with code 0.`
              }
              const preGateInfra = detectGateInfraFailure(gateRes)
              if (preGateInfra) {
                gateFinding.detail = `${gateFinding.detail}\n\nThis looks like a failure of the gate's own environment (${preGateInfra}), not of the product. Make the gate independent of the network, of missing commands and of fresh rebuilds instead of changing product behaviour.`
              }
              const gateSummary = `Deterministic verification gate failed (\`${gateRes.command}\`, exit ${gateRes.exitCode ?? '?'}). Skipped Chrome review to fix deterministically first.`

              if (run.currentRound >= run.maxRounds) {
                roundObj.finishedAt = this.now().toISOString()
                await this.finishRun(root, run, 'max_rounds', gateSummary)
                return
              }
              if (run.executionMode === 'supervised') {
                await this.pauseForApproval(root, run, 'implement')
                return
              }

              const implRes = await this.runImplementStep(
                root,
                run,
                roundObj,
                'review',
                [gateFinding],
                gateSummary,
                extraEnv,
                signal,
                { useGoalCommand, executionEngine }
              )
              if (signal.aborted) return
              const touchedCount = new Set([...implRes.filesChanged, ...(implRes.gitChangedFiles ?? [])]).size
              consecutiveStagnantGateSkips = touchedCount > 0 ? 0 : consecutiveStagnantGateSkips + 1
              roundObj.finishedAt = this.now().toISOString()
              consecutiveRoundErrors = 0
              await this.persistMorningSummary(root, run)
              run.currentRound += 1
              continue
            }
            consecutiveStagnantGateSkips = 0
            await this.writeRun(root, run)
            await this.publish()
          }

          // 1.6 ネイティブ決定論ツール群（セキュリティ・性能・品質: gitleaks / osv-scanner / semgrep / trivy / lighthouse / oxlint・biome）
          const detToolsCfg = run.deterministicTools ?? config.deterministicTools ?? DEFAULT_DETERMINISTIC_TOOLS
          const detChecks = await this.executeDeterministicToolSuite({
            root,
            config: detToolsCfg,
            liveUrl: serverHealth?.ok ? serverHealth.url : undefined,
            signal
          })
          if (signal.aborted) return
          if (detChecks.length > 0) {
            roundObj.context.deterministicChecks = detChecks
            const detReportRel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}/deterministic-checks.md`
            await this.writeContainedMarkdown(root, detReportRel, formatDeterministicChecksMarkdown(roundObj.round, detChecks))
            roundObj.context.deterministicChecksFile = detReportRel
            const detFindings = findingsFromDeterministicChecks(detChecks)
            const hasCriticalDet = detFindings.some((f) => f.severity === 'critical')
            if (hasCriticalDet && consecutiveStagnantGateSkips < 2) {
              roundObj.gateSkippedReview = true
              await this.persistRoundReadme(root, run, roundObj)
              await this.writeRun(root, run)
              await this.publish()

              const detSummary = `Critical deterministic tool check failed (${detFindings.filter((f) => f.severity === 'critical').map((f) => f.title).join(', ')}). Skipped Chrome review to fix deterministically first.`
              if (run.currentRound >= run.maxRounds) {
                roundObj.finishedAt = this.now().toISOString()
                await this.finishRun(root, run, 'max_rounds', detSummary)
                return
              }
              if (run.executionMode === 'supervised') {
                await this.pauseForApproval(root, run, 'implement')
                return
              }
              const implRes = await this.runImplementStep(
                root,
                run,
                roundObj,
                'security',
                detFindings,
                detSummary,
                extraEnv,
                signal,
                { useGoalCommand, executionEngine }
              )
              if (signal.aborted) return
              const touchedCount = new Set([...implRes.filesChanged, ...(implRes.gitChangedFiles ?? [])]).size
              consecutiveStagnantGateSkips = touchedCount > 0 ? 0 : consecutiveStagnantGateSkips + 1
              roundObj.finishedAt = this.now().toISOString()
              consecutiveRoundErrors = 0
              await this.persistMorningSummary(root, run)
              run.currentRound += 1
              continue
            }
            await this.writeRun(root, run)
            await this.publish()
          }

          // 2-A. 並列モード（1. レビュー + 3. セキュリティを同時実行 → メイン精査 → まとめて 2. 実装で修正）
          if (run.securityMode === 'parallel') {
            run.status = 'reviewing_and_security'
            run.updatedAt = this.now().toISOString()
            await this.writeRun(root, run)
            await this.publish()

            const [review, sec] = await Promise.all([
              this.runStepWithRetry(
                () => this.runReviewStep(root, run, roundObj, lessonsText, extraEnv, signal, {
                  useChrome,
                  useGoalCommand,
                  executionEngine,
                  manageStatus: false
                }),
                signal
              ),
              this.runStepWithRetry(
                () => this.runSecurityStep(root, run, roundObj, extraEnv, signal, {
                  useGoalCommand,
                  executionEngine,
                  manageStatus: false
                }),
                signal
              )
            ])
            if (signal.aborted) return

            if (useMainTriage) {
              await this.runStepWithRetry(
                () => this.runMainTriageStep(root, run, roundObj, review, lessonsText, extraEnv, signal, {
                  useChrome,
                  useGoalCommand,
                  executionEngine
                }),
                signal
              )
              if (signal.aborted) return
            }

            const decision = await this.holdApprovalForPendingAcceptance(root, run, effectiveReviewDecision(roundObj))
            if (decision.verdict === 'ok' && sec.verdict === 'ok') {
              roundObj.qualityGate = evaluateRoundQualityGate({
                baselineGate: roundObj.context.deterministicGate,
                reviewApprovedNoChanges: true
              })
              await this.persistRoundKnowledge(root, run, roundObj)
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
            consecutiveRoundErrors = 0
            await this.persistMorningSummary(root, run)
            run.currentRound += 1
            continue
          }

          // 2-B. 通常モード（E2E・決定論テストで修正判定を行い、Claude Chrome は必要な節目で「人の代わりの違和感チェック」として実行）
          const cadence = run.chromeReviewCadence ?? config.chromeReviewCadence ?? 'smart'
          const prevRound = run.rounds.length >= 2 ? run.rounds[run.rounds.length - 2] : undefined
          // 2-A'. 直前のラウンドがロールバックされた場合: リポジトリは前ラウンド開始時点に戻っているので、
          // レビューと精査をやり直さず、同じ指摘を退避パッチから再開させる（連続では行わない）。
          // ここを通常経路に流すと「前ラウンドは成功した」前提の残タスクを誤って起票し、同じ作業を一から繰り返す。
          const prevRolledBack = prevRound?.qualityGate?.rolledBack === true
          if (this.guardrails.redoAfterRollback && prevRolledBack && prevRound && prevRound.redoOfRound === undefined && run.executionMode !== 'supervised' && run.currentRound < run.maxRounds) {
            const prevIssues = combineRoundIssues(prevRound)
            if (prevIssues.findings.length > 0) {
              roundObj.redoOfRound = prevRound.round
              const prevGate = prevRound.qualityGate!
              await this.runImplementStep(
                root,
                run,
                roundObj,
                prevIssues.source,
                prevIssues.findings,
                `[Redo of Round ${prevRound.round} — rolled back, nothing landed] ${prevIssues.summary}`,
                extraEnv,
                signal,
                {
                  useGoalCommand,
                  executionEngine,
                  rollbackRedo: {
                    round: prevRound.round,
                    reason: prevGate.reason,
                    ...(prevGate.failedPatchFile ? { failedPatchFile: prevGate.failedPatchFile } : {}),
                    ...(prevGate.gateOutputTail ? { gateOutputTail: prevGate.gateOutputTail } : {}),
                    ...(prevGate.gateInfraSuspected ? { infraHint: 'gate environment (network / missing command / rebuild)' } : {})
                  }
                }
              )
              if (signal.aborted) return
              roundObj.finishedAt = this.now().toISOString()
              consecutiveRoundErrors = 0
              await this.persistMorningSummary(root, run)
              run.currentRound += 1
              continue
            }
          }

          const prevHasRemainingQueue = !prevRolledBack && Boolean(
            (prevRound?.implement?.deferredFindingsCount ?? 0) > 0
            || (prevRound?.implement?.remainingItems?.length ?? 0) > 0
          )
          // Chrome を省いてよいのは「直前の本物のレビューが全部を見終えていて、残りは既知の指摘の消化だけ」のときに限る。
          // 受け入れテスト先行では、実装だけのラウンドは 1.4 で先に分岐済みなので、ここへ来たラウンドは必ず Chrome で見る
          // （省くと、同期直後の画面を誰も見ないまま進み、次の受け入れテストも書かれない）。
          const lastRealReview = [...run.rounds.slice(0, -1)].reverse().find((r) => r.review && !r.e2eSkippedChrome)?.review
          const reviewLeftBlindSpots = this.guardrails.chromeSkipRequiresFullCoverage && Boolean(
            (lastRealReview?.uncheckedItems?.length ?? 0) > 0
            || (lastRealReview?.coverage?.unvisited.length ?? 0) > 0
          )
          const skipChromeThisRound = useMainTriage && run.loopMode !== 'acceptance-first' && !reviewLeftBlindSpots && (
            cadence === 'final-only'
            || (cadence === 'smart' && run.currentRound > 1 && prevHasRemainingQueue)
          )

          let review: LoopStepResult
          if (skipChromeThisRound) {
            roundObj.e2eSkippedChrome = true
            const nowIso = this.now().toISOString()
            const carryFindings: LoopFinding[] = (prevRound?.implement?.remainingItems ?? []).map((text, idx) => ({
              id: `REM-${idx + 1}`,
              severity: 'high' as const,
              category: 'value' as const,
              title: text.slice(0, 140),
              detail: `Remaining from Round ${prevRound!.round}: ${text}`
            }))
            const gateNote = roundObj.context.deterministicGate
              ? `Deterministic E2E/verification gate PASSED (${roundObj.context.deterministicGate.command}).`
              : 'Deterministic checks verified.'
            review = {
              role: 'reviewer',
              agent: run.roles.reviewer.agent,
              model: run.roles.reviewer.model,
              verdict: carryFindings.length > 0 ? 'needs_changes' : 'ok',
              summary: `${gateNote} Skipped Chrome review to verify via E2E and advance remaining implementation batch without delay.`,
              findings: carryFindings,
              lessons: [],
              startedAt: nowIso,
              finishedAt: nowIso,
              durationMs: 0,
              exitCode: 0
            }
            roundObj.review = review
          } else {
            review = await this.runStepWithRetry(
              () => this.runReviewStep(root, run, roundObj, lessonsText, extraEnv, signal, {
                useChrome,
                useGoalCommand,
                executionEngine
              }),
              signal
            )
            if (signal.aborted) return
          }

          if (useMainTriage) {
            await this.runStepWithRetry(
              () => this.runMainTriageStep(root, run, roundObj, review, lessonsText, extraEnv, signal, {
                useChrome,
                useGoalCommand,
                executionEngine
              }),
              signal
            )
            if (signal.aborted) return
          }

          let decision = await this.holdApprovalForPendingAcceptance(root, run, effectiveReviewDecision(roundObj))
          // Chrome を省略したラウンドで E2E＋Main 判定がすべて OK になった場合、承認直前に1回だけ Chrome で「人の代わりの違和感チェック」を通す
          if (decision.verdict === 'ok' && roundObj.e2eSkippedChrome && useChrome) {
            roundObj.e2eSkippedChrome = false
            review = await this.runStepWithRetry(
              () => this.runReviewStep(root, run, roundObj, lessonsText, extraEnv, signal, {
                useChrome,
                useGoalCommand,
                executionEngine
              }),
              signal
            )
            if (signal.aborted) return
            if (useMainTriage) {
              await this.runStepWithRetry(
                () => this.runMainTriageStep(root, run, roundObj, review, lessonsText, extraEnv, signal, {
                  useChrome,
                  useGoalCommand,
                  executionEngine
                }),
                signal
              )
              if (signal.aborted) return
            }
            decision = await this.holdApprovalForPendingAcceptance(root, run, effectiveReviewDecision(roundObj))
          }
          if (decision.verdict === 'ok') {
            // レビュー＋メイン価値検証 OK → セキュリティチェックへ（on-approve または every-round）
            if (run.securityMode !== 'off') {
              if (run.executionMode === 'supervised') {
                await this.pauseForApproval(root, run, 'security')
                return
              }
              const sec = await this.runStepWithRetry(
                () => this.runSecurityStep(root, run, roundObj, extraEnv, signal, { useGoalCommand, executionEngine }),
                signal
              )
              if (signal.aborted) return
              if (sec.verdict === 'ok') {
                roundObj.qualityGate = evaluateRoundQualityGate({
                  baselineGate: roundObj.context.deterministicGate,
                  reviewApprovedNoChanges: true
                })
                await this.persistRoundKnowledge(root, run, roundObj)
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
              consecutiveRoundErrors = 0
              await this.persistMorningSummary(root, run)
              run.currentRound += 1
              continue
            }

            roundObj.qualityGate = evaluateRoundQualityGate({
              baselineGate: roundObj.context.deterministicGate,
              reviewApprovedNoChanges: true
            })
            await this.persistRoundKnowledge(root, run, roundObj)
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
            const sec = await this.runStepWithRetry(
              () => this.runSecurityStep(root, run, roundObj, extraEnv, signal, { useGoalCommand, executionEngine }),
              signal
            )
            if (signal.aborted) return
            if (sec.verdict === 'needs_changes') {
              await this.runImplementStep(root, run, roundObj, 'security', sec.findings, sec.summary, extraEnv, signal, { useGoalCommand, executionEngine })
              if (signal.aborted) return
            }
          }

          roundObj.finishedAt = this.now().toISOString()
          consecutiveRoundErrors = 0
          await this.persistMorningSummary(root, run)
          run.currentRound += 1
        } catch (roundErr) {
          if (signal.aborted) throw roundErr
          // クォータ枯渇時はリトライや次ラウンド継続をせず、その場でクリーン停止する
          if (roundErr instanceof QuotaExhaustedError) {
            roundObj.error = roundErr.message
            roundObj.finishedAt = this.now().toISOString()
            run.error = roundErr.message
            await this.persistRoundReadme(root, run, roundObj).catch(() => undefined)
            await this.finishRun(root, run, 'quota_exhausted', roundErr.message)
            return
          }
          // ネットワーク切断時はオフラインのまま次ラウンドを空回しせず、現在のステップを保持したまま stopped で止める（手動再開で途中から続行可）
          if (roundErr instanceof NetworkInterruptedError) {
            roundObj.error = roundErr.message
            run.error = roundErr.message
            await this.persistRoundReadme(root, run, roundObj).catch(() => undefined)
            await this.finishRun(root, run, 'stopped', roundErr.message)
            return
          }
          const msg = roundErr instanceof Error ? roundErr.message : String(roundErr)
          roundObj.error = msg
          roundObj.finishedAt = this.now().toISOString()
          consecutiveRoundErrors += 1
          await this.persistMorningSummary(root, run).catch(() => undefined)
          await this.writeRun(root, run).catch(() => undefined)
          await this.publish().catch(() => undefined)
          // 1〜2回の突発エラーでは夜間長時間実行を止めず、次ラウンドで自動回復を試みる
          if (consecutiveRoundErrors >= 3 || run.currentRound >= run.maxRounds) {
            throw roundErr
          }
          await this.delayWithAbort(this.deps.retryDelayMs ?? 5000, signal)
          run.currentRound += 1
        }
      }

      await this.finishRun(root, run, 'max_rounds', `Reached max rounds (${run.maxRounds}).`)
    } catch (err) {
      if (signal.aborted) {
        if (isLoopRunning(run.status)) {
          run.status = 'stopped'
          run.wakeLockActive = false
          if (this.shuttingDown && !run.error) {
            run.error = 'Interrupted (Ferret closed) — click Resume to continue from where it stopped.'
          }
          run.finishedAt = this.now().toISOString()
          run.updatedAt = run.finishedAt
          await this.persistMorningSummary(root, run).catch(() => undefined)
          await this.writeRun(root, run).catch(() => undefined)
        }
      } else if (err instanceof QuotaExhaustedError) {
        run.error = err.message
        await this.finishRun(root, run, 'quota_exhausted', err.message).catch(() => undefined)
        return
      } else if (err instanceof NetworkInterruptedError) {
        run.error = err.message
        await this.finishRun(root, run, 'stopped', err.message).catch(() => undefined)
        return
      } else {
        run.status = 'error'
        run.wakeLockActive = false
        run.error = err instanceof Error ? err.message : String(err)
        run.finishedAt = this.now().toISOString()
        run.updatedAt = run.finishedAt
        await this.persistMorningSummary(root, run).catch(() => undefined)
        await this.writeRun(root, run).catch(() => undefined)
        await this.persistLessons(root, run).catch(() => undefined)
      }
      await this.publish().catch(() => undefined)
    } finally {
      this.releaseLoopWakeLock()
      run.wakeLockActive = false
      if (this.active?.runId === run.id) {
        this.active = null
      }
      this.clearLiveLogs()
    }
  }

  /**
   * 受け入れテスト先行: レビューが「OK」でも、まだ通っていない受け入れテストが残っている間は承認にしない
   * （このラウンドでレビュー Agent が新しく書いたテストも含む）。
   */
  private async holdApprovalForPendingAcceptance<T extends { verdict: LoopStepResult['verdict']; summary: string }>(
    root: string,
    run: LoopRun,
    decision: T
  ): Promise<T> {
    if (run.loopMode !== 'acceptance-first' || decision.verdict !== 'ok') return decision
    const pending = selectAcceptanceWork(await this.readAcceptance(root), this.guardrails.acceptanceMaxAttempts)
    if (pending.length === 0) return decision
    return {
      ...decision,
      verdict: 'needs_changes',
      summary: `${decision.summary} [Acceptance-test-first: ${pending.length} acceptance test(s) still to pass — not approved yet.]`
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
    // 統括がループの外にいるときは、価値要件の達成の判定もレビューが行う。統括が足した項目もここで確かめさせる
    const reviewerJudgesValues = !(run.useMainAgentTriage ?? false)
    this.reviewerManagerBlock = formatReviewerManagerBlock({
      items: await this.readManagerItems(root),
      ...(reviewerJudgesValues && run.valueRequirements?.length ? { valueRequirements: run.valueRequirements } : {})
    })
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

    const prevRounds = run.rounds.slice(0, -1)
    const prevImpl = [...prevRounds].reverse().find((r) => r.implement)?.implement
    const knowledge = await this.readKnowledge(root)
    const acceptanceMode = run.loopMode === 'acceptance-first'
    const acceptanceBefore = acceptanceMode ? await this.readAcceptance(root) : null
    const screensDirRel = `${roundRel}/screens`
    const guard = await this.refreshGuardrails(root)
    const coverageBefore = opts?.useChrome && guard.fullScreenCoverage ? await this.readScreens(root) : null
    const prompt = buildReviewerPrompt({
      ...(coverageBefore ? { coverage: { inventory: coverageBefore, runId: run.id, screensDir: screensDirRel, fullPageScreenshots: guard.fullPageScreenshots } } : {}),
      ...(acceptanceBefore
        ? {
            acceptance: {
              state: acceptanceBefore,
              maxNewTests: this.guardrails.acceptanceTestsPerRound,
              ...(run.verifyCommand?.trim() ? { verifyCommand: run.verifyCommand.trim() } : {})
            }
          }
        : {}),
      projectName: run.projectName,
      goal: run.goal,
      round: roundObj.round,
      maxRounds: run.maxRounds,
      context: roundObj.context,
      previousRounds: prevRounds,
      steeringNotes: run.steeringNotes,
      lessons,
      knowledge,
      useChrome: !!opts?.useChrome,
      systemValueStatement: run.systemValueStatement,
      valueRequirements: run.valueRequirements,
      reviewReportFile,
      screensDir: `${roundRel}/screens`,
      requireFindingScreenshots: run.requireFindingScreenshots ?? true,
      efficiencyStrategy: run.efficiencyStrategy,
      resultFile,
      ...(prevImpl?.commitSha ? { lastImplementCommitSha: prevImpl.commitSha } : {}),
      ...(prevImpl?.postCommandResult ? { lastPostCommandResult: prevImpl.postCommandResult } : {})
    })

    await this.writeStepPrompt(root, promptFile, prompt)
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

    if (execRes.aborted) throw new Error('Aborted')

    const existingReport = await this.readContainedOptional(root, reviewReportFile)
    const effectiveOutput = execRes.output.trim() || existingReport.trim()
    const logFile = await this.writeStepLog(root, run.id, roundObj.round, 'reviewer', effectiveOutput, execRes.stderr)
    const quotaHit = execRes.quotaExhausted
      ? (execRes.quotaMessage || detectQuotaExhausted(effectiveOutput) || detectQuotaExhausted(execRes.stderr) || 'Quota limit reached')
      : null
    if (quotaHit) {
      throw new QuotaExhaustedError('reviewer', roleCfg.agent, roleCfg.model, quotaHit)
    }
    if (execRes.timedOut && !effectiveOutput) {
      throw new Error('Reviewer agent timed out with no output.')
    }

    const parsed = parseStepVerdict(effectiveOutput, 'reviewer')
    if (parsed.parseFallback) {
      const detected = detectQuotaExhausted(execRes.stderr) || detectQuotaExhausted(effectiveOutput)
      if (detected) {
        throw new QuotaExhaustedError('reviewer', roleCfg.agent, roleCfg.model, detected)
      }
      const netErr = execRes.networkError || detectNetworkError(execRes.stderr) || detectNetworkError(effectiveOutput)
      if (netErr) {
        throw new NetworkInterruptedError('reviewer', roleCfg.agent, roleCfg.model, netErr)
      }
    }

    if (!parsed.parseFallback) {
      if (reviewerJudgesValues && run.valueRequirements?.length && parsed.valueChecks?.length) {
        run.valueRequirements = applyValueChecks(run.valueRequirements, parsed.valueChecks, roundObj.round)
      }
      const itemChecks = parseManagerItemChecks(effectiveOutput)
      if (itemChecks.length > 0) {
        await this.writeManagerItems(root, applyManagerItemChecks(await this.readManagerItems(root), itemChecks))
      }
    }

    // 全画面の確認: 申告ではなく、スクショのある画面だけを「見た」と数えて一覧と照合する。
    // 見残しがあれば、同じラウンドの中でその画面だけを見に戻らせる（一部の画面だけ見て終わらせない）。
    let coverageSummary: ReturnType<typeof summarizeCoverage> | undefined
    let coverageContinued = false
    if (coverageBefore && !parsed.parseFallback && (parsed.screens.length > 0 || coverageBefore.screens.length > 0)) {
      const applyReport = async (inv: LoopScreenInventory, reported: readonly ReportedScreen[]) => {
        const proven = new Set<string>()
        for (const r of reported) {
          if (r.visited && r.screenshot && await this.screenshotExists(root, screensDirRel, r.screenshot)) proven.add(r.screenshot)
        }
        return mergeReportedScreens(inv, reported, { runId: run.id, round: roundObj.round, now: this.now().toISOString(), provenScreenshots: proven })
      }
      let merged = await applyReport(await this.readScreens(root), parsed.screens)
      let inventory = merged.inventory
      let unproven = merged.unproven
      await this.writeScreens(root, inventory)
      coverageSummary = summarizeCoverage(inventory, run.id, { unproven })
      for (let i = 0; i < Math.min(guard.coverageRevisits, COVERAGE_LIMITS.maxContinuationsPerRound * 3); i++) {
        if (coverageSummary.unvisited.length === 0 || execRes.timedOut || signal.aborted) break
        coverageContinued = true
        const missing = new Set(coverageSummary.unvisited)
        const contPromptFile = `${roundRel}/reviewer-coverage-prompt.md`
        const contResultFile = `${roundRel}/reviewer-coverage-result.json`
        const contPrompt = buildCoverageContinuationPrompt({
          projectName: run.projectName,
          round: roundObj.round,
          screens: inventory.screens.filter((sc) => missing.has(sc.id)),
          unproven,
          screensDir: screensDirRel,
          resultFile: contResultFile,
          fullPageScreenshots: guard.fullPageScreenshots
        })
        await this.writeStepPrompt(root, contPromptFile, contPrompt)
        this.startLiveLog(run.id, roundObj.round, 'reviewer', roleCfg.agent, roleCfg.model, this.now().toISOString(), {
          promptFile: contPromptFile,
          resultFile: contResultFile,
          engine: opts?.executionEngine
        })
        const contRes = await this.runner({
          agent: roleCfg.agent,
          role: 'reviewer',
          model: roleCfg.model,
          extraArgs: roleCfg.extraArgs,
          prompt: contPrompt,
          cwd: root,
          agentsPrefs: this.deps.getAgentPrefs(),
          extraEnv,
          useChrome: !!opts?.useChrome,
          useGoalCommand: !!opts?.useGoalCommand,
          executionEngine: opts?.executionEngine,
          promptFile: contPromptFile,
          resultFile: contResultFile,
          signal,
          onChunk: (chunk) => this.appendLiveLog('reviewer', chunk),
          onPtyReady: (ptyId) => this.setLiveLogPty('reviewer', ptyId),
          registerControls: (ctrl) => this.stepControls.set('reviewer', ctrl)
        })
        this.stepControls.delete('reviewer')
        this.clearLiveLogs('reviewer')
        if (contRes.aborted) throw new Error('Aborted')
        const contParsed = parseStepVerdict(contRes.output, 'reviewer')
        if (contParsed.parseFallback) break
        merged = await applyReport(inventory, contParsed.screens)
        inventory = merged.inventory
        unproven = merged.unproven
        await this.writeScreens(root, inventory)
        coverageSummary = summarizeCoverage(inventory, run.id, { unproven })
        // 見に戻って見つけた指摘・死角を、このラウンドのレビュー結果へ足す
        const usedIds = new Set(parsed.findings.map((f) => f.id))
        for (const f of contParsed.findings) {
          const id = usedIds.has(f.id) ? `COV-${f.id}` : f.id
          usedIds.add(id)
          parsed.findings.push({ ...f, id })
        }
        for (const u of contParsed.uncheckedItems) if (!parsed.uncheckedItems.includes(u)) parsed.uncheckedItems.push(u)
        if (contParsed.verdict === 'needs_changes') parsed.verdict = 'needs_changes'
      }
      // それでも見ていない画面は、死角として次のラウンドと精査へ必ず引き継ぐ（見ていないものを OK にしない）
      for (const id of coverageSummary.unvisited.slice(0, 12)) {
        const note = `Screen ${id} — not reviewed this round even after Ferret sent the reviewer back — make it reachable in the local app (seed data, account, route) or remove it if it is dead`
        if (parsed.uncheckedItems.length < 30) parsed.uncheckedItems.push(note)
      }
      if (coverageSummary.unvisited.length > 0 && parsed.verdict === 'ok') {
        parsed.verdict = 'needs_changes'
        parsed.summary = `${parsed.summary} [Not approved: ${coverageSummary.unvisited.length} screen(s) were not reviewed.]`
      }
    }
    // 指摘に紐づくスクショパスを正規化し、Chrome レビューで screens/ に保存された全画像も取り込む
    const enrichedFindings = enrichFindingsWithRoundScreenshots(parsed.findings, roundRel)
    const discoveredShots = await collectSavedRoundScreenshots(
      root,
      roundRel,
      roundObj.context.appShots,
      roundObj.context.benchmarkShots
    )
    roundObj.context.appShots = discoveredShots.appShots
    roundObj.context.benchmarkShots = discoveredShots.benchmarkShots

    // 受け入れテスト先行: レビュー Agent が書いたテスト・確認事項を取り込み、写しを取り、いまの合否を1回確かめる
    if (acceptanceMode && !parsed.parseFallback) {
      const authored = parsed.acceptance
      const writtenTests: typeof authored.tests = []
      for (const t of authored.tests) {
        if (await this.snapshotAcceptanceFile(root, t.file)) writtenTests.push(t)
      }
      if (writtenTests.length > 0 || authored.questions.length > 0 || authored.retire.length > 0) {
        let nextState = mergeAuthoredAcceptance(
          await this.readAcceptance(root),
          { ...authored, tests: writtenTests },
          { round: roundObj.round, runId: run.id, now: this.now().toISOString() }
        )
        const authoredIds = new Set(writtenTests.map((t) => t.id))
        const toCheck = nextState.tests.filter((t) => authoredIds.has(t.id) && t.status === 'pending')
        if (toCheck.length > 0 && !signal.aborted) {
          const results = await this.runAcceptanceTests(root, toCheck, signal, roundObj.context.serverHealth?.url ?? run.healthCheckUrl)
          if (signal.aborted) throw new Error('Aborted')
          nextState = recordAcceptanceResults(nextState, results, { countAttempt: false, now: this.now().toISOString() })
        }
        await this.writeAcceptanceKeepingAnswers(root, nextState)
        // ラウンド開始時のゲート結果は、テストを書く前のもの。これから通すテストが増えた分だけ赤になるのが正しいので、
        // 基準を取り直す（取り直さないと、実装後に「緑から退行した」と誤って判定し、正しい実装をロールバックしてしまう）
        const baselineCmd = roundObj.context.deterministicGate?.command
        if (baselineCmd && nextState.tests.some((t) => authoredIds.has(t.id) && t.status !== 'passing') && !signal.aborted) {
          roundObj.context.deterministicGate = await this.executeDeterministicGate(root, baselineCmd, signal, run.healthCheckUrl)
          if (signal.aborted) throw new Error('Aborted')
        }
        roundObj.acceptance = {
          kind: 'author',
          ...(writtenTests.length > 0 ? { authored: writtenTests.map((t) => t.id) } : {}),
          ...(authored.questions.length > 0 ? { questions: authored.questions.map((q) => q.id) } : {})
        }
      }
    }

    const summaryText = execRes.timedOut
      ? `[Partial / time limit reached] ${parsed.summary}`
      : parsed.summary
    const ensuredReport = await this.ensureMarkdownReport(root, reviewReportFile, () =>
      this.formatFallbackReviewMarkdown(roundObj.round, roleCfg.agent, roleCfg.model, summaryText, enrichedFindings, parsed.valueProofScore, `${roundRel}/`)
    )
    const step: LoopStepResult = {
      role: 'reviewer',
      agent: roleCfg.agent,
      model: roleCfg.model,
      verdict: parsed.verdict,
      ...(parsed.valueProofScore !== undefined ? { valueProofScore: parsed.valueProofScore } : {}),
      summary: summaryText,
      findings: enrichedFindings,
      lessons: parsed.lessons,
      ...(parsed.checkedItems.length > 0 ? { checkedItems: parsed.checkedItems } : {}),
      ...(parsed.uncheckedItems.length > 0 ? { uncheckedItems: parsed.uncheckedItems } : {}),
      ...(parsed.understandings.length > 0 ? { understandings: parsed.understandings } : {}),
      ...(coverageSummary ? { coverage: coverageSummary } : {}),
      ...(coverageContinued ? { coverageContinued: true } : {}),
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      promptFile,
      resultFile,
      ...(logFile ? { logFile } : {}),
      ...(ensuredReport ? { reportFile: ensuredReport } : {}),
      ...(execRes.timedOut ? { timedOut: true } : {}),
      ...(parsed.parseFallback ? { parseFallback: true } : {})
    }
    roundObj.review = step
    run.updatedAt = step.finishedAt
    await this.persistRoundReadme(root, run, roundObj)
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

    const knowledge = await this.readKnowledge(root)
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
      knowledge,
      systemValueStatement: run.systemValueStatement,
      valueRequirements: run.valueRequirements,
      maxFindingsPerRound: run.maxFindingsPerRound ?? AGENT_LOOP_LIMITS.defaultFindingsPerRound,
      lockValuesWithDeterministicTests: run.lockValuesWithDeterministicTests ?? true,
      efficiencyStrategy: run.efficiencyStrategy
    })

    await this.writeStepPrompt(root, promptFile, prompt)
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

    if (execRes.aborted) throw new Error('Aborted')

    const existingTriage = await this.readContainedOptional(root, triageReportFile)
    const effectiveOutput = execRes.output.trim() || existingTriage.trim()
    const logFile = await this.writeStepLog(root, run.id, roundObj.round, 'main', effectiveOutput, execRes.stderr)
    const quotaHit = execRes.quotaExhausted
      ? (execRes.quotaMessage || detectQuotaExhausted(effectiveOutput) || detectQuotaExhausted(execRes.stderr) || 'Quota limit reached')
      : null
    if (quotaHit) {
      throw new QuotaExhaustedError('main', roleCfg.agent, roleCfg.model, quotaHit)
    }
    const parsed = parseMainTriage(effectiveOutput, review.findings, run.valueRequirements ?? [])
    if (parsed.parseFallback) {
      const detected = detectQuotaExhausted(execRes.stderr) || detectQuotaExhausted(effectiveOutput)
      if (detected) {
        throw new QuotaExhaustedError('main', roleCfg.agent, roleCfg.model, detected)
      }
      const netErr = execRes.networkError || detectNetworkError(execRes.stderr) || detectNetworkError(effectiveOutput)
      if (netErr) {
        throw new NetworkInterruptedError('main', roleCfg.agent, roleCfg.model, netErr)
      }
    }
    // Main Agent 精査で screenshot / screenUrl が省略されても元のレビュー指摘から引き継ぐ
    const reviewFindingsById = new Map(review.findings.map((f) => [f.id, f]))
    const enrichedAccepted = enrichFindingsWithRoundScreenshots(parsed.acceptedFindings, roundRel, reviewFindingsById)
    if (run.valueRequirements?.length && parsed.valueChecks.length > 0) {
      run.valueRequirements = applyValueChecks(run.valueRequirements, parsed.valueChecks, roundObj.round)
    }
    const summaryText = execRes.timedOut
      ? `[Partial / time limit reached] ${parsed.summary}`
      : parsed.summary
    const ensuredTriage = await this.ensureMarkdownReport(root, triageReportFile, () =>
      this.formatFallbackTriageMarkdown(roundObj.round, roleCfg.agent, roleCfg.model, { ...parsed, acceptedFindings: enrichedAccepted, summary: summaryText })
    )
    const triage: LoopTriageResult = {
      agent: roleCfg.agent,
      model: roleCfg.model,
      verdict: parsed.verdict,
      allHumanValuesSatisfied: parsed.allHumanValuesSatisfied,
      summary: summaryText,
      acceptedFindings: enrichedAccepted,
      dismissedFindings: parsed.dismissedFindings,
      valueChecks: parsed.valueChecks,
      lessons: parsed.lessons,
      ...(parsed.understandings.length > 0 ? { understandings: parsed.understandings } : {}),
      ...(parsed.benchmarkTourNextRound !== undefined ? { benchmarkTourNextRound: parsed.benchmarkTourNextRound } : {}),
      ...(ensuredTriage ? { triageReportFile: ensuredTriage } : {}),
      promptFile,
      resultFile,
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      ...(logFile ? { logFile } : {}),
      ...(execRes.timedOut ? { timedOut: true } : {}),
      ...(parsed.parseFallback ? { parseFallback: true } : {})
    }
    roundObj.triage = triage
    run.updatedAt = triage.finishedAt
    await this.persistRoundReadme(root, run, roundObj)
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
    opts?: {
      useGoalCommand?: boolean
      executionEngine?: LoopExecutionEngine
      rollbackRedo?: { round: number; reason: string; failedPatchFile?: string; gateOutputTail?: string; infraHint?: string | null }
      interruptedResume?: { changedFiles: number }
    }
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

    const maxPerRound = run.maxFindingsPerRound ?? AGENT_LOOP_LIMITS.defaultFindingsPerRound
    // 受け入れテスト先行: これから通すテストを先に枠へ入れ、残った枠だけを通常の指摘に使う
    const accState = run.loopMode === 'acceptance-first' && source !== 'security' ? await this.readAcceptance(root) : null
    const accMaxAttempts = this.guardrails.acceptanceMaxAttempts
    const accWork = accState ? selectAcceptanceWork(accState, accMaxAttempts).slice(0, Math.max(1, maxPerRound)) : []
    const accFindings = findingsFromAcceptanceTests(accWork)
    const otherSlots = Math.max(0, maxPerRound - accWork.length)
    const batch = accWork.length > 0 && otherSlots === 0
      ? { selected: [] as LoopFinding[], deferred: [...findings] }
      : selectPrioritizedFindingsBatch(findings, accWork.length > 0 ? otherSlots : maxPerRound)
    const focusedFindings = [...accFindings, ...batch.selected]
    const deferredFindingsCount = batch.deferred.length

    const [lessons, knowledge] = await Promise.all([
      this.readLessons(root),
      this.readKnowledge(root)
    ])
    const promptInput: Parameters<typeof buildImplementerPrompt>[0] = {
      projectName: run.projectName,
      goal: run.goal,
      round: roundObj.round,
      maxRounds: run.maxRounds,
      source,
      findings: focusedFindings,
      reviewSummary,
      context: roundObj.context,
      steeringNotes: run.steeringNotes,
      lessons,
      knowledge,
      systemValueStatement: run.systemValueStatement,
      valueRequirements: run.valueRequirements,
      reviewReportFile: roundObj.review?.reportFile,
      triageReportFile: roundObj.triage?.triageReportFile,
      dismissedFindings: roundObj.triage?.dismissedFindings,
      deferredFindingsCount,
      verifyCommand: run.verifyCommand,
      postImplementCommand: run.postImplementCommand,
      lockValuesWithDeterministicTests: run.lockValuesWithDeterministicTests ?? true,
      efficiencyStrategy: run.efficiencyStrategy,
      resultFile,
      ...(accState && accWork.length > 0 ? { acceptance: { state: accState, work: accWork } } : {}),
      ...(escalated && stagnation.reason
        ? {
            escalation: {
              previousAgent: run.roles.implementer.agent,
              previousModel: run.roles.implementer.model,
              reason: stagnation.reason
            }
          }
        : {})
    }
    const prompt = buildImplementerPrompt({
      ...promptInput,
      ...(opts?.rollbackRedo ? { rollbackRedo: opts.rollbackRedo } : {}),
      ...(opts?.interruptedResume ? { interruptedResume: opts.interruptedResume } : {})
    })

    await this.writeStepPrompt(root, promptFile, prompt)
    const delegatedFindings = focusedFindings.map((f) => ({
      id: f.id,
      severity: f.severity,
      title: f.title,
      ...(f.file ? { file: f.file } : {})
    }))

    const startedAt = this.now().toISOString()
    this.startLiveLog(run.id, roundObj.round, 'implementer', roleCfg.agent, roleCfg.model, startedAt, {
      promptFile,
      resultFile,
      engine: opts?.executionEngine
    })
    const runImplementer = (stepPrompt: string, stepPromptFile: string, stepResultFile: string) => this.runner({
      agent: roleCfg.agent,
      role: 'implementer',
      model: roleCfg.model,
      extraArgs: roleCfg.extraArgs,
      prompt: stepPrompt,
      cwd: root,
      agentsPrefs: this.deps.getAgentPrefs(),
      extraEnv,
      useGoalCommand: !!opts?.useGoalCommand,
      executionEngine: opts?.executionEngine,
      promptFile: stepPromptFile,
      resultFile: stepResultFile,
      signal,
      onChunk: (chunk) => this.appendLiveLog('implementer', chunk),
      onPtyReady: (ptyId) => this.setLiveLogPty('implementer', ptyId),
      registerControls: (ctrl) => this.stepControls.set('implementer', ctrl)
    })
    const execRes = await runImplementer(prompt, promptFile, resultFile)
    this.stepControls.delete('implementer')
    this.clearLiveLogs('implementer')

    if (execRes.aborted) throw new Error('Aborted')

    // 受け入れテストのファイルは実装 Agent には変えさせない。合否を見る前に、書き換え・削除を元に戻す
    const accReverted = new Set<string>(accState ? await this.restoreAcceptanceFiles(root, accState) : [])

    // クォータ枯渇・タイムアウト時でも途中成果とログ・git 差分・チェックポイントを確実に保存する
    const [logFile, gitFirst] = await Promise.all([
      this.writeStepLog(root, run.id, roundObj.round, 'implementer', execRes.output, execRes.stderr),
      readGitSnapshot(root)
    ])
    const parsed = parseImplementReport(execRes.output)
    const quotaMessage = execRes.quotaExhausted
      ? (execRes.quotaMessage || detectQuotaExhausted(execRes.output) || detectQuotaExhausted(execRes.stderr) || 'Quota limit reached')
      : (detectQuotaExhausted(execRes.stderr) || detectQuotaExhausted(execRes.output))
    const quotaExhausted = Boolean(quotaMessage)
    const networkMessage = !quotaExhausted
      ? (execRes.networkError || (parsed.filesChanged.length === 0 && parsed.summary === 'Implementation step finished.' ? (detectNetworkError(execRes.stderr) || detectNetworkError(execRes.output)) : null))
      : null
    const networkInterrupted = Boolean(networkMessage)
    let git = gitFirst
    let gitChangedFiles = git.changedFiles ?? []
    const filesChanged = parsed.filesChanged.length > 0 ? parsed.filesChanged : gitChangedFiles
    const summary = quotaExhausted
      ? `[Stopped: quota reached — partial progress saved (${filesChanged.length} file(s))] ${quotaMessage}`
      : networkInterrupted
        ? `[Paused: network interrupted — partial progress saved (${filesChanged.length} file(s))] ${networkMessage}`
        : execRes.timedOut
          ? (parsed.summary && parsed.summary !== 'Implementation step finished.'
              ? `[Partial / time limit reached — continuing to next round] ${parsed.summary}`
              : `Reached step time limit with partial progress saved (${filesChanged.length} file(s) modified). Continuing to the next round to verify and complete remaining fixes.`)
          : parsed.summary
    // 完全な差分は round-N/changes.diff に退避し、run JSON の肥大化（50ラウンド超）を防ぐ
    let diffFile = git.diffSnippet
      ? await this.writeStepDiff(root, run.id, roundObj.round, git.diffSnippet)
      : null
    let inlineDiff = git.diffSnippet ? git.diffSnippet.slice(0, AGENT_LOOP_LIMITS.maxInlineDiffChars) : undefined

    // ゼロ退行プロモーションゲート: チェックポイントコミット前に決定論検証（型・単体テスト・E2E）を実行し、
    // 緑ベースラインからの退行や失敗数悪化があれば変更パッチを退避して自動ロールバックする。
    const gitMode = run.gitCheckpointMode ?? 'branch'
    const rollbackEnabled = run.rollbackOnRegression !== false
    const verifyCmd = run.verifyCommand?.trim()
    const gateHealthUrl = roundObj.context.serverHealth?.url ?? run.healthCheckUrl
    // 受け入れテスト先行: 対象のテストを1本ずつ流し、通った数の増減を合否の材料にする
    const accObjections = extractTestObjections(parsed.remainingItems)
    const accStepUsable = !quotaExhausted && !networkInterrupted
    let accAfter = accState
    let accResults: AcceptanceRunResult[] = []
    const accPassingBefore = accState ? summarizeAcceptance(accState).passing : 0
    // すでに通っていたテストも毎回流す（全体のゲートがそのテストを含まなくても、壊したらその場で気づけるように）
    const accGuard = accState && this.guardrails.rerunPassingAcceptanceTests ? accState.tests.filter((t) => t.status === 'passing') : []
    let accRegressed: string[] = []
    const accProgress = (): { acceptanceProgress?: { before: number; after: number; total: number; regressed?: readonly string[] } } =>
      accState && accAfter && (accWork.length > 0 || accRegressed.length > 0)
        ? {
            acceptanceProgress: {
              before: accPassingBefore,
              after: summarizeAcceptance(accAfter).passing,
              total: accAfter.tests.length,
              ...(accRegressed.length > 0 ? { regressed: accRegressed } : {})
            }
          }
        : {}
    if (accState && accWork.length > 0 && accStepUsable && !signal.aborted) {
      accResults = await this.runAcceptanceTests(root, accWork, signal, gateHealthUrl)
      if (signal.aborted) throw new Error('Aborted')
      accAfter = recordAcceptanceResults(accState, accResults, {
        countAttempt: !execRes.timedOut,
        now: this.now().toISOString(),
        objections: accObjections,
        maxAttempts: accMaxAttempts
      })
    }
    if (accState && accGuard.length > 0 && accStepUsable && gitChangedFiles.length > 0 && !signal.aborted) {
      const guardResults = await this.runAcceptanceTests(root, accGuard, signal, gateHealthUrl)
      if (signal.aborted) throw new Error('Aborted')
      accRegressed = guardResults.filter((r) => !r.ok).map((r) => r.id)
    }

    let postVerifyGate = !quotaExhausted && !networkInterrupted && !signal.aborted && verifyCmd && gitChangedFiles.length > 0
      ? await this.executeDeterministicGate(root, verifyCmd, signal, gateHealthUrl)
      : undefined

    let qualityGate = evaluateRoundQualityGate({
      baselineGate: roundObj.context.deterministicGate,
      postGate: postVerifyGate,
      implementTimedOut: execRes.timedOut,
      implementQuotaExhausted: quotaExhausted,
      ...accProgress()
    })

    // ロールバック前の修復（1回だけ）: 変更を作業ツリーに残したまま、ゲートの失敗だけを直させる。
    // 全か無かのロールバックは、最後の1箇所（テストの起動スクリプトなど）の失敗で1ラウンド分の正しい変更を捨ててしまう。
    let repairAttempted = false
    if (
      this.guardrails.repairBeforeRollback
      && qualityGate.regressionDetected && rollbackEnabled && gitMode !== 'off' && gitChangedFiles.length > 0
      && (postVerifyGate || accRegressed.length > 0) && !execRes.timedOut && !quotaExhausted && !networkInterrupted && !signal.aborted
    ) {
      repairAttempted = true
      const repairPromptFile = `${roundRel}/implementer-repair-prompt.md`
      const repairResultFile = `${roundRel}/implementer-repair-result.json`
      const repairPrompt = buildImplementerPrompt({
        ...promptInput,
        resultFile: repairResultFile,
        gateRepair: accRegressed.length > 0 && (!postVerifyGate || postVerifyGate.ok)
          ? {
              command: accGuard.filter((t) => accRegressed.includes(t.id)).map((t) => t.command).join(' && ').slice(0, 600),
              exitCode: 1,
              outputTail: `Acceptance tests that passed before this round now fail: ${accRegressed.join(', ')}. Restore the behaviour they cover without editing the test files.`,
              infraHint: null
            }
          : {
              command: postVerifyGate!.command,
              exitCode: postVerifyGate!.exitCode,
              ...(postVerifyGate!.outputTail ? { outputTail: postVerifyGate!.outputTail } : {}),
              infraHint: detectGateInfraFailure(postVerifyGate)
            }
      })
      await this.writeStepPrompt(root, repairPromptFile, repairPrompt)
      this.startLiveLog(run.id, roundObj.round, 'implementer', roleCfg.agent, roleCfg.model, this.now().toISOString(), {
        promptFile: repairPromptFile,
        resultFile: repairResultFile,
        engine: opts?.executionEngine
      })
      const repairRes = await runImplementer(repairPrompt, repairPromptFile, repairResultFile)
      this.stepControls.delete('implementer')
      this.clearLiveLogs('implementer')
      if (repairRes.aborted) throw new Error('Aborted')
      const repairStopped = Boolean(
        repairRes.quotaExhausted || detectQuotaExhausted(repairRes.stderr) || detectQuotaExhausted(repairRes.output)
      )
      if (!repairStopped && !signal.aborted) {
        if (accState) {
          for (const f of await this.restoreAcceptanceFiles(root, accState)) accReverted.add(f)
          const stillFailing = accWork.filter((t) => accResults.find((r) => r.id === t.id)?.ok !== true)
          if (stillFailing.length > 0) {
            const rerun = await this.runAcceptanceTests(root, stillFailing, signal, gateHealthUrl)
            if (signal.aborted) throw new Error('Aborted')
            accResults = [...accResults.filter((r) => !rerun.some((x) => x.id === r.id)), ...rerun]
            // 修復は同じ試行の続きなので、試行回数は増やさない
            accAfter = recordAcceptanceResults(accAfter ?? accState, rerun, { countAttempt: false, now: this.now().toISOString(), objections: accObjections })
          }
          if (accRegressed.length > 0) {
            const guardRerun = await this.runAcceptanceTests(root, accGuard.filter((t) => accRegressed.includes(t.id)), signal, gateHealthUrl)
            if (signal.aborted) throw new Error('Aborted')
            accRegressed = guardRerun.filter((r) => !r.ok).map((r) => r.id)
          }
        }
        git = await readGitSnapshot(root)
        gitChangedFiles = git.changedFiles ?? []
        if (git.diffSnippet) {
          diffFile = await this.writeStepDiff(root, run.id, roundObj.round, git.diffSnippet)
          inlineDiff = git.diffSnippet.slice(0, AGENT_LOOP_LIMITS.maxInlineDiffChars)
        }
        if (gitChangedFiles.length > 0 && verifyCmd) {
          postVerifyGate = await this.executeDeterministicGate(root, verifyCmd, signal, gateHealthUrl)
        }
        if (gitChangedFiles.length > 0 || accState) {
          qualityGate = evaluateRoundQualityGate({
            baselineGate: roundObj.context.deterministicGate,
            postGate: postVerifyGate,
            implementTimedOut: execRes.timedOut,
            implementQuotaExhausted: quotaExhausted,
            ...accProgress()
          })
        }
      }
    }
    const gateInfraHint = qualityGate.regressionDetected ? detectGateInfraFailure(postVerifyGate) : null

    let checkpoint: { sha?: string; message?: string } = {}
    let postCommandResult: LoopPostCommandResult | undefined

    if (qualityGate.regressionDetected && rollbackEnabled && gitMode !== 'off' && gitChangedFiles.length > 0) {
      // 退避パッチは切り詰めず、新規ファイルも含めて丸ごと保存する（次のラウンドが git apply でそのまま再開できるように）
      const failedPatchRel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}/failed.patch`
      const fullPatch = await captureFullWorkspacePatch(root, run.baselineUntrackedFiles ?? []).catch(() => null)
      const patchText = fullPatch || (git.diffSnippet ? git.diffSnippet.slice(0, AGENT_LOOP_LIMITS.maxDiffFileChars) : '')
      if (patchText) {
        const savedPatch = await this.writeContainedMarkdown(root, failedPatchRel, patchText)
        if (savedPatch) qualityGate.failedPatchFile = savedPatch
      }
      const rolledBack = await rollbackUncommittedChanges(root, run.baselineUntrackedFiles ?? []).catch(() => false)
      qualityGate.rolledBack = rolledBack
      qualityGate.passed = false
      if (accState && rolledBack) {
        // 巻き戻しで未コミットのテストも消えるので写しから戻す。このラウンドで「通った」記録は無効にし、試行だけ数える
        await this.restoreAcceptanceFiles(root, accState)
        accAfter = recordAcceptanceResults(
          accState,
          accWork.map((t) => {
            const tail = accResults.find((r) => r.id === t.id && !r.ok)?.outputTail
            return { id: t.id, ok: false, ...(tail ? { outputTail: tail } : {}) }
          }),
          { countAttempt: !execRes.timedOut, now: this.now().toISOString(), objections: accObjections, maxAttempts: accMaxAttempts }
        )
      }
    } else {
      // 退行なし（または赤ベースラインからの改善）→ チェックポイントコミット＆実装後反映コマンドを実行
      checkpoint = gitMode !== 'off' && gitChangedFiles.length > 0
        ? await createGitCheckpointCommit(root, roundObj.round, summary, run.baselineUntrackedFiles ?? []).catch(() => ({}))
        : {}
      postCommandResult = !quotaExhausted && !networkInterrupted && !signal.aborted && run.postImplementCommand?.trim()
        ? await this.executePostImplementCommand(root, run.postImplementCommand.trim(), signal)
        : undefined
      if (postCommandResult) {
        qualityGate = evaluateRoundQualityGate({
          baselineGate: roundObj.context.deterministicGate,
          postGate: postVerifyGate,
          postCommandResult,
          implementTimedOut: execRes.timedOut,
          implementQuotaExhausted: quotaExhausted,
          ...accProgress()
        })
      }
    }
    if (repairAttempted) qualityGate.repairAttempted = true
    if (qualityGate.regressionDetected && postVerifyGate?.outputTail) {
      qualityGate.gateOutputTail = postVerifyGate.outputTail.slice(-3000)
    }
    if (gateInfraHint) {
      qualityGate.gateInfraSuspected = true
      qualityGate.reason = `${qualityGate.reason}（ゲートの実行環境が原因の可能性: ${gateInfraHint}）`
    }
    roundObj.qualityGate = qualityGate
    if (accState && accAfter && accRegressed.length > 0 && !qualityGate.rolledBack) {
      // 巻き戻さなかった場合は、壊れたテストを「これから通す」に戻して次のラウンドで直させる
      accAfter = recordAcceptanceResults(accAfter, accRegressed.map((id) => ({ id, ok: false })), { countAttempt: false, now: this.now().toISOString() })
    }
    if (accState && accAfter && (accWork.length > 0 || accReverted.size > 0 || accAfter !== accState)) {
      if (accAfter !== accState) accAfter = await this.writeAcceptanceKeepingAnswers(root, accAfter)
      const finalById = new Map(accAfter.tests.map((t) => [t.id, t.status]))
      const passedIds = accWork.filter((t) => finalById.get(t.id) === 'passing').map((t) => t.id)
      const failingIds = accWork.filter((t) => finalById.get(t.id) !== 'passing').map((t) => t.id)
      roundObj.acceptance = {
        ...(roundObj.acceptance ?? { kind: 'fix' as const }),
        ...(accWork.length > 0 ? { worked: accWork.map((t) => t.id) } : {}),
        ...(passedIds.length > 0 ? { passed: passedIds } : {}),
        ...(failingIds.length > 0 ? { failing: failingIds } : {}),
        ...(accReverted.size > 0 ? { revertedFiles: [...accReverted] } : {})
      }
    }

    const impl: LoopImplementResult = {
      agent: roleCfg.agent,
      model: roleCfg.model,
      summary,
      filesChanged,
      ...(gitChangedFiles.length > 0 ? { gitChangedFiles } : {}),
      ...(parsed.completedItems.length > 0 ? { completedItems: parsed.completedItems } : {}),
      ...(parsed.remainingItems.length > 0 ? { remainingItems: parsed.remainingItems } : {}),
      ...(delegatedFindings.length > 0 ? { delegatedFindings } : {}),
      ...(deferredFindingsCount > 0 ? { deferredFindingsCount } : {}),
      ...(reviewSummary.trim() ? { delegatedSummary: reviewSummary.trim().slice(0, 600) } : {}),
      ...(parsed.testsRun ? { testsRun: parsed.testsRun } : {}),
      ...(git.diffStat ? { gitDiffStat: git.diffStat } : {}),
      ...(inlineDiff ? { gitDiffSnippet: inlineDiff } : {}),
      ...(diffFile ? { diffFile } : {}),
      ...(checkpoint.sha ? { commitSha: checkpoint.sha } : {}),
      ...(checkpoint.message ? { commitMessage: checkpoint.message } : {}),
      ...(postCommandResult ? { postCommandResult } : {}),
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      promptFile,
      resultFile,
      ...(logFile ? { logFile } : {}),
      ...(execRes.timedOut ? { timedOut: true } : {}),
      ...(quotaExhausted ? { quotaExhausted: true, ...(quotaMessage ? { quotaMessage } : {}) } : {}),
      ...(escalated ? { escalated: true, ...(stagnation.reason ? { escalationReason: stagnation.reason } : {}) } : {})
    }
    const implReportFile = await this.persistImplementReport(root, run.id, roundObj.round, impl)
    if (implReportFile) impl.reportFile = implReportFile
    // ネットワーク切断でファイル変更がまだ0件だった場合は roundObj.implement を確定せず、再開時に同じ実装ステップからやり直せるようにする
    if (networkInterrupted && filesChanged.length === 0) {
      await this.persistRoundReadme(root, run, roundObj)
      await this.writeRun(root, run)
      await this.publish()
      throw new NetworkInterruptedError('implementer', roleCfg.agent, roleCfg.model, networkMessage!)
    }
    roundObj.implement = impl
    if (roundObj.qualityGate?.rolledBack !== true) {
      const handedIds = batch.selected.map((f) => f.id).filter((id) => id.startsWith(MANAGER_FINDING_PREFIX))
      if (handedIds.length > 0) {
        await this.writeManagerItems(root, markManagerItemsHanded(await this.readManagerItems(root), handedIds, roundObj.round))
      }
    }
    run.updatedAt = impl.finishedAt
    await this.persistRoundKnowledge(root, run, roundObj, batch.deferred)
    await this.persistRoundReadme(root, run, roundObj)
    await this.writeRun(root, run)
    await this.publish()
    if (quotaExhausted && quotaMessage) {
      throw new QuotaExhaustedError('implementer', roleCfg.agent, roleCfg.model, quotaMessage)
    }
    if (networkInterrupted && networkMessage) {
      throw new NetworkInterruptedError('implementer', roleCfg.agent, roleCfg.model, networkMessage)
    }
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
    if (opts?.manageStatus !== false) {
      run.status = 'security'
      run.updatedAt = this.now().toISOString()
      await this.writeRun(root, run)
      await this.publish()
    }

    // セキュリティ監査に続けて、統括が足した監査 subagent を同じ枠で順に動かす（設定は毎回読み直すので、実行中に足せる）
    const liveSubagents = ((await this.readConfig(root).catch(() => null))?.subagents ?? []).filter((sa) => sa.enabled)
    const results: Array<{ result: LoopStepResult; blocking: boolean; label: string }> = []
    results.push({ result: await this.runOneAudit(root, run, roundObj, extraEnv, signal, opts), blocking: true, label: 'Security' })
    for (const sa of liveSubagents) {
      if (signal.aborted) throw new Error('Aborted')
      const roleCfg = sanitizeRoleConfig({ agent: sa.agent, model: sa.model }, run.roles.security)
      results.push({
        result: await this.runOneAudit(root, run, roundObj, extraEnv, signal, opts, { subagent: sa, roleCfg }),
        blocking: sa.blocking,
        label: sa.name
      })
    }
    const first = results[0]!.result
    let sec: LoopStepResult = first
    if (results.length > 1) {
      roundObj.audits = results.map((r) => r.result)
      const blockingBad = results.filter((r) => r.blocking && r.result.verdict === 'needs_changes')
      sec = {
        ...first,
        verdict: blockingBad.length > 0 ? 'needs_changes' : 'ok',
        summary: results.map((r) => `[${r.label}] ${r.result.summary}`).join(' / ').slice(0, 1500),
        findings: blockingBad.flatMap((r) => r.result.auditId
          ? r.result.findings.map((f) => ({ ...f, id: `${r.result.auditId!.toUpperCase()}-${f.id}` }))
          : r.result.findings),
        lessons: results.flatMap((r) => r.result.lessons).slice(0, 10),
        finishedAt: results[results.length - 1]!.result.finishedAt,
        durationMs: results.reduce((sum, r) => sum + (r.result.durationMs ?? 0), 0)
      }
    }
    roundObj.security = sec
    run.updatedAt = sec.finishedAt
    await this.persistRoundReadme(root, run, roundObj)
    await this.writeRun(root, run)
    await this.publish()
    return sec
  }

  /** 監査を1つ実行する（subagent を渡さなければ組み込みのセキュリティ監査） */
  private async runOneAudit(
    root: string,
    run: LoopRun,
    roundObj: LoopRound,
    extraEnv: Record<string, string>,
    signal: AbortSignal,
    opts?: { useGoalCommand?: boolean; executionEngine?: LoopExecutionEngine; manageStatus?: boolean },
    custom?: { subagent: LoopSubagent; roleCfg: LoopRoleConfig }
  ): Promise<LoopStepResult> {
    const subagent = custom?.subagent
    const roleCfg = custom?.roleCfg ?? run.roles.security
    const roundRel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}`
    const filePrefix = subagent ? `security-${subagent.id}` : 'security'
    const promptFile = `${roundRel}/${filePrefix}-prompt.md`
    const resultFile = `${roundRel}/${filePrefix}-result.json`

    const git = await readGitSnapshot(root)
    const prompt = subagent
      ? buildSubagentPrompt({
          subagent,
          projectName: run.projectName,
          goal: run.goal,
          round: roundObj.round,
          maxRounds: run.maxRounds,
          gitDiffStat: git.diffStat,
          gitDiffSnippet: git.diffSnippet,
          resultFile
        })
      : buildSecurityPrompt({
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

    await this.writeStepPrompt(root, promptFile, prompt)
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

    if (execRes.aborted) throw new Error('Aborted')

    const logFile = await this.writeStepLog(root, run.id, roundObj.round, filePrefix as LoopRole, execRes.output, execRes.stderr)
    const quotaHit = execRes.quotaExhausted
      ? (execRes.quotaMessage || detectQuotaExhausted(execRes.output) || detectQuotaExhausted(execRes.stderr) || 'Quota limit reached')
      : null
    if (quotaHit) {
      throw new QuotaExhaustedError('security', roleCfg.agent, roleCfg.model, quotaHit)
    }
    if (execRes.timedOut && !execRes.output.trim()) {
      throw new Error('Security agent timed out with no output.')
    }
    const parsed = parseStepVerdict(execRes.output, 'security')
    if (parsed.parseFallback) {
      const detected = detectQuotaExhausted(execRes.stderr) || detectQuotaExhausted(execRes.output)
      if (detected) {
        throw new QuotaExhaustedError('security', roleCfg.agent, roleCfg.model, detected)
      }
      const netErr = execRes.networkError || detectNetworkError(execRes.stderr) || detectNetworkError(execRes.output)
      if (netErr) {
        throw new NetworkInterruptedError('security', roleCfg.agent, roleCfg.model, netErr)
      }
    }
    const sec: LoopStepResult = {
      role: 'security',
      ...(subagent ? { auditId: subagent.id, auditName: subagent.name } : {}),
      agent: roleCfg.agent,
      model: roleCfg.model,
      verdict: parsed.verdict,
      summary: execRes.timedOut ? `[Partial / time limit reached] ${parsed.summary}` : parsed.summary,
      findings: parsed.findings,
      lessons: parsed.lessons,
      ...(parsed.checkedItems.length > 0 ? { checkedItems: parsed.checkedItems } : {}),
      ...(parsed.uncheckedItems.length > 0 ? { uncheckedItems: parsed.uncheckedItems } : {}),
      ...(parsed.understandings.length > 0 ? { understandings: parsed.understandings } : {}),
      startedAt,
      finishedAt: this.now().toISOString(),
      durationMs: execRes.durationMs,
      exitCode: execRes.exitCode,
      promptFile,
      resultFile,
      ...(logFile ? { logFile } : {}),
      ...(execRes.timedOut ? { timedOut: true } : {}),
      ...(parsed.parseFallback ? { parseFallback: true } : {})
    }
    return sec
  }

  private async pauseForApproval(root: string, run: LoopRun, next: 'implement' | 'security' | 'review'): Promise<void> {
    this.releaseLoopWakeLock()
    this.clearLiveLogs()
    run.status = 'awaiting_approval'
    run.pendingNext = next
    run.wakeLockActive = false
    run.updatedAt = this.now().toISOString()
    await this.persistMorningSummary(root, run)
    await this.writeRun(root, run)
    if (this.active?.runId === run.id) this.active = null
    await this.publish()
  }

  private async finishRun(root: string, run: LoopRun, status: 'approved' | 'max_rounds' | 'time_limit' | 'quota_exhausted' | 'stopped', summary: string): Promise<void> {
    this.releaseLoopWakeLock()
    this.clearLiveLogs()
    run.status = status
    run.pendingNext = null
    run.wakeLockActive = false
    run.finalSummary = summary
    run.finishedAt = this.now().toISOString()
    run.updatedAt = run.finishedAt
    // summary.md・lessons.md・run JSON をすべてディスクへ書き切ってから active を解除する
    await this.persistMorningSummary(root, run)
    await this.persistLessons(root, run)
    await this.writeRun(root, run)
    if (this.active?.runId === run.id) this.active = null
    await this.publish()
  }

  // ───────────────────────── 長時間自律実行サポート（Wake Lock / リトライ / localhost 監視 / 成果レポート） ─────────────────────────

  private acquireLoopWakeLock(): void {
    if (this.wakeLockRelease) return
    try {
      this.wakeLockRelease = this.deps.acquireWakeLock?.() ?? null
    } catch {
      this.wakeLockRelease = null
    }
  }

  private releaseLoopWakeLock(): void {
    const rel = this.wakeLockRelease
    this.wakeLockRelease = null
    if (!rel) return
    try { rel() } catch { /* 既に解除済み */ }
  }

  private delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      timer.unref?.()
      const onAbort = () => {
        clearTimeout(timer)
        resolve()
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async runStepWithRetry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const maxRetries = Math.max(0, this.deps.stepRetryCount ?? 2)
    const baseDelay = Math.max(0, this.deps.retryDelayMs ?? 5000)
    let lastErr: unknown
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (signal.aborted) throw new Error('Aborted')
      try {
        return await fn()
      } catch (err) {
        lastErr = err
        // クォータ枯渇時はリトライせず即座にループを停止させる
        if (err instanceof QuotaExhaustedError) throw err
        if (signal.aborted || attempt >= maxRetries) throw err
        await this.delayWithAbort(baseDelay * (attempt + 1), signal)
      }
    }
    throw lastErr
  }

  private async ensureServerHealthy(root: string, run: LoopRun, signal: AbortSignal): Promise<LoopServerHealth | null> {
    const url = sanitizeLocalHealthUrl(run.healthCheckUrl)
    if (!url) return null
    const probe = this.deps.probeHealth ?? ((u: string) => probeLocalHealth(u))
    const initial = await probe(url).catch((err): LoopServerHealth => ({
      url,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt: this.now().toISOString()
    }))
    if (initial.ok || !run.devServerCommand?.trim() || signal.aborted) {
      return initial
    }

    const restartedOk = this.deps.restartDevServer
      ? await this.deps.restartDevServer(root, run.devServerCommand).catch(() => false)
      : await this.spawnManagedDevServer(root, run.devServerCommand)
    if (!restartedOk || signal.aborted) {
      return { ...initial, restarted: false }
    }

    // 再起動後、最大 30 秒間（テスト時は短縮）起動を待つ
    const pollDelay = Math.min(2000, Math.max(10, this.deps.retryDelayMs ?? 2000))
    const attempts = pollDelay >= 1000 ? 15 : 5
    let latest = initial
    for (let i = 0; i < attempts && !signal.aborted; i++) {
      await this.delayWithAbort(pollDelay, signal)
      if (signal.aborted) break
      latest = await probe(url).catch(() => latest)
      if (latest.ok) return { ...latest, restarted: true }
    }
    return { ...latest, restarted: true }
  }

  private async spawnManagedDevServer(root: string, rawCommand: string): Promise<boolean> {
    const parsed = tokenizeStartupCommand(rawCommand, process.platform === 'win32' ? 'literal' : 'escape')
    if (!parsed.ok || parsed.tokens.length === 0) return false
    const head = parsed.tokens[0]!
    const args = parsed.tokens.slice(1)
    const dirs = process.platform === 'win32' ? undefined : await searchDirs().catch(() => undefined)
    const trusted = await resolveTrustedExecutable(head, { env: process.env, cwd: root, dirs }).catch(() => ({ ok: false as const, reason: 'not-found' }))
    if (!trusted.ok) return false

    this.stopManagedDevServer()
    try {
      const childEnv = this.buildCommandProcessEnv(trusted.path, dirs)
      const resolved = resolveSpawn(trusted.path, args, childEnv)
      const child = spawn(resolved.file, resolved.args, {
        cwd: root,
        env: resolved.env,
        stdio: 'ignore',
        detached: process.platform !== 'win32',
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      })
      child.unref?.()
      child.once('exit', () => {
        if (this.managedDevServer === child) this.managedDevServer = null
      })
      this.managedDevServer = child
      return true
    } catch {
      return false
    }
  }

  private stopManagedDevServer(): void {
    const child = this.managedDevServer
    this.managedDevServer = null
    const pid = child?.pid
    if (!pid || pid <= 0) return
    try {
      if (process.platform !== 'win32') process.kill(-pid, 'SIGTERM')
      else child.kill('SIGTERM')
    } catch {
      try { child.kill('SIGTERM') } catch { /* 既に終了 */ }
    }
  }

  private buildCommandProcessEnv(
    trustedExecutablePath: string,
    dirs?: readonly string[],
    healthUrl?: string
  ): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...e2eTerminalEnv(this.deps.getE2EPreferences?.())
    }
    if (healthUrl) {
      env.APP_URL = env.APP_URL || healthUrl
    }
    if (process.platform !== 'win32') {
      const binDir = dirname(trustedExecutablePath)
      const current = (env.PATH || '').split(':').filter(Boolean)
      const merged = Array.from(new Set([binDir, ...(dirs ?? []), ...current]))
      env.PATH = merged.join(':')
    }
    // 対話プロンプト（wrangler (Y/n) や npx 確認等）で検証・反映コマンドがハングしないよう非対話環境を明示する
    env.CI = env.CI || 'true'
    env.WRANGLER_SEND_METRICS = 'false'
    env.npm_config_yes = 'true'
    return env
  }

  private async syncRunConfigFromDisk(root: string, run: LoopRun): Promise<void> {
    try {
      const latest = await this.readConfig(root)
      run.roles = latest.roles
      run.fallbackImplementer = latest.fallbackImplementer
      run.maxFindingsPerRound = latest.maxFindingsPerRound
      run.requireFindingScreenshots = latest.requireFindingScreenshots
      run.enforceDeterministicGate = latest.enforceDeterministicGate
      run.rollbackOnRegression = latest.rollbackOnRegression
      run.lockValuesWithDeterministicTests = latest.lockValuesWithDeterministicTests
      run.deterministicTools = latest.deterministicTools
      run.chromeReviewCadence = latest.chromeReviewCadence
      run.loopMode = latest.loopMode
      this.guardrails = latest.guardrails
      run.efficiencyStrategy = latest.efficiencyStrategy || undefined
      if (latest.postImplementCommand) {
        run.postImplementCommand = latest.postImplementCommand
      } else if (!run.postImplementCommand) {
        const detectedPost = await detectDefaultPostImplementCommand(root).catch(() => '')
        if (detectedPost) run.postImplementCommand = detectedPost
      }
      if (latest.verifyCommand) {
        run.verifyCommand = latest.verifyCommand
      } else if (latest.enforceDeterministicGate) {
        const detected = await detectDefaultVerifyCommand(root, {
          strictCache: this.deps.getE2EPreferences?.()?.strictCacheInGate !== false
        }).catch(() => '')
        if (detected) run.verifyCommand = detected
      }
      if (latest.maxDurationHours === 0) {
        run.maxDurationHours = 0
        delete run.deadlineAt
      }
    } catch {
      // ignore disk read errors mid-loop
    }
  }

  /**
   * 決定論ゲートを実行し、失敗したら同じコマンドをもう1回だけ流す。
   * 1回の失敗で「退行」と決めると、外部通信や起動の揺れだけで1ラウンド分の正しい変更が全部ロールバックされる。
   * 2回目で通った場合は flaky として記録し、合否は2回目の結果で判定する。
   */
  private async executeDeterministicGate(
    root: string,
    rawCommand: string,
    signal: AbortSignal,
    healthUrl?: string
  ): Promise<LoopPostCommandResult> {
    const first = await this.executeDeterministicGateOnce(root, rawCommand, signal, healthUrl)
    if (first.ok || signal.aborted) return first
    let last = first
    let durationMs = first.durationMs
    let retries = 0
    while (retries < this.guardrails.gateRetries) {
      const next = await this.executeDeterministicGateOnce(root, rawCommand, signal, healthUrl)
      if (signal.aborted) return first
      retries += 1
      durationMs += next.durationMs
      last = next
      if (next.ok) break
    }
    if (retries === 0) return first
    return {
      ...last,
      durationMs,
      retries,
      ...(last.ok ? { flaky: true } : {})
    }
  }

  private async executeDeterministicGateOnce(
    root: string,
    rawCommand: string,
    signal: AbortSignal,
    healthUrl?: string
  ): Promise<LoopPostCommandResult> {
    if (this.deps.runDeterministicGate) {
      return this.deps.runDeterministicGate(root, rawCommand, signal).catch((err): LoopPostCommandResult => ({
        command: rawCommand,
        ok: false,
        exitCode: null,
        durationMs: 0,
        outputTail: err instanceof Error ? err.message : String(err)
      }))
    }
    return this.executeChainedCommand(root, rawCommand, signal, healthUrl)
  }

  /**
   * 実装＋チェックポイントコミット直後にビルド・実機反映コマンド（例: `npm run build && npm run dev:sync -- HEAD`）を安全実行する。
   * シェルは使わず `&&` で区切った各コマンドを `tokenizeStartupCommand` + `resolveTrustedExecutable` で直接実行する。
   */
  private async executePostImplementCommand(
    root: string,
    rawCommand: string,
    signal: AbortSignal
  ): Promise<LoopPostCommandResult> {
    if (this.deps.runPostImplementCommand) {
      return this.deps.runPostImplementCommand(root, rawCommand, signal).catch((err): LoopPostCommandResult => ({
        command: rawCommand,
        ok: false,
        exitCode: null,
        durationMs: 0,
        outputTail: err instanceof Error ? err.message : String(err)
      }))
    }
    return this.executeChainedCommand(root, rawCommand, signal)
  }

  private async executeChainedCommand(
    root: string,
    rawCommand: string,
    signal: AbortSignal,
    healthUrl?: string
  ): Promise<LoopPostCommandResult> {
    const started = Date.now()
    const segments = rawCommand
      .split(/\s*&&\s*/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 6)
    if (segments.length === 0) {
      return { command: rawCommand, ok: false, exitCode: null, durationMs: 0, outputTail: 'Empty postImplementCommand' }
    }
    const dirs = process.platform === 'win32' ? undefined : await searchDirs().catch(() => undefined)
    let output = ''
    const appendTail = (chunk: string) => {
      const next = output + chunk
      output = next.length > 4000 ? next.slice(-4000) : next
    }
    for (const seg of segments) {
      if (signal.aborted) {
        return { command: rawCommand, ok: false, exitCode: null, durationMs: Date.now() - started, outputTail: 'Aborted' }
      }
      const parsed = tokenizeStartupCommand(seg, process.platform === 'win32' ? 'literal' : 'escape')
      if (!parsed.ok || parsed.tokens.length === 0) {
        return {
          command: rawCommand,
          ok: false,
          exitCode: null,
          durationMs: Date.now() - started,
          outputTail: `Invalid command segment: ${seg}`
        }
      }
      const head = parsed.tokens[0]!
      const args = parsed.tokens.slice(1)
      const trusted = await resolveTrustedExecutable(head, { env: process.env, cwd: root, dirs }).catch(() => ({ ok: false as const, reason: 'not-found' }))
      if (!trusted.ok) {
        return {
          command: rawCommand,
          ok: false,
          exitCode: null,
          durationMs: Date.now() - started,
          outputTail: `Executable not found: ${head}`
        }
      }
      appendTail(`$ ${seg}\n`)
      const exitCode = await new Promise<number | null>((resolveCode) => {
        try {
          const childEnv = this.buildCommandProcessEnv(trusted.path, dirs, healthUrl)
          const resolved = resolveSpawn(trusted.path, args, childEnv)
          const child = spawn(resolved.file, resolved.args, {
            cwd: root,
            env: resolved.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32',
            windowsHide: true,
            ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
          })
          const killChild = () => {
            const pid = child.pid
            if (!pid || pid <= 0) return
            try {
              if (process.platform !== 'win32') process.kill(-pid, 'SIGTERM')
              else child.kill('SIGTERM')
            } catch {
              try { child.kill('SIGTERM') } catch { /* 既に終了 */ }
            }
          }
          const timer = setTimeout(() => {
            appendTail('\n[Timed out after 5m]\n')
            killChild()
          }, 5 * 60 * 1000)
          timer.unref?.()
          const onAbort = () => killChild()
          signal.addEventListener('abort', onAbort, { once: true })
          child.stdout?.setEncoding('utf8')
          child.stderr?.setEncoding('utf8')
          child.stdout?.on('data', (d: string) => appendTail(d))
          child.stderr?.on('data', (d: string) => appendTail(d))
          child.once('error', (err) => {
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            appendTail(`\n${err.message}\n`)
            resolveCode(null)
          })
          child.once('close', (code) => {
            clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
            resolveCode(code)
          })
        } catch (err) {
          appendTail(`\n${err instanceof Error ? err.message : String(err)}\n`)
          resolveCode(null)
        }
      })
      if (exitCode !== 0) {
        return {
          command: rawCommand,
          ok: false,
          exitCode,
          durationMs: Date.now() - started,
          outputTail: output.trim()
        }
      }
    }
    return {
      command: rawCommand,
      ok: true,
      exitCode: 0,
      durationMs: Date.now() - started,
      ...(output.trim() ? { outputTail: output.trim() } : {})
    }
  }

  private async persistMorningSummary(root: string, run: LoopRun): Promise<void> {
    try {
      await this.persistAllRunMarkdown(root, run)
      await this.syncSharedMarkdownDocs(root, run.projectId, run.projectName)
    } catch { /* 非致命 */ }
  }

  private async writeContainedMarkdown(root: string, relPath: string, content: string): Promise<string | null> {
    try {
      const dir = join(root, ...relPath.split('/').slice(0, -1))
      const file = join(root, ...relPath.split('/'))
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, file)
      await this.writeTextSafe(file, content)
      return relPath
    } catch {
      return null
    }
  }

  private async ensureLessonsFile(root: string): Promise<void> {
    const existing = await this.readLessons(root)
    if (existing.trim().length > 0) return
    await this.writeContainedMarkdown(
      root,
      AGENT_LOOP_LESSONS_FILE,
      '# Agent Loop Lessons（前回の指摘・教訓）\n\nまだ教訓は記録されていません。ループで見つかった指摘や人間からのフィードバックがここに自動蓄積されます。\n'
    )
  }

  private async syncSharedMarkdownDocs(root: string, projectId: string | null, projectName: string): Promise<void> {
    const [lessonsText, runs, fb, knowledge] = await Promise.all([
      this.readLessons(root),
      this.listRuns(root),
      this.fetchFeedbackOverview().catch(() => ({ path: null, themesCount: 0, preview: '' })),
      this.readKnowledge(root)
    ])
    const errors = this.deps.getBrowserErrors ? this.deps.getBrowserErrors(projectId).slice(0, 100) : []
    const lessonsCount = lessonsText.split(/\r?\n/).filter((l) => l.trim().startsWith('- ')).length
    await Promise.all([
      this.ensureLessonsFile(root),
      this.writeContainedMarkdown(root, AGENT_LOOP_KNOWLEDGE_MD, formatExplorationKnowledgeMarkdown(knowledge)),
      this.writeContainedMarkdown(root, AGENT_LOOP_ERRORS_FILE, formatBrowserErrorsMarkdown(errors)),
      this.writeContainedMarkdown(root, AGENT_LOOP_FEEDBACK_FILE, formatFerretFeedbackMarkdown(fb)),
      this.writeContainedMarkdown(
        root,
        AGENT_LOOP_INDEX_FILE,
        formatAgentLoopIndexMarkdown(projectName, runs, lessonsCount, errors.length, fb.themesCount)
      )
    ])
  }

  private async persistImplementReport(root: string, runId: string, round: number, impl: LoopImplementResult): Promise<string | null> {
    const rel = `${AGENT_LOOP_DIR}/${runId}/round-${round}/implement-report.md`
    return this.writeContainedMarkdown(root, rel, formatImplementReportMarkdown(round, impl))
  }

  private async persistRoundReadme(root: string, run: LoopRun, roundObj: LoopRound): Promise<string | null> {
    const progress = summarizeRunProgress(run)
    const delta = progress.roundDeltas.find((d) => d.round === roundObj.round)
    const nextDelta = progress.roundDeltas.find((d) => d.round === roundObj.round + 1)
    if (roundObj.implement && !roundObj.implement.reportFile) {
      const implMd = await this.persistImplementReport(root, run.id, roundObj.round, roundObj.implement)
      if (implMd) roundObj.implement.reportFile = implMd
    }
    const rel = `${AGENT_LOOP_DIR}/${run.id}/round-${roundObj.round}/README.md`
    const saved = await this.writeContainedMarkdown(root, rel, formatRoundOverviewMarkdown(run, roundObj, delta, nextDelta))
    if (saved) roundObj.readmeFile = saved
    return saved
  }

  private async persistAllRunMarkdown(root: string, run: LoopRun): Promise<void> {
    for (const r of run.rounds) {
      await this.persistRoundReadme(root, run, r)
    }
    const rel = `${AGENT_LOOP_DIR}/${run.id}/summary.md`
    const saved = await this.writeContainedMarkdown(root, rel, formatMorningSummaryMarkdown(run))
    if (saved) run.summaryFile = saved
  }

  private async writeStepDiff(root: string, runId: string, round: number, diff: string): Promise<string | null> {
    try {
      const rel = `${AGENT_LOOP_DIR}/${runId}/round-${round}/changes.diff`
      const dir = join(root, ...`${AGENT_LOOP_DIR}/${runId}/round-${round}`.split('/'))
      const file = join(root, ...rel.split('/'))
      await mkdirContained(dir, { root })
      assertContained(root, file)
      await this.writeTextSafe(file, diff.slice(0, AGENT_LOOP_LIMITS.maxDiffFileChars))
      return rel
    } catch {
      return null
    }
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
    valueProofScore?: number,
    roundPrefix = ''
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
        if (f.screenUrl) lines.push(`- URL: ${f.screenUrl}`)
        if (f.file) lines.push(`- File: \`${f.file}\``)
        if (f.screenshot) {
          const rel = roundPrefix && f.screenshot.startsWith(roundPrefix) ? f.screenshot.slice(roundPrefix.length) : f.screenshot
          lines.push('', `![${f.id}: ${f.title}](${rel})`, '')
        }
        if (f.benchmarkScreenshot) {
          const relBm = roundPrefix && f.benchmarkScreenshot.startsWith(roundPrefix) ? f.benchmarkScreenshot.slice(roundPrefix.length) : f.benchmarkScreenshot
          lines.push(`![${f.id} Benchmark](${relBm})`, '')
        }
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

  private async readScreens(root: string): Promise<LoopScreenInventory> {
    return this.withIoLock(root, async () => {
      const file = join(root, ...AGENT_LOOP_SCREENS_FILE.split('/'))
      try {
        assertContained(root, file)
        const raw = await readFileNoFollow(file, 'utf8', { maxBytes: 1024 * 1024 })
        return sanitizeScreenInventory(JSON.parse(raw))
      } catch {
        return createEmptyScreenInventory()
      }
    })
  }

  private async writeScreens(root: string, inventory: LoopScreenInventory): Promise<void> {
    return this.withIoLock(root, async () => {
      const dir = join(root, ...AGENT_LOOP_DIR.split('/'))
      const file = join(root, ...AGENT_LOOP_SCREENS_FILE.split('/'))
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, file)
      await this.writeTextSafe(file, `${JSON.stringify(inventory, null, 2)}\n`)
    })
  }

  /** レビュー Agent が申告したスクショが、このラウンドの screens フォルダに実在するか（外のパスは数えない） */
  private async screenshotExists(root: string, screensDirRel: string, reported: string): Promise<boolean> {
    try {
      const name = reported.replace(/\\/g, '/').split('/').pop() ?? ''
      if (!name || name === '.' || name === '..') return false
      const file = join(root, ...screensDirRel.split('/'), name)
      assertContained(root, file)
      const st = await lstat(file)
      return st.isFile() && st.size > 0
    } catch {
      return false
    }
  }

  private async readManagerItems(root: string): Promise<LoopManagerItemsState> {
    try {
      const raw = await this.readContainedOptional(root, AGENT_LOOP_MANAGER_ITEMS_FILE)
      return raw.trim() ? sanitizeManagerItems(JSON.parse(raw)) : { items: [] }
    } catch {
      return { items: [] }
    }
  }

  private async writeManagerItems(root: string, state: LoopManagerItemsState): Promise<void> {
    await this.writeContainedMarkdown(root, AGENT_LOOP_MANAGER_ITEMS_FILE, `${JSON.stringify(state, null, 2)}\n`)
  }

  private async readAcceptance(root: string): Promise<LoopAcceptanceState> {
    return this.withIoLock(root, async () => {
      const file = join(root, ...AGENT_LOOP_ACCEPTANCE_FILE.split('/'))
      try {
        assertContained(root, file)
        const raw = await readFileNoFollow(file, 'utf8', { maxBytes: 1024 * 1024 })
        return sanitizeAcceptanceState(JSON.parse(raw))
      } catch {
        return createEmptyAcceptanceState()
      }
    })
  }

  private async writeAcceptance(root: string, state: LoopAcceptanceState): Promise<void> {
    return this.withIoLock(root, async () => {
      const dir = join(root, ...AGENT_LOOP_DIR.split('/'))
      const jsonFile = join(root, ...AGENT_LOOP_ACCEPTANCE_FILE.split('/'))
      const mdFile = join(root, ...AGENT_LOOP_QUESTIONS_MD.split('/'))
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, jsonFile)
      assertContained(root, mdFile)
      await Promise.all([
        this.writeTextSafe(jsonFile, `${JSON.stringify(state, null, 2)}\n`),
        this.writeTextSafe(mdFile, formatQuestionsMarkdown(state))
      ])
    })
  }

  /**
   * ステップの途中で人間が答えた確認事項を失わないよう、書く直前にディスクの確認事項を読み直して重ねる。
   * （ステップ側が変えるのはテストの状態だけ。確認事項の答えは人間側が正）
   */
  private async writeAcceptanceKeepingAnswers(root: string, state: LoopAcceptanceState): Promise<LoopAcceptanceState> {
    const latest = await this.readAcceptance(root)
    const answered = new Map(latest.questions.filter((q) => q.answer).map((q) => [q.id, q]))
    const merged = refreshAcceptanceHolds({
      ...state,
      questions: state.questions.map((q) => (!q.answer && answered.has(q.id) ? answered.get(q.id)! : q))
    })
    await this.writeAcceptance(root, merged)
    return merged
  }

  private acceptanceSnapshotRel(file: string): string {
    return `${AGENT_LOOP_ACCEPTANCE_SNAPSHOT_DIR}/${file}`
  }

  /** レビュー Agent が書いた受け入れテストの写しを取る。ファイルが無い（書かれていない）ときは false */
  private async snapshotAcceptanceFile(root: string, file: string): Promise<boolean> {
    const content = await this.readContainedOptional(root, file)
    if (!content.trim()) return false
    return (await this.writeContainedMarkdown(root, this.acceptanceSnapshotRel(file), content)) !== null
  }

  /**
   * 受け入れテストのファイルを写しと比べ、実装 Agent が書き換えた・消したものを元に戻す。
   * （ロールバックで消えた未コミットのテストも、ここで戻る）
   */
  private async restoreAcceptanceFiles(root: string, state: LoopAcceptanceState): Promise<string[]> {
    const reverted: string[] = []
    const seen = new Set<string>()
    for (const test of state.tests) {
      if (seen.has(test.file)) continue
      seen.add(test.file)
      const snapshot = await this.readContainedOptional(root, this.acceptanceSnapshotRel(test.file))
      if (!snapshot) continue
      const current = await this.readContainedOptional(root, test.file)
      if (current === snapshot) continue
      if ((await this.writeContainedMarkdown(root, test.file, snapshot)) !== null) reverted.push(test.file)
    }
    return reverted
  }

  /** 受け入れテストを1本ずつ流す（シェルは使わず、ゲートと同じ安全な実行経路） */
  private async runAcceptanceTests(
    root: string,
    tests: readonly LoopAcceptanceTest[],
    signal: AbortSignal,
    healthUrl?: string
  ): Promise<AcceptanceRunResult[]> {
    const out: AcceptanceRunResult[] = []
    for (const test of tests) {
      if (signal.aborted) break
      const res = await this.executeDeterministicGateOnce(root, test.command, signal, healthUrl)
      if (signal.aborted) break
      out.push({ id: test.id, ok: res.ok, ...(res.outputTail ? { outputTail: res.outputTail } : {}) })
    }
    return out
  }

  private async readKnowledge(root: string): Promise<LoopExplorationKnowledge> {
    return this.withIoLock(root, async () => {
      const file = join(root, ...AGENT_LOOP_KNOWLEDGE_JSON.split('/'))
      try {
        assertContained(root, file)
        const raw = await readFileNoFollow(file, 'utf8', { maxBytes: 512 * 1024 })
        return sanitizeExplorationKnowledge(JSON.parse(raw))
      } catch {
        return createEmptyExplorationKnowledge()
      }
    })
  }

  private async writeKnowledge(root: string, knowledge: LoopExplorationKnowledge): Promise<void> {
    return this.withIoLock(root, async () => {
      const dir = join(root, ...AGENT_LOOP_DIR.split('/'))
      const jsonFile = join(root, ...AGENT_LOOP_KNOWLEDGE_JSON.split('/'))
      const mdFile = join(root, ...AGENT_LOOP_KNOWLEDGE_MD.split('/'))
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, jsonFile)
      assertContained(root, mdFile)
      await Promise.all([
        this.writeTextSafe(jsonFile, `${JSON.stringify(knowledge, null, 2)}\n`),
        this.writeTextSafe(mdFile, formatExplorationKnowledgeMarkdown(knowledge))
      ])
    })
  }

  private async persistRoundKnowledge(
    root: string,
    run: LoopRun,
    roundObj: LoopRound,
    deferredFindings?: readonly LoopFinding[]
  ): Promise<void> {
    try {
      const current = await this.readKnowledge(root)
      const next = updateExplorationKnowledge(current, run, roundObj, {
        deferredFindings,
        e2eTestFiles: roundObj.context.e2eTestFiles
      })
      await this.writeKnowledge(root, next)
    } catch {
      // 非致命
    }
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

  /** config.json の guardrails を読み直す（失敗したら直前の値のまま） */
  private async refreshGuardrails(root: string): Promise<LoopGuardrails> {
    try {
      this.guardrails = (await this.readConfig(root)).guardrails
    } catch { /* 直前の値を使う */ }
    return this.guardrails
  }

  private async writeStepPrompt(root: string, relPath: string, rawPrompt: string): Promise<void> {
    // ステップの直前に最新のガードレールを読み、保存する依頼文にも同じものを当てる（ファイルを読ませる実行方式でも効くように）
    await this.refreshGuardrails(root)
    const fileName = relPath.split('/').pop() ?? ''
    const role: GuardrailRole | null = fileName.startsWith('reviewer') ? 'reviewer'
      : fileName.startsWith('main') ? 'main'
        : fileName.startsWith('implementer') ? 'implementer'
          : fileName.startsWith('security') ? 'security'
            : null
    const withManager = role === 'reviewer' ? insertAfterFirstLine(rawPrompt, this.reviewerManagerBlock) : rawPrompt
    const prompt = role ? applyPromptGuardrails(withManager, role, this.guardrails) : rawPrompt
    try {
      const full = join(root, ...relPath.split('/'))
      const dir = join(root, ...relPath.split('/').slice(0, -1))
      await mkdirContained(dir, { root })
      assertContained(root, full)
      await this.writeTextSafe(full, prompt)
    } catch { /* 非致命 */ }
  }

  private async readContainedOptional(root: string, relPath: string): Promise<string> {
    try {
      const full = join(root, ...relPath.split('/'))
      assertContained(root, full)
      return await readFileNoFollow(full, 'utf8', { maxBytes: 512 * 1024 })
    } catch {
      return ''
    }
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
    // 長時間（30〜100ラウンド）でも runs/<id>.json が肥大化しないよう、保存時のみ長文フィールドを圧縮する（原文は各ラウンドの promptFile / diffFile に保存済み）
    const compactRun: LoopRun = {
      ...run,
      rounds: run.rounds.map((r) => ({
        ...r,
        context: {
          ...r.context,
          previousFeedbackSnippet: r.context.previousFeedbackSnippet.slice(0, 1200),
          ...(r.context.deterministicChecks
            ? {
                deterministicChecks: r.context.deterministicChecks.map((c) => (
                  c.outputTail && c.outputTail.length > 1200
                    ? { ...c, outputTail: c.outputTail.slice(c.outputTail.length - 1200) }
                    : c
                ))
              }
            : {})
        },
        ...(r.implement && r.implement.gitDiffSnippet && r.implement.gitDiffSnippet.length > AGENT_LOOP_LIMITS.maxInlineDiffChars
          ? { implement: { ...r.implement, gitDiffSnippet: r.implement.gitDiffSnippet.slice(0, AGENT_LOOP_LIMITS.maxInlineDiffChars) } }
          : {})
      }))
    }
    return this.withIoLock(root, async () => {
      const dir = join(root, ...AGENT_LOOP_RUNS_DIR.split('/'))
      const file = join(dir, `${run.id}.json`)
      await ensureGitExclude(root).catch(() => undefined)
      await mkdirContained(dir, { root })
      assertContained(root, file)
      await this.writeTextSafe(file, `${JSON.stringify(compactRun, null, 2)}\n`)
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

  private async detectDeterministicToolsAvailability(
    cwd: string
  ): Promise<Partial<Record<LoopDeterministicToolId, boolean>>> {
    if (this.deps.detectDeterministicTools) {
      return this.deps.detectDeterministicTools(cwd)
    }
    if (this.deps.runner) return {}
    return detectAvailableDeterministicTools(cwd)
  }

  private async executeDeterministicToolSuite(
    input: RunDeterministicSuiteInput
  ): Promise<LoopDeterministicCheckResult[]> {
    if (this.deps.runDeterministicTools) {
      return this.deps.runDeterministicTools(input)
    }
    // テスト環境で mock runner のみが差し込まれている場合は外部バイナリを誤って叩かない
    if (this.deps.runner) return []
    return runDeterministicToolSuite(input)
  }
}
