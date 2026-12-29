import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import {
  CliError,
  GLOBAL_SUBPROCESS_POOL,
  SubprocessPool,
  buildReadOnlyGitArgs,
  buildReadOnlyGitEnv,
  createCliRunner,
  resolveOrcaCommand,
  runCommand,
  runOrcaJson,
  runReadOnlyGit
} from '../../src/core/orca-cli.ts'

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

async function writeExecutable(dir: string, name: string, script: string): Promise<string> {
  const filePath = path.join(dir, name)
  await writeFile(filePath, script, 'utf8')
  await chmod(filePath, 0o755)
  return filePath
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

test('SubprocessPool limits global concurrency to 3 and cancels queued entries via AbortSignal', async () => {
  const runnerA = createCliRunner()
  const runnerB = createCliRunner()
  assert.equal(runnerA.pool, GLOBAL_SUBPROCESS_POOL)
  assert.equal(runnerB.pool, GLOBAL_SUBPROCESS_POOL)
  assert.equal(GLOBAL_SUBPROCESS_POOL.maxConcurrency, 3)

  const pool = new SubprocessPool()
  assert.equal(pool.maxConcurrency, 3)

  let inFlight = 0
  let maxObserved = 0
  const started: number[] = []
  const abortController = new AbortController()

  const makeTask = (id: number, ms: number) => async () => {
    started.push(id)
    inFlight += 1
    maxObserved = Math.max(maxObserved, inFlight)
    try {
      await delay(ms)
      return id
    } finally {
      inFlight -= 1
    }
  }

  const jobs = [
    pool.run(makeTask(1, 50)),
    pool.run(makeTask(2, 50)),
    pool.run(makeTask(3, 50)),
    pool.run(makeTask(4, 30)),
    pool.run(makeTask(5, 30), abortController.signal),
    pool.run(makeTask(6, 30))
  ]

  assert.equal(pool.activeCount, 3)
  assert.equal(pool.pendingCount, 3)

  abortController.abort(new Error('no longer needed'))
  assert.equal(pool.pendingCount, 2)

  const results = await Promise.allSettled(jobs)
  assert.equal(maxObserved, 3)
  assert.equal(pool.activeCount, 0)
  assert.equal(pool.pendingCount, 0)
  assert.ok(!started.includes(5), 'aborted queued task must never execute')

  const rejected = results[4]
  assert.ok(rejected && rejected.status === 'rejected')
  assert.ok(rejected.reason instanceof CliError)
  assert.equal(rejected.reason.code, 'aborted')

  const fulfilledIds = results
    .filter((r): r is PromiseFulfilledResult<number> => r.status === 'fulfilled')
    .map((r) => r.value)
  assert.deepEqual(fulfilledIds, [1, 2, 3, 4, 6])
})

test('resolveOrcaCommand prefers ORCA_CLI_COMMAND and runOrcaJson parses stdout', async (t) => {
  assert.equal(resolveOrcaCommand({}), 'orca')
  assert.equal(resolveOrcaCommand({ ORCA_CLI_COMMAND: '   ' }), 'orca')
  assert.equal(
    resolveOrcaCommand({ ORCA_CLI_COMMAND: '  /custom/bin/orca-cli  ' }),
    '/custom/bin/orca-cli'
  )

  const dir = await makeTempDir('orca-cli-json-')
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const mockBin = await writeExecutable(
    dir,
    'mock-orca',
    '#!/bin/sh\nprintf \'{"ok":true,"arg":"%s"}\' "$1"\n'
  )

  const payload = await runOrcaJson<{ ok: boolean; arg: string }>(['status'], {
    env: { ORCA_CLI_COMMAND: mockBin, PATH: '' }
  })
  assert.deepEqual(payload, { ok: true, arg: 'status' })

  const badBin = await writeExecutable(dir, 'bad-orca', '#!/bin/sh\nprintf "not-json"\n')
  await assert.rejects(
    () => runOrcaJson(['status'], { env: { ORCA_CLI_COMMAND: badBin, PATH: '' } }),
    (err: unknown) => err instanceof CliError && err.code === 'exec_failed'
  )
})

test('runCommand probes injected fallbackDirs once on bare command ENOENT', async (t) => {
  const dir = await makeTempDir('orca-cli-fallback-')
  const emptyDir = await makeTempDir('orca-cli-empty-')
  const fakeHomebrew = await makeTempDir('orca-cli-homebrew-')
  t.after(async () => {
    await Promise.all([
      rm(dir, { recursive: true, force: true }),
      rm(emptyDir, { recursive: true, force: true }),
      rm(fakeHomebrew, { recursive: true, force: true })
    ])
  })

  // Directory with same name must be ignored during probing.
  await mkdir(path.join(emptyDir, 'fake-tool'))

  // Non-executable file must be ignored during probing.
  const nonExecPath = path.join(dir, 'fake-tool')
  await writeFile(nonExecPath, '#!/bin/sh\necho nope\n', 'utf8')
  await chmod(nonExecPath, 0o644)

  const resolvedPath = await writeExecutable(
    fakeHomebrew,
    'fake-tool',
    '#!/bin/sh\nprintf "hello:%s" "$1"\n'
  )

  const res = await runCommand('fake-tool', ['world'], {
    env: { PATH: '' },
    fallbackDirs: [emptyDir, dir, fakeHomebrew]
  })
  assert.equal(res.stdout, 'hello:world')
  assert.equal(res.exitCode, 0)
  assert.equal(res.commandUsed, resolvedPath)
  assert.ok(res.durationMs >= 0)

  // Missing bare command fails cleanly with enoent.
  await assert.rejects(
    () =>
      runCommand('definitely-missing-tool-xyz', [], {
        env: { PATH: '' },
        fallbackDirs: [emptyDir]
      }),
    (err: unknown) => err instanceof CliError && err.code === 'enoent'
  )

  // Non-bare command containing slash must not fall back even when missing.
  await assert.rejects(
    () =>
      runCommand('./missing-fake-tool', [], {
        cwd: emptyDir,
        env: { PATH: '' },
        fallbackDirs: [fakeHomebrew]
      }),
    (err: unknown) => err instanceof CliError && err.code === 'enoent'
  )
})

test('buildReadOnlyGitEnv and runReadOnlyGit enforce read-only locks and disable network', async (t) => {
  const env = buildReadOnlyGitEnv({
    CUSTOM_FLAG: 'keep',
    GIT_OPTIONAL_LOCKS: '1',
    GIT_NO_LAZY_FETCH: '0',
    GIT_TERMINAL_PROMPT: '1',
    GIT_SSH_COMMAND: 'ssh',
    GIT_ALLOW_PROTOCOL: 'https'
  })
  assert.equal(env.CUSTOM_FLAG, 'keep')
  assert.equal(env.GIT_OPTIONAL_LOCKS, '0')
  assert.equal(env.GIT_NO_LAZY_FETCH, '1')
  assert.equal(env.GIT_TERMINAL_PROMPT, '0')
  assert.equal(env.GIT_SSH_COMMAND, 'false')
  assert.equal(env.GIT_ALLOW_PROTOCOL, '')

  assert.deepEqual(buildReadOnlyGitArgs(['status', '--porcelain']), [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'gc.auto=0',
    'status',
    '--porcelain'
  ])

  const binDir = await makeTempDir('orca-cli-git-')
  t.after(async () => {
    await rm(binDir, { recursive: true, force: true })
  })

  await writeExecutable(
    binDir,
    'git',
    [
      '#!/bin/sh',
      'printf "ENV:%s|%s|%s|%s|%s\\n" "$GIT_OPTIONAL_LOCKS" "$GIT_NO_LAZY_FETCH" "$GIT_TERMINAL_PROMPT" "$GIT_SSH_COMMAND" "$GIT_ALLOW_PROTOCOL"',
      'printf "PWD:%s\\n" "$PWD"',
      'printf "ARGS:%s\\n" "$*"'
    ].join('\n')
  )

  const res = await runReadOnlyGit(binDir, ['status', '--short'], {
    env: {
      PATH: binDir,
      GIT_OPTIONAL_LOCKS: '1',
      GIT_NO_LAZY_FETCH: '0',
      GIT_SSH_COMMAND: 'ssh',
      GIT_ALLOW_PROTOCOL: 'https'
    }
  })
  assert.equal(res.commandUsed, 'git')
  const lines = res.stdout.trim().split('\n')
  assert.equal(lines[0], 'ENV:0|1|0|false|')
  assert.equal(lines[2], 'ARGS:-c core.fsmonitor=false -c gc.auto=0 status --short')
})

test('runCommand handles timeout, external abort, maxBuffer overflow, and non-zero exits cleanly', async () => {
  const startedTimeout = Date.now()
  await assert.rejects(
    () =>
      runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        timeoutMs: 80
      }),
    (err: unknown) => err instanceof CliError && err.code === 'timeout'
  )
  assert.ok(Date.now() - startedTimeout < 3_000, 'timeout must abort promptly')

  const controller = new AbortController()
  const abortTimer = setTimeout(() => controller.abort(new Error('cancelled')), 60)
  try {
    await assert.rejects(
      () =>
        runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
          timeoutMs: 5_000,
          signal: controller.signal
        }),
      (err: unknown) => err instanceof CliError && err.code === 'aborted'
    )
  } finally {
    clearTimeout(abortTimer)
  }

  await assert.rejects(
    () =>
      runCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(20000))'], {
        maxBufferBytes: 1024
      }),
    (err: unknown) =>
      err instanceof CliError &&
      err.code === 'exec_failed' &&
      err.message.includes('maxBuffer')
  )

  await assert.rejects(
    () =>
      runCommand(process.execPath, ['-e', 'process.stderr.write("boom"); process.exit(7)'], {
        timeoutMs: 2_000
      }),
    (err: unknown) =>
      err instanceof CliError &&
      err.code === 'exec_failed' &&
      err.exitCode === 7 &&
      err.stderr === 'boom'
  )
})

