import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { promisify } from 'node:util'
import {
  AGENT_MODEL_CATALOG,
  modelsForAgent,
  sanitizeModelName,
  type LoopModelOption
} from '@shared/agentLoop'
import { agentConfigDir } from '@shared/agentSkill'
import { defaultLaunchConfig } from '@shared/agentCatalog'
import { tokenizeStartupCommand } from '@shared/agentLaunch'
import type { AgentPreferences } from '@shared/types'
import { searchDirs } from '../agentDetection'
import { resolveTrustedExecutable, windowsSearchPathEnv } from '../agentExecutable'
import { resolveSpawn } from '../platform/windowsSpawn'

const execFileAsync = promisify(execFile)

/** 検出結果のキャッシュ有効時間（5 分） */
const MODEL_CACHE_TTL_MS = 5 * 60 * 1000
const AGY_MODELS_TIMEOUT_MS = 6000

/** `agy models` の TSV 出力（`<id>\t<label>`）をモデル一覧へパースする */
export function parseAgyModelsOutput(stdout: string): LoopModelOption[] {
  const out: LoopModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    // 端末スピナー等の ANSI 制御文字を除去
    const line = rawLine.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').trim()
    if (!line) continue
    const tabParts = line.split('\t')
    let rawId = ''
    let label = ''
    if (tabParts.length >= 2) {
      rawId = tabParts[0]!.trim()
      label = tabParts.slice(1).join(' ').trim()
    } else {
      const m = /^([A-Za-z0-9][A-Za-z0-9._:/-]+)\s{2,}(.+)$/.exec(line)
      if (!m) continue
      rawId = m[1]!.trim()
      label = m[2]!.trim()
    }
    const id = sanitizeModelName(rawId)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: label || id })
  }
  return out
}

/** Codex の `models_cache.json` と `config.toml` から利用可能なモデル・バージョンを読む */
export function parseCodexModelsCache(cacheJsonText: string | null, configTomlText?: string | null): LoopModelOption[] {
  const out: LoopModelOption[] = []
  const seen = new Set<string>()
  const push = (idRaw: string, label?: string) => {
    const id = sanitizeModelName(idRaw)
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push({ id, label: label?.trim() || id })
  }

  // config.toml の model / review_model（例: gpt-daybreak-blue-latest, gpt-6-astra）を先頭に
  const configured = new Set<string>()
  if (configTomlText) {
    for (const key of ['model', 'review_model']) {
      const m = new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm').exec(configTomlText)
      const id = sanitizeModelName(m?.[1] ?? '')
      if (id) configured.add(id)
    }
  }

  const parsedMap = new Map<string, { slug: string; displayName: string; visible: boolean }>()
  if (cacheJsonText) {
    try {
      const parsed = JSON.parse(cacheJsonText) as {
        models?: Array<{ slug?: unknown; display_name?: unknown; visibility?: unknown }>
      }
      if (Array.isArray(parsed?.models)) {
        for (const item of parsed.models) {
          const slug = sanitizeModelName(item?.slug)
          if (!slug) continue
          const displayName = typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim() : slug
          const visible = item.visibility !== 'hide'
          parsedMap.set(slug, { slug, displayName, visible })
        }
      }
    } catch { /* 壊れたキャッシュは無視してフォールバックを使う */ }
  }

  // 1. Daybreak Blue（既定）と config.toml 設定モデルを優先的に先頭へ
  if (parsedMap.has('gpt-daybreak-blue-latest')) {
    const item = parsedMap.get('gpt-daybreak-blue-latest')!
    push(item.slug, item.displayName)
  }
  for (const id of configured) {
    const hit = parsedMap.get(id)
    push(id, hit?.displayName ?? id)
  }
  // 2. models_cache.json の一覧表示対象モデルをすべて追加
  for (const item of parsedMap.values()) {
    if (item.visible) push(item.slug, item.displayName)
  }
  return out
}

