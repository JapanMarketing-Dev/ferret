/**
 * Agent Loop「全画面の確認」の純粋ロジック。
 *
 * レビュー Agent の自己申告（「見た画面」の箇条書き）だけでは、優先度を理由に一部の画面しか見ないまま OK が出る。
 * そこで、アプリの全画面の一覧（画面・タブ・モーダル・役割や状態ごとの表示）を Ferret が持ち続け、
 * レビューのたびに「スクショのある画面だけを見た扱い」にして照合する。
 * 見ていない画面が残ったら、同じラウンドの中でその画面だけを見に戻らせる。
 */

export const AGENT_LOOP_SCREENS_FILE = '.ferret/agent-loop/screens.json'

export const COVERAGE_LIMITS = {
  maxScreens: 300,
  maxReported: 300,
  maxIdChars: 200,
  /** 見残しがあるとき、同じラウンドで見に戻らせる回数 */
  maxContinuationsPerRound: 1,
  /** 見に戻らせる1回で渡す画面数 */
  maxContinuationScreens: 60
} as const

export interface LoopScreenEntry {
  /** 画面を一意に示すもの（経路 + タブや状態。例: `/console/settings#billing (owner)`） */
  id: string
  title?: string
  firstSeenAt: string
  lastVisitedAt?: string
  lastVisitedRunId?: string
  lastVisitedRound?: number
  lastScreenshot?: string
  /** 技術的に開けない理由（2段階認証・実決済など）。優先度は理由にならない */
  blockedReason?: string
  /** レビュー Agent が「もう存在しない」と報告した画面 */
  removed?: boolean
}

export interface LoopScreenInventory {
  version: 1
  screens: LoopScreenEntry[]
}

export interface ReportedScreen {
  id: string
  title?: string
  visited: boolean
  screenshot?: string
  blockedReason?: string
  removed?: boolean
}

export interface LoopCoverageSummary {
  total: number
  visited: number
  blocked: number
  /** この実行でまだ見ていない画面（技術的に開けないものを除く） */
  unvisited: string[]
  /** 見たと報告したがスクショが無かった画面 */
  unproven: string[]
}

export function createEmptyScreenInventory(): LoopScreenInventory {
  return { version: 1, screens: [] }
}

function clean(raw: unknown, max: number): string {
  return typeof raw === 'string' ? raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : ''
}

