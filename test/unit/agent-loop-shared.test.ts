import { describe, expect, it } from 'vitest'
import {
  DEFAULT_AGENT_LOOP_CONFIG,
  DEFAULT_AGENT_LOOP_PROMPT,
  DEFAULT_FALLBACK_IMPLEMENTER,
  DEFAULT_LOOP_ROLES,
  applyGoalCommand,
  applyValueChecks,
  benchmarksFromProjectTargets,
  buildHeadlessAgentArgv,
  buildImplementerPrompt,
  buildInteractiveAgentExtraArgs,
  buildMainTriagePrompt,
  buildReviewerPrompt,
  buildSecurityPrompt,
  buildTerminalStepRequest,
  computeFindingsTrend,
  computeRunQualityPassRate,
  createEmptyExplorationKnowledge,
  defaultModelForAgent,
  detectReviewStagnation,
  evaluateRoundQualityGate,
  formatExplorationKnowledgeMarkdown,
  formatModelDisplay,
  formatMorningSummaryMarkdown,
  isLoopRunning,
  isValidLoopRunId,
  localHealthUrlFromTargets,
  mergeLoopLessons,
  isStockEfficiencyStrategy,
  resolveEfficiencyStrategy,
  RECOMMENDED_EFFICIENCY_STRATEGY,
  detectGateInfraFailure,
  shouldTourBenchmarks,
  AGENT_LOOP_LIMITS,
  recentLessonsExcerpt,
  sanitizeCheckpointSummary,
  modelsForAgent,
  normalizeGoalInput,
  parseDeterministicFailureCount,
  parseImplementReport,
  parseMainTriage,
  parseStepVerdict,
  parseStreamJsonLine,
  pickImplementerForRound,
  roundStepArtifactPath,
  sanitizeAgentLoopConfig,
  sanitizeBenchmarkUrl,
  sanitizeLocalHealthUrl,
  sanitizeModelName,
  selectFocusedFindingsBatch,
  summarizeLiveAgentActivity,
  summarizeRunProgress,
  trimSentenceSafe,
  updateExplorationKnowledge
} from '@shared/agentLoop'
import { decodeCenterTab, encodeCenterTab } from '@shared/projectSession'

