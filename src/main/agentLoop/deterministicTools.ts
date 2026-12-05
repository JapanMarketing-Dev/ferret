import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_DETERMINISTIC_TOOLS,
  parseLighthouseReportJson,
  sanitizeLocalHealthUrl,
  type LoopDeterministicCheckResult,
  type LoopDeterministicToolId,
  type LoopDeterministicToolsConfig
} from '@shared/agentLoop'
import { searchDirs } from '../agentDetection'
import { resolveTrustedExecutable } from '../agentExecutable'
import { resolveSpawn } from '../platform/windowsSpawn'
import { windowsTreeKillCommand } from '../platform/windowsTreeKill'

const MAX_OUTPUT_CHARS = 16_000
const AVAILABILITY_CACHE_MS = 15_000

let availabilityCache: { at: number; tools: Partial<Record<LoopDeterministicToolId, boolean>> } | null = null

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r\n/g, '\n')
}

async function buildToolEnv(): Promise<{ env: NodeJS.ProcessEnv; dirs?: string[] }> {
  const env: NodeJS.ProcessEnv = { ...process.env }
  let dirs: string[] | undefined
  if (process.platform !== 'win32') {
    dirs = await searchDirs().catch(() => undefined)
    if (dirs?.length) {
      const current = (env.PATH || '').split(':').filter(Boolean)
      env.PATH = Array.from(new Set([...dirs, ...current])).join(':')
    }
  }
  env.NO_COLOR = '1'
  env.CI = '1'
  return { env, dirs }
}

async function resolveToolBinary(
  name: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  dirs?: string[]
): Promise<string | null> {
  const resolved = await resolveTrustedExecutable(name, {
    env,
    cwd,
    ...(dirs ? { dirs } : {})
  })
  return resolved.ok ? resolved.path : null
}

/** ローカル環境にインストールされている決定論ツールの有無を安全に検出する */
export async function detectAvailableDeterministicTools(
  cwd: string,
  options?: { bypassCache?: boolean }
): Promise<Partial<Record<LoopDeterministicToolId, boolean>>> {
  const now = Date.now()
  if (!options?.bypassCache && availabilityCache && now - availabilityCache.at < AVAILABILITY_CACHE_MS) {
    return { ...availabilityCache.tools }
  }
  const { env, dirs } = await buildToolEnv()
  const [gitleaks, osv, semgrep, trivy, lighthouse, oxlint, biome] = await Promise.all([
    resolveToolBinary('gitleaks', cwd, env, dirs),
    resolveToolBinary('osv-scanner', cwd, env, dirs),
    resolveToolBinary('semgrep', cwd, env, dirs),
    resolveToolBinary('trivy', cwd, env, dirs),
    resolveToolBinary('lighthouse', cwd, env, dirs),
    resolveToolBinary('oxlint', cwd, env, dirs),
    resolveToolBinary('biome', cwd, env, dirs)
  ])
  const tools: Partial<Record<LoopDeterministicToolId, boolean>> = {
    gitleaks: gitleaks !== null,
    osv: osv !== null,
    semgrep: semgrep !== null,
    trivy: trivy !== null,
    lighthouse: lighthouse !== null,
    lint: oxlint !== null || biome !== null
  }
  availabilityCache = { at: now, tools }
  return { ...tools }
}

interface ExecResult {
  exitCode: number | null
  durationMs: number
  output: string
  timedOut: boolean
  spawnError?: string
}

