import type { AiVendor } from './aiProviders'

/**
 * Ferret 全体で共有する E2E（https://e2e.com/ 等）・決定論的テスト用の AI / 実行設定。
 *
 * - サブスク CLI 連携（Claude Code ACP / Codex ACP / ChatGPT / Copilot）を既定で選べ、API キー不要で動作。
 * - API キー方式（OpenAI / Anthropic / Google / OpenRouter / Vercel AI Gateway / OpenAI互換）を選んだ場合も、
 *   キー本体は settings.json に書かず OS の暗号化領域（SttKeyStore）で全プロジェクト共通管理する。
 * - 決定論プレゲートでは `.e2e/cache/` + `--strict-cache` により LLM 呼出 0・高速で回帰検証する。
 */

export type E2EProviderId =
  | 'claude-code'
  | 'codex'
  | 'chatgpt'
  | 'copilot'
  | 'vercel'
  | 'openrouter'
  | 'openai'
  | 'anthropic'
  | 'google'
  | 'openai-compatible'

export const E2E_PROVIDER_IDS: readonly E2EProviderId[] = [
  'claude-code',
  'codex',
  'chatgpt',
  'copilot',
  'vercel',
  'openrouter',
  'openai',
  'anthropic',
  'google',
  'openai-compatible'
]

export interface E2ETestingPreferences {
  provider: E2EProviderId
  /** モデル名の上書き（空なら各プロバイダの既定モデル） */
  model?: string
  /** openai-compatible 選択時の Base URL（既定 http://127.0.0.1:11434/v1） */
  baseUrl?: string
  /** 開始時・途中再開時に未導入リポジトリへ e2e 決定論テストを自動準備する（既定 true） */
  autoBootstrap?: boolean
  /** 決定論プレゲートで --strict-cache（LLM 呼出 0）を強制する（既定 true） */
  strictCacheInGate?: boolean
}

export const DEFAULT_E2E_TESTING_PREFERENCES: E2ETestingPreferences = {
  provider: 'claude-code',
  autoBootstrap: true,
  strictCacheInGate: true
}

export interface E2EProviderMeta {
  id: E2EProviderId
  label: string
  subscription: boolean
  vendor: AiVendor | null
  envVar?: string
  defaultModel: string
  dependencies: Record<string, string>
}

export const E2E_PROVIDERS: Readonly<Record<E2EProviderId, E2EProviderMeta>> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code Subscription (ACP)',
    subscription: true,
    vendor: null,
    defaultModel: '',
    dependencies: { '@e2e-dev/acp': '^0.1.5', '@agentclientprotocol/claude-agent-acp': '^0.1.0' }
  },
  codex: {
    id: 'codex',
    label: 'Codex Subscription (ACP)',
    subscription: true,
    vendor: null,
    defaultModel: '',
    dependencies: { '@e2e-dev/acp': '^0.1.5', '@agentclientprotocol/codex-acp': '^0.1.0' }
  },
  chatgpt: {
    id: 'chatgpt',
    label: 'ChatGPT Plus/Pro Subscription (OAuth)',
    subscription: true,
    vendor: null,
    defaultModel: 'gpt-5-codex',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8', '@ai-sdk/openai': '^4.0.0' }
  },
  copilot: {
    id: 'copilot',
    label: 'GitHub Copilot Subscription (OAuth)',
    subscription: true,
    vendor: null,
    defaultModel: 'claude-sonnet-4.5',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8', '@ai-sdk/openai': '^4.0.0', '@ai-sdk/openai-compatible': '^3.0.0' }
  },
  vercel: {
    id: 'vercel',
    label: 'Vercel AI Gateway (API Key)',
    subscription: false,
    vendor: 'vercel-gateway',
    envVar: 'AI_GATEWAY_API_KEY',
    defaultModel: 'openai/gpt-4.1-mini',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8' }
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter (API Key)',
    subscription: false,
    vendor: 'openrouter',
    envVar: 'OPENROUTER_API_KEY',
    defaultModel: 'openai/gpt-4.1-mini',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8', '@openrouter/ai-sdk-provider': '^3.0.0' }
  },
  openai: {
    id: 'openai',
    label: 'OpenAI (API Key)',
    subscription: false,
    vendor: 'openai',
    envVar: 'OPENAI_API_KEY',
    defaultModel: 'gpt-4.1-mini',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8', '@ai-sdk/openai': '^4.0.0' }
  },
  anthropic: {
    id: 'anthropic',
    label: 'Anthropic (API Key)',
    subscription: false,
    vendor: 'anthropic',
    envVar: 'ANTHROPIC_API_KEY',
    defaultModel: 'claude-sonnet-4-6',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8', '@ai-sdk/anthropic': '^4.0.0' }
  },
  google: {
    id: 'google',
    label: 'Google Gemini (API Key)',
    subscription: false,
    vendor: 'google',
    envVar: 'GOOGLE_GENERATIVE_AI_API_KEY',
    defaultModel: 'gemini-2.5-flash',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8', '@ai-sdk/google': '^4.0.0' }
  },
  'openai-compatible': {
    id: 'openai-compatible',
    label: 'Local / Ollama / OpenAI-Compatible',
    subscription: false,
    vendor: 'llm-compatible',
    envVar: 'E2E_OPENAI_COMPATIBLE_API_KEY',
    defaultModel: 'qwen2.5-coder:7b',
    dependencies: { 'ai': '^7.0.0', 'zod': '^4.1.8', '@ai-sdk/openai-compatible': '^3.0.0' }
  }
}

