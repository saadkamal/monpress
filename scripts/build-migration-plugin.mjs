import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zipSync } from 'fflate'

const plugin = 'migrate-to-monpress'
const root = new URL('../', import.meta.url)
const files = {}
for (const name of ['migrate-to-monpress.php', 'database.php', 'snapshot.php', 'readme.txt']) {
  files[`${plugin}/${name}`] = await readFile(new URL(`migration-plugin/${plugin}/${name}`, root))
}
files[`${plugin}/LICENSE`] = await readFile(new URL('LICENSE', root))
const output = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL(`dist/${plugin}.zip`, root))
await mkdir(dirname(output), { recursive: true })
await writeFile(output, zipSync(files, { level: 9, mtime: new Date(2000, 0, 1) }))
console.log(output)
