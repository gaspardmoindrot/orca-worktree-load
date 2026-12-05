// Everything the plugin does to the machine goes through here: running a command, reading a
// file and sending a signal. Tests replace it with `useSystem`, since their process lists are fake and a real signal
// would hit a real PID.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, readlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export type System = {
  /** process.platform: 'darwin' reads with lsof, top and sysctl; Linux reads /proc. */
  platform: NodeJS.Platform
  /** Runs a binary with arguments (no shell). With `allowFail`, output is kept even on exit ≠ 0. */
  run(bin: string, args: string[], opts?: { timeout?: number; allowFail?: boolean }): Promise<string>
  signal(pid: number, sig: 'SIGTERM' | 'SIGKILL'): boolean
  sleep(ms: number): Promise<void>
  /** Linux only: a /proc file, and the target of a /proc link (a process's cwd). */
  readFile(path: string): Promise<string>
  readlink(path: string): Promise<string>
}

const real: System = {
  platform: process.platform,
  run: (bin, args, opts = {}) =>
    new Promise((resolve, reject) =>
      execFile(bin, args, { timeout: opts.timeout ?? 15_000, maxBuffer: 64 * 2 ** 20 }, (error, stdout, stderr) =>
        error && !(opts.allowFail && stdout) ? reject(new Error(String(stderr || error.message).trim())) : resolve(stdout)
      )
    ),
  signal: (pid, sig) => {
    try {
      process.kill(pid, sig)
      return true
    } catch {
      return false
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  readFile: (path) => readFile(path, 'utf8'),
  readlink: (path) => readlink(path)
}

export const MAC = process.platform === 'darwin'

// The worker's PATH may be minimal: use absolute paths.
const first = (paths: string[], fallback: string) => paths.find((p) => existsSync(p)) ?? fallback

// The worker runs as Orca's own binary in Node mode, so its CLI sits next to process.execPath. On
// Linux the CLI is `orca-ide`: `orca` there is the screen reader.
const ORCA_CLI = MAC
  ? ['/usr/local/bin/orca', '/opt/homebrew/bin/orca', join(dirname(process.execPath), '../Resources/bin/orca'), '/Applications/Orca.app/Contents/Resources/bin/orca']
  : [join(dirname(process.execPath), 'resources/bin/orca-ide'), '/opt/Orca/resources/bin/orca-ide', '/usr/bin/orca-ide', '/usr/local/bin/orca-ide']

export const BIN = {
  ps: first(['/bin/ps', '/usr/bin/ps'], 'ps'),
  top: '/usr/bin/top',
  lsof: '/usr/sbin/lsof',
  sysctl: '/usr/sbin/sysctl',
  orca: first(ORCA_CLI, MAC ? 'orca' : 'orca-ide'),
  docker: first(['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/usr/bin/docker', join(homedir(), '.docker/bin/docker')], '')
}

export const PS_ARGS = ['-Ao', 'pid=,ppid=,time=,rss=,command=']

const REAL_BIN = { ...BIN }

export let system: System = real

/** Tests only: replace part of the system, and binaries a CI machine may lack (docker); call
 *  with no argument to restore both. */
export function useSystem(fake?: Partial<System>, bins: Partial<typeof BIN> = {}): void {
  system = fake ? { ...real, ...fake } : real
  Object.assign(BIN, REAL_BIN, fake ? bins : {})
}
