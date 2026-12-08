import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'

try {
  writeFileSync('.dev.vars', 'SITE_SECRET=' + randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 })
  console.log('Created .dev.vars for the local site.')
} catch (error) {
  if (error.code !== 'EEXIST') throw error
  console.log('Using the existing .dev.vars.')
}
