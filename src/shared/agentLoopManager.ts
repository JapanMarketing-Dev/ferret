/**
 * 統括をループの外（Ferret のターミナルの Agent）に置くための型と純粋な処理。
 *
 * - ループの中はレビュー（フィードバック）と実装の2つが中心。統括（メイン Agent）は既定でループに入れない。
 * - 統括が足す項目（manager items）は、次の実装ステップに指摘として渡し、次のレビューで確かめる。
 * - 監査の subagent はセキュリティ監査と同じ枠で動き、いくつでも足せる。
 * - 追加の確認コマンド（custom checks）は、失敗している間は承認させず、実装へ渡す。
 *
 * Electron にも Node にも依存しない。
 */

export const AGENT_LOOP_MANAGER_ITEMS_FILE = '.ferret/agent-loop/manager-items.json'

/** terminal: 統括は Ferret のターミナルの Agent（ループの中に統括を入れない） / in-loop: 以前の形（メイン Agent が毎ラウンド精査する） */
export type LoopManagerMode = 'terminal' | 'in-loop'

export const MANAGER_LIMITS = {
  maxSubagents: 8,
  maxChecks: 12,
  maxItems: 200,
  maxOpenItemsPerRound: 12
} as const

export interface LoopSubagent {
  id: string
  name: string
  /** この subagent が見る観点と、してほしいこと */
  instructions: string
  /** 使う Agent とモデル。省くとセキュリティ監査と同じものを使う */
  agent?: string
  model?: string
  enabled: boolean
  /** true: 指摘が残る間は承認しない（既定） / false: 指摘は記録するだけ */
  blocking: boolean
}

export interface LoopCustomCheck {
  id: string
  name: string
  command: string
  enabled: boolean
}

export type LoopManagerItemStatus = 'open' | 'handed' | 'done' | 'dropped'
export type LoopManagerItemSeverity = 'critical' | 'high' | 'medium' | 'low'

export interface LoopManagerItem {
  id: string
  title: string
  detail: string
  acceptanceCriteria?: string
  severity: LoopManagerItemSeverity
  status: LoopManagerItemStatus
  addedAt: string
  /** 実装へ渡したラウンド */
  handedRound?: number
  /** レビューが確かめた結果の一言 */
  note?: string
}

export interface LoopManagerItemsState {
  items: LoopManagerItem[]
}

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

function slug(v: unknown, max = 32): string {
  return text(v, 80).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max)
}

export function sanitizeManagerMode(raw: unknown): LoopManagerMode {
  return raw === 'in-loop' ? 'in-loop' : 'terminal'
}

export function sanitizeSubagents(raw: unknown): LoopSubagent[] {
  if (!Array.isArray(raw)) return []
  const out: LoopSubagent[] = []
  const seen = new Set<string>(['security'])
  for (const item of raw) {
    if (out.length >= MANAGER_LIMITS.maxSubagents) break
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const name = text(r.name, 60)
    const instructions = text(r.instructions ?? r.prompt, 6000)
    const id = slug(r.id) || slug(name)
    if (!id || !instructions || seen.has(id)) continue
    seen.add(id)
    const agent = text(r.agent, 40)
    const model = text(r.model, 80)
    out.push({
      id,
      name: name || id,
      instructions,
      ...(agent ? { agent } : {}),
      ...(model ? { model } : {}),
      enabled: r.enabled !== false,
      blocking: r.blocking !== false
    })
  }
  return out
}

export function sanitizeCustomChecks(raw: unknown): LoopCustomCheck[] {
  if (!Array.isArray(raw)) return []
  const out: LoopCustomCheck[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (out.length >= MANAGER_LIMITS.maxChecks) break
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const command = text(r.command, 600)
    const name = text(r.name, 80)
    const id = slug(r.id) || slug(name)
    if (!id || !command || /[\r\n\0]/.test(command) || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: name || id, command, enabled: r.enabled !== false })
  }
  return out
}

function sanitizeSeverity(raw: unknown): LoopManagerItemSeverity {
  return raw === 'critical' || raw === 'medium' || raw === 'low' ? raw : 'high'
}

function sanitizeStatus(raw: unknown): LoopManagerItemStatus {
  return raw === 'handed' || raw === 'done' || raw === 'dropped' ? raw : 'open'
}

export function sanitizeManagerItems(raw: unknown): LoopManagerItemsState {
  const list = raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items)
    ? (raw as { items: unknown[] }).items
    : Array.isArray(raw) ? raw : []
  const items: LoopManagerItem[] = []
  const seen = new Set<string>()
  for (const entry of list) {
    if (items.length >= MANAGER_LIMITS.maxItems) break
    if (!entry || typeof entry !== 'object') continue
    const r = entry as Record<string, unknown>
    const title = text(r.title, 200)
    if (!title) continue
    let id = text(r.id, 40).replace(/[^A-Za-z0-9_-]+/g, '-')
    if (!id || seen.has(id)) id = nextItemId(seen)
    seen.add(id)
    const acceptanceCriteria = text(r.acceptanceCriteria, 600)
    const note = text(r.note, 400)
    const handedRound = typeof r.handedRound === 'number' && Number.isFinite(r.handedRound) ? Math.max(1, Math.round(r.handedRound)) : undefined
    items.push({
      id,
      title,
      detail: text(r.detail, 3000),
      ...(acceptanceCriteria ? { acceptanceCriteria } : {}),
      severity: sanitizeSeverity(r.severity),
      status: sanitizeStatus(r.status),
      addedAt: text(r.addedAt, 40),
      ...(handedRound !== undefined ? { handedRound } : {}),
      ...(note ? { note } : {})
    })
  }
  return { items }
}

