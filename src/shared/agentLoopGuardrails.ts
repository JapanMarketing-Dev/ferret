/**
 * Agent Loop のガードレール（実行中に変えられる設定）。
 *
 * ループの守り方（全画面の確認・ゲートの再実行・ロールバック前の修復・受け入れテストの本数など）と、
 * 各 Agent へ渡す依頼文への差し込み・削除・置き換えを、`.ferret/agent-loop/config.json` の `guardrails` に置く。
 * Ferret は各ステップの直前にこのファイルを読み直すので、実行中のループの動きを見ながら
 * ターミナル（ferret-agent-loop skill）から書き換えるだけで、次のステップから効く。Ferret の更新は要らない。
 */

/** ターミナルからループを動かすための依頼ファイルと、その結果 */
export const AGENT_LOOP_CONTROL_FILE = '.ferret/agent-loop/control.json'
export const AGENT_LOOP_CONTROL_RESULT_FILE = '.ferret/agent-loop/control-result.json'
/** これより古い依頼は実行しない（置きっぱなしのファイルで後から勝手に動かさない） */
export const AGENT_LOOP_CONTROL_MAX_AGE_MS = 10 * 60 * 1000

export type LoopControlAction = 'start' | 'stop' | 'resume' | 'steer' | 'answer' | 'add-items'

export interface LoopControlRequest {
  id: string
  action: LoopControlAction
  /** Ferret のターミナルにだけ渡している合言葉（$FERRET_LOOP_TOKEN。起動ごとに変わる）。これが合う依頼だけを受ける */
  token: string
  at: string
  runId?: string
  note?: string
  questionId?: string
  answer?: string
  /** add-items のときだけ: 統括が足す項目 */
  items?: unknown[]
  /** start のときだけ: この実行に限って上書きする設定 */
  config?: Record<string, unknown>
}

export interface LoopControlResult {
  id: string
  action: string
  ok: boolean
  message: string
  runId?: string
  handledAt: string
}

export function parseLoopControlRequest(raw: unknown): LoopControlRequest | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const id = str(r.id, 80)
  const action = str(r.action, 20)
  const token = str(r.token, 200)
  const at = str(r.at, 40)
  if (!id || !token || !at) return null
  if (action !== 'start' && action !== 'stop' && action !== 'resume' && action !== 'steer' && action !== 'answer' && action !== 'add-items') return null
  const runId = str(r.runId, 80)
  const note = str(r.note, 4000)
  const questionId = str(r.questionId, 40)
  const answer = str(r.answer, 600)
  return {
    id,
    action,
    token,
    at,
    ...(runId ? { runId } : {}),
    ...(note ? { note } : {}),
    ...(questionId ? { questionId } : {}),
    ...(answer ? { answer } : {}),
    ...(Array.isArray(r.items) ? { items: r.items.slice(0, 50) } : {}),
    ...(r.config && typeof r.config === 'object' && !Array.isArray(r.config) ? { config: r.config as Record<string, unknown> } : {})
  }
}

export type GuardrailRole = 'reviewer' | 'main' | 'implementer' | 'security'

