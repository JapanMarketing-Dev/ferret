import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { defaultLaunchConfig, findCustomAgent, isBuiltinAgent } from '@shared/agentCatalog'
import {
  AGENT_LOOP_LIMITS,
  applyGoalCommand,
  buildHeadlessAgentArgv,
  detectNetworkError,
  detectQuotaExhausted,
  parseStreamJsonLine,
  type LoopExecutionEngine,
  type LoopRole
} from '@shared/agentLoop'
import { tokenizeStartupCommand } from '@shared/agentLaunch'
import { DECISION_ENV_PREFIXES } from '@shared/decision'
import type { AgentPreferences, TuiAgent } from '@shared/types'
import { searchDirs } from '../agentDetection'
import { resolveTrustedExecutable, windowsSearchPathEnv } from '../agentExecutable'
import { resolveAgentEnvForAccount } from '../accounts'
import { currentSettings } from '../settings'
import { isInheritedAgentSessionEnv } from '../inheritedAgentEnv'
import { resolveSpawn } from '../platform/windowsSpawn'
import { windowsTreeKillCommand } from '../platform/windowsTreeKill'
import { defaultLocaleEnv, isHostTerminalEnv, stripAppImagePaths } from '../terminalEnv'

const execFileAsync = promisify(execFile)

/** 1ステップ（1つの Agent 実行）の上限時間（既定 45 分。/goal 有効時は 120 分） */
export const DEFAULT_STEP_TIMEOUT_MS = 45 * 60 * 1000
export const GOAL_STEP_TIMEOUT_MS = 120 * 60 * 1000
/** stdout+stderr をメモリに保持する上限（文字数） */
const MAX_CAPTURE_CHARS = 200_000

export interface AgentStepControls {
  completeNow: () => void
  resendPrompt: () => Promise<void>
}

export interface AgentStepExecutionInput {
  agent: TuiAgent
  role: LoopRole
  model: string
  extraArgs: string
  prompt: string
  cwd: string
  agentsPrefs: AgentPreferences
  extraEnv?: Record<string, string>
  useChrome?: boolean
  useGoalCommand?: boolean
  executionEngine?: LoopExecutionEngine
  /** プロンプトを保存した相対パス（.ferret/agent-loop/...） */
  promptFile?: string
  /** 結果 JSON の保存先相対パス（.ferret/agent-loop/...） */
  resultFile?: string
  /** Markdown レポートの保存先相対パス（任意） */
  reportFile?: string
  timeoutMs?: number
  signal: AbortSignal
  onChunk?: (chunk: string) => void
  /** 実ターミナル（PTY）を起動した直後に PTY ID を通知する */
  onPtyReady?: (ptyId: string) => void
  /** 実行中のステップを手動完了・プロンプト再送するためのハンドルを登録する */
  registerControls?: (controls: AgentStepControls) => void
}

export interface AgentStepExecutionResult {
  output: string
  stderr: string
  exitCode: number | null
  durationMs: number
  aborted: boolean
  timedOut: boolean
  /** クォータ枯渇・利用上限到達を検出して即時停止したか */
  quotaExhausted?: boolean
  /** クォータ枯渇メッセージ（リセット予定時刻等を含む） */
  quotaMessage?: string
  /** ネットワーク切断・通信不能エラーメッセージ（任意） */
  networkError?: string
}

export type AgentStepRunner = (input: AgentStepExecutionInput) => Promise<AgentStepExecutionResult>

/** プロジェクトに不要な環境変数・APIキー・親セッションの印を外してサブスク CLI 専用のクリーンな env を作る */
function sanitizedStepEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    if ([
      'ELECTRON_RUN_AS_NODE',
      'NODE_OPTIONS',
      'OPENAI_API_KEY',
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'CLAUDE_API_KEY',
      'CODEX_API_KEY'
    ].includes(key)) continue
    if (isInheritedAgentSessionEnv(key, value)) continue
    if (DECISION_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue
    if (key.startsWith('FERRET_AGENT_')) continue
    if (isHostTerminalEnv(key)) continue
    env[key] = value
  }
  if (process.platform === 'linux') stripAppImagePaths(env, process.env.APPDIR)
  Object.assign(env, defaultLocaleEnv(env, process.platform))
  return { ...env, ...extra, ...windowsSearchPathEnv() }
}

