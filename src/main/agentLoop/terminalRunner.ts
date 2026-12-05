import { unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  AGENT_LOOP_DIR,
  buildInteractiveAgentExtraArgs,
  buildTerminalStepRequest,
  detectNetworkError,
  detectQuotaExhausted,
  type LoopRole
} from '@shared/agentLoop'
import type { TerminalCreateOptions, TerminalTabInfo, TuiAgent } from '@shared/types'
import { assertContained, mkdirContained, readFileNoFollow, writeFileNoFollow } from '../sessions/containment'
import {
  DEFAULT_STEP_TIMEOUT_MS,
  GOAL_STEP_TIMEOUT_MS,
  runHeadlessAgentStep,
  type AgentStepExecutionInput,
  type AgentStepExecutionResult,
  type AgentStepRunner
} from './runner'

const MAX_PLAIN_CAPTURE_CHARS = 200_000
const POLL_INTERVAL_MS = 600
const BOOT_WAIT_MAX_MS = 12_000
const SEND_RETRY_MAX = 12
const SEND_RETRY_INTERVAL_MS = 1500
const IDLE_AFTER_TAG_MS = 3000
const DEFAULT_IDLE_NUDGE_MS = 25_000
const DEFAULT_IDLE_FINISH_AFTER_NUDGE_MS = 35_000
const DEFAULT_MIN_WORK_BEFORE_NUDGE_MS = 15_000

export interface TerminalRunnerTimings {
  pollIntervalMs?: number
  bootWaitMaxMs?: number
  idleNudgeMs?: number
  idleFinishAfterNudgeMs?: number
  minWorkBeforeNudgeMs?: number
}

/** TerminalManager の必要最小限インターフェース（テスト容易性のため） */
export interface LoopTerminalHost {
  create(
    options: TerminalCreateOptions,
    internal?: {
      extraArgs?: readonly string[]
      ephemeral?: boolean
      onPlainData?: (plain: string) => void
      onSessionExit?: (exitCode: number) => void
    }
  ): Promise<TerminalTabInfo>
  sendReview(id: string, text: string): Promise<{ ok: boolean; message: string; submitted?: boolean }>
  agentState(id: string): Promise<{ kind: string; state: string; agent: TuiAgent | null }>
  close(id: string, options?: { endRemote?: boolean }): void
}

function closingTagForRole(role: LoopRole): string {
  if (role === 'main') return '</ferret_triage>'
  if (role === 'implementer') return '</ferret_fix>'
  return '</ferret_verdict>'
}

