import { describe, expect, it } from 'vitest'
import { BrowserErrorBuffer, redactErrorUrl, sanitizeErrorMessage } from '@shared/browserErrors'

describe('ブラウザのランタイムエラー収集（BrowserErrorBuffer）', () => {
  it('URL からクエリ・ハッシュ・資格情報を落とす', () => {
    expect(redactErrorUrl('https://user:pass@app.example.com/login?token=secret#hash')).toBe('https://app.example.com/login')
    expect(redactErrorUrl('javascript:alert(1)')).toBe('javascript://[redacted]')
  })

  it('秘密トークンらしい文字列をメッセージから伏せる', () => {
    const fakeBearer = `Bearer ${'x'.repeat(24)}`
    const fakeKey = `${'sk'}-${'1234567890abcdef1234'}`
    const out = sanitizeErrorMessage(`Failed with Authorization: ${fakeBearer} and ${fakeKey}`)
    expect(out).not.toContain('x'.repeat(24))
    expect(out).not.toContain('1234567890')
    expect(out).toContain('[redacted]')
  })

  it('プロジェクトごとに絞り込め、新しい順で返し、上限を超えると古いものから捨てる', () => {
    const buf = new BrowserErrorBuffer(3)
    buf.push({ kind: 'console-error', message: 'e1', projectId: 'p1', url: 'http://localhost:3000/?k=1' })
    buf.push({ kind: 'console-warn', message: 'w1', projectId: 'p2' })
    buf.push({ kind: 'load-failed', message: 'e2', projectId: 'p1' })
    buf.push({ kind: 'render-gone', message: 'e3', projectId: 'p1' })

    expect(buf.size()).toBe(3)
    const p1 = buf.list({ projectId: 'p1' })
    expect(p1.map((e) => e.message)).toEqual(['e3', 'e2'])

    const p2NoWarn = buf.list({ projectId: 'p2', includeWarnings: false })
    expect(p2NoWarn).toEqual([])

    buf.clear('p1')
    expect(buf.list({ projectId: 'p1' })).toEqual([])
    expect(buf.list({ projectId: 'p2' })).toHaveLength(1)
  })
})
