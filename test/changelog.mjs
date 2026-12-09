import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { addMergedNotes, synchronize } from '../scripts/sync-changelog.mjs'

const seed = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
const sample = '# MonPress changelog\n\n## Unreleased\n'
function pull(number, extra = {}) {
  return { number, title: `Change ${number}`, body: null, baseRefName: 'main', mergedBy: {login: 'saadkamal'}, mergedAt: '2026-12-10T10:11:12Z', ...extra }
}
const note = (number, text) => `- ${text} ([#${number}](https://github.com/saadkamal/monpress/pull/${number}))`

test('records the note or title once, ordered by merge time, including older PR numbers merged later', () => {
  const pulls = [
    pull(12, { body: '## Release note\n<!-- optional -->\n\nRestart the Worker\nwhen upgrading.\n\nMore details.\n## Next\nAnything' }),
    pull(2, { headRepositoryOwner: { login: 'fork-contributor' }, mergedBy: { login: 'SaadKamal' }, mergedAt: '2026-12-10T10:12:00Z', body: '## Release note\n<!-- explanation -->\n\n## Other\nOther section' }),
    pull(1, { mergedBy: { login: 'another-maintainer' } }), pull(3, { mergedBy: null }), pull(13, { mergedAt: null }), pull(14, { baseRefName: 'different' }),
    pull(7, { mergedAt: '2026-12-08T17:00:00Z' }),
  ]
  const expected = sample + '\n' + note(2, 'Change 2.') + '\n' + note(12, 'Restart the Worker when upgrading.') + '\n'
  assert.equal(addMergedNotes(sample, pulls), expected)
  assert.equal(addMergedNotes(expected, pulls), expected)
})

test('preserves curated entries and released sections; a rerun never adds old PRs to Unreleased', () => {
  const previous = sample + '\n## 0.1.0 - 2026-12-01\n\n' + note(17, 'Curated entry.') + '\n'
  assert.equal(addMergedNotes(previous, [pull(17)]), previous)
  assert.equal(addMergedNotes(previous, [pull(17), pull(18)]), previous.replace('\n## 0.1.0', '\n' + note(18, 'Change 18.') + '\n\n## 0.1.0'))
  assert.equal(addMergedNotes(seed, [pull(8), pull(9), pull(10)]), seed)
})

test('post-merge PR edits do not rewrite a published note and curated main edits take precedence', () => {
  const recorded = sample + '\n' + note(21, 'Original note.') + '\n'
  const edited = pull(21, { title: 'Changed after publication', body: '## Release note\nDifferent words.' })
  assert.equal(addMergedNotes(sample, [edited], recorded), recorded)
  const curated = sample + '\n' + note(21, 'Corrected on main.') + '\n'
  assert.equal(addMergedNotes(curated, [edited], recorded), curated)
})

test('keeps contributor text on one line and escapes markup inside the note', () => {
  const input = '## Release note\r\n\r\n<!-- template --> Use *markup*, [brackets], `code`,\r\n<x> & \\n and ~tilde~.'
  assert.ok(addMergedNotes(sample, [pull(19, { body: input })]).includes(note(19,
    'Use \\*markup\\*, \\[brackets\\], \\`code\\`, &lt;x&gt; &amp; \\\\n and \\~tilde\\~.')))
  assert.ok(!addMergedNotes(sample, [pull(20, { title: 'a'.repeat(1000) })]).includes('a'.repeat(500)))
})

test('fails visibly rather than guessing when the changelog structure changes', () => {
  assert.throws(() => addMergedNotes('# History\n', [pull(20)]), /one ## Unreleased/)
  assert.throws(() => addMergedNotes(sample + '\n## Unreleased\n', []), /one ## Unreleased/)
})

const json = value => Response.json(value)
const file = content => json({ content: Buffer.from(content).toString('base64'), encoding: 'base64' })
const page = (nodes, cursor = null) => json({ data: { repository: { pullRequests: {
  nodes, pageInfo: { hasNextPage: Boolean(cursor), endCursor: cursor },
} } } })

function mockGitHub(responses) {
  const calls = []
  const request = async (path, options) => {
    calls.push({ path, method: options?.method ?? 'GET', payload: options?.body ? JSON.parse(options.body) : undefined })
    assert.ok(responses.length, `Unexpected request to ${path}`)
    return responses.shift()
  }
  return { request, calls, pause: async () => {} }
}

test('creates an orphan publication branch from authoritative merged PRs and paginates', async () => {
  const gh = mockGitHub([
    new Response(null, { status: 404 }), file(seed), page([pull(21, { updatedAt: '2026-12-10T10:11:12Z' })], 'next-page'),
    page([pull(22), pull(90, { mergedBy: { login: 'another-maintainer' } })]), json({ sha: 'tree1' }), json({ sha: 'commit1' }), json({}),
  ])
  assert.equal(await synchronize(gh), 'Published merged pull request notes.')
  assert.equal(gh.calls[3].payload.variables.cursor, 'next-page')
  assert.match(gh.calls[3].payload.query, /mergedBy \{ login \}/)
  const tree = gh.calls[4].payload.tree
  assert.equal(tree.length, 1)
  assert.equal(tree[0].path, 'CHANGELOG.md')
  assert.ok(tree[0].content.includes(note(21, 'Change 21.')))
  assert.ok(tree[0].content.includes(note(22, 'Change 22.')))
  assert.ok(!tree[0].content.includes('Change 90'))
  assert.deepEqual(gh.calls[5].payload.parents, [])
  assert.deepEqual(gh.calls[6].payload, { ref: 'refs/heads/changelog', sha: 'commit1' })
})

test('a racing publisher reloads the latest branch and main input before trying a fast-forward', async () => {
  const released = sample + '\n## 0.1.0 - 2026-12-10\n\n' + note(21, 'Reviewed wording.') + '\n'
  const gh = mockGitHub([
    json({ object: { sha: 'old' } }), file(sample), file(sample), page([pull(21)]),
    json({ sha: 'tree1' }), json({ sha: 'commit1' }), new Response(null, { status: 422 }),
    json({ object: { sha: 'new' } }), file(sample), file(released), page([pull(21), pull(22)]),
    json({ sha: 'tree2' }), json({ sha: 'commit2' }), json({}),
  ])
  assert.equal(await synchronize(gh), 'Published merged pull request notes.')
  const content = gh.calls[11].payload.tree[0].content
  assert.deepEqual(gh.calls[12].payload.parents, ['new'])
  assert.deepEqual(gh.calls[13].payload, { sha: 'commit2', force: false })
  assert.ok(content.indexOf(note(22, 'Change 22.')) < content.indexOf('## 0.1.0'))
  assert.ok(content.indexOf('## 0.1.0') < content.indexOf(note(21, 'Reviewed wording.')))
  assert.equal(content.match(/\[#21\]/g).length, 1)
})

test('a direct push without a qualifying PR makes no change, and API failures are visible', async () => {
  const first = mockGitHub([new Response(null, { status: 404 }), file(seed), page([]), json({ sha: 'tree' }), json({ sha: 'commit' }), json({})])
  await synchronize(first)
  const published = first.calls[3].payload.tree[0].content
  const again = mockGitHub([json({ object: { sha: 'current' } }), file(published), file(seed), page([pull(14, { mergedBy: null })])])
  assert.equal(await synchronize(again), 'Changelog is up to date.')
  assert.ok(again.calls.every(call => call.method === 'GET' || call.path === '/graphql'))
  await assert.rejects(synchronize(mockGitHub([new Response(null, { status: 403 })])), /HTTP 403/)
})