test('runCommand rejects with timeout even when child catches SIGTERM and exits 0, and frees pool when grandchild holds stdout', async () => {
  // Child traps SIGTERM and explicitly exits 0: must STILL report timeout, never success.
  await assert.rejects(
    () =>
      runCommand(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'],
        { timeoutMs: 80 }
      ),
    (err: unknown) => err instanceof CliError && err.code === 'timeout'
  )

  // Child spawns a grandchild inheriting stdout; timeout must kill the process group and release pool slot promptly.
  const runner = createCliRunner({ maxConcurrency: 1 })
  const started = Date.now()
  await assert.rejects(
    () =>
      runner.runCommand(
        '/bin/sh',
        ['-c', 'sleep 30 & wait'],
        { timeoutMs: 100 }
      ),
    (err: unknown) => err instanceof CliError && err.code === 'timeout'
  )
  assert.ok(Date.now() - started < 2_000, 'timeout must settle promptly despite grandchild')
  assert.equal(runner.pool.activeCount, 0)

  // Verify pool slot is immediately usable for the next command.
  const followUp = await runner.runCommand(process.execPath, ['-e', 'process.stdout.write("ok")'])
  assert.equal(followUp.stdout, 'ok')

  // SIGTERM-ignoring child must hold its pool slot until SIGKILL grace finishes so live processes never exceed maxConcurrency.
  const startedIgnore = Date.now()
  await assert.rejects(
    () =>
      runner.runCommand(
        process.execPath,
        ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
        { timeoutMs: 80 }
      ),
    (err: unknown) => err instanceof CliError && err.code === 'timeout'
  )
  const ignoreElapsed = Date.now() - startedIgnore
  assert.ok(ignoreElapsed >= 250, `expected pool slot held through SIGKILL grace, settled in ${ignoreElapsed}ms`)
  assert.equal(runner.pool.activeCount, 0)
})