/** 子プロセスとそのプロセスグループを OS に応じて確実に終了する */
function killChildTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return
  if (process.platform === 'win32') {
    const cmd = windowsTreeKillCommand(pid, process.env.SystemRoot)
    if (cmd) {
      void execFileAsync(cmd.file, cmd.args, { timeout: 5000, windowsHide: true }).catch(() => undefined)
    }
    return
  }
  try {
    // detached: true でプロセスグループを作っているので負の PID でグループごと止める
    process.kill(-pid, 'SIGTERM')
  } catch {
    try { process.kill(pid, 'SIGTERM') } catch { /* 既に終了済み */ }
  }
}

/** 設定（組み込み／カスタム）からコマンド名とサブコマンドを取り出す */
function resolveConfiguredCommand(agent: TuiAgent, prefs: AgentPreferences): { head: string; tail: string[] } | { error: string } {
  const rawCommand = isBuiltinAgent(agent)
    ? (prefs.launch[agent]?.command?.trim() || defaultLaunchConfig(agent).command)
    : (findCustomAgent(prefs, agent)?.command?.trim() || '')
  if (!rawCommand) return { error: `No executable configured for agent "${agent}"` }
  const parsed = tokenizeStartupCommand(rawCommand, process.platform === 'win32' ? 'literal' : 'escape')
  if (!parsed.ok) return { error: parsed.error }
  if (parsed.tokens.length === 0) return { error: `Empty command for agent "${agent}"` }
  return { head: parsed.tokens[0]!, tail: parsed.tokens.slice(1) }
}

/**
 * 1つの役割（Reviewer / Implementer / Security）を、独立した子プロセス（別 Agent）として実行する。
 * - `resolveTrustedExecutable` でプロジェクト外の絶対パスだけを解決（プロジェクト内バイナリを実行しない）
 * - `shell: false` かつプロンプトは stdin で渡す（コマンドインジェクションとコマンド長制限を回避）
 */
