import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const repository = 'saadkamal/monpress'
const repoPath = `/repos/${repository}`
const publishedBranch = 'changelog'
const firstRecordedMerge = '2026-12-08T18:52:18Z' // The first entry, PR #8.
const mergedPullLink = / \(\[#(\d+)\]\(https:\/\/github\.com\/saadkamal\/monpress\/pull\/\1\)\)$/

function noteText(pull) {
  const lines = (pull.body ?? '').replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
  const heading = lines.findIndex(line => /^##\s+release note\s*$/i.test(line))
  const paragraph = []
  if (heading !== -1) {
    for (const line of lines.slice(heading + 1)) {
      if (/^\s*#{1,6}\s/.test(line) || (!line.trim() && paragraph.length)) break
      if (line.trim()) paragraph.push(line.trim())
    }
  }
  const plain = (paragraph.join(' ') || pull.title)
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/gu, ' ').trim()
  if (!plain) throw new Error(`PR #${pull.number} has no release note or title`)
  const characters = Array.from(plain)
  const short = characters.length > 500 ? characters.slice(0, 499).join('').trimEnd() + '…' : plain
  const text = /[.!?…。！？]$/u.test(short) ? short : short + '.'
  return text.replace(/[\\*_[\]`~]/g, '\\$&')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

export function addMergedNotes(markdown, pulls, published = '') {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n')
  const headings = lines.flatMap((line, index) => line.trimEnd() === '## Unreleased' ? [index] : [])
  if (headings.length !== 1) throw new Error('Expected one ## Unreleased heading in CHANGELOG.md')
  // Include tagged sections when checking for duplicates. Maintainers can move or edit notes.
  const recorded = new Set(lines.filter(line => line.startsWith('- ')).map(line => line.match(mergedPullLink)?.[1]))
  // Freeze a note when it is first published. Later edits to the PR cannot rewrite the public history.
  const previous = new Map()
  for (const line of published.split('\n')) {
    const number = line.startsWith('- ') && line.match(mergedPullLink)?.[1]
    if (number) previous.set(number, line)
  }
  const entries = []
  for (const pull of [...pulls].sort((a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? '') || b.number - a.number)) {
    if (!pull.mergedAt || pull.mergedAt < firstRecordedMerge || pull.baseRefName !== 'main' || pull.mergedBy?.login?.toLowerCase() !== 'saadkamal') continue
    if (!Number.isSafeInteger(pull.number) || pull.number < 1) throw new Error('Invalid pull request number')
    if (recorded.has(String(pull.number))) continue
    entries.push(previous.get(String(pull.number)) ?? `- ${noteText(pull)} ([#${pull.number}](https://github.com/${repository}/pull/${pull.number}))`)
    recorded.add(String(pull.number))
  }
  if (!entries.length) return markdown
  let insertion = headings[0] + 1
  while (insertion < lines.length && !lines[insertion].trim()) insertion++
  const following = lines[insertion]
  const before = lines.slice(0, headings[0] + 1)
  const after = lines.slice(insertion)
  return [...before, '', ...entries, ...(following?.startsWith('- ') ? [] : ['']), ...after].join('\n')
}

const mergedQuery = `
  query MonPressMergedPulls($cursor: String) {
    repository(owner: "saadkamal", name: "monpress") {
      pullRequests(states: MERGED, baseRefName: "main", first: 100, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) {
        nodes { number title body baseRefName mergedAt updatedAt mergedBy { login } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
`

function body(method, data) {
  return { method, body: JSON.stringify(data) }
}

async function readJson(response, action) {
  if (!response.ok) throw new Error(`${action}: HTTP ${response.status}`)
  return response.json()
}

async function readChangelog(request, ref) {
  const file = await readJson(await request(`${repoPath}/contents/CHANGELOG.md?ref=${ref}`), 'Read CHANGELOG.md')
  if (file.encoding !== 'base64' || !file.content) throw new Error('Missing changelog file content')
  return Buffer.from(file.content, 'base64').toString('utf8')
}

async function publishedNotes(request, previous) {
  const source = await readChangelog(request, 'main')
  const pulls = []
  let cursor = null
  do {
    const response = await request('/graphql', body('POST', { query: mergedQuery, variables: { cursor } }))
    const result = await readJson(response, 'Read merged pull requests')
    if (result.errors?.length) throw new Error('GitHub could not return merged pull requests')
    const { nodes, pageInfo } = result.data.repository.pullRequests
    pulls.push(...nodes)
    if (!pageInfo.hasNextPage || nodes.at(-1)?.updatedAt < firstRecordedMerge) break
    if (!pageInfo.endCursor || pageInfo.endCursor === cursor) throw new Error('Missing pull request cursor')
    cursor = pageInfo.endCursor
  } while (cursor)

  const changelog = addMergedNotes(source, pulls, previous)
  const sections = changelog.slice(changelog.indexOf('\n## Unreleased') + 1)
  return '# MonPress changelog\n\nChanges that Saad Kamal has merged into the public MonPress engine. Entries under **Unreleased** are available on `main`. Read the [website changelog](https://monpress.org/changelog/) or the [self-hosting guide](https://github.com/saadkamal/monpress/blob/main/docs/self-hosting.md).\n\n' + sections
}

export async function synchronize({ request, pause = delay }) {
  for (let attempt = 0; attempt < 5; attempt++) {
    // Read the publication ref first. A competing writer invalidates this parent; retry from fresh sources.
    const refUrl = `${repoPath}/git/ref/heads/${publishedBranch}`
    const ref = await request(refUrl)
    const parent = ref.status === 404 ? null : (await readJson(ref, 'Read publication branch')).object.sha
    const previous = parent ? await readChangelog(request, parent) : ''
    const next = await publishedNotes(request, previous)
    if (next === previous) return 'Changelog is up to date.'

    // An independent publication branch contains just the changelog. Main keeps its usual PR and CI protections.
    const tree = await readJson(await request(`${repoPath}/git/trees`, body('POST', {
      tree: [{ path: 'CHANGELOG.md', mode: '100644', type: 'blob', content: next }],
    })), 'Create changelog tree')
    const commit = await readJson(await request(`${repoPath}/git/commits`, body('POST', {
      tree: tree.sha, message: 'Publish merged MonPress changes', parents: parent ? [parent] : [],
    })), 'Create changelog commit')
    const saved = parent
      ? await request(`${repoPath}/git/refs/heads/${publishedBranch}`, body('PATCH', { sha: commit.sha, force: false }))
      : await request(`${repoPath}/git/refs`, body('POST', { ref: `refs/heads/${publishedBranch}`, sha: commit.sha }))
    if (saved.ok) return 'Published merged pull request notes.'
    if (![409, 422].includes(saved.status) || attempt === 4) throw new Error(`Publish changelog branch: HTTP ${saved.status}`)
    await pause(500 * 2 ** attempt)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const token = process.env.GITHUB_TOKEN
  if (!token) throw new Error('Missing GITHUB_TOKEN')
  const result = await synchronize({
    request: (path, options) => fetch('https://api.github.com' + path, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'monpress-changelog',
      },
    }),
  })
  console.log(result)
}
