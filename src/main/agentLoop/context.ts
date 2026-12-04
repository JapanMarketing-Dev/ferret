import { execFile } from 'node:child_process'
import { lstat, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  AGENT_LOOP_DIR,
  AGENT_LOOP_LIMITS,
  type LoopBenchmarkSite,
  type LoopCapturedShot,
  type LoopRoundContext
} from '@shared/agentLoop'
import type { BrowserErrorEntry } from '@shared/browserErrors'
import { FEEDBACK_LIST_FILE, FEEDBACK_SKILL_NAME } from '@shared/feedbackSkill'
import { FEEDBACK_LOG_PATH, PLAYBOOK_PATH } from '@shared/feedbackLog'
import { SCREENS_DIR, SCREENS_INDEX, SCREENS_LATEST, parseScreenIndex } from '@shared/screenCache'
import { VALUE_USECASE_DIR, parseValueUseCase, summarizeValues } from '@shared/valueUseCase'
import { AUTOMATIC_GIT_CONFIG, trustedGit } from '../github/gitSync'
import { assertContained, mkdirContained, readFileNoFollow, writeFileNoFollow } from '../sessions/containment'
import { ensureGitExclude } from '../sessions/gitexclude'

const execFileAsync = promisify(execFile)

export interface LoopContextCollectorDeps {
  /** 内蔵ブラウザの見えているタブを撮影する（JPEG バイト列と URL/title）。撮れなければ null */
  captureActiveBrowser?: () => Promise<{ jpeg: Buffer; url: string; title: string } | null>
  /** ベンチマーク URL を内蔵ブラウザで撮る（任意。撮れなければ null） */
  captureBenchmarkUrl?: (url: string) => Promise<{ jpeg: Buffer; title: string } | null>
  /** ブラウザエラーの一覧 */
  getBrowserErrors?: (projectId: string | null) => BrowserErrorEntry[]
  /** オーケストラのフォルダ（あれば feedback/playbook.md も読む） */
  orchestraFolderOf?: (projectId: string | null) => string | null
}

/** root またはその親フォルダに .git があるか（git リポジトリ外で不要な git サブプロセスを起動しない） */
async function hasGitMarker(root: string): Promise<boolean> {
  let dir = resolve(root)
  for (let i = 0; i < 32; i++) {
    try {
      await lstat(join(dir, '.git'))
      return true
    } catch { /* 無ければ親へ */ }
    const parent = dirname(dir)
    if (parent === dir) return false
    dir = parent
  }
  return false
}

/** プロジェクトの git 状態（ブランチ・diff stat・diff 本文）を安全に取得する */
export async function readGitSnapshot(root: string): Promise<{ branch?: string; diffStat?: string; diffSnippet?: string }> {
  if (!(await hasGitMarker(root))) return {}
  const git = await trustedGit(root).catch(() => null)
  if (!git) return {}
  const run = async (args: string[]): Promise<string> => {
    try {
      const { stdout } = await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, ...args], {
        cwd: root,
        timeout: 8000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      })
      return stdout.trim()
    } catch {
      return ''
    }
  }
  const [branch, stat, diff, untracked] = await Promise.all([
    run(['rev-parse', '--abbrev-ref', 'HEAD']),
    run(['diff', '--stat', 'HEAD']),
    run(['diff', 'HEAD', '--unified=2']),
    run(['status', '--short'])
  ])
  const diffStat = [stat, untracked ? `Status:\n${untracked}` : ''].filter(Boolean).join('\n\n').slice(0, 4000)
  const diffSnippet = diff ? diff.slice(0, AGENT_LOOP_LIMITS.maxDiffChars) : undefined
  return {
    ...(branch ? { branch } : {}),
    ...(diffStat ? { diffStat } : {}),
    ...(diffSnippet ? { diffSnippet } : {})
  }
}

async function safeReadText(file: string, maxBytes = 64 * 1024): Promise<string> {
  try {
    return await readFileNoFollow(file, 'utf8', { maxBytes })
  } catch {
    return ''
  }
}

