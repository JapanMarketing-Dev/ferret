import { describe, expect, it } from 'vitest'
import {
  buildImplementerPrompt,
  buildReviewerPrompt,
  DEFAULT_AGENT_LOOP_CONFIG,
  evaluateRoundQualityGate,
  parseStepVerdict,
  sanitizeAgentLoopConfig,
  type LoopRoundContext
} from '@shared/agentLoop'
import {
  ACCEPTANCE_LIMITS,
  answerAcceptanceQuestion,
  applyQuestionDefaults,
  createEmptyAcceptanceState,
  extractTestObjections,
  findingsFromAcceptanceTests,
  formatQuestionsMarkdown,
  mergeAuthoredAcceptance,
  parseAuthoredAcceptance,
  recordAcceptanceResults,
  sanitizeAcceptanceCommand,
  sanitizeAcceptanceFile,
  sanitizeAcceptanceState,
  selectAcceptanceWork,
  summarizeAcceptance
} from '@shared/agentLoopAcceptance'

const NOW = '2026-12-05T00:00:00.000Z'

const authored = parseAuthoredAcceptance({
  acceptanceTests: [
    { id: 'AT-price', title: 'Price matches on every screen', file: 'tests/acceptance/price.test.ts', command: 'npx vitest run tests/acceptance/price.test.ts', covers: 'V1' },
    { id: 'AT-label', title: 'Plan label is shown', file: 'tests/acceptance/label.test.ts', command: 'npx vitest run tests/acceptance/label.test.ts', blockedBy: ['Q1'] },
    { id: 'AT-evil', title: 'escape', file: '../outside.test.ts', command: 'npx vitest run x' },
    { id: 'AT-shell', title: 'shell', file: 'tests/a.test.ts', command: 'npx vitest run a | tee out.log' }
  ],
  questions: [
    { id: 'Q1', question: 'Which plan label is correct?', options: ['Show "Standard"', 'Show "Basic"'], recommended: 1, blocks: ['AT-label'] },
    { id: 'Q-bad', question: 'Only one option', options: ['A'] }
  ]
})

