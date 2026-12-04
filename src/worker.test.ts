// Runs src/worker.ts over a mock host, with every system call replaced: commands return canned
// output and signals are recorded, never sent.
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from './worker'
import { useSystem } from './system'
import { DOCKER_PS, DOCKER_STATS, LSOF, LINUX_PS, MEMINFO, PRESSURE, PS, REMOTE_MEMORY, TOP } from './fixtures'

test('samples, updates the status bar, answers the panel and stops a worktree', async () => {
  const ran: string[] = []
  const signals: string[] = []
  useSystem({
    run: async (bin, args) => {
      const name = bin.split('/').pop()!
      ran.push(`${name} ${args[0]}`)
      if (name === 'ps') return PS
      if (name === 'top') return TOP
      if (name === 'lsof') return LSOF
      if (name === 'sysctl') return '2\n'
      if (name === 'docker') return args[0] === 'ps' ? DOCKER_PS : args[0] === 'stats' ? DOCKER_STATS : ''
      throw new Error(`unexpected ${bin}`)
    },
    platform: 'darwin',
    signal: (pid, sig) => (signals.push(`${sig} ${pid}`), true),
    sleep: async () => undefined
  }, { docker: '/usr/local/bin/docker' })
  main.testing.fast = true
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'settings:own'],
    settings: { intervalSeconds: 300 },
    results: {
      'workspace.open': { opened: true },
      'workspace.list': { workspaces: [{ id: 'ws-api', kind: 'worktree', name: 'api', project: 'demo', path: '/w/api', branch: 'feat/api', hostId: null }], truncated: false }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const s = await worker.request('load.get')
    assert.ok(s.worktrees.some((w) => w.key === '/w/api' && w.orca), 'the Orca worktree is there')
    assert.equal(s.machine.pressure, 'warning')
    assert.match(String((worker.host.callsOf('statusBar.update').at(-1) as { text: string }).text), / in \d+ worktrees?$/)
    assert.equal(worker.host.callsOf('notifications.show').length, 0, 'no notification, even under memory pressure')

    assert.deepEqual(await worker.request('load.open', { path: '/w/api' }), { opened: true })
    assert.deepEqual(worker.host.callsOf('workspace.open').at(-1), { workspaceId: 'ws-api' })

    assert.deepEqual(await worker.request('load.stop', { keys: ['@other'] }), { processes: 0, containers: 0, terminals: 0, failed: [] }, 'only worktree keys are accepted')
    const result = await worker.request('load.stop', { keys: ['/w/api'] })
    assert.equal(result.processes, 3, 'claude, its MCP server and vite')
    assert.deepEqual(signals.filter((x) => x.startsWith('SIGTERM')).sort(), ['SIGTERM 201', 'SIGTERM 202', 'SIGTERM 203'])
    assert.ok(ran.includes('docker stop'))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    useSystem()
    main.testing.fast = false
  }
})

test('on Linux reads /proc, and shows and stops the worktrees of a paired Orca server', async () => {
  const ran: string[] = []
  const signals: string[] = []
  const cwds: Record<number, string> = { 700: '/home/me/api', 701: '/home/me/api', 702: '/' }
  useSystem({
    platform: 'linux',
    run: async (bin, args) => {
      const name = bin.split('/').pop()!
      ran.push(`${name} ${args.join(' ')}`)
      if (name === 'ps') return LINUX_PS
      if (name === 'orca-ide' && args[0] === 'environment') return JSON.stringify({ result: { environments: [{ id: 'env-1', name: 'build-box' }] } })
      if (name === 'orca-ide' && args[0] === 'diagnostics') return JSON.stringify({ result: REMOTE_MEMORY })
      if (name === 'orca-ide' && args[0] === 'worktree') return JSON.stringify({ result: { worktrees: [{ id: 'wt-web', displayName: 'web' }, { id: 'wt-docs', displayName: 'docs' }] } })
      if (name === 'orca-ide' && args[0] === 'terminal') return JSON.stringify({ result: { stopped: 2 } })
      throw new Error(`unexpected ${bin} ${args.join(' ')}`)
    },
    readlink: async (path) => {
      const cwd = cwds[Number(path.split('/')[2])]
      if (!cwd) throw new Error('EACCES')
      return cwd
    },
    readFile: async (path) => (path === '/proc/meminfo' ? MEMINFO : PRESSURE),
    signal: (pid, sig) => (signals.push(`${sig} ${pid}`), true),
    sleep: async () => undefined
  }, { docker: '', orca: '/opt/Orca/resources/bin/orca-ide' })
  main.testing.fast = true
  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'settings:own'],
    settings: { intervalSeconds: 300 },
    results: {
      'workspace.list': {
        workspaces: [
          { id: 'ws-api', kind: 'worktree', name: 'api', project: 'demo', path: '/home/me/api', branch: 'main', hostId: 'local' },
          { id: 'wt-ssh', kind: 'worktree', name: 'lab', project: 'lab', path: '/srv/lab', branch: 'main', hostId: 'ssh:lab-box' }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const s = await worker.request('load.get')
    assert.deepEqual(s.machine, { memoryTotal: 16 * 2 ** 30, memoryUsed: 6 * 2 ** 30, pressure: 'warning', cores: s.machine.cores })
    const api = s.worktrees.find((w) => w.key === '/home/me/api')
    assert.equal(api?.agents.Claude, 1, 'the local agent, found by /proc/<pid>/cwd')
    assert.ok(!s.worktrees.some((w) => w.key === '/srv/lab'), 'an SSH path is never a local row')
    assert.equal(s.orcaApp.processes, 2, 'Orca on Linux: orca-ide and its renderer')

    const remote = s.hosts?.find((h) => h.id === 'runtime:env-1')
    assert.equal(remote?.name, 'build-box')
    assert.equal(remote?.error, null)
    assert.deepEqual(remote?.worktrees.map((w) => [w.key, w.memory, w.terminals.length]), [['remote:env-1:wt-web', 900 * 2 ** 20, 2]])
    assert.deepEqual(remote?.idle, ['docs'])
    assert.match(String(s.hosts?.find((h) => h.id === 'ssh:lab-box')?.error), /Direct SSH/)

    const result = await worker.request('load.stop', { keys: ['remote:env-1:wt-web', 'remote:env-1:unknown'] })
    assert.equal(result.terminals, 2)
    assert.deepEqual(ran.filter((r) => r.includes('terminal stop')), ['orca-ide terminal stop --worktree id:wt-web --environment env-1 --json'], 'only a worktree the host reported')
    assert.deepEqual(signals, [], 'nothing local is signalled for a remote stop')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    useSystem()
    main.testing.fast = false
  }
})
