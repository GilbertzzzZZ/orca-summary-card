import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import path from 'node:path'
import type { Readable } from 'node:stream'

export const DEFAULT_MAX_CONCURRENCY = 3
export const DEFAULT_COMMAND_TIMEOUT_MS = 5_000
export const DEFAULT_MAX_BUFFER_BYTES = 2 * 1024 * 1024
export const DEFAULT_FALLBACK_DIRS: readonly string[] = [
  '/opt/homebrew/bin',
  '/usr/local/bin'
]

const FORCE_KILL_GRACE_MS = 250

export const READ_ONLY_GIT_ENV_OVERRIDES = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1',
  GIT_TERMINAL_PROMPT: '0',
  GIT_SSH_COMMAND: 'false',
  GIT_ALLOW_PROTOCOL: ''
} as const

export const READ_ONLY_GIT_PREFIX_ARGS: readonly string[] = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gc.auto=0'
]

/** Appends `--environment <envId>` to Orca CLI arguments when targeting a paired remote server. */
export function withEnvironmentArgs(
  args: readonly string[],
  environmentId?: string | null
): string[] {
  const trimmed = typeof environmentId === 'string' ? environmentId.trim() : ''
  if (!trimmed) {
    return [...args]
  }
  return [...args, '--environment', trimmed]
}

export type CliErrorCode = 'timeout' | 'aborted' | 'enoent' | 'exec_failed'

export interface CliErrorDetails {
  readonly command: string
  readonly args: readonly string[]
  readonly exitCode?: number | null
  readonly signal?: NodeJS.Signals | null
  readonly stdout?: string
  readonly stderr?: string
  readonly durationMs?: number
  readonly cause?: unknown
}

export class CliError extends Error {
  readonly code: CliErrorCode
  readonly command: string
  readonly args: readonly string[]
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number

  constructor(code: CliErrorCode, message: string, details: CliErrorDetails) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'CliError'
    this.code = code
    this.command = details.command
    this.args = details.args
    this.exitCode = details.exitCode ?? null
    this.signal = details.signal ?? null
    this.stdout = details.stdout ?? ''
    this.stderr = details.stderr ?? ''
    this.durationMs = details.durationMs ?? 0
  }
}

export type SubprocessPriority = 'high' | 'normal'

export interface RunCommandOptions {
  readonly cwd?: string
  readonly timeoutMs?: number
  readonly maxBufferBytes?: number
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly fallbackDirs?: readonly string[]
  readonly priority?: SubprocessPriority
}

export interface RunCommandResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
  readonly durationMs: number
  readonly commandUsed: string
}

export interface CliRunnerOptions {
  readonly pool?: SubprocessPool
  readonly maxConcurrency?: number
  readonly timeoutMs?: number
  readonly maxBufferBytes?: number
  readonly fallbackDirs?: readonly string[]
}

export interface CliRunner {
  readonly pool: SubprocessPool
  runCommand(
    command: string,
    args?: readonly string[],
    options?: RunCommandOptions
  ): Promise<RunCommandResult>
  runOrcaJson<T>(args: readonly string[], options?: RunCommandOptions): Promise<T>
  runReadOnlyGit(
    cwd: string,
    args: readonly string[],
    options?: RunCommandOptions
  ): Promise<RunCommandResult>
}

interface QueueEntry {
  start(): void
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

/**
 * Lightweight two-tier priority FIFO concurrency limiter for short-lived subprocesses.
 * Supports cancelling queued entries via AbortSignal before they launch.
 */
export class SubprocessPool {
  readonly maxConcurrency: number
  private active = 0
  private readonly highQueue: QueueEntry[] = []
  private readonly normalQueue: QueueEntry[] = []

  constructor(maxConcurrency: number = DEFAULT_MAX_CONCURRENCY) {
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new RangeError(`maxConcurrency must be a positive integer, got ${maxConcurrency}`)
    }
    this.maxConcurrency = maxConcurrency
  }

  get activeCount(): number {
    return this.active
  }

  get pendingCount(): number {
    return this.highQueue.length + this.normalQueue.length
  }