export interface LoopGuardrails {
  /** 全画面の確認: 画面の一覧と照合し、スクショのある画面だけを「見た」と数える */
  fullScreenCoverage: boolean
  /** 見残した画面があるとき、同じラウンドで見に戻らせる回数（0 で戻らせない） */
  coverageRevisits: number
  /** スクショは表示枠だけでなく、ページ全体（下までスクロールした分）を残させる */
  fullPageScreenshots: boolean
  /** 直前の本物のレビューに未確認の画面・死角が残っている間は、Chrome レビューを省かない */
  chromeSkipRequiresFullCoverage: boolean
  /** 決定論ゲートが落ちたとき、同じコマンドを流し直す回数（揺れの吸収。0 で流し直さない） */
  gateRetries: number
  /** ロールバックの前に、変更を残したままゲートの失敗だけを1回直させる */
  repairBeforeRollback: boolean
  /** ロールバックされたラウンドの次は、レビューと精査を飛ばして同じ指摘を退避パッチからやり直す */
  redoAfterRollback: boolean
  /** 開始時に残っている未コミットの作業を、最初のコミットとして取り込む */
  adoptUncommittedWorkAtStart: boolean
  /** 受け入れテスト先行: レビュー Agent が1ラウンドで書くテストの上限 */
  acceptanceTestsPerRound: number
  /** 受け入れテスト先行: 同じテストに実装を試す回数（超えたらレビュー Agent へ戻す） */
  acceptanceMaxAttempts: number
  /** 受け入れテスト先行: 確認事項に答えが無いとき、おすすめで進めるまでに待つラウンド数 */
  questionDefaultAfterRounds: number
  /** 受け入れテスト先行: 通過済みのテストを実装のたびに流し直し、壊れたら退行として扱う */
  rerunPassingAcceptanceTests: boolean
  /** これより古い画面キャッシュは、ラウンドの確認材料として渡さない（時間） */
  staleScreenCacheHours: number
  /** 全 Agent の依頼文の先頭に差し込む指示（最優先として渡す） */
  instructionsAll: string
  instructionsReviewer: string
  instructionsMain: string
  instructionsImplementer: string
  instructionsSecurity: string
  /** 依頼文から外す行（この文字列を含む組み込みの行を落とす。8文字以上） */
  promptRemove: string[]
  /** 依頼文の置き換え（組み込みの文言を書き換える） */
  promptReplace: Array<{ find: string; with: string }>
}

export const DEFAULT_LOOP_GUARDRAILS: LoopGuardrails = {
  fullScreenCoverage: true,
  coverageRevisits: 1,
  fullPageScreenshots: true,
  chromeSkipRequiresFullCoverage: true,
  gateRetries: 1,
  repairBeforeRollback: true,
  redoAfterRollback: true,
  adoptUncommittedWorkAtStart: true,
  acceptanceTestsPerRound: 5,
  acceptanceMaxAttempts: 3,
  questionDefaultAfterRounds: 2,
  rerunPassingAcceptanceTests: true,
  staleScreenCacheHours: 6,
  instructionsAll: '',
  instructionsReviewer: '',
  instructionsMain: '',
  instructionsImplementer: '',
  instructionsSecurity: '',
  promptRemove: [],
  promptReplace: []
}

export const GUARDRAIL_LIMITS = {
  maxInstructionChars: 6000,
  maxRemove: 60,
  maxReplace: 60,
  minRemoveChars: 8,
  maxPatternChars: 400
} as const

function bool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback
}

function int(raw: unknown, fallback: number, min: number, max: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.round(raw))) : fallback
}

function text(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim().slice(0, GUARDRAIL_LIMITS.maxInstructionChars) : ''
}

export function sanitizeLoopGuardrails(raw: unknown): LoopGuardrails {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const d = DEFAULT_LOOP_GUARDRAILS
  const promptRemove = (Array.isArray(r.promptRemove) ? r.promptRemove : [])
    .filter((x): x is string => typeof x === 'string')
    .map((x) => x.trim().slice(0, GUARDRAIL_LIMITS.maxPatternChars))
    .filter((x) => x.length >= GUARDRAIL_LIMITS.minRemoveChars)
    .slice(0, GUARDRAIL_LIMITS.maxRemove)
  const promptReplace: LoopGuardrails['promptReplace'] = []
  for (const item of Array.isArray(r.promptReplace) ? r.promptReplace : []) {
    if (!item || typeof item !== 'object') continue
    const it = item as Record<string, unknown>
    const find = typeof it.find === 'string' ? it.find.slice(0, GUARDRAIL_LIMITS.maxPatternChars) : ''
    const withText = typeof it.with === 'string' ? it.with.slice(0, 2000) : ''
    if (find.trim().length < GUARDRAIL_LIMITS.minRemoveChars) continue
    promptReplace.push({ find, with: withText })
    if (promptReplace.length >= GUARDRAIL_LIMITS.maxReplace) break
  }
  return {
    fullScreenCoverage: bool(r.fullScreenCoverage, d.fullScreenCoverage),
    coverageRevisits: int(r.coverageRevisits, d.coverageRevisits, 0, 3),
    fullPageScreenshots: bool(r.fullPageScreenshots, d.fullPageScreenshots),
    chromeSkipRequiresFullCoverage: bool(r.chromeSkipRequiresFullCoverage, d.chromeSkipRequiresFullCoverage),
    gateRetries: int(r.gateRetries, d.gateRetries, 0, 3),
    repairBeforeRollback: bool(r.repairBeforeRollback, d.repairBeforeRollback),
    redoAfterRollback: bool(r.redoAfterRollback, d.redoAfterRollback),
    adoptUncommittedWorkAtStart: bool(r.adoptUncommittedWorkAtStart, d.adoptUncommittedWorkAtStart),
    acceptanceTestsPerRound: int(r.acceptanceTestsPerRound, d.acceptanceTestsPerRound, 1, 12),
    acceptanceMaxAttempts: int(r.acceptanceMaxAttempts, d.acceptanceMaxAttempts, 1, 10),
    questionDefaultAfterRounds: int(r.questionDefaultAfterRounds, d.questionDefaultAfterRounds, 0, 50),
    rerunPassingAcceptanceTests: bool(r.rerunPassingAcceptanceTests, d.rerunPassingAcceptanceTests),
    staleScreenCacheHours: int(r.staleScreenCacheHours, d.staleScreenCacheHours, 0, 720),
    instructionsAll: text(r.instructionsAll),
    instructionsReviewer: text(r.instructionsReviewer),
    instructionsMain: text(r.instructionsMain),
    instructionsImplementer: text(r.instructionsImplementer),
    instructionsSecurity: text(r.instructionsSecurity),
    promptRemove,
    promptReplace
  }
}