describe('エージェントループの既定値とサニタイズ', () => {
  it('既定の分類は Main=antigravity(gemini-4-neon-high), Reviewer=claude(fable), Implementer=antigravity(gemini-4-neon-high), Security=codex(gpt-daybreak-blue-latest)', () => {
    expect(DEFAULT_LOOP_ROLES.main).toEqual({ agent: 'antigravity', model: 'gemini-4-neon-high', extraArgs: '' })
    expect(DEFAULT_LOOP_ROLES.reviewer).toEqual({ agent: 'claude', model: 'fable', extraArgs: '' })
    expect(DEFAULT_LOOP_ROLES.implementer).toEqual({ agent: 'antigravity', model: 'gemini-4-neon-high', extraArgs: '' })
    expect(DEFAULT_LOOP_ROLES.security).toEqual({ agent: 'codex', model: 'gpt-daybreak-blue-latest', extraArgs: '' })
    expect(DEFAULT_AGENT_LOOP_CONFIG.executionMode).toBe('auto')
    expect(DEFAULT_AGENT_LOOP_CONFIG.executionEngine).toBe('terminal')
    expect(DEFAULT_AGENT_LOOP_CONFIG.useMainAgentTriage).toBe(false)
    expect(DEFAULT_AGENT_LOOP_CONFIG.manager).toBe('terminal')
    expect(DEFAULT_AGENT_LOOP_CONFIG.continueUntilAllValuesMet).toBe(true)
    expect(DEFAULT_AGENT_LOOP_CONFIG.autoCaptureBenchmarks).toBe(false)
    expect(DEFAULT_AGENT_LOOP_CONFIG.securityMode).toBe('off')
    expect(DEFAULT_AGENT_LOOP_CONFIG.useGoalCommand).toBe(true)
    expect(DEFAULT_AGENT_LOOP_CONFIG.useChrome).toBe(true)
    expect(DEFAULT_AGENT_LOOP_PROMPT).toContain('claudechrome')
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

  it('設定の異常値（範囲外の回数・壊れた役割）を既定に丸め、parallel / useGoalCommand / useChrome / 夜間オプションを保持する', () => {
    const cfg = sanitizeAgentLoopConfig({
      maxRounds: 200,
      maxDurationHours: 48,
      gitCheckpointMode: 'commit',
      healthCheckUrl: 'http://localhost:3000/health',
      devServerCommand: 'pnpm dev',
      executionMode: 'supervised',
      securityMode: 'parallel',
      useGoalCommand: false,
      useChrome: false,
      roles: {
        reviewer: { agent: 'not-an-agent', model: '--bad' },
        implementer: { agent: 'gemini', model: 'gemini-2.5-pro' }
      }
    })
    expect(cfg.maxRounds).toBe(100)
    expect(cfg.maxDurationHours).toBe(24)
    expect(cfg.gitCheckpointMode).toBe('commit')
    expect(cfg.healthCheckUrl).toBe('http://localhost:3000/health')
    expect(cfg.devServerCommand).toBe('pnpm dev')
    expect(cfg.executionMode).toBe('supervised')
    expect(cfg.securityMode).toBe('parallel')
    expect(cfg.useGoalCommand).toBe(false)
    expect(cfg.useChrome).toBe(false)
    expect(cfg.roles.main.agent).toBe('antigravity')
    expect(cfg.roles.reviewer.agent).toBe('claude')
    expect(cfg.roles.reviewer.model).toBe('')
    expect(cfg.roles.implementer.agent).toBe('gemini')
    expect(cfg.roles.implementer.model).toBe('gemini-2.5-pro')
    expect(isLoopRunning('reviewing_and_security')).toBe(true)
    expect(isLoopRunning('triaging')).toBe(true)

    // SSRF 防止: localhost 以外のヘルスチェック URL は必ず弾く
    expect(sanitizeLocalHealthUrl('http://127.0.0.1:8797/')).toBe('http://127.0.0.1:8797/')
    expect(sanitizeLocalHealthUrl('https://evil.example.com/')).toBe('')
    expect(sanitizeLocalHealthUrl('file:///etc/passwd')).toBe('')
    expect(localHealthUrlFromTargets([
      { id: '1', label: 'Bench', url: 'https://linear.app', purpose: 'reference' },
      { id: '2', label: 'Local', url: 'http://localhost:8797' }
    ])).toBe('http://localhost:8797/')

    const md = formatMorningSummaryMarkdown({
      id: '20261205-000000-ab12',
      projectId: 'p1',
      projectName: 'DemoApp',
      goal: 'Improve value',
      status: 'time_limit',
      createdAt: '2026-12-05T00:00:00.000Z',
      updatedAt: '2026-12-05T10:00:00.000Z',
      finishedAt: '2026-12-05T10:00:00.000Z',
      currentRound: 2,
      maxRounds: 30,
      maxDurationHours: 10,
      workingBranch: 'ferret/loop-20261205-000000-ab12',
      executionMode: 'auto',
      securityMode: 'off',
      roles: DEFAULT_LOOP_ROLES,
      benchmarks: [],
      steeringNotes: [],
      valueRequirements: [{ id: 'V1', text: 'Pricing aligned', status: 'verified', verifiedRound: 2 }],
      rounds: []
    })
    expect(md).toContain('Agent Loop 成果レポート — DemoApp')
    expect(md).toContain('1. どれぐらい良くなったか')
    expect(md).toContain('2. どこを改善したか')
    expect(md).toContain('10h 0m')
    expect(md).toContain('ferret/loop-20261205-000000-ab12')
    expect(md).toContain('V1')

    expect(
      summarizeLiveAgentActivity('\u001b[32m╭──────╮\u001b[0m\n│ ▸ Running npx vitest run src/billing.test.ts │\n{\n  "verdict": "ok"\n}\n</ferret_fix>\n')
    ).toBe('Running npx vitest run src/billing.test.ts')
    expect(
      summarizeLiveAgentActivity('╭──────╮\n│ ▸ Editing worker/api/billing.ts │\n╰──────╯\n')
    ).toBe('Editing worker/api/billing.ts')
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

  it('<ferret_fix> の修正レポート（completedItems / remainingItems 含む）をパースする', () => {
    const fix = parseImplementReport('Done!\n<ferret_fix>{"summary":"Fixed crash","completedItems":["[F1] Fixed null deref"],"remainingItems":["[F2] Polish mobile"],"filesChanged":["src/app.ts"],"testsRun":"pnpm test:unit: 10 passed"}</ferret_fix>')
    expect(fix).toEqual({
      summary: 'Fixed crash',
      filesChanged: ['src/app.ts'],
      completedItems: ['[F1] Fixed null deref'],
      remainingItems: ['[F2] Polish mobile'],
      testsRun: 'pnpm test:unit: 10 passed'
    })
  })

  it('検証対象・理解内容・ラウンド間の改善サマリー（解消した指摘・スコア変化・累計ファイル）を正しく算出する', () => {
    const rev = parseStepVerdict(
      '<ferret_verdict>{"verdict":"needs_changes","valueProofScore":48,"summary":"2 bugs","checkedScreens":["/","/pricing","Base44 dashboard"],"understandings":["Pricing page still shows legacy half-price copy"],"findings":[{"id":"F1","severity":"high","category":"value","title":"Update pricing copy","detail":"d"},{"id":"F2","severity":"medium","category":"ui","title":"Fix sidebar width","detail":"d"}]}</ferret_verdict>',
      'reviewer'
    )
    expect(rev.checkedItems).toEqual(['/', '/pricing', 'Base44 dashboard'])
    expect(rev.understandings).toEqual(['Pricing page still shows legacy half-price copy'])

    const emptyCtx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const progress = summarizeRunProgress({
      valueRequirements: [
        { id: 'V1', text: 'Pricing', status: 'verified' },
        { id: 'V2', text: 'Sidebar', status: 'failed' }
      ],
      rounds: [
        {
          round: 1,
          startedAt: '',
          context: emptyCtx,
          review: {
            role: 'reviewer', agent: 'claude', model: 'fable', verdict: 'needs_changes', valueProofScore: 48,
            summary: '2 issues', findings: rev.findings, lessons: [], startedAt: '', finishedAt: '', durationMs: 10, exitCode: 0
          },
          implement: {
            agent: 'antigravity', model: 'gemini-4-neon-high', summary: 'Updated pricing page',
            filesChanged: ['src/pricing.tsx'], completedItems: ['[F1] Updated pricing'], startedAt: '', finishedAt: '', durationMs: 20, exitCode: 0
          }
        },
        {
          round: 2,
          startedAt: '',
          context: emptyCtx,
          review: {
            role: 'reviewer', agent: 'claude', model: 'fable', verdict: 'needs_changes', valueProofScore: 82,
            summary: '1 issue left', findings: [rev.findings[1]!], lessons: [], startedAt: '', finishedAt: '', durationMs: 10, exitCode: 0
          },
          implement: {
            agent: 'antigravity', model: 'gemini-4-neon-high', summary: 'Fixed sidebar',
            filesChanged: ['src/sidebar.tsx', 'src/pricing.tsx'], startedAt: '', finishedAt: '', durationMs: 15, exitCode: 0
          }
        }
      ]
    })

    expect(progress.firstScore).toBe(48)
    expect(progress.latestScore).toBe(82)
    expect(progress.scoreDelta).toBe(34)
    expect(progress.firstFindings).toBe(2)
    expect(progress.latestFindings).toBe(1)
    expect(progress.resolvedTotal).toBe(1)
    expect(progress.verifiedValues).toBe(1)
    expect(progress.totalValues).toBe(2)
    expect(progress.totalFilesTouched).toEqual(['src/pricing.tsx', 'src/sidebar.tsx'])
    expect(progress.roundDeltas[1]!.resolvedFromPrevious).toEqual(['[F1] Update pricing copy'])
    expect(roundStepArtifactPath('r1', 2, 'implementer-prompt.md')).toBe('.ferret/agent-loop/r1/round-2/implementer-prompt.md')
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
    expect(reviewPrompt).toContain('Adversarial Human-Proxy Chrome Inspection')
    expect(reviewPrompt).toContain('DO NOT STOP AT THE TOP/LANDING PAGE')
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
    // 指摘（作業項目）は教訓欄に入れない（knowledge.md で追跡する）
    expect(first).not.toContain('Fix null crash')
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

  it('stream-json のリアルタイムイベント・対話ターミナル引数・メイン Agent 精査と価値達成ゲートが正しく動く', () => {
    // stream-json (Claude tool_use / text_delta / result)
    const toolEvt = parseStreamJsonLine(JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_start', content_block: { type: 'tool_use', name: 'mcp__claude-in-chrome__navigate' } }
    }))
    expect(toolEvt?.display).toContain('mcp__claude-in-chrome__navigate')

    const deltaEvt = parseStreamJsonLine(JSON.stringify({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Checking dashboard...' } }
    }))
    expect(deltaEvt?.display).toBe('Checking dashboard...')
    expect(deltaEvt?.assistantDelta).toBe('Checking dashboard...')

    const resultEvt = parseStreamJsonLine(JSON.stringify({ type: 'result', result: 'Final verdict text' }))
    expect(resultEvt?.finalText).toBe('Final verdict text')

    // 対話ターミナル起動引数と依頼文
    expect(buildInteractiveAgentExtraArgs({ agent: 'claude', role: 'reviewer', model: 'fable', useChrome: true })).toEqual({
      ok: true,
      args: ['--model', 'fable', '--chrome']
    })
    expect(buildInteractiveAgentExtraArgs({ agent: 'codex', role: 'security', model: 'gpt-daybreak-blue-latest', useGoalCommand: true })).toEqual({
      ok: true,
      args: ['-m', 'gpt-daybreak-blue-latest', '-c', 'features.goals=true']
    })
    const reqLine = buildTerminalStepRequest({
      role: 'implementer',
      agent: 'antigravity',
      promptFile: '.ferret/agent-loop/r1/round-1/implementer-prompt.md',
      resultFile: '.ferret/agent-loop/r1/round-1/implementer-result.json',
      useGoalCommand: true
    })
    expect(reqLine.startsWith('/goal ')).toBe(true)
    expect(reqLine).toContain('implementer-prompt.md')
    expect(reqLine).toContain('implementer-result.json')

    // Main Agent Triage: 未達の価値要件が残っていれば verdict="ok" でも強制的に needs_changes にする
    const valueReqs = [
      { id: 'V1', text: '全画面でエラー 0', status: 'pending' as const },
      { id: 'V2', text: 'ログイン後のダッシュボード比較が完了', status: 'pending' as const }
    ]
    const blocked = parseMainTriage(
      '<ferret_triage>{"verdict":"ok","allHumanValuesSatisfied":true,"summary":"Looks okay","acceptedFindings":[],"dismissedFindings":[{"id":"F2","title":"Nitpick","reason":"By design","action":"dismissed"}],"valueChecks":[{"id":"V1","status":"verified","note":"No errors"},{"id":"V2","status":"failed","note":"Dashboard still missing filter"}]}</ferret_triage>',
      [],
      valueReqs
    )
    expect(blocked.verdict).toBe('needs_changes')
    expect(blocked.allHumanValuesSatisfied).toBe(false)
    expect(blocked.dismissedFindings).toHaveLength(1)

    const updated = applyValueChecks(valueReqs, blocked.valueChecks, 1)
    expect(updated[0]!.status).toBe('verified')
    expect(updated[0]!.verifiedRound).toBe(1)
    expect(updated[1]!.status).toBe('failed')

    const triagePrompt = buildMainTriagePrompt({
      projectName: 'DemoApp',
      goal: DEFAULT_AGENT_LOOP_PROMPT,
      round: 1,
      maxRounds: 15,
      review: {
        role: 'reviewer',
        agent: 'claude',
        model: 'fable',
        verdict: 'needs_changes',
        summary: 'Found 2 issues',
        findings: [{ id: 'F1', severity: 'high', category: 'bug', title: 'Crash', detail: 'd' }],
        lessons: [],
        startedAt: '',
        finishedAt: '',
        durationMs: 10,
        exitCode: 0,
        reportFile: '.ferret/agent-loop/r1/round-1/review-report.md'
      },
      reviewReportFile: '.ferret/agent-loop/r1/round-1/review-report.md',
      triageReportFile: '.ferret/agent-loop/r1/round-1/triage.md',
      resultFile: '.ferret/agent-loop/r1/round-1/main-result.json',
      context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' },
      previousRounds: [],
      steeringNotes: [],
      lessons: '',
      systemValueStatement: 'すべての機能が1クリックで完了すること',
      valueRequirements: valueReqs
    })
    expect(triagePrompt).toContain('review-report.md')
    expect(triagePrompt).toContain('triage.md')
    expect(triagePrompt).toContain('すべての機能が1クリックで完了すること')
    expect(triagePrompt).toContain('[V1]')
  })

  it('創薬AI型の探索知識ベース・品質合格率KPI・ゼロ退行判定・敵対的分離が正しく機能する', () => {
    // 1. 失敗件数パーサ（Vitest / TypeScript）
    expect(parseDeterministicFailureCount('Tests  53 failed | 120 passed')).toBe(53)
    expect(parseDeterministicFailureCount('Found 21 errors in 8 files.')).toBe(21)

    // 2. ゼロ退行ゲート判定（緑→緑合格 / 緑→赤退行 / 赤53→赤12改善 / 赤53→赤60退行）
    const greenGate = { command: 'npm test', ok: true, exitCode: 0, durationMs: 100 }
    const red53 = { command: 'npm test', ok: false, exitCode: 1, durationMs: 100, outputTail: 'Tests  53 failed | 10 passed' }
    const red12 = { command: 'npm test', ok: false, exitCode: 1, durationMs: 100, outputTail: 'Tests  12 failed | 51 passed' }
    const red60 = { command: 'npm test', ok: false, exitCode: 1, durationMs: 100, outputTail: 'Tests  60 failed | 3 passed' }
    expect(evaluateRoundQualityGate({ baselineGate: greenGate, postGate: greenGate }).passed).toBe(true)
    expect(evaluateRoundQualityGate({ baselineGate: greenGate, postGate: red12 }).regressionDetected).toBe(true)
    const improved = evaluateRoundQualityGate({ baselineGate: red53, postGate: red12 })
    expect(improved.regressionDetected).toBe(false)
    expect(improved.passed).toBe(false)
    expect(evaluateRoundQualityGate({ baselineGate: red53, postGate: red60 }).regressionDetected).toBe(true)

    // 3. 1ラウンド品質合格率 KPI
    const passRate = computeRunQualityPassRate([
      { round: 1, startedAt: '', context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }, qualityGate: { passed: true, deterministicGreen: true, regressionDetected: false, reason: 'OK' } },
      { round: 2, startedAt: '', context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }, qualityGate: { passed: false, deterministicGreen: false, regressionDetected: true, rolledBack: true, reason: 'Regressed' } },
      { round: 3, startedAt: '', context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }, qualityGate: { passed: true, deterministicGreen: true, regressionDetected: false, reason: 'OK' } }
    ])
    expect(passRate).toEqual({ total: 3, passed: 2, failed: 1, rolledBack: 1, rate: 67 })

    // 4. バッチ上限キャップ & 創薬AI型 探索知識ベース更新
    const { batch, deferred } = selectFocusedFindingsBatch([
      { id: 'F1', severity: 'low', category: 'ui', title: 'Low item', detail: 'd' },
      { id: 'F2', severity: 'critical', category: 'bug', title: 'Billing mismatch', detail: 'd' },
      { id: 'F3', severity: 'high', category: 'value', title: 'Dead-end approval', detail: 'd' }
    ], 2)
    expect(batch.map((f) => f.id)).toEqual(['F2', 'F3'])
    expect(deferred.map((f) => f.id)).toEqual(['F1'])

    const kb = updateExplorationKnowledge(
      createEmptyExplorationKnowledge(),
      { id: 'run-1', valueRequirements: [{ id: 'V1', text: '料金モデル統一', status: 'verified' }] },
      {
        round: 1,
        startedAt: '',
        context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '', e2eTestFiles: ['tests/core.e2e.ts'] },
        triage: {
          agent: 'antigravity', model: 'gemini-4-neon-high', verdict: 'needs_changes', allHumanValuesSatisfied: false,
          summary: 'Checked', acceptedFindings: batch, dismissedFindings: [],
          valueChecks: [{ id: 'V1', status: 'verified', note: 'E2E passed' }], lessons: [],
          startedAt: '', finishedAt: '', durationMs: 10, exitCode: 0
        },
        qualityGate: { passed: false, deterministicGreen: false, regressionDetected: true, rolledBack: true, reason: 'Vitest 53 failed' }
      },
      { deferredFindings: deferred }
    )
    expect(kb.invariants.some((i) => i.id === 'V1' && i.lockedByTest === 'tests/core.e2e.ts')).toBe(true)
    expect(kb.failurePatterns.some((p) => p.domain === 'regression')).toBe(true)
    expect(kb.frontierQueue.some((q) => q.id === 'F1')).toBe(true)
    expect(kb.stats).toEqual({ totalRounds: 1, passedRounds: 0, regressionBlockedRounds: 1, qualityPassRate: 0 })

    const kbMd = formatExplorationKnowledgeMarkdown(kb)
    expect(kbMd).toContain('1ラウンド品質合格率')
    expect(kbMd).toContain('V1')
    expect(kbMd).toContain('Low item')

    // 5. 敵対的分離: Reviewer プロンプトは Implementer の自己申告（summary）を見ず、知識ベースを受け取る
    const criticPrompt = buildReviewerPrompt({
      projectName: 'DemoApp',
      goal: DEFAULT_AGENT_LOOP_PROMPT,
      round: 2,
      maxRounds: 5,
      context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' },
      previousRounds: [
        {
          round: 1,
          startedAt: '',
          context: { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' },
          implement: {
            agent: 'antigravity', model: 'gemini-4-neon-high',
            summary: 'SECRET_IMPLEMENTER_EXCUSE_SHOULD_BE_HIDDEN',
            filesChanged: ['src/billing.ts'], startedAt: '', finishedAt: '', durationMs: 10, exitCode: 0
          }
        }
      ],
      steeringNotes: [],
      lessons: '',
      knowledge: kb,
      useChrome: true
    })
    expect(criticPrompt).not.toContain('SECRET_IMPLEMENTER_EXCUSE_SHOULD_BE_HIDDEN')
    expect(criticPrompt).toContain('Cumulative Exploration Knowledge Base')
    expect(criticPrompt).toContain('Independent Adversarial Concept Critic')

    // 6. 長い価値要件（800文字）が 400 文字で途中切断されないこと＆文途中切れ防止
    const longReq = 'あ'.repeat(750)
    const cfg = sanitizeAgentLoopConfig({ valueRequirements: [{ id: 'V1', text: longReq, status: 'pending' }] })
    expect(cfg.valueRequirements[0]!.text).toBe(longReq)
    expect(trimSentenceSafe('最初の文です。次の長い文がここに続きますが安全に切られます。', 14)).toBe('最初の文です。')
  })

  it('時間あたりの品質向上に向けた経路・根本原因・死角の指示が各プロンプトに入る', () => {
    const ctx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const reviewer = buildReviewerPrompt({ projectName: 'p', goal: 'g', round: 1, maxRounds: 3, context: ctx, previousRounds: [], steeringNotes: [], lessons: '' })
    expect(reviewer).toContain('Root causes, not symptoms')
    expect(reviewer).toContain('Balance and subtraction')
    expect(reviewer).toContain('"uncheckedAreas"')
    const review = { role: 'reviewer' as const, agent: 'claude' as const, model: 'fable', verdict: 'needs_changes' as const, summary: 's', findings: [], lessons: [], startedAt: '', finishedAt: '', durationMs: 1, exitCode: 0 }
    const triage = buildMainTriagePrompt({ projectName: 'p', goal: 'g', round: 1, maxRounds: 3, review, context: ctx, previousRounds: [], steeringNotes: [], lessons: '', maxFindingsPerRound: 5 })
    expect(triage).toContain('**Subtract**')
    expect(triage).toContain('at most **5 root-cause findings**')
    expect(triage).not.toContain('<= 15 Files')
    const impl = buildImplementerPrompt({ projectName: 'p', goal: 'g', round: 1, maxRounds: 3, source: 'review', findings: [], reviewSummary: 's', context: ctx, steeringNotes: [], lessons: '' })
    expect(impl).toContain('delete or consolidate it')
    expect(impl).toContain('N+1')
    expect(impl).not.toContain('ideally <= 15 files')
  })

  it('教訓はプロンプトへ新しい側から行単位で渡す', () => {
    const lessons = ['# Agent Loop Lessons', ...Array.from({ length: 50 }, (_, i) => `- lesson ${i} ${'x'.repeat(40)}`)].join('\n')
    const excerpt = recentLessonsExcerpt(lessons, 300)
    expect(excerpt).toContain('lesson 49')
    expect(excerpt).not.toContain('lesson 0 ')
    expect(excerpt.startsWith('- lesson')).toBe(true)
    expect(excerpt.length).toBeLessThanOrEqual(300)
    expect(recentLessonsExcerpt('- short', 300)).toBe('- short')
  })

  it('チェックポイントの要約からスピナー・罫線・クォータ文言を除く', () => {
    expect(sanitizeCheckpointSummary('⡿ ⢿ ⣻ ⣽ Ge  ⣾ Gen')).toBe('checkpoint')
    expect(sanitizeCheckpointSummary('──────── > ────')).toBe('checkpoint')
    expect(sanitizeCheckpointSummary('Upgrade your subscription to increase your limits. Resets in 95h24m53s.')).toBe('checkpoint (agent stopped: usage limit reached)')
    expect(sanitizeCheckpointSummary('\u001b[32mResolved all 5 TypeScript errors\u001b[0m\nand synced')).toBe('Resolved all 5 TypeScript errors and synced')
    expect(sanitizeCheckpointSummary('旧見積コードを削除')).toBe('旧見積コードを削除')
    expect(sanitizeCheckpointSummary('')).toBe('checkpoint')
  })

  it('レビューの死角（uncheckedAreas）を解析し知識ベースのフロンティアへ積む', () => {
    const parsed = parseStepVerdict('<ferret_verdict>{"verdict":"needs_changes","summary":"s","findings":[],"uncheckedAreas":["プロジェクト0件の初回導線 — 既存組織に注入したため — 新規組織のシード"]}</ferret_verdict>', 'reviewer')
    expect(parsed.uncheckedItems).toEqual(['プロジェクト0件の初回導線 — 既存組織に注入したため — 新規組織のシード'])
    const ctx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const round = {
      round: 1, startedAt: '', context: ctx,
      review: { role: 'reviewer' as const, agent: 'claude' as const, model: 'fable', verdict: 'needs_changes' as const, summary: 's', findings: [], lessons: [], uncheckedItems: parsed.uncheckedItems, startedAt: '', finishedAt: '', durationMs: 1, exitCode: 0 }
    }
    const k1 = updateExplorationKnowledge(undefined, { id: 'r', valueRequirements: [] }, round)
    const blind = k1.frontierQueue.filter((q) => q.domain === 'coverage')
    expect(blind).toHaveLength(1)
    expect(blind[0]!.area).toBe('プロジェクト0件の初回導線')
    expect(blind[0]!.priority).toBe('high')
    // 同じ死角は重複して積まない
    const k2 = updateExplorationKnowledge(k1, { id: 'r', valueRequirements: [] }, round)
    expect(k2.frontierQueue.filter((q) => q.domain === 'coverage')).toHaveLength(1)
    // JSON が壊れていても uncheckedItems は空配列
    expect(parseStepVerdict('garbage', 'reviewer').uncheckedItems).toEqual([])
  })

  it('ガードレール: 既定は1ラウンド3件、ゲートの環境起因の失敗を見分け、ベンチマーク巡回を必要なラウンドに絞る', () => {
    expect(AGENT_LOOP_LIMITS.defaultFindingsPerRound).toBe(3)
    expect(DEFAULT_AGENT_LOOP_CONFIG.maxFindingsPerRound).toBe(3)

    expect(detectGateInfraFailure({ exitCode: 127, outputTail: '' })).toContain('127')
    expect(detectGateInfraFailure({ exitCode: 3, outputTail: 'Failed to fetch `Noto Sans JP` from https://fonts.googleapis.com/css2' })).toBeTruthy()
    expect(detectGateInfraFailure({ exitCode: 1, outputTail: 'Error: getaddrinfo ENOTFOUND registry.npmjs.org' })).toBeTruthy()
    expect(detectGateInfraFailure({ exitCode: 1, outputTail: 'Tests  12 failed | 5 passed' })).toBeNull()
    expect(detectGateInfraFailure({ exitCode: 1, outputTail: "error TS2304: Cannot find name 'x'" })).toBeNull()
    expect(detectGateInfraFailure(undefined)).toBeNull()

    const ctx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [{ label: 'Bench', url: 'https://example.com' }], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const triage = (flag?: boolean) => ({
      agent: 'claude' as const, model: 'm', verdict: 'needs_changes' as const, allHumanValuesSatisfied: false, summary: 's',
      acceptedFindings: [], dismissedFindings: [], valueChecks: [], lessons: [], startedAt: '', finishedAt: '', durationMs: 1, exitCode: 0,
      ...(flag !== undefined ? { benchmarkTourNextRound: flag } : {})
    })
    const round = (n: number, flag?: boolean, withTriage = true) => ({ round: n, startedAt: '', context: ctx, ...(withTriage ? { triage: triage(flag) } : {}) })
    expect(shouldTourBenchmarks([])).toBe(true)
    expect(shouldTourBenchmarks([round(1, false)])).toBe(false)
    expect(shouldTourBenchmarks([round(1, false), round(2, true)])).toBe(true)
    // 申告が無い精査（古い形式・解析失敗）は安全側で巡回する
    expect(shouldTourBenchmarks([round(1, false), round(2)])).toBe(true)
    // 精査の無いラウンド（やり直し・ゲート直行）は、その前の申告を引き継ぐ
    expect(shouldTourBenchmarks([round(1, false), round(2, undefined, false)])).toBe(false)

    const base = { projectName: 'p', goal: 'g', round: 2, maxRounds: 5, context: ctx, steeringNotes: [], lessons: '' }
    expect(buildReviewerPrompt({ ...base, previousRounds: [round(1, false)] })).toContain('do NOT tour them this round')
    expect(buildReviewerPrompt({ ...base, previousRounds: [round(1, true)] })).toContain('explore thoroughly in Chrome')

    const parsed = parseMainTriage('<ferret_triage>{"verdict":"needs_changes","allHumanValuesSatisfied":false,"summary":"s","acceptedFindings":[{"id":"F1","severity":"high","category":"bug","title":"t","detail":"d"}],"dismissedFindings":[],"valueChecks":[],"nextRoundBenchmarkTour":false}</ferret_triage>', [], [])
    expect(parsed.benchmarkTourNextRound).toBe(false)
  })

  it('ガードレール: 抱き合わせ禁止・時間の上限・ゲート修復とやり直しの指示がプロンプトに入る', () => {
    const ctx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const review = { role: 'reviewer' as const, agent: 'claude' as const, model: 'fable', verdict: 'needs_changes' as const, summary: 's', findings: [], lessons: [], startedAt: '', finishedAt: '', durationMs: 1, exitCode: 0 }
    const triage = buildMainTriagePrompt({ projectName: 'p', goal: 'g', round: 1, maxRounds: 3, review, context: ctx, previousRounds: [], steeringNotes: [], lessons: '' })
    expect(triage).toContain('aim for about 5 minutes')
    expect(triage).toContain('No bundling')
    expect(triage).toContain('around 40 changed files')
    expect(triage).toContain('Protect the gate')
    expect(triage).toContain('"nextRoundBenchmarkTour"')
    expect(triage).toContain('at most **3 root-cause findings**')

    const implBase = { projectName: 'p', goal: 'g', round: 2, maxRounds: 3, source: 'review' as const, findings: [], reviewSummary: 's', context: ctx, steeringNotes: [], lessons: '' }
    const plain = buildImplementerPrompt(implBase)
    expect(plain).toContain('One finding at a time')
    expect(plain).toContain('Keep the gate deterministic')
    expect(plain).not.toContain('GATE REPAIR')
    expect(plain).not.toContain('REDO AFTER ROLLBACK')

    const repair = buildImplementerPrompt({ ...implBase, gateRepair: { command: 'npm test', exitCode: 3, outputTail: 'fetch failed fonts.googleapis.com', infraHint: 'fetch failed' } })
    expect(repair).toContain('GATE REPAIR')
    expect(repair).toContain('`npm test` (exit 3)')
    expect(repair).toContain('rolls back **everything**')
    expect(repair).toContain('independent of the network')
    expect(repair).toContain('fetch failed fonts.googleapis.com')

    const redo = buildImplementerPrompt({ ...implBase, rollbackRedo: { round: 1, reason: '緑ベースラインから退行', failedPatchFile: '.ferret/agent-loop/r/round-1/failed.patch', gateOutputTail: 'exit 3' } })
    expect(redo).toContain('REDO AFTER ROLLBACK — Round 1 did not land')
    expect(redo).toContain('git apply --3way --whitespace=nowarn .ferret/agent-loop/r/round-1/failed.patch')
    expect(redo).toContain('SAME findings')
  })

  it('ロールバックされたラウンドの変更は累計の変更ファイル・完了件数に数えない', () => {
    const ctx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const impl = (files: string[]) => ({ agent: 'claude' as const, model: 'm', summary: 's', filesChanged: files, completedItems: ['[F1] done'], startedAt: '', finishedAt: '', durationMs: 1, exitCode: 0 })
    const progress = summarizeRunProgress({
      valueRequirements: [],
      rounds: [
        { round: 1, startedAt: '', context: ctx, implement: impl(['a.ts', 'b.ts', 'c.ts']), qualityGate: { passed: false, deterministicGreen: false, regressionDetected: true, rolledBack: true, reason: 'r' } },
        { round: 2, startedAt: '', context: ctx, implement: impl(['a.ts']), qualityGate: { passed: true, deterministicGreen: true, regressionDetected: false, reason: 'ok' } }
      ]
    })
    expect(progress.roundDeltas[0]!.filesChangedCount).toBe(0)
    expect(progress.roundDeltas[0]!.completedItemsCount).toBe(0)
    expect(progress.roundDeltas[1]!.filesChangedCount).toBe(1)
    expect(progress.totalFilesTouched).toEqual(['a.ts'])
  })

  it('既定の方針: 未入力・古い版の既定のままなら、いまの推奨方針が全 Agent に渡る（独自の方針は残す）', () => {
    const oldStock = [
      '1. 【ゼロ退行・1ループ品質合格率を最優先KPIにする】古い本文',
      '2. 【1ラウンド最大4件・単一ドメイン垂直完結（詰め込み・生煮え禁止）】古い本文',
      '3. 【完全独立・敵対的レビュー×局所最適化の防止】古い本文'
    ].join('\n')
    const custom = '1. 【修正できたかの判定は E2E・決定論テストで行う（局所最適化の禁止）】独自\n2. 【小さく完全に仕上げる】\n3. 【スクショ×指摘を1対1セット】'
    expect(isStockEfficiencyStrategy(RECOMMENDED_EFFICIENCY_STRATEGY)).toBe(true)
    expect(isStockEfficiencyStrategy(oldStock)).toBe(true)
    expect(isStockEfficiencyStrategy(custom)).toBe(false)
    expect(isStockEfficiencyStrategy('自由記述の方針')).toBe(false)
    expect(isStockEfficiencyStrategy('')).toBe(false)

    expect(resolveEfficiencyStrategy('')).toBe(RECOMMENDED_EFFICIENCY_STRATEGY)
    expect(resolveEfficiencyStrategy(undefined)).toBe(RECOMMENDED_EFFICIENCY_STRATEGY)
    expect(resolveEfficiencyStrategy(oldStock)).toBe(RECOMMENDED_EFFICIENCY_STRATEGY)
    expect(resolveEfficiencyStrategy(custom)).toBe(custom)

    // 保存済みの設定: 古い既定は空に戻り、独自の方針はそのまま
    expect(sanitizeAgentLoopConfig({ efficiencyStrategy: oldStock }).efficiencyStrategy).toBe('')
    expect(sanitizeAgentLoopConfig({ efficiencyStrategy: custom }).efficiencyStrategy).toBe(custom)
    expect(sanitizeAgentLoopConfig({}).maxFindingsPerRound).toBe(3)

    // 方針が空でも、推奨方針がプロンプトに入る
    const ctx = { collectedAt: '', appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    const reviewer = buildReviewerPrompt({ projectName: 'p', goal: 'g', round: 1, maxRounds: 3, context: ctx, previousRounds: [], steeringNotes: [], lessons: '' })
    expect(reviewer).toContain('【ゲートを揺らさない】')
    const impl = buildImplementerPrompt({ projectName: 'p', goal: 'g', round: 1, maxRounds: 3, source: 'review', findings: [], reviewSummary: 's', context: ctx, steeringNotes: [], lessons: '', efficiencyStrategy: custom })
    expect(impl).toContain('独自')
    expect(impl).not.toContain('【ゲートを揺らさない】')
  })
})
