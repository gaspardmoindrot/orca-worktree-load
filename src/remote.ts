// Worktrees on other hosts: the Orca servers paired with this Orca (`orca environment list`),
// including ones it runs over SSH. The worker runs here and cannot see their processes, so it asks
// each server with Orca's CLI: `orca diagnostics memory --environment <id>` returns that server's
// own sample of every worktree's terminals (the process trees of its shells, agents, MCP servers
// and dev servers), `orca worktree list` names the idle ones, and Stop is
// `orca terminal stop --worktree id:<id> --environment <id>` on that server.
import type { Machine } from './model'
import { BIN, system } from './system'

/** A workspace row as `workspace.list` gives it, with the host that runs it. */
export type HostedWorkspace = { id: string; name: string; hostId: string | null }

export type RemoteTerminal = { cpu: number; memory: number }

export type RemoteWorktree = {
  /** `remote:<environment id>:<worktree id>`: the panel's row key and what Stop takes. */
  key: string
  worktreeId: string
  /** The paired server that runs it, as `orca environment list` gives its id. */
  envId: string
  name: string
  repo: string | null
  cpu: number
  memory: number
  terminals: RemoteTerminal[]
}

export type RemoteHost = {
  /** Orca's host id: `runtime:<environment id>` or `ssh:<target>`. */
  id: string
  name: string
  /** Why it has no numbers: unreachable, too old, or a direct SSH host. Null when it answered. */
  error: string | null
  machine: Machine | null
  worktrees: RemoteWorktree[]
  /** Its workspaces that run nothing. */
  idle: string[]
  at: number
}

export const isLocalHost = (hostId: string | null | undefined) => !hostId || hostId === 'local'

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 200)

type Json = Record<string, unknown>
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const str = (v: unknown) => (typeof v === 'string' ? v : '')
const list = (v: unknown): Json[] => (Array.isArray(v) ? v.filter((x): x is Json => !!x && typeof x === 'object') : [])

/** The CLI's `--json` envelope: `{ result }`, or `{ error }`. */
export function cliResult(out: string): Json {
  const parsed = JSON.parse(out) as Json
  const result = parsed.result
  if (!result || typeof result !== 'object') throw new Error(str((parsed.error as Json | undefined)?.message) || 'no result')
  return result as Json
}

/** `diagnostics.memory`'s snapshot, read defensively: an older or newer server may differ. */
export function parseRemoteSnapshot(envId: string, result: Json): { machine: Machine; worktrees: RemoteWorktree[] } {
  const host = (result.host ?? {}) as Json
  const worktrees = list(result.worktrees).map((w) => ({
    key: `remote:${envId}:${str(w.worktreeId)}`,
    worktreeId: str(w.worktreeId),
    envId,
    name: str(w.worktreeName) || str(w.worktreeId),
    repo: str(w.repoName) || null,
    cpu: num(w.cpu),
    memory: num(w.memory),
    terminals: list(w.sessions).map((s) => ({ cpu: num(s.cpu), memory: num(s.memory) }))
  }))
  return {
    machine: {
      memoryTotal: num(host.totalMemory),
      memoryUsed: num(host.usedMemory) || null,
      pressure: num(host.memoryUsagePercent) >= 95 ? 'critical' : num(host.memoryUsagePercent) >= 85 ? 'warning' : 'normal',
      cores: num(host.cpuCoreCount) || 1
    },
    worktrees: worktrees.filter((w) => w.worktreeId)
  }
}

/** A server reports terminals, not what runs in them: a few idle shells weigh a few MB, so a
 *  worktree counts as running past that, or while it uses CPU. */
const IDLE_SHELLS_BYTES = 32 * 2 ** 20
export const isRunningRemote = (w: RemoteWorktree): boolean => w.terminals.length > 0 && (w.memory > IDLE_SHELLS_BYTES || w.cpu >= 1)

/** Servers read at once: each read starts Orca's CLI here and a process sweep on that server. */
const READ_CONCURRENCY = 3
const FIRST_WAIT_MS = 3000
// A real timer, unref'd: it must neither keep the worker alive nor be skipped by a test's fake sleep.
const delay = (ms: number) => new Promise<void>((resolve) => (setTimeout(resolve, ms) as { unref?: () => void }).unref?.())

