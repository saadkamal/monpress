import assert from 'node:assert/strict'
import { test } from 'node:test'
import { taggedReleaseNotes } from './tagged-release-notes.mjs'

const sample = '# Changelog\n\n## Unreleased\n\n- Pending change\n\n## 0.2.0 - 2026-03-01\n\n- New feature\n\n## 0.1.0 - 2026-02-01\n\n- First version\n'
test('publishes only the requested stable release, including the oldest one', () => {
  assert.equal(taggedReleaseNotes(sample, 'v0.2.0'), '- New feature\n')
  assert.equal(taggedReleaseNotes(sample, 'v0.1.0'), '- First version\n')
})
test('rejects unsupported tags, ambiguous, empty or missing sections', () => {
  for (const tag of ['v0.3.0', 'v0.2.0-rc1', 'v0.02.0', 'v0.1', 'main']) {
    assert.throws(() => taggedReleaseNotes(sample, tag))
  }
  assert.throws(() => taggedReleaseNotes(sample + '## 0.2.0 - 2026-03-02\n', 'v0.2.0'))
  assert.throws(() => taggedReleaseNotes(sample.replace('- New feature', ''), 'v0.2.0'))
})