test('SubprocessPool and createCliRunner prioritize high-priority tasks ahead of normal queued tasks with FIFO per tier', async () => {
  const pool = new SubprocessPool(1)
  const order: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })

  const pRunning = pool.run(async () => {
    order.push('running')
    await firstGate
  })
  const pNorm1 = pool.run(async () => {
    order.push('normal-1')
  }, undefined, 'normal')
  const pNorm2 = pool.run(async () => {
    order.push('normal-2')
  })
  const pHigh1 = pool.run(async () => {
    order.push('high-1')
  }, undefined, 'high')
  const pHigh2 = pool.run(async () => {
    order.push('high-2')
  }, undefined, 'high')

  assert.equal(pool.pendingCount, 4)
  releaseFirst()
  await Promise.all([pRunning, pNorm1, pNorm2, pHigh1, pHigh2])
  assert.deepEqual(order, ['running', 'high-1', 'high-2', 'normal-1', 'normal-2'])

  // Verify createCliRunner plumbs priority into its pool end-to-end.
  const cliRunner = createCliRunner({ maxConcurrency: 1 })
  const cliOrder: string[] = []
  let releaseBlocker!: () => void
  const blockerGate = new Promise<void>((resolve) => {
    releaseBlocker = resolve
  })
  const pBlock = cliRunner.pool.run(async () => {
    await blockerGate
  })
  const pCliNormal = cliRunner
    .runCommand(process.execPath, ['-e', 'process.stdout.write("normal")'], { priority: 'normal' })
    .then((r) => cliOrder.push(r.stdout))
  const pCliHigh = cliRunner
    .runCommand(process.execPath, ['-e', 'process.stdout.write("high")'], { priority: 'high' })
    .then((r) => cliOrder.push(r.stdout))
  releaseBlocker()
  await Promise.all([pBlock, pCliNormal, pCliHigh])
  assert.deepEqual(cliOrder, ['high', 'normal'])
})
