// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { act, createElement as h } from 'react'
import { afterEach, describe, test, vi } from 'vitest'
import { agentForestOf } from '../../src/client/agentTree'
import { superagentFleetOverlayOf, useSuperagentFleetOverlay, type SuperagentFleetOverlay } from '../../src/client/superagentFleet'
import { mount, until } from './helpers/kit'

describe('superagentFleetOverlayOf', () => {
  test('parses router, workers, and subagents and drops malformed entries', () => {
    assert.equal(superagentFleetOverlayOf(null), null)
    assert.equal(superagentFleetOverlayOf({ agents: 'no' }), null)
    assert.equal(superagentFleetOverlayOf({ agents: [{ id: '' }, null, { id: 'only-worker', role: 'worker' }] }), null)
    const overlay = superagentFleetOverlayOf({
      agents: [
        null,
        { id: '' },
        { id: 'main', role: 'router', status: 'running' },
        { id: 'worker-1', role: 'worker', title: 'Fix bug', ticketId: 't1', parentId: 'main', status: 'idle', extra: true },
        { id: 'kid', role: 'weird', title: '', parentId: '', ticketId: '', status: 'paused' },
      ],
    })
    assert.ok(overlay !== null)
    assert.equal(overlay.routerId, 'main')
    assert.deepEqual(overlay.agents.get('main'), { id: 'main', role: 'router', status: 'running' })
    assert.deepEqual(overlay.agents.get('worker-1'), { id: 'worker-1', role: 'worker', title: 'Fix bug', parentId: 'main', ticketId: 't1', status: 'idle' })
    assert.deepEqual(overlay.agents.get('kid'), { id: 'kid', role: 'subagent' })
  })
})

describe('useSuperagentFleetOverlay', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function Probe({ enabled, box }: { enabled: boolean; box: { current: SuperagentFleetOverlay | null } }): null {
    box.current = useSuperagentFleetOverlay(enabled)
    return null
  }

  test('stays inert while disabled', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const box: { current: SuperagentFleetOverlay | null } = { current: null }
    const mounted = await mount(h(Probe, { enabled: false, box }))
    assert.equal(box.current, null)
    assert.equal(fetchMock.mock.calls.length, 0)
    await mounted.unmount()
  })

  test('polls again on the interval and stops on unmount', async () => {
    vi.useFakeTimers()
    try {
      const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ agents: [{ id: 'main', role: 'router' }] }) }))
      vi.stubGlobal('fetch', fetchMock)
      const box: { current: SuperagentFleetOverlay | null } = { current: null }
      const mounted = await mount(h(Probe, { enabled: true, box }))
      await act(async () => {
        await Promise.resolve()
      })
      assert.equal(fetchMock.mock.calls.length, 1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5000)
      })
      assert.equal(fetchMock.mock.calls.length, 2)
      await mounted.unmount()
      await vi.advanceTimersByTimeAsync(5000)
      assert.equal(fetchMock.mock.calls.length, 2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('loads the Superagent fleet and returns null on route failure', async () => {
    vi.stubGlobal('fetch', vi.fn())
    const fetchMock = vi.mocked(globalThis.fetch)
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        agents: [
          { id: 'main', role: 'router' },
          { id: 'worker-1', role: 'worker', title: 'Task' },
        ],
      }),
    } as Response)
    const box: { current: SuperagentFleetOverlay | null } = { current: null }
    const ok = await mount(h(Probe, { enabled: true, box }))
    await until(() => box.current !== null, 'overlay loaded')
    assert.equal(box.current?.routerId, 'main')
    assert.equal(fetchMock.mock.calls[0]?.[0], '/api/dsh-context-superagent/fleet')
    await ok.unmount()
    fetchMock.mockRejectedValueOnce(new Error('offline'))
    const failed = await mount(h(Probe, { enabled: true, box }))
    await until(() => box.current === null, 'overlay cleared after failure')
    await failed.unmount()
  })
})

