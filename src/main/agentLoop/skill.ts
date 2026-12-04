import { lstat, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AGENT_SKILL_AGENTS, agentConfigDir } from '@shared/agentSkill'
import { AGENT_LOOP_SKILL_NAME, isAgentLoopSkill, renderAgentLoopSkill } from '@shared/agentLoopSkill'
import { DESIGN_SYSTEM_SKILL_NAME, isDesignSystemSkill } from '@shared/designSystemSkill'
import { VALUE_USECASE_SKILL_NAME, isValueUseCaseSkill } from '@shared/valueUseCaseSkill'
import { VISUAL_REVIEW_SKILL_NAME, isVisualReviewSkill } from '@shared/visualReviewSkill'

/**
 * skill 置き場の候補一覧（Claude Code・Codex に加え、Antigravity / 共通 ~/.agents/skills があればそこにも同期する）。
 */
async function skillRootDirs(home: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const roots: string[] = []
  const seen = new Set<string>()
  const addIfExists = async (dir: string) => {
    if (seen.has(dir)) return
    const exists = await lstat(dir).then((st) => st.isDirectory(), () => false)
    if (exists) {
      seen.add(dir)
      roots.push(dir)
    }
  }
  for (const agent of AGENT_SKILL_AGENTS) {
    await addIfExists(agentConfigDir(agent, env, home, join))
  }
  await addIfExists(join(home, '.agents'))
  return roots
}

/**
 * skill「ferret-agent-loop」を使っている Agent（Claude Code・Codex・~/.agents）へ入れて今の版に合わせる。
 * 同じ名前で Ferret の印が無いユーザー自作の skill やシンボリックリンクは触らない。
 */
export async function syncAgentLoopSkill(
  version: string,
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const { writeSkill } = await import('../agentSkill')
  const text = renderAgentLoopSkill(version)
  const roots = await skillRootDirs(home, env)
  let written = 0

  for (const root of roots) {
    const dir = join(root, 'skills', AGENT_LOOP_SKILL_NAME)
    const path = join(dir, 'SKILL.md')
    if (await lstat(dir).then((st) => st.isSymbolicLink(), () => false)) continue
    if (await lstat(path).then((st) => st.isSymbolicLink(), () => false)) continue
    const current = await readFile(path, 'utf8').catch(() => null)
    if (current !== null && !isAgentLoopSkill(current)) continue
    if (current === text) continue
    await writeSkill(path, text)
    written++
  }
  return written
}

const OBSOLETE_SKILLS: ReadonlyArray<{ name: string; isOurs: (text: string) => boolean }> = [
  { name: VISUAL_REVIEW_SKILL_NAME, isOurs: isVisualReviewSkill },
  { name: VALUE_USECASE_SKILL_NAME, isOurs: isValueUseCaseSkill },
  { name: DESIGN_SYSTEM_SKILL_NAME, isOurs: isDesignSystemSkill }
]

/**
 * 廃止したブロッキング系 skill（ferret-visual-review / ferret-value-usecases / ferret-design-system）のうち、
 * Ferret 自身が生成したもの（印あり）だけを安全に削除し、Agent が無駄に止まらないようにする。
 * ユーザーが自作した同名 skill やシンボリックリンクは絶対に触らない。
 */
export async function cleanupObsoleteSkills(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env
): Promise<number> {
  const roots = await skillRootDirs(home, env)
  let removed = 0

  for (const root of roots) {
    for (const skill of OBSOLETE_SKILLS) {
      const dir = join(root, 'skills', skill.name)
      const path = join(dir, 'SKILL.md')
      if (await lstat(dir).then((st) => st.isSymbolicLink(), () => false)) continue
      if (await lstat(path).then((st) => st.isSymbolicLink(), () => false)) continue
      const current = await readFile(path, 'utf8').catch(() => null)
      if (current === null || !skill.isOurs(current)) continue
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      removed++
    }
  }
  return removed
}
