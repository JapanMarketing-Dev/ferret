/**
 * Agent Loop「受け入れテスト先行」モードの純粋ロジック。
 *
 * 進め方:
 *   1. レビュー Agent（Chrome）が動いているアプリを見て、「こうなっているべき」を受け入れテスト（E2E・結合・単体）として
 *      先に書く。判断に迷う点は人間への確認事項（選択肢つき）として出す。
 *   2. 実装 Agent は、そのテストが全部通るまで実装する（この間はレビューも精査も呼ばない）。テストは書き換えられない。
 *   3. 全部通ったら、もう一度レビュー Agent が Chrome で見て、次の受け入れテストを書く。
 *
 * ここは状態の持ち方・判定・プロンプトの部品だけを置き、ファイル操作やコマンド実行は main 側（service.ts）が行う。
 */
import type { LoopFinding } from './agentLoop'

export type LoopMode = 'review-fix' | 'acceptance-first'

export const AGENT_LOOP_ACCEPTANCE_FILE = '.ferret/agent-loop/acceptance.json'
export const AGENT_LOOP_QUESTIONS_MD = '.ferret/agent-loop/questions.md'
/** 受け入れテストの写し（実装 Agent が書き換えたら、ここから元に戻す） */
export const AGENT_LOOP_ACCEPTANCE_SNAPSHOT_DIR = '.ferret/agent-loop/acceptance-tests'
/** レビュー Agent が1ラウンドで書く受け入れテストの上限 */
export const ACCEPTANCE_TESTS_PER_AUTHOR_ROUND = 5

export const ACCEPTANCE_LIMITS = {
  /** 同じテストに実装を試す回数。超えたらテスト側（大きすぎる・間違っている）を疑ってレビュー Agent へ戻す */
  maxAttempts: 3,
  maxTests: 80,
  maxQuestions: 40,
  maxOptions: 5,
  maxCommandChars: 400,
  maxTitleChars: 200,
  maxQuestionChars: 600,
  /** 確認事項に答えが無いまま、このラウンド数が過ぎたら、おすすめの選択肢で進める（ループを止めない） */
  questionDefaultAfterRounds: 2
} as const

export type LoopAcceptanceStatus = 'pending' | 'passing' | 'on_hold' | 'disputed'

export interface LoopAcceptanceTest {
  id: string
  title: string
  /** テストファイルの相対パス（実装 Agent は変更できない） */
  file: string
  /** このテストだけを流すコマンド（シェルは使わず `&&` 区切りで直接実行される） */
  command: string
  /** 対応する価値要件の ID（例: V3） */
  covers?: string
  status: LoopAcceptanceStatus
  addedRound: number
  addedRunId?: string
  /** 実装を試した回数 */
  attempts: number
  lastOutputTail?: string
  /** 実装 Agent からの異議（テストが間違っている・大きすぎる等） */
  objection?: string
  /** 答えが出るまで保留にする確認事項の ID */
  blockedBy?: string[]
  passedAt?: string
}

export interface LoopHumanQuestion {
  id: string
  question: string
  options: string[]
  /** おすすめの選択肢（options の添字） */
  recommended: number
  /** この確認事項の答えが出るまで保留にするテストの ID */
  blocks: string[]
  askedRound: number
  askedAt: string
  answer?: string
  answeredAt?: string
  answeredBy?: 'human' | 'default'
}

export interface LoopAcceptanceState {
  version: 1
  tests: LoopAcceptanceTest[]
  questions: LoopHumanQuestion[]
}

export interface AuthoredAcceptance {
  tests: Array<{ id: string; title: string; file: string; command: string; covers?: string; blockedBy?: string[] }>
  questions: Array<{ id: string; question: string; options: string[]; recommended: number; blocks: string[] }>
  /** レビュー Agent が取り下げるテストの ID（間違っていた・重複していた） */
  retire: string[]
}