function runBinaryShellFree(input: {
  binaryPath: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs: number
  signal?: AbortSignal
}): Promise<ExecResult> {
  const started = Date.now()
  return new Promise((resolveDone) => {
    let settled = false
    let timedOut = false
    let output = ''
    const append = (chunk: Buffer | string) => {
      const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      output += s
      if (output.length > MAX_OUTPUT_CHARS) {
        output = output.slice(output.length - MAX_OUTPUT_CHARS)
      }
    }

    const spawnSpec = resolveSpawn(input.binaryPath, input.args, input.env)
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(spawnSpec.file, spawnSpec.args, {
        cwd: input.cwd,
        env: spawnSpec.env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {})
      })
    } catch (err) {
      resolveDone({
        exitCode: null,
        durationMs: Date.now() - started,
        output: '',
        timedOut: false,
        spawnError: err instanceof Error ? err.message : String(err)
      })
      return
    }

    const killChild = () => {
      if (!child.pid) return
      if (process.platform === 'win32') {
        const spec = windowsTreeKillCommand(child.pid, process.env.SystemRoot)
        if (spec) {
          spawn(spec.file, spec.args, { shell: false, windowsHide: true, stdio: 'ignore' }).unref()
          return
        }
      }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 2500).unref()
    }

    const timer = setTimeout(() => {
      timedOut = true
      killChild()
    }, input.timeoutMs)

    const onAbort = () => killChild()
    if (input.signal) {
      if (input.signal.aborted) {
        killChild()
      } else {
        input.signal.addEventListener('abort', onAbort, { once: true })
      }
    }

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (input.signal) input.signal.removeEventListener('abort', onAbort)
      resolveDone({
        exitCode,
        durationMs: Date.now() - started,
        output: stripAnsi(output).trim(),
        timedOut,
        ...(spawnError ? { spawnError } : {})
      })
    }

    child.stdout?.on('data', append)
    child.stderr?.on('data', append)
    child.on('error', (err) => finish(null, err instanceof Error ? err.message : String(err)))
    child.on('close', (code) => finish(code))
  })
}

function tailText(text: string, maxChars = 2400): string | undefined {
  const clean = text.trim()
  if (!clean) return undefined
  return clean.length > maxChars ? clean.slice(clean.length - maxChars) : clean
}

async function runGitleaks(cwd: string, env: NodeJS.ProcessEnv, dirs?: string[], signal?: AbortSignal): Promise<LoopDeterministicCheckResult> {
  const cmdDisplay = 'gitleaks dir --redact --no-banner --exit-code 1 .'
  const bin = await resolveToolBinary('gitleaks', cwd, env, dirs)
  if (!bin) {
    return {
      tool: 'gitleaks',
      label: 'gitleaks',
      category: 'security',
      status: 'skipped',
      command: cmdDisplay,
      durationMs: 0,
      summary: '未インストール（スキップ）'
    }
  }
  const res = await runBinaryShellFree({
    binaryPath: bin,
    args: ['dir', '--redact', '--no-banner', '--exit-code', '1', '.'],
    cwd,
    env,
    timeoutMs: 45_000,
    signal
  })
  if (res.spawnError || res.timedOut) {
    return {
      tool: 'gitleaks',
      label: 'gitleaks',
      category: 'security',
      status: 'error',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: res.timedOut ? 'タイムアウト (45s)' : `起動エラー: ${res.spawnError}`,
      outputTail: tailText(res.output)
    }
  }
  if (res.exitCode === 0) {
    return {
      tool: 'gitleaks',
      label: 'gitleaks',
      category: 'security',
      status: 'passed',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: 'シークレット漏洩なし (0件)',
      issueCount: 0
    }
  }
  const match = res.output.match(/leaks found:\s*(\d+)/i)
  const count = match ? Number(match[1]) : undefined
  return {
    tool: 'gitleaks',
    label: 'gitleaks',
    category: 'security',
    status: 'failed',
    command: cmdDisplay,
    durationMs: res.durationMs,
    summary: count ? `シークレット漏洩を ${count} 件検出` : 'シークレット漏洩を検出',
    ...(count !== undefined ? { issueCount: count } : {}),
    outputTail: tailText(res.output)
  }
}

