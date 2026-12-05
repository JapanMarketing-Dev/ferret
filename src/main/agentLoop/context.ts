import { execFile } from 'node:child_process'
import { lstat, readdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  AGENT_LOOP_DIR,
  AGENT_LOOP_LIMITS,
  sanitizeCheckpointSummary,
  sanitizeLocalHealthUrl,
  type FerretFeedbackOverview,
  type LoopBenchmarkSite,
  type LoopCapturedShot,
  type LoopFinding,
  type LoopGitCheckpointMode,
  type LoopRoundContext,
  type LoopServerHealth
} from '@shared/agentLoop'
import {
  E2E_PROVIDERS,
  renderE2EConfigTs,
  resolveEffectiveE2EPreferences,
  type E2ETestingPreferences
} from '@shared/e2eSettings'
import type { BrowserErrorEntry } from '@shared/browserErrors'
import { AGENT_SKILL_AGENTS, agentConfigDir } from '@shared/agentSkill'
import { devPlaybookBody, devPlaybookPaths } from '@shared/devPlaybook'
import {
  FEEDBACK_LIST_FILE,
  FEEDBACK_SKILL_NAME,
  extractPlanApprovals,
  extractPlanFeedback
} from '@shared/feedbackSkill'
import { FEEDBACK_LOG_PATH, PLAYBOOK_PATH } from '@shared/feedbackLog'
import { SCREENS_DIR, SCREENS_INDEX, SCREENS_LATEST, parseScreenIndex } from '@shared/screenCache'
import type { Project } from '@shared/types'
import { VALUE_USECASE_DIR, parseValueUseCase, summarizeValues } from '@shared/valueUseCase'
import { VISUAL_REVIEW_DIR } from '@shared/visualReview'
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
  /** グローバルの開発方針（dev-playbook/playbook.md）のフォルダ（任意） */
  globalOrchestraFolder?: () => string | null
  /** 登録されている他プロジェクトの一覧（feedback.md がまだ無いときのフォールバック収集用） */
  getProjects?: () => readonly Project[]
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

function parseGitStatusFiles(statusShort: string): string[] {
  if (!statusShort.trim()) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const rawLine of statusShort.split(/\r?\n/)) {
    if (out.length >= 200) break
    if (rawLine.length < 4) continue
    let file = rawLine.slice(3).trim()
    const renameIdx = file.indexOf(' -> ')
    if (renameIdx >= 0) file = file.slice(renameIdx + 4).trim()
    if (file.startsWith('"') && file.endsWith('"')) file = file.slice(1, -1)
    if (!file || seen.has(file)) continue
    seen.add(file)
    out.push(file)
  }
  return out
}

/** プロジェクトの git 状態（ブランチ・diff stat・diff 本文・変更ファイル一覧）を安全に取得する */
export async function readGitSnapshot(root: string): Promise<{ branch?: string; diffStat?: string; diffSnippet?: string; changedFiles?: string[] }> {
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
  const diffSnippet = diff ? diff.slice(0, AGENT_LOOP_LIMITS.maxDiffFileChars) : undefined
  const changedFiles = parseGitStatusFiles(untracked)
  return {
    ...(branch ? { branch } : {}),
    ...(diffStat ? { diffStat } : {}),
    ...(diffSnippet ? { diffSnippet } : {}),
    ...(changedFiles.length > 0 ? { changedFiles } : {})
  }
}

/** localhost / 127.0.0.1 の開発サーバーの死活を確認する（SSRF 防止のためローカル限定） */
export async function probeLocalHealth(rawUrl: string, timeoutMs = 5000): Promise<LoopServerHealth> {
  const checkedAt = new Date().toISOString()
  const url = sanitizeLocalHealthUrl(rawUrl)
  if (!url) {
    return { url: rawUrl, ok: false, error: 'Invalid or non-localhost URL', checkedAt }
  }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  timer.unref?.()
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: ac.signal })
    return {
      url,
      ok: res.status >= 200 && res.status < 500,
      status: res.status,
      ...(res.status >= 500 ? { error: `HTTP ${res.status}` } : {}),
      checkedAt
    }
  } catch (err) {
    return {
      url,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      checkedAt
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 長時間自律ループ開始時の Git 安全ブランチ準備。
 * - `.ferret/` は `.git/info/exclude` で確実に除外する
 * - `mode === 'branch'` のとき、現在の未コミット変更を保持したまま `ferret/loop-<runId>` を切って安全に作業する
 */
export async function prepareGitCheckpointBranch(
  root: string,
  runId: string,
  mode: LoopGitCheckpointMode
): Promise<{ startBranch?: string; startCommit?: string; workingBranch?: string }> {
  if (mode === 'off') return {}
  if (!(await hasGitMarker(root))) return {}
  const git = await trustedGit(root).catch(() => null)
  if (!git) return {}
  await ensureGitExclude(root).catch(() => undefined)
  const run = async (args: string[]): Promise<string> => {
    try {
      const { stdout } = await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, ...args], {
        cwd: root,
        timeout: 8000,
        maxBuffer: 1024 * 1024,
        windowsHide: true
      })
      return stdout.trim()
    } catch {
      return ''
    }
  }
  const [startBranch, startCommit] = await Promise.all([
    run(['rev-parse', '--abbrev-ref', 'HEAD']),
    run(['rev-parse', 'HEAD'])
  ])
  if (!startCommit) return {}
  if (mode !== 'branch') {
    return {
      ...(startBranch ? { startBranch, workingBranch: startBranch } : {}),
      startCommit
    }
  }
  if (startBranch.startsWith('ferret/loop-')) {
    return { startBranch, startCommit, workingBranch: startBranch }
  }
  const safeId = runId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48)
  const targetBranch = `ferret/loop-${safeId}`
  try {
    await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, 'checkout', '-b', targetBranch], {
      cwd: root,
      timeout: 8000,
      windowsHide: true
    })
    return { startBranch, startCommit, workingBranch: targetBranch }
  } catch {
    // ブランチ作成に失敗してもループ自体は止めず、現ブランチのまま続行
    return {
      ...(startBranch ? { startBranch, workingBranch: startBranch } : {}),
      startCommit
    }
  }
}