/** Claude Code の `settings.json` からエイリアスの実バージョン（claude-fable-5-2 等）を読む */
export function parseClaudeSettingsModels(settingsJsonText: string | null): LoopModelOption[] {
  const out: LoopModelOption[] = []
  const seen = new Set<string>()
  const push = (opt: LoopModelOption) => {
    const id = sanitizeModelName(opt.id)
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push({ id, label: opt.label || id, ...(opt.version ? { version: opt.version } : {}) })
  }

  if (settingsJsonText) {
    try {
      const parsed = JSON.parse(settingsJsonText) as {
        model?: unknown
        env?: Record<string, unknown>
      }
      const env = parsed?.env && typeof parsed.env === 'object' ? parsed.env : {}
      const aliasMap: Array<{ alias: string; label: string; envKey: string }> = [
        { alias: 'fable', label: 'Claude Fable', envKey: 'ANTHROPIC_DEFAULT_FABLE_MODEL' },
        { alias: 'opus', label: 'Claude Opus', envKey: 'ANTHROPIC_DEFAULT_OPUS_MODEL' },
        { alias: 'sonnet', label: 'Claude Sonnet', envKey: 'ANTHROPIC_DEFAULT_SONNET_MODEL' },
        { alias: 'haiku', label: 'Claude Haiku', envKey: 'ANTHROPIC_DEFAULT_HAIKU_MODEL' }
      ]
      for (const entry of aliasMap) {
        const version = sanitizeModelName(env[entry.envKey])
        push({ id: entry.alias, label: entry.label, ...(version ? { version } : {}) })
        if (version && version !== entry.alias) {
          push({ id: version, label: `${entry.label} (${version})` })
        }
      }
      const defaultModel = sanitizeModelName(parsed?.model)
      if (defaultModel) push({ id: defaultModel, label: defaultModel })
    } catch { /* 設定が壊れていても既知カタログにフォールバック */ }
  }
  return out
}

async function readTextIfSmall(path: string, maxBytes = 512 * 1024): Promise<string | null> {
  try {
    const text = await readFile(path, 'utf8')
    return text.length <= maxBytes ? text : text.slice(0, maxBytes)
  } catch {
    return null
  }
}

async function detectAgyModels(prefs: AgentPreferences, env: NodeJS.ProcessEnv): Promise<LoopModelOption[]> {
  try {
    const rawCommand = prefs.launch.antigravity?.command?.trim() || defaultLaunchConfig('antigravity').command
    const parsed = tokenizeStartupCommand(rawCommand, process.platform === 'win32' ? 'literal' : 'escape')
    if (!parsed.ok || parsed.tokens.length === 0) return []
    const head = parsed.tokens[0]!
    const dirs = process.platform === 'win32' ? undefined : await searchDirs().catch(() => undefined)
    const searchEnv: NodeJS.ProcessEnv = {
      ...env,
      ...windowsSearchPathEnv(),
      ...(dirs?.length ? { PATH: dirs.join(delimiter) } : {})
    }
    const trusted = await resolveTrustedExecutable(head, { env: searchEnv, cwd: homedir(), dirs })
    if (!trusted.ok) return []
    const resolved = resolveSpawn(trusted.path, ['models'], searchEnv)
    const { stdout } = await execFileAsync(resolved.file, resolved.args, {
      env: resolved.env,
      timeout: AGY_MODELS_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      windowsHide: true
    })
    return parseAgyModelsOutput(stdout)
  } catch {
    return []
  }
}

let cachedModels: { at: number; data: Record<string, LoopModelOption[]> } | null = null
let inflight: Promise<Record<string, LoopModelOption[]>> | null = null

/**
 * 各 Agent の利用可能なモデル・バージョン一覧を収集して返す（5 分キャッシュ）。
 * - antigravity: `agy models`
 * - codex: `$CODEX_HOME/models_cache.json` + `config.toml`
 * - claude: `$CLAUDE_CONFIG_DIR/settings.json`
 * - その他: AGENT_MODEL_CATALOG
 */
export async function discoverAgentModels(
  prefs: AgentPreferences,
  options?: { refresh?: boolean; env?: NodeJS.ProcessEnv; home?: string }
): Promise<Record<string, LoopModelOption[]>> {
  const refresh = !!options?.refresh
  if (!refresh && cachedModels && Date.now() - cachedModels.at < MODEL_CACHE_TTL_MS) {
    return cachedModels.data
  }
  if (!refresh && inflight) return inflight

  const run = (async () => {
    const env = options?.env ?? process.env
    const home = options?.home ?? homedir()
    const codexDir = agentConfigDir('codex', env, home, join)
    const claudeDir = agentConfigDir('claude', env, home, join)

    const [agyDetected, codexCache, codexConfig, claudeSettings] = await Promise.all([
      detectAgyModels(prefs, env),
      readTextIfSmall(join(codexDir, 'models_cache.json')),
      readTextIfSmall(join(codexDir, 'config.toml'), 64 * 1024),
      readTextIfSmall(join(claudeDir, 'settings.json'), 128 * 1024)
    ])

    const discovered: Record<string, LoopModelOption[]> = {
      antigravity: agyDetected,
      codex: parseCodexModelsCache(codexCache, codexConfig),
      claude: parseClaudeSettingsModels(claudeSettings)
    }

    const merged: Record<string, LoopModelOption[]> = {}
    const agentIds = new Set([...Object.keys(AGENT_MODEL_CATALOG), ...Object.keys(discovered)])
    for (const id of agentIds) {
      merged[id] = modelsForAgent(id, discovered)
    }
    return merged
  })()

  if (!options?.env && !options?.home) {
    inflight = run
      .then((data) => {
        cachedModels = { at: Date.now(), data }
        return data
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }
  return run
}