async function runOsvScanner(cwd: string, env: NodeJS.ProcessEnv, dirs?: string[], signal?: AbortSignal): Promise<LoopDeterministicCheckResult> {
  const cmdDisplay = 'osv-scanner scan source -r .'
  const bin = await resolveToolBinary('osv-scanner', cwd, env, dirs)
  if (!bin) {
    return {
      tool: 'osv',
      label: 'osv-scanner',
      category: 'security',
      status: 'skipped',
      command: cmdDisplay,
      durationMs: 0,
      summary: '未インストール（スキップ）'
    }
  }
  const res = await runBinaryShellFree({
    binaryPath: bin,
    args: ['scan', 'source', '-r', '.'],
    cwd,
    env,
    timeoutMs: 60_000,
    signal
  })
  if (res.spawnError || res.timedOut) {
    return {
      tool: 'osv',
      label: 'osv-scanner',
      category: 'security',
      status: 'error',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: res.timedOut ? 'タイムアウト (60s)' : `起動エラー: ${res.spawnError}`,
      outputTail: tailText(res.output)
    }
  }
  if (res.exitCode === 0) {
    return {
      tool: 'osv',
      label: 'osv-scanner',
      category: 'security',
      status: 'passed',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: '依存パッケージ既知脆弱性なし (0件)',
      issueCount: 0
    }
  }
  if (res.exitCode === 128 || /no package sources found/i.test(res.output)) {
    return {
      tool: 'osv',
      label: 'osv-scanner',
      category: 'security',
      status: 'skipped',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: 'スキャン対象の lockfile なし（スキップ）'
    }
  }
  if (res.exitCode !== 1) {
    return {
      tool: 'osv',
      label: 'osv-scanner',
      category: 'security',
      status: 'error',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: `スキャン実行エラー (exit ${res.exitCode ?? '?'})`,
      outputTail: tailText(res.output)
    }
  }
  const vulnMatches = res.output.match(/\b(?:GHSA|CVE|RUSTSEC|PYSEC|GO)-[A-Za-z0-9-]+\b/g)
  const uniqueVulns = vulnMatches ? new Set(vulnMatches).size : undefined
  return {
    tool: 'osv',
    label: 'osv-scanner',
    category: 'security',
    status: 'failed',
    command: cmdDisplay,
    durationMs: res.durationMs,
    summary: uniqueVulns ? `依存パッケージ脆弱性を ${uniqueVulns} 件検出` : '依存パッケージ脆弱性を検出',
    ...(uniqueVulns !== undefined ? { issueCount: uniqueVulns } : {}),
    outputTail: tailText(res.output)
  }
}

async function runSemgrep(cwd: string, env: NodeJS.ProcessEnv, dirs?: string[], signal?: AbortSignal): Promise<LoopDeterministicCheckResult> {
  const cmdDisplay = 'semgrep scan --config auto --severity ERROR --error --quiet --exclude .ferret --exclude node_modules .'
  const bin = await resolveToolBinary('semgrep', cwd, env, dirs)
  if (!bin) {
    return {
      tool: 'semgrep',
      label: 'semgrep',
      category: 'security',
      status: 'skipped',
      command: cmdDisplay,
      durationMs: 0,
      summary: '未インストール（スキップ）'
    }
  }
  const res = await runBinaryShellFree({
    binaryPath: bin,
    args: [
      'scan',
      '--config', 'auto',
      '--severity', 'ERROR',
      '--error',
      '--quiet',
      '--exclude', '.ferret',
      '--exclude', 'node_modules',
      '--exclude', 'dist',
      '--exclude', 'build',
      '.'
    ],
    cwd,
    env,
    timeoutMs: 90_000,
    signal
  })
  if (res.spawnError || res.timedOut) {
    return {
      tool: 'semgrep',
      label: 'semgrep',
      category: 'security',
      status: 'error',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: res.timedOut ? 'タイムアウト (90s)' : `起動エラー: ${res.spawnError}`,
      outputTail: tailText(res.output)
    }
  }
  if (res.exitCode === 0) {
    return {
      tool: 'semgrep',
      label: 'semgrep',
      category: 'security',
      status: 'passed',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: 'SAST ERROR 検出なし (0件)',
      issueCount: 0
    }
  }
  if (res.exitCode !== 1) {
    return {
      tool: 'semgrep',
      label: 'semgrep',
      category: 'security',
      status: 'error',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: `SAST 実行エラー (exit ${res.exitCode ?? '?'})`,
      outputTail: tailText(res.output)
    }
  }
  return {
    tool: 'semgrep',
    label: 'semgrep',
    category: 'security',
    status: 'failed',
    command: cmdDisplay,
    durationMs: res.durationMs,
    summary: '重大な静的セキュリティエラー (ERROR) を検出',
    outputTail: tailText(res.output)
  }
}