export const runHeadlessAgentStep: AgentStepRunner = async (input) => {
  const started = Date.now()
  if (input.signal.aborted) {
    return { output: '', stderr: 'Aborted before start', exitCode: null, durationMs: 0, aborted: true, timedOut: false }
  }

  const cmd = resolveConfiguredCommand(input.agent, input.agentsPrefs)
  if ('error' in cmd) {
    throw new Error(cmd.error)
  }

  const activeAccountId = input.agent === 'claude' || input.agent === 'codex'
    ? (currentSettings().agentAccounts?.[input.agent]?.activeAccountId ?? null)
    : null
  const accountEnv = input.agent === 'claude' || input.agent === 'codex'
    ? resolveAgentEnvForAccount(input.agent, activeAccountId)
    : {}
  const env = sanitizedStepEnv({ ...accountEnv, ...(input.extraEnv ?? {}) })

  // 信頼できる絶対パスを解決する（プロジェクトのフォルダ内の同名実行ファイルは使わない）
  const dirs = process.platform === 'win32' ? undefined : await searchDirs().catch(() => undefined)
  const trusted = await resolveTrustedExecutable(cmd.head, { env, cwd: input.cwd, dirs })
  if (!trusted.ok) {
    throw new Error(`Agent CLI "${cmd.head}" (${input.agent}) is not available (${trusted.reason}). Install it or configure its path in Settings.`)
  }

  // Codex の場合は -o で最終メッセージを確実に回収するため一時フォルダを用意
  let tempDir: string | null = null
  let lastMessageFile: string | undefined
  if (input.agent === 'codex') {
    tempDir = await mkdtemp(join(tmpdir(), 'ferret-loop-codex-'))
    lastMessageFile = join(tempDir, 'last-message.txt')
  }

  try {
    const wantStreamJson = input.agent === 'claude' || input.agent === 'antigravity'
    const built = buildHeadlessAgentArgv({
      agent: input.agent,
      role: input.role,
      model: input.model,
      extraArgs: input.extraArgs,
      skipPermissions: !!input.agentsPrefs.skipPermissions,
      commandTail: cmd.tail,
      outputLastMessageFile: lastMessageFile,
      useChrome: !!input.useChrome,
      useGoalCommand: !!input.useGoalCommand,
      streamJson: wantStreamJson
    })
    if (!built.ok) throw new Error(built.error)

    const resolved = resolveSpawn(trusted.path, built.argv, env)
    input.onChunk?.(`$ ${cmd.head} ${built.argv.join(' ')}\n`)
    const child = spawn(resolved.file, resolved.args, {
      cwd: input.cwd,
      env: resolved.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
      ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
    })

    let stdout = ''
    let stderr = ''
    let streamLineBuf = ''
    let streamAssistantText = ''
    let streamFinalText = ''
    let aborted = false
    let timedOut = false
    let quotaMessage: string | null = null

    const checkQuota = (text: string) => {
      if (quotaMessage || aborted || timedOut) return
      const hit = detectQuotaExhausted(text)
      if (hit) {
        quotaMessage = hit
        killChildTree(child.pid)
      }
    }

    const appendBounded = (buf: string, chunk: string): string => {
      const next = buf + chunk
      return next.length > MAX_CAPTURE_CHARS ? next.slice(next.length - MAX_CAPTURE_CHARS) : next
    }

    const processStreamLine = (line: string) => {
      const evt = parseStreamJsonLine(line)
      if (!evt) {
        if (line.trim() && !line.trim().startsWith('{')) input.onChunk?.(`${line}\n`)
        return
      }
      if (evt.display) input.onChunk?.(evt.display)
      if (evt.assistantDelta) streamAssistantText = appendBounded(streamAssistantText, evt.assistantDelta)
      if (evt.finalText) streamFinalText = evt.finalText
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout = appendBounded(stdout, chunk)
      if (built.streamJson) {
        streamLineBuf += chunk
        const lines = streamLineBuf.split(/\r?\n/)
        streamLineBuf = lines.pop() ?? ''
        for (const line of lines) processStreamLine(line)
      } else {
        input.onChunk?.(chunk)
      }
      checkQuota(stdout)
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr = appendBounded(stderr, chunk)
      input.onChunk?.(chunk)
      checkQuota(stderr)
    })

    const onAbort = () => {
      aborted = true
      killChildTree(child.pid)
    }
    input.signal.addEventListener('abort', onAbort, { once: true })

    const timeoutMs = input.timeoutMs ?? (input.useGoalCommand ? GOAL_STEP_TIMEOUT_MS : DEFAULT_STEP_TIMEOUT_MS)
    const timer = setTimeout(() => {
      timedOut = true
      killChildTree(child.pid)
    }, timeoutMs)
    timer.unref?.()

    // stdin 経由でプロンプトを送って EOF（/goal 対応 Agent には先頭に /goal を付ける）
    const finalPrompt = applyGoalCommand(input.prompt, input.agent, !!input.useGoalCommand)
    child.stdin?.on('error', () => { /* 子が先に終了したときの EPIPE は無視 */ })
    child.stdin?.end(finalPrompt, 'utf8')

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code) => resolve(code))
    }).finally(() => {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', onAbort)
    })

    if (built.streamJson && streamLineBuf.trim()) {
      processStreamLine(streamLineBuf)
    }

    let finalOutput = built.streamJson
      ? (streamFinalText || streamAssistantText || stdout)
      : stdout
    if (lastMessageFile) {
      const saved = await readFile(lastMessageFile, 'utf8').catch(() => '')
      if (saved.trim()) finalOutput = saved
    }
    if (input.resultFile) {
      const resultAbs = join(input.cwd, ...input.resultFile.split('/'))
      const resultText = await readFile(resultAbs, 'utf8').catch(() => '')
      if (resultText.trim()) finalOutput = resultText.trim()
    }
    if (!finalOutput.trim() && stderr.trim()) {
      finalOutput = stderr.slice(-AGENT_LOOP_LIMITS.maxLiveLogChars)
    }

    if (!quotaMessage && !aborted) {
      quotaMessage = detectQuotaExhausted(stderr) || detectQuotaExhausted(finalOutput)
    }
    const networkError = !quotaMessage && !aborted && exitCode !== 0
      ? (detectNetworkError(stderr) || detectNetworkError(finalOutput) || undefined)
      : undefined

    return {
      output: finalOutput,
      stderr,
      exitCode,
      durationMs: Date.now() - started,
      aborted,
      timedOut,
      ...(quotaMessage ? { quotaExhausted: true, quotaMessage } : {}),
      ...(networkError ? { networkError } : {})
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