/** 秘密情報や巨大な生成物らしい未追跡ファイル（開始時の取り込みから外す） */
const ADOPT_SKIP_PATTERN = /(^|\/)(\.env(\..*)?|\.dev\.vars|\.npmrc|id_rsa[^/]*|id_ed25519[^/]*|credentials[^/]*\.json|service-account[^/]*\.json)$|\.(pem|key|p12|pfx|keystore|jks|mobileprovision|sqlite|sqlite3|db|log|zip|tar|gz|tgz|dmg|exe|mp4|mov)$/i

/**
 * どの状態からループを始めても、コミットがそれだけでビルドできるようにする。
 * 開始時に作業ツリーへ残っている未コミットの作業（前の実行が止まって残した新規ファイルを含む）を、
 * ループ用ブランチの最初のコミットとして取り込む。
 * 取り込まないと、その新規ファイルは「最初からあった無関係なファイル」として以後ずっとコミットから外れ、
 * それを import するコードだけがコミットされて、クリーンな checkout ではビルドできない履歴になる。
 * 秘密情報・巨大なファイルらしいものは取り込まず、その一覧を返す（以後もコミットと削除の対象から外す）。
 */
export async function adoptPreexistingWork(
  root: string,
  runId: string
): Promise<{ sha?: string; leftUntracked: string[] }> {
  const untracked = await listUntrackedFiles(root).catch(() => [] as string[])
  if (!(await hasGitMarker(root))) return { leftUntracked: untracked }
  const git = await trustedGit(root).catch(() => null)
  if (!git) return { leftUntracked: untracked }
  await ensureGitExclude(root).catch(() => undefined)
  const run = async (args: string[]): Promise<{ ok: boolean; stdout: string }> => {
    try {
      const { stdout } = await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, ...args], {
        cwd: root,
        timeout: 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true
      })
      return { ok: true, stdout: stdout.trim() }
    } catch {
      return { ok: false, stdout: '' }
    }
  }
  const status = await run(['status', '--porcelain'])
  if (!status.ok || !status.stdout) return { leftUntracked: [] }

  const skip: string[] = []
  for (const rel of untracked) {
    const norm = rel.replace(/\\/g, '/')
    if (norm.startsWith('-') || ADOPT_SKIP_PATTERN.test(norm)) {
      skip.push(rel)
      continue
    }
    try {
      const st = await lstat(join(root, ...norm.split('/')))
      if (!st.isFile() || st.size > 5 * 1024 * 1024) skip.push(rel)
    } catch {
      skip.push(rel)
    }
  }
  if (!(await run(['add', '-A'])).ok) return { leftUntracked: untracked }
  for (let i = 0; i < skip.length; i += 80) {
    await run(['reset', '-q', 'HEAD', '--', ...skip.slice(i, i + 80)])
  }
  const staged = await run(['diff', '--cached', '--name-only'])
  if (!staged.ok || !staged.stdout.trim()) return { leftUntracked: skip }
  const safeId = runId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48)
  const message = `ferret(loop): snapshot of uncommitted work found at the start of run ${safeId}`
  let committed = await run(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message])
  if (!committed.ok) {
    committed = await run([
      '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Ferret Agent Loop',
      '-c', 'user.email=ferret-loop@local',
      'commit', '--no-verify', '-m', message
    ])
  }
  if (!committed.ok) {
    await run(['reset', '-q'])
    return { leftUntracked: untracked }
  }
  const sha = await run(['rev-parse', '--short', 'HEAD'])
  return { ...(sha.ok && sha.stdout ? { sha: sha.stdout } : {}), leftUntracked: skip }
}

/** 再開時に元の安全ブランチ（workingBranch）が存在し別ブランチに居る場合だけ自動で戻す */
export async function ensureExistingGitBranch(root: string, workingBranch?: string): Promise<void> {
  if (!workingBranch || workingBranch.startsWith('-')) return
  if (!(await hasGitMarker(root))) return
  const git = await trustedGit(root).catch(() => null)
  if (!git) return
  try {
    const { stdout } = await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: root,
      timeout: 5000,
      windowsHide: true
    })
    if (stdout.trim() === workingBranch) return
    await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, 'show-ref', '--verify', '--quiet', `refs/heads/${workingBranch}`], {
      cwd: root,
      timeout: 5000,
      windowsHide: true
    })
    await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, 'checkout', workingBranch], {
      cwd: root,
      timeout: 8000,
      windowsHide: true
    })
  } catch { /* チェックアウトできなくても再開自体は止めない */ }
}

/**
 * ループ開始時点で作業ツリーに元々存在していた未追跡ファイル一覧を取得する。
 * Git チェックポイントコミット時に無関係な未追跡ファイル（ユーザーのメモ等）を巻き込まないために使う。
 */