async function runTrivyMisconfig(cwd: string, env: NodeJS.ProcessEnv, dirs?: string[], signal?: AbortSignal): Promise<LoopDeterministicCheckResult> {
  const cmdDisplay = 'trivy fs --scanners misconfig --severity HIGH,CRITICAL --exit-code 1 --quiet .'
  const bin = await resolveToolBinary('trivy', cwd, env, dirs)
  if (!bin) {
    return {
      tool: 'trivy',
      label: 'trivy',
      category: 'security',
      status: 'skipped',
      command: cmdDisplay,
      durationMs: 0,
      summary: '未インストール（スキップ）'
    }
  }
  const res = await runBinaryShellFree({
    binaryPath: bin,
    args: [
      'fs',
      '--scanners', 'misconfig',
      '--severity', 'HIGH,CRITICAL',
      '--exit-code', '1',
      '--quiet',
      '--skip-dirs', '.ferret',
      '--skip-dirs', 'node_modules',
      '--skip-dirs', 'dist',
      '.'
    ],
    cwd,
    env,
    timeoutMs: 60_000,
    signal
  })
  if (res.spawnError || res.timedOut) {
    return {
      tool: 'trivy',
      label: 'trivy',
      category: 'security',
      status: 'error',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: res.timedOut ? 'タイムアウト (60s)' : `起動エラー: ${res.spawnError}`,
      outputTail: tailText(res.output)
    }
  }
  if (res.exitCode === 0) {
    return {
      tool: 'trivy',
      label: 'trivy',
      category: 'security',
      status: 'passed',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: 'IaC / 設定ミス (HIGH/CRITICAL) なし (0件)',
      issueCount: 0
    }
  }
  if (res.exitCode !== 1) {
    return {
      tool: 'trivy',
      label: 'trivy',
      category: 'security',
      status: 'error',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: `Trivy 実行エラー (exit ${res.exitCode ?? '?'})`,
      outputTail: tailText(res.output)
    }
  }
  return {
    tool: 'trivy',
    label: 'trivy',
    category: 'security',
    status: 'failed',
    command: cmdDisplay,
    durationMs: res.durationMs,
    summary: 'HIGH/CRITICAL 設定ミス (misconfig) を検出',
    outputTail: tailText(res.output)
  }
}

