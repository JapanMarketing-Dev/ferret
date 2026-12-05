import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const execFileAsync = promisify(execFile)
import {
  AGENT_LOOP_LESSONS_FILE,
  DEFAULT_AGENT_LOOP_CONFIG,
  detectNetworkError,
  detectQuotaExhausted,
  findingsFromDeterministicChecks,
  formatDeterministicChecksMarkdown,
  isLoopRunning,
  parseLighthouseReportJson,
  selectPrioritizedFindingsBatch,
  type AgentLoopState,
  type LoopDeterministicCheckResult,
  type LoopLiveLog,
  type LoopRole
} from '@shared/agentLoop'
import { e2eTerminalEnv, renderE2EConfigTs, sanitizeE2ETestingPreferences } from '@shared/e2eSettings'
import { DEFAULT_AGENT_PREFERENCES, type Project } from '@shared/types'
import { detectDefaultVerifyCommand, summarizeCrossProjectFeedback } from '../../src/main/agentLoop/context'
import { parseAgyModelsOutput, parseClaudeSettingsModels, parseCodexModelsCache } from '../../src/main/agentLoop/models'
import { AgentLoopService } from '../../src/main/agentLoop/service'
import { cleanupObsoleteSkills, syncAgentLoopSkill } from '../../src/main/agentLoop/skill'
import { createTerminalAgentStepRunner, type LoopTerminalHost } from '../../src/main/agentLoop/terminalRunner'
import { AGENT_LOOP_SKILL_NAME, isAgentLoopSkill } from '@shared/agentLoopSkill'
import { VISUAL_REVIEW_SKILL_MARKER, VISUAL_REVIEW_SKILL_NAME } from '@shared/visualReviewSkill'
import { VALUE_USECASE_SKILL_MARKER, VALUE_USECASE_SKILL_NAME } from '@shared/valueUseCaseSkill'
import { DESIGN_SYSTEM_SKILL_MARKER, DESIGN_SYSTEM_SKILL_NAME } from '@shared/designSystemSkill'
import type { AgentStepExecutionInput, AgentStepExecutionResult } from '../../src/main/agentLoop/runner'

const tempDirs: string[] = []

async function makeWorkspace(): Promise<{ root: string; project: Project }> {
  const root = await mkdtemp(join(tmpdir(), 'ferret-agent-loop-test-'))
  tempDirs.push(root)
  const project: Project = {
    id: 'proj-1',
    name: 'DemoProduct',
    folderPath: root,
    urls: [
      { id: 'u1', label: 'local', url: 'http://localhost:3000' },
      { id: 'u2', label: 'T3 Code', url: 'https://t3.codes/', purpose: 'reference' }
    ]
  }
  return { root, project }
}

