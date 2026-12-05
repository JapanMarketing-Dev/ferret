import { describe, expect, it } from 'vitest'
import { sanitizeAgentLoopConfig } from '@shared/agentLoop'
import { applyQuestionDefaults, createEmptyAcceptanceState, mergeAuthoredAcceptance, recordAcceptanceResults, selectAcceptanceWork } from '@shared/agentLoopAcceptance'
import { renderAgentLoopSkill } from '@shared/agentLoopSkill'
import { DEFAULT_LOOP_GUARDRAILS, applyPromptGuardrails, describeGuardrailOverrides, sanitizeLoopGuardrails } from '@shared/agentLoopGuardrails'

describe('Agent Loop ガードレール（実行中に変えられる設定）', () => {
  it('省いた項目は既定のまま、範囲外の値は丸め、短すぎる削除指定は捨てる', () => {
    expect(sanitizeLoopGuardrails(undefined)).toEqual(DEFAULT_LOOP_GUARDRAILS)
    expect(sanitizeAgentLoopConfig({}).guardrails).toEqual(DEFAULT_LOOP_GUARDRAILS)
    const g = sanitizeLoopGuardrails({
      coverageRevisits: 99,
      gateRetries: -4,
      acceptanceTestsPerRound: 2.6,
      fullScreenCoverage: 'yes',
      repairBeforeRollback: false,
      promptRemove: ['short', 'long enough to match a line', 7],
      promptReplace: [{ find: 'tiny', with: 'x' }, { find: 'a phrase to rewrite', with: 'the new phrase' }]
    })
    expect(g).toMatchObject({ coverageRevisits: 3, gateRetries: 0, acceptanceTestsPerRound: 3, fullScreenCoverage: true, repairBeforeRollback: false })
    expect(g.promptRemove).toEqual(['long enough to match a line'])
    expect(g.promptReplace).toEqual([{ find: 'a phrase to rewrite', with: 'the new phrase' }])
    expect(describeGuardrailOverrides(g)).toEqual(expect.arrayContaining(['coverageRevisits: 1 → 3', 'gateRetries: 1 → 0', 'repairBeforeRollback: true → false', 'promptRemove: 1 件']))
    expect(describeGuardrailOverrides(DEFAULT_LOOP_GUARDRAILS)).toEqual([])
  })

  it('依頼文に、指示の差し込み・行の削除・文言の置き換えを当てる。結果を返す形式の部分は壊さない', () => {
    const prompt = [
      '# Title',
      '- do not re-inspect screens already verified',
      '- Keep this line and rewrite a phrase to rewrite here',
      '<ferret_verdict>',
      '{ "verdict": "ok", "note": "do not re-inspect screens already verified" }',
      '</ferret_verdict>',
      'tail line'
    ].join('\n')
    expect(applyPromptGuardrails(prompt, 'reviewer', DEFAULT_LOOP_GUARDRAILS)).toBe(prompt)
    const g = sanitizeLoopGuardrails({
      instructionsAll: 'ALL: stay small',
      instructionsReviewer: 'REVIEWER: open every screen',
      instructionsImplementer: 'IMPLEMENTER: one finding at a time',
      promptRemove: ['do not re-inspect screens'],
      promptReplace: [{ find: 'a phrase to rewrite', with: 'the new phrase' }]
    })
    const out = applyPromptGuardrails(prompt, 'reviewer', g)
    const lines = out.split('\n')
    expect(lines[0]).toBe('# Title')
    expect(out).toContain('Live operator guardrails')
    expect(out).toContain('ALL: stay small')
    expect(out).toContain('REVIEWER: open every screen')
    expect(out).not.toContain('IMPLEMENTER:')
    expect(out).not.toContain('- do not re-inspect screens already verified')
    expect(out).toContain('rewrite the new phrase here')
    // 出力形式の中は、同じ文字列を含んでいても残す
    expect(out).toContain('{ "verdict": "ok", "note": "do not re-inspect screens already verified" }')
    expect(out).toContain('tail line')
    expect(applyPromptGuardrails(prompt, 'implementer', g)).toContain('IMPLEMENTER: one finding at a time')
  })

  it('受け入れテストの試行上限と、確認事項を待つラウンド数を変えられる', () => {
    const authored = { tests: [{ id: 'AT-1', title: 't', file: 'tests/a.test.ts', command: 'npx vitest run tests/a.test.ts' }], questions: [{ id: 'Q1', question: 'Which?', options: ['A', 'B'], recommended: 0, blocks: [] }], retire: [] }
    let state = mergeAuthoredAcceptance(createEmptyAcceptanceState(), authored, { round: 1, now: 'now' })
    state = recordAcceptanceResults(state, [{ id: 'AT-1', ok: false }], { countAttempt: true, now: 'now', maxAttempts: 1 })
    expect(state.tests[0]!.status).toBe('disputed')
    const fresh = mergeAuthoredAcceptance(createEmptyAcceptanceState(), authored, { round: 1, now: 'now' })
    expect(selectAcceptanceWork({ ...fresh, tests: fresh.tests.map((t) => ({ ...t, attempts: 4 })) }, 6)).toHaveLength(1)
    expect(applyQuestionDefaults(fresh, 3, 'now', 5).defaulted).toEqual([])
    expect(applyQuestionDefaults(fresh, 1, 'now', 0).defaulted).toEqual(['Q1'])
  })

  it('skill に、実行中のループを見て変える手順とガードレールの全項目が書かれている', () => {
    const skill = renderAgentLoopSkill('0.0.0')
    expect(skill).toContain('Watching a Running Loop and Steering It Live')
    for (const key of Object.keys(DEFAULT_LOOP_GUARDRAILS)) expect(skill).toContain(`"${key}"`)
    expect(skill).toContain('<role>-prompt.md')
  })
})