function nextItemId(seen: ReadonlySet<string>): string {
  let n = seen.size + 1
  while (seen.has(`M${n}`)) n += 1
  return `M${n}`
}

/** 統括が足した項目を、いまの一覧へ足す（同じ id は上書きせず、新しい id を振る） */
export function addManagerItems(state: LoopManagerItemsState, raw: unknown, now: string): { state: LoopManagerItemsState; added: LoopManagerItem[] } {
  const incoming = sanitizeManagerItems(Array.isArray(raw) ? raw : []).items
  const seen = new Set(state.items.map((i) => i.id))
  const added: LoopManagerItem[] = []
  for (const item of incoming) {
    if (state.items.length + added.length >= MANAGER_LIMITS.maxItems) break
    const id = seen.has(item.id) ? nextItemId(seen) : item.id
    seen.add(id)
    added.push({ ...item, id, status: 'open', addedAt: now })
  }
  return { state: { items: [...state.items, ...added] }, added }
}

export interface ManagerItemFinding {
  id: string
  severity: LoopManagerItemSeverity
  category: 'value'
  title: string
  detail: string
  acceptanceCriteria?: string
}

export const MANAGER_FINDING_PREFIX = 'MGR-'

/** まだ実装へ渡していない項目を、実装へ渡す指摘の形にする */
export function findingsFromManagerItems(state: LoopManagerItemsState): ManagerItemFinding[] {
  return state.items
    .filter((i) => i.status === 'open')
    .slice(0, MANAGER_LIMITS.maxOpenItemsPerRound)
    .map((i) => ({
      id: `${MANAGER_FINDING_PREFIX}${i.id}`,
      severity: i.severity,
      category: 'value' as const,
      title: i.title,
      detail: [
        'Added by the manager (the agent in the Ferret terminal, on behalf of the human). Treat it as a required item.',
        i.detail,
        i.note ? `Reviewer note from the last check: ${i.note}` : ''
      ].filter(Boolean).join('\n'),
      ...(i.acceptanceCriteria ? { acceptanceCriteria: i.acceptanceCriteria } : {})
    }))
}

/** 実装へ渡した項目に印を付ける */
export function markManagerItemsHanded(state: LoopManagerItemsState, findingIds: readonly string[], round: number): LoopManagerItemsState {
  const ids = new Set(findingIds.filter((id) => id.startsWith(MANAGER_FINDING_PREFIX)).map((id) => id.slice(MANAGER_FINDING_PREFIX.length)))
  if (ids.size === 0) return state
  return {
    items: state.items.map((i) => (ids.has(i.id) && i.status === 'open' ? { ...i, status: 'handed' as const, handedRound: round } : i))
  }
}

export interface ManagerItemCheck {
  id: string
  done: boolean
  note: string
}