async function waitForStatus(
  service: AgentLoopService,
  predicate: (state: AgentLoopState) => boolean,
  timeoutMs = 8000
): Promise<AgentLoopState> {
  const deadline = Date.now() + timeoutMs
  let last: AgentLoopState | null = null
  while (Date.now() < deadline) {
    last = await service.getState()
    if (predicate(last)) return last
    const errored = last.runs.find((r) => r.status === 'error')
    if (errored) throw new Error(`AgentLoopService entered error state: ${errored.error ?? 'unknown'}`)
    await new Promise((r) => setTimeout(r, 20))
  }
  const latest = last?.runs[0]
  throw new Error(`Timed out waiting for AgentLoopService state (status=${latest?.status ?? 'none'}, error=${latest?.error ?? 'none'})`)
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('AgentLoopService（別 Agent によるレビュー → 実装 → 再レビュー → セキュリティの自律ループ）', () => {
  it('Fable レビュー(要修正) → Gemini 4 Neon 実装 → Fable 再レビュー(OK) → Codex セキュリティ(OK) で完了し、スクショと教訓が残る', async () => {
    const { root, project } = await makeWorkspace()
    const calls: Array<{ role: LoopRole; agent: string; model: string; prompt: string }> = []

    const runner = async (input: AgentStepExecutionInput): Promise<AgentStepExecutionResult> => {
      calls.push({ role: input.role, agent: input.agent, model: input.model, prompt: input.prompt })
      if (input.role === 'reviewer') {
        const reviewCount = calls.filter((c) => c.role === 'reviewer').length
        if (reviewCount === 1) {
          return {
            output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":62,"summary":"Console error on checkout","findings":[{"id":"F1","severity":"high","category":"error","title":"Fix checkout TypeError","detail":"Null reference","acceptanceCriteria":"Zero console errors"}],"lessons":["Always guard null checkout state"]}</ferret_verdict>',
            stderr: '',
            exitCode: 0,
            durationMs: 25,
            aborted: false,
            timedOut: false
          }
        }
        return {
          output: '<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"All value criteria proven","findings":[],"lessons":[]}</ferret_verdict>',
          stderr: '',
          exitCode: 0,
          durationMs: 20,
          aborted: false,
          timedOut: false
        }
      }
      if (input.role === 'implementer') {
        return {
          output: '<ferret_fix>{"summary":"Fixed null checkout guard","filesChanged":["src/checkout.ts"],"testsRun":"pnpm test:unit passed"}</ferret_fix>',
          stderr: '',
          exitCode: 0,
          durationMs: 30,
          aborted: false,
          timedOut: false
        }
      }
      return {
        output: '<ferret_verdict>{"verdict":"ok","summary":"No security issues found","findings":[],"lessons":[]}</ferret_verdict>',
        stderr: '',
        exitCode: 0,
        durationMs: 15,
        aborted: false,
        timedOut: false
      }
    }

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      captureActiveBrowser: async () => ({ jpeg: Buffer.from([0xff, 0xd8, 0xff]), url: 'http://localhost:3000', title: 'Demo App' }),
      captureBenchmarkUrl: async () => ({ jpeg: Buffer.from([0xff, 0xd8, 0xfe]), title: 'T3 Code' }),
      getBrowserErrors: () => [{ id: 'err-1', at: '2026-12-04T09:00:00Z', kind: 'console-error', message: 'TypeError: checkout is null' }],
      emitState: () => undefined,
      emitLog: () => undefined,
      runner
    })

    await service.start({ goal: 'Prove checkout flow value', useMainAgentTriage: false, autoCaptureBenchmarks: true, securityMode: 'on-approve' })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    expect(calls.map((c) => `${c.role}:${c.agent}:${c.model}`)).toEqual([
      'reviewer:claude:fable',
      'implementer:antigravity:gemini-4-neon-high',
      'reviewer:claude:fable',
      'security:codex:gpt-daybreak-blue-latest'
    ])
    expect(run.rounds).toHaveLength(2)
    expect(run.rounds[0]!.context.appShots).toHaveLength(1)
    expect(run.rounds[0]!.context.benchmarkShots).toHaveLength(1)
    expect(run.rounds[0]!.context.errors).toHaveLength(1)
    expect(run.rounds[1]!.review?.valueProofScore).toBe(95)
    expect(run.rounds[1]!.security?.verdict).toBe('ok')

    // 教訓が lessons.md に保存され、次のループに引き継がれる
    const lessons = await readFile(join(root, ...AGENT_LOOP_LESSONS_FILE.split('/')), 'utf8')
    expect(lessons).toContain('Always guard null checkout state')
    // 指摘（作業項目）は教訓に入れず knowledge.md で追跡する
    expect(lessons).not.toContain('Fix checkout TypeError')

    // 2回目のループを実行すると、前回の教訓が Reviewer プロンプトに自動で入る
    calls.length = 0
    const started2 = await service.start({ goal: 'Second pass' })
    const secondId = started2.activeRunId!
    await waitForStatus(service, (s) => {
      const r = s.runs.find((x) => x.id === secondId)
      return !!r && !isLoopRunning(r.status)
    })
    expect(calls[0]!.prompt).toContain('Always guard null checkout state')
  })

  it('セキュリティ監査(Codex)で指摘が出たら Implementer に戻して再レビュー→再監査までループする', async () => {
    const { root, project } = await makeWorkspace()
    const sequence: string[] = []
    let secPasses = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        sequence.push(`${input.role}:${input.agent}`)
        if (input.role === 'reviewer') {
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":90,"summary":"Value OK","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'security') {
          secPasses++
          if (secPasses === 1) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","summary":"XSS found","findings":[{"id":"S1","severity":"critical","category":"security","title":"Escape user HTML","detail":"innerHTML used"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","summary":"XSS fixed","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        return {
          output: '<ferret_fix>{"summary":"Replaced innerHTML with textContent","filesChanged":["src/view.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Verify security loop', useMainAgentTriage: false, securityMode: 'on-approve' })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    expect(done.runs[0]!.rounds).toHaveLength(2)
    expect(sequence).toEqual([
      'reviewer:claude',
      'security:codex',
      'implementer:antigravity',
      'reviewer:claude',
      'security:codex'
    ])
  })

  it('supervised モードではレビュー後に確認待ちで止まり、ステアリング指示を添えて続行・完了できる', async () => {
    const { root, project } = await makeWorkspace()
    const prompts: string[] = []
    let reviewStep = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        prompts.push(input.prompt)
        if (input.role === 'reviewer') {
          reviewStep++
          return {
            output: reviewStep === 1
              ? '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":55,"summary":"Needs polish","findings":[{"id":"F1","severity":"medium","category":"ui","title":"Spacing","detail":"Tighten spacing"}]}</ferret_verdict>'
              : '<ferret_verdict>{"verdict":"ok","valueProofScore":96,"summary":"Looks great","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        return {
          output: '<ferret_fix>{"summary":"Tightened spacing","filesChanged":["src/ui.css"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Supervised check', executionMode: 'supervised', securityMode: 'off', useMainAgentTriage: false })
    const paused = await waitForStatus(service, (s) => s.runs[0]?.status === 'awaiting_approval')
    const runId = paused.runs[0]!.id
    expect(paused.runs[0]!.pendingNext).toBe('implement')

    await service.continueRun(runId, 'Also align the primary button right')
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    expect(done.runs[0]!.steeringNotes[0]?.text).toBe('Also align the primary button right')
    expect(prompts[1]).toContain('Also align the primary button right')
  })

  it('上限ラウンド（maxRounds）に達したら max_rounds で終了する', async () => {
    const { root, project } = await makeWorkspace()
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          return {
            output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":40,"summary":"Still broken","findings":[{"id":"F1","severity":"high","category":"bug","title":"Bug","detail":"Still fails"}]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 5, aborted: false, timedOut: false
          }
        }
        return {
          output: '<ferret_fix>{"summary":"Tried fix","filesChanged":[]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 5, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Loop cap test', maxRounds: 2, securityMode: 'off', useMainAgentTriage: false })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'max_rounds')
    expect(done.runs[0]!.rounds).toHaveLength(2)
  })

  it('parallel モードでは 1.レビュー と 3.セキュリティ を同時並列実行し、両方の指摘をまとめて 2.実装 へ渡す', async () => {
    const { root, project } = await makeWorkspace()
    let inflight = 0
    let maxInflight = 0
    let maxConcurrentLogs = 0
    const implPrompts: string[] = []
    let reviewCount = 0
    let secCount = 0
    let seenReviewAndSecStatus = false

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: (s) => {
        if (s.runs[0]?.status === 'reviewing_and_security') seenReviewAndSecStatus = true
      },
      emitLog: () => undefined,
      emitLogs: (logs: LoopLiveLog[]) => {
        if (logs.length > maxConcurrentLogs) maxConcurrentLogs = logs.length
      },
      runner: async (input) => {
        if (input.role === 'reviewer' || input.role === 'security') {
          inflight++
          if (inflight > maxInflight) maxInflight = inflight
          input.onChunk?.(`running ${input.role}\n`)
          await new Promise((r) => setTimeout(r, 35))
          inflight--
          if (input.role === 'reviewer') {
            reviewCount++
            if (reviewCount === 1) {
              return {
                output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":65,"summary":"UI gap","findings":[{"id":"F1","severity":"high","category":"ui","title":"Fix header spacing","detail":"Misaligned"}]}</ferret_verdict>',
                stderr: '', exitCode: 0, durationMs: 35, aborted: false, timedOut: false
              }
            }
            return {
              output: '<ferret_verdict>{"verdict":"ok","valueProofScore":96,"summary":"UI fixed","findings":[]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 20, aborted: false, timedOut: false
            }
          }
          // security
          secCount++
          if (secCount === 1) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","summary":"SQLi risk","findings":[{"id":"S1","severity":"critical","category":"security","title":"Parameterize query","detail":"Raw string concat"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 35, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","summary":"Secure","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 20, aborted: false, timedOut: false
          }
        }
        implPrompts.push(input.prompt)
        return {
          output: '<ferret_fix>{"summary":"Fixed UI and SQLi","filesChanged":["src/header.tsx","src/db.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 15, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: '/goal Parallel review & security', securityMode: 'parallel', useMainAgentTriage: false })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    expect(maxInflight).toBe(2)
    expect(maxConcurrentLogs).toBe(2)
    expect(seenReviewAndSecStatus).toBe(true)
    expect(run.goal).toBe('Parallel review & security')
    expect(run.useGoalCommand).toBe(true)
    expect(run.rounds).toHaveLength(2)
    expect(implPrompts).toHaveLength(1)
    expect(implPrompts[0]).toContain('Fix header spacing')
    expect(implPrompts[0]).toContain('Parameterize query')
  })

  it('プロジェクトの visual-review フィードバックと useChrome / useGoalCommand が Reviewer に渡される', async () => {
    const { root, project } = await makeWorkspace()
    const vrDir = join(root, '.ferret', 'visual-review')
    await mkdir(vrDir, { recursive: true })
    await writeFile(join(vrDir, 'plan-1.json'), JSON.stringify({
      title: 'Header review',
      createdAt: '2026-12-01T00:00:00Z',
      responses: [{ action: 'feedback', at: '2026-12-01T00:00:00Z', text: '余計なデモバナーを消してください' }]
    }), 'utf8')

    const seen: Array<{ role: LoopRole; useChrome?: boolean; useGoalCommand?: boolean; prompt: string }> = []
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        seen.push({ role: input.role, useChrome: input.useChrome, useGoalCommand: input.useGoalCommand, prompt: input.prompt })
        return {
          output: '<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"All good","findings":[]}</ferret_verdict>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Check feedback', securityMode: 'off', useChrome: true, useGoalCommand: true, useMainAgentTriage: false })
    await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')

    expect(seen).toHaveLength(1)
    expect(seen[0]!.useChrome).toBe(true)
    expect(seen[0]!.useGoalCommand).toBe(true)
    expect(seen[0]!.prompt).toContain('余計なデモバナーを消してください')
    expect(seen[0]!.prompt).toContain('Adversarial Human-Proxy Chrome Inspection')
  })

  it('モデル一覧パーサ（agy / codex / claude）と横断フィードバック要約が正しく動く', () => {
    const agy = parseAgyModelsOutput('gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n')
    expect(agy).toEqual([
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' }
    ])

    const codex = parseCodexModelsCache(
      JSON.stringify({
        models: [
          { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list' },
          { slug: 'gpt-daybreak-blue-latest', display_name: 'Daybreak Blue', visibility: 'list' },
          { slug: 'gpt-hidden', display_name: 'Hidden', visibility: 'hide' }
        ]
      }),
      'model = "gpt-daybreak-blue-latest"\nreview_model = "gpt-6-astra"\n'
    )
    expect(codex[0]).toEqual({ id: 'gpt-daybreak-blue-latest', label: 'Daybreak Blue' })
    expect(codex.some((m) => m.id === 'gpt-6-astra')).toBe(true)
    expect(codex.some((m) => m.id === 'gpt-6.2-sol')).toBe(true)
    expect(codex.some((m) => m.id === 'gpt-hidden')).toBe(false)

    const claude = parseClaudeSettingsModels(JSON.stringify({
      model: 'fable',
      env: {
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-fable-5-2',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5'
      }
    }))
    expect(claude).toContainEqual({ id: 'fable', label: 'Claude Fable', version: 'claude-fable-5-2' })
    expect(claude).toContainEqual({ id: 'claude-fable-5-2', label: 'Claude Fable (claude-fable-5-2)' })
    expect(claude).toContainEqual({ id: 'claude-opus-5-5', label: 'Claude Opus (claude-opus-5-5)' })

    const fb = summarizeCrossProjectFeedback([
      '# Feedback',
      '## Recurring themes — treat these as the person\'s defaults',
      '- **Remove what is not needed** (100 times): Start minimal.',
      '  - e.g. huge quote that should be omitted',
      '- **Plain, clear labels** (50 times): Use plain words.',
      '## What people approved with a comment — keep doing this',
      '- 2026-11-14 · App · visual review — Keep it simple',
      '## All feedback',
      '- 2026-12-01 · OtherProj · visual review — Fix overlap'
    ].join('\n'))
    expect(fb.themesCount).toBe(2)
    expect(fb.summary).toContain('Remove what is not needed')
    expect(fb.summary).toContain('Plain, clear labels')
    expect(fb.summary).toContain('Keep it simple')
    expect(fb.summary).toContain('Fix overlap')
  })

  it('Fable の指摘が減らないラウンドを検出すると自動で別 Agent（代替 Implementer）へ切り替えて修正する', async () => {
    const { root, project } = await makeWorkspace()
    const implRuns: Array<{ agent: string; model: string; prompt: string }> = []
    let reviewCalls = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCalls++
          if (reviewCalls === 1 || reviewCalls === 2) {
            // Round 1: 2件 → Round 2: 2件のまま（減っていないので停滞検出！）
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":50,"summary":"Still 2 issues","findings":[{"id":"F1","severity":"high","category":"bug","title":"Crash A","detail":"d"},{"id":"F2","severity":"high","category":"bug","title":"Crash B","detail":"d"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          // Round 3: 代替 Agent の修正後に 0 件で OK
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":96,"summary":"All fixed","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implRuns.push({ agent: input.agent, model: input.model, prompt: input.prompt })
        return {
          output: '<ferret_fix>{"summary":"Applied fix","filesChanged":["src/app.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Break stall automatically', securityMode: 'off', maxRounds: 4, useMainAgentTriage: false })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    expect(implRuns).toHaveLength(2)
    // Round 1 は主 Implementer（antigravity / gemini-4-neon-high）
    expect(implRuns[0]!.agent).toBe('antigravity')
    expect(implRuns[0]!.model).toBe('gemini-4-neon-high')
    // Round 2 は指摘が減らなかった（2 → 2）ので自動で代替 Agent（codex / gpt-daybreak-blue-latest）へ切替！
    expect(implRuns[1]!.agent).toBe('codex')
    expect(implRuns[1]!.model).toBe('gpt-daybreak-blue-latest')
    expect(implRuns[1]!.prompt).toContain('Escalation Notice (Previous Implementer Stalled)')
    expect(run.rounds[1]!.implement?.escalated).toBe(true)
    expect(run.rounds[1]!.implement?.escalationReason).toContain('2 → 2')
  })

  it('設定の固定プロンプトを自動使用し、Review(MD) → Main Agent 精査(微妙な指摘を却下＋価値要件判定) → Implementer → 全価値達成で完了する', async () => {
    const { root, project } = await makeWorkspace()
    const sequence: string[] = []
    const implPrompts: string[] = []
    let mainPass = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      getDefaultLoopPrompt: () => '設定に保存された固定プロンプトで全画面チェックする',
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        sequence.push(`${input.role}:${input.agent}:${input.model}`)
        if (input.role === 'reviewer') {
          return {
            output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":65,"summary":"Found 1 real bug and 1 nitpick","findings":[{"id":"F1","severity":"high","category":"bug","title":"Save button broken","detail":"Does nothing on click"},{"id":"F2","severity":"low","category":"ui","title":"Subtle nitpick","detail":"Maybe change shade of gray"}]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 12, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          mainPass++
          if (mainPass === 1) {
            // 微妙な指摘 F2 は却下し、価値要件 V2 が未達なので継続
            return {
              output: '<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Accepted F1, dismissed subtle F2","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"Save button broken","detail":"Fix onClick handler"}],"dismissedFindings":[{"id":"F2","title":"Subtle nitpick","reason":"Current color matches design system","action":"dismissed"}],"valueChecks":[{"id":"V1","status":"verified","note":"Login works"},{"id":"V2","status":"failed","note":"Save button still broken"}]}</ferret_triage>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          // Round 2: 全価値要件が達成されたので OK
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"All human values verified","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[{"id":"V1","status":"verified","note":"Login works"},{"id":"V2","status":"verified","note":"Save works end-to-end"}]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implPrompts.push(input.prompt)
        return {
          output: '<ferret_fix>{"summary":"Fixed Save button handler","filesChanged":["src/save.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 15, aborted: false, timedOut: false
        }
      }
    })

    // goal を空のまま開始 → 設定の固定プロンプトが自動で呼ばれる
    await service.start({ manager: 'in-loop',
      goal: '',
      securityMode: 'off',
      systemValueStatement: 'すべての設定が保存でき、エラーが一切出ないこと',
      valueRequirements: [
        { id: 'V1', text: 'ログインできる', status: 'pending' },
        { id: 'V2', text: '保存ボタンで確実に永続化される', status: 'pending' }
      ],
      roles: {
        main: { agent: 'claude', model: 'opus', extraArgs: '' },
        reviewer: { agent: 'claude', model: 'fable', extraArgs: '' },
        implementer: { agent: 'antigravity', model: 'gemini-4-neon-high', extraArgs: '' },
        security: { agent: 'codex', model: 'gpt-daybreak-blue-latest', extraArgs: '' }
      }
    })

    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    expect(run.goal).toBe('設定に保存された固定プロンプトで全画面チェックする')
    expect(sequence).toEqual([
      'reviewer:claude:fable',
      'main:claude:opus',
      'implementer:antigravity:gemini-4-neon-high',
      'reviewer:claude:fable',
      'main:claude:opus'
    ])
    // レビュー MD レポートとトリアージ MD レポートが生成されている
    expect(run.rounds[0]!.review?.reportFile).toMatch(/review-report\.md$/)
    expect(run.rounds[0]!.triage?.triageReportFile).toMatch(/triage\.md$/)
    const reviewMd = await readFile(join(root, ...run.rounds[0]!.review!.reportFile!.split('/')), 'utf8')
    expect(reviewMd).toContain('Save button broken')
    const triageMd = await readFile(join(root, ...run.rounds[0]!.triage!.triageReportFile!.split('/')), 'utf8')
    expect(triageMd).toContain('Subtle nitpick')

    // Implementer には却下理由と review-report.md のパスが渡されている
    expect(implPrompts).toHaveLength(1)
    expect(implPrompts[0]).toContain('Save button broken')
    expect(implPrompts[0]).toContain('Current color matches design system')
    expect(implPrompts[0]).toContain('review-report.md')
    expect(implPrompts[0]).toContain('すべての設定が保存でき、エラーが一切出ないこと')

    // 最終的にすべての価値要件が verified になっている
    expect(run.valueRequirements?.every((v) => v.status === 'verified')).toBe(true)
  })

  it('実ターミナルランナー（createTerminalAgentStepRunner）は ephemeral PTY を起動し、依頼送信後に結果 JSON ファイルで自動完了して PTY を閉じる', async () => {
    const { root } = await makeWorkspace()
    const created: Array<{ agent?: string | null; extraArgs?: readonly string[]; ephemeral?: boolean }> = []
    const sentTexts: string[] = []
    const closedIds: string[] = []
    const readyPtyIds: string[] = []

    const fakeTerminals: LoopTerminalHost = {
      async create(options, internal) {
        created.push({ agent: options.agent, extraArgs: internal?.extraArgs, ephemeral: internal?.ephemeral })
        return { id: 'pty-loop-1', title: options.title ?? 'loop', agent: options.agent ?? null, cwd: options.cwd ?? undefined }
      },
      async sendReview(_id, text) {
        sentTexts.push(text)
        // Agent が結果 JSON ファイルを書き出した状態をシミュレート
        const resultAbs = join(root, '.ferret', 'agent-loop', 'r1', 'round-1', 'reviewer-result.json')
        await writeFile(resultAbs, JSON.stringify({ verdict: 'ok', valueProofScore: 98, summary: 'Verified in Chrome', findings: [] }), 'utf8')
        return { ok: true, message: 'sent', submitted: true }
      },
      async agentState() {
        return { kind: 'claude-code', state: 'idle', agent: 'claude' }
      },
      close(id) {
        closedIds.push(id)
      }
    }

    const runner = createTerminalAgentStepRunner(() => fakeTerminals)
    const ac = new AbortController()
    const res = await runner({
      agent: 'claude',
      role: 'reviewer',
      model: 'fable',
      extraArgs: '',
      prompt: 'Inspect localhost in Chrome',
      cwd: root,
      agentsPrefs: DEFAULT_AGENT_PREFERENCES,
      useChrome: true,
      executionEngine: 'terminal',
      promptFile: '.ferret/agent-loop/r1/round-1/reviewer-prompt.md',
      resultFile: '.ferret/agent-loop/r1/round-1/reviewer-result.json',
      reportFile: '.ferret/agent-loop/r1/round-1/review-report.md',
      signal: ac.signal,
      onPtyReady: (id) => readyPtyIds.push(id)
    })

    expect(created).toEqual([{ agent: 'claude', extraArgs: ['--model', 'fable', '--chrome'], ephemeral: true }])
    expect(readyPtyIds).toEqual(['pty-loop-1'])
    expect(sentTexts[0]).toContain('reviewer-prompt.md')
    expect(sentTexts[0]).toContain('review-report.md')
    expect(sentTexts[0]).toContain('reviewer-result.json')
    expect(res.output).toContain('Verified in Chrome')
    expect(closedIds).toEqual(['pty-loop-1'])
  })

  it('ferret-agent-loop skill を同期し、廃止したブロッキング skill（Ferret 生成印あり）だけを安全に削除する', async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), 'ferret-skill-home-'))
    tempDirs.push(fakeHome)
    const claudeSkills = join(fakeHome, '.claude', 'skills')
    const agentsSkills = join(fakeHome, '.agents', 'skills')
    await mkdir(join(claudeSkills, VISUAL_REVIEW_SKILL_NAME), { recursive: true })
    await mkdir(join(claudeSkills, VALUE_USECASE_SKILL_NAME), { recursive: true })
    await mkdir(join(claudeSkills, DESIGN_SYSTEM_SKILL_NAME), { recursive: true })
    await mkdir(agentsSkills, { recursive: true })

    // Ferret が生成した印のある skill と、ユーザー自作（印なし）の skill を混ぜて置く
    await writeFile(join(claudeSkills, VISUAL_REVIEW_SKILL_NAME, 'SKILL.md'), `${VISUAL_REVIEW_SKILL_MARKER}\nold`, 'utf8')
    await writeFile(join(claudeSkills, VALUE_USECASE_SKILL_NAME, 'SKILL.md'), `${VALUE_USECASE_SKILL_MARKER}\nold`, 'utf8')
    await writeFile(join(claudeSkills, DESIGN_SYSTEM_SKILL_NAME, 'SKILL.md'), '# User custom design skill (no marker)', 'utf8')

    const removed = await cleanupObsoleteSkills(fakeHome, {})
    expect(removed).toBe(2)

    // 印のある 2 つは削除され、印のないユーザー自作 skill は残る
    await expect(readFile(join(claudeSkills, VISUAL_REVIEW_SKILL_NAME, 'SKILL.md'), 'utf8')).rejects.toThrow()
    await expect(readFile(join(claudeSkills, VALUE_USECASE_SKILL_NAME, 'SKILL.md'), 'utf8')).rejects.toThrow()
    const kept = await readFile(join(claudeSkills, DESIGN_SYSTEM_SKILL_NAME, 'SKILL.md'), 'utf8')
    expect(kept).toContain('User custom design skill')

    // ferret-agent-loop skill が .claude と .agents の両方に同期される
    const written = await syncAgentLoopSkill('0.8.33', fakeHome, {})
    expect(written).toBe(2)
    const claudeLoopSkill = await readFile(join(claudeSkills, AGENT_LOOP_SKILL_NAME, 'SKILL.md'), 'utf8')
    expect(isAgentLoopSkill(claudeLoopSkill)).toBe(true)
    expect(claudeLoopSkill).toContain('systemValueStatement')
    expect(claudeLoopSkill).toContain('valueRequirements')
  })

  it('長時間実行後の人間フィードバック（startFollowUp）を lessons.md と次ループのステアリングへ踏襲して開始する', async () => {
    const { root, project } = await makeWorkspace()
    const seenPrompts: string[] = []

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        seenPrompts.push(input.prompt)
        if (input.role === 'main') {
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"All done","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 5, aborted: false, timedOut: false
          }
        }
        return {
          output: '<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"Looks great","findings":[]}</ferret_verdict>',
          stderr: '', exitCode: 0, durationMs: 5, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'First long run', securityMode: 'off' })
    const first = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const firstId = first.runs[0]!.id

    seenPrompts.length = 0
    const next = await service.startFollowUp(firstId, 'サイドバーの余白をさらに詰めて、キーボード操作を最優先にしてください')
    const secondId = next.activeRunId!
    await waitForStatus(service, (s) => {
      const r = s.runs.find((x) => x.id === secondId)
      return !!r && r.status === 'approved'
    })

    const lessons = await readFile(join(root, ...AGENT_LOOP_LESSONS_FILE.split('/')), 'utf8')
    expect(lessons).toContain('サイドバーの余白をさらに詰めて')
    expect(seenPrompts[0]).toContain('サイドバーの余白をさらに詰めて')
  })

  it('実装ステップがタイムアウトしてもログ・途中経過・依頼内容を保存して止まらず次ラウンドへ継続する', async () => {
    const { root, project } = await makeWorkspace()
    let reviewPass = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewPass++
          if (reviewPass === 1) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":40,"summary":"Many issues","checkedScreens":["/","/pricing"],"understandings":["Legacy copy still live"],"findings":[{"id":"F1","severity":"high","category":"value","title":"Fix pricing","detail":"d"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":94,"summary":"Verified improvements from partial round","checkedScreens":["/","/pricing"],"understandings":["Pricing fixed"],"findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        // Round 1 Implementer が時間上限に到達した状況をシミュレート
        return {
          output: 'Edited pricing.ts and ran build before time cap.',
          stderr: '',
          exitCode: 0,
          durationMs: 1000,
          aborted: false,
          timedOut: true
        }
      }
    })

    await service.start({ goal: 'Keep looping after implementer timeout', maxRounds: 5, securityMode: 'off', useMainAgentTriage: false })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    expect(run.rounds).toHaveLength(2)
    const r1Impl = run.rounds[0]!.implement!
    expect(r1Impl.timedOut).toBe(true)
    expect(r1Impl.logFile).toMatch(/implementer\.log$/)
    expect(r1Impl.promptFile).toMatch(/implementer-prompt\.md$/)
    expect(r1Impl.delegatedFindings).toEqual([{ id: 'F1', severity: 'high', title: 'Fix pricing' }])
    expect(run.rounds[0]!.review?.checkedItems).toEqual(['/', '/pricing'])
    expect(run.rounds[0]!.review?.understandings).toEqual(['Legacy copy still live'])

    // promptFile と implementer.log がディスクに保存されていて人間が読める
    const savedPrompt = await readFile(join(root, ...r1Impl.promptFile!.split('/')), 'utf8')
    expect(savedPrompt).toContain('Fix pricing')
    const savedLog = await readFile(join(root, ...r1Impl.logFile!.split('/')), 'utf8')
    expect(savedLog).toContain('Edited pricing.ts')
  })

  it('上限到達（max_rounds）で止まったランを resumeRun で自動延長して続きから完走できる', async () => {
    const { root, project } = await makeWorkspace()
    let reviewPass = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewPass++
          if (reviewPass < 3) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Still working","findings":[{"id":"F1","severity":"high","category":"bug","title":"Fix bug","detail":"d"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 5, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":96,"summary":"All fixed after resume","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 5, aborted: false, timedOut: false
          }
        }
        return {
          output: '<ferret_fix>{"summary":"Applied next batch","filesChanged":["src/a.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 5, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Resume test', maxRounds: 1, securityMode: 'off', useMainAgentTriage: false })
    const capped = await waitForStatus(service, (s) => s.runs[0]?.status === 'max_rounds')
    const runId = capped.runs[0]!.id
    expect(capped.runs[0]!.rounds).toHaveLength(1)

    await service.resumeRun(runId, { extraRounds: 4, note: '最後までやり切ってください' })
    const done = await waitForStatus(service, (s) => s.runs.find((r) => r.id === runId)?.status === 'approved')
    const resumed = done.runs.find((r) => r.id === runId)!
    expect(resumed.maxRounds).toBe(5)
    expect(resumed.rounds).toHaveLength(3)
    expect(resumed.steeringNotes.some((n) => n.text.includes('最後までやり切ってください'))).toBe(true)
  })

  it('実ターミナルランナーは作業後に結果 JSON を書き忘れてアイドルになった Agent を自動催促して安全に完了する', async () => {
    const { root } = await makeWorkspace()
    const sentTexts: string[] = []
    let onPlain: ((plain: string) => void) | undefined

    const fakeTerminals: LoopTerminalHost = {
      async create(options, internal) {
        onPlain = internal?.onPlainData
        return { id: 'pty-idle-1', title: options.title ?? 'loop', agent: options.agent ?? null, cwd: options.cwd ?? undefined }
      },
      async sendReview(_id, text) {
        sentTexts.push(text)
        if (sentTexts.length === 1) {
          // 十分な出力を出したあと結果 JSON を書き忘れてアイドルに戻る挙動をシミュレート
          onPlain?.('Implemented 10 files and verified build. '.repeat(12))
        } else {
          // 催促を受けて結果 JSON を書き出す
          const resultAbs = join(root, '.ferret', 'agent-loop', 'r2', 'round-1', 'implementer-result.json')
          await writeFile(resultAbs, JSON.stringify({ summary: 'Finished after nudge', filesChanged: ['src/x.ts'] }), 'utf8')
        }
        return { ok: true, message: 'sent', submitted: true }
      },
      async agentState() {
        return { kind: 'antigravity', state: 'idle', agent: 'antigravity' }
      },
      close() {}
    }

    const runner = createTerminalAgentStepRunner(() => fakeTerminals, undefined, {
      pollIntervalMs: 25,
      bootWaitMaxMs: 50,
      minWorkBeforeNudgeMs: 20,
      idleNudgeMs: 40,
      idleFinishAfterNudgeMs: 120
    })
    const ac = new AbortController()
    const res = await runner({
      agent: 'antigravity',
      role: 'implementer',
      model: 'gemini-4-neon-high',
      extraArgs: '',
      prompt: 'Fix everything',
      cwd: root,
      agentsPrefs: DEFAULT_AGENT_PREFERENCES,
      executionEngine: 'terminal',
      promptFile: '.ferret/agent-loop/r2/round-1/implementer-prompt.md',
      resultFile: '.ferret/agent-loop/r2/round-1/implementer-result.json',
      signal: ac.signal
    })

    expect(sentTexts).toHaveLength(2)
    expect(sentTexts[1]).toContain('implementer-result.json')
    expect(res.timedOut).toBe(false)
    expect(res.output).toContain('Finished after nudge')
  })

  it('夜間10時間自律モード: Wake Lock の取得と解放・時間上限での安全終了・朝の成果レポート(summary.md)・一時エラー自動リトライ・localhost 再起動が動く', async () => {
    const { root, project } = await makeWorkspace()
    let wakeAcquired = 0
    let wakeReleased = 0
    let fakeNowMs = Date.parse('2026-12-05T00:00:00.000Z')
    let reviewAttempts = 0
    let healthChecks = 0
    let restartedCount = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      now: () => new Date(fakeNowMs),
      retryDelayMs: 5,
      stepRetryCount: 2,
      acquireWakeLock: () => {
        wakeAcquired++
        return () => { wakeReleased++ }
      },
      probeHealth: async (url) => {
        healthChecks++
        // 1回目は応答なし → 自動再起動後に 2回目で復帰
        return healthChecks === 1
          ? { url, ok: false, error: 'ECONNREFUSED', checkedAt: new Date(fakeNowMs).toISOString() }
          : { url, ok: true, status: 200, checkedAt: new Date(fakeNowMs).toISOString() }
      },
      restartDevServer: async () => {
        restartedCount++
        return true
      },
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewAttempts++
          // 1回目は一時エラー → 自動リトライで 2回目に成功
          if (reviewAttempts === 1) throw new Error('Transient CLI blip')
          return {
            output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":65,"summary":"Needs more polish","findings":[{"id":"F1","severity":"high","category":"ui","title":"Polish card","detail":"d"}]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        // 実装完了後に時計を 10時間1分進めて時間予算到達をシミュレート
        fakeNowMs += 10 * 3600_000 + 60_000
        return {
          output: '<ferret_fix>{"summary":"Polished card","completedItems":["[F1] Polished card"],"filesChanged":["src/card.tsx"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 20, aborted: false, timedOut: false
        }
      }
    })

    await service.start({
      goal: 'Overnight autonomous run',
      maxRounds: 30,
      maxDurationHours: 10,
      healthCheckUrl: 'http://localhost:3000',
      devServerCommand: 'pnpm dev',
      securityMode: 'off',
      useMainAgentTriage: false
    })

    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'time_limit')
    const run = done.runs[0]!

    expect(wakeAcquired).toBe(1)
    expect(wakeReleased).toBe(1)
    expect(run.wakeLockActive).toBe(false)
    expect(restartedCount).toBe(1)
    expect(reviewAttempts).toBe(2)
    expect(run.rounds).toHaveLength(1)
    expect(run.rounds[0]!.context.serverHealth?.ok).toBe(true)
    expect(run.rounds[0]!.context.serverHealth?.restarted).toBe(true)
    expect(run.summaryFile).toMatch(/summary\.md$/)

    const summaryMd = await readFile(join(root, ...run.summaryFile!.split('/')), 'utf8')
    expect(summaryMd).toContain('Agent Loop 成果レポート — DemoProduct')
    expect(summaryMd).toContain('Polished card')
  })

  it('Git チェックポイントモード（branch）で安全ブランチを切り、各ラウンドの変更を .ferret/ を除外して自動コミットし changes.diff を保存する', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.txt'), 'v1\n', 'utf8')
    await execFileAsync('git', ['add', 'app.txt'], { cwd: root })
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'initial'], { cwd: root })

    let reviewCount = 0
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCount++
          if (reviewCount === 1) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":55,"summary":"Upgrade v1 to v2","findings":[{"id":"F1","severity":"high","category":"value","title":"Upgrade app.txt","detail":"d"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":98,"summary":"v2 verified","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        await writeFile(join(root, 'app.txt'), 'v2 improved\n', 'utf8')
        return {
          output: '<ferret_fix>{"summary":"Upgraded app.txt to v2","filesChanged":["app.txt"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({
      goal: 'Git checkpoint test',
      gitCheckpointMode: 'branch',
      securityMode: 'off',
      useMainAgentTriage: false
    })

    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    expect(run.workingBranch).toMatch(/^ferret\/loop-/)
    expect(run.rounds[0]!.implement?.commitSha).toBeTruthy()
    expect(run.rounds[0]!.implement?.diffFile).toMatch(/changes\.diff$/)

    const diffText = await readFile(join(root, ...run.rounds[0]!.implement!.diffFile!.split('/')), 'utf8')
    expect(diffText).toContain('v2 improved')

    // .ferret/ はコミットに含まれていないこと
    const { stdout: committedFiles } = await execFileAsync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: root })
    expect(committedFiles).toContain('app.txt')
    expect(committedFiles).not.toContain('.ferret')
  })

  it('すべての成果物（README・教訓・エラーログ・フィードバック・ラウンドまとめ・実装レポート・画像リンク）を .ferret/agent-loop 配下の実 Markdown ファイルに書き出し prepareDoc で開ける', async () => {
    const { root, project } = await makeWorkspace()
    let reviewCount = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      captureActiveBrowser: async () => ({
        jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        url: 'http://localhost:3000/dashboard',
        title: 'Dashboard'
      }),
      getBrowserErrors: () => [{
        id: 'err-1',
        kind: 'console-error',
        message: 'Hydration warning on /dashboard',
        url: 'http://localhost:3000/dashboard',
        at: '2026-12-05T00:00:00.000Z'
      }],
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCount++
          if (reviewCount === 1) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"CTA clarity needs work","checkedItems":["/dashboard"],"understandings":["Primary button is low contrast"],"findings":[{"id":"F1","severity":"high","category":"ui","title":"Strengthen CTA contrast","detail":"Button blends into card"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"CTA contrast verified","checkedItems":["/dashboard"],"understandings":["CTA stands out cleanly"],"findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        return {
          output: '<ferret_fix>{"summary":"Boosted CTA button contrast","filesChanged":["src/Button.css"],"completedItems":["[F1] Strengthen CTA contrast"],"testsRun":"pnpm test:unit passed"}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({
      goal: 'Markdown workspace export test',
      securityMode: 'off',
      useMainAgentTriage: false
    })

    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    // 自動生成された round-1/README.md と implement-report.md を検証
    expect(run.rounds[0]!.readmeFile).toBe(`.ferret/agent-loop/${run.id}/round-1/README.md`)
    expect(run.rounds[0]!.implement?.reportFile).toBe(`.ferret/agent-loop/${run.id}/round-1/implement-report.md`)

    // prepareDoc で全種類の MD ファイルが生成・返却されること
    const indexPath = await service.prepareDoc({ kind: 'index' })
    const lessonsPath = await service.prepareDoc({ kind: 'lessons' })
    const errorsPath = await service.prepareDoc({ kind: 'errors' })
    const feedbackPath = await service.prepareDoc({ kind: 'feedback' })
    const summaryPath = await service.prepareDoc({ kind: 'summary', runId: run.id })
    const roundPath = await service.prepareDoc({ kind: 'round', runId: run.id, round: 1 })
    const implPath = await service.prepareDoc({ kind: 'implement', runId: run.id, round: 1 })

    expect(indexPath).toBe('.ferret/agent-loop/README.md')
    expect(lessonsPath).toBe('.ferret/agent-loop/lessons.md')
    expect(errorsPath).toBe('.ferret/agent-loop/errors.md')
    expect(feedbackPath).toBe('.ferret/agent-loop/ferret-feedback.md')
    expect(summaryPath).toBe(`.ferret/agent-loop/${run.id}/summary.md`)
    expect(roundPath).toBe(`.ferret/agent-loop/${run.id}/round-1/README.md`)
    expect(implPath).toBe(`.ferret/agent-loop/${run.id}/round-1/implement-report.md`)

    const indexMd = await readFile(join(root, ...indexPath!.split('/')), 'utf8')
    expect(indexMd).toContain('lessons.md')
    expect(indexMd).toContain(`${run.id}/summary.md`)

    const errorsMd = await readFile(join(root, ...errorsPath!.split('/')), 'utf8')
    expect(errorsMd).toContain('Hydration warning on /dashboard')

    const roundMd = await readFile(join(root, ...roundPath!.split('/')), 'utf8')
    expect(roundMd).toContain('Round 1')
    expect(roundMd).toContain('![')
    expect(roundMd).toContain('(screens/')
    expect(roundMd).toContain('Strengthen CTA contrast')
    expect(roundMd).toContain('implement-report.md')

    const implMd = await readFile(join(root, ...implPath!.split('/')), 'utf8')
    expect(implMd).toContain('Boosted CTA button contrast')
    expect(implMd).toContain('src/Button.css')
    expect(implMd).toContain('pnpm test:unit passed')
  })

  it('ループ実行中は別プロジェクトへ切り替えても runningProjectIds と runningProjectRoots を返し、終了後に空になる', async () => {
    const { root: rootA, project: projectA } = await makeWorkspace()
    const { root: rootB, project: projectB } = await makeWorkspace()
    let activeWorkspace = { root: rootA, project: { ...projectA, id: 'proj-a' } }
    let releaseReviewer!: () => void
    const reviewerGate = new Promise<void>((resolve) => { releaseReviewer = resolve })
    let reviewerStarted!: () => void
    const startedPromise = new Promise<void>((resolve) => { reviewerStarted = resolve })

    const service = new AgentLoopService({
      getWorkspace: () => activeWorkspace,
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async () => {
        reviewerStarted()
        await reviewerGate
        return {
          output: '<ferret_verdict>{"verdict":"ok","valueProofScore":98,"summary":"All good","findings":[]}</ferret_verdict>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Sidebar indicator test', securityMode: 'off', useMainAgentTriage: false })
    await startedPromise

    // 実行中に別プロジェクト B へ切り替えても、A が実行中であることが左サイドバー向けに返る
    activeWorkspace = { root: rootB, project: { ...projectB, id: 'proj-b' } }
    const whileRunning = await service.getState()
    expect(whileRunning.runningProjectIds).toEqual(['proj-a'])
    expect(whileRunning.runningProjectRoots).toEqual([rootA])

    // 完了すると空に戻る
    releaseReviewer()
    activeWorkspace = { root: rootA, project: { ...projectA, id: 'proj-a' } }
    // 最終状態の書き出しは実行中の印を外す前に行われるので、「approved かつ実行中なし」まで待つ
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved' && (s.runningProjectIds ?? []).length === 0)
    expect(done.runningProjectIds).toEqual([])
    expect(done.runningProjectRoots).toEqual([])
  })

  it('detectQuotaExhausted と selectPrioritizedFindingsBatch がクォータ枯渇・重大度優先バッチ絞り込みを正確に判定する', () => {
    const agyLog = [
      '● Edited 2 files',
      '⚠ Individual quota reached. Please upgrade your subscription',
      'to increase your limits. Resets in 95h25m24s.',
      'Error ID: 9a75897a-8d4c-4926-ad90-fbf422eedf40-835'
    ].join('\n')
    const hit = detectQuotaExhausted(agyLog)
    expect(hit).toContain('Individual quota reached')
    expect(hit).toContain('Resets in 95h25m24s')

    expect(detectQuotaExhausted('You\'ve hit your limit · resets 5pm')).toContain('hit your limit')
    expect(detectQuotaExhausted('Error: insufficient_quota on API call')).toContain('insufficient_quota')
    expect(detectQuotaExhausted('All 42 unit tests passed cleanly.')).toBeNull()

    const batch = selectPrioritizedFindingsBatch([
      { id: 'F1', severity: 'low', category: 'ui', title: 'Low item', detail: 'd' },
      { id: 'F2', severity: 'high', category: 'bug', title: 'High item', detail: 'd' },
      { id: 'F3', severity: 'critical', category: 'error', title: 'Critical item', detail: 'd' },
      { id: 'F4', severity: 'medium', category: 'value', title: 'Medium item', detail: 'd' },
      { id: 'F5', severity: 'critical', category: 'bug', title: 'Critical 2', detail: 'd' }
    ], 3)
    expect(batch.selected.map((f) => f.id)).toEqual(['F3', 'F5', 'F2'])
    expect(batch.deferred.map((f) => f.id)).toEqual(['F4', 'F1'])
  })

  it('実ターミナルランナーはクォータ枯渇メッセージを検知した瞬間に催促もタイムアウト待ちもせず即終了する', async () => {
    const { root } = await makeWorkspace()
    let sentCount = 0
    let closedId: string | null = null
    let emitPlain!: (chunk: string) => void

    const host: LoopTerminalHost = {
      create: async (_opts, internal) => {
        emitPlain = internal?.onPlainData ?? (() => undefined)
        return { id: 'pty-quota', title: 'Agent', cwd: root, cols: 120, rows: 30, pid: 1001, agent: 'antigravity', alive: true } as any
      },
      sendReview: async () => {
        sentCount += 1
        setTimeout(() => {
          emitPlain('\n⚠ Individual quota reached. Please upgrade your subscription\nto increase your limits. Resets in 95h24m53s.\n')
        }, 15)
        return { ok: true, message: 'sent', submitted: true }
      },
      agentState: async () => ({ kind: 'agent', state: 'idle', agent: 'antigravity' }),
      close: (id) => { closedId = id }
    }

    const runner = createTerminalAgentStepRunner(() => host, undefined, {
      pollIntervalMs: 20,
      bootWaitMaxMs: 40,
      idleNudgeMs: 60,
      idleFinishAfterNudgeMs: 80,
      minWorkBeforeNudgeMs: 20
    })

    const res = await runner({
      agent: 'antigravity',
      role: 'implementer',
      model: 'gemini-4-neon-high',
      extraArgs: '',
      prompt: 'Fix items',
      cwd: root,
      agentsPrefs: DEFAULT_AGENT_PREFERENCES,
      executionEngine: 'terminal',
      promptFile: '.ferret/agent-loop/q1/round-1/implementer-prompt.md',
      resultFile: '.ferret/agent-loop/q1/round-1/implementer-result.json',
      timeoutMs: 30_000,
      signal: new AbortController().signal
    })

    expect(res.quotaExhausted).toBe(true)
    expect(res.quotaMessage).toContain('Individual quota reached')
    expect(res.quotaMessage).toContain('Resets in 95h24m53s')
    expect(res.timedOut).toBe(false)
    expect(sentCount).toBe(1) // 催促（nudge）を送っていないこと
    expect(closedId).toBe('pty-quota')
  })

  it('クォータ枯渇時はリトライや次ラウンドへ進まず途中成果を保存して quota_exhausted で即停止し、モデル切替後に resumeRun で完走できる', async () => {
    const { root, project } = await makeWorkspace()
    let implAttempts = 0
    const implModels: string[] = []
    let reviewCalls = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      stepRetryCount: 2,
      retryDelayMs: 5,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCalls += 1
          if (reviewCalls === 1) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Needs fix","findings":[{"id":"F1","severity":"high","category":"bug","title":"Fix bug","detail":"d"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":96,"summary":"Verified","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implAttempts += 1
        implModels.push(input.model)
        if (implAttempts === 1) {
          await writeFile(join(root, 'partial.ts'), 'export const partial = true\n', 'utf8')
          return {
            output: '⚠ Individual quota reached. Please upgrade your subscription\nto increase your limits. Resets in 95h24m53s.',
            stderr: '',
            exitCode: 0,
            durationMs: 15,
            aborted: false,
            timedOut: false,
            quotaExhausted: true,
            quotaMessage: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 95h24m53s.'
          }
        }
        return {
          output: '<ferret_fix>{"summary":"Finished with new model","filesChanged":["partial.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({
      goal: 'Quota halt test',
      maxRounds: 5,
      securityMode: 'off',
      useMainAgentTriage: false,
      gitCheckpointMode: 'off'
    })

    const stopped = await waitForStatus(service, (s) => s.runs[0]?.status === 'quota_exhausted')
    const run = stopped.runs[0]!
    expect(run.rounds).toHaveLength(1) // 次ラウンドへ進んでいない
    expect(implAttempts).toBe(1) // リトライしていない
    expect(run.error).toContain('Individual quota reached')
    expect(run.rounds[0]!.implement?.quotaExhausted).toBe(true)

    // モデルを Carbon へ切り替えて再開すると、新モデルでそのまま完走する
    const cfg = stopped.config
    await service.saveConfig({
      ...cfg,
      roles: {
        ...cfg.roles,
        implementer: { agent: 'antigravity', model: 'gemini-4-carbon-high', extraArgs: '' }
      }
    })
    await service.resumeRun(run.id)
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    expect(done.runs[0]!.roles.implementer.model).toBe('gemini-4-carbon-high')
    expect(reviewCalls).toBe(2)
  })

  it('1ラウンドの上限指摘数・実装後反映コマンド・開始前未追跡ファイルの巻き込み防止がすべて機能する', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.txt'), 'v1\n', 'utf8')
    await execFileAsync('git', ['add', 'app.txt'], { cwd: root })
    await execFileAsync('git', ['-c', 'commit.gpgsign=false', 'commit', '-m', 'initial'], { cwd: root })
    // ループ開始前から作業ツリーに存在する無関係な未追跡ファイル
    await writeFile(join(root, 'unrelated_notes.md'), 'private user scratchpad\n', 'utf8')

    let reviewCount = 0
    const reviewerPrompts: string[] = []
    const postCommandsRun: string[] = []

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runPostImplementCommand: async (_cwd, command) => {
        postCommandsRun.push(command)
        return { command, ok: true, exitCode: 0, durationMs: 42, outputTail: 'Synced HEAD to localhost' }
      },
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCount += 1
          reviewerPrompts.push(input.prompt)
          if (reviewCount === 1) {
            return {
              output: `<ferret_verdict>${JSON.stringify({
                verdict: 'needs_changes',
                valueProofScore: 50,
                summary: 'Many findings',
                findings: [
                  { id: 'F1', severity: 'low', category: 'ui', title: 'Low 1', detail: 'd' },
                  { id: 'F2', severity: 'critical', category: 'error', title: 'Crit 1', detail: 'd' },
                  { id: 'F3', severity: 'high', category: 'bug', title: 'High 1', detail: 'd' },
                  { id: 'F4', severity: 'medium', category: 'value', title: 'Med 1', detail: 'd' },
                  { id: 'F5', severity: 'critical', category: 'bug', title: 'Crit 2', detail: 'd' }
                ]
              })}</ferret_verdict>`,
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":98,"summary":"All synced and green","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        await writeFile(join(root, 'app.txt'), 'v2 fixed\n', 'utf8')
        return {
          output: '<ferret_fix>{"summary":"Fixed top 2 criticals","filesChanged":["app.txt"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({
      goal: 'Efficiency guard test',
      maxFindingsPerRound: 2,
      postImplementCommand: 'npm run build && npm run dev:sync -- HEAD',
      gitCheckpointMode: 'branch',
      securityMode: 'off',
      useMainAgentTriage: false
    })

    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const round1Impl = done.runs[0]!.rounds[0]!.implement!

    // 5件の指摘が重大度上位 2 件（F2, F5）に絞られ、残り 3 件が見送り記録されること
    expect(round1Impl.delegatedFindings?.map((d) => d.id)).toEqual(['F2', 'F5'])
    expect(round1Impl.deferredFindingsCount).toBe(3)

    // postImplementCommand が実行され、次ラウンドの Reviewer プロンプトに反映結果が渡されること
    expect(postCommandsRun).toEqual(['npm run build && npm run dev:sync -- HEAD'])
    expect(round1Impl.postCommandResult?.ok).toBe(true)
    expect(reviewerPrompts[1]).toContain('SUCCEEDED')
    expect(reviewerPrompts[1]).toContain(round1Impl.commitSha!)

    // ラウンドのチェックポイントには app.txt のみが入る。開始前からあった未追跡ファイルは、開始時の取り込みコミットに入っている
    // （以後のコミットがそれだけでビルドできるように。ラウンドの変更とは混ぜない）
    const { stdout: committedFiles } = await execFileAsync('git', ['show', '--name-only', '--pretty=format:', 'HEAD'], { cwd: root })
    expect(committedFiles).toContain('app.txt')
    expect(committedFiles).not.toContain('unrelated_notes.md')
    const { stdout: tracked } = await execFileAsync('git', ['ls-files'], { cwd: root })
    expect(tracked).toContain('unrelated_notes.md')
    expect(done.runs[0]!.baselineSnapshotSha).toBeTruthy()
  })

  it('ブラウザレビューで保存した全スクショを自動取り込みし、指摘×スクショ1対1紐づけを Main 精査・Implementer・README.md まで引き継ぐ', async () => {
    const { root, project } = await makeWorkspace()
    let reviewCalls = 0
    const implPrompts: string[] = []
    const reviewPrompts: string[] = []

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCalls += 1
          reviewPrompts.push(input.prompt)
          if (reviewCalls === 1) {
            // Chrome レビューサブエージェントが round-1/screens/ に画像を保存した状況を再現
            const roundDir = input.resultFile!.replace(/\/[^/]+$/, '')
            const screensAbs = join(root, ...roundDir.split('/'), 'screens')
            await mkdir(screensAbs, { recursive: true })
            await writeFile(join(screensAbs, 'F1-pricing.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
            await writeFile(join(screensAbs, 'F1-benchmark-base44.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
            await writeFile(join(screensAbs, 'screen-02-dashboard.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
            return {
              output: `<ferret_verdict>${JSON.stringify({
                verdict: 'needs_changes',
                valueProofScore: 62,
                summary: 'Pricing card CTA unclear',
                findings: [{
                  id: 'F1',
                  severity: 'high',
                  category: 'ui',
                  title: 'Pricing CTA low contrast',
                  detail: 'Primary CTA blends with background',
                  screenUrl: 'http://127.0.0.1:8797/pricing',
                  screenshot: 'screens/F1-pricing.png',
                  benchmarkScreenshot: 'screens/F1-benchmark-base44.png'
                }]
              })}</ferret_verdict>`,
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":97,"summary":"All verified","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          if (reviewCalls === 1) {
            // Main Agent が acceptedFindings で screenshot / screenUrl を省略しても元レビューから自動継承されること
            return {
              output: `<ferret_triage>${JSON.stringify({
                verdict: 'needs_changes',
                allHumanValuesSatisfied: false,
                summary: 'Accepted F1 for immediate fix',
                acceptedFindings: [{
                  id: 'F1',
                  severity: 'high',
                  category: 'ui',
                  title: 'Pricing CTA low contrast',
                  detail: 'Raise CTA contrast to WCAG AA'
                }],
                dismissedFindings: [],
                valueChecks: []
              })}</ferret_triage>`,
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"All met","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implPrompts.push(input.prompt)
        return {
          output: '<ferret_fix>{"summary":"Improved pricing CTA contrast","filesChanged":["src/Pricing.tsx"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({
      goal: 'Screenshot pairing test',
      verifyCommand: 'npx tsc --noEmit && npx vitest run',
      enforceDeterministicGate: false,
      requireFindingScreenshots: true,
      efficiencyStrategy: 'ビルドと実機反映を最優先で通すこと',
      securityMode: 'off',
      manager: 'in-loop', useMainAgentTriage: true,
      gitCheckpointMode: 'off'
    })

    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!
    const round1 = run.rounds[0]!

    // 1. Review プロンプトにスクショ必須ルール＆保存した戦略が注入されていること
    expect(reviewPrompts[0]).toContain('Screenshot + Finding 1-to-1 Pairing Rule')
    expect(reviewPrompts[0]).toContain('ビルドと実機反映を最優先で通すこと')

    // 2. Chrome が screens/ に保存した全画像が自動取り込みされていること
    expect(round1.context.appShots.some((s) => s.image.endsWith('/screens/F1-pricing.png'))).toBe(true)
    expect(round1.context.appShots.some((s) => s.image.endsWith('/screens/screen-02-dashboard.png'))).toBe(true)
    expect(round1.context.benchmarkShots.some((s) => s.image.endsWith('/screens/F1-benchmark-base44.png'))).toBe(true)

    // 3. Main Agent 精査でも screenshot / benchmarkScreenshot / screenUrl が保持されること
    const accepted = round1.triage!.acceptedFindings[0]!
    expect(accepted.screenshot).toBe(`.ferret/agent-loop/${run.id}/round-1/screens/F1-pricing.png`)
    expect(accepted.benchmarkScreenshot).toBe(`.ferret/agent-loop/${run.id}/round-1/screens/F1-benchmark-base44.png`)
    expect(accepted.screenUrl).toBe('http://127.0.0.1:8797/pricing')

    // 4. Implementer プロンプトにスクショパス・verifyCommand・efficiencyStrategy が渡っていること
    expect(implPrompts[0]).toContain('F1-pricing.png')
    expect(implPrompts[0]).toContain('npx tsc --noEmit && npx vitest run')
    expect(implPrompts[0]).toContain('ビルドと実機反映を最優先で通すこと')

    // 5. round-1/README.md に指摘とスクショがインラインでセット埋め込みされていること
    const roundMd = await readFile(join(root, ...round1.readmeFile!.split('/')), 'utf8')
    expect(roundMd).toContain('![F1: Pricing CTA low contrast](screens/F1-pricing.png)')
    expect(roundMd).toContain('![F1 Benchmark](screens/F1-benchmark-base44.png)')
  })

  it('決定論的プレゲート（e2e.com --strict-cache / typecheck 自動検出）: 失敗時は Chrome レビューをスキップして即修正へ回し、合格後にレビューへ進む', async () => {
    const { root, project } = await makeWorkspace()
    await writeFile(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n', 'utf8')
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'demo-app',
        scripts: { typecheck: 'tsc --noEmit' },
        devDependencies: { e2e: '^0.5.0', typescript: '^5.8.0' }
      }),
      'utf8'
    )
    await mkdir(join(root, '.e2e', 'cache'), { recursive: true })

    // package.json + .e2e/cache から自動検出されること
    const detected = await detectDefaultVerifyCommand(root)
    expect(detected).toBe('pnpm run typecheck && npx e2e run --strict-cache')

    let gateAttempt = 0
    let reviewCalls = 0
    let triageCalls = 0
    const implPrompts: string[] = []
    const reviewPrompts: string[] = []

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runDeterministicGate: async (_cwd, command) => {
        gateAttempt += 1
        // 失敗したゲートは1回だけ再実行される（揺れの切り分け）。2回とも失敗して初めて「失敗」と扱う
        if (gateAttempt <= 2) {
          return {
            command,
            ok: false,
            exitCode: 1,
            durationMs: 30,
            outputTail: "src/billing.ts(12,5): error TS2304: Cannot find name 'monthlyChargeJpy'"
          }
        }
        return {
          command,
          ok: true,
          exitCode: 0,
          durationMs: 25,
          outputTail: 'typecheck 0 errors · e2e strict-cache 8 passed'
        }
      },
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCalls += 1
          reviewPrompts.push(input.prompt)
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":98,"summary":"Live UX verified","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          triageCalls += 1
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"All met","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implPrompts.push(input.prompt)
        return {
          output: '<ferret_fix>{"summary":"Fixed TS2304 and added e2e strict-cache test","filesChanged":["src/billing.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    // verifyCommand を空で開始しても Agent Loop が自動で決定論ゲートをセットして実行する
    await service.start({
      goal: 'Deterministic pre-gate test',
      securityMode: 'off',
      manager: 'in-loop', useMainAgentTriage: true,
      gitCheckpointMode: 'off'
    })

    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!

    expect(run.verifyCommand).toBe('pnpm run typecheck && npx e2e run --strict-cache')
    expect(run.rounds).toHaveLength(2)

    // Round 1: ゲート失敗 → Chrome レビューも Main 精査もスキップして即 Implementer へ直行
    expect(run.rounds[0]!.gateSkippedReview).toBe(true)
    expect(run.rounds[0]!.review).toBeUndefined()
    expect(run.rounds[0]!.triage).toBeUndefined()
    expect(run.rounds[0]!.implement?.delegatedFindings?.[0]?.id).toBe('GATE-1')
    expect(implPrompts[0]).toContain("TS2304: Cannot find name 'monthlyChargeJpy'")
    expect(implPrompts[0]).toContain('npx e2e run --strict-cache')

    // Round 2: ゲート合格 → Chrome レビュー1回だけ実行して完了
    expect(run.rounds[1]!.gateSkippedReview).toBeUndefined()
    expect(run.rounds[1]!.context.deterministicGate?.ok).toBe(true)
    expect(reviewCalls).toBe(1)
    expect(triageCalls).toBe(1)
    expect(reviewPrompts[0]).toContain('Deterministic Pre-Gate Result')
    expect(reviewPrompts[0]).toContain('PASSED')

    // Round 1 README.md にも決定論ゲートスキップが記録されていること
    const r1Md = await readFile(join(root, ...run.rounds[0]!.readmeFile!.split('/')), 'utf8')
    expect(r1Md).toContain('決定論的プレゲート')
    expect(r1Md).toContain('レビューをスキップして即修正へ直行')
  })

  it('Ferret 強制終了（ディスク上が実行中のまま）や shutdown() 後に自動再開せず、手動 resumeRun で完了済みレビューを捨てずに精査ステップから再開できる', async () => {
    const { root, project } = await makeWorkspace()
    let releaseTriage!: () => void
    const triageHold = new Promise<void>((resolve) => { releaseTriage = resolve })
    let triageStarted!: () => void
    const triageStartedPromise = new Promise<void>((resolve) => { triageStarted = resolve })

    const service1 = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          return {
            output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":65,"summary":"Button misalignment","findings":[{"id":"F1","severity":"high","category":"ui","title":"Align CTA","detail":"Shift right"}]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        triageStarted()
        await triageHold
        return { output: '', stderr: '', exitCode: 1, durationMs: 10, aborted: true, timedOut: false }
      }
    })

    await service1.start({ goal: 'Crash resume test', securityMode: 'off', manager: 'in-loop', useMainAgentTriage: true, gitCheckpointMode: 'off' })
    await triageStartedPromise

    // 1. Ferret 終了（shutdown）で同期的に stopped 保存されること
    service1.shutdown()
    releaseTriage()

    // さらに kill -9 相当（ディスク上が status: 'triaging' のまま残ったケース）も検証するため一度上書きせず、まず shutdown 保存を確認
    const afterShutdownState = await new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined
    }).getState()
    const runId = afterShutdownState.runs[0]!.id
    expect(afterShutdownState.activeRunId).toBeNull() // 自動再開していない
    expect(afterShutdownState.runs[0]!.status).toBe('stopped')
    expect(afterShutdownState.runs[0]!.error).toContain('Ferret closed')

    // 2. さらに強制終了でディスク上の status が 'triaging' のまま残った状態でも resumeRun が失敗せず精査から再開できること
    const runJsonPath = join(root, '.ferret', 'agent-loop', 'runs', `${runId}.json`)
    const rawRun = JSON.parse(await readFile(runJsonPath, 'utf8'))
    rawRun.status = 'triaging'
    await writeFile(runJsonPath, JSON.stringify(rawRun, null, 2), 'utf8')

    let resumedReviewCalls = 0
    let resumedTriageCalls = 0
    let resumedImplCalls = 0
    const service2 = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          resumedReviewCalls += 1
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":98,"summary":"Fixed cleanly","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          resumedTriageCalls += 1
          if (resumedTriageCalls === 1) {
            return {
              output: '<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Fix CTA","acceptedFindings":[{"id":"F1","severity":"high","category":"ui","title":"Align CTA","detail":"Shift right"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"All verified","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        resumedImplCalls += 1
        return {
          output: '<ferret_fix>{"summary":"Aligned CTA","filesChanged":["src/Cta.tsx"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service2.resumeRun(runId)
    const done = await waitForStatus(service2, (s) => s.runs[0]?.status === 'approved')
    // Round 1 のレビューをやり直さず、Round 1 Triage → Round 1 Impl → Round 2 Review → Round 2 Triage で完走していること
    expect(done.runs[0]!.rounds).toHaveLength(2)
    expect(resumedTriageCalls).toBe(2)
    expect(resumedImplCalls).toBe(1)
    expect(resumedReviewCalls).toBe(1)
  })

  it('ネットワーク切断時はオフラインのまま次ラウンドを空回しせず途中状態を保って stopped で止まり、手動 resumeRun で途中ステップから再開できる', async () => {
    expect(detectNetworkError('Error: getaddrinfo ENOTFOUND api.anthropic.com')).toContain('ENOTFOUND')
    expect(detectNetworkError('TypeError: fetch failed (ERR_INTERNET_DISCONNECTED)')).toContain('fetch failed')
    expect(detectNetworkError('connect ECONNREFUSED 127.0.0.1:8797')).toBeNull() // localhost アプリのエラーは誤検知しない

    const { root, project } = await makeWorkspace()
    let offline = true
    let reviewCalls = 0
    let triageCalls = 0
    let implCalls = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      stepRetryCount: 1,
      retryDelayMs: 5,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCalls += 1
          if (reviewCalls === 1) {
            return {
              output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Needs fix","findings":[{"id":"F1","severity":"high","category":"bug","title":"Fix bug","detail":"d"}]}</ferret_verdict>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":97,"summary":"All green","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          triageCalls += 1
          if (offline) {
            return {
              output: '',
              stderr: 'Error: getaddrinfo ENOTFOUND generativelanguage.googleapis.com',
              exitCode: 1,
              durationMs: 10,
              aborted: false,
              timedOut: false,
              networkError: 'Error: getaddrinfo ENOTFOUND generativelanguage.googleapis.com'
            }
          }
          if (reviewCalls === 1) {
            return {
              output: '<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Fix F1","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"Fix bug","detail":"d"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"Done","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implCalls += 1
        return {
          output: '<ferret_fix>{"summary":"Fixed F1","filesChanged":["src/app.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Network drop resume test', securityMode: 'off', manager: 'in-loop', useMainAgentTriage: true, gitCheckpointMode: 'off' })
    const paused = await waitForStatus(service, (s) => s.runs[0]?.status === 'stopped')
    const run = paused.runs[0]!
    expect(run.rounds).toHaveLength(1) // オフライン中に Round 2 へ空回ししていない
    expect(run.rounds[0]!.review).toBeDefined() // 完了済みの Round 1 Review が保持されている
    expect(run.rounds[0]!.triage).toBeUndefined()
    expect(run.error).toContain('Network interrupted')

    // ネット復旧後に手動再開すると、完了済み Round 1 Review を使い回して精査から続行し完走する
    offline = false
    await service.resumeRun(run.id)
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    expect(done.runs[0]!.rounds).toHaveLength(2)
    expect(reviewCalls).toBe(2) // Round 1 Review を再実行していない（Round 1 と Round 2 の計2回だけ）
    expect(implCalls).toBe(1)
    expect(triageCalls).toBeGreaterThanOrEqual(3)
  })

  it('決定論ツール群（Lighthouse / gitleaks / semgrep 等）のパース・Markdown出力・Critical即修正・承認ブロックが正しく機能する', async () => {
    // 1. Lighthouse JSON パースの純粋関数検証
    const lhJson = JSON.stringify({
      categories: {
        performance: { score: 0.58 },
        accessibility: { score: 0.92 },
        'best-practices': { score: 0.95 },
        seo: { score: 1 }
      },
      audits: {
        'largest-contentful-paint': { title: 'Largest Contentful Paint', score: 0.35, scoreDisplayMode: 'numeric', displayValue: '4.2 s' },
        'unused-javascript': { title: 'Reduce unused JavaScript', score: 0.5, scoreDisplayMode: 'numeric', displayValue: '240 KiB' },
        'passed-audit': { title: 'Passed', score: 1, scoreDisplayMode: 'binary' }
      }
    })
    const lhParsed = parseLighthouseReportJson(lhJson, 70, 85)
    expect(lhParsed).not.toBeNull()
    expect(lhParsed!.ok).toBe(false)
    expect(lhParsed!.scores).toEqual({ performance: 58, accessibility: 92, bestPractices: 95, seo: 100 })
    expect(lhParsed!.failingAudits).toEqual([
      'Largest Contentful Paint (4.2 s)',
      'Reduce unused JavaScript (240 KiB)'
    ])

    const sampleChecks: LoopDeterministicCheckResult[] = [
      {
        tool: 'gitleaks',
        label: 'gitleaks',
        category: 'security',
        status: 'failed',
        command: 'gitleaks dir --redact --no-banner --exit-code 1 .',
        durationMs: 120,
        summary: 'シークレット漏洩を 1 件検出',
        issueCount: 1,
        outputTail: 'Finding: generic-api-key in src/config.ts:12 (REDACTED)'
      },
      {
        tool: 'lighthouse',
        label: 'Lighthouse',
        category: 'performance',
        status: 'failed',
        command: 'lighthouse http://localhost:3000',
        durationMs: 4200,
        summary: lhParsed!.summary,
        scores: lhParsed!.scores,
        failingAudits: lhParsed!.failingAudits
      }
    ]
    const findings = findingsFromDeterministicChecks(sampleChecks)
    expect(findings.map((f) => [f.id, f.severity, f.category])).toEqual([
      ['DET-GITLEAKS', 'critical', 'security'],
      ['DET-LIGHTHOUSE', 'high', 'value']
    ])
    const md = formatDeterministicChecksMarkdown(1, sampleChecks)
    expect(md).toContain('# Round 1 決定論ツール群チェック結果')
    expect(md).toContain('gitleaks')
    expect(md).toContain('Largest Contentful Paint (4.2 s)')

    // 2. サービス結合: Round 1 は gitleaks(Critical) 失敗で Chrome レビューをスキップし即修正へ直行
    //    Round 2 は semgrep(High) 失敗で Reviewer/Main が ok でも承認せず修正へ渡し、Round 3 で全緑承認されること
    const { root, project } = await makeWorkspace()
    let suiteRound = 0
    let reviewCalls = 0
    const implPrompts: string[] = []

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => undefined,
      emitLog: () => undefined,
      detectDeterministicTools: async () => ({
        gitleaks: true,
        osv: true,
        semgrep: true,
        trivy: true,
        lighthouse: true,
        lint: true
      }),
      runDeterministicTools: async () => {
        suiteRound += 1
        if (suiteRound === 1) {
          return [sampleChecks[0]!]
        }
        if (suiteRound === 2) {
          return [
            {
              tool: 'gitleaks',
              label: 'gitleaks',
              category: 'security',
              status: 'passed',
              command: 'gitleaks dir --redact --no-banner --exit-code 1 .',
              durationMs: 50,
              summary: 'シークレット漏洩なし (0件)',
              issueCount: 0
            },
            {
              tool: 'semgrep',
              label: 'semgrep',
              category: 'security',
              status: 'failed',
              command: 'semgrep scan --config auto --severity ERROR --error --quiet .',
              durationMs: 300,
              summary: '重大な静的セキュリティエラー (ERROR) を検出',
              outputTail: 'src/api.ts:42 javascript.lang.security.audit.sqli'
            }
          ]
        }
        return [
          {
            tool: 'gitleaks',
            label: 'gitleaks',
            category: 'security',
            status: 'passed',
            command: 'gitleaks dir --redact --no-banner --exit-code 1 .',
            durationMs: 40,
            summary: 'シークレット漏洩なし (0件)',
            issueCount: 0
          },
          {
            tool: 'semgrep',
            label: 'semgrep',
            category: 'security',
            status: 'passed',
            command: 'semgrep scan --config auto --severity ERROR --error --quiet .',
            durationMs: 220,
            summary: 'SAST ERROR 検出なし (0件)',
            issueCount: 0
          }
        ]
      },
      runner: async (input) => {
        if (input.role === 'reviewer') {
          reviewCalls += 1
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":96,"summary":"UI looks great","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"Looks good","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implPrompts.push(input.prompt)
        return {
          output: '<ferret_fix>{"summary":"Fixed deterministic security findings","filesChanged":["src/config.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    const initialState = await service.getState()
    expect(initialState.availableDeterministicTools?.gitleaks).toBe(true)

    await service.start({ goal: 'Deterministic tool suite test', securityMode: 'off', manager: 'in-loop', useMainAgentTriage: true, gitCheckpointMode: 'off' })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    const run = done.runs[0]!
    expect(run.rounds).toHaveLength(3)
    // Round 1: gitleaks Critical 失敗 → Chrome レビューをスキップして即修正へ直行
    expect(run.rounds[0]!.gateSkippedReview).toBe(true)
    expect(run.rounds[0]!.review).toBeUndefined()
    expect(run.rounds[0]!.context.deterministicChecksFile).toContain('round-1/deterministic-checks.md')
    expect(implPrompts[0]).toContain('DET-GITLEAKS')
    // Round 2: semgrep 失敗 → Reviewer/Main が ok でも承認せず DET-SEMGREP を Implementer に渡して修正
    expect(reviewCalls).toBe(2) // Round 2 と Round 3 のみ（Round 1 はスキップ）
    expect(implPrompts[1]).toContain('DET-SEMGREP')
    // prepareDoc({ kind: 'deterministic' }) で実 Markdown ファイルが開けること
    const docRel = await service.prepareDoc({ kind: 'deterministic', runId: run.id, round: 1 })
    expect(docRel).toBe(`.ferret/agent-loop/${run.id}/round-1/deterministic-checks.md`)
    const docContent = await readFile(join(root, ...docRel!.split('/')), 'utf8')
    expect(docContent).toContain('gitleaks')
  })

  it('既定の時間制限は 0（無制限）であり、途中再開した Web リポジトリにも Ferret 全体設定に沿って e2e 決定論テストを自動導入する', async () => {
    expect(DEFAULT_AGENT_LOOP_CONFIG.maxDurationHours).toBe(0)
    expect(sanitizeE2ETestingPreferences({ provider: 'codex', model: 'gpt-5-codex', strictCacheInGate: true })).toEqual({
      provider: 'codex',
      model: 'gpt-5-codex',
      strictCacheInGate: true
    })
    expect(e2eTerminalEnv({ provider: 'codex', model: 'gpt-5-codex', strictCacheInGate: true })).toEqual({
      FERRET_E2E_PROVIDER: 'codex',
      FERRET_E2E_MODEL: 'gpt-5-codex',
      FERRET_E2E_STRICT_CACHE: '1',
      E2E_TELEMETRY_DISABLED: '1'
    })
    const cfgTs = renderE2EConfigTs({ provider: 'claude-code' }, 'http://127.0.0.1:8797')
    expect(cfgTs).toContain("from '@e2e-dev/acp'")
    expect(cfgTs).toContain('http://127.0.0.1:8797')

    const { root, project } = await makeWorkspace()
    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'midrun-web-app',
        scripts: { typecheck: 'tsc --noEmit' },
        dependencies: { next: '^15.0.0', react: '^19.0.0' },
        devDependencies: { typescript: '^5.8.0' }
      }),
      'utf8'
    )

    const implPrompts: string[] = []
    const gateCommands: string[] = []
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      getE2EPreferences: () => ({ provider: 'claude-code', autoBootstrap: true, strictCacheInGate: true }),
      runDeterministicGate: async (_root, command) => {
        gateCommands.push(command)
        return { command, ok: true, exitCode: 0, durationMs: 5 }
      },
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        expect(input.extraEnv?.FERRET_E2E_PROVIDER).toBe('claude-code')
        if (input.role === 'reviewer') {
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"UI ok","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"All met","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implPrompts.push(input.prompt)
        // Implementer が DET-E2E-BOOTSTRAP を受けて e2e を導入したことを模擬
        await writeFile(
          join(root, 'package.json'),
          JSON.stringify({
            name: 'midrun-web-app',
            scripts: { typecheck: 'tsc --noEmit' },
            dependencies: { next: '^15.0.0', react: '^19.0.0' },
            devDependencies: { typescript: '^5.8.0', e2e: '^0.26.1' }
          }),
          'utf8'
        )
        await mkdir(join(root, 'node_modules', 'e2e'), { recursive: true })
        return {
          output: '<ferret_fix>{"summary":"Installed e2e deterministic suite","filesChanged":["package.json","e2e.config.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({ goal: 'Mid-run E2E bootstrap test', securityMode: 'off', manager: 'in-loop', useMainAgentTriage: true, gitCheckpointMode: 'off' })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    expect(done.runs[0]!.deadlineAt).toBeUndefined()
    expect(done.runs[0]!.rounds).toHaveLength(2)
    // Round 1: e2e 未導入なので DET-E2E-BOOTSTRAP が Implementer に渡る
    expect(implPrompts[0]).toContain('DET-E2E-BOOTSTRAP')
    // Round 2: 導入された e2e を自動検出し、e2e.config.ts + .e2e/cache + smoke.e2e.ts を整備してゲートで --strict-cache を実行
    const scaffoldedCfg = await readFile(join(root, 'e2e.config.ts'), 'utf8')
    expect(scaffoldedCfg).toContain('defineConfig')
    expect(gateCommands[1]).toContain('npx e2e run --strict-cache')
  })

  it('chromeReviewCadence (smart / final-only) は途中バッチの修正判定を E2E で高速に行い、承認直前に1回だけ Chrome で人の違和感チェックを通す', async () => {
    const { root, project } = await makeWorkspace()
    let chromeReviewCalls = 0
    let triageCalls = 0
    let implCalls = 0

    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      runDeterministicGate: async (_root, command) => ({ command, ok: true, exitCode: 0, durationMs: 8 }),
      emitState: () => undefined,
      emitLog: () => undefined,
      runner: async (input) => {
        if (input.role === 'reviewer') {
          chromeReviewCalls += 1
          // 最後に1回だけ呼ばれる Chrome 違和感チェック
          return {
            output: '<ferret_verdict>{"verdict":"ok","valueProofScore":97,"summary":"No human UX discomfort found","findings":[]}</ferret_verdict>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        if (input.role === 'main') {
          triageCalls += 1
          if (triageCalls === 1) {
            return {
              output: '<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Implement V1 + E2E","acceptedFindings":[{"id":"F1","severity":"high","category":"value","title":"Implement V1 with E2E","detail":"d"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
              stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
            }
          }
          return {
            output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"E2E green & UX clean","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>',
            stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
          }
        }
        implCalls += 1
        return {
          output: '<ferret_fix>{"summary":"Implemented V1 and added tests/v1.e2e.ts","filesChanged":["src/v1.ts","tests/v1.e2e.ts"]}</ferret_fix>',
          stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false
        }
      }
    })

    await service.start({
      goal: 'E2E-first final-only Chrome cadence test',
      verifyCommand: 'npx e2e run --strict-cache',
      chromeReviewCadence: 'final-only',
      loopMode: 'review-fix',
      securityMode: 'off',
      manager: 'in-loop', useMainAgentTriage: true,
      gitCheckpointMode: 'off'
    })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved')
    expect(done.runs[0]!.rounds).toHaveLength(2)
    // Round 1 は Chrome を呼ばず E2E ベースで即実装、Round 2 の最終承認直前の1回だけ Chrome が呼ばれていること
    expect(done.runs[0]!.rounds[0]!.e2eSkippedChrome).toBe(true)
    expect(implCalls).toBe(1)
    expect(chromeReviewCalls).toBe(1)
  })

  it('ゼロ退行ロールバックゲート: 実装が緑ベースラインを壊したら failed.patch を保存して自動ロールバックし知識ベースへ記録する', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.ts'), 'export const price = 1000\n')
    await execFileAsync('git', ['add', 'app.ts'], { cwd: root })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: root })

    let gateCalls = 0
    const implPrompts: string[] = []
    const reviewerPromptsSeen: string[] = []
    const isBroken = async (): Promise<boolean> => (await readFile(join(root, 'app.ts'), 'utf8')).includes('BROKEN_REGRESSION')
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      // 作業ツリーが壊れている間は何度流しても赤（揺れではない本当の退行）
      runDeterministicGate: async () => {
        gateCalls += 1
        if (await isBroken()) {
          return { command: 'npm test', ok: false, exitCode: 1, durationMs: 20, outputTail: 'Tests  12 failed | 5 passed' }
        }
        return { command: 'npm test', ok: true, exitCode: 0, durationMs: 20, outputTail: 'Tests  17 passed' }
      },
      runner: async (opts) => {
        const landed = (await readFile(join(root, 'app.ts'), 'utf8')).includes('2000')
        if (opts.role === 'reviewer') {
          reviewerPromptsSeen.push(opts.prompt)
          if (landed) {
            return { output: '<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"All good","findings":[]}</ferret_verdict>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
          }
          return { output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Fix price","findings":[{"id":"F1","severity":"high","category":"bug","title":"Fix price","detail":"Update price"}]}</ferret_verdict>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
        }
        if (opts.role === 'main') {
          if (landed) {
            return { output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"Verified","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
          }
          return { output: '<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Fix F1","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"Fix price","detail":"Update price"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
        }
        implPrompts.push(opts.prompt)
        if (opts.prompt.includes('REDO AFTER ROLLBACK')) {
          // やり直しラウンド: 今度は正しく直す
          await writeFile(join(root, 'app.ts'), 'export const price = 2000\n')
          return { output: '<ferret_fix>{"summary":"Fixed price properly","filesChanged":["app.ts"]}</ferret_fix>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
        }
        // 1回目の実装も、ゲート修復の依頼も app.ts を壊したまま（新規ファイルも足す）
        await writeFile(join(root, 'app.ts'), 'export const price = BROKEN_REGRESSION\n')
        await writeFile(join(root, 'added.ts'), 'export const added = true\n')
        return { output: '<ferret_fix>{"summary":"Edited price","filesChanged":["app.ts","added.ts"]}</ferret_fix>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
      }
    })

    await service.start({
      goal: 'Rollback regression guard test',
      verifyCommand: 'npm test',
      rollbackOnRegression: true,
      chromeReviewCadence: 'every-round',
      securityMode: 'off',
      gitCheckpointMode: 'branch'
    })
    // git を何度も起動する3ラウンド。Windows の CI では既定の8秒に収まらないので長めに待つ
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved', 50_000)
    const rounds = done.runs[0]!.rounds
    const r1 = rounds[0]!
    expect(r1.qualityGate?.regressionDetected).toBe(true)
    expect(r1.qualityGate?.rolledBack).toBe(true)
    expect(r1.qualityGate?.passed).toBe(false)
    expect(r1.qualityGate?.failedPatchFile).toContain('failed.patch')
    // ロールバックの前に、変更を残したままゲート失敗だけを直す修復を1回試している
    expect(r1.qualityGate?.repairAttempted).toBe(true)
    expect(implPrompts[1]).toContain('GATE REPAIR')
    expect(implPrompts[1]).toContain('Tests  12 failed | 5 passed')
    // 退避パッチは切り詰めず、新規ファイルも含む（次のラウンドが git apply で再開できる）
    const patch = await readFile(join(root, ...r1.qualityGate!.failedPatchFile!.split('/')), 'utf8')
    expect(patch).toContain('BROKEN_REGRESSION')
    expect(patch).toContain('added.ts')
    expect(patch).toContain('new file mode')

    // Round 2: レビューと精査をやり直さず、同じ指摘を退避パッチからやり直す
    const r2 = rounds[1]!
    expect(r2.redoOfRound).toBe(1)
    expect(r2.review).toBeUndefined()
    expect(r2.triage).toBeUndefined()
    expect(implPrompts[2]).toContain('REDO AFTER ROLLBACK')
    expect(implPrompts[2]).toContain('failed.patch')
    expect(implPrompts[2]).toContain('Fix price')
    expect(r2.qualityGate?.passed).toBe(true)
    expect(r2.implement?.commitSha).toBeTruthy()
    // レビューは R1 と R3 の2回だけ（R2 のやり直しでは呼ばない）
    expect(reviewerPromptsSeen).toHaveLength(2)
    expect(rounds).toHaveLength(3)

    const restored = await readFile(join(root, 'app.ts'), 'utf8')
    expect(restored.replace(/\r\n/g, '\n')).toBe('export const price = 2000\n')
    // ロールバックで新規ファイルも消え、ステージにも残っていない
    await expect(readFile(join(root, 'added.ts'), 'utf8')).rejects.toThrow()
    // 知識ベースへ退行パターンと累計合格率（2/3 = 67%）が蓄積されている
    expect(done.knowledge?.stats.totalRounds).toBe(3)
    expect(done.knowledge?.stats.passedRounds).toBe(2)
    expect(done.knowledge?.stats.regressionBlockedRounds).toBe(1)
    expect(done.knowledge?.stats.qualityPassRate).toBe(67)
    expect(done.knowledge?.failurePatterns.some((p) => p.domain === 'regression')).toBe(true)
    const kbMd = await readFile(join(root, '.ferret', 'agent-loop', 'knowledge.md'), 'utf8')
    expect(kbMd).toContain('67%')
  }, 60_000)

  it('揺れるゲート: 実装後のゲートが1回落ちても再実行で通ればロールバックせず、そのまま反映する', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.ts'), 'export const price = 1000\n')
    await execFileAsync('git', ['add', 'app.ts'], { cwd: root })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: root })

    let gateCalls = 0
    let implCalls = 0
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runDeterministicGate: async () => {
        gateCalls += 1
        // 2回目（実装直後）だけ外部通信の揺れで落ちる
        if (gateCalls === 2) {
          return { command: 'npm test', ok: false, exitCode: 3, durationMs: 20, outputTail: 'Failed to fetch font from https://fonts.googleapis.com' }
        }
        return { command: 'npm test', ok: true, exitCode: 0, durationMs: 20, outputTail: 'Tests  17 passed' }
      },
      runner: async (opts) => {
        const landed = (await readFile(join(root, 'app.ts'), 'utf8')).includes('2000')
        if (opts.role === 'reviewer') {
          return landed
            ? { output: '<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"ok","findings":[]}</ferret_verdict>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
            : { output: '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Fix price","findings":[{"id":"F1","severity":"high","category":"bug","title":"Fix price","detail":"d"}]}</ferret_verdict>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
        }
        if (opts.role === 'main') {
          return landed
            ? { output: '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
            : { output: '<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Fix F1","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"Fix price","detail":"d"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
        }
        implCalls += 1
        await writeFile(join(root, 'app.ts'), 'export const price = 2000\n')
        return { output: '<ferret_fix>{"summary":"Fixed price","filesChanged":["app.ts"]}</ferret_fix>', stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false }
      }
    })

    await service.start({
      goal: 'Flaky gate test',
      verifyCommand: 'npm test',
      rollbackOnRegression: true,
      chromeReviewCadence: 'every-round',
      securityMode: 'off',
      gitCheckpointMode: 'branch'
    })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved', 50_000)
    const r1 = done.runs[0]!.rounds[0]!
    expect(r1.qualityGate?.passed).toBe(true)
    expect(r1.qualityGate?.rolledBack).toBeFalsy()
    expect(r1.qualityGate?.repairAttempted).toBeFalsy()
    expect(r1.implement?.commitSha).toBeTruthy()
    // 修復の依頼も、やり直しのラウンドも発生していない
    expect(implCalls).toBe(1)
    expect(done.runs[0]!.rounds).toHaveLength(2)
    expect((await readFile(join(root, 'app.ts'), 'utf8')).replace(/\r\n/g, '\n')).toBe('export const price = 2000\n')
  }, 60_000)

  it('受け入れテスト先行: レビュー Agent がテストを先に書き、全部通るまでレビューを呼ばずに実装し、人の回答で保留が解け、テストの書き換えは元に戻る', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.ts'), 'export const price = 1000\n')
    await execFileAsync('git', ['add', 'app.ts'], { cwd: root })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: root })

    const PRICE_TEST = 'tests/acceptance/price.test.txt'
    const LABEL_TEST = 'tests/acceptance/label.test.txt'
    const PRICE_TEST_BODY = 'expect price to be 2000 on every screen\n'
    const readOptional = (rel: string): Promise<string> => readFile(join(root, ...rel.split('/')), 'utf8').catch(() => '')
    const app = (): Promise<string> => readOptional('app.ts')

    let reviewerCalls = 0
    let implCalls = 0
    const implPrompts: string[] = []
    const reviewerPrompts: string[] = []
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    let service!: AgentLoopService
    service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runDeterministicGate: async (_root, command) => {
        const source = await app()
        const priceOk = source.includes('2000')
        const labelOk = source.includes('label')
        if (command === 'check price') return { command, ok: priceOk, exitCode: priceOk ? 0 : 1, durationMs: 5, outputTail: priceOk ? 'ok' : 'expected 2000' }
        if (command === 'check label') return { command, ok: labelOk, exitCode: labelOk ? 0 : 1, durationMs: 5, outputTail: labelOk ? 'ok' : 'expected label' }
        // 全体のゲート: 置かれている受け入れテストがすべて満たされていれば緑
        const failures = ((await readOptional(PRICE_TEST)) && !priceOk ? 1 : 0) + ((await readOptional(LABEL_TEST)) && !labelOk ? 1 : 0)
        return { command, ok: failures === 0, exitCode: failures === 0 ? 0 : 1, durationMs: 5, outputTail: failures === 0 ? 'Tests  3 passed' : `Tests  ${failures} failed` }
      },
      runner: async (opts) => {
        const source = await app()
        const done = source.includes('2000') && source.includes('label')
        if (opts.role === 'reviewer') {
          reviewerCalls += 1
          reviewerPrompts.push(opts.prompt)
          if (done) return ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"all good","findings":[]}</ferret_verdict>')
          await mkdir(join(root, 'tests', 'acceptance'), { recursive: true })
          await writeFile(join(root, ...PRICE_TEST.split('/')), PRICE_TEST_BODY)
          await writeFile(join(root, ...LABEL_TEST.split('/')), 'expect a plan label\n')
          return ok(`<ferret_verdict>${JSON.stringify({
            verdict: 'needs_changes',
            valueProofScore: 50,
            summary: 'Wrote acceptance tests',
            findings: [],
            acceptanceTests: [
              { id: 'AT-price', title: 'Price is 2000 everywhere', file: PRICE_TEST, command: 'check price', covers: 'V1' },
              { id: 'AT-label', title: 'Plan label is shown', file: LABEL_TEST, command: 'check label', blockedBy: ['Q1'] },
              { id: 'AT-ghost', title: 'File was never written', file: 'tests/acceptance/ghost.test.txt', command: 'check ghost' }
            ],
            questions: [{ id: 'Q1', question: 'Which label?', options: ['Standard', 'Basic'], recommended: 0, blocks: ['AT-label'] }]
          })}</ferret_verdict>`)
        }
        if (opts.role === 'main') {
          return done
            ? ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
            : ok('<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Pass the acceptance tests","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
        }
        implCalls += 1
        implPrompts.push(opts.prompt)
        if (implCalls === 1) {
          // 正しく実装しつつ、テストも弱めようとする（→ Ferret が元に戻す）
          await writeFile(join(root, 'app.ts'), 'export const price = 2000\n')
          await writeFile(join(root, ...PRICE_TEST.split('/')), 'expect nothing\n')
          // 実装の途中で、人間が確認事項に答える
          await service.answerQuestion('Q1', 'Basic')
          return ok('<ferret_fix>{"summary":"Price fixed","filesChanged":["app.ts"]}</ferret_fix>')
        }
        await writeFile(join(root, 'app.ts'), 'export const price = 2000\nexport const label = "Basic"\n')
        return ok('<ferret_fix>{"summary":"Label added","filesChanged":["app.ts"]}</ferret_fix>')
      }
    })

    await service.start({
      goal: 'Acceptance-first test',
      verifyCommand: 'npm test',
      rollbackOnRegression: true,
      chromeReviewCadence: 'every-round',
      securityMode: 'off',
      gitCheckpointMode: 'branch'
    })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved', 50_000)
    const run = done.runs[0]!
    expect(run.loopMode).toBe('acceptance-first')
    expect(run.rounds).toHaveLength(3)
    // レビューは「テストを書く回」と「全部通ったあとの見直し」の2回だけ。間の実装ラウンドでは呼ばれない
    expect(reviewerCalls).toBe(2)
    expect(implCalls).toBe(2)

    const [r1, r2, r3] = run.rounds as [typeof run.rounds[0], typeof run.rounds[0], typeof run.rounds[0]]
    expect(r1.acceptance).toMatchObject({ kind: 'author', authored: ['AT-price', 'AT-label'], questions: ['Q1'], worked: ['AT-price'], passed: ['AT-price'], revertedFiles: [PRICE_TEST] })
    // まだ保留のテストで全体は赤だが、受け入れテストが前進したのでロールバックせず反映する
    expect(r1.qualityGate).toMatchObject({ regressionDetected: false })
    expect(r1.qualityGate?.rolledBack).toBeFalsy()
    expect(r1.implement?.commitSha).toBeTruthy()
    expect(r2.review).toBeUndefined()
    expect(r2.triage).toBeUndefined()
    expect(r2.acceptance).toMatchObject({ kind: 'fix', worked: ['AT-label'], passed: ['AT-label'] })
    expect(r2.qualityGate?.passed).toBe(true)
    expect(r3.review?.verdict).toBe('ok')

    // 実装 Agent が弱めたテストは元に戻っている
    expect((await readOptional(PRICE_TEST)).replace(/\r\n/g, '\n')).toBe(PRICE_TEST_BODY)
    // 書かれなかったテスト（AT-ghost）は登録されない
    expect(done.acceptance?.tests.map((t) => [t.id, t.status])).toEqual([['AT-price', 'passing'], ['AT-label', 'passing']])
    expect(done.acceptance?.questions[0]).toMatchObject({ id: 'Q1', answer: 'Basic', answeredBy: 'human' })

    expect(reviewerPrompts[0]).toContain('Acceptance-Test-First Mode')
    expect(implPrompts[0]).toContain('Acceptance tests to make pass')
    expect(implPrompts[0]).toContain('check price')
    expect(implPrompts[0]).not.toContain('check label')
    expect(implPrompts[1]).toContain('check label')
    expect(implPrompts[1]).toContain('Human decisions')

    const questionsMd = await readOptional('.ferret/agent-loop/questions.md')
    expect(questionsMd).toContain('Which label?')
    expect(questionsMd).toContain('**Basic**')
    const r2Md = await readFile(join(root, ...r2.readmeFile!.split('/')), 'utf8')
    expect(r2Md).toContain('受け入れテスト先行（実装のみ）')
  }, 60_000)

  it('受け入れテスト先行: 通過済みの受け入れテストを壊した実装は、全体のゲートが緑でも修復を1回試してからロールバックする', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.ts'), 'export const price = 2000\n')
    await execFileAsync('git', ['add', 'app.ts'], { cwd: root })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: root })
    await mkdir(join(root, '.ferret', 'agent-loop'), { recursive: true })
    await writeFile(join(root, '.ferret', 'agent-loop', 'acceptance.json'), JSON.stringify({
      version: 1,
      tests: [{ id: 'AT-price', title: 'Price is 2000', file: 'tests/acceptance/price.test.txt', command: 'check price', status: 'passing', addedRound: 1, attempts: 1 }],
      questions: []
    }))

    const app = (): Promise<string> => readFile(join(root, 'app.ts'), 'utf8')
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    let implCalls = 0
    const implPrompts: string[] = []
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runDeterministicGate: async (_root, command) => {
        // 全体のゲートは受け入れテストを含まない（対象ファイルを名指ししている想定）ので、いつも緑
        if (command !== 'check price') return { command, ok: true, exitCode: 0, durationMs: 5, outputTail: 'Tests  3 passed' }
        const priceOk = (await app()).includes('2000')
        return { command, ok: priceOk, exitCode: priceOk ? 0 : 1, durationMs: 5, outputTail: priceOk ? 'ok' : 'expected 2000' }
      },
      runner: async (opts) => {
        const landed = (await app()).includes('banner')
        if (opts.role === 'reviewer') {
          return landed
            ? ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"ok","findings":[]}</ferret_verdict>')
            : ok('<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Add banner","findings":[{"id":"F1","severity":"high","category":"bug","title":"Add banner","detail":"d"}]}</ferret_verdict>')
        }
        if (opts.role === 'main') {
          return landed
            ? ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
            : ok('<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Fix F1","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"Add banner","detail":"d"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
        }
        implCalls += 1
        implPrompts.push(opts.prompt)
        // 1回目と修復（2回目）は、バナーを足す代わりに価格を壊す。やり直し（3回目）で正しく直す
        await writeFile(join(root, 'app.ts'), implCalls < 3 ? 'export const price = 1000\nexport const banner = true\n' : 'export const price = 2000\nexport const banner = true\n')
        return ok('<ferret_fix>{"summary":"Added banner","filesChanged":["app.ts"]}</ferret_fix>')
      }
    })

    await service.start({
      goal: 'Acceptance regression guard',
      verifyCommand: 'npm test',
      rollbackOnRegression: true,
      chromeReviewCadence: 'every-round',
      securityMode: 'off',
      gitCheckpointMode: 'branch'
    })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved', 50_000)
    const r1 = done.runs[0]!.rounds[0]!
    expect(r1.qualityGate).toMatchObject({ regressionDetected: true, rolledBack: true, repairAttempted: true })
    expect(r1.qualityGate?.reason).toContain('AT-price')
    expect(implPrompts[1]).toContain('Acceptance tests that passed before this round now fail: AT-price')
    expect(implCalls).toBe(3)
    expect((await app()).replace(/\r\n/g, '\n')).toBe('export const price = 2000\nexport const banner = true\n')
    expect(done.acceptance?.tests.map((t) => [t.id, t.status])).toEqual([['AT-price', 'passing']])
  }, 60_000)

  it('どこから始めても同じ土台: 開始時の未コミット作業を取り込み、秘密らしいファイルは取り込まず、以後のコミットがそれだけで成り立つ', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.ts'), 'export const price = 1000\n')
    await execFileAsync('git', ['add', 'app.ts'], { cwd: root })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: root })
    // 前の実行が途中で止まって残した状態: 追跡済みファイルの変更 + 新規ファイル + 秘密情報
    await writeFile(join(root, 'app.ts'), 'import { fee } from "./lib/fee"\nexport const price = fee\n')
    await mkdir(join(root, 'lib'), { recursive: true })
    await writeFile(join(root, 'lib', 'fee.ts'), 'export const fee = 1000\n')
    await writeFile(join(root, '.env.local'), 'SECRET=1\n')

    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runDeterministicGate: async (_root, command) => ({ command, ok: true, exitCode: 0, durationMs: 5, outputTail: 'Tests  1 passed' }),
      runner: async (opts) => {
        const landed = (await readFile(join(root, 'lib', 'fee.ts'), 'utf8')).includes('2000')
        if (opts.role === 'reviewer') {
          return landed
            ? ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"ok","findings":[]}</ferret_verdict>')
            : ok('<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Fix fee","findings":[{"id":"F1","severity":"high","category":"bug","title":"Fix fee","detail":"d"}]}</ferret_verdict>')
        }
        if (opts.role === 'main') {
          return landed
            ? ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
            : ok('<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Fix F1","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"Fix fee","detail":"d"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
        }
        await writeFile(join(root, 'lib', 'fee.ts'), 'export const fee = 2000\n')
        return ok('<ferret_fix>{"summary":"Fixed fee","filesChanged":["lib/fee.ts"]}</ferret_fix>')
      }
    })
    await service.start({ goal: 'Dirty start', verifyCommand: 'npm test', chromeReviewCadence: 'every-round', securityMode: 'off', gitCheckpointMode: 'branch' })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved', 50_000)
    const run = done.runs[0]!
    expect(run.baselineSnapshotSha).toBeTruthy()
    expect(run.baselineUntrackedFiles).toEqual(['.env.local'])
    // HEAD だけを取り出しても、import 先の新規ファイルがそろっている（クリーンな checkout で成り立つ）
    const { stdout: tracked } = await execFileAsync('git', ['ls-files'], { cwd: root })
    expect(tracked.split(/\r?\n/)).toEqual(expect.arrayContaining(['app.ts', 'lib/fee.ts']))
    expect(tracked).not.toContain('.env.local')
    const { stdout: headFee } = await execFileAsync('git', ['show', 'HEAD:lib/fee.ts'], { cwd: root })
    expect(headFee).toContain('2000')
    const { stdout: status } = await execFileAsync('git', ['status', '--porcelain'], { cwd: root })
    expect(status.trim().split(/\r?\n/).filter((l) => l && !l.includes('.env.local'))).toEqual([])
    const { stdout: log } = await execFileAsync('git', ['log', '--format=%s'], { cwd: root })
    expect(log).toContain('snapshot of uncommitted work found at the start of run')
  }, 60_000)

  it('実装の途中で中断されたら、再開時に未検証の途中成果をコミットせず、同じ実装ステップを続きからやり直してゲートを通ったものだけ反映する', async () => {
    const { root, project } = await makeWorkspace()
    await execFileAsync('git', ['init', '-b', 'main'], { cwd: root })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: root })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root })
    await writeFile(join(root, 'app.ts'), 'export const price = 1000\n')
    await execFileAsync('git', ['add', 'app.ts'], { cwd: root })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: root })

    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    const app = (): Promise<string> => readFile(join(root, 'app.ts'), 'utf8')
    let implStarted!: () => void
    const implStartedPromise = new Promise<void>((resolve) => { implStarted = resolve })
    const implPrompts: string[] = []
    const makeService = (interruptFirstImpl: boolean) => new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      // 壊れた途中状態（BROKEN を含む）では型検査が落ちる
      runDeterministicGate: async (_root, command) => {
        const good = !(await app()).includes('BROKEN')
        return { command, ok: good, exitCode: good ? 0 : 1, durationMs: 5, outputTail: good ? 'Tests  1 passed' : 'error TS2322' }
      },
      runner: async (opts) => {
        const landed = (await app()).includes('2000') && !(await app()).includes('BROKEN')
        if (opts.role === 'reviewer') {
          return landed
            ? ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"ok","findings":[]}</ferret_verdict>')
            : ok('<ferret_verdict>{"verdict":"needs_changes","valueProofScore":60,"summary":"Fix price","findings":[{"id":"F1","severity":"high","category":"bug","title":"Fix price","detail":"d"}]}</ferret_verdict>')
        }
        if (opts.role === 'main') {
          return landed
            ? ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
            : ok('<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"Fix F1","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"Fix price","detail":"d"}],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
        }
        implPrompts.push(opts.prompt)
        if (interruptFirstImpl) {
          // 編集の途中（型検査が通らない状態）でアプリが再起動された
          await writeFile(join(root, 'app.ts'), 'export const price = 2000 BROKEN\n')
          implStarted()
          await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }))
          return { output: '', stderr: '', exitCode: null, durationMs: 10, aborted: true, timedOut: false }
        }
        await writeFile(join(root, 'app.ts'), 'export const price = 2000\n')
        return ok('<ferret_fix>{"summary":"Finished the price fix","filesChanged":["app.ts"]}</ferret_fix>')
      }
    })

    const service1 = makeService(true)
    await service1.start({ goal: 'Interrupted implement', verifyCommand: 'npm test', rollbackOnRegression: true, chromeReviewCadence: 'every-round', securityMode: 'off', gitCheckpointMode: 'branch' })
    await implStartedPromise
    await service1.shutdown()
    const headBefore = (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root })).stdout.trim()

    const service2 = makeService(false)
    const stoppedState = await service2.getState()
    const runId = stoppedState.runs[0]!.id
    await service2.resumeRun(runId)
    const done = await waitForStatus(service2, (s) => s.runs[0]?.status === 'approved', 50_000)
    const run = done.runs[0]!
    // 壊れた途中成果を載せたコミットは、履歴のどこにも無い
    const { stdout: history } = await execFileAsync('git', ['log', '-p', '--format=%s', `${headBefore}..HEAD`], { cwd: root })
    expect(history).not.toContain('BROKEN')
    expect(history).not.toContain('Recovered partial')
    // 同じラウンドの実装ステップを続きからやり直し、ゲートを通ってから反映している
    expect(run.rounds[0]!.implement?.summary).toBe('Finished the price fix')
    expect(run.rounds[0]!.implement?.timedOut).toBeFalsy()
    expect(run.rounds[0]!.qualityGate?.passed).toBe(true)
    expect(implPrompts[1]).toContain('RESUME AFTER INTERRUPTION')
    expect((await app()).replace(/\r\n/g, '\n')).toBe('export const price = 2000\n')
  }, 60_000)

  it('全画面の確認: 見残した画面があれば同じラウンドで見に戻らせ、スクショの無い申告は数えず、見ていない画面が残る間は承認しない', async () => {
    const { root, project } = await makeWorkspace()
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    const reviewerPrompts: string[] = []
    const shot = async (prompt: string, name: string): Promise<string> => {
      const dir = /`([^`]*\/screens)\/`/.exec(prompt)![1]!
      await mkdir(join(root, ...dir.split('/')), { recursive: true })
      await writeFile(join(root, ...dir.split('/'), name), 'jpeg-bytes')
      return `${dir}/${name}`
    }
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runner: async (opts) => {
        if (opts.role === 'main') {
          return ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
        }
        if (opts.role !== 'reviewer') return ok('<ferret_fix>{"summary":"noop","filesChanged":[]}</ferret_fix>')
        reviewerPrompts.push(opts.prompt)
        if (reviewerPrompts.length === 1) {
          // 1回目: 4画面のうちホームだけを見て、設定は「見た」と言うがスクショ無し、管理は優先度を理由に飛ばす
          return ok(`<ferret_verdict>${JSON.stringify({
            verdict: 'ok',
            valueProofScore: 95,
            summary: 'Looks fine',
            findings: [],
            screenInventory: [
              { id: '/', title: 'Home', visited: true, screenshot: await shot(opts.prompt, 'home.jpg') },
              { id: '/settings', title: 'Settings', visited: true, screenshot: 'settings-not-saved.jpg' },
              { id: '/admin', title: 'Admin', visited: false },
              { id: '/billing', title: 'Billing', visited: false, blockedBy: 'needs a real payment' }
            ]
          })}</ferret_verdict>`)
        }
        // 見に戻った回: 残りの2画面を見て、設定で不具合を1件見つける
        return ok(`<ferret_verdict>${JSON.stringify({
          verdict: 'ok',
          summary: 'Covered the rest',
          findings: [],
          screenInventory: [
            { id: '/settings', visited: true, screenshot: await shot(opts.prompt, 'settings.jpg') },
            { id: '/admin', visited: true, screenshot: await shot(opts.prompt, 'admin.jpg') }
          ]
        })}</ferret_verdict>`)
      }
    })
    await service.start({ goal: 'Coverage', useChrome: true, chromeReviewCadence: 'every-round', securityMode: 'off', gitCheckpointMode: 'off', enforceDeterministicGate: false })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'approved', 20_000)
    const review = done.runs[0]!.rounds[0]!.review!
    expect(reviewerPrompts).toHaveLength(2)
    expect(reviewerPrompts[0]).toContain('Full Screen Coverage')
    expect(reviewerPrompts[1]).toContain('Coverage continuation')
    expect(reviewerPrompts[1]).toContain('`/settings`')
    expect(reviewerPrompts[1]).toContain('`/admin`')
    expect(reviewerPrompts[1]).not.toContain('`/billing`')
    expect(review.coverageContinued).toBe(true)
    expect(review.coverage).toMatchObject({ total: 4, visited: 3, blocked: 1, unvisited: [] })
    const screens = JSON.parse(await readFile(join(root, '.ferret', 'agent-loop', 'screens.json'), 'utf8'))
    expect(screens.screens.map((s: { id: string }) => s.id)).toEqual(['/', '/settings', '/admin', '/billing'])
  }, 30_000)

  it('全画面の確認: 見に戻らせても見ていない画面が残るなら、レビューが OK でも承認せず、死角として引き継ぐ', async () => {
    const { root, project } = await makeWorkspace()
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    let reviewerCalls = 0
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runner: async (opts) => {
        if (opts.role === 'main') return ok('<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"coverage gap","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
        if (opts.role !== 'reviewer') return ok('<ferret_fix>{"summary":"noop","filesChanged":[]}</ferret_fix>')
        reviewerCalls += 1
        return ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"fine","findings":[],"screenInventory":[{"id":"/admin","title":"Admin","visited":false}]}</ferret_verdict>')
      }
    })
    await service.start({ goal: 'Coverage gap', useChrome: true, maxRounds: 1, chromeReviewCadence: 'every-round', securityMode: 'off', gitCheckpointMode: 'off', enforceDeterministicGate: false })
    const done = await waitForStatus(service, (s) => s.runs[0]?.status === 'max_rounds', 20_000)
    const review = done.runs[0]!.rounds[0]!.review!
    expect(reviewerCalls).toBe(2)
    expect(review.verdict).toBe('needs_changes')
    expect(review.coverage?.unvisited).toEqual(['/admin'])
    expect(review.uncheckedItems?.join('\n')).toContain('Screen /admin')
  }, 30_000)

  it('ガードレールは実行中に config.json を書き換えるだけで次のステップから効く（依頼文への差し込み・削除、見に戻る回数、ゲートの流し直し）', async () => {
    const { root, project } = await makeWorkspace()
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    const configPath = join(root, '.ferret', 'agent-loop', 'config.json')
    const prompts: Record<string, string[]> = { reviewer: [], main: [], implementer: [] }
    let gateCalls = 0
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runDeterministicGate: async (_root, command) => {
        gateCalls += 1
        // 開始時のゲートだけ落ちる（流し直しが 0 回なら、そのまま失敗として扱われる）
        return gateCalls === 1
          ? { command, ok: false, exitCode: 1, durationMs: 5, outputTail: 'Tests  1 failed' }
          : { command, ok: true, exitCode: 0, durationMs: 5, outputTail: 'Tests  1 passed' }
      },
      runner: async (opts) => {
        prompts[opts.role]?.push(opts.prompt)
        if (opts.role === 'reviewer') {
          // レビューの途中で、ターミナルから実装 Agent 向けの指示を足す（次のステップから効く）
          const cfg = JSON.parse(await readFile(configPath, 'utf8'))
          cfg.guardrails.instructionsImplementer = 'LIVE-IMPLEMENTER-RULE: one file per change'
          await writeFile(configPath, JSON.stringify(cfg))
          return ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"fine","findings":[],"screenInventory":[{"id":"/admin","visited":false}]}</ferret_verdict>')
        }
        if (opts.role === 'main') return ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
        return ok('<ferret_fix>{"summary":"Gate fixed","filesChanged":[]}</ferret_fix>')
      }
    })
    await service.saveConfig({
      guardrails: {
        ...DEFAULT_AGENT_LOOP_CONFIG.guardrails,
        gateRetries: 0,
        coverageRevisits: 0,
        instructionsReviewer: 'LIVE-REVIEWER-RULE: open every tab',
        promptRemove: ['Root causes, not symptoms'],
        promptReplace: [{ find: 'Coverage honesty', with: 'Coverage honesty (strict)' }]
      }
    })
    await service.start({ goal: 'Live guardrails', useChrome: true, verifyCommand: 'npm test', maxRounds: 2, chromeReviewCadence: 'every-round', securityMode: 'off', gitCheckpointMode: 'off' })
    const done = await waitForStatus(service, (s) => ['max_rounds', 'approved'].includes(s.runs[0]?.status ?? ''), 20_000)
    const run = done.runs[0]!
    // gateRetries: 0 → 1回落ちたらそのまま失敗（流し直さない）。Round 1 はレビューを飛ばしてゲートの修理へ
    expect(run.rounds[0]!.gateSkippedReview).toBe(true)
    expect(run.rounds[0]!.context.deterministicGate?.retries).toBeUndefined()
    // 実装 Agent（Round 1）の時点では、まだ指示が足されていない
    expect(prompts.implementer[0]).not.toContain('LIVE-IMPLEMENTER-RULE')
    // レビュー Agent への差し込み・削除・置き換えが効いている
    expect(prompts.reviewer[0]).toContain('Live operator guardrails')
    expect(prompts.reviewer[0]).toContain('LIVE-REVIEWER-RULE: open every tab')
    expect(prompts.reviewer[0]).not.toContain('Root causes, not symptoms')
    expect(prompts.reviewer[0]).toContain('Coverage honesty (strict)')
    expect(prompts.reviewer[0]).toContain('"verdict"')
    // coverageRevisits: 0 → 見残しがあっても見に戻らせない（ただし承認はしない）
    expect(prompts.reviewer).toHaveLength(1)
    expect(run.rounds[1]!.review?.verdict).toBe('needs_changes')
    // 保存された依頼文にも同じ内容が入っている
    const saved = await readFile(join(root, ...run.rounds[1]!.review!.promptFile!.split('/')), 'utf8')
    expect(saved).toContain('LIVE-REVIEWER-RULE: open every tab')
    // レビューの途中で足した指示は、精査（main）には入らず、設定には残っている
    expect(prompts.main[0] ?? '').not.toContain('LIVE-IMPLEMENTER-RULE')
    expect((await service.getState()).config.guardrails.instructionsImplementer).toBe('LIVE-IMPLEMENTER-RULE: one file per change')
  }, 30_000)

  it('ターミナルからの依頼ファイルでループを開始・追加指示・停止でき、合言葉の無い依頼・古い依頼・処理済みの依頼は実行しない', async () => {
    const { root, project } = await makeWorkspace()
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    const dir = join(root, '.ferret', 'agent-loop')
    await mkdir(dir, { recursive: true })
    let releaseReview!: () => void
    const reviewHold = new Promise<void>((resolve) => { releaseReview = resolve })
    let reviewStarted!: () => void
    const reviewStartedPromise = new Promise<void>((resolve) => { reviewStarted = resolve })
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      isLoopControlToken: (token) => token === 'secret-token',
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runner: async (opts) => {
        if (opts.role === 'reviewer') {
          reviewStarted()
          await Promise.race([reviewHold, new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }))])
          if (opts.signal.aborted) return { output: '', stderr: '', exitCode: null, durationMs: 10, aborted: true, timedOut: false }
          return ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"ok","findings":[]}</ferret_verdict>')
        }
        return ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
      }
    })
    const request = async (body: Record<string, unknown>) => {
      await writeFile(join(dir, 'control.json'), JSON.stringify(body))
      await service.handleControlFile()
      return JSON.parse(await readFile(join(dir, 'control-result.json'), 'utf8')) as { id: string; ok: boolean; message: string; runId?: string }
    }
    const now = () => new Date().toISOString()

    // 合言葉が違う（リポジトリに置かれただけのファイル）→ 実行しない
    expect(await request({ id: 'r1', token: 'guess', at: now(), action: 'start' })).toMatchObject({ id: 'r1', ok: false })
    expect((await service.getState()).runs).toHaveLength(0)
    // 古い依頼 → 実行しない
    expect(await request({ id: 'r2', token: 'secret-token', at: new Date(Date.now() - 3600_000).toISOString(), action: 'start' })).toMatchObject({ id: 'r2', ok: false })
    expect((await service.getState()).runs).toHaveLength(0)

    // 開始（この実行だけの設定つき）
    const started = await request({ id: 'r3', token: 'secret-token', at: now(), action: 'start', config: { goal: 'From terminal', maxRounds: 2, securityMode: 'off', gitCheckpointMode: 'off', enforceDeterministicGate: false } })
    expect(started).toMatchObject({ id: 'r3', ok: true })
    expect(started.runId).toBeTruthy()
    await reviewStartedPromise
    // 同じ依頼をもう一度読んでも、二重には実行しない
    await service.handleControlFile()
    expect((await service.getState()).runs).toHaveLength(1)
    // 実行中の開始は断る
    expect(await request({ id: 'r4', token: 'secret-token', at: now(), action: 'start' })).toMatchObject({ ok: false, runId: started.runId })
    // 追加指示
    expect(await request({ id: 'r5', token: 'secret-token', at: now(), action: 'steer', note: 'Look at the billing screen first' })).toMatchObject({ ok: true })
    expect((await service.getState()).runs[0]!.steeringNotes.map((n) => n.text)).toContain('Look at the billing screen first')
    // 停止
    expect(await request({ id: 'r6', token: 'secret-token', at: now(), action: 'stop' })).toMatchObject({ ok: true, runId: started.runId })
    await waitForStatus(service, (s) => s.activeRunId === null && s.runs[0]?.status === 'stopped', 10_000)
    releaseReview()
  }, 30_000)

  it('統括はループの外: メイン Agent を呼ばず、レビューが価値要件を判定し、統括が足した項目・追加の確認コマンド・監査 subagent が効く', async () => {
    const { root, project } = await makeWorkspace()
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    const dir = join(root, '.ferret', 'agent-loop')
    await mkdir(dir, { recursive: true })
    const sequence: string[] = []
    const reviewPrompts: string[] = []
    const implPrompts: string[] = []
    const auditPrompts: string[] = []
    let implemented = false
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      isLoopControlToken: (token) => token === 'secret-token',
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runDeterministicGate: async (_root, command) => ({ command, ok: command !== 'lint-cmd' || implemented, exitCode: command !== 'lint-cmd' || implemented ? 0 : 1, durationMs: 5, outputTail: 'lint: 2 problems' }),
      runner: async (opts) => {
        sequence.push(opts.role)
        if (opts.role === 'reviewer') {
          reviewPrompts.push(opts.prompt)
          const verified = implemented ? '\n[MANAGER-ITEM M1] done: the export button downloads a CSV' : ''
          return ok(`<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"looks fine","findings":[],"valueChecks":[{"id":"V1","status":"verified","note":"saw the dashboard"}]}</ferret_verdict>${verified}`)
        }
        if (opts.role === 'implementer') {
          implPrompts.push(opts.prompt)
          implemented = true
          return ok('<ferret_report>{"summary":"done","filesChanged":[],"completedItems":["MGR-M1","CHK-LINT"],"remainingItems":[]}</ferret_report>')
        }
        if (opts.role === 'security') {
          auditPrompts.push(opts.prompt)
          return ok('<ferret_verdict>{"verdict":"ok","summary":"clean","findings":[]}</ferret_verdict>')
        }
        return ok('<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"ok","acceptedFindings":[],"dismissedFindings":[],"valueChecks":[]}</ferret_triage>')
      }
    })
    // 統括（ターミナル）が項目を足す
    await writeFile(join(dir, 'control.json'), JSON.stringify({ id: 'a1', token: 'secret-token', at: new Date().toISOString(), action: 'add-items', items: [{ title: 'Add a CSV export button', detail: 'On the report screen', acceptanceCriteria: 'Clicking it downloads a CSV' }] }))
    await service.handleControlFile()
    expect(JSON.parse(await readFile(join(dir, 'control-result.json'), 'utf8'))).toMatchObject({ id: 'a1', ok: true })

    await service.start({
      goal: 'Terminal manager flow',
      loopMode: 'review-fix',
      maxRounds: 4,
      securityMode: 'on-approve',
      gitCheckpointMode: 'off',
      enforceDeterministicGate: false,
      valueRequirements: [{ id: 'V1', text: 'The dashboard shows revenue', status: 'pending' }],
      subagents: [{ id: 'a11y', name: 'Accessibility Auditor', instructions: 'Check keyboard access and contrast.', enabled: true, blocking: true }],
      customChecks: [{ id: 'lint', name: 'Lint', command: 'lint-cmd', enabled: true }]
    })
    const state = await waitForStatus(service, (s) => s.activeRunId === null && s.runs[0]?.status === 'approved', 20_000)
    const run = state.runs[0]!

    // 統括（メイン Agent）は一度も呼ばれない
    expect(sequence).not.toContain('main')
    expect(run.useMainAgentTriage).toBe(false)
    // レビューが価値要件を判定する
    expect(reviewPrompts[0]).toContain('Value requirements (you judge them in this loop)')
    expect(run.valueRequirements?.[0]?.status).toBe('verified')
    // レビューは OK でも、統括が足した項目と失敗している確認コマンドが実装へ渡る
    expect(implPrompts).toHaveLength(1)
    expect(implPrompts[0]).toContain('Add a CSV export button')
    expect(implPrompts[0]).toContain('Check "Lint" fails')
    expect(run.rounds[0]!.customChecks).toEqual([expect.objectContaining({ id: 'lint', ok: false })])
    // 次のレビューで確かめさせ、できていれば done になる
    expect(reviewPrompts[1]).toContain('Items added by the manager')
    expect(reviewPrompts[1]).toContain('M1 [handed] Add a CSV export button')
    const items = JSON.parse(await readFile(join(dir, 'manager-items.json'), 'utf8')) as { items: Array<{ id: string; status: string }> }
    expect(items.items).toEqual([expect.objectContaining({ id: 'M1', status: 'done' })])
    // セキュリティ監査に続けて、足した監査 subagent が動く
    expect(auditPrompts).toHaveLength(2)
    expect(auditPrompts[1]).toContain('Accessibility Auditor')
    expect(auditPrompts[1]).toContain('Check keyboard access and contrast.')
    const last = run.rounds[run.rounds.length - 1]!
    expect(last.audits?.map((a) => a.auditId ?? 'security')).toEqual(['security', 'a11y'])
  }, 40_000)

  it('監査 subagent の指摘は実装へ渡り、blocking でない subagent の指摘では止めない', async () => {
    const { root, project } = await makeWorkspace()
    const ok = (output: string) => ({ output, stderr: '', exitCode: 0, durationMs: 10, aborted: false, timedOut: false })
    const implPrompts: string[] = []
    let perfCalls = 0
    const service = new AgentLoopService({
      getWorkspace: () => ({ root, project }),
      getAgentPrefs: () => DEFAULT_AGENT_PREFERENCES,
      emitState: () => {},
      emitLog: () => {},
      discoverModels: async () => ({}),
      runDeterministicTools: async () => [],
      runner: async (opts) => {
        if (opts.role === 'reviewer') return ok('<ferret_verdict>{"verdict":"ok","valueProofScore":95,"summary":"fine","findings":[]}</ferret_verdict>')
        if (opts.role === 'implementer') {
          implPrompts.push(opts.prompt)
          return ok('<ferret_report>{"summary":"done","filesChanged":[],"completedItems":[],"remainingItems":[]}</ferret_report>')
        }
        if (opts.prompt.includes('**Performance Auditor**')) {
          perfCalls += 1
          return ok(perfCalls === 1
            ? '<ferret_verdict>{"verdict":"needs_changes","summary":"slow list","findings":[{"id":"P1","severity":"high","category":"bug","title":"List renders 5000 rows at once","detail":"Virtualize it"}]}</ferret_verdict>'
            : '<ferret_verdict>{"verdict":"ok","summary":"fast","findings":[]}</ferret_verdict>')
        }
        if (opts.prompt.includes('**Copy Auditor**')) {
          return ok('<ferret_verdict>{"verdict":"needs_changes","summary":"typo","findings":[{"id":"C1","severity":"low","category":"ui","title":"Typo in footer","detail":"fix"}]}</ferret_verdict>')
        }
        return ok('<ferret_verdict>{"verdict":"ok","summary":"clean","findings":[]}</ferret_verdict>')
      }
    })
    await service.start({
      goal: 'Subagents',
      loopMode: 'review-fix',
      maxRounds: 4,
      securityMode: 'on-approve',
      gitCheckpointMode: 'off',
      enforceDeterministicGate: false,
      subagents: [
        { id: 'perf', name: 'Performance Auditor', instructions: 'Find slow screens.', enabled: true, blocking: true },
        { id: 'copy', name: 'Copy Auditor', instructions: 'Find typos.', enabled: true, blocking: false }
      ]
    })
    const state = await waitForStatus(service, (s) => s.activeRunId === null && s.runs[0]?.status === 'approved', 20_000)
    expect(implPrompts).toHaveLength(1)
    expect(implPrompts[0]).toContain('List renders 5000 rows at once')
    expect(implPrompts[0]).not.toContain('Typo in footer')
    const last = state.runs[0]!.rounds[state.runs[0]!.rounds.length - 1]!
    expect(last.audits?.find((a) => a.auditId === 'copy')?.verdict).toBe('needs_changes')
    expect(last.security?.verdict).toBe('ok')
  }, 40_000)
})