/** プロジェクトの価値ユースケース（.ferret/value-usecases/*.json）の要約を読む */
async function readValueUseCaseSummary(root: string): Promise<string> {
  const dir = join(root, ...VALUE_USECASE_DIR.split('/'))
  try {
    assertContained(root, dir)
    const names = (await readdir(dir)).filter((n) => n.endsWith('.json')).slice(0, 10)
    const lines: string[] = []
    for (const name of names) {
      const rawText = await safeReadText(join(dir, name), 256 * 1024)
      if (!rawText) continue
      let raw: unknown
      try { raw = JSON.parse(rawText) } catch { continue }
      const id = name.replace(/\.json$/, '')
      const parsed = parseValueUseCase(raw, id)
      if (!parsed.ok) continue
      const doc = parsed.doc
      const summary = summarizeValues(doc)
      lines.push(`- **${doc.title}** (${doc.status}, ${summary.works}/${summary.values} working): ${doc.purpose}`)
      for (const v of doc.values.filter((val) => val.status !== 'works').slice(0, 12)) {
        lines.push(`  - [${v.status}] ${v.name} — success: ${v.success}`)
      }
    }
    return lines.join('\n').slice(0, 4000)
  } catch {
    return ''
  }
}

/** 前回のフィードバック・プレイブック・グローバル指摘を読みまとめる */
async function readPreviousFeedback(root: string, orchestraFolder: string | null): Promise<string> {
  const sections: string[] = []

  // 1. オーケストラのプレイブック（繰り返し指摘の要約）
  if (orchestraFolder) {
    const playbook = await safeReadText(join(orchestraFolder, ...PLAYBOOK_PATH.split('/')), 32 * 1024)
    if (playbook.trim()) sections.push(`### Orchestra Playbook\n${playbook.trim().slice(0, 1800)}`)
    const log = await safeReadText(join(orchestraFolder, ...FEEDBACK_LOG_PATH.split('/')), 32 * 1024)
    if (log.trim()) sections.push(`### Recent Feedback Log\n${log.trim().slice(-1200)}`)
  }

  // 2. プロジェクトの直近の録画レビュー（.ferret/reviews/<latest>/feedback.md）
  try {
    const reviewsDir = join(root, '.ferret', 'reviews')
    assertContained(root, reviewsDir)
    const ids = (await readdir(reviewsDir)).filter((n) => !n.startsWith('.')).sort().reverse().slice(0, 2)
    for (const id of ids) {
      const fb = await safeReadText(join(reviewsDir, id, 'feedback.md'), 24 * 1024)
      if (fb.trim()) sections.push(`### Project Review (${id})\n${fb.trim().slice(0, 1200)}`)
    }
  } catch { /* レビューなし（想定内） */ }

  // 3. 横断の ferret-feedback skill の feedback.md（~/.claude/skills/ferret-feedback/feedback.md）
  const globalFeedbackPath = join(homedir(), '.claude', 'skills', FEEDBACK_SKILL_NAME, FEEDBACK_LIST_FILE)
  const globalFb = await safeReadText(globalFeedbackPath, 32 * 1024)
  if (globalFb.trim()) {
    sections.push(`### Cross-Project Human Feedback\n${globalFb.trim().slice(0, 1500)}`)
  }

  return sections.join('\n\n').slice(0, 4500)
}

function safeFileSlug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'shot'
}

/**
 * 1ラウンド分の材料（アプリスクショ・ベンチマークスクショ・エラーログ・前回フィードバック・価値ユースケース・git 差分）を
 * `<project>/.ferret/agent-loop/<runId>/round-<n>/` に集めて保存する。
 */