export async function listUntrackedFiles(root: string): Promise<string[]> {
  if (!(await hasGitMarker(root))) return []
  const git = await trustedGit(root).catch(() => null)
  if (!git) return []
  try {
    const { stdout } = await execFileAsync(
      git,
      [...AUTOMATIC_GIT_CONFIG, 'ls-files', '--others', '--exclude-standard'],
      { cwd: root, timeout: 8000, maxBuffer: 2 * 1024 * 1024, windowsHide: true }
    )
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('.ferret/') && l !== '.ferret')
      .slice(0, 500)
  } catch {
    return []
  }
}

/**
 * 1ラウンドの実装完了後に Git チェックポイントコミットを作成する。
 * - GPG 署名プロンプトで夜間実行が止まらないよう `-c commit.gpgsign=false` を明示する
 * - `.ferret/` は `.git/info/exclude` により常に除外される
 * - `excludePaths`（ループ開始前に元々あった未追跡ファイル）はステージから外し巻き込みコミットを防ぐ
 */
export async function createGitCheckpointCommit(
  root: string,
  round: number,
  summary: string,
  excludePaths: readonly string[] = []
): Promise<{ sha?: string; message?: string }> {
  if (!(await hasGitMarker(root))) return {}
  const git = await trustedGit(root).catch(() => null)
  if (!git) return {}
  await ensureGitExclude(root).catch(() => undefined)
  const run = async (args: string[]): Promise<{ ok: boolean; stdout: string }> => {
    try {
      const { stdout } = await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, ...args], {
        cwd: root,
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true
      })
      return { ok: true, stdout: stdout.trim() }
    } catch {
      return { ok: false, stdout: '' }
    }
  }
  const status = await run(['status', '--porcelain'])
  if (!status.ok || !status.stdout) return {}

  const added = await run(['add', '-A'])
  if (!added.ok) return {}

  // ループ開始前から存在していた未追跡ファイルは巻き込みコミットしない
  const toUnstage = excludePaths.filter((p) => p && !p.startsWith('-'))
  for (let i = 0; i < toUnstage.length; i += 80) {
    await run(['reset', '-q', 'HEAD', '--', ...toUnstage.slice(i, i + 80)])
  }

  // ステージされた差分が空ならコミットしない
  const stagedDiff = await run(['diff', '--cached', '--name-only'])
  if (!stagedDiff.ok || !stagedDiff.stdout.trim()) return {}

  const cleanSummary = sanitizeCheckpointSummary(summary)
  const message = `ferret(loop): round ${round} — ${cleanSummary}`
  let committed = await run(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message])
  if (!committed.ok) {
    committed = await run([
      '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Ferret Agent Loop',
      '-c', 'user.email=ferret-loop@local',
      'commit', '--no-verify', '-m', message
    ])
  }
  if (!committed.ok) return {}
  const shaRes = await run(['rev-parse', '--short', 'HEAD'])
  return {
    ...(shaRes.ok && shaRes.stdout ? { sha: shaRes.stdout } : {}),
    message
  }
}

/**
 * 作業ツリーの未コミット変更（新規ファイルを含む）を、切り詰めずに1つのパッチとして取り出す。
 * ロールバックの直前に呼び、次のラウンドが `git apply --3way` でそのまま再開できるようにする。
 * - 一時的に `git add -A` して `git diff --cached --binary HEAD` を取り、最後にステージを元に戻す（作業ツリーは変えない）
 * - `.ferret/` は `.git/info/exclude` で除外済み。ループ開始前からあった未追跡ファイル（excludePaths）は含めない
 */
export async function captureFullWorkspacePatch(
  root: string,
  excludePaths: readonly string[] = []
): Promise<string | null> {
  if (!(await hasGitMarker(root))) return null
  const git = await trustedGit(root).catch(() => null)
  if (!git) return null
  await ensureGitExclude(root).catch(() => undefined)
  const run = async (args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, ...args], {
        cwd: root,
        timeout: 60_000,
        maxBuffer: 256 * 1024 * 1024,
        windowsHide: true
      })
      return stdout
    } catch {
      return null
    }
  }
  if ((await run(['add', '-A'])) === null) return null
  try {
    const toUnstage = excludePaths.filter((p) => p && !p.startsWith('-'))
    for (let i = 0; i < toUnstage.length; i += 80) {
      await run(['reset', '-q', 'HEAD', '--', ...toUnstage.slice(i, i + 80)])
    }
    const patch = await run(['diff', '--cached', '--binary', 'HEAD'])
    return patch && patch.trim() ? patch : null
  } finally {
    await run(['reset', '-q'])
  }
}

/**
 * ゼロ退行ロールバックゲート用: 実装後に決定論テストが退行・悪化した場合、
 * 未コミットの変更を直前の緑コミット（HEAD）へ安全に巻き戻す。
 * - ループ開始前から存在した未追跡ファイル（excludePaths）と `.ferret/` は絶対に削除しない。
 */