export function createEmptyAcceptanceState(): LoopAcceptanceState {
  return { version: 1, tests: [], questions: [] }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/

function cleanLine(raw: unknown, max: number): string {
  return typeof raw === 'string' ? raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

function cleanId(raw: unknown): string {
  const id = cleanLine(raw, 40)
  return SAFE_ID.test(id) ? id : ''
}

/** テストファイルの相対パスとして安全か（絶対パス・親への移動・.git / .ferret の中は不可） */
export function sanitizeAcceptanceFile(raw: unknown): string {
  const file = cleanLine(raw, 300).replace(/\\/g, '/').replace(/^\.\//, '')
  if (!file || file.startsWith('/') || /^[A-Za-z]:/.test(file) || file.startsWith('-')) return ''
  const parts = file.split('/')
  if (parts.some((p) => p === '..' || p === '' || p === '.')) return ''
  if (parts[0] === '.git' || parts[0] === '.ferret' || parts[0] === 'node_modules') return ''
  return file
}

/** 1行・長さ上限内のコマンドだけを受け付ける（実行側はシェルを使わず、信頼できる実行ファイルだけを起動する） */
export function sanitizeAcceptanceCommand(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  if (/[\r\n\0]/.test(raw.trim())) return ''
  const cmd = raw.trim()
  if (!cmd || cmd.length > ACCEPTANCE_LIMITS.maxCommandChars) return ''
  if (/[;|`<>]|\$\(/.test(cmd.replace(/&&/g, ''))) return ''
  if (cmd.replace(/&&/g, '').includes('&')) return ''
  return cmd
}

function cleanIdList(raw: unknown, max = 20): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    const id = cleanId(item)
    if (id && !out.includes(id)) out.push(id)
    if (out.length >= max) break
  }
  return out
}

export function sanitizeAcceptanceState(raw: unknown): LoopAcceptanceState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const tests: LoopAcceptanceTest[] = []
  const seenTests = new Set<string>()
  for (const item of Array.isArray(r.tests) ? r.tests : []) {
    if (!item || typeof item !== 'object') continue
    const t = item as Record<string, unknown>
    const id = cleanId(t.id)
    const file = sanitizeAcceptanceFile(t.file)
    const command = sanitizeAcceptanceCommand(t.command)
    if (!id || !file || !command || seenTests.has(id)) continue
    seenTests.add(id)
    const status: LoopAcceptanceStatus =
      t.status === 'passing' || t.status === 'on_hold' || t.status === 'disputed' ? t.status : 'pending'
    const blockedBy = cleanIdList(t.blockedBy)
    const covers = cleanLine(t.covers, 40)
    const lastOutputTail = typeof t.lastOutputTail === 'string' ? t.lastOutputTail.slice(-3000) : ''
    const objection = cleanLine(t.objection, 600)
    tests.push({
      id,
      title: cleanLine(t.title, ACCEPTANCE_LIMITS.maxTitleChars) || id,
      file,
      command,
      ...(covers ? { covers } : {}),
      status,
      addedRound: typeof t.addedRound === 'number' && Number.isFinite(t.addedRound) ? Math.max(1, Math.round(t.addedRound)) : 1,
      ...(typeof t.addedRunId === 'string' && t.addedRunId ? { addedRunId: t.addedRunId.slice(0, 80) } : {}),
      attempts: typeof t.attempts === 'number' && Number.isFinite(t.attempts) ? Math.max(0, Math.round(t.attempts)) : 0,
      ...(lastOutputTail ? { lastOutputTail } : {}),
      ...(objection ? { objection } : {}),
      ...(blockedBy.length ? { blockedBy } : {}),
      ...(typeof t.passedAt === 'string' && t.passedAt ? { passedAt: t.passedAt.slice(0, 40) } : {})
    })
    if (tests.length >= ACCEPTANCE_LIMITS.maxTests) break
  }

  const questions: LoopHumanQuestion[] = []
  const seenQ = new Set<string>()
  for (const item of Array.isArray(r.questions) ? r.questions : []) {
    if (!item || typeof item !== 'object') continue
    const q = item as Record<string, unknown>
    const id = cleanId(q.id)
    const question = cleanLine(q.question, ACCEPTANCE_LIMITS.maxQuestionChars)
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o) => cleanLine(o, 240))
      .filter(Boolean)
      .slice(0, ACCEPTANCE_LIMITS.maxOptions)
    if (!id || !question || options.length < 2 || seenQ.has(id)) continue
    seenQ.add(id)
    const rec = typeof q.recommended === 'number' && Number.isFinite(q.recommended) ? Math.round(q.recommended) : 0
    const answer = cleanLine(q.answer, 600)
    questions.push({
      id,
      question,
      options,
      recommended: rec >= 0 && rec < options.length ? rec : 0,
      blocks: cleanIdList(q.blocks),
      askedRound: typeof q.askedRound === 'number' && Number.isFinite(q.askedRound) ? Math.max(1, Math.round(q.askedRound)) : 1,
      askedAt: typeof q.askedAt === 'string' ? q.askedAt.slice(0, 40) : '',
      ...(answer
        ? {
            answer,
            answeredAt: typeof q.answeredAt === 'string' ? q.answeredAt.slice(0, 40) : '',
            answeredBy: q.answeredBy === 'default' ? ('default' as const) : ('human' as const)
          }
        : {})
    })
    if (questions.length >= ACCEPTANCE_LIMITS.maxQuestions) break
  }
  return refreshAcceptanceHolds({ version: 1, tests, questions })
}

/** レビュー Agent の出力（JSON オブジェクト）から、書いたテスト・確認事項・取り下げを取り出す */
export function parseAuthoredAcceptance(obj: Record<string, unknown> | null | undefined): AuthoredAcceptance {
  const out: AuthoredAcceptance = { tests: [], questions: [], retire: [] }
  if (!obj) return out
  const seen = new Set<string>()
  for (const item of Array.isArray(obj.acceptanceTests) ? obj.acceptanceTests : []) {
    if (!item || typeof item !== 'object') continue
    const t = item as Record<string, unknown>
    const id = cleanId(t.id)
    const file = sanitizeAcceptanceFile(t.file)
    const command = sanitizeAcceptanceCommand(t.command)
    if (!id || !file || !command || seen.has(id)) continue
    seen.add(id)
    const covers = cleanLine(t.covers, 40)
    const blockedBy = cleanIdList(t.blockedBy)
    out.tests.push({
      id,
      title: cleanLine(t.title, ACCEPTANCE_LIMITS.maxTitleChars) || id,
      file,
      command,
      ...(covers ? { covers } : {}),
      ...(blockedBy.length ? { blockedBy } : {})
    })
    if (out.tests.length >= 12) break
  }
  const seenQ = new Set<string>()
  for (const item of Array.isArray(obj.questions) ? obj.questions : []) {
    if (!item || typeof item !== 'object') continue
    const q = item as Record<string, unknown>
    const id = cleanId(q.id)
    const question = cleanLine(q.question, ACCEPTANCE_LIMITS.maxQuestionChars)
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o) => cleanLine(o, 240))
      .filter(Boolean)
      .slice(0, ACCEPTANCE_LIMITS.maxOptions)
    if (!id || !question || options.length < 2 || seenQ.has(id)) continue
    seenQ.add(id)
    const rec = typeof q.recommended === 'number' && Number.isFinite(q.recommended) ? Math.round(q.recommended) : 0
    out.questions.push({
      id,
      question,
      options,
      recommended: rec >= 0 && rec < options.length ? rec : 0,
      blocks: cleanIdList(q.blocks)
    })
    if (out.questions.length >= 8) break
  }
  out.retire = cleanIdList(obj.retireTests)
  return out
}

/** 未回答の確認事項に縛られているテストを保留にし、答えが出たものは保留を解く */
export function refreshAcceptanceHolds(state: LoopAcceptanceState): LoopAcceptanceState {
  const open = new Set(state.questions.filter((q) => !q.answer).map((q) => q.id))
  const blockedByQuestion = new Set<string>()
  for (const q of state.questions) {
    if (!q.answer) for (const id of q.blocks) blockedByQuestion.add(id)
  }
  return {
    ...state,
    tests: state.tests.map((t) => {
      const held = blockedByQuestion.has(t.id) || (t.blockedBy ?? []).some((qid) => open.has(qid))
      if (t.status === 'passing' || t.status === 'disputed') return t
      if (held) return t.status === 'on_hold' ? t : { ...t, status: 'on_hold' as const }
      return t.status === 'on_hold' ? { ...t, status: 'pending' as const } : t
    })
  }
}

/**
 * レビュー Agent が書いたテスト・確認事項を状態へ取り込む。
 * - 同じ ID のテストを書き直したら、試行回数と異議を消して「これから通す」に戻す
 * - 取り下げ（retireTests）は一覧から外す
 */
export function mergeAuthoredAcceptance(
  state: LoopAcceptanceState,
  authored: AuthoredAcceptance,
  ctx: { round: number; runId?: string; now: string }
): LoopAcceptanceState {
  const retire = new Set(authored.retire)
  const tests = state.tests.filter((t) => !retire.has(t.id)).map((t) => ({ ...t }))
  for (const a of authored.tests) {
    const next: LoopAcceptanceTest = {
      id: a.id,
      title: a.title,
      file: a.file,
      command: a.command,
      ...(a.covers ? { covers: a.covers } : {}),
      status: 'pending',
      addedRound: ctx.round,
      ...(ctx.runId ? { addedRunId: ctx.runId } : {}),
      attempts: 0,
      ...(a.blockedBy?.length ? { blockedBy: a.blockedBy } : {})
    }
    const idx = tests.findIndex((t) => t.id === a.id)
    if (idx >= 0) tests[idx] = next
    else tests.push(next)
  }
  const questions = state.questions.map((q) => ({ ...q }))
  for (const a of authored.questions) {
    const idx = questions.findIndex((q) => q.id === a.id)
    // すでに答えが出ている確認事項を、同じ ID で聞き直して消さない
    if (idx >= 0 && questions[idx]!.answer) continue
    const next: LoopHumanQuestion = { ...a, askedRound: ctx.round, askedAt: ctx.now }
    if (idx >= 0) questions[idx] = { ...next, askedRound: questions[idx]!.askedRound, askedAt: questions[idx]!.askedAt }
    else questions.push(next)
  }
  return refreshAcceptanceHolds({
    version: 1,
    tests: tests.slice(-ACCEPTANCE_LIMITS.maxTests),
    questions: questions.slice(-ACCEPTANCE_LIMITS.maxQuestions)
  })
}

/** 人間が確認事項に答える（選択肢の文、または自由記述） */
export function answerAcceptanceQuestion(
  state: LoopAcceptanceState,
  questionId: string,
  answer: string,
  now: string
): LoopAcceptanceState {
  const text = cleanLine(answer, 600)
  if (!text) return state
  return refreshAcceptanceHolds({
    ...state,
    questions: state.questions.map((q) =>
      q.id === questionId ? { ...q, answer: text, answeredAt: now, answeredBy: 'human' as const } : q
    )
  })
}

/** 一定ラウンド答えが無い確認事項は、おすすめの選択肢で進める（人の返事待ちでループを止めない） */
export function applyQuestionDefaults(
  state: LoopAcceptanceState,
  currentRound: number,
  now: string,
  afterRounds: number = ACCEPTANCE_LIMITS.questionDefaultAfterRounds
): { state: LoopAcceptanceState; defaulted: string[] } {
  const defaulted: string[] = []
  const questions = state.questions.map((q) => {
    if (q.answer) return q
    // ラウンド番号は実行ごとに1から数え直す。前の実行で聞いたまま答えが無いものは、十分待ったとみなす
    const waited = currentRound >= q.askedRound ? currentRound - q.askedRound : afterRounds
    if (waited < afterRounds) return q
    defaulted.push(q.id)
    return { ...q, answer: q.options[q.recommended] ?? q.options[0]!, answeredAt: now, answeredBy: 'default' as const }
  })
  return { state: refreshAcceptanceHolds({ ...state, questions }), defaulted }
}

/** いま実装 Agent に通させるテスト（これから通す・保留でない・試行上限に達していない） */
export function selectAcceptanceWork(state: LoopAcceptanceState, maxAttempts: number = ACCEPTANCE_LIMITS.maxAttempts): LoopAcceptanceTest[] {
  return state.tests.filter((t) => t.status === 'pending' && t.attempts < maxAttempts)
}

export interface AcceptanceRunResult {
  id: string
  ok: boolean
  outputTail?: string
}

/**
 * テストを流した結果を状態へ反映する。
 * `countAttempt` が true のとき（実装を1回試した直後）は、まだ落ちているテストの試行回数を増やし、
 * 上限に達するか、実装 Agent が異議を出したら「要見直し（disputed）」にしてレビュー Agent へ戻す。
 */
export function recordAcceptanceResults(
  state: LoopAcceptanceState,
  results: readonly AcceptanceRunResult[],
  opts: { countAttempt: boolean; now: string; objections?: Readonly<Record<string, string>>; maxAttempts?: number }
): LoopAcceptanceState {
  const maxAttempts = opts.maxAttempts ?? ACCEPTANCE_LIMITS.maxAttempts
  const byId = new Map(results.map((r) => [r.id, r]))
  return refreshAcceptanceHolds({
    ...state,
    tests: state.tests.map((t) => {
      const res = byId.get(t.id)
      const objection = opts.objections?.[t.id]
      if (!res) return objection ? { ...t, objection: cleanLine(objection, 600) } : t
      if (res.ok) {
        const { lastOutputTail: _tail, objection: _obj, ...rest } = t
        void _tail
        void _obj
        return { ...rest, status: 'passing' as const, passedAt: opts.now }
      }
      const attempts = opts.countAttempt ? t.attempts + 1 : t.attempts
      // 通っていたテストが落ちた場合（退行）は、もう一度「これから通す」に戻す
      const base: LoopAcceptanceTest = {
        ...t,
        attempts,
        ...(res.outputTail ? { lastOutputTail: res.outputTail.slice(-3000) } : {}),
        ...(objection ? { objection: cleanLine(objection, 600) } : {})
      }
      if (t.status === 'on_hold') return base
      // 実装 Agent が具体的な異議を出したテストは、上限を待たずにレビュー Agent へ戻す
      return { ...base, status: attempts >= maxAttempts || objection ? ('disputed' as const) : ('pending' as const) }
    })
  })
}

/** 実装 Agent の報告（remainingItems）から、テストへの異議 `[TEST-OBJECTION <id>] 理由` を取り出す */
export function extractTestObjections(remainingItems: readonly string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of remainingItems ?? []) {
    const m = /\[TEST-OBJECTION\s+([A-Za-z0-9._-]{1,40})\]\s*(.+)/i.exec(item)
    if (m) out[m[1]!] = m[2]!.trim()
  }
  return out
}

/** 落ちている受け入れテストを、実装 Agent へ渡す指摘の形にする */
export function findingsFromAcceptanceTests(tests: readonly LoopAcceptanceTest[]): LoopFinding[] {
  return tests.map((t) => ({
    id: t.id,
    severity: 'critical' as const,
    category: 'value' as const,
    title: `Make acceptance test pass: ${t.title}`.slice(0, 200),
    detail: [
      `Acceptance test \`${t.file}\` must pass. Run it with: \`${t.command}\`.`,
      t.covers ? `Covers value requirement ${t.covers}.` : '',
      t.attempts > 0 ? `Previous implementation attempts: ${t.attempts}.` : '',
      t.lastOutputTail ? `Last failure output (tail):\n${t.lastOutputTail.slice(-1200)}` : ''
    ].filter(Boolean).join('\n'),
    file: t.file,
    acceptanceCriteria: `\`${t.command}\` exits with code 0 without modifying ${t.file}.`
  }))
}

export function summarizeAcceptance(state: LoopAcceptanceState): {
  total: number
  passing: number
  pending: number
  onHold: number
  disputed: number
  openQuestions: number
} {
  const count = (s: LoopAcceptanceStatus): number => state.tests.filter((t) => t.status === s).length
  return {
    total: state.tests.length,
    passing: count('passing'),
    pending: count('pending'),
    onHold: count('on_hold'),
    disputed: count('disputed'),
    openQuestions: state.questions.filter((q) => !q.answer).length
  }
}

function formatHumanDecisions(state: LoopAcceptanceState): string[] {
  const answered = state.questions.filter((q) => q.answer)
  if (!answered.length) return []
  return [
    '### Human decisions (binding — do not re-ask or contradict)',
    ...answered.slice(-15).map((q) => `- [${q.id}] ${q.question} → **${q.answer}**${q.answeredBy === 'default' ? ' (no reply from the human; the recommended option was applied)' : ''}`)
  ]
}

/** レビュー Agent（受け入れテストを書く役）へ渡す節 */
export function formatAcceptanceAuthorBlock(state: LoopAcceptanceState, opts: { maxNewTests: number; verifyCommand?: string }): string[] {
  const sum = summarizeAcceptance(state)
  const disputed = state.tests.filter((t) => t.status === 'disputed')
  const pending = state.tests.filter((t) => t.status === 'pending' || t.status === 'on_hold')
  const openQuestions = state.questions.filter((q) => !q.answer)
  return [
    '## Acceptance-Test-First Mode (your main deliverable this round)',
    'You do not hand the Implementer a list of complaints. You write the **acceptance tests that must pass**, the Implementer works until they all pass, and only then you look again in Chrome and write the next ones.',
    `- Operate the running app in Chrome, decide what "correct" means for the most valuable gaps, and **write up to ${opts.maxNewTests} new acceptance tests as real test files in this repository** (use the project's existing test tooling and folders). They are expected to FAIL now and pass once the behaviour is implemented.`,
    '- Choose the cheapest level that proves the behaviour: unit/integration tests for logic, data consistency and endpoints; E2E for post-login, cross-screen and multi-step flows. Each test asserts a user-visible outcome end to end (a value that must match across screens, a state transition, a file produced) — not that an element merely exists.',
    '- Write tests against what the user sees (visible text, roles, URLs, API responses), not internal ids that do not exist yet. Tests must be deterministic and offline: no production, no pay-per-use APIs, no network fonts, no fixed sleeps. If a flow needs a paid or external service, the test should require a local deterministic stub — that requirement is part of the acceptance.',
    '- One behaviour per test file, small enough to finish in one implementation pass. Do not edit product code yourself.',
    '- For each test give the exact command that runs ONLY that test (single line, programs chained with `&&` only; no pipes, redirects or shell substitutions).',
    ...(opts.verifyCommand ? [`- The full regression gate is \`${opts.verifyCommand}\`; your tests should also be picked up by it once they pass.`] : []),
    '- **Ask the human when the right behaviour is a product decision you cannot derive** from the value specification, benchmarks or past feedback: add a `questions` entry with 2–4 concrete options and your recommended one, and list the test ids it blocks. Write the rest of the tests anyway — the loop continues without waiting, and an unanswered question falls back to your recommendation.',
    '- What tests cannot judge (visual discomfort, weight of a screen, wording that feels off) still goes into `findings` with a screenshot, as before.',
    `- Current acceptance suite: ${sum.total} test(s) — ${sum.passing} passing, ${sum.pending} to pass, ${sum.onHold} on hold, ${sum.disputed} disputed; ${sum.openQuestions} open question(s). Do not duplicate what is already covered.`,
    ...(disputed.length
      ? [
          `### Disputed tests (objected to by the Implementer, or still failing after ${ACCEPTANCE_LIMITS.maxAttempts} attempts — fix the TEST side)`,
          'Decide for each: rewrite it smaller/correct under the same id (attempts reset), split it into smaller tests, or retire it via `retireTests`. Do not leave them as they are.',
          ...disputed.slice(0, 10).map((t) => `- [${t.id}] ${t.title} (\`${t.file}\`)${t.objection ? ` — Implementer objection: ${t.objection}` : ''}${t.lastOutputTail ? `\n  Last output: ${t.lastOutputTail.slice(-300).replace(/\s+/g, ' ')}` : ''}`)
        ]
      : []),
    ...(pending.length
      ? ['### Tests already written and not yet passing', ...pending.slice(0, 15).map((t) => `- [${t.id}] (${t.status}) ${t.title} (\`${t.file}\`)`)]
      : []),
    ...(openQuestions.length
      ? ['### Questions already waiting for the human (do not ask again)', ...openQuestions.slice(0, 10).map((q) => `- [${q.id}] ${q.question}`)]
      : []),
    ...formatHumanDecisions(state),
    ''
  ]
}

/** レビュー Agent の出力 JSON に足す項目の説明（<ferret_verdict> の中） */
export const ACCEPTANCE_VERDICT_FIELDS: readonly string[] = [
  '  "acceptanceTests": [',
  '    {',
  '      "id": "AT-billing-total",',
  '      "title": "Monthly fee on Home, Billing and Admin shows the same amount",',
  '      "file": "tests/acceptance/billing-total.test.ts",',
  '      "command": "npx vitest run tests/acceptance/billing-total.test.ts",',
  '      "covers": "V3",',
  '      "blockedBy": ["Q1"]',
  '    }',
  '  ],',
  '  "questions": [',
  '    {',
  '      "id": "Q1",',
  '      "question": "Concrete product decision the human must make",',
  '      "options": ["Option A (what it means)", "Option B (what it means)"],',
  '      "recommended": 0,',
  '      "blocks": ["AT-billing-total"]',
  '    }',
  '  ],',
  '  "retireTests": ["id of a test you withdraw (optional)"],'
]

/** 実装 Agent（テストを通す役）へ渡す節 */
export function formatAcceptanceImplementerBlock(
  state: LoopAcceptanceState,
  work: readonly LoopAcceptanceTest[]
): string[] {
  if (!work.length) return []
  const protectedFiles = state.tests.map((t) => t.file)
  return [
    '## Acceptance tests to make pass (this is the definition of done for this round)',
    'The Reviewer wrote these tests first. Your job is finished when every command below exits 0 and the regression gate is still green — not when you believe the behaviour is right.',
    ...work.map((t) => `- [${t.id}] ${t.title}\n  - File: \`${t.file}\`\n  - Run: \`${t.command}\`${t.attempts > 0 ? `\n  - Attempt ${t.attempts + 1} of ${ACCEPTANCE_LIMITS.maxAttempts}` : ''}`),
    '### Rules',
    `- **You may not edit, delete, skip or weaken any acceptance test file** (${protectedFiles.length} protected file(s), listed below). Ferret reverts any change to them before judging the round. Shared helpers and fixtures you add next to them are fine.`,
    '- Implement real behaviour. Do not special-case test data, hard-code expected values, or detect the test environment in product code.',
    `- If a test is wrong, contradicts the value specification, or cannot be satisfied in one pass, do not work around it: leave it failing and add \`"[TEST-OBJECTION <id>] <concrete reason>"\` to \`remainingItems\`. The test then goes back to the Reviewer for correction (as does any test still failing after ${ACCEPTANCE_LIMITS.maxAttempts} attempts).`,
    '- Work one test at a time: make it pass, run it, then move to the next. Run every command above and the regression gate yourself before finishing.',
    '### Protected acceptance test files',
    ...protectedFiles.slice(0, 60).map((f) => `- \`${f}\``),
    ...formatHumanDecisions(state),
    ''
  ]
}

/** 人間が読む確認事項の一覧（.ferret/agent-loop/questions.md） */
export function formatQuestionsMarkdown(state: LoopAcceptanceState): string {
  const open = state.questions.filter((q) => !q.answer)
  const answered = state.questions.filter((q) => q.answer)
  const sum = summarizeAcceptance(state)
  const lines: string[] = [
    '# Agent Loop — 確認事項と受け入れテスト',
    '',
    `受け入れテスト: ${sum.total} 件（通過 ${sum.passing}・これから通す ${sum.pending}・保留 ${sum.onHold}・要見直し ${sum.disputed}）`,
    '',
    `## 未回答の確認事項（${open.length} 件）`,
    open.length
      ? `答えが無いまま ${ACCEPTANCE_LIMITS.questionDefaultAfterRounds} ラウンド過ぎると、おすすめの選択肢で進めます。Ferret の Agent Loop 画面で選べます。`
      : 'ありません。',
    ''
  ]
  for (const q of open) {
    lines.push(`### [${q.id}] ${q.question}`, '')
    q.options.forEach((o, i) => lines.push(`${i + 1}. ${o}${i === q.recommended ? '（おすすめ）' : ''}`))
    if (q.blocks.length) lines.push('', `保留中のテスト: ${q.blocks.join(', ')}`)
    lines.push('')
  }
  if (answered.length) {
    lines.push('## 回答済み', '')
    for (const q of answered) {
      lines.push(`- [${q.id}] ${q.question} → **${q.answer}**${q.answeredBy === 'default' ? '（返事が無かったため、おすすめを適用）' : ''}`)
    }
    lines.push('')
  }
  if (state.tests.length) {
    const label: Record<LoopAcceptanceStatus, string> = { passing: '通過', pending: 'これから通す', on_hold: '保留', disputed: '要見直し' }
    lines.push('## 受け入れテスト', '', '| ID | 状態 | 内容 | ファイル | 試行 |', '| --- | --- | --- | --- | --- |')
    for (const t of state.tests) {
      lines.push(`| ${t.id} | ${label[t.status]} | ${t.title.replace(/\|/g, '/')} | \`${t.file}\` | ${t.attempts} |`)
    }
    lines.push('')
  }
  return lines.join('\n')
}