async function eachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const lane = async () => {
    while (next < items.length) await run(items[next++])
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

export class RemoteHosts {
  private hosts = new Map<string, RemoteHost>()
  private environments: { id: string; name: string }[] = []
  /** Per environment: its worktrees as `orca worktree list` gives them, for the idle ones. */
  private listed = new Map<string, { id: string; name: string }[]>()
  private at = { environments: 0, listed: new Map<string, number>() }
  private running: Promise<void> | null = null
  /** Bumped by Stop: a read that started before it must not bring the stopped rows back. */
  private generation = 0

  /**
   * Reads every paired Orca server, at most once every `seconds`. Why not `workspace.list`: it
   * lists the workspaces of this Orca's own runtime, and a paired server's live on that server.
   * `workspaces` still brings direct SSH hosts, which have no server to ask.
   */
  async refresh(workspaces: readonly HostedWorkspace[], seconds: number, now: number): Promise<RemoteHost[]> {
    if (seconds <= 0) {
      this.hosts.clear()
      return []
    }
    if (now - this.at.environments > 60_000) {
      this.at.environments = now
      this.environments = await system
        .run(BIN.orca, ['environment', 'list', '--json'], { timeout: 10_000 })
        .then((out) => list(cliResult(out).environments).map((e) => ({ id: str(e.id), name: str(e.name) || str(e.id) })).filter((e) => e.id))
        .catch(() => this.environments)
    }
    const ssh = new Map<string, HostedWorkspace[]>()
    for (const w of workspaces) if (w.hostId?.startsWith('ssh:')) ssh.set(w.hostId, [...(ssh.get(w.hostId) ?? []), w])
    const ids = new Set([...this.environments.map((e) => `runtime:${e.id}`), ...ssh.keys()])
    for (const id of this.hosts.keys()) if (!ids.has(id)) this.hosts.delete(id)
    for (const [id, rows] of ssh) this.hosts.set(id, this.unmeasured(id, rows, now))

    const due = this.environments.filter((e) => now - (this.hosts.get(`runtime:${e.id}`)?.at ?? 0) >= seconds * 1000)
    if (due.length && !this.running) {
      const first = due.some((e) => !this.hosts.has(`runtime:${e.id}`))
      this.running = this.read(due, now).finally(() => (this.running = null))
      // The first time, wait for the answer; later, never hold the local sample up.
      // A server that does not answer must not hold the first paint for its whole timeout.
      if (first) await Promise.race([this.running, delay(FIRST_WAIT_MS)])
    }
    return [...this.hosts.values()].sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Stops the terminals of these remote worktrees, each on its own server. */
  async stop(keys: readonly string[]): Promise<{ terminals: number; failed: string[] }> {
    const known = new Map([...this.hosts.values()].flatMap((h) => h.worktrees.map((w) => [w.key, w] as const)))
    let terminals = 0
    const failed: string[] = []
    for (const key of keys) {
      const w = known.get(key)
      if (!w) continue
      await system
        .run(BIN.orca, ['terminal', 'stop', '--worktree', `id:${w.worktreeId}`, '--environment', w.envId, '--json'], { timeout: 30_000 })
        .then((out) => (terminals += num(cliResult(out).stopped)))
        .catch((error) => failed.push(`${w.name}: ${message(error)}`))
    }
    this.generation++
    for (const h of this.hosts.values()) if (h.worktrees.some((w) => keys.includes(w.key))) h.at = 0
    return { terminals, failed }
  }

  owns(key: string): boolean {
    return key.startsWith('remote:')
  }

  private unmeasured(id: string, workspaces: HostedWorkspace[], now: number): RemoteHost {
    return {
      id,
      name: id.replace(/^ssh:/, ''),
      error: 'Direct SSH hosts cannot be measured. Run an Orca server on that host to see its worktrees.',
      machine: null,
      worktrees: [],
      idle: workspaces.map((w) => w.name).sort(),
      at: now
    }
  }

  private async read(environments: { id: string; name: string }[], now: number): Promise<void> {
    const generation = this.generation
    await eachLimited(environments, READ_CONCURRENCY, async ({ id: envId, name }) => {
        const id = `runtime:${envId}`
        const run = (args: string[], timeout: number) => system.run(BIN.orca, [...args, '--environment', envId, '--json'], { timeout })
        try {
          const listing =
            now - (this.at.listed.get(envId) ?? 0) > 60_000
              ? run(['worktree', 'list'], 20_000)
                  .then((out) => {
                    this.at.listed.set(envId, now)
                    this.listed.set(envId, list(cliResult(out).worktrees).map((w) => ({ id: str(w.id), name: str(w.displayName) || str(w.id) })))
                  })
                  .catch(() => undefined)
              : Promise.resolve()
          const [out] = await Promise.all([run(['diagnostics', 'memory'], 20_000), listing])
          const { machine, worktrees } = parseRemoteSnapshot(envId, cliResult(out))
          if (generation !== this.generation) return
          const running = worktrees.filter(isRunningRemote)
          const runningIds = new Set(running.map((w) => w.worktreeId))
          this.hosts.set(id, {
            id,
            name,
            error: null,
            machine,
            worktrees: running,
            idle: (this.listed.get(envId) ?? []).filter((w) => !runningIds.has(w.id)).map((w) => w.name).sort(),
            at: now
          })
        } catch (error) {
          const last = this.hosts.get(id)
          this.hosts.set(id, { id, name, machine: last?.machine ?? null, worktrees: last?.worktrees ?? [], idle: last?.idle ?? [], error: `Not reachable: ${message(error)}`, at: now })
        }
    })
  }
}
