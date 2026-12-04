import type { WebContents } from 'electron'
import { BrowserErrorBuffer, type BrowserErrorEntry } from '@shared/browserErrors'

/**
 * 内蔵ブラウザの WebContents からランタイムエラー（コンソールの error / warning・読み込み失敗・レンダラ終了）を
 * 自動収集して保持する。エージェントループが毎ラウンドのレビューと修正の材料として読む。
 */
export class BrowserErrorCollector {
  private readonly buffer = new BrowserErrorBuffer()
  private readonly listeners = new Set<() => void>()
  private readonly attached = new WeakSet<WebContents>()

  attach(wc: WebContents, projectIdOf: () => string | null): void {
    if (this.attached.has(wc)) return
    this.attached.add(wc)

    wc.on('console-message', (details) => {
      if (details.level !== 'error' && details.level !== 'warning') return
      const url = !wc.isDestroyed() ? wc.getURL() : undefined
      const entry = this.buffer.push({
        kind: details.level === 'error' ? 'console-error' : 'console-warn',
        message: details.message,
        url,
        source: details.sourceId || undefined,
        line: details.lineNumber || undefined,
        projectId: projectIdOf()
      })
      if (entry) this.emit()
    })

    wc.on('did-fail-load', (_event, code, desc, url, isMainFrame) => {
      // -3 は ERR_ABORTED（遷移キャンセル。通常操作で頻発するため拾わない）
      if (code === -3 || !isMainFrame) return
      const entry = this.buffer.push({
        kind: 'load-failed',
        message: `Page load failed (${code}): ${desc}`,
        url,
        projectId: projectIdOf()
      })
      if (entry) this.emit()
    })

    wc.on('render-process-gone', (_event, details) => {
      if (details.reason === 'clean-exit' || details.reason === 'killed') return
      const url = !wc.isDestroyed() ? wc.getURL() : undefined
      const entry = this.buffer.push({
        kind: 'render-gone',
        message: `Renderer process exited unexpectedly (${details.reason})`,
        url,
        projectId: projectIdOf()
      })
      if (entry) this.emit()
    })
  }

  /** テスト・手動追加用 */
  record(entry: Omit<BrowserErrorEntry, 'id' | 'at'>): BrowserErrorEntry | null {
    const pushed = this.buffer.push(entry)
    if (pushed) this.emit()
    return pushed
  }

  list(options: { projectId?: string | null; limit?: number; includeWarnings?: boolean } = {}): BrowserErrorEntry[] {
    return this.buffer.list(options)
  }

  clear(projectId?: string | null): void {
    this.buffer.clear(projectId)
    this.emit()
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try { listener() } catch { /* 個別購読者の失敗で他を止めない */ }
    }
  }
}
