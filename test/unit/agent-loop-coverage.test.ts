import { describe, expect, it } from 'vitest'
import { parseImplementReport } from '@shared/agentLoop'
import {
  createEmptyScreenInventory,
  formatCoverageLine,
  formatCoveragePromptBlock,
  mergeReportedScreens,
  normalizeScreenId,
  parseReportedScreens,
  sanitizeScreenInventory,
  summarizeCoverage
} from '@shared/agentLoopCoverage'

const NOW = '2026-12-05T00:00:00.000Z'

describe('Agent Loop 全画面の確認（純粋ロジック）', () => {
  it('画面の ID は表記の揺れを吸収して同じ画面として扱う', () => {
    expect(normalizeScreenId('http://localhost:8797/console/settings/')).toBe('/console/settings')
    expect(normalizeScreenId('  /pricing/ ')).toBe('/pricing')
    expect(normalizeScreenId('/')).toBe('/')
    expect(normalizeScreenId('')).toBe('')
    expect(parseReportedScreens({ screenInventory: [{ id: '/a/' }, { route: '/A' }, { id: '' }, 'x'] }).map((s) => s.id)).toEqual(['/a'])
  })

  it('スクショが実在する画面だけを「見た」と数え、優先度で飛ばした画面は未確認として残す', () => {
    const reported = parseReportedScreens({
      screenInventory: [
        { id: '/', title: 'Home', visited: true, screenshot: 's/home.jpg' },
        { id: '/settings', visited: true, screenshot: 's/missing.jpg' },
        { id: '/admin', visited: false },
        { id: '/billing', visited: false, blockedBy: 'needs a real payment' },
        { id: '/old', removed: true }
      ]
    })
    const { inventory, unproven } = mergeReportedScreens(createEmptyScreenInventory(), reported, { runId: 'run-1', round: 1, now: NOW, provenScreenshots: new Set(['s/home.jpg']) })
    expect(unproven).toEqual(['/settings'])
    const sum = summarizeCoverage(inventory, 'run-1', { unproven })
    expect(sum).toMatchObject({ total: 4, visited: 1, blocked: 1, unvisited: ['/settings', '/admin'], unproven: ['/settings'] })
    expect(formatCoverageLine(sum)).toContain('全 4 画面のうち 1 画面')
    // 別の実行では、前の実行で見た画面も「まだ見ていない」に戻る
    expect(summarizeCoverage(inventory, 'run-2').unvisited).toEqual(['/', '/settings', '/admin'])
    // コードが変わったあとのラウンドだけで数えることもできる
    expect(summarizeCoverage(inventory, 'run-1', { sinceRound: 2 }).visited).toBe(0)
    expect(sanitizeScreenInventory(JSON.parse(JSON.stringify(inventory)))).toEqual(inventory)

    const block = formatCoveragePromptBlock(inventory, { runId: 'run-1', screensDir: '.ferret/agent-loop/run-1/round-2/screens' }).join('\n')
    expect(block).toContain('are not reasons to skip a screen')
    expect(block).toContain('`/admin`')
    expect(block).toContain('Screens already reviewed in this run')
  })

  it('構造化された報告が無い実装結果は、端末の末尾（催促文や枠線）を要約にしない', () => {
    const noisy = 'result.json" AND print the final tagged JSON block.Please wrap up this step now\n──────────\ngpt default · ~/proj\n⌃c quit'
    expect(parseImplementReport(noisy).summary).toBe('Implementation step finished.')
    expect(parseImplementReport('<ferret_fix>{"summary":"Done","filesChanged":["a.ts"]}</ferret_fix>').summary).toBe('Done')
  })
})
