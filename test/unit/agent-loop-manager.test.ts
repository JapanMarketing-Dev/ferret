import { describe, expect, it } from 'vitest'
import {
  addManagerItems,
  applyManagerItemChecks,
  buildSubagentPrompt,
  findingsFromManagerItems,
  formatReviewerManagerBlock,
  insertAfterFirstLine,
  markManagerItemsHanded,
  parseManagerItemChecks,
  sanitizeCustomChecks,
  sanitizeManagerItems,
  sanitizeManagerMode,
  sanitizeSubagents,
  summarizeManagerItems
} from '@shared/agentLoopManager'
import { sanitizeAgentLoopConfig } from '@shared/agentLoop'

describe('統括をループの外に置くための処理', () => {
  it('統括は既定でターミナル。以前の設定に残った useMainAgentTriage: true ではメイン Agent を入れない', () => {
    expect(sanitizeManagerMode(undefined)).toBe('terminal')
    expect(sanitizeManagerMode('in-loop')).toBe('in-loop')
    expect(sanitizeAgentLoopConfig({ useMainAgentTriage: true }).useMainAgentTriage).toBe(false)
    expect(sanitizeAgentLoopConfig({ manager: 'in-loop' }).useMainAgentTriage).toBe(true)
  })

  it('監査 subagent: id と指示が要る。security と同じ id・重複・指示なしは捨て、既定は有効・blocking', () => {
    const list = sanitizeSubagents([
      { name: 'Accessibility Auditor', instructions: 'Check contrast' },
      { id: 'security', name: 'x', instructions: 'y' },
      { id: 'perf', instructions: '' },
      { id: 'perf', name: 'Perf', instructions: 'Find slow screens', blocking: false, enabled: false, agent: 'codex', model: 'm' },
      { id: 'perf', name: 'Dup', instructions: 'dup' },
      'junk'
    ])
    expect(list).toEqual([
      { id: 'accessibility-auditor', name: 'Accessibility Auditor', instructions: 'Check contrast', enabled: true, blocking: true },
      { id: 'perf', name: 'Perf', instructions: 'Find slow screens', agent: 'codex', model: 'm', enabled: false, blocking: false }
    ])
    expect(sanitizeSubagents(Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, instructions: 'x' })))).toHaveLength(8)
    expect(sanitizeSubagents(null)).toEqual([])
  })

  it('追加の確認コマンド: コマンドなし・改行入り・重複は捨てる', () => {
    expect(sanitizeCustomChecks([
      { name: 'Lint', command: 'pnpm lint' },
      { id: 'bad', command: 'a\nb' },
      { id: 'empty', command: '  ' },
      { id: 'lint', command: 'other' }
    ])).toEqual([{ id: 'lint', name: 'Lint', command: 'pnpm lint', enabled: true }])
  })

  it('統括が足した項目: 足す → 実装へ渡す指摘にする → 渡した印 → レビューの結果で done か open に戻す', () => {
    const now = '2026-12-05T00:00:00.000Z'
    let { state, added } = addManagerItems({ items: [] }, [{ title: 'Add export', detail: 'CSV', acceptanceCriteria: 'downloads' }, { title: '' }, { title: 'Fix header', severity: 'low' }], now)
    expect(added.map((i) => i.id)).toEqual(['M1', 'M2'])
    expect(state.items.every((i) => i.status === 'open' && i.addedAt === now)).toBe(true)
    // 同じ id を足しても上書きしない
    ;({ state, added } = addManagerItems(state, [{ id: 'M1', title: 'Another' }], now))
    expect(added[0]!.id).toBe('M3')

    const findings = findingsFromManagerItems(state)
    expect(findings.map((f) => f.id)).toEqual(['MGR-M1', 'MGR-M2', 'MGR-M3'])
    expect(findings[0]).toMatchObject({ severity: 'high', acceptanceCriteria: 'downloads' })
    expect(findings[1]!.severity).toBe('low')

    state = markManagerItemsHanded(state, ['MGR-M1', 'MGR-M2', 'F1'], 3)
    expect(state.items.map((i) => i.status)).toEqual(['handed', 'handed', 'open'])
    expect(state.items[0]!.handedRound).toBe(3)
    expect(findingsFromManagerItems(state).map((f) => f.id)).toEqual(['MGR-M3'])

    const checks = parseManagerItemChecks('text\n[MANAGER-ITEM M1] done: saw the CSV\n[MANAGER-ITEM M2] not-done: header still overlaps\n[MANAGER-ITEM M1] not-done: duplicate line ignored')
    expect(checks).toEqual([
      { id: 'M1', done: true, note: 'saw the CSV' },
      { id: 'M2', done: false, note: 'header still overlaps' }
    ])
    state = applyManagerItemChecks(state, checks)
    expect(state.items.map((i) => i.status)).toEqual(['done', 'open', 'open'])
    expect(findingsFromManagerItems(state)[0]!.detail).toContain('header still overlaps')
    expect(summarizeManagerItems(state)).toEqual({ open: 2, handed: 0, done: 1, total: 3 })
  })

  it('項目の読み込み: 壊れた形は空、状態と重要度は決まった値だけ、done の項目はレビュー結果で戻さない', () => {
    expect(sanitizeManagerItems('junk')).toEqual({ items: [] })
    const state = sanitizeManagerItems({ items: [{ id: 'A', title: 'x', status: 'weird', severity: 'weird' }, { id: 'A', title: 'dup id' }, { id: 'D', title: 'y', status: 'done' }] })
    expect(state.items.map((i) => [i.id, i.status, i.severity])).toEqual([['A', 'open', 'high'], ['M2', 'open', 'high'], ['D', 'done', 'high']])
    expect(applyManagerItemChecks(state, [{ id: 'D', done: false, note: '' }]).items[2]!.status).toBe('done')
  })

  it('レビューへの段落: 項目も価値要件も無ければ空。あれば依頼文の1行目の直後に入る', () => {
    expect(formatReviewerManagerBlock({ items: { items: [] } })).toBe('')
    const block = formatReviewerManagerBlock({
      items: sanitizeManagerItems([{ id: 'M1', title: 'Add export', status: 'handed' }, { id: 'M2', title: 'Old', status: 'done' }]),
      valueRequirements: [{ id: 'V1', text: 'Shows revenue', status: 'pending' }]
    })
    expect(block).toContain('M1 [handed] Add export')
    expect(block).not.toContain('M2')
    expect(block).toContain('"valueChecks"')
    expect(block).toContain('V1 [pending] Shows revenue')
    expect(insertAfterFirstLine('first\nsecond', block).startsWith(`first\n\n${block}\n\nsecond`)).toBe(true)
    expect(insertAfterFirstLine('first\nsecond', '')).toBe('first\nsecond')
  })

  it('監査 subagent への依頼文: 指示と出力の形を含み、コードを直させない', () => {
    const prompt = buildSubagentPrompt({
      subagent: { id: 'a11y', name: 'Accessibility Auditor', instructions: 'Check contrast.', enabled: true, blocking: true },
      projectName: 'Shop', goal: 'Sell', round: 2, maxRounds: 5, resultFile: 'r.json'
    })
    expect(prompt).toContain('**Accessibility Auditor**')
    expect(prompt).toContain('Check contrast.')
    expect(prompt).toContain('Do NOT edit product code')
    expect(prompt).toContain('<ferret_verdict>')
    expect(prompt).toContain('"id": "A11Y1"')
    expect(prompt).toContain('r.json')
  })
})
