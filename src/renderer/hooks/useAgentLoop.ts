import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_AGENT_LOOP_CONFIG,
  isLoopRunning,
  type AgentLoopState,
  type LoopLiveLog
} from '@shared/agentLoop'
import { subscribeIpc } from '../lib/ipcEvents'

const EMPTY_STATE: AgentLoopState = {
  projectRoot: null,
  projectId: null,
  config: DEFAULT_AGENT_LOOP_CONFIG,
  activeRunId: null,
  runs: [],
  lessons: '',
  browserErrors: [],
  projectBenchmarks: [],
  liveLog: null
}

/**
 * 開いているプロジェクトの自律マルチエージェント・ループ状態（.ferret/agent-loop/）を購読する。
 */
export function useAgentLoop(folderPath: string | null): {
  state: AgentLoopState
  liveLog: LoopLiveLog | null
  running: boolean
  awaiting: number
  reload: () => void
} {
  const [state, setState] = useState<AgentLoopState>(EMPTY_STATE)
  const [liveLog, setLiveLog] = useState<LoopLiveLog | null>(null)
  const seq = useRef(0)

  const reload = useCallback(() => {
    const at = ++seq.current
    void window.ade.invoke('agentLoop:state').then((next) => {
      if (at !== seq.current) return
      setState(next)
      setLiveLog(next.liveLog)
    }).catch(() => undefined)
  }, [])

  useEffect(() => {
    setState(EMPTY_STATE)
    setLiveLog(null)
    if (!folderPath) return
    reload()
  }, [folderPath, reload])

  useEffect(() => subscribeIpc('agentLoop:changed', (next) => {
    setState(next)
    setLiveLog(next.liveLog)
  }, 'review'), [])

  useEffect(() => subscribeIpc('agentLoop:log', (log) => {
    setLiveLog(log)
  }, 'review'), [])

  const running = state.runs.some((r) => isLoopRunning(r.status))
  const awaiting = state.runs.filter((r) => r.status === 'awaiting_approval').length

  return { state, liveLog, running, awaiting, reload }
}