describe('Agent Loop 受け入れテスト先行モード（純粋ロジック）', () => {
  it('既定の進め方は受け入れテスト先行で、従来の進め方も選べる', () => {
    expect(DEFAULT_AGENT_LOOP_CONFIG.loopMode).toBe('acceptance-first')
    expect(sanitizeAgentLoopConfig({}).loopMode).toBe('acceptance-first')
    expect(sanitizeAgentLoopConfig({ loopMode: 'review-fix' }).loopMode).toBe('review-fix')
    expect(sanitizeAgentLoopConfig({ loopMode: 'something-else' }).loopMode).toBe('acceptance-first')
  })

  it('テストのファイルとコマンドは安全なものだけを受け付ける', () => {
    expect(sanitizeAcceptanceFile('tests/acceptance/a.test.ts')).toBe('tests/acceptance/a.test.ts')
    expect(sanitizeAcceptanceFile('./tests/a.test.ts')).toBe('tests/a.test.ts')
    for (const bad of ['../a.test.ts', '/etc/passwd', 'a/../../b', '.git/hooks/pre-commit', '.ferret/agent-loop/config.json', 'node_modules/x/index.js', 'C:/x.ts', '-rf', '']) {
      expect(sanitizeAcceptanceFile(bad)).toBe('')
    }
    expect(sanitizeAcceptanceCommand('npm run typecheck && npx vitest run tests/a.test.ts')).toBe('npm run typecheck && npx vitest run tests/a.test.ts')
    for (const bad of ['a; rm -rf .', 'a | b', 'a > out', 'echo $(whoami)', 'a `b`', 'a & b', 'a\nb', '', 'x'.repeat(ACCEPTANCE_LIMITS.maxCommandChars + 1)]) {
      expect(sanitizeAcceptanceCommand(bad)).toBe('')
    }
  })

  it('レビュー Agent の出力からテストと確認事項を取り出し、危ないもの・選択肢の足りない質問は捨てる', () => {
    expect(authored.tests.map((t) => t.id)).toEqual(['AT-price', 'AT-label'])
    expect(authored.questions.map((q) => q.id)).toEqual(['Q1'])
    expect(authored.questions[0]!.recommended).toBe(1)

    const verdict = parseStepVerdict(
      '<ferret_verdict>{"verdict":"needs_changes","summary":"s","findings":[],"acceptanceTests":[{"id":"AT-1","title":"t","file":"tests/a.test.ts","command":"npx vitest run tests/a.test.ts"}],"retireTests":["AT-old"]}</ferret_verdict>',
      'reviewer'
    )
    expect(verdict.acceptance.tests.map((t) => t.id)).toEqual(['AT-1'])
    expect(verdict.acceptance.retire).toEqual(['AT-old'])
    expect(parseStepVerdict('no json here', 'reviewer').acceptance.tests).toEqual([])
  })

  it('未回答の確認事項に縛られたテストは保留になり、人が答えると実装の対象に戻る', () => {
    const state = mergeAuthoredAcceptance(createEmptyAcceptanceState(), authored, { round: 1, runId: 'run-1', now: NOW })
    expect(state.tests.find((t) => t.id === 'AT-label')!.status).toBe('on_hold')
    expect(selectAcceptanceWork(state).map((t) => t.id)).toEqual(['AT-price'])
    expect(summarizeAcceptance(state)).toMatchObject({ total: 2, pending: 1, onHold: 1, openQuestions: 1 })

    const md = formatQuestionsMarkdown(state)
    expect(md).toContain('Which plan label is correct?')
    expect(md).toContain('Show "Basic"（おすすめ）')

    const answered = answerAcceptanceQuestion(state, 'Q1', 'Show "Standard"', NOW)
    expect(answered.questions[0]).toMatchObject({ answer: 'Show "Standard"', answeredBy: 'human' })
    expect(selectAcceptanceWork(answered).map((t) => t.id)).toEqual(['AT-price', 'AT-label'])
    // 空の回答は無視する
    expect(answerAcceptanceQuestion(state, 'Q1', '   ', NOW)).toBe(state)
    // 保存と読み直しで状態が変わらない
    expect(sanitizeAcceptanceState(JSON.parse(JSON.stringify(answered)))).toEqual(answered)
  })

  it('答えが無いまま2ラウンド過ぎたら、おすすめの選択肢で進める（人の返事待ちで止めない）', () => {
    const state = mergeAuthoredAcceptance(createEmptyAcceptanceState(), authored, { round: 3, now: NOW })
    expect(applyQuestionDefaults(state, 4, NOW).defaulted).toEqual([])
    const later = applyQuestionDefaults(state, 5, NOW)
    expect(later.defaulted).toEqual(['Q1'])
    expect(later.state.questions[0]).toMatchObject({ answer: 'Show "Basic"', answeredBy: 'default' })
    expect(later.state.tests.find((t) => t.id === 'AT-label')!.status).toBe('pending')
    // 次の実行（ラウンドが1から数え直し）でも、前の実行で聞いたままの確認事項は待たせない
    expect(applyQuestionDefaults(state, 1, NOW).defaulted).toEqual(['Q1'])
    // すでに人が答えた確認事項を、レビュー Agent が同じ ID で聞き直しても答えは消えない
    const answered = answerAcceptanceQuestion(state, 'Q1', 'Show "Standard"', NOW)
    expect(mergeAuthoredAcceptance(answered, { tests: [], questions: authored.questions, retire: [] }, { round: 6, now: NOW }).questions[0]!.answer).toBe('Show "Standard"')
  })

  it('通ったテストは通過に、落ち続けるテストは上限で要見直しになり、書き直すと試行が戻る', () => {
    let state = mergeAuthoredAcceptance(createEmptyAcceptanceState(), { ...authored, questions: [] }, { round: 1, now: NOW })
    state = recordAcceptanceResults(state, [{ id: 'AT-price', ok: true }, { id: 'AT-label', ok: false, outputTail: 'expected "Basic"' }], { countAttempt: true, now: NOW })
    expect(state.tests.find((t) => t.id === 'AT-price')).toMatchObject({ status: 'passing', passedAt: NOW })
    expect(state.tests.find((t) => t.id === 'AT-label')).toMatchObject({ status: 'pending', attempts: 1, lastOutputTail: 'expected "Basic"' })
    // 合否の確認だけ（実装を試していない）なら試行は増えない
    state = recordAcceptanceResults(state, [{ id: 'AT-label', ok: false }], { countAttempt: false, now: NOW })
    expect(state.tests.find((t) => t.id === 'AT-label')!.attempts).toBe(1)
    for (let i = 0; i < ACCEPTANCE_LIMITS.maxAttempts - 1; i++) {
      state = recordAcceptanceResults(state, [{ id: 'AT-label', ok: false }], { countAttempt: true, now: NOW })
    }
    expect(state.tests.find((t) => t.id === 'AT-label')).toMatchObject({ status: 'disputed', attempts: ACCEPTANCE_LIMITS.maxAttempts })
    expect(selectAcceptanceWork(state)).toEqual([])
    // レビュー Agent が同じ ID で書き直す → これから通すテストに戻る
    const rewritten = mergeAuthoredAcceptance(state, { tests: [authored.tests[1]!].map((t) => ({ ...t, blockedBy: undefined })), questions: [], retire: ['AT-price'] }, { round: 4, now: NOW })
    expect(rewritten.tests.map((t) => [t.id, t.status, t.attempts])).toEqual([['AT-label', 'pending', 0]])
    // 通っていたテストが落ちたら、もう一度通す対象に戻す
    const regressed = recordAcceptanceResults(state, [{ id: 'AT-price', ok: false }], { countAttempt: false, now: NOW })
    expect(regressed.tests.find((t) => t.id === 'AT-price')!.status).toBe('pending')
  })

  it('実装 Agent の具体的な異議は、上限を待たずにレビュー Agent へ戻す', () => {
    const objections = extractTestObjections(['[TEST-OBJECTION AT-label] The spec says the label is hidden on mobile', 'unrelated note'])
    expect(objections).toEqual({ 'AT-label': 'The spec says the label is hidden on mobile' })
    const state = recordAcceptanceResults(
      mergeAuthoredAcceptance(createEmptyAcceptanceState(), { ...authored, questions: [] }, { round: 1, now: NOW }),
      [{ id: 'AT-label', ok: false }],
      { countAttempt: true, now: NOW, objections }
    )
    expect(state.tests.find((t) => t.id === 'AT-label')).toMatchObject({ status: 'disputed', attempts: 1, objection: 'The spec says the label is hidden on mobile' })
  })

  it('レビュー側には「テストを先に書く」指示が、実装側には「通すテストと書き換え禁止」が渡る', () => {
    const context: LoopRoundContext = { collectedAt: NOW, appShots: [], benchmarkShots: [], benchmarkUrls: [], errors: [], previousLessonsCount: 0, previousFeedbackSnippet: '', valueUseCaseSummary: '' }
    let state = mergeAuthoredAcceptance(createEmptyAcceptanceState(), authored, { round: 1, now: NOW })
    state = answerAcceptanceQuestion(state, 'Q1', 'Show "Standard"', NOW)
    const base = { projectName: 'Demo', goal: 'g', round: 2, maxRounds: 5, context, steeringNotes: [], lessons: '' }

    const reviewer = buildReviewerPrompt({ ...base, previousRounds: [], useChrome: true, acceptance: { state, maxNewTests: 5, verifyCommand: 'npm test' } })
    expect(reviewer).toContain('Acceptance-Test-First Mode')
    expect(reviewer).toContain('"acceptanceTests"')
    expect(reviewer).toContain('Ask the human')
    expect(reviewer).toContain('Human decisions')
    expect(reviewer).toContain('Show "Standard"')
    expect(buildReviewerPrompt({ ...base, previousRounds: [], useChrome: true })).not.toContain('Acceptance-Test-First Mode')

    const work = selectAcceptanceWork(state)
    const implementer = buildImplementerPrompt({
      ...base,
      source: 'review',
      findings: findingsFromAcceptanceTests(work),
      reviewSummary: 's',
      acceptance: { state, work }
    })
    expect(implementer).toContain('Acceptance tests to make pass')
    expect(implementer).toContain('npx vitest run tests/acceptance/price.test.ts')
    expect(implementer).toContain('You may not edit, delete, skip or weaken any acceptance test file')
    expect(implementer).toContain('[TEST-OBJECTION <id>]')
  })

  it('まだ赤でも、受け入れテストが前進して失敗が増えていなければロールバックしない', () => {
    const red = (n: number) => ({ command: 'npm test', ok: false, exitCode: 1, durationMs: 1, outputTail: `Tests  ${n} failed` })
    const progressed = evaluateRoundQualityGate({ baselineGate: red(2), postGate: red(2), acceptanceProgress: { before: 0, after: 1, total: 2 } })
    expect(progressed).toMatchObject({ regressionDetected: false, passed: false })
    // 前進が無ければ従来どおり退行として扱う
    expect(evaluateRoundQualityGate({ baselineGate: red(2), postGate: red(2), acceptanceProgress: { before: 1, after: 1, total: 2 } }).regressionDetected).toBe(true)
    // テストは前進しても、全体の失敗が増えていたら退行
    expect(evaluateRoundQualityGate({ baselineGate: red(2), postGate: red(5), acceptanceProgress: { before: 0, after: 1, total: 2 } }).regressionDetected).toBe(true)
    // 緑の基準を壊した場合は、前進があっても退行
    const green = { command: 'npm test', ok: true, exitCode: 0, durationMs: 1 }
    expect(evaluateRoundQualityGate({ baselineGate: green, postGate: red(1), acceptanceProgress: { before: 0, after: 1, total: 2 } }).regressionDetected).toBe(true)
    // 通過済みの受け入れテストを壊したら、全体のゲートが緑でも退行（ゲートがそのテストを含まない場合の守り）
    const broke = evaluateRoundQualityGate({ baselineGate: green, postGate: green, acceptanceProgress: { before: 2, after: 2, total: 3, regressed: ['AT-price'] } })
    expect(broke).toMatchObject({ regressionDetected: true, passed: false })
    expect(broke.reason).toContain('AT-price')
  })
})