export function isE2EProviderId(value: unknown): value is E2EProviderId {
  return typeof value === 'string' && (E2E_PROVIDER_IDS as readonly string[]).includes(value)
}

const SAFE_E2E_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/

export function sanitizeE2ETestingPreferences(raw: unknown): E2ETestingPreferences | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Partial<Record<keyof E2ETestingPreferences, unknown>>
  const provider: E2EProviderId = isE2EProviderId(r.provider) ? r.provider : DEFAULT_E2E_TESTING_PREFERENCES.provider
  const model = typeof r.model === 'string' && SAFE_E2E_MODEL.test(r.model.trim()) ? r.model.trim() : undefined
  let baseUrl: string | undefined
  if (typeof r.baseUrl === 'string' && r.baseUrl.trim()) {
    try {
      const u = new URL(r.baseUrl.trim())
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        u.username = ''
        u.password = ''
        baseUrl = u.toString().replace(/\/$/, '')
      }
    } catch {
      // ignore invalid URL
    }
  }
  const autoBootstrap = typeof r.autoBootstrap === 'boolean' ? r.autoBootstrap : undefined
  const strictCacheInGate = typeof r.strictCacheInGate === 'boolean' ? r.strictCacheInGate : undefined

  if (
    provider === DEFAULT_E2E_TESTING_PREFERENCES.provider
    && !model
    && !baseUrl
    && autoBootstrap === undefined
    && strictCacheInGate === undefined
  ) {
    return undefined
  }
  return {
    provider,
    ...(model ? { model } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(autoBootstrap !== undefined ? { autoBootstrap } : {}),
    ...(strictCacheInGate !== undefined ? { strictCacheInGate } : {})
  }
}

export function resolveEffectiveE2EPreferences(prefs?: E2ETestingPreferences): Required<Pick<E2ETestingPreferences, 'provider' | 'autoBootstrap' | 'strictCacheInGate'>> & {
  model: string
  baseUrl: string
} {
  const provider = prefs?.provider ?? DEFAULT_E2E_TESTING_PREFERENCES.provider
  const meta = E2E_PROVIDERS[provider]
  return {
    provider,
    model: prefs?.model?.trim() || meta.defaultModel,
    baseUrl: prefs?.baseUrl?.trim() || 'http://127.0.0.1:11434/v1',
    autoBootstrap: prefs?.autoBootstrap ?? true,
    strictCacheInGate: prefs?.strictCacheInGate ?? true
  }
}

/** 全プロジェクトのターミナル・Agent Loop に渡す非機密の E2E 設定環境変数（API キーは含めない） */
export function e2eTerminalEnv(prefs?: E2ETestingPreferences): Record<string, string> {
  const resolved = resolveEffectiveE2EPreferences(prefs)
  const out: Record<string, string> = {
    FERRET_E2E_PROVIDER: resolved.provider,
    FERRET_E2E_STRICT_CACHE: resolved.strictCacheInGate ? '1' : '0',
    E2E_TELEMETRY_DISABLED: '1'
  }
  if (resolved.model) out.FERRET_E2E_MODEL = resolved.model
  if (resolved.provider === 'openai-compatible' && resolved.baseUrl) {
    out.FERRET_E2E_BASE_URL = resolved.baseUrl
  }
  return out
}

