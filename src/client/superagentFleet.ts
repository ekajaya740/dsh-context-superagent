import { useEffect, useState } from 'react'
import { asRecord } from './services'

export const SUPERAGENT_FLEET_ROUTE = '/api/dsh-context-superagent/fleet'

export type SuperagentFleetRole = 'router' | 'worker' | 'subagent'

export interface SuperagentFleetAgent {
  id: string
  role: SuperagentFleetRole
  title?: string
  parentId?: string
  ticketId?: string
  status?: 'running' | 'idle'
}

export interface SuperagentFleetOverlay {
  routerId: string
  agents: ReadonlyMap<string, SuperagentFleetAgent>
}

export function superagentFleetOverlayOf(value: unknown): SuperagentFleetOverlay | null {
  const entries = asRecord(value)?.agents
  if (!Array.isArray(entries)) return null
  const agents = new Map<string, SuperagentFleetAgent>()
  for (const entry of entries) {
    const rec = asRecord(entry)
    if (rec === null || typeof rec.id !== 'string' || rec.id === '') continue
    const role = rec.role === 'router' || rec.role === 'worker' || rec.role === 'subagent' ? rec.role : 'subagent'
    const agent: SuperagentFleetAgent = { id: rec.id, role }
    if (typeof rec.title === 'string' && rec.title !== '') agent.title = rec.title
    if (typeof rec.parentId === 'string' && rec.parentId !== '') agent.parentId = rec.parentId
    if (typeof rec.ticketId === 'string' && rec.ticketId !== '') agent.ticketId = rec.ticketId
    if (rec.status === 'running' || rec.status === 'idle') agent.status = rec.status
    agents.set(rec.id, agent)
  }
  const router = [...agents.values()].find(agent => agent.role === 'router')
  return router === undefined ? null : { routerId: router.id, agents }
}

export function useSuperagentFleetOverlay(enabled: boolean): SuperagentFleetOverlay | null {
  const [overlay, setOverlay] = useState<SuperagentFleetOverlay | null>(null)
  useEffect(() => {
    if (!enabled) {
      setOverlay(null)
      return
    }
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async (): Promise<void> => {
      try {
        const response = await fetch(SUPERAGENT_FLEET_ROUTE, { headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error('fleet unavailable')
        const next = superagentFleetOverlayOf(await response.json())
        if (active) setOverlay(next)
      } catch {
        if (active) setOverlay(null)
      }
      if (active) timer = setTimeout(() => void load(), 5000)
    }
    void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [enabled])
  return enabled ? overlay : null
}
