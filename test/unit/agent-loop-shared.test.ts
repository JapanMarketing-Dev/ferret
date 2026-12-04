import { describe, expect, it } from 'vitest'
import {
  DEFAULT_AGENT_LOOP_CONFIG,
  DEFAULT_FALLBACK_IMPLEMENTER,
  DEFAULT_LOOP_ROLES,
  applyGoalCommand,
  benchmarksFromProjectTargets,
  buildHeadlessAgentArgv,
  buildImplementerPrompt,
  buildReviewerPrompt,
  buildSecurityPrompt,
  computeFindingsTrend,
  defaultModelForAgent,
  detectReviewStagnation,
  formatModelDisplay,
  isLoopRunning,
  isValidLoopRunId,
  mergeLoopLessons,
  modelsForAgent,
  normalizeGoalInput,
  parseImplementReport,
  parseStepVerdict,
  pickImplementerForRound,
  sanitizeAgentLoopConfig,
  sanitizeBenchmarkUrl,
  sanitizeModelName
} from '@shared/agentLoop'
import { decodeCenterTab, encodeCenterTab } from '@shared/projectSession'

describe('エージェントループの既定値とサニタイズ', () => {
  it('既定の分類は Reviewer=claude(fable), Implementer=antigravity(gemini-4-neon-high), Security=codex(gpt-daybreak-blue-latest)', () => {
    expect(DEFAULT_LOOP_ROLES.reviewer).toEqual({ agent: 'claude', model: 'fable', extraArgs: '' })
    expect(DEFAULT_LOOP_ROLES.implementer).toEqual({ agent: 'antigravity', model: 'gemini-4-neon-high', extraArgs: '' })
    expect(DEFAULT_LOOP_ROLES.security).toEqual({ agent: 'codex', model: 'gpt-daybreak-blue-latest', extraArgs: '' })
    expect(DEFAULT_AGENT_LOOP_CONFIG.executionMode).toBe('auto')
    expect(DEFAULT_AGENT_LOOP_CONFIG.securityMode).toBe('on-approve')
    expect(DEFAULT_AGENT_LOOP_CONFIG.useGoalCommand).toBe(true)
    expect(DEFAULT_AGENT_LOOP_CONFIG.useChrome).toBe(true)
  })

  it('Agent ごとのモデル一覧・バージョン表示・既定モデル切替が正しく動く', () => {
    expect(defaultModelForAgent('codex')).toBe('gpt-daybreak-blue-latest')
    expect(defaultModelForAgent('antigravity')).toBe('gemini-4-neon-high')
    expect(defaultModelForAgent('claude')).toBe('fable')

    const codexModels = modelsForAgent('codex')
    expect(codexModels.some((m) => m.id === 'gpt-daybreak-blue-latest')).toBe(true)
    expect(codexModels.some((m) => m.id === 'gpt-6.2-sol')).toBe(true)

    expect(formatModelDisplay('gpt-daybreak-blue-latest', 'codex')).toBe('Daybreak Blue (gpt-daybreak-blue-latest)')
    expect(formatModelDisplay('fable', 'claude')).toBe('Claude Fable (fable → claude-fable-5-2)')
    expect(formatModelDisplay('claude-opus-5-5-20261201', 'claude')).toBe('claude-opus-5-5-20261201')
  })

  it('/goal コマンドの正規化と対応 Agent への付与が正しく動く', () => {
    expect(normalizeGoalInput('/goal  改善をやり切る')).toEqual({ goal: '改善をやり切る', explicitGoalCommand: true })
    expect(normalizeGoalInput('普通に改善する')).toEqual({ goal: '普通に改善する', explicitGoalCommand: false })

    expect(applyGoalCommand('Fix all bugs', 'antigravity', true)).toBe('/goal Fix all bugs')
    expect(applyGoalCommand('/goal Fix all bugs', 'antigravity', true)).toBe('/goal Fix all bugs')
    expect(applyGoalCommand('Audit security', 'codex', true)).toBe('/goal Audit security')
    expect(applyGoalCommand('Review app', 'claude', true)).toBe('Review app')
    expect(applyGoalCommand('Fix all bugs', 'antigravity', false)).toBe('Fix all bugs')
  })

  it('レビュー指摘が減らない場合に停滞検出し、代替 Agent へ切り替える', () => {
    const emptyCtx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const mkReview = (count: number, severity: 'high' | 'medium' = 'high') => ({
      role: 'reviewer' as const,
      agent: 'claude' as const,
      model: 'fable',
      verdict: count === 0 ? ('ok' as const) : ('needs_changes' as const),
      summary: `${count} findings`,
      findings: Array.from({ length: count }, (_, i) => ({ id: `F${i + 1}`, severity, category: 'bug' as const, title: `Bug ${i + 1}`, detail: 'd' })),
      lessons: [],
      startedAt: '',
      finishedAt: '',
      durationMs: 10,
      exitCode: 0
    })

    const r1 = { round: 1, startedAt: '', context: emptyCtx, review: mkReview(3) }
    const r2Decreased = { round: 2, startedAt: '', context: emptyCtx, review: mkReview(1) }
    const r2Stalled = { round: 2, startedAt: '', context: emptyCtx, review: mkReview(3) }

    expect(detectReviewStagnation([], r1.review).stalled).toBe(false)
    expect(detectReviewStagnation([r1], r2Decreased.review).stalled).toBe(false)
    expect(detectReviewStagnation([r1], r2Stalled.review).stalled).toBe(true)
    expect(computeFindingsTrend([r1, r2Decreased])).toEqual([3, 1])

    const picked = pickImplementerForRound({
      roles: DEFAULT_LOOP_ROLES,
      autoFallbackOnStall: true,
      fallbackImplementer: DEFAULT_FALLBACK_IMPLEMENTER
    }, true)
    expect(picked.escalated).toBe(true)
    expect(picked.roleCfg).toEqual({ agent: 'codex', model: 'gpt-daybreak-blue-latest', extraArgs: '' })
  })

  it('モデル名はフラグ注入や空白を弾き、安全な名前だけ通す', () => {
    expect(sanitizeModelName('fable')).toBe('fable')
    expect(sanitizeModelName('gemini-4-neon')).toBe('gemini-4-neon')
    expect(sanitizeModelName('anthropic/claude-4.5')).toBe('anthropic/claude-4.5')
    expect(sanitizeModelName('--dangerously-skip-permissions')).toBe('')
    expect(sanitizeModelName('model; rm -rf /')).toBe('')
  })

  it('ベンチマーク URL は http/https のみ通して資格情報を落とし、プロジェクトの reference 確認先も拾う', () => {
    expect(sanitizeBenchmarkUrl('https://user:pw@t3.codes/app')).toBe('https://t3.codes/app')
    expect(sanitizeBenchmarkUrl('file:///etc/passwd')).toBeNull()
    expect(sanitizeBenchmarkUrl('javascript:alert(1)')).toBeNull()

    const bms = benchmarksFromProjectTargets([
      { id: '1', label: 'local', url: 'http://localhost:3000' },
      { id: '2', label: 'T3 Code', url: 'https://t3.codes/', purpose: 'reference' },
      { id: '3', label: '競合A', url: 'https://competitor.example.com' }
    ])
    expect(bms.map((b) => b.url)).toEqual(['https://t3.codes/', 'https://competitor.example.com/'])
    expect(bms.every((b) => b.fromTarget)).toBe(true)
  })

  it('設定の異常値（範囲外の回数・壊れた役割）を既定に丸め、parallel / useGoalCommand / useChrome を保持する', () => {
    const cfg = sanitizeAgentLoopConfig({
      maxRounds: 99,
      executionMode: 'supervised',
      securityMode: 'parallel',
      useGoalCommand: false,
      useChrome: false,
      roles: {
        reviewer: { agent: 'not-an-agent', model: '--bad' },
        implementer: { agent: 'gemini', model: 'gemini-2.5-pro' }
      }
    })
    expect(cfg.maxRounds).toBe(30)
    expect(cfg.executionMode).toBe('supervised')
    expect(cfg.securityMode).toBe('parallel')
    expect(cfg.useGoalCommand).toBe(false)
    expect(cfg.useChrome).toBe(false)
    expect(cfg.roles.reviewer.agent).toBe('claude')
    expect(cfg.roles.reviewer.model).toBe('')
    expect(cfg.roles.implementer.agent).toBe('gemini')
    expect(cfg.roles.implementer.model).toBe('gemini-2.5-pro')
    expect(isLoopRunning('reviewing_and_security')).toBe(true)
  })

  it('runId と中央タブ agent-loop の検証', () => {
    expect(isValidLoopRunId('20261204-120000-ab12')).toBe(true)
    expect(isValidLoopRunId('../escape')).toBe(false)
    expect(isValidLoopRunId('a/b')).toBe(false)
    expect(encodeCenterTab('agent-loop', '/p')).toBe('agent-loop')
    expect(decodeCenterTab('agent-loop', '/p')).toBe('agent-loop')
  })
})

