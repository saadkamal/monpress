import { describe, expect, it } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { contentPath, inspectPackage, stagePackage } from '../src/migration-package.ts'
import { sha256Hex } from '../src/pack-format.ts'

async function example() {
  const path = 'wp-content/uploads/2026/12/photo.jpg'
  const photo = strToU8('photo bytes')
  const empty = new Uint8Array()
  const manifest = {
    format: 'monpress-migration', version: 1, warnings: [],
    files: [{ path, size: photo.length, sha256: await sha256Hex(photo) }],
    tables: [{ name: 'dx_posts', rowCount: 0, rowsFile: 'data/dx_posts.ndjson', sha256: await sha256Hex(empty) }],
  }
  return { manifest, files: { [path]: photo, 'data/dx_posts.ndjson': empty, 'migration.json': strToU8(JSON.stringify(manifest)) }, path }
}

describe('migration package', () => {
  it('stages declared and checked entries, including empty tables', async () => {
    const { files } = await example()
    const bytes = zipSync(files)
    const staged = new Map<string, Uint8Array>()
    await stagePackage(bytes, inspectPackage(bytes), (name, bytes) => staged.set(name, bytes))
    expect(Object.fromEntries(staged)).toEqual(files)
  })
  it('detects damaged data and refuses incomplete or undeclared packages', async () => {
    const { files, path } = await example()
    const bytes = zipSync({ ...files, [path]: strToU8('other data!') })
    await expect(stagePackage(bytes, inspectPackage(bytes), () => {})).rejects.toThrow(/checksum/)
    expect(() => inspectPackage(zipSync({ ...files, 'data/extra.ndjson': strToU8('') }))).toThrow(/undeclared/)
    expect(() => inspectPackage(zipSync({ 'database.sql': strToU8('') }))).toThrow()
  })
  it('rejects file versus directory collisions before staging', async () => {
    const { files } = await example()
    expect(() => inspectPackage(zipSync({ ...files, 'wp-content/plugins/tool/logo.png': strToU8(''), 'wp-content/plugins/tool/logo.png/nested.php': strToU8('') }))).toThrow(/conflict/)
  })
  it('allows ordinary extension files and media and enforces their separate path rules', () => {
    for (const path of ['themes/child-theme/style.css', 'plugins/hello.php', 'plugins/custom/admin.php', 'uploads/2026/logo.webp']) expect(contentPath('wp-content/' + path)).toBe(true)
    for (const path of ['mu-plugins/platform.php', 'db.php', 'uploads/.htaccess', 'uploads/site.php', 'uploads/site.php.jpg', 'plugins/../db.php', 'uploads/2026/../picture.png']) expect(contentPath('wp-content/' + path)).toBe(false)
  })
})