export async function rollbackUncommittedChanges(
  root: string,
  excludePaths: readonly string[] = []
): Promise<boolean> {
  if (!(await hasGitMarker(root))) return false
  const git = await trustedGit(root).catch(() => null)
  if (!git) return false
  try {
    await execFileAsync(git, [...AUTOMATIC_GIT_CONFIG, 'checkout', '--', '.'], {
      cwd: root,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true
    })
  } catch {
    return false
  }
  const keepSet = new Set(excludePaths.map((p) => p.replace(/\\/g, '/')))
  const untracked = await listUntrackedFiles(root).catch(() => [] as string[])
  for (const rel of untracked) {
    const norm = rel.replace(/\\/g, '/')
    if (!norm || norm.startsWith('.ferret/') || norm === '.ferret' || keepSet.has(norm)) continue
    const abs = join(root, ...norm.split('/'))
    try {
      assertContained(root, abs)
      await rm(abs, { force: true, recursive: true })
    } catch {
      // ignore individual cleanup errors
    }
  }
  return true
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

/**
 * 横断の `ferret-feedback/feedback.md`（最大数百 KB）から、
 * すべての繰り返しテーマ・承認コメント・繰り返し指示・直近の他プロジェクト指摘・チーム指摘を
 * バランス良く抽出して要約する（先頭だけ切って後ろのテーマを落とさない）。
 */
export function summarizeCrossProjectFeedback(
  markdown: string,
  maxChars = 5200
): { summary: string; themesCount: number } {
  const lines = markdown.split(/\r?\n/)
  const recurring: string[] = []
  const approvals: string[] = []
  const instructions: string[] = []
  const allFeedback: string[] = []
  const team: string[] = []

  type Section = 'none' | 'recurring' | 'approvals' | 'instructions' | 'all' | 'team'
  let section: Section = 'none'
  let subHeading = ''

  for (const raw of lines) {
    const line = raw.trimEnd()
    if (line.startsWith('## ')) {
      subHeading = ''
      const h = line.toLowerCase()
      if (h.includes('recurring themes')) section = 'recurring'
      else if (h.includes('approved with a comment')) section = 'approvals'
      else if (h.includes('keeps asking agents')) section = 'instructions'
      else if (h.includes('all feedback')) section = 'all'
      else if (h.includes("team's feedback") || h.includes('team feedback')) section = 'team'
      else section = 'none'
      continue
    }
    if (line.startsWith('### ')) {
      subHeading = line.toLowerCase()
      continue
    }

    // トップレベルの箇条書きのみ採用（インデントされた長文 e.g. 例文は省いてテーマ全体を収める）
    if (section === 'recurring' && line.startsWith('- ')) {
      recurring.push(line.slice(0, 220))
    } else if (section === 'approvals' && line.startsWith('- ') && approvals.length < 8) {
      approvals.push(line.slice(0, 220))
    } else if (section === 'instructions' && line.startsWith('- ')) {
      if ((subHeading.includes('recurring') || subHeading.includes('more than once')) && instructions.length < 10) {
        instructions.push(line.slice(0, 200))
      }
    } else if (section === 'all' && line.startsWith('- ') && allFeedback.length < 15) {
      allFeedback.push(line.slice(0, 220))
    } else if (section === 'team' && line.startsWith('- ') && team.length < 10) {
      team.push(line.slice(0, 220))
    }
  }

  const blocks: string[] = []
  if (recurring.length) blocks.push(`#### Recurring themes across Ferret projects\n${recurring.join('\n')}`)
  if (approvals.length) blocks.push(`#### Approved patterns (keep doing)\n${approvals.join('\n')}`)
  if (instructions.length) blocks.push(`#### Repeated instructions to agents\n${instructions.join('\n')}`)
  if (allFeedback.length) blocks.push(`#### Recent feedback across Ferret projects\n${allFeedback.join('\n')}`)
  if (team.length) blocks.push(`#### Team feedback\n${team.join('\n')}`)

  const summary = (blocks.length ? blocks.join('\n\n') : markdown.trim()).slice(0, maxChars)
  return { summary, themesCount: recurring.length }
}

async function findCrossProjectFeedbackFile(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): Promise<{ path: string; text: string } | null> {
  const seen = new Set<string>()
  for (const agent of AGENT_SKILL_AGENTS) {
    const path = join(agentConfigDir(agent, env, home, join), 'skills', FEEDBACK_SKILL_NAME, FEEDBACK_LIST_FILE)
    if (seen.has(path)) continue
    seen.add(path)
    const text = await safeReadText(path, 512 * 1024)
    if (text.trim()) return { path, text }
  }
  return null
}

/** UI のコンテキスト帯で「Ferret の他フィードバック」を表示するための概要を返す */
export async function readFerretFeedbackOverview(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): Promise<FerretFeedbackOverview> {
  const found = await findCrossProjectFeedbackFile(env, home)
  if (!found) return { path: null, themesCount: 0, preview: '' }
  const { summary, themesCount } = summarizeCrossProjectFeedback(found.text, 4000)
  return { path: found.path, themesCount, preview: summary }
}

/** 現プロジェクトの visual-review / value-usecases JSON から人の指摘と承認コメントを読む */
async function readCurrentProjectPlanFeedback(root: string, projectName: string): Promise<{ lines: string[]; count: number }> {
  const lines: string[] = []
  let count = 0
  for (const [dir, source] of [[VISUAL_REVIEW_DIR, 'visual-review'], [VALUE_USECASE_DIR, 'value-usecases']] as const) {
    const absDir = join(root, ...dir.split('/'))
    try {
      assertContained(root, absDir)
      const names = (await readdir(absDir)).filter((n) => n.endsWith('.json')).sort().reverse().slice(0, 12)
      for (const name of names) {
        const file = join(absDir, name)
        const text = await safeReadText(file, 256 * 1024)
        if (!text) continue
        const entries = extractPlanFeedback(text, projectName, source, file, root)
        for (const e of entries) {
          if (lines.length < 20) lines.push(`- [${source}] ${e.title}: ${e.text.slice(0, 220)}`)
          count++
        }
        const approvals = extractPlanApprovals(text, projectName, source, file)
        for (const a of approvals) {
          if (lines.length < 24) lines.push(`- [${source}/approved] ${a.title}: ${a.text.slice(0, 200)}`)
          count++
        }
      }
    } catch { /* フォルダ無し（想定内） */ }
  }
  return { lines, count }
}

/** 前回のフィードバック・プレイブック・Ferret 全体の横断フィードバックを読みまとめる */
async function readPreviousFeedback(input: {
  root: string
  projectName: string
  orchestraFolder: string | null
  globalOrchestraFolder: string | null
  projects?: readonly Project[]
}): Promise<{ snippet: string; sources: string[]; feedbackFilePath?: string }> {
  const { root, projectName, orchestraFolder, globalOrchestraFolder, projects } = input
  const sections: string[] = []
  const sources: string[] = []

  // 1. 現プロジェクトの visual-review / value-usecases の指摘・承認コメント
  const planFb = await readCurrentProjectPlanFeedback(root, projectName)
  if (planFb.lines.length > 0) {
    sections.push(`### Current Project Ferret Feedback (Visual Review / Value Use Cases)\n${planFb.lines.join('\n')}`)
    sources.push(`project plans (${planFb.count})`)
  }

  // 2. 現プロジェクトの直近の録画レビュー（.ferret/reviews/<latest>/feedback.md、最大 5 件）
  try {
    const reviewsDir = join(root, '.ferret', 'reviews')
    assertContained(root, reviewsDir)
    const ids = (await readdir(reviewsDir)).filter((n) => !n.startsWith('.')).sort().reverse().slice(0, 5)
    let reviewCount = 0
    for (const id of ids) {
      const fb = await safeReadText(join(reviewsDir, id, 'feedback.md'), 24 * 1024)
      if (fb.trim()) {
        sections.push(`### Project Recorded Review (${id})\n${fb.trim().slice(0, 1000)}`)
        reviewCount++
      }
    }
    if (reviewCount > 0) sources.push(`recorded reviews (${reviewCount})`)
  } catch { /* レビューなし（想定内） */ }

  // 3. オーケストラのプレイブック（繰り返し指摘の要約）とフィードバックログ
  if (orchestraFolder) {
    const playbook = await safeReadText(join(orchestraFolder, ...PLAYBOOK_PATH.split('/')), 32 * 1024)
    if (playbook.trim()) {
      sections.push(`### Orchestra Playbook\n${playbook.trim().slice(0, 1800)}`)
      sources.push('orchestra playbook')
    }
    const log = await safeReadText(join(orchestraFolder, ...FEEDBACK_LOG_PATH.split('/')), 32 * 1024)
    if (log.trim()) {
      sections.push(`### Recent Orchestra Feedback Log\n${log.trim().slice(-1200)}`)
      sources.push('orchestra feedback log')
    }
  }

  // 4. グローバル開発方針（dev-playbook/playbook.md）
  if (globalOrchestraFolder) {
    const paths = devPlaybookPaths(globalOrchestraFolder, join)
    const rawDev = await safeReadText(paths.playbook, 32 * 1024)
    const body = devPlaybookBody(rawDev)
    if (body) {
      sections.push(`### Global Dev Playbook\n${body.slice(0, 1400)}`)
      sources.push('dev playbook')
    }
  }

  // 5. 横断の ferret-feedback skill の feedback.md（全登録プロジェクト＋他 PC＋チームの指摘）
  let feedbackFilePath: string | undefined
  const crossFile = await findCrossProjectFeedbackFile()
  if (crossFile) {
    feedbackFilePath = crossFile.path
    const { summary, themesCount } = summarizeCrossProjectFeedback(crossFile.text, 5200)
    if (summary) {
      sections.push(`### Cross-Project Ferret Feedback\n${summary}`)
      sources.push(themesCount > 0 ? `ferret-feedback (${themesCount} themes)` : 'ferret-feedback')
    }
  } else if (projects && projects.length > 0) {
    // feedback.md がまだ未生成の環境でも、登録済みの他プロジェクトの .ferret/ から直接拾う
    const otherLines: string[] = []
    for (const proj of projects.slice(0, 8)) {
      if (!proj.folderPath || proj.folderPath === root) continue
      const other = await readCurrentProjectPlanFeedback(proj.folderPath, proj.name)
      for (const line of other.lines.slice(0, 3)) {
        if (otherLines.length < 15) otherLines.push(`${line} (${proj.name})`)
      }
    }
    if (otherLines.length > 0) {
      sections.push(`### Other Registered Ferret Projects Feedback\n${otherLines.join('\n')}`)
      sources.push(`other projects (${otherLines.length})`)
    }
  }

  return {
    snippet: sections.join('\n\n').slice(0, 8000),
    sources,
    ...(feedbackFilePath ? { feedbackFilePath } : {})
  }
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
  projectName?: string
  runId: string
  round: number
  benchmarks: readonly LoopBenchmarkSite[]
  autoCaptureBenchmarks: boolean
  includeErrorLogs: boolean
  includePreviousFeedback: boolean
  lessonsCount: number
  /** これより古い画面キャッシュは、ラウンドの確認材料として渡さない（時間。既定 6） */
  staleScreenCacheHours?: number
  deps: LoopContextCollectorDeps
}): Promise<LoopRoundContext> {
  const STALE_SCREEN_CACHE_MS = Math.max(0, input.staleScreenCacheHours ?? 6) * 60 * 60 * 1000
  const { root, projectId, projectName, runId, round, benchmarks, autoCaptureBenchmarks, includeErrorLogs, includePreviousFeedback, lessonsCount, deps } = input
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
        // 古いキャッシュを「このラウンドの画面」として渡さない（数日前の画面を最新として読ませてしまう）
        const capturedMs = Date.parse(page.capturedAt || '')
        if (!Number.isFinite(capturedMs) || Date.parse(collectedAt) - capturedMs > STALE_SCREEN_CACHE_MS) continue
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
        const latestStat = await lstat(latestPath)
        if (Date.parse(collectedAt) - latestStat.mtimeMs > STALE_SCREEN_CACHE_MS) throw new Error('stale screen cache')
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

  // 4. ブラウザのエラーログ・価値ユースケース・前回/他フィードバック・git 差分を並列取得
  const errors = includeErrorLogs && deps.getBrowserErrors ? deps.getBrowserErrors(projectId).slice(0, 40) : []
  const orchestraFolder = deps.orchestraFolderOf?.(projectId) ?? null
  const globalOrchestraFolder = deps.globalOrchestraFolder?.() ?? null
  const [valueUseCaseSummary, feedbackBundle, git, e2eTestFiles] = await Promise.all([
    readValueUseCaseSummary(root),
    includePreviousFeedback
      ? readPreviousFeedback({
          root,
          projectName: projectName || 'project',
          orchestraFolder,
          globalOrchestraFolder,
          projects: deps.getProjects?.()
        })
      : Promise.resolve<{ snippet: string; sources: string[]; feedbackFilePath?: string }>({ snippet: '', sources: [] }),
    readGitSnapshot(root),
    listE2ETestFiles(root)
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
    benchmarkUrls: benchmarks.map((b) => ({ label: b.label, url: b.url, ...(b.exploreNote ? { exploreNote: b.exploreNote } : {}) })),
    errors,
    previousLessonsCount: lessonsCount,
    previousFeedbackSnippet: feedbackBundle.snippet,
    ...(feedbackBundle.sources.length ? { feedbackSources: feedbackBundle.sources } : {}),
    ...(feedbackBundle.feedbackFilePath ? { feedbackFilePath: feedbackBundle.feedbackFilePath } : {}),
    valueUseCaseSummary,
    ...(git.branch ? { gitBranch: git.branch } : {}),
    ...(git.diffStat ? { gitDiffStat: git.diffStat } : {}),
    ...(e2eTestFiles.length ? { e2eTestFiles } : {})
  }
}

const SAVED_SCREEN_EXT_RE = /\.(png|jpe?g|webp|gif)$/i

/**
 * Chrome レビューサブエージェントが `round-<n>/screens/` に直接保存したスクリーンショットを自動検出し、
 * 既存の appShots / benchmarkShots と重複なく統合する。
 */
export async function collectSavedRoundScreenshots(
  root: string,
  roundDirRel: string,
  existingAppShots: readonly LoopCapturedShot[],
  existingBenchmarkShots: readonly LoopCapturedShot[]
): Promise<{ appShots: LoopCapturedShot[]; benchmarkShots: LoopCapturedShot[] }> {
  const shotsDirRel = `${roundDirRel}/screens`
  const shotsDirAbs = join(root, ...shotsDirRel.split('/'))
  const appShots = [...existingAppShots]
  const benchmarkShots = [...existingBenchmarkShots]
  const seen = new Set<string>([
    ...appShots.map((s) => s.image),
    ...benchmarkShots.map((s) => s.image)
  ])
  try {
    assertContained(root, shotsDirAbs)
    const names = (await readdir(shotsDirAbs)).sort((a, b) => a.localeCompare(b))
    const capturedAt = new Date().toISOString()
    for (const name of names) {
      if (appShots.length + benchmarkShots.length >= 60) break
      if (!SAVED_SCREEN_EXT_RE.test(name)) continue
      const rel = `${shotsDirRel}/${name}`
      if (seen.has(rel)) continue
      const abs = join(shotsDirAbs, name)
      try {
        assertContained(shotsDirAbs, abs)
        const st = await lstat(abs)
        if (!st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 8 * 1024 * 1024) continue
      } catch {
        continue
      }
      seen.add(rel)
      const label = name.replace(SAVED_SCREEN_EXT_RE, '').replace(/[-_]+/g, ' ').trim() || name
      if (/benchmark/i.test(name)) {
        benchmarkShots.push({ kind: 'benchmark', label, image: rel, capturedAt })
      } else {
        appShots.push({ kind: 'app', label, image: rel, capturedAt })
      }
    }
  } catch { /* screens フォルダ未作成等（想定内） */ }
  return { appShots, benchmarkShots }
}

async function hasRegularMarker(root: string, relPath: string): Promise<boolean> {
  const abs = join(root, ...relPath.split('/'))
  try {
    assertContained(root, abs)
    const st = await lstat(abs)
    return !st.isSymbolicLink() && (st.isFile() || st.isDirectory())
  } catch {
    return false
  }
}

/**
 * `verifyCommand` が未設定のプロジェクトで、`package.json` や `.e2e/cache` から
 * 決定論的プレゲート用の安全な既定検証コマンドを自動検出する。
 * （例: `pnpm run typecheck && npx e2e run --strict-cache` / `npx tsc --noEmit`）
 */
export async function detectDefaultVerifyCommand(
  root: string,
  options?: { strictCache?: boolean }
): Promise<string> {
  // リポジトリ専用の決定論検証スクリプト（scripts/ferret-verify.sh）があれば最優先で使う
  if (process.platform !== 'win32' && (await hasRegularMarker(root, 'scripts/ferret-verify.sh'))) {
    return 'bash scripts/ferret-verify.sh'
  }
  const pkgPath = join(root, 'package.json')
  try {
    assertContained(root, pkgPath)
  } catch {
    return ''
  }
  const rawPkg = await safeReadText(pkgPath, 256 * 1024)
  if (!rawPkg) return ''
  let pkg: {
    scripts?: Record<string, unknown>
    dependencies?: Record<string, unknown>
    devDependencies?: Record<string, unknown>
  }
  try {
    pkg = JSON.parse(rawPkg) as typeof pkg
  } catch {
    return ''
  }
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}
  const allDeps: Record<string, unknown> = {
    ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
    ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {})
  }
  const hasPnpm = await hasRegularMarker(root, 'pnpm-lock.yaml')
  const pm = hasPnpm ? 'pnpm' : 'npm'
  const parts: string[] = []

  if (typeof scripts.typecheck === 'string' && scripts.typecheck.trim()) {
    parts.push(`${pm} run typecheck`)
  } else if ((await hasRegularMarker(root, 'tsconfig.json')) && Boolean(allDeps.typescript)) {
    parts.push('npx tsc --noEmit')
  }

  // 単体・結合テストの自動検出（非 watch モードの test:unit / vitest run / jest / node --test を組み込みデグレを遮断）
  if (typeof scripts['test:unit'] === 'string' && scripts['test:unit'].trim()) {
    parts.push(`${pm} run test:unit`)
  } else if (typeof scripts.test === 'string') {
    const t = scripts.test.trim()
    if (
      t
      && !/\bwatch\b/i.test(t)
      && (/\bvitest\s+run\b/i.test(t) || /\bjest\b/i.test(t) || /\bnode\s+--test\b/i.test(t))
    ) {
      parts.push(`${pm} run test`)
    }
  }

  // e2e.com (e2e-inc/e2e) の Replay Cache (.e2e/cache) が存在する場合は LLM呼出0・決定論リプレイを自動組み込み
  if (Boolean(allDeps.e2e) && (await hasRegularMarker(root, '.e2e/cache'))) {
    const strict = options?.strictCache !== false
    parts.push(strict ? 'npx e2e run --strict-cache' : 'npx e2e run')
  }

  return parts.join(' && ')
}