describe('ヘッドレス CLI 引数の組み立て', () => {
  it('claude / antigravity / codex / gemini ごとに正しい非対話 argv（--chrome・features.goals 含む）を作る', () => {
    const claude = buildHeadlessAgentArgv({ agent: 'claude', role: 'reviewer', model: 'fable', skipPermissions: true, useChrome: true })
    expect(claude).toEqual({ ok: true, argv: ['-p', '--output-format', 'text', '--model', 'fable', '--chrome', '--dangerously-skip-permissions'], promptViaStdin: true })

    const claudeNoChrome = buildHeadlessAgentArgv({ agent: 'claude', role: 'reviewer', model: 'fable', skipPermissions: true, useChrome: true, extraArgs: '--no-chrome' })
    expect(claudeNoChrome).toEqual({ ok: true, argv: ['-p', '--output-format', 'text', '--model', 'fable', '--dangerously-skip-permissions', '--no-chrome'], promptViaStdin: true })

    const agy = buildHeadlessAgentArgv({ agent: 'antigravity', role: 'implementer', model: 'gemini-4-neon-high', skipPermissions: false })
    expect(agy).toEqual({ ok: true, argv: ['-p', '--output-format', 'text', '--model', 'gemini-4-neon-high'], promptViaStdin: true })

    const codexSec = buildHeadlessAgentArgv({ agent: 'codex', role: 'security', model: 'gpt-daybreak-blue-latest', skipPermissions: false, useGoalCommand: true, outputLastMessageFile: '/tmp/out.txt' })
    expect(codexSec).toEqual({ ok: true, argv: ['exec', '-m', 'gpt-daybreak-blue-latest', '-c', 'features.goals=true', '--sandbox', 'read-only', '-o', '/tmp/out.txt', '-'], promptViaStdin: true })

    const codexYolo = buildHeadlessAgentArgv({ agent: 'codex', role: 'security', model: 'o3', skipPermissions: true })
    expect(codexYolo).toEqual({ ok: true, argv: ['exec', '-m', 'o3', '--dangerously-bypass-approvals-and-sandbox', '-'], promptViaStdin: true })

    const agyYolo = buildHeadlessAgentArgv({ agent: 'antigravity', role: 'implementer', model: 'gemini-4-neon-high', skipPermissions: true })
    expect(agyYolo).toEqual({ ok: true, argv: ['-p', '--output-format', 'text', '--model', 'gemini-4-neon-high', '--dangerously-skip-permissions'], promptViaStdin: true })

    const gemini = buildHeadlessAgentArgv({ agent: 'gemini', role: 'implementer', model: 'gemini-2.5-pro', skipPermissions: true })
    expect(gemini).toEqual({ ok: true, argv: ['-p', '', '-m', 'gemini-2.5-pro'], promptViaStdin: true })
  })
})