  run<T>(
    task: () => Promise<T>,
    signal?: AbortSignal,
    priority: SubprocessPriority = 'normal'
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError('', [], signal.reason))
    }

    return new Promise<T>((resolve, reject) => {
      const execute = (): void => {
        this.active += 1
        Promise.resolve()
          .then(task)
          .then(resolve, reject)
          .finally(() => {
            this.active -= 1
            this.drain()
          })
      }

      if (this.active < this.maxConcurrency) {
        execute()
        return
      }

      const targetQueue = priority === 'high' ? this.highQueue : this.normalQueue
      const entry: QueueEntry = {
        start: execute,
        signal,
        onAbort: signal
          ? () => {
              const idx = targetQueue.indexOf(entry)
              if (idx !== -1) {
                targetQueue.splice(idx, 1)
                reject(makeAbortError('', [], signal.reason))
              }
            }
          : undefined
      }

      if (signal && entry.onAbort) {
        signal.addEventListener('abort', entry.onAbort, { once: true })
      }
      targetQueue.push(entry)
    })
  }

  private drain(): void {
    while (this.active < this.maxConcurrency && this.pendingCount > 0) {
      const entry =
        this.highQueue.length > 0 ? this.highQueue.shift() : this.normalQueue.shift()
      if (!entry) {
        return
      }
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener('abort', entry.onAbort)
      }
      if (entry.signal?.aborted) {
        continue
      }
      entry.start()
    }
  }
}

export const GLOBAL_SUBPROCESS_POOL = new SubprocessPool(DEFAULT_MAX_CONCURRENCY)

export function resolveOrcaCommand(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.ORCA_CLI_COMMAND?.trim()
  return configured ? configured : 'orca'
}

export function buildReadOnlyGitEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...baseEnv,
    ...READ_ONLY_GIT_ENV_OVERRIDES
  }
}

export function buildReadOnlyGitArgs(args: readonly string[]): string[] {
  return [...READ_ONLY_GIT_PREFIX_ARGS, ...args]
}

export function createCliRunner(options: CliRunnerOptions = {}): CliRunner {
  const pool =
    options.pool ??
    (options.maxConcurrency !== undefined
      ? new SubprocessPool(options.maxConcurrency)
      : GLOBAL_SUBPROCESS_POOL)
  const defaultTimeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const defaultMaxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES
  const defaultFallbackDirs = options.fallbackDirs ?? DEFAULT_FALLBACK_DIRS

  const run = (
    command: string,
    args: readonly string[] = [],
    runOptions: RunCommandOptions = {}
  ): Promise<RunCommandResult> => {
    const signal = runOptions.signal
    if (signal?.aborted) {
      return Promise.reject(makeAbortError(command, args, signal.reason))
    }

    const effectiveOptions: RequiredExecConfig = {
      cwd: runOptions.cwd,
      env: runOptions.env,
      signal,
      timeoutMs: runOptions.timeoutMs ?? defaultTimeoutMs,
      maxBufferBytes: runOptions.maxBufferBytes ?? defaultMaxBufferBytes,
      fallbackDirs: runOptions.fallbackDirs ?? defaultFallbackDirs
    }

    return pool.run(
      async () => {
        const startedAt = Date.now()
        try {
          return await execFileOnce(command, args, effectiveOptions, startedAt)
        } catch (err) {
          if (
            err instanceof CliError &&
            err.code === 'enoent' &&
            !effectiveOptions.signal?.aborted &&
            isBareCommand(command)
          ) {
            const fallbackPath = await findExecutableInDirs(command, effectiveOptions.fallbackDirs)
            if (fallbackPath) {
              return await execFileOnce(fallbackPath, args, effectiveOptions, startedAt)
            }
          }
          throw err
        }
      },
      signal,
      runOptions.priority ?? 'normal'
    )
  }

  const runOrcaJson = async <T>(
    args: readonly string[],
    runOptions: RunCommandOptions = {}
  ): Promise<T> => {
    const command = resolveOrcaCommand(runOptions.env)
    const result = await run(command, args, runOptions)
    try {
      return JSON.parse(result.stdout) as T
    } catch (err) {
      throw new CliError('exec_failed', `Failed to parse JSON output from ${result.commandUsed}`, {
        command: result.commandUsed,
        args,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        durationMs: result.durationMs,
        cause: err
      })
    }
  }

  const runReadOnlyGit = (
    cwd: string,
    args: readonly string[],
    runOptions: RunCommandOptions = {}
  ): Promise<RunCommandResult> => {
    return run('git', buildReadOnlyGitArgs(args), {
      ...runOptions,
      cwd,
      env: buildReadOnlyGitEnv(runOptions.env)
    })
  }

  return {
    pool,
    runCommand: run,
    runOrcaJson,
    runReadOnlyGit
  }
}

const defaultCliRunner = createCliRunner({ pool: GLOBAL_SUBPROCESS_POOL })

export const runCommand = defaultCliRunner.runCommand
export const runOrcaJson = defaultCliRunner.runOrcaJson
export const runReadOnlyGit = defaultCliRunner.runReadOnlyGit