/** 画面の ID を比べやすい形にそろえる（前後の空白・末尾のスラッシュ・大文字小文字の揺れを吸収） */
export function normalizeScreenId(raw: unknown): string {
  const id = clean(raw, COVERAGE_LIMITS.maxIdChars)
  if (!id) return ''
  return id.replace(/^https?:\/\/[^/\s]+/i, '').replace(/\/+(?=$|[#?\s])/g, '/').replace(/(.)\/$/, '$1') || '/'
}

function screenKey(id: string): string {
  return normalizeScreenId(id).toLowerCase()
}

export function sanitizeScreenInventory(raw: unknown): LoopScreenInventory {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const screens: LoopScreenEntry[] = []
  const seen = new Set<string>()
  for (const item of Array.isArray(r.screens) ? r.screens : []) {
    if (!item || typeof item !== 'object') continue
    const s = item as Record<string, unknown>
    const id = normalizeScreenId(s.id)
    if (!id || seen.has(screenKey(id))) continue
    seen.add(screenKey(id))
    const title = clean(s.title, 160)
    const blockedReason = clean(s.blockedReason, 300)
    const lastScreenshot = clean(s.lastScreenshot, 400)
    screens.push({
      id,
      ...(title ? { title } : {}),
      firstSeenAt: clean(s.firstSeenAt, 40),
      ...(typeof s.lastVisitedAt === 'string' && s.lastVisitedAt ? { lastVisitedAt: s.lastVisitedAt.slice(0, 40) } : {}),
      ...(typeof s.lastVisitedRunId === 'string' && s.lastVisitedRunId ? { lastVisitedRunId: s.lastVisitedRunId.slice(0, 80) } : {}),
      ...(typeof s.lastVisitedRound === 'number' && Number.isFinite(s.lastVisitedRound) ? { lastVisitedRound: Math.max(1, Math.round(s.lastVisitedRound)) } : {}),
      ...(lastScreenshot ? { lastScreenshot } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(s.removed === true ? { removed: true } : {})
    })
    if (screens.length >= COVERAGE_LIMITS.maxScreens) break
  }
  return { version: 1, screens }
}

/** レビュー Agent の出力（JSON オブジェクト）から、画面の一覧を取り出す */
export function parseReportedScreens(obj: Record<string, unknown> | null | undefined): ReportedScreen[] {
  const out: ReportedScreen[] = []
  if (!obj) return out
  const seen = new Set<string>()
  const raw = Array.isArray(obj.screenInventory) ? obj.screenInventory : Array.isArray(obj.screens) ? obj.screens : []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const s = item as Record<string, unknown>
    const id = normalizeScreenId(s.id ?? s.route ?? s.screen)
    if (!id || seen.has(screenKey(id))) continue
    seen.add(screenKey(id))
    const title = clean(s.title, 160)
    const screenshot = clean(s.screenshot, 400)
    const blockedReason = clean(s.blockedBy ?? s.blockedReason, 300)
    out.push({
      id,
      ...(title ? { title } : {}),
      visited: s.visited === true,
      ...(screenshot ? { screenshot } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(s.removed === true ? { removed: true } : {})
    })
    if (out.length >= COVERAGE_LIMITS.maxReported) break
  }
  return out
}

/**
 * レビューの報告を一覧へ取り込む。
 * 「見た」と数えるのは、スクショのファイルが実際に保存されている画面だけ（`provenScreenshots` に入っているもの）。
 */
export function mergeReportedScreens(
  inventory: LoopScreenInventory,
  reported: readonly ReportedScreen[],
  ctx: { runId: string; round: number; now: string; provenScreenshots: ReadonlySet<string> }
): { inventory: LoopScreenInventory; unproven: string[] } {
  const byKey = new Map(inventory.screens.map((s) => [screenKey(s.id), { ...s }]))
  const order = inventory.screens.map((s) => screenKey(s.id))
  const unproven: string[] = []
  for (const r of reported) {
    const key = screenKey(r.id)
    let entry = byKey.get(key)
    if (!entry) {
      entry = { id: r.id, firstSeenAt: ctx.now }
      byKey.set(key, entry)
      order.push(key)
    }
    if (r.title) entry.title = r.title
    if (r.removed) {
      entry.removed = true
      continue
    }
    delete entry.removed
    if (r.visited) {
      if (r.screenshot && ctx.provenScreenshots.has(r.screenshot)) {
        entry.lastVisitedAt = ctx.now
        entry.lastVisitedRunId = ctx.runId
        entry.lastVisitedRound = ctx.round
        entry.lastScreenshot = r.screenshot
        delete entry.blockedReason
      } else {
        unproven.push(r.id)
      }
    } else if (r.blockedReason) {
      entry.blockedReason = r.blockedReason
    }
  }
  return {
    inventory: { version: 1, screens: order.map((k) => byKey.get(k)!).slice(0, COVERAGE_LIMITS.maxScreens) },
    unproven
  }
}

/**
 * この実行での確認状況。`sinceRound` を渡すと、そのラウンド以降に見た画面だけを「見た」と数える
 * （コードが変わったあとの見直しで、古い確認を使い回さないため）。
 */
export function summarizeCoverage(
  inventory: LoopScreenInventory,
  runId: string,
  opts?: { sinceRound?: number; unproven?: readonly string[] }
): LoopCoverageSummary {
  const live = inventory.screens.filter((s) => !s.removed)
  const isVisited = (s: LoopScreenEntry): boolean =>
    s.lastVisitedRunId === runId && (opts?.sinceRound === undefined || (s.lastVisitedRound ?? 0) >= opts.sinceRound)
  const visited = live.filter(isVisited)
  const blocked = live.filter((s) => !isVisited(s) && s.blockedReason)
  const unvisited = live.filter((s) => !isVisited(s) && !s.blockedReason).map((s) => s.id)
  return {
    total: live.length,
    visited: visited.length,
    blocked: blocked.length,
    unvisited,
    unproven: [...(opts?.unproven ?? [])]
  }
}

/** レビュー Agent へ渡す節（全画面の一覧を作り、全部を見て、スクショで示す） */
export function formatCoveragePromptBlock(
  inventory: LoopScreenInventory,
  ctx: { runId: string; screensDir: string; fullPageScreenshots?: boolean }
): string[] {
  const live = inventory.screens.filter((s) => !s.removed)
  const sum = summarizeCoverage(inventory, ctx.runId)
  const neverThisRun = live.filter((s) => s.lastVisitedRunId !== ctx.runId)
  return [
    '## Full Screen Coverage (checked by Ferret, not by your own summary)',
    'Looking at part of the app and reporting on that part is not a review. Ferret keeps the inventory of every screen and counts a screen as reviewed only when you return it in `screenInventory` with a screenshot file that exists.',
    '- **Build and maintain the complete inventory first**: read the router / navigation / tab definitions in the code AND click through every menu. One entry per distinct view: every route, every tab inside a page, every modal or drawer with its own content, and every role or data state that changes what is shown (signed-out, new user with no data, sample, paid, admin). Add entries that are missing below; mark entries that no longer exist with `"removed": true`.',
    `- **Visit every entry in this review**, including the ones that look unrelated to this round\'s topic. For each one save a screenshot under \`${ctx.screensDir}/\` and put that file path in the entry\'s \`screenshot\`.`,
    ...(ctx.fullPageScreenshots !== false
      ? ['- **Capture the whole page, not one viewport**: scroll each screen to the bottom and read all of it. Use a full-page capture when the tool has one; otherwise save one screenshot per scroll position (`name-1.jpg`, `name-2.jpg`, …) and put the first in `screenshot`. Content below the fold is part of the screen.']
      : []),
    '- **A stale or broken local app is not a reason to stop touring**: if the running app looks older than the code, or a screen errors, report that as a finding and still visit every remaining screen. Do not switch to reading code instead of opening the screens — code reading is in addition to the tour, never a replacement.',
    '- "Lower priority", "out of scope this round" and "no time" are not reasons to skip a screen. The only acceptable reason is a technical blocker (needs 2FA, a real payment, an external account): set `"visited": false` with `blockedBy` saying exactly what would unblock it, and also list it in `uncheckedAreas`.',
    '- If you return with screens neither visited nor blocked, Ferret sends you back for exactly those screens before the round continues.',
    live.length > 0
      ? `- Inventory so far: ${sum.total} screen(s); ${sum.visited} reviewed in this run, ${sum.blocked} blocked, ${sum.unvisited.length} not yet reviewed in this run.`
      : '- No inventory exists yet for this project: this review creates it. Be exhaustive.',
    ...(neverThisRun.length > 0
      ? [
          '### Screens not yet reviewed in this run (visit these first)',
          ...neverThisRun.slice(0, 120).map((s) => `- \`${s.id}\`${s.title ? ` — ${s.title}` : ''}${s.blockedReason ? ` (blocked earlier: ${s.blockedReason})` : ''}`)
        ]
      : []),
    ...(live.length > neverThisRun.length
      ? [
          '### Screens already reviewed in this run (re-check the ones this round\'s changes could affect)',
          ...live.filter((s) => s.lastVisitedRunId === ctx.runId).slice(0, 120).map((s) => `- \`${s.id}\`${s.title ? ` — ${s.title}` : ''} (round ${s.lastVisitedRound ?? '?'})`)
        ]
      : []),
    ''
  ]
}

/** レビュー Agent の出力 JSON に足す項目の説明（<ferret_verdict> の中） */
export const COVERAGE_VERDICT_FIELDS: readonly string[] = [
  '  "screenInventory": [',
  '    { "id": "/console/settings#billing (owner)", "title": "Settings > Billing", "visited": true, "screenshot": "<screens dir>/settings-billing.jpg" },',
  '    { "id": "/admin/refunds", "title": "Admin refunds", "visited": false, "blockedBy": "needs a local admin account with 2FA seeded" }',
  '  ],'
]

/** 見残した画面だけを見に戻らせる依頼（同じラウンドの中で、レビュー Agent にもう一度渡す） */
export function buildCoverageContinuationPrompt(input: {
  projectName: string
  round: number
  screens: readonly LoopScreenEntry[]
  unproven: readonly string[]
  screensDir: string
  resultFile?: string
  fullPageScreenshots?: boolean
}): string {
  const list = input.screens.slice(0, COVERAGE_LIMITS.maxContinuationScreens)
  return [
    `# Ferret Agent Loop — Coverage continuation (Round ${input.round}, ${input.projectName})`,
    '',
    'Your review of this round returned without covering the screens below. A review that covers part of the app is not accepted. Go back to the running app in Chrome and review **exactly these screens** now — nothing else, no re-review of what you already covered.',
    '',
    '## Screens to review now',
    ...list.map((s) => `- \`${s.id}\`${s.title ? ` — ${s.title}` : ''}`),
    ...(input.unproven.length > 0
      ? ['', '## Reported as visited but without an existing screenshot file (re-capture)', ...input.unproven.slice(0, 40).map((id) => `- \`${id}\``)]
      : []),
    '',
    '## Rules',
    `- Open each screen, operate its main controls, and save a screenshot under \`${input.screensDir}/\`. A screen counts only with an existing screenshot file.`,
    ...(input.fullPageScreenshots !== false ? ['- Scroll each screen to the bottom; capture the full page or one screenshot per scroll position.'] : []),
    '- Report real problems you see on these screens as findings (same rules as the main review: root cause, concrete evidence, screenshot).',
    '- A screen you truly cannot open for a technical reason gets `"visited": false` and a `blockedBy` that says what would unblock it. Priority and time are not reasons.',
    '',
    '## Output',
    ...(input.resultFile ? [`Write the JSON below to \`${input.resultFile}\` and also print it wrapped in the tag.`] : []),
    '<ferret_verdict>',
    '{',
    '  "verdict": "needs_changes" | "ok",',
    '  "summary": "What these screens showed",',
    '  "findings": [{ "id": "C1", "severity": "critical|high|medium|low", "category": "bug|ux|value|error|design|security", "title": "...", "detail": "...", "screenshot": "..." }],',
    ...COVERAGE_VERDICT_FIELDS,
    '  "uncheckedAreas": ["screen — technical blocker — what would make it checkable"]',
    '}',
    '</ferret_verdict>'
  ].join('\n')
}

/** ラウンドのまとめに出す1行 */
export function formatCoverageLine(sum: LoopCoverageSummary): string {
  const parts = [`全 ${sum.total} 画面のうち ${sum.visited} 画面をスクショつきで確認`]
  if (sum.blocked > 0) parts.push(`技術的に開けない画面 ${sum.blocked}`)
  if (sum.unvisited.length > 0) parts.push(`未確認 ${sum.unvisited.length}（${sum.unvisited.slice(0, 8).join(', ')}${sum.unvisited.length > 8 ? ' ほか' : ''}）`)
  if (sum.unproven.length > 0) parts.push(`スクショの無い申告 ${sum.unproven.length}`)
  return parts.join('・')
}