export async function collectLoopRoundContext(input: {
  root: string
  projectId: string | null
  runId: string
  round: number
  benchmarks: readonly LoopBenchmarkSite[]
  autoCaptureBenchmarks: boolean
  includeErrorLogs: boolean
  includePreviousFeedback: boolean
  lessonsCount: number
  deps: LoopContextCollectorDeps
}): Promise<LoopRoundContext> {
  const { root, projectId, runId, round, benchmarks, autoCaptureBenchmarks, includeErrorLogs, includePreviousFeedback, lessonsCount, deps } = input
  const collectedAt = new Date().toISOString()
  const roundDirRel = `${AGENT_LOOP_DIR}/${runId}/round-${round}`
  const shotsDirRel = `${roundDirRel}/screens`
  const shotsDirAbs = join(root, ...shotsDirRel.split('/'))

  await ensureGitExclude(root).catch(() => undefined)
  await mkdirContained(shotsDirAbs, { root })

  const appShots: LoopCapturedShot[] = []
  const benchmarkShots: LoopCapturedShot[] = []
  const seenUrls = new Set<string>()

  // 1. 現在表示中の内蔵ブラウザを撮影
  if (deps.captureActiveBrowser) {
    try {
      const live = await deps.captureActiveBrowser()
      if (live && live.jpeg.length > 0) {
        const fileName = 'app-live.jpg'
        const rel = `${shotsDirRel}/${fileName}`
        await writeFileNoFollow(join(shotsDirAbs, fileName), live.jpeg)
        seenUrls.add(live.url)
        appShots.push({
          kind: 'app',
          label: live.title || 'Live App View',
          url: live.url,
          image: rel,
          capturedAt: collectedAt
        })
      }
    } catch { /* 撮影できない状態（想定内） */ }
  }

  // 2. .ferret/screens/ のキャッシュから最新のページスクショをコピー（最大3枚）
  try {
    const screensDir = join(root, ...SCREENS_DIR.split('/'))
    assertContained(root, screensDir)
    const indexText = await safeReadText(join(screensDir, SCREENS_INDEX), 256 * 1024)
    const index = indexText ? parseScreenIndex(JSON.parse(indexText)) : null
    if (index?.pages.length) {
      let n = 0
      for (const page of [...index.pages].reverse()) {
        if (appShots.length >= 4) break
        if (seenUrls.has(page.url)) continue
        if (!page.file || page.file.includes('..')) continue
        const src = join(screensDir, ...page.file.split('/'))
        try {
          assertContained(screensDir, src)
          const bytes = await readFileNoFollow(src, null, { maxBytes: 4 * 1024 * 1024 })
          const fileName = `app-${++n}-${safeFileSlug(page.title || page.url)}.jpg`
          const rel = `${shotsDirRel}/${fileName}`
          await writeFileNoFollow(join(shotsDirAbs, fileName), bytes)
          seenUrls.add(page.url)
          appShots.push({
            kind: 'app',
            label: page.title || page.url,
            url: page.url,
            image: rel,
            capturedAt: page.capturedAt || collectedAt
          })
        } catch { /* 読めないキャッシュは飛ばす */ }
      }
    } else if (appShots.length === 0) {
      const latestPath = join(screensDir, SCREENS_LATEST)
      try {
        const bytes = await readFileNoFollow(latestPath, null, { maxBytes: 4 * 1024 * 1024 })
        const fileName = 'app-latest.jpg'
        const rel = `${shotsDirRel}/${fileName}`
        await writeFileNoFollow(join(shotsDirAbs, fileName), bytes)
        appShots.push({ kind: 'app', label: 'Latest cached screen', image: rel, capturedAt: collectedAt })
      } catch { /* キャッシュ無し */ }
    }
  } catch { /* .ferret/screens 無し */ }

  // 3. ベンチマークサイトのスクショ（自動撮影が有効なら内蔵ブラウザで最大3サイト撮影）
  if (autoCaptureBenchmarks && deps.captureBenchmarkUrl && benchmarks.length > 0) {
    for (let i = 0; i < Math.min(benchmarks.length, 3); i++) {
      const bm = benchmarks[i]!
      try {
        const shot = await deps.captureBenchmarkUrl(bm.url)
        if (shot && shot.jpeg.length > 0) {
          const fileName = `benchmark-${i + 1}-${safeFileSlug(bm.label)}.jpg`
          const rel = `${shotsDirRel}/${fileName}`
          await writeFileNoFollow(join(shotsDirAbs, fileName), shot.jpeg)
          benchmarkShots.push({
            kind: 'benchmark',
            label: bm.label || shot.title || bm.url,
            url: bm.url,
            image: rel,
            capturedAt: new Date().toISOString()
          })
        }
      } catch { /* ベンチマーク撮影失敗してもループ自体は継続する */ }
    }
  }

  // 4. ブラウザのエラーログ・価値ユースケース・前回フィードバック・git 差分を並列取得
  const errors = includeErrorLogs && deps.getBrowserErrors ? deps.getBrowserErrors(projectId).slice(0, 40) : []
  const orchestraFolder = deps.orchestraFolderOf?.(projectId) ?? null
  const [valueUseCaseSummary, previousFeedbackSnippet, git] = await Promise.all([
    readValueUseCaseSummary(root),
    includePreviousFeedback ? readPreviousFeedback(root, orchestraFolder) : Promise.resolve(''),
    readGitSnapshot(root)
  ])

  // エラーログをファイルにも残す（Agent が直接読みたいとき用）
  if (errors.length > 0) {
    const errFile = join(root, ...roundDirRel.split('/'), 'errors.json')
    await writeFileNoFollow(errFile, `${JSON.stringify(errors, null, 2)}\n`).catch(() => undefined)
  }

  return {
    collectedAt,
    appShots,
    benchmarkShots,
    benchmarkUrls: benchmarks.map((b) => ({ label: b.label, url: b.url })),
    errors,
    previousLessonsCount: lessonsCount,
    previousFeedbackSnippet,
    valueUseCaseSummary,
    ...(git.branch ? { gitBranch: git.branch } : {}),
    ...(git.diffStat ? { gitDiffStat: git.diffStat } : {})
  }
}