/** レビューの出力から `[MANAGER-ITEM <id>] done|not-done: 一言` の行を拾う */
export function parseManagerItemChecks(output: string): ManagerItemCheck[] {
  const out: ManagerItemCheck[] = []
  const seen = new Set<string>()
  const re = /\[MANAGER-ITEM\s+([A-Za-z0-9_-]{1,40})\]\s*(not[- ]done|done)\b[:\s-]*([^\n\r"\\]{0,400})/gi
  let m: RegExpExecArray | null
  while ((m = re.exec(output)) !== null) {
    const id = m[1]!
    if (seen.has(id)) continue
    seen.add(id)
    out.push({ id, done: m[2]!.toLowerCase() === 'done', note: (m[3] ?? '').trim() })
    if (out.length >= MANAGER_LIMITS.maxItems) break
  }
  return out
}

/** レビューが確かめた結果を当てる（できていれば done、できていなければ open に戻して次の実装へ） */
export function applyManagerItemChecks(state: LoopManagerItemsState, checks: readonly ManagerItemCheck[]): LoopManagerItemsState {
  if (checks.length === 0) return state
  const byId = new Map(checks.map((c) => [c.id, c]))
  return {
    items: state.items.map((i) => {
      const c = byId.get(i.id)
      if (!c || (i.status !== 'handed' && i.status !== 'open')) return i
      if (c.done) return { ...i, status: 'done' as const, ...(c.note ? { note: c.note } : {}) }
      return { ...i, status: 'open' as const, ...(c.note ? { note: c.note } : {}) }
    })
  }
}

export function summarizeManagerItems(state: LoopManagerItemsState): { open: number; handed: number; done: number; total: number } {
  const count = (s: LoopManagerItemStatus): number => state.items.filter((i) => i.status === s).length
  return { open: count('open'), handed: count('handed'), done: count('done'), total: state.items.filter((i) => i.status !== 'dropped').length }
}

export interface ReviewerValueRequirement {
  id: string
  text: string
  status: string
}

/**
 * レビューの依頼文へ足す段落。
 * - 統括が足した項目のうち、実装へ渡したものを確かめさせる
 * - 統括がループの外にいるとき、価値要件の達成の判定をレビューが行う（判定する人がいないと、いつまでも承認できない）
 */
export function formatReviewerManagerBlock(input: {
  items: LoopManagerItemsState
  valueRequirements?: readonly ReviewerValueRequirement[]
}): string {
  const lines: string[] = []
  const toCheck = input.items.items.filter((i) => i.status === 'handed' || i.status === 'open').slice(0, 40)
  if (toCheck.length > 0) {
    lines.push(
      '## Items added by the manager (verify each one)',
      'The manager (the agent in the Ferret terminal, speaking for the human) added these items. For every item marked `handed`, check in the running product whether it is really done, then write one line per item in your final answer, outside the JSON block:',
      '`[MANAGER-ITEM <id>] done: <what you saw>` or `[MANAGER-ITEM <id>] not-done: <what is still wrong>`',
      'Items marked `open` have not been implemented yet; you do not need to report them as findings.',
      ...toCheck.map((i) => `- ${i.id} [${i.status}] ${i.title}${i.acceptanceCriteria ? ` — done when: ${i.acceptanceCriteria}` : ''}`),
      ''
    )
  }
  const reqs = (input.valueRequirements ?? []).slice(0, 40)
  if (reqs.length > 0) {
    lines.push(
      '## Value requirements (you judge them in this loop)',
      'There is no separate manager step inside this loop, so you decide whether each human value requirement is achieved. Add this key to your `<ferret_verdict>` JSON, with one entry per requirement, judged from what you actually saw working:',
      '`"valueChecks": [{ "id": "<requirement id>", "status": "verified" | "failed" | "pending", "note": "evidence or what is missing" }]`',
      'Use `verified` only with evidence from this round (a screen you opened or a test that ran). The loop is approved only when every requirement is `verified`.',
      ...reqs.map((r) => `- ${r.id} [${r.status}] ${r.text.slice(0, 300)}`),
      ''
    )
  }
  return lines.join('\n').trimEnd()
}

/** 依頼文の1行目の直後に段落を差し込む（出力の形の指定より前に読ませる） */
export function insertAfterFirstLine(prompt: string, block: string): string {
  if (!block.trim()) return prompt
  const idx = prompt.indexOf('\n')
  if (idx < 0) return `${prompt}\n\n${block}\n`
  return `${prompt.slice(0, idx)}\n\n${block}\n${prompt.slice(idx)}`
}

/** 監査の subagent への依頼文 */
export function buildSubagentPrompt(input: {
  subagent: LoopSubagent
  projectName: string
  goal: string
  round: number
  maxRounds: number
  gitDiffStat?: string
  gitDiffSnippet?: string
  resultFile?: string
}): string {
  const { subagent, projectName, goal, round, maxRounds, gitDiffStat, gitDiffSnippet, resultFile } = input
  const prefix = subagent.id.toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 6) || 'SUB'
  return [
    `You are the independent **${subagent.name}** subagent for project "${projectName}" (Round ${round}/${maxRounds}).`,
    'Do NOT edit product code in this step. Inspect the project from your own angle and report concrete problems that can be fixed and verified.',
    '',
    '## Your angle and instructions (set by the manager)',
    subagent.instructions,
    '',
    '## Goal / Context of this loop',
    goal || '(no goal text)',
    '',
    ...(gitDiffStat ? ['## Git Diff Stat', '```', gitDiffStat, '```', ''] : []),
    ...(gitDiffSnippet ? ['## Git Diff Excerpt', '```diff', gitDiffSnippet.slice(0, 20000), '```', ''] : []),
    '## Output Format (REQUIRED)',
    resultFile
      ? `Report only what you confirmed. Write the JSON object below to \`${resultFile}\` AND end with a single \`<ferret_verdict>\` JSON block:`
      : 'Report only what you confirmed. End with a single `<ferret_verdict>` JSON block:',
    '<ferret_verdict>',
    '{',
    '  "verdict": "ok" | "needs_changes",',
    '  "summary": "Short summary of what you checked and found",',
    '  "findings": [',
    '    {',
    `      "id": "${prefix}1",`,
    '      "severity": "critical" | "high" | "medium" | "low",',
    '      "category": "value" | "ui" | "bug" | "error" | "security",',
    '      "title": "Problem title",',
    '      "detail": "What is wrong, where, and what is required",',
    '      "file": "path/to/file.ts",',
    '      "acceptanceCriteria": "How to verify it is fixed"',
    '    }',
    '  ],',
    '  "lessons": ["Reusable rule for future loops (optional)"]',
    '}',
    '</ferret_verdict>'
  ].join('\n')
}
