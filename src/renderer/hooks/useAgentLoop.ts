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
  liveLog: null,
  liveLogs: []
}

/**
 * 開いているプロジェクトの自律マルチエージェント・ループ状態（.ferret/agent-loop/）を購読する。
 */
export function useAgentLoop(folderPath: string | null): {
  state: AgentLoopState
  liveLog: LoopLiveLog | null
  liveLogs: LoopLiveLog[]
  running: boolean
  awaiting: number
  reload: () => void
} {
  const [state, setState] = useState<AgentLoopState>(EMPTY_STATE)
  const [liveLogs, setLiveLogs] = useState<LoopLiveLog[]>([])
  const seq = useRef(0)

  const reload = useCallback(() => {
    const at = ++seq.current
    void window.ade.invoke('agentLoop:state').then((next) => {
      if (at !== seq.current) return
      setState(next)
      setLiveLogs(next.liveLogs ?? (next.liveLog ? [next.liveLog] : []))
    }).catch(() => undefined)
  }, [])

  useEffect(() => {
    setState(EMPTY_STATE)
    setLiveLogs([])
    if (!folderPath) return
    reload()
  }, [folderPath, reload])

  useEffect(() => subscribeIpc('agentLoop:changed', (next) => {
    setState(next)
    setLiveLogs(next.liveLogs ?? (next.liveLog ? [next.liveLog] : []))
  }, 'review'), [])

  useEffect(() => subscribeIpc('agentLoop:logs', (logs) => {
    setLiveLogs(logs)
  }, 'review'), [])

  useEffect(() => subscribeIpc('agentLoop:log', (log) => {
    setLiveLogs((prev) => (prev.length > 1 ? prev : log ? [log] : []))
  }, 'review'), [])

  const running = state.runs.some((r) => isLoopRunning(r.status))
  const awaiting = state.runs.filter((r) => r.status === 'awaiting_approval').length

  return { state, liveLog: liveLogs[0] ?? null, liveLogs, running, awaiting, reload }
}