interface RequiredExecConfig {
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly signal?: AbortSignal
  readonly timeoutMs: number
  readonly maxBufferBytes: number
  readonly fallbackDirs: readonly string[]
}

function isBareCommand(command: string): boolean {
  return command.length > 0 && !command.includes('/') && !command.includes('\\')
}

async function findExecutableInDirs(
  command: string,
  dirs: readonly string[]
): Promise<string | null> {
  for (const dir of dirs) {
    if (!dir) {
      continue
    }
    const candidate = path.join(dir, command)
    try {
      const info = await stat(candidate)
      if (!info.isFile()) {
        continue
      }
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // Try next fallback directory.
    }
  }
  return null
}

function makeAbortError(
  command: string,
  args: readonly string[],
  reason: unknown,
  durationMs: number = 0
): CliError {
  const detail = reason instanceof Error ? reason.message : reason ? String(reason) : 'aborted'
  return new CliError(
    'aborted',
    command ? `Command ${command} aborted: ${detail}` : `Subprocess aborted: ${detail}`,
    {
      command,
      args,
      durationMs,
      cause: reason
    }
  )
}

function signalProcessGroupOrChild(
  child: ChildProcessByStdio<null, Readable, Readable>,
  signal: NodeJS.Signals,
  useProcessGroup: boolean
): void {
  if (useProcessGroup && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // Fall back to signaling the direct child if the group already exited.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Process already exited.
  }
}