/** リポジトリ専用の実装後反映スクリプト（scripts/ferret-sync.sh）があれば自動検出する */
export async function detectDefaultPostImplementCommand(root: string): Promise<string> {
  if (process.platform !== 'win32' && (await hasRegularMarker(root, 'scripts/ferret-sync.sh'))) {
    return 'bash scripts/ferret-sync.sh'
  }
  return ''
}

export async function listE2ETestFiles(root: string): Promise<string[]> {
  const found: string[] = []
  for (const dirRel of ['tests', 'e2e', 'test']) {
    const absDir = join(root, dirRel)
    try {
      assertContained(root, absDir)
      const entries = await readdir(absDir, { withFileTypes: true })
      for (const entry of entries) {
        if (found.length >= 50) break
        if (entry.isFile() && /\.(?:e2e|spec)\.[cm]?tsx?$/i.test(entry.name)) {
          found.push(`${dirRel}/${entry.name}`)
        } else if (entry.isDirectory()) {
          const subAbs = join(absDir, entry.name)
          assertContained(root, subAbs)
          const subEntries = await readdir(subAbs).catch(() => [] as string[])
          for (const sub of subEntries) {
            if (found.length >= 50) break
            if (/\.(?:e2e|spec)\.[cm]?tsx?$/i.test(sub)) {
              found.push(`${dirRel}/${entry.name}/${sub}`)
            }
          }
        }
      }
    } catch {
      // ignore missing dir
    }
  }
  return found.sort()
}