describe('Superagent overlay in the Fleet forest', () => {
  test('attaches workers and subagents below the main Session only while viewing it', () => {
    const snapshot = {
      byId: {
        main: { displayTitle: 'Main', running: true, updatedAt: 1 },
        'worker-1': { running: true, updatedAt: 2, projectionValues: { keep: true } },
        kid: { parentId: 'worker-1', origin: 'subagent', running: false, updatedAt: 3 },
      },
    }
    const overlay: SuperagentFleetOverlay = {
      routerId: 'main',
      agents: new Map([
        ['main', { id: 'main', role: 'router' }],
        ['worker-1', { id: 'worker-1', role: 'worker', ticketId: 't1' }],
        ['worker-2', { id: 'worker-2', role: 'worker', status: 'running' }],
        ['kid', { id: 'kid', role: 'subagent' }],
      ]),
    }
    const forest = agentForestOf(snapshot, 'main', undefined, undefined, overlay)
    assert.deepEqual(
      forest?.nodes.map(node => [node.id, node.parentId, node.label, node.depth]),
      [
        ['main', undefined, 'Main', 0],
        ['worker-1', 'main', 't1', 1],
        ['kid', 'worker-1', 'kid', 2],
        ['worker-2', 'main', 'worker-2', 1],
      ],
    )
    assert.equal(agentForestOf(snapshot, 'worker-1', undefined, undefined, overlay)?.nodes[0]?.id, 'worker-1')
    assert.equal(forest?.nodes.find(node => node.id === 'kid')?.identity?.mode, 'continuable')
    assert.deepEqual(
      agentForestOf(snapshot, 'main', undefined, undefined, { routerId: 'other', agents: overlay.agents })?.nodes.map(node => node.id),
      ['main'],
    )
  })

  test('preserves an existing subagent mode while adding the remote label', () => {
    const snapshot = {
      byId: {
        main: { displayTitle: 'Main', running: true, updatedAt: 1 },
        child: { parentId: 'main', origin: 'subagent', running: false, updatedAt: 2, projectionValues: { subagent: { mode: 'one-shot', label: 'Local' } } },
      },
    }
    const overlay: SuperagentFleetOverlay = {
      routerId: 'main',
      agents: new Map([
        ['main', { id: 'main', role: 'router' }],
        ['child', { id: 'child', role: 'subagent', title: 'Remote', parentId: 'main' }],
      ]),
    }
    const forest = agentForestOf(snapshot, 'main', undefined, undefined, overlay)
    const child = forest?.nodes.find(node => node.id === 'child')
    assert.equal(child?.identity?.mode, 'one-shot')
    assert.equal(child?.identity?.label, 'Remote')
  })

  test('attaches a remote subagent under its remote parent and adds missing parents in order', () => {
    const snapshot = { byId: { main: { displayTitle: 'Main', running: true, updatedAt: 1 } } }
    const overlay: SuperagentFleetOverlay = {
      routerId: 'main',
      agents: new Map([
        ['main', { id: 'main', role: 'router' }],
        ['worker-1', { id: 'worker-1', role: 'worker', title: 'Ticket A', parentId: 'main', status: 'running' }],
        ['child-1', { id: 'child-1', role: 'subagent', title: 'Review', parentId: 'worker-1', status: 'idle' }],
        ['grandchild', { id: 'grandchild', role: 'subagent', parentId: 'child-1' }],
      ]),
    }
    const forest = agentForestOf(snapshot, 'main', undefined, undefined, overlay)
    assert.deepEqual(
      forest?.nodes.map(node => [node.id, node.parentId, node.label, node.depth, node.running]),
      [
        ['main', undefined, 'Main', 0, true],
        ['worker-1', 'main', 'Ticket A', 1, true],
        ['child-1', 'worker-1', 'Review', 2, false],
        ['grandchild', 'child-1', 'grandchild', 3, false],
      ],
    )
  })
})