function isValidJsonObject(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    const parsed = JSON.parse(trimmed) as unknown
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
  } catch {
    return false
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function readContainedText(root: string, relPath: string | undefined): Promise<string> {
  if (!relPath) return ''
  const abs = join(root, ...relPath.split('/'))
  try {
    assertContained(root, abs)
    return await readFileNoFollow(abs, 'utf8', { maxBytes: 512 * 1024 })
  } catch {
    return ''
  }
}

/**
 * 本物の内蔵ターミナル（node-pty + xterm.js）で Agent CLI を起動し、依頼を流し込んで完了まで見守るランナー。
 *
 * - 実行中の思考・ツール呼び出し・Chrome 操作・ファイル編集がそのままターミナルにリアルタイム表示される。
 * - ユーザーがそのままターミナルへ直接入力（ログイン・承認・追加指示）することもできる。
 * - `executionEngine === 'headless'` またはターミナル未準備時はストリーム対応の `runHeadlessAgentStep` へフォールバック。
 */
export function createTerminalAgentStepRunner(
  getTerminals: () => LoopTerminalHost | null,
  fallback: AgentStepRunner = runHeadlessAgentStep,
  timings: TerminalRunnerTimings = {}
): AgentStepRunner {
  const pollIntervalMs = timings.pollIntervalMs ?? POLL_INTERVAL_MS
  const bootWaitMaxMs = timings.bootWaitMaxMs ?? BOOT_WAIT_MAX_MS
  const idleNudgeMs = timings.idleNudgeMs ?? DEFAULT_IDLE_NUDGE_MS
  const idleFinishAfterNudgeMs = timings.idleFinishAfterNudgeMs ?? DEFAULT_IDLE_FINISH_AFTER_NUDGE_MS
  const minWorkBeforeNudgeMs = timings.minWorkBeforeNudgeMs ?? DEFAULT_MIN_WORK_BEFORE_NUDGE_MS

  return async (input: AgentStepExecutionInput): Promise<AgentStepExecutionResult> => {
    const terminals = input.executionEngine === 'headless' ? null : getTerminals()
    if (!terminals) return fallback(input)

    const started = Date.now()
    if (input.signal.aborted) {
      return { output: '', stderr: 'Aborted before start', exitCode: null, durationMs: 0, aborted: true, timedOut: false }
    }

    const extra = buildInteractiveAgentExtraArgs({
      agent: input.agent,
      role: input.role,
      model: input.model,
      extraArgs: input.extraArgs,
      useChrome: input.useChrome,
      useGoalCommand: input.useGoalCommand
    })
    if (!extra.ok) throw new Error(extra.error)

    const promptRel = input.promptFile || `${AGENT_LOOP_DIR}/tmp-${input.role}-prompt.md`
    const resultRel = input.resultFile || `${AGENT_LOOP_DIR}/tmp-${input.role}-result.json`
    const promptAbs = join(input.cwd, ...promptRel.split('/'))
    const resultAbs = join(input.cwd, ...resultRel.split('/'))
    assertContained(input.cwd, promptAbs)
    assertContained(input.cwd, resultAbs)
    await mkdirContained(dirname(promptAbs), { root: input.cwd })
    await mkdirContained(dirname(resultAbs), { root: input.cwd })
    await writeFileNoFollow(promptAbs, input.prompt)
    await unlink(resultAbs).catch(() => undefined)

    const requestLine = buildTerminalStepRequest({
      role: input.role,
      agent: input.agent,
      promptFile: promptRel,
      resultFile: resultRel,
      reportFile: input.reportFile,
      useGoalCommand: input.useGoalCommand
    })

    let plainOutput = ''
    let lastDataAt = Date.now()
    let exited = false
    let exitCode: number | null = null
    let settled = false
    let aborted = false
    let timedOut = false
    let quotaMessage: string | null = null
    let ptyId: string | null = null
    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => { resolveDone = resolve })

    const finish = () => {
      if (settled) return
      settled = true
      resolveDone()
    }

    const tab = await terminals.create(
      {
        size: { cols: 120, rows: 30 },
        cwd: input.cwd,
        agent: input.agent,
        title: `Agent Loop · ${input.role} (${input.agent})`
      },
      {
        extraArgs: extra.args,
        ephemeral: true,
        onPlainData: (plain) => {
          lastDataAt = Date.now()
          const next = plainOutput + plain
          plainOutput = next.length > MAX_PLAIN_CAPTURE_CHARS
            ? next.slice(next.length - MAX_PLAIN_CAPTURE_CHARS)
            : next
          input.onChunk?.(plain)
        },
        onSessionExit: (code) => {
          exited = true
          exitCode = code
          finish()
        }
      }
    )
    ptyId = tab.id
    input.onPtyReady?.(tab.id)

    const sendRequestNow = async (): Promise<boolean> => {
      if (!ptyId || exited || settled || input.signal.aborted) return false
      const res = await terminals.sendReview(ptyId, requestLine).catch(() => ({ ok: false, message: 'send failed' }))
      return res.ok
    }

    input.registerControls?.({
      completeNow: () => finish(),
      resendPrompt: async () => { await sendRequestNow() }
    })

    const onAbort = () => {
      aborted = true
      finish()
    }
    input.signal.addEventListener('abort', onAbort, { once: true })

    const timeoutMs = input.timeoutMs ?? (input.useGoalCommand ? GOAL_STEP_TIMEOUT_MS : DEFAULT_STEP_TIMEOUT_MS)
    const timer = setTimeout(() => {
      timedOut = true
      finish()
    }, timeoutMs)
    timer.unref?.()

    // 1. Agent の起動を待ってから依頼を自動送信する
    let requestSentAt: number | null = null
    let postSendStartIdx = 0
    const deliverLoop = (async () => {
      const bootDeadline = Date.now() + bootWaitMaxMs
      await sleep(Math.min(900, bootWaitMaxMs), input.signal)
      while (!settled && !exited && !input.signal.aborted && Date.now() < bootDeadline) {
        const st = await terminals.agentState(tab.id).catch(() => ({ kind: 'unknown', state: 'unknown', agent: null }))
        const quietMs = Date.now() - lastDataAt
        if (st.kind !== 'unknown' && (st.state === 'idle' || (plainOutput.length > 20 && quietMs >= 700))) {
          break
        }
        await sleep(Math.min(300, pollIntervalMs), input.signal)
      }
      for (let attempt = 0; attempt < SEND_RETRY_MAX && !settled && !exited && !input.signal.aborted; attempt++) {
        const idxBeforeSend = plainOutput.length
        const ok = await sendRequestNow()
        if (ok) {
          requestSentAt = Date.now()
          postSendStartIdx = idxBeforeSend
          break
        }
        await sleep(SEND_RETRY_INTERVAL_MS, input.signal)
      }
    })()

    // 2. 完了条件を監視（結果 JSON ファイル出力 / 終了タグ＋アイドル / アイドル放置の自動催促＆安全完了 / プロセス終了 / 手動完了）
    const tag = closingTagForRole(input.role)
    let tagIdleSince: number | null = null
    let idleWithoutResultSince: number | null = null
    let nudgedForResult = false
    let stableResultText = ''
    let stableResultCount = 0

    const watchLoop = (async () => {
      while (!settled && !exited && !input.signal.aborted) {
        await sleep(pollIntervalMs, input.signal)
        if (settled || exited || input.signal.aborted) break

        // A. 結果 JSON ファイルが有効な JSON として書き出されたか
        const resultText = await readContainedText(input.cwd, resultRel)
        if (resultText && isValidJsonObject(resultText)) {
          if (resultText === stableResultText) {
            stableResultCount += 1
            if (stableResultCount >= 1) {
              finish()
              break
            }
          } else {
            stableResultText = resultText
            stableResultCount = 0
          }
          continue
        }

        // A2. クォータ枯渇・利用上限エラーが出たら催促やタイムアウト待ちをせず即座に終了する
        const postSendOutput = plainOutput.slice(Math.min(postSendStartIdx, plainOutput.length))
        const quotaHit = detectQuotaExhausted(postSendOutput)
        if (quotaHit) {
          // 折り返し行（例: "Resets in 95h24m53s."）が揃うまでごく短時間だけ待って完全なメッセージを回収
          await sleep(Math.min(1800, Math.max(40, pollIntervalMs * 2)), input.signal)
          const refined = detectQuotaExhausted(plainOutput.slice(Math.min(postSendStartIdx, plainOutput.length)))
          quotaMessage = refined || quotaHit
          finish()
          break
        }

        const st = await terminals.agentState(tab.id).catch(() => ({ kind: 'unknown', state: 'unknown', agent: null }))
        const now = Date.now()

        // B. ターミナル出力に終了タグが現れ、Agent がアイドル状態に戻ったか
        if (plainOutput.includes(tag)) {
          if (st.state === 'idle' || (now - lastDataAt >= IDLE_AFTER_TAG_MS)) {
            if (tagIdleSince === null) tagIdleSince = now
            else if (now - tagIdleSince >= IDLE_AFTER_TAG_MS) {
              finish()
              break
            }
          } else {
            tagIdleSince = null
          }
          continue
        }

        // C. 作業後に結果 JSON を書き忘れたままアイドル状態に留まった場合は1回だけ自動催促し、それでもアイドルなら完了へ進める
        const workedLongEnough = requestSentAt !== null && (now - requestSentAt >= minWorkBeforeNudgeMs) && plainOutput.trim().length > 200
        if (workedLongEnough && st.kind !== 'unknown' && st.state === 'idle' && (now - lastDataAt >= Math.min(5000, idleNudgeMs))) {
          if (idleWithoutResultSince === null) {
            idleWithoutResultSince = now
          } else if (!nudgedForResult && now - idleWithoutResultSince >= idleNudgeMs) {
            nudgedForResult = true
            idleWithoutResultSince = now
            const nudgeLine = `Please wrap up this step now: write the valid JSON result to "${resultRel}" and print the closing ${tag} block.`
            await terminals.sendReview(tab.id, nudgeLine).catch(() => undefined)
          } else if (nudgedForResult && now - idleWithoutResultSince >= idleFinishAfterNudgeMs) {
            finish()
            break
          }
        } else {
          idleWithoutResultSince = null
        }
      }
    })()

    try {
      await donePromise
      await Promise.race([Promise.allSettled([deliverLoop, watchLoop]), sleep(200)])

      const resultText = await readContainedText(input.cwd, resultRel)
      const reportText = input.reportFile ? await readContainedText(input.cwd, input.reportFile) : ''
      const hasValidResult = Boolean(resultText && isValidJsonObject(resultText))
      const postOutput = plainOutput.slice(Math.min(postSendStartIdx, plainOutput.length))
      if (!quotaMessage && !aborted && !hasValidResult) {
        quotaMessage = detectQuotaExhausted(postOutput)
      }
      const networkError = !quotaMessage && !aborted && !hasValidResult
        ? (detectNetworkError(postOutput) || undefined)
        : undefined
      const finalOutput = resultText.trim() || plainOutput.trim() || reportText.trim()

      return {
        output: finalOutput,
        stderr: '',
        exitCode: exited ? exitCode : 0,
        durationMs: Date.now() - started,
        aborted,
        timedOut,
        ...(quotaMessage ? { quotaExhausted: true, quotaMessage } : {}),
        ...(networkError ? { networkError } : {})
      }
    } finally {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', onAbort)
      if (ptyId && !exited) {
        try { terminals.close(ptyId) } catch { /* 既に閉じている（想定内） */ }
      }
    }
  }
}