async function hasAnyE2ETestFile(root: string): Promise<boolean> {
  return (await listE2ETestFiles(root)).length > 0
}

export interface DeterministicE2EBootstrapResult {
  scaffoldedConfig: boolean
  needsBootstrapFinding?: LoopFinding
}

/**
 * 新規開始時だけでなく途中再開したリポジトリでも、`e2e`（https://e2e.com/）等の決定論的テスト基盤が
 * 入っているかを検証し、Ferret 全体の AI 設定に沿った `e2e.config.ts` / `.e2e/cache/` または導入タスクを自動準備する。
 */
export async function ensureProjectDeterministicE2E(
  root: string,
  options?: {
    e2ePrefs?: E2ETestingPreferences
    healthUrl?: string
    lockValuesWithDeterministicTests?: boolean
  }
): Promise<DeterministicE2EBootstrapResult> {
  if (options?.lockValuesWithDeterministicTests === false) return { scaffoldedConfig: false }
  const resolved = resolveEffectiveE2EPreferences(options?.e2ePrefs)
  if (!resolved.autoBootstrap) return { scaffoldedConfig: false }

  const pkgPath = join(root, 'package.json')
  try {
    assertContained(root, pkgPath)
  } catch {
    return { scaffoldedConfig: false }
  }
  const rawPkg = await safeReadText(pkgPath, 256 * 1024)
  if (!rawPkg) return { scaffoldedConfig: false }
  let pkg: {
    scripts?: Record<string, unknown>
    dependencies?: Record<string, unknown>
    devDependencies?: Record<string, unknown>
  }
  try {
    pkg = JSON.parse(rawPkg) as typeof pkg
  } catch {
    return { scaffoldedConfig: false }
  }
  const allDeps: Record<string, unknown> = {
    ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
    ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {})
  }
  // Web アプリ / フロントエンドを持たない純粋ライブラリでは強制しない
  const isWebRepo = Boolean(
    allDeps.next || allDeps.react || allDeps.vue || allDeps.svelte || allDeps.astro
    || allDeps.vite || allDeps.wrangler || options?.healthUrl
  )
  if (!isWebRepo) return { scaffoldedConfig: false }

  const hasPlaywright = Boolean(allDeps['@playwright/test']) && (
    (await hasRegularMarker(root, 'playwright.config.ts'))
    || (await hasRegularMarker(root, 'playwright.config.mjs'))
    || (await hasRegularMarker(root, 'playwright.config.js'))
  )
  const hasE2EDep = Boolean(allDeps.e2e)
  const hasE2EInstalled = await hasRegularMarker(root, 'node_modules/e2e')
  const appUrl = sanitizeLocalHealthUrl(options?.healthUrl ?? '') || 'http://127.0.0.1:3000'
  const configTs = renderE2EConfigTs(options?.e2ePrefs, appUrl)

  // 常に最新のテンプレートを .ferret/agent-loop/e2e.config.template.ts にも保存（Agent がそのままコピー・参照できる）
  const templateRel = `${AGENT_LOOP_DIR}/e2e.config.template.ts`
  const templateDir = join(root, ...AGENT_LOOP_DIR.split('/'))
  const templateAbs = join(root, ...templateRel.split('/'))
  try {
    await ensureGitExclude(root).catch(() => undefined)
    await mkdirContained(templateDir, { root })
    assertContained(root, templateAbs)
    await writeFileNoFollow(templateAbs, configTs)
  } catch {
    // non-fatal
  }

  // e2e が既にインストール済みのリポジトリでは e2e.config.ts / .e2e/cache / 初期 smoke.e2e.ts までその場で自動整備
  if (hasE2EDep && hasE2EInstalled) {
    let scaffoldedConfig = false
    const e2eCfgAbs = join(root, 'e2e.config.ts')
    if (!(await hasRegularMarker(root, 'e2e.config.ts'))) {
      try {
        assertContained(root, e2eCfgAbs)
        await writeFileNoFollow(e2eCfgAbs, configTs)
        scaffoldedConfig = true
      } catch { /* ignore */ }
    }
    const cacheDirAbs = join(root, '.e2e', 'cache')
    try {
      await mkdirContained(cacheDirAbs, { root })
    } catch { /* ignore */ }

    if (!(await hasAnyE2ETestFile(root))) {
      const testsDirAbs = join(root, 'tests')
      const smokeAbs = join(testsDirAbs, 'smoke.e2e.ts')
      const smokeContent = [
        "import { test } from '@e2e-dev/web'",
        "import { expect } from 'e2e'",
        '',
        "test('home page renders deterministically', async ({ app, browser }) => {",
        "  await app.open('/')",
        "  await expect(browser.locator('body')).toBeVisible()",
        '})',
        ''
      ].join('\n')
      try {
        await mkdirContained(testsDirAbs, { root })
        assertContained(root, smokeAbs)
        await writeFileNoFollow(smokeAbs, smokeContent)
      } catch { /* ignore */ }
    }
    return { scaffoldedConfig }
  }

  if (hasPlaywright) {
    return { scaffoldedConfig: false }
  }

  // 途中から開始・再開したリポジトリで e2e も Playwright も未導入の場合、自動的に導入タスクを生成して決定論テストを組み込ませる
  const hasPnpm = await hasRegularMarker(root, 'pnpm-lock.yaml')
  const meta = E2E_PROVIDERS[resolved.provider]
  const extraPkgs = Object.keys(meta.dependencies)
  const pkgList = ['e2e@latest', '@e2e-dev/core@latest', '@e2e-dev/web@latest', ...extraPkgs].join(' ')
  const installCmd = hasPnpm ? `pnpm add -D ${pkgList}` : `npm install -D ${pkgList}`

  return {
    scaffoldedConfig: false,
    needsBootstrapFinding: {
      id: 'DET-E2E-BOOTSTRAP',
      severity: 'high',
      category: 'value',
      title: 'Bootstrap deterministic E2E test suite (e2e.com + --strict-cache)',
      detail: [
        `This repository does not yet have a deterministic browser E2E suite installed (even when joining mid-project, Ferret requires deterministic E2E coverage to lock in quality).`,
        `1. Install packages: \`${installCmd}\` (and ensure Playwright Chromium is available via \`npx playwright install chromium\`).`,
        `2. Copy Ferret's pre-configured \`${templateRel}\` to \`e2e.config.ts\` (configured for provider \`${resolved.provider}\`, app URL \`${appUrl}\`), create \`.e2e/cache/\`, and ignore \`.e2e/results/\`, \`.e2e/sessions/\`, \`.e2e/logs/\`, \`.e2e/videos/\` in \`.gitignore\` while keeping \`.e2e/cache/\` tracked.`,
        `3. Create deterministic \`tests/*.e2e.ts\` tests covering core user/value flows and verify \`APP_URL=${appUrl} npx e2e run --strict-cache\` exits 0.`
      ].join(' '),
      file: 'e2e.config.ts',
      acceptanceCriteria: '`e2e.config.ts`, `.e2e/cache/`, and `tests/*.e2e.ts` exist and `npx e2e run --strict-cache` exits 0.'
    }
  }
}
