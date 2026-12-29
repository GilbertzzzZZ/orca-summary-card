import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildBatchGraphQlQuery,
  GitHubCache,
  makeGitHubItemKey,
  parseGitHubReferenceUrl,
  parseGitHubRepoUrl
} from '../../src/core/github-cache.ts'
import { CliError } from '../../src/core/orca-cli.ts'

describe('Core: GitHubCache', () => {
  it('parses GitHub HTTPS/SSH repo remotes and issue/PR URLs safely', () => {
    assert.deepEqual(parseGitHubRepoUrl('https://github.com/acme-org/acme-app.git'), {
      owner: 'acme-org',
      repo: 'acme-app'
    })
    assert.deepEqual(parseGitHubRepoUrl('git@github.com:acme-org/acme-app.git'), {
      owner: 'acme-org',
      repo: 'acme-app'
    })
    assert.equal(parseGitHubRepoUrl('https://gitlab.example.com/acme/app.git'), null)

    assert.deepEqual(parseGitHubReferenceUrl('https://github.com/acme/app/issues/11'), {
      owner: 'acme',
      repo: 'app',
      kind: 'issue',
      number: 11
    })
    assert.deepEqual(parseGitHubReferenceUrl('https://github.com/acme/app/pull/42/files'), {
      owner: 'acme',
      repo: 'app',
      kind: 'pr',
      number: 42
    })
    assert.equal(parseGitHubReferenceUrl('https://github.com/acme/app/discussions/5'), null)
  })

  it('batches issues, PRs, and co-located branch PRs into one parameterized GraphQL query and obeys zero-extra-request constraint', () => {
    // Zero refs -> null query even when branch targets exist.
    assert.equal(
      buildBatchGraphQlQuery([], [
        { repoPath: '/tmp/app', owner: 'acme', repo: 'app', headRefName: 'feat/x' }
      ]),
      null
    )

    const built = buildBatchGraphQlQuery(
      [
        { owner: 'acme', repo: 'app', kind: 'issue', number: 11 },
        { owner: 'acme', repo: 'app', kind: 'pr', number: 12 }
      ],
      [
        { repoPath: '/tmp/app', owner: 'acme', repo: 'app', headRefName: 'feat/card' },
        // Different repo with no refs must NOT be attached!
        { repoPath: '/tmp/other', owner: 'acme', repo: 'other-repo', headRefName: 'feat/ignored' }
      ]
    )

    assert.ok(built)
    assert.equal(built.repoAliases.length, 1)
    assert.equal(built.repoAliases[0]?.issues.length, 1)
    assert.equal(built.repoAliases[0]?.prs.length, 1)
    assert.equal(built.repoAliases[0]?.branches.length, 1)
    // Branch name passed via -f variable, never raw-interpolated into query string.
    assert.ok(built.args.includes('r0b0=feat/card'))
    assert.equal(built.query.includes('feat/card'), false)
    assert.equal(built.query.includes('other-repo'), false)
    // Both issue and pullRequest queries request createdAt and comments { totalCount } in the same batch call.
    const issueQueryPart = built.query.slice(built.query.indexOf('issue(number: 11)'))
    const prQueryPart = built.query.slice(built.query.indexOf('pullRequest(number: 12)'))
    assert.ok(issueQueryPart.includes('createdAt'))
    assert.ok(prQueryPart.includes('createdAt'))
    assert.ok(prQueryPart.includes('comments { totalCount }'))
  })

  it('enforces TTL hits, single-flight dedup, branch PR lookup, partial GraphQL error tolerance, and offline backoff', async () => {
    let nowMs = 10_000
    let ghCalls = 0
    const updatedScopes: string[] = []
    let releaseFirstFetch!: () => void
    let failNext = false

    const cache = new GitHubCache({
      now: () => nowMs,
      ttlMs: 120_000,
      backoffBaseMs: 60_000,
      onCacheUpdated: (scopeKey) => updatedScopes.push(scopeKey),
      runCommand: async () => {
        ghCalls += 1
        if (failNext) {
          throw new CliError('exec_failed', 'rate limit exceeded', {
            command: 'gh',
            args: ['api', 'graphql'],
            stderr: 'API rate limit exceeded'
          })
        }
        if (ghCalls === 1) {
          await new Promise<void>((resolve) => {
            releaseFirstFetch = resolve
          })
        }
        return {
          stdout: JSON.stringify({
            data: {
              r0: {
                i0: {
                  number: 11,
                  title: 'Fix sidebar spacing',
                  state: 'OPEN',
                  url: 'https://github.com/acme/app/issues/11',
                  createdAt: '2026-12-27T08:00:00Z',
                  updatedAt: '2026-12-28T10:00:00Z',
                  comments: { totalCount: 8 },
                  assignees: { nodes: [{ login: 'alice' }] }
                },
                p0: {
                  number: 12,
                  title: 'Add issues and PRs block',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/acme/app/pull/12',
                  createdAt: '2026-12-27T09:30:00Z',
                  updatedAt: '2026-12-28T11:00:00Z',
                  headRefName: 'feat/issues',
                  comments: { totalCount: 5 },
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'FAILURE' } } }] }
                },
                // Simulate a 404 PR returning null alongside partial GraphQL errors.
                p1: null,
                b0: {
                  nodes: [
                    {
                      number: 12,
                      url: 'https://github.com/acme/app/pull/12',
                      state: 'OPEN',
                      isDraft: false,
                      headRefName: 'feat/issues',
                      updatedAt: '2026-12-28T11:00:00Z'
                    }
                  ]
                }
              }
            },
            errors: [{ message: 'Could not resolve to a PullRequest with the number of 999.' }]
          }),
          stderr: '',
          exitCode: 0,
          durationMs: 25,
          commandUsed: 'gh'
        }
      }
    })

    // Register branch target first.
    cache.registerBranchTargets('ws-1', [
      { repoPath: '/tmp/acme-app', owner: 'acme', repo: 'app', headRefName: 'feat/issues' }
    ])

    // Zero GitHub refs => zero gh calls!
    const emptyRes = await cache.readBatch({
      scopeKey: 'local::ws-1::workspace',
      workspaceId: 'ws-1',
      refs: []
    })
    assert.equal(ghCalls, 0)
    assert.equal(emptyRes.items.size, 0)
    assert.equal(cache.lookupBranchPr('/tmp/acme-app', 'feat/issues'), null)

    const refs = [
      { owner: 'acme', repo: 'app', kind: 'issue' as const, number: 11 },
      { owner: 'acme', repo: 'app', kind: 'pr' as const, number: 12 },
      { owner: 'acme', repo: 'app', kind: 'pr' as const, number: 999 }
    ]

    // Two concurrent cold reads share a single in-flight gh call.
    const [cold1, cold2] = await Promise.all([
      cache.readBatch({ scopeKey: 'local::ws-1::workspace', workspaceId: 'ws-1', refs }),
      cache.readBatch({ scopeKey: 'local::ws-1::workspace', workspaceId: 'ws-1', refs })
    ])
    assert.equal(ghCalls, 1)
    assert.equal(cold1.refreshing, true)
    assert.equal(cold2.refreshing, true)

    releaseFirstFetch()
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.deepEqual(updatedScopes, ['ws:ws-1'])

    // Switching threads within the same workspace or registering unrelated branches hits TTL with 0 extra gh calls.
    cache.registerBranchTargets('ws-1', [
      { repoPath: '/tmp/acme-app', owner: 'acme', repo: 'app', headRefName: 'feat/issues' },
      { repoPath: '/tmp/other', owner: 'acme', repo: 'other-repo', headRefName: 'feat/unrelated' }
    ])
    nowMs += 30_000
    const cached = await cache.readBatch({
      scopeKey: 'local::ws-1::sess-2',
      workspaceId: 'ws-1',
      refs
    })
    assert.equal(ghCalls, 1)
    assert.equal(cached.offline, false)
    const issueMeta = cached.items.get(makeGitHubItemKey('acme', 'app', 'issue', 11))
    assert.equal(issueMeta?.title, 'Fix sidebar spacing')
    assert.equal(issueMeta?.createdAt, '2026-12-27T08:00:00Z')
    const prMeta = cached.items.get(makeGitHubItemKey('acme', 'app', 'pr', 12))
    assert.equal(prMeta?.kind, 'pr')
    assert.equal(prMeta?.createdAt, '2026-12-27T09:30:00Z')
    assert.equal(prMeta?.kind === 'pr' ? prMeta.ciStatus : null, 'FAIL')
    assert.equal(prMeta?.kind === 'pr' ? prMeta.commentCount : null, 5)
    // Branch PR lookup works synchronously from shared cache while fresh.
    const branchPr = cache.lookupBranchPr('/tmp/acme-app', 'feat/issues', 'ws-1')
    assert.equal(branchPr?.number, 12)
    assert.equal(branchPr?.state, 'OPEN')

    // Stale-while-revalidate: after TTL passes, cached branch PR stays visible without flickering off until refreshed or offline.
    nowMs += 130_000
    assert.equal(cache.lookupBranchPr('/tmp/acme-app', 'feat/issues', 'ws-1')?.number, 12)

    // Failing gh call enters offline backoff while preserving cached items, and offline suppresses branch PR lookup.
    failNext = true
    const manualFail = await cache.readBatch({
      scopeKey: 'local::ws-1::sess-2',
      workspaceId: 'ws-1',
      refs,
      manual: true
    })
    assert.equal(ghCalls, 2)
    assert.equal(manualFail.offline, true)
    assert.equal(manualFail.offlineReason, 'GitHub rate limited')
    assert.equal(manualFail.items.size, 2)
    assert.equal(cache.lookupBranchPr('/tmp/acme-app', 'feat/issues', 'ws-1'), null)

    // Within 60s backoff window, switching to another thread in the same workspace still respects backoff.
    nowMs += 15_000
    await cache.readBatch({ scopeKey: 'local::ws-1::sess-3', workspaceId: 'ws-1', refs })
    assert.equal(ghCalls, 2)

    // Stale repoPath mappings are pruned when re-registering targets.
    cache.registerBranchTargets('ws-1', [])
    assert.equal(cache.lookupBranchPr('/tmp/acme-app', 'feat/issues'), null)

    cache.dispose()
  })

  it('extracts partial data from gh exit code 1 on single 404 and clears stale 404 items', async () => {
    let nowMs = 50_000
    let ghCalls = 0
    let return404ForIssue11 = false

    const cache = new GitHubCache({
      now: () => nowMs,
      ttlMs: 120_000,
      runCommand: async () => {
        ghCalls += 1
        if (return404ForIssue11) {
          // Real `gh api graphql` behavior: exits 1 with partial `data` + `errors` on stdout!
          throw new CliError('exec_failed', 'Command gh exited with code 1', {
            command: 'gh',
            args: ['api', 'graphql'],
            exitCode: 1,
            stdout: JSON.stringify({
              data: {
                r0: {
                  i0: null,
                  p0: {
                    number: 12,
                    title: 'Still valid PR',
                    state: 'OPEN',
                    isDraft: false,
                    url: 'https://github.com/acme/app/pull/12',
                    updatedAt: '2026-12-28T12:00:00Z',
                    headRefName: 'feat/issues',
                    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }
                  }
                }
              },
              errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to an Issue with the number of 11.' }]
            }),
            stderr: 'gh: Could not resolve to an Issue with the number of 11.'
          })
        }
        return {
          stdout: JSON.stringify({
            data: {
              r0: {
                i0: {
                  number: 11,
                  title: 'Initially existing issue',
                  state: 'OPEN',
                  url: 'https://github.com/acme/app/issues/11',
                  updatedAt: '2026-12-28T10:00:00Z',
                  comments: { totalCount: 2 },
                  assignees: { nodes: [] }
                },
                p0: {
                  number: 12,
                  title: 'Initial PR',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/acme/app/pull/12',
                  updatedAt: '2026-12-28T11:00:00Z',
                  headRefName: 'feat/issues',
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'PENDING' } } }] }
                }
              }
            }
          }),
          stderr: '',
          exitCode: 0,
          durationMs: 20,
          commandUsed: 'gh'
        }
      }
    })

    const refs = [
      { owner: 'acme', repo: 'app', kind: 'issue' as const, number: 11 },
      { owner: 'acme', repo: 'app', kind: 'pr' as const, number: 12 }
    ]

    const first = await cache.readBatch({
      scopeKey: 'local::ws-partial::sess-1',
      workspaceId: 'ws-partial',
      refs,
      manual: true
    })
    assert.equal(first.offline, false)
    assert.equal(first.items.size, 2)

    // Issue 11 becomes 404 while PR 12 succeeds; gh exits 1 with partial data.
    return404ForIssue11 = true
    nowMs += 130_000
    const second = await cache.readBatch({
      scopeKey: 'local::ws-partial::sess-1',
      workspaceId: 'ws-partial',
      refs,
      manual: true
    })
    assert.equal(second.offline, false)
    assert.equal(second.items.has(makeGitHubItemKey('acme', 'app', 'issue', 11)), false)
    const pr12 = second.items.get(makeGitHubItemKey('acme', 'app', 'pr', 12))
    assert.equal(pr12?.title, 'Still valid PR')
    assert.equal(pr12?.createdAt, null)
    assert.equal(pr12?.kind === 'pr' ? pr12.ciStatus : null, 'OK')
    assert.equal(pr12?.kind === 'pr' ? pr12.commentCount : undefined, null)

    // Subsequent poll within TTL uses negative cache for 404 issue #11 without re-running gh.
    nowMs += 10_000
    await cache.readBatch({
      scopeKey: 'local::ws-partial::sess-1',
      workspaceId: 'ws-partial',
      refs
    })
    assert.equal(ghCalls, 2)
    cache.dispose()
  })

  it('does not misclassify NOT_FOUND issue numbers 401/429 as auth/rate-limit, and blocks late stale overwrite of null repo', async () => {
    let releaseEarlyFetch!: () => void
    let callIdx = 0
    const cache = new GitHubCache({
      now: () => 100_000,
      ttlMs: 120_000,
      runCommand: async () => {
        callIdx += 1
        if (callIdx === 1) {
          // Early workspace fetch stalls and will resolve LATE with stale issue #401.
          await new Promise<void>((resolve) => {
            releaseEarlyFetch = resolve
          })
          return {
            stdout: JSON.stringify({
              data: {
                r0: {
                  i0: {
                    number: 401,
                    title: 'Stale issue from slow early workspace',
                    state: 'OPEN',
                    url: 'https://github.com/acme/app/issues/401',
                    updatedAt: '2026-12-28T09:00:00Z',
                    comments: { totalCount: 1 },
                    assignees: { nodes: [] }
                  }
                }
              }
            }),
            stderr: '',
            exitCode: 0,
            durationMs: 10,
            commandUsed: 'gh'
          }
        }
        if (callIdx === 2) {
          // Newer workspace sees repo null (404) while early fetch is still in flight.
          throw new CliError('exec_failed', 'Command gh exited with code 1', {
            command: 'gh',
            args: ['api', 'graphql'],
            exitCode: 1,
            stdout: JSON.stringify({
              data: { r0: null },
              errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository for issue 401.' }]
            }),
            stderr: 'gh: Could not resolve to a Repository for issue 401.'
          })
        }
        // Third call: NOT_FOUND for #401 and #429 alongside valid PR #12 must NOT trigger offline!
        throw new CliError('exec_failed', 'Command gh exited with code 1', {
          command: 'gh',
          args: ['api', 'graphql'],
          exitCode: 1,
          stdout: JSON.stringify({
            data: {
              r0: {
                i0: null,
                i1: null,
                p0: {
                  number: 12,
                  title: 'Valid PR alongside 401/429 404s',
                  state: 'OPEN',
                  isDraft: false,
                  url: 'https://github.com/acme/app/pull/12',
                  updatedAt: '2026-12-28T12:00:00Z',
                  headRefName: 'feat/x',
                  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }
                }
              }
            },
            errors: [
              { type: 'NOT_FOUND', message: 'Could not resolve to an Issue with the number of 401.' },
              { type: 'NOT_FOUND', message: 'Could not resolve to an Issue with the number of 429.' }
            ]
          }),
          stderr: 'gh: Could not resolve to an Issue with the number of 401.\ngh: Could not resolve to an Issue with the number of 429.'
        })
      }
    })

    const ref401 = [{ owner: 'acme', repo: 'app', kind: 'issue' as const, number: 401 }]
    // Start slow early fetch on ws-early (fetchSeq=1).
    const earlyPromise = cache.readBatch({
      scopeKey: 'local::ws-early::s1',
      workspaceId: 'ws-early',
      refs: ref401,
      manual: true
    })
    // Newer fetch on ws-newer (fetchSeq=2) confirms repo is null/404 and finishes FIRST.
    const newerRes = await cache.readBatch({
      scopeKey: 'local::ws-newer::s1',
      workspaceId: 'ws-newer',
      refs: ref401,
      manual: true
    })
    assert.equal(newerRes.offline, false)
    assert.equal(newerRes.items.size, 0)

    // Now early fetch finishes late; itemWriteSeq guard must prevent resurrecting #401!
    releaseEarlyFetch()
    await earlyPromise
    const recheck = await cache.readBatch({
      scopeKey: 'local::ws-newer::s1',
      workspaceId: 'ws-newer',
      refs: ref401
    })
    assert.equal(recheck.items.has(makeGitHubItemKey('acme', 'app', 'issue', 401)), false)

    // Issues #401 & #429 returning NOT_FOUND alongside PR #12 must stay online and keep PR #12.
    const thirdRes = await cache.readBatch({
      scopeKey: 'local::ws-third::s1',
      workspaceId: 'ws-third',
      refs: [
        { owner: 'acme', repo: 'app', kind: 'issue', number: 401 },
        { owner: 'acme', repo: 'app', kind: 'issue', number: 429 },
        { owner: 'acme', repo: 'app', kind: 'pr', number: 12 }
      ],
      manual: true
    })
    assert.equal(thirdRes.offline, false)
    assert.equal(thirdRes.items.get(makeGitHubItemKey('acme', 'app', 'pr', 12))?.title, 'Valid PR alongside 401/429 404s')
    cache.dispose()
  })

  it('resolves cold-start race, branch push activity, and persisted branch PR hydration without extra steady-state calls', async () => {
    let nowMs = 200_000
    let ghCalls = 0
    const updatedScopes: string[] = []
    let persistedSnapshots: unknown[] = []
    let returnPrForBranch = false

    const cache = new GitHubCache({
      now: () => nowMs,
      ttlMs: 120_000,
      onCacheUpdated: (scopeKey) => updatedScopes.push(scopeKey),
      onBranchPrsChanged: (entries) => {
        persistedSnapshots.push(entries)
      },
      runCommand: async (_cmd, args) => {
        ghCalls += 1
        const hasBranchQuery = (args ?? []).some((a) => a.includes('feat/v2'))
        return {
          stdout: JSON.stringify({
            data: {
              r0: {
                i0: {
                  number: 10,
                  title: 'Existing issue',
                  state: 'CLOSED',
                  url: 'https://github.com/acme/app/issues/10',
                  createdAt: '2026-12-27T08:00:00Z',
                  updatedAt: '2026-12-28T10:00:00Z',
                  comments: { totalCount: 1 },
                  assignees: { nodes: [] }
                },
                ...(hasBranchQuery
                  ? {
                      b0: {
                        nodes: returnPrForBranch
                          ? [
                              {
                                number: 12,
                                title: 'V2 upgrade PR',
                                url: 'https://github.com/acme/app/pull/12',
                                state: 'OPEN',
                                isDraft: false,
                                headRefName: 'feat/v2',
                                createdAt: '2026-12-29T01:00:00Z',
                                updatedAt: '2026-12-29T02:00:00Z',
                                comments: { totalCount: 2 },
                                commits: {
                                  nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }]
                                }
                              }
                            ]
                          : []
                      }
                    }
                  : {})
              }
            }
          }),
          stderr: '',
          exitCode: 0,
          durationMs: 15,
          commandUsed: 'gh'
        }
      }
    })

    const refs = [{ owner: 'acme', repo: 'app', kind: 'issue' as const, number: 10 }]

    // 1. Cold-start race: Issues & PRs calls readBatch BEFORE Workspace Repos registers branch targets!
    await cache.readBatch({
      scopeKey: 'local::ws-race::s1',
      workspaceId: 'ws-race',
      refs,
      manual: true
    })
    assert.equal(ghCalls, 1)
    updatedScopes.length = 0

    // 2. Workspace Repos now registers co-located branch target `acme/app :: feat/v2` + unrelated `acme/other :: feat/x`.
    // Must invalidate lastFetchedAt and immediately fire onCacheUpdated once!
    cache.registerBranchTargets('ws-race', [
      { repoPath: '/tmp/app', owner: 'acme', repo: 'app', headRefName: 'feat/v2' },
      { repoPath: '/tmp/other', owner: 'acme', repo: 'other', headRefName: 'feat/x' }
    ])
    assert.deepEqual(updatedScopes, ['ws:ws-race'])

    // Follow-up readBatch immediately runs GraphQL with `b0` (still returning no PR yet -> negative cached & live-verified).
    await cache.readBatch({
      scopeKey: 'local::ws-race::s1',
      workspaceId: 'ws-race',
      refs
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(ghCalls, 2)
    assert.equal(cache.lookupBranchPr('/tmp/app', 'feat/v2', 'ws-race'), null)

    // Re-registering the same branch targets must NOT trigger any extra refresh (zero loop!).
    updatedScopes.length = 0
    cache.registerBranchTargets('ws-race', [
      { repoPath: '/tmp/app', owner: 'acme', repo: 'app', headRefName: 'feat/v2' },
      { repoPath: '/tmp/other', owner: 'acme', repo: 'other', headRefName: 'feat/x' }
    ])
    assert.deepEqual(updatedScopes, [])
    assert.equal(ghCalls, 2)

    // 3. User pushes branch and creates PR #12 -> notifyBranchActivity invalidates negative cache & refreshes immediately!
    returnPrForBranch = true
    cache.notifyBranchActivity('ws-race', 'acme', 'app', 'feat/v2')
    assert.deepEqual(updatedScopes, ['ws:ws-race'])
    await cache.readBatch({
      scopeKey: 'local::ws-race::s1',
      workspaceId: 'ws-race',
      refs
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(ghCalls, 3)
    assert.equal(cache.lookupBranchPr('/tmp/app', 'feat/v2', 'ws-race')?.number, 12)
    assert.equal(cache.listWorkspaceBranchPrs('ws-race')[0]?.title, 'V2 upgrade PR')
    assert.equal(persistedSnapshots.length, 1)

    // 4. Restart / reload hydration: fresh cache shows PR #12 immediately at t=0ms AND still live-verifies once.
    const restarted = new GitHubCache({
      now: () => nowMs + 5_000,
      ttlMs: 120_000
    })
    restarted.hydrateBranchPrs(persistedSnapshots[0])
    restarted.registerBranchTargets('ws-race', [
      { repoPath: '/tmp/app', owner: 'acme', repo: 'app', headRefName: 'feat/v2' }
    ])
    assert.equal(restarted.lookupBranchPr('/tmp/app', 'feat/v2', 'ws-race')?.number, 12)
    assert.equal(restarted.listWorkspaceBranchPrs('ws-race')[0]?.title, 'V2 upgrade PR')

    restarted.dispose()
    cache.dispose()
  })
})