async function runLighthouse(
  cwd: string,
  env: NodeJS.ProcessEnv,
  dirs: string[] | undefined,
  liveUrl: string | undefined,
  config: LoopDeterministicToolsConfig,
  signal?: AbortSignal
): Promise<LoopDeterministicCheckResult> {
  const safeUrl = sanitizeLocalHealthUrl(liveUrl ?? '')
  const cmdDisplay = safeUrl
    ? `lighthouse ${safeUrl} --only-categories=performance,accessibility,best-practices,seo`
    : 'lighthouse <localhost-url>'
  const bin = await resolveToolBinary('lighthouse', cwd, env, dirs)
  if (!bin) {
    return {
      tool: 'lighthouse',
      label: 'Lighthouse',
      category: 'performance',
      status: 'skipped',
      command: cmdDisplay,
      durationMs: 0,
      summary: '未インストール（スキップ）'
    }
  }
  if (!safeUrl) {
    return {
      tool: 'lighthouse',
      label: 'Lighthouse',
      category: 'performance',
      status: 'skipped',
      command: cmdDisplay,
      durationMs: 0,
      summary: '稼働中の localhost URL 未検出（スキップ）'
    }
  }
  let tempDir = ''
  try {
    tempDir = await mkdtemp(join(tmpdir(), 'ferret-lh-'))
    const reportPath = join(tempDir, 'report.json')
    const res = await runBinaryShellFree({
      binaryPath: bin,
      args: [
        safeUrl,
        '--output=json',
        `--output-path=${reportPath}`,
        '--chrome-flags=--headless --no-sandbox --disable-gpu',
        '--only-categories=performance,accessibility,best-practices,seo',
        '--quiet'
      ],
      cwd,
      env,
      timeoutMs: 90_000,
      signal
    })
    if (res.spawnError || res.timedOut) {
      return {
        tool: 'lighthouse',
        label: 'Lighthouse',
        category: 'performance',
        status: 'error',
        command: cmdDisplay,
        durationMs: res.durationMs,
        summary: res.timedOut ? 'タイムアウト (90s)' : `起動エラー: ${res.spawnError}`,
        outputTail: tailText(res.output)
      }
    }
    let rawJson = ''
    try {
      rawJson = await readFile(reportPath, 'utf8')
    } catch {
      return {
        tool: 'lighthouse',
        label: 'Lighthouse',
        category: 'performance',
        status: 'error',
        command: cmdDisplay,
        durationMs: res.durationMs,
        summary: `レポート生成失敗 (exit ${res.exitCode ?? '?'})`,
        outputTail: tailText(res.output)
      }
    }
    const parsed = parseLighthouseReportJson(rawJson, config.lighthouseMinPerformance, config.lighthouseMinAccessibility)
    if (!parsed) {
      return {
        tool: 'lighthouse',
        label: 'Lighthouse',
        category: 'performance',
        status: 'error',
        command: cmdDisplay,
        durationMs: res.durationMs,
        summary: 'Lighthouse JSON パース失敗',
        outputTail: tailText(res.output)
      }
    }
    return {
      tool: 'lighthouse',
      label: 'Lighthouse',
      category: 'performance',
      status: parsed.ok ? 'passed' : 'failed',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: parsed.summary,
      scores: parsed.scores,
      ...(parsed.failingAudits.length ? { failingAudits: parsed.failingAudits } : {}),
      ...(!parsed.ok && parsed.failingAudits.length ? { outputTail: parsed.failingAudits.join('\n') } : {})
    }
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function runStaticLint(cwd: string, env: NodeJS.ProcessEnv, dirs?: string[], signal?: AbortSignal): Promise<LoopDeterministicCheckResult> {
  const oxlintBin = await resolveToolBinary('oxlint', cwd, env, dirs)
  if (oxlintBin) {
    const cmdDisplay = 'oxlint -D correctness .'
    const res = await runBinaryShellFree({
      binaryPath: oxlintBin,
      args: [
        '-D', 'correctness',
        '--ignore-pattern', '.ferret/**',
        '--ignore-pattern', 'node_modules/**',
        '--ignore-pattern', 'dist/**',
        '--ignore-pattern', 'build/**',
        '.'
      ],
      cwd,
      env,
      timeoutMs: 45_000,
      signal
    })
    if (res.spawnError || res.timedOut) {
      return {
        tool: 'lint',
        label: 'oxlint',
        category: 'quality',
        status: 'error',
        command: cmdDisplay,
        durationMs: res.durationMs,
        summary: res.timedOut ? 'タイムアウト (45s)' : `起動エラー: ${res.spawnError}`,
        outputTail: tailText(res.output)
      }
    }
    if (res.exitCode === 0) {
      return {
        tool: 'lint',
        label: 'oxlint',
        category: 'quality',
        status: 'passed',
        command: cmdDisplay,
        durationMs: res.durationMs,
        summary: '静的正確性リント OK (0 errors)',
        issueCount: 0
      }
    }
    const errMatch = res.output.match(/(\d+)\s+errors?/i)
    const count = errMatch ? Number(errMatch[1]) : undefined
    return {
      tool: 'lint',
      label: 'oxlint',
      category: 'quality',
      status: 'failed',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: count ? `静的正確性エラー ${count} 件` : '静的正確性エラーを検出',
      ...(count !== undefined ? { issueCount: count } : {}),
      outputTail: tailText(res.output)
    }
  }

  const biomeBin = await resolveToolBinary('biome', cwd, env, dirs)
  if (biomeBin) {
    const cmdDisplay = 'biome check --no-errors-on-unmatched .'
    const res = await runBinaryShellFree({
      binaryPath: biomeBin,
      args: ['check', '--no-errors-on-unmatched', '.'],
      cwd,
      env,
      timeoutMs: 45_000,
      signal
    })
    if (res.spawnError || res.timedOut) {
      return {
        tool: 'lint',
        label: 'biome',
        category: 'quality',
        status: 'error',
        command: cmdDisplay,
        durationMs: res.durationMs,
        summary: res.timedOut ? 'タイムアウト (45s)' : `起動エラー: ${res.spawnError}`,
        outputTail: tailText(res.output)
      }
    }
    return {
      tool: 'lint',
      label: 'biome',
      category: 'quality',
      status: res.exitCode === 0 ? 'passed' : 'failed',
      command: cmdDisplay,
      durationMs: res.durationMs,
      summary: res.exitCode === 0 ? 'Biome チェック OK' : 'Biome リントエラーを検出',
      ...(res.exitCode === 0 ? { issueCount: 0 } : { outputTail: tailText(res.output) })
    }
  }

  return {
    tool: 'lint',
    label: 'oxlint / biome',
    category: 'quality',
    status: 'skipped',
    command: 'oxlint -D correctness .',
    durationMs: 0,
    summary: '未インストール（スキップ）'
  }
}

export interface RunDeterministicSuiteInput {
  root: string
  config?: LoopDeterministicToolsConfig
  /** 稼働確認済みの localhost URL（Lighthouse 用。未稼働・未設定時はスキップ） */
  liveUrl?: string
  signal?: AbortSignal
}

/**
 * 有効化された決定論ツール群（gitleaks / osv-scanner / semgrep / trivy / lighthouse / oxlint・biome）を
 * シェルを介さず並列実行し、構造化結果配列を返す（LLM 呼出 0）。
 */
export async function runDeterministicToolSuite(input: RunDeterministicSuiteInput): Promise<LoopDeterministicCheckResult[]> {
  const cfg = input.config ?? DEFAULT_DETERMINISTIC_TOOLS
  const { env, dirs } = await buildToolEnv()
  const tasks: Array<Promise<LoopDeterministicCheckResult>> = []
  if (cfg.gitleaks) tasks.push(runGitleaks(input.root, env, dirs, input.signal))
  if (cfg.osv) tasks.push(runOsvScanner(input.root, env, dirs, input.signal))
  if (cfg.semgrep) tasks.push(runSemgrep(input.root, env, dirs, input.signal))
  if (cfg.trivy) tasks.push(runTrivyMisconfig(input.root, env, dirs, input.signal))
  if (cfg.lighthouse) tasks.push(runLighthouse(input.root, env, dirs, input.liveUrl, cfg, input.signal))
  if (cfg.lint) tasks.push(runStaticLint(input.root, env, dirs, input.signal))
  if (tasks.length === 0) return []
  return Promise.all(tasks)
}