describe('判定のパースとプロンプト生成・教訓の蓄積', () => {
  it('<ferret_verdict> から OK・価値スコア・指摘・教訓を読む（critical/high があれば ok でも needs_changes にする）', () => {
    const ok = parseStepVerdict(
      'Review complete.\n<ferret_verdict>{"verdict":"ok","valueProofScore":92,"summary":"Value proven","findings":[],"lessons":["Always check console errors"]}</ferret_verdict>',
      'reviewer'
    )
    expect(ok.verdict).toBe('ok')
    expect(ok.valueProofScore).toBe(92)
    expect(ok.lessons).toEqual(['Always check console errors'])
    expect(ok.parseFallback).toBe(false)

    const guarded = parseStepVerdict(
      '<ferret_verdict>{"verdict":"ok","summary":"Mostly fine","findings":[{"id":"F1","severity":"high","category":"error","title":"Uncaught TypeError","detail":"Crash on click"}]}</ferret_verdict>',
      'reviewer'
    )
    expect(guarded.verdict).toBe('needs_changes')
    expect(guarded.findings).toHaveLength(1)

    const fallback = parseStepVerdict('Something went wrong without JSON', 'security')
    expect(fallback.verdict).toBe('needs_changes')
    expect(fallback.parseFallback).toBe(true)
    expect(fallback.findings[0]?.category).toBe('security')
  })

  it('<ferret_fix> の修正レポートをパースする', () => {
    const fix = parseImplementReport('Done!\n<ferret_fix>{"summary":"Fixed crash","filesChanged":["src/app.ts"],"testsRun":"pnpm test:unit: 10 passed"}</ferret_fix>')
    expect(fix).toEqual({ summary: 'Fixed crash', filesChanged: ['src/app.ts'], testsRun: 'pnpm test:unit: 10 passed' })
  })

  it('プロンプトにスクショ・ベンチマーク・エラーログ・前回の教訓・ステアリング指示が含まれる', () => {
    const context = {
      collectedAt: '2026-12-04T09:00:00.000Z',
      appShots: [{ kind: 'app' as const, label: 'Home', url: 'http://localhost:3000', image: '.ferret/agent-loop/r1/round-1/screens/app-live.jpg', capturedAt: '2026-12-04T09:00:00.000Z' }],
      benchmarkShots: [{ kind: 'benchmark' as const, label: 'T3 Code', url: 'https://t3.codes/', image: '.ferret/agent-loop/r1/round-1/screens/benchmark-1.jpg', capturedAt: '2026-12-04T09:00:00.000Z' }],
      benchmarkUrls: [{ label: 'T3 Code', url: 'https://t3.codes/' }],
      errors: [{ id: 'e1', at: '2026-12-04T09:00:00.000Z', kind: 'console-error' as const, message: 'TypeError: x is null' }],
      previousLessonsCount: 1,
      previousFeedbackSnippet: 'Keep headers compact',
      feedbackSources: ['ferret-feedback (10 themes)', 'project plans (2)'],
      feedbackFilePath: '/home/user/.claude/skills/ferret-feedback/feedback.md',
      valueUseCaseSummary: '- Core flow (partial)'
    }

    const reviewPrompt = buildReviewerPrompt({
      projectName: 'DemoApp',
      goal: 'Prove onboarding value',
      round: 1,
      maxRounds: 5,
      context,
      previousRounds: [],
      steeringNotes: [{ at: '2026-12-04T09:00:00.000Z', round: 1, text: 'Check dark theme contrast' }],
      lessons: '- Always verify empty states',
      useChrome: true
    })
    expect(reviewPrompt).toContain('app-live.jpg')
    expect(reviewPrompt).toContain('benchmark-1.jpg')
    expect(reviewPrompt).toContain('https://t3.codes/')
    expect(reviewPrompt).toContain('TypeError: x is null')
    expect(reviewPrompt).toContain('Always verify empty states')
    expect(reviewPrompt).toContain('Check dark theme contrast')
    expect(reviewPrompt).toContain('Live Chrome / Browser Verification')
    expect(reviewPrompt).toContain('ferret-feedback (10 themes)')
    expect(reviewPrompt).toContain('/home/user/.claude/skills/ferret-feedback/feedback.md')

    const implPrompt = buildImplementerPrompt({
      projectName: 'DemoApp',
      goal: 'Prove onboarding value',
      round: 1,
      maxRounds: 5,
      source: 'both',
      findings: [
        { id: 'F1', severity: 'high', category: 'benchmark', title: 'Missing diff view', detail: 'Add unified diff', benchmarkGap: 'T3 Code shows diffs inline' },
        { id: 'S1', severity: 'critical', category: 'security', title: 'Escape HTML', detail: 'XSS risk' }
      ],
      reviewSummary: '[Review] Needs diff view\n[Security] XSS risk',
      context,
      steeringNotes: [],
      lessons: '- Always verify empty states'
    })
    expect(implPrompt).toContain('Reviewer and Security Auditor (running in parallel)')
    expect(implPrompt).toContain('Missing diff view')
    expect(implPrompt).toContain('Escape HTML')
    expect(implPrompt).toContain('T3 Code shows diffs inline')

    const secPrompt = buildSecurityPrompt({
      projectName: 'DemoApp',
      goal: 'Prove onboarding value',
      round: 1,
      maxRounds: 5,
      gitDiffStat: 'src/a.ts | 10 ++',
      gitDiffSnippet: '+const x = 1',
      context,
      previousRounds: []
    })
    expect(secPrompt).toContain('Security Auditor')
    expect(secPrompt).toContain('+const x = 1')
  })

  it('前回の指摘・教訓を重複なく lessons.md に蓄積する', () => {
    const first = mergeLoopLessons('', {
      id: 'run-1',
      goal: 'Test',
      steeringNotes: [{ at: '2026-12-04T00:00:00Z', round: 1, text: 'Keep layout dense' }],
      rounds: [
        {
          round: 1,
          startedAt: '2026-12-04T00:00:00Z',
          context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' },
          review: {
            role: 'reviewer',
            agent: 'claude',
            model: 'fable',
            verdict: 'needs_changes',
            summary: 'Fix error',
            findings: [{ id: 'F1', severity: 'high', category: 'error', title: 'Fix null crash', detail: 'd', acceptanceCriteria: 'No console errors' }],
            lessons: ['Check mobile layout'],
            startedAt: '',
            finishedAt: '',
            durationMs: 10,
            exitCode: 0
          }
        }
      ]
    })
    expect(first).toContain('- Check mobile layout')
    expect(first).toContain('- [error] Fix null crash → No console errors')
    expect(first).toContain('- [human] Keep layout dense')

    // 同じ教訓は重複追加しない
    const second = mergeLoopLessons(first, {
      id: 'run-2',
      goal: 'Test',
      steeringNotes: [{ at: '2026-12-04T00:00:00Z', round: 1, text: 'Keep layout dense' }],
      rounds: []
    })
    expect(second).toBe(first)
  })
})