function execFileOnce(
  command: string,
  args: readonly string[],
  config: RequiredExecConfig,
  startedAt: number
): Promise<RunCommandResult> {
  if (config.signal?.aborted) {
    return Promise.reject(makeAbortError(command, args, config.signal.reason, Date.now() - startedAt))
  }

  return new Promise<RunCommandResult>((resolve, reject) => {
    let settled = false
    let timedOut = false
    let aborted = false
    let maxBufferExceeded = false
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined
    const useProcessGroup = process.platform !== 'win32'

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0

    let child: ChildProcessByStdio<null, Readable, Readable> | undefined

    const readBuffers = (): { stdout: string; stderr: string } => ({
      stdout: Buffer.concat(stdoutChunks).toString('utf8'),
      stderr: Buffer.concat(stderrChunks).toString('utf8')
    })

    const cleanup = (keepForceKill: boolean): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer)
        timeoutTimer = undefined
      }
      if (!keepForceKill && forceKillTimer !== undefined) {
        clearTimeout(forceKillTimer)
        forceKillTimer = undefined
      }
      if (config.signal) {
        config.signal.removeEventListener('abort', onAbort)
      }
    }

    let pendingTerminalErr: CliError | null = null

    const rejectTerminal = (err: CliError): void => {
      if (settled) {
        return
      }
      settled = true
      cleanup(false)
      reject(err)
    }

    /**
     * Terminates the process group and keeps the SubprocessPool slot occupied until
     * either the child actually exits or the short SIGKILL grace fires, so live
     * subprocesses never exceed `maxConcurrency`.
     */
    const terminateAndReject = (err: CliError): void => {
      if (settled || pendingTerminalErr) {
        return
      }
      pendingTerminalErr = err
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        rejectTerminal(err)
        return
      }
      const target = child
      signalProcessGroupOrChild(target, 'SIGTERM', useProcessGroup)
      target.stdout.destroy()
      target.stderr.destroy()
      forceKillTimer = setTimeout(() => {
        forceKillTimer = undefined
        signalProcessGroupOrChild(target, 'SIGKILL', useProcessGroup)
        rejectTerminal(err)
      }, FORCE_KILL_GRACE_MS)
      forceKillTimer.unref()
    }

    const onAbort = (): void => {
      if (settled || aborted) {
        return
      }
      aborted = true
      terminateAndReject(
        makeAbortError(command, args, config.signal?.reason, Date.now() - startedAt)
      )
    }

    const onTimeout = (): void => {
      if (settled || timedOut) {
        return
      }
      timedOut = true
      const { stdout, stderr } = readBuffers()
      terminateAndReject(
        new CliError(
          'timeout',
          `Command ${command} timed out after ${config.timeoutMs}ms`,
          {
            command,
            args,
            signal: 'SIGTERM',
            stdout,
            stderr,
            durationMs: Date.now() - startedAt
          }
        )
      )
    }

    const onMaxBuffer = (): void => {
      if (settled || maxBufferExceeded) {
        return
      }
      maxBufferExceeded = true
      const { stdout, stderr } = readBuffers()
      terminateAndReject(
        new CliError(
          'exec_failed',
          `Command ${command} exceeded maxBuffer limit (${config.maxBufferBytes} bytes)`,
          {
            command,
            args,
            stdout,
            stderr,
            durationMs: Date.now() - startedAt
          }
        )
      )
    }

    if (config.signal) {
      config.signal.addEventListener('abort', onAbort, { once: true })
    }
    if (config.timeoutMs > 0 && Number.isFinite(config.timeoutMs)) {
      timeoutTimer = setTimeout(onTimeout, config.timeoutMs)
      timeoutTimer.unref()
    }

    try {
      child = spawn(command, [...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: useProcessGroup,
        ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
        ...(config.env !== undefined ? { env: config.env } : {})
      })
    } catch (syncErr) {
      rejectTerminal(
        new CliError(
          'exec_failed',
          syncErr instanceof Error ? syncErr.message : String(syncErr),
          {
            command,
            args,
            durationMs: Date.now() - startedAt,
            cause: syncErr
          }
        )
      )
      return
    }

    child.stdout.on('data', (chunk: Buffer | string) => {
      if (settled || pendingTerminalErr) {
        return
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      stdoutBytes += buf.byteLength
      if (stdoutBytes > config.maxBufferBytes) {
        onMaxBuffer()
        return
      }
      stdoutChunks.push(buf)
    })

    child.stderr.on('data', (chunk: Buffer | string) => {
      if (settled || pendingTerminalErr) {
        return
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
      stderrBytes += buf.byteLength
      if (stderrBytes > config.maxBufferBytes) {
        onMaxBuffer()
        return
      }
      stderrChunks.push(buf)
    })

    child.on('exit', () => {
      if (pendingTerminalErr && !settled) {
        // Direct child exited; best-effort SIGKILL the process group in case a grandchild lingers, then free the slot.
        if (child) {
          signalProcessGroupOrChild(child, 'SIGKILL', useProcessGroup)
        }
        rejectTerminal(pendingTerminalErr)
      }
    })

    child.on('error', (err) => {
      if (settled) {
        return
      }
      if (pendingTerminalErr) {
        rejectTerminal(pendingTerminalErr)
        return
      }
      const durationMs = Date.now() - startedAt
      const { stdout, stderr } = readBuffers()
      const nodeErr = err as NodeJS.ErrnoException
      if (nodeErr.code === 'ENOENT') {
        rejectTerminal(
          new CliError('enoent', `Command not found: ${command}`, {
            command,
            args,
            stdout,
            stderr,
            durationMs,
            cause: err
          })
        )
        return
      }
      rejectTerminal(
        new CliError('exec_failed', err.message || `Command ${command} failed`, {
          command,
          args,
          stdout,
          stderr,
          durationMs,
          cause: err
        })
      )
    })

    child.on('close', (code, signal) => {
      if (settled) {
        return
      }
      if (pendingTerminalErr) {
        rejectTerminal(pendingTerminalErr)
        return
      }
      const durationMs = Date.now() - startedAt
      const { stdout, stderr } = readBuffers()

      // Check abort / timeout / maxBuffer BEFORE exit code 0 so a SIGTERM-catching process can never report success.
      if (aborted) {
        rejectTerminal(makeAbortError(command, args, config.signal?.reason, durationMs))
        return
      }
      if (timedOut) {
        rejectTerminal(
          new CliError('timeout', `Command ${command} timed out after ${config.timeoutMs}ms`, {
            command,
            args,
            exitCode: code,
            signal,
            stdout,
            stderr,
            durationMs
          })
        )
        return
      }
      if (maxBufferExceeded) {
        rejectTerminal(
          new CliError(
            'exec_failed',
            `Command ${command} exceeded maxBuffer limit (${config.maxBufferBytes} bytes)`,
            {
              command,
              args,
              exitCode: code,
              signal,
              stdout,
              stderr,
              durationMs
            }
          )
        )
        return
      }

      if (code === 0 && signal === null) {
        settled = true
        cleanup(false)
        resolve({
          stdout,
          stderr,
          exitCode: 0,
          durationMs,
          commandUsed: command
        })
        return
      }

      rejectTerminal(
        new CliError(
          'exec_failed',
          signal
            ? `Command ${command} terminated by signal ${signal}`
            : `Command ${command} exited with code ${code ?? 'unknown'}`,
          {
            command,
            args,
            exitCode: code,
            signal,
            stdout,
            stderr,
            durationMs
          }
        )
      )
    })
  })
}