/**
 * Ferret の全体設定に基づいて、各リポジトリへ配置する `e2e.config.ts` を生成する。
 * 環境変数 `FERRET_E2E_MODEL` / `APP_URL` での動的差し替えにも対応し、`npx e2e run --strict-cache` では LLM 呼出 0 で動作する。
 */
export function renderE2EConfigTs(prefs?: E2ETestingPreferences, defaultAppUrl = 'http://127.0.0.1:3000'): string {
  const resolved = resolveEffectiveE2EPreferences(prefs)
  const safeUrl = defaultAppUrl.replace(/'/g, '')
  const modelLiteral = JSON.stringify(resolved.model || undefined)

  let importLine = "import { claudeCode } from '@e2e-dev/acp'"
  let agentEntry = resolved.model
    ? `{ executor: claudeCode({ model: process.env.FERRET_E2E_MODEL || ${modelLiteral} }) }`
    : `{ executor: claudeCode(process.env.FERRET_E2E_MODEL ? { model: process.env.FERRET_E2E_MODEL } : undefined) }`

  switch (resolved.provider) {
    case 'codex':
      importLine = "import { codex } from '@e2e-dev/acp'"
      agentEntry = resolved.model
        ? `{ executor: codex({ model: process.env.FERRET_E2E_MODEL || ${modelLiteral} }) }`
        : `{ executor: codex(process.env.FERRET_E2E_MODEL ? { model: process.env.FERRET_E2E_MODEL } : undefined) }`
      break
    case 'chatgpt':
      importLine = "import { chatgpt } from 'e2e/oauth/chatgpt'"
      agentEntry = `{ model: chatgpt(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'gpt-5-codex')}) }`
      break
    case 'copilot':
      importLine = "import { copilot } from 'e2e/oauth/copilot'"
      agentEntry = `{ model: copilot(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'claude-sonnet-4.5')}) }`
      break
    case 'vercel':
      importLine = "import { gateway } from 'ai'"
      agentEntry = `{ model: gateway(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'openai/gpt-4.1-mini')}) }`
      break
    case 'openrouter':
      importLine = "import { openrouter } from '@openrouter/ai-sdk-provider'"
      agentEntry = `{ model: openrouter(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'openai/gpt-4.1-mini')}) }`
      break
    case 'openai':
      importLine = "import { openai } from '@ai-sdk/openai'"
      agentEntry = `{ model: openai(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'gpt-4.1-mini')}) }`
      break
    case 'anthropic':
      importLine = "import { anthropic } from '@ai-sdk/anthropic'"
      agentEntry = `{ model: anthropic(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'claude-sonnet-4-6')}) }`
      break
    case 'google':
      importLine = "import { google } from '@ai-sdk/google'"
      agentEntry = `{ model: google(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'gemini-2.5-flash')}) }`
      break
    case 'openai-compatible':
      importLine = "import { createOpenAICompatible } from '@ai-sdk/openai-compatible'"
      agentEntry = `{
      model: createOpenAICompatible({
        name: 'openai-compatible',
        baseURL: process.env.FERRET_E2E_BASE_URL || ${JSON.stringify(resolved.baseUrl)},
        apiKey: process.env.E2E_OPENAI_COMPATIBLE_API_KEY
      }).chatModel(process.env.FERRET_E2E_MODEL || ${JSON.stringify(resolved.model || 'qwen2.5-coder:7b')})
    }`
      break
    case 'claude-code':
    default:
      break
  }

  return [
    "import { defineConfig } from 'e2e'",
    "import { web } from '@e2e-dev/web'",
    importLine,
    '',
    '// Managed by Ferret global E2E & deterministic test settings.',
    '// Replay deterministically with 0 LLM calls via: npx e2e run --strict-cache',
    'export default defineConfig({',
    '  workers: 1,',
    '  retries: 0,',
    '  agents: {',
    `    default: ${agentEntry}`,
    '  },',
    '  targets: [',
    '    {',
    '      engine: web(),',
    '      app: {',
    `        url: process.env.APP_URL ?? '${safeUrl}'`,
    '      }',
    '    }',
    '  ]',
    '})',
    ''
  ].join('\n')
}
