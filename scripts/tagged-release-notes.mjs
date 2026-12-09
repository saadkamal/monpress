import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function taggedReleaseNotes(changelog, tag) {
  if (!/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(tag)) {
    throw new Error('Expected a stable MonPress tag such as v1.2.3.')
  }
  const version = tag.slice(1)
  const headings = [...changelog.matchAll(/^## (.+)\r?$/gm)]
  const matches = headings.filter(match => {
    const heading = /^(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})$/.exec(match[1].trim())
    return heading?.[1] === version
  })
  if (matches.length !== 1) {
    throw new Error('Expected one dated CHANGELOG.md section for ' + version + ' in the tagged commit.')
  }
  const heading = matches[0]
  const next = headings[headings.indexOf(heading) + 1]
  const notes = changelog.slice(heading.index + heading[0].length, next?.index).trim()
  if (!/^- \S/m.test(notes)) throw new Error('The tagged release has no changelog entries.')
  return notes + '\n'
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(taggedReleaseNotes(readFileSync('CHANGELOG.md', 'utf8'), process.argv[2] ?? ''))
}
