/**
 * 内蔵ブラウザのランタイムエラーの記録（コンソールのエラー・読み込み失敗・クラッシュ）。
 * エージェントループがレビュー・修正の材料として自動で集める。Electron に依存しない純粋な型と整形。
 */

export type BrowserErrorKind = 'console-error' | 'console-warn' | 'load-failed' | 'render-gone'

export interface BrowserErrorEntry {
  id: string
  at: string
  kind: BrowserErrorKind
  message: string
  url?: string
  source?: string
  line?: number
  projectId?: string | null
}

/** 保持する最大件数（メモリを守りつつ直近のエラーを残す） */
export const MAX_BROWSER_ERRORS = 200
/** 1件のメッセージの上限（文字数） */
export const MAX_BROWSER_ERROR_CHARS = 800

/** URL からクエリ・ハッシュ・資格情報を落とす（秘密トークンをログやプロンプトに漏らさない） */
export function redactErrorUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') {
      return `${u.protocol}//[redacted]`
    }
    u.username = ''
    u.password = ''
    u.search = ''
    u.hash = ''
    return u.toString().slice(0, 300)
  } catch {
    return trimmed.replace(/[?#].*$/, '').slice(0, 300)
  }
}

/** 秘密らしいトークンを伏せ、改行をそろえて長さを制限する */
export function sanitizeErrorMessage(raw: string): string {
  const cleaned = String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    // Bearer / API key らしい並びを伏せる
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, '[redacted]')
    .trim()
  return cleaned.length > MAX_BROWSER_ERROR_CHARS ? `${cleaned.slice(0, MAX_BROWSER_ERROR_CHARS - 1)}…` : cleaned
}

/** ブラウザエラーのリングバッファ（純粋な状態管理。main の BrowserErrorCollector と単体テストで使う） */
export class BrowserErrorBuffer {
  private entries: BrowserErrorEntry[] = []
  private seq = 0

  constructor(private readonly maxEntries: number = MAX_BROWSER_ERRORS) {}

  push(input: Omit<BrowserErrorEntry, 'id' | 'at'> & { at?: string }): BrowserErrorEntry | null {
    const message = sanitizeErrorMessage(input.message)
    if (!message) return null
    const url = redactErrorUrl(input.url)
    const source = redactErrorUrl(input.source)
    const entry: BrowserErrorEntry = {
      id: `err-${++this.seq}`,
      at: input.at ?? new Date().toISOString(),
      kind: input.kind,
      message,
      ...(url ? { url } : {}),
      ...(source ? { source } : {}),
      ...(typeof input.line === 'number' && Number.isFinite(input.line) && input.line > 0 ? { line: Math.round(input.line) } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {})
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    return entry
  }

  /** 新しい順で返す。projectId を渡すとそのプロジェクト（または共通 null）だけ */
  list(options: { projectId?: string | null; limit?: number; includeWarnings?: boolean } = {}): BrowserErrorEntry[] {
    const { projectId, limit = 50, includeWarnings = true } = options
    const filtered = this.entries.filter((e) => {
      if (!includeWarnings && e.kind === 'console-warn') return false
      if (projectId !== undefined && projectId !== null && e.projectId !== undefined && e.projectId !== null && e.projectId !== projectId) {
        return false
      }
      return true
    })
    return filtered.slice(-Math.max(1, limit)).reverse()
  }

  clear(projectId?: string | null): void {
    if (projectId === undefined || projectId === null) {
      this.entries = []
      return
    }
    this.entries = this.entries.filter((e) => e.projectId !== projectId)
  }

  size(): number {
    return this.entries.length
  }
}
