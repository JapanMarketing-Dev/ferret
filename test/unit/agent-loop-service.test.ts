import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AGENT_LOOP_LESSONS_FILE,
  isLoopRunning,
  type AgentLoopState,
  type LoopLiveLog,
  type LoopRole
} from '@shared/agentLoop'
import { DEFAULT_AGENT_PREFERENCES, type Project } from '@shared/types'
import { summarizeCrossProjectFeedback } from '../../src/main/agentLoop/context'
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
    expect(lessons).toContain('Fix checkout TypeError')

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
    expect(seen[0]!.prompt).toContain('Live Chrome Full-Screen & Full-Feature Verification')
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
    await service.start({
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
})