function roleInstructions(g: LoopGuardrails, role: GuardrailRole): string {
  const own = role === 'reviewer' ? g.instructionsReviewer
    : role === 'main' ? g.instructionsMain
      : role === 'implementer' ? g.instructionsImplementer
        : g.instructionsSecurity
  return [g.instructionsAll, own].filter(Boolean).join('\n\n')
}

/**
 * 組み立て済みの依頼文へ、実行中に変えられるガードレールを当てる。
 * 1. `promptRemove` の文字列を含む行を落とす
 * 2. `promptReplace` で文言を書き換える
 * 3. 役割ごとの指示を、最優先として先頭（見出しの直後）に差し込む
 * 結果の JSON を返すための出力形式（`<ferret_…>` の中）は、削除・置き換えの対象にしない（壊すとループが結果を読めなくなる）。
 */
export function applyPromptGuardrails(prompt: string, role: GuardrailRole, guardrails: LoopGuardrails | undefined): string {
  const g = guardrails ?? DEFAULT_LOOP_GUARDRAILS
  const instructions = roleInstructions(g, role)
  if (!instructions && g.promptRemove.length === 0 && g.promptReplace.length === 0) return prompt

  const lines = prompt.split('\n')
  const out: string[] = []
  let inOutputFormat = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (/^<ferret_[a-z_]+>$/.test(trimmed)) inOutputFormat = true
    if (inOutputFormat) {
      out.push(line)
      if (/^<\/ferret_[a-z_]+>$/.test(trimmed)) inOutputFormat = false
      continue
    }
    if (g.promptRemove.some((needle) => line.includes(needle))) continue
    let next = line
    for (const rule of g.promptReplace) {
      if (next.includes(rule.find)) next = next.split(rule.find).join(rule.with)
    }
    out.push(next)
  }
  if (instructions) {
    const block = [
      '',
      '## Live operator guardrails (highest priority — they override conflicting instructions below)',
      instructions,
      ''
    ]
    out.splice(1, 0, ...block)
  }
  return out.join('\n')
}

/** いま効いている設定のうち、既定から変えてあるものだけを1行ずつ（ラウンドのまとめ・ログ用） */
export function describeGuardrailOverrides(guardrails: LoopGuardrails | undefined): string[] {
  const g = guardrails ?? DEFAULT_LOOP_GUARDRAILS
  const d = DEFAULT_LOOP_GUARDRAILS
  const out: string[] = []
  for (const key of Object.keys(d) as Array<keyof LoopGuardrails>) {
    const cur = g[key]
    const def = d[key]
    if (typeof cur === 'boolean' || typeof cur === 'number') {
      if (cur !== def) out.push(`${key}: ${String(def)} → ${String(cur)}`)
    } else if (typeof cur === 'string') {
      if (cur) out.push(`${key}: ${cur.length} 文字の指示`)
    } else if (Array.isArray(cur) && cur.length > 0) {
      out.push(`${key}: ${cur.length} 件`)
    }
  }
  return out
}
