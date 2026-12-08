import { URL } from 'node:url'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { Codec, decodePack, encodePack, readPackFile } from '../src/pack-format.ts'
import { persistable, type SqlLike } from '../src/file-store.ts'
import { memoryPack, PACK_PART_BYTES, PackStore } from '../src/pack-store.ts'
import { StaticIndex } from '../src/static-files.ts'
import { signToken, verifyToken, wordpressSalts } from '../src/tokens.ts'
import { frameSafeCookie, previewLink } from '../src/cookies.ts'
import { PHP_RELEASE, PHP_WASM_MODULE, phpReleaseAtLeast } from '../src/php-release.ts'
import { phpIniEntries, SESSION_FUNCTIONS } from '../src/php-ini.ts'
import { projectCodePath } from '../src/paths.ts'
import { strictlyIncreasing, withMovingClock } from '../src/moving-clock.ts'

const bytes = (text: string) => new TextEncoder().encode(text)

describe('packs', () => {
  it('round-trips every file, compressed or stored', () => {
    const big = bytes('<?php\n' + 'echo "WordPress";\n'.repeat(400))
    const tiny = bytes('<?php')
    const binary = crypto.getRandomValues(new Uint8Array(4096))
    const pack = decodePack(
      encodePack({ kind: 'plugin', slug: 'demo', version: '1.0', files: new Map([['demo/demo.php', big], ['demo/a.php', tiny], ['demo/img/x.bin', binary]]), dirs: ['demo/empty'] }),
    )
    expect(pack.index.dirs).toEqual(['demo', 'demo/empty', 'demo/img'])
    const byPath = new Map(pack.index.files.map((entry) => [entry[0], entry]))
    expect(byPath.get('demo/demo.php')![4]).toBe(Codec.Deflate)
    expect(byPath.get('demo/a.php')![4]).toBe(Codec.Stored)
    expect(byPath.get('demo/img/x.bin')![4]).toBe(Codec.Stored)
    expect(readPackFile(pack, byPath.get('demo/demo.php')!)).toEqual(big)
    expect(readPackFile(pack, byPath.get('demo/a.php')!)).toEqual(tiny)
    expect(readPackFile(pack, byPath.get('demo/img/x.bin')!)).toEqual(binary)
  })

  it('is deterministic', () => {
    const files = () => new Map([['b.php', bytes('b')], ['a.php', bytes('a'.repeat(200))]])
    expect(encodePack({ kind: 'core', slug: 'wordpress', version: '1', files: files() })).toEqual(encodePack({ kind: 'core', slug: 'wordpress', version: '1', files: files() }))
  })

  it('refuses paths that could escape the mount point', () => {
    for (const path of ['../evil.php', '/abs.php', 'a//b.php', 'a/./b.php']) {
      expect(() => encodePack({ kind: 'plugin', slug: 'x', version: '1', files: new Map([[path, bytes('x')]]) })).toThrow(/Unsafe path/)
    }
  })

  it('refuses something that is not a pack', () => {
    expect(() => decodePack(bytes('PK\u0003\u0004 not a pack'))).toThrow(/Not a MonPress pack/)
  })
})

/** Durable Object SQL, as far as the stores use it, over Node's own SQLite. */
async function sqlite(): Promise<SqlLike> {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  return {
    exec(query: string, ...bindings: unknown[]) {
      const statement = db.prepare(query)
      const rows = /^\s*select/i.test(query) ? (statement.all(...(bindings as never[])) as Record<string, unknown>[]) : (statement.run(...(bindings as never[])), [])
      return { toArray: () => rows }
    },
  }
}

async function streamed(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

describe('packs in the site\'s storage', { timeout: 30_000 }, () => {
  // Larger than one stored part, and incompressible, so it is stored in several parts as it is.
  const noise = new Uint8Array(PACK_PART_BYTES * 2 + 12345)
  for (let i = 0; i < noise.length; i += 65536) crypto.getRandomValues(noise.subarray(i, Math.min(noise.length, i + 65536)))
  // Compresses to several parts as well (a 13 MB core script compresses to 3.8 MB).
  const script = bytes(Array.from({ length: 300000 }, (_, i) => `var a${i}=${(i * 2654435761) % 1000003};`).join('\n'))
  const php = bytes('<?php\n' + 'echo "WordPress";\n'.repeat(400))
  // Built once: compressing a few MB at level 9 takes seconds on a CI runner (the 5 s test timeout, 20 November 2026).
  const built = encodePack({ kind: 'core', slug: 'wordpress', version: '7', files: new Map([['wp-includes/js/big.min.js', script], ['wp-includes/images/noise.png', noise], ['index.php', php], ['empty.txt', new Uint8Array(0)]]) })
  const packBytes = () => built

  it('reads back every file, from PHP (whole) and for a browser (streamed), across parts', async () => {
    const store = new PackStore(await sqlite())
    const bytesIn = packBytes()
    expect(store.has('core/a.mpk')).toBe(false)
    store.import('core/a.mpk', bytesIn)
    expect(store.has('core/a.mpk')).toBe(true)
    expect(store.size()).toBe(bytesIn.length)
    const pack = store.open('core/a.mpk')
    const byPath = new Map(pack.index.files.map((entry) => [entry[0], entry]))
    expect(byPath.get('wp-includes/js/big.min.js')![3]).toBeGreaterThan(PACK_PART_BYTES)
    for (const [path, original] of [['wp-includes/js/big.min.js', script], ['wp-includes/images/noise.png', noise], ['index.php', php], ['empty.txt', new Uint8Array(0)]] as const) {
      expect(pack.read(byPath.get(path)!)).toEqual(original)
      expect(await streamed(pack.stream(byPath.get(path)!))).toEqual(original)
    }
  })

  it('keeps only the packs the site runs', async () => {
    const store = new PackStore(await sqlite())
    store.import('core/old.mpk', packBytes())
    store.import('core/new.mpk', packBytes())
    expect(store.retain(['core/new.mpk'])).toBe(1)
    expect(store.has('core/old.mpk')).toBe(false)
    expect(() => store.open('core/old.mpk')).toThrow(/not in this site's storage/)
    expect(store.open('core/new.mpk').index.files.length).toBe(4)
  })

  it('imports a pack all at once or not at all', async () => {
    const sql = await sqlite()
    let failNext = true
    const store = new PackStore(sql, (work) => {
      sql.exec('SAVEPOINT pack')
      try {
        const out = work()
        if (failNext) throw new Error('storage failed')
        sql.exec('RELEASE pack')
        return out
      } catch (error) {
        sql.exec('ROLLBACK TO pack')
        sql.exec('RELEASE pack')
        throw error
      }
    })
    expect(() => store.import('core/a.mpk', packBytes())).toThrow(/storage failed/)
    expect(store.has('core/a.mpk')).toBe(false)
    expect(sql.exec('SELECT COUNT(*) AS n FROM mp_pack_parts').toArray()[0]!.n).toBe(0)
    failNext = false
    store.import('core/a.mpk', packBytes())
    expect(store.has('core/a.mpk')).toBe(true)
  })

  it('serves a browser the same bytes from storage as from memory', async () => {
    const store = new PackStore(await sqlite())
    store.import('core/a.mpk', packBytes())
    const index = new StaticIndex()
    index.add(store.open('core/a.mpk'), '')
    const fromMemory = new StaticIndex()
    fromMemory.add(memoryPack(decodePack(packBytes())), '')
    for (const path of ['/wp-includes/js/big.min.js', '/wp-includes/images/noise.png']) {
      const a = index.response(path, 'GET')!
      const b = fromMemory.response(path, 'GET')!
      expect(a.headers.get('content-length')).toBe(b.headers.get('content-length'))
      expect(new Uint8Array(await a.arrayBuffer())).toEqual(new Uint8Array(await b.arrayBuffer()))
    }
    expect(index.response('/index.php', 'GET')).toBeNull()
  })
})

describe('what a request may save', () => {
  it('saves data: the database, uploads, translations', () => {
    expect(persistable('/wordpress/wp-content/database/.ht.0123/.ht.sqlite')).toBe(true)
    expect(persistable('/wordpress/wp-content/uploads/2026/11/photo.jpg')).toBe(true)
    expect(persistable('/wordpress/wp-content/languages/ja.mo')).toBe(true)
    expect(persistable('/wordpress/wp-content/languages/ja.l10n.php')).toBe(true)
  })

  it('never saves code a request wrote', () => {
    expect(persistable('/wordpress/wp-content/uploads/2026/11/shell.php')).toBe(false)
    expect(persistable('/wordpress/wp-content/uploads/x.phtml')).toBe(false)
    expect(persistable('/wordpress/wp-content/uploads/x.phar')).toBe(false)
    expect(persistable('/wordpress/wp-content/uploads/x.php7')).toBe(false)
    expect(persistable('/wordpress/wp-content/uploads/.htaccess')).toBe(false)
    expect(persistable('/wordpress/wp-content/uploads/.user.ini')).toBe(false)
    expect(persistable('/wordpress/wp-content/uploads/fake.l10n.php')).toBe(false)
    expect(persistable('/wordpress/wp-content/database/db-path.php')).toBe(false)
  })
})

describe('tokens', () => {
  const secret = 'test-secret'
  const exp = Math.floor(Date.now() / 1000) + 60

  it('verifies a token for its site and purpose only', async () => {
    const token = await signToken(secret, { p: 'login', s: 'site-a', exp, u: 'owner' })
    expect((await verifyToken(secret, token, 'login', 'site-a'))?.u).toBe('owner')
    expect(await verifyToken(secret, token, 'ops', 'site-a')).toBeNull()
    expect(await verifyToken(secret, token, 'login', 'site-b')).toBeNull()
    expect(await verifyToken('other-secret', token, 'login', 'site-a')).toBeNull()
  })

  it('only treats an omitted WordPress login as the owner', async () => {
    const claims = { p: 'login' as const, s: 'site-a', exp }
    const verify = async (user: unknown) => verifyToken(secret, await signToken(secret, { ...claims, u: user as string }), 'login', 'site-a')
    expect(await verify(undefined)).toEqual(claims)
    expect((await verify('0'))?.u).toBe('0')
    for (const subject of ['', ' ', ' admin ', null, false, 0, [], {}]) {
      expect(await verify(subject)).toBeNull()
    }
  })

  it('refuses expired and tampered tokens', async () => {
    expect(await verifyToken(secret, await signToken(secret, { p: 'ops', s: 's', exp: Math.floor(Date.now() / 1000) - 1 }), 'ops', 's')).toBeNull()
    const token = await signToken(secret, { p: 'ops', s: 's', exp })
    const [body, signature] = token.split('.')
    const forgedBody = btoa(JSON.stringify({ p: 'ops', s: 's', exp: exp + 9999 })).replace(/=+$/, '')
    expect(await verifyToken(secret, `${forgedBody}.${signature}`, 'ops', 's')).toBeNull()
    expect(await verifyToken(secret, `${body}.${signature}.extra`, 'ops', 's')).toBeNull()
    expect(await verifyToken(secret, '', 'ops', 's')).toBeNull()
  })

  it('derives eight distinct salts per secret', async () => {
    const a = await wordpressSalts('one')
    const b = await wordpressSalts('two')
    expect(Object.keys(a)).toHaveLength(8)
    expect(new Set(Object.values(a)).size).toBe(8)
    expect(a.AUTH_KEY).not.toBe(b.AUTH_KEY)
  })
})

describe('cookies inside a frame', () => {
  it('adds Secure, SameSite=None and Partitioned to WordPress cookies', () => {
    expect(frameSafeCookie('wordpress_logged_in_x=v; path=/; HttpOnly')).toBe('wordpress_logged_in_x=v; path=/; HttpOnly; Secure; SameSite=None; Partitioned')
  })

  it('leaves a cookie that chose its own SameSite alone', () => {
    expect(frameSafeCookie('a=b; Secure; SameSite=Strict')).toBe('a=b; Secure; SameSite=Strict')
  })
})

describe('the PHP release', () => {
  it('is the one php-runtime.ts loads, and the one installed', () => {
    const folder = PHP_RELEASE.replace(/\./g, '_')
    expect(readFileSync(new URL('../src/php-runtime.ts', import.meta.url), 'utf8')).toContain(`@php-wasm/web-8-3/jspi/${folder}/php_8_3.wasm`)
    const wasm = readFileSync(new URL(`../node_modules/@php-wasm/web-8-3/jspi/${folder}/php_8_3.wasm`, import.meta.url))
    expect(PHP_WASM_MODULE).toBe(`${createHash('sha1').update(wasm).digest('hex')}-php_8_3.wasm`)
  })

  it('compares releases part by part', () => {
    expect(phpReleaseAtLeast('8.3.36', '8.3.37')).toBe(false)
    expect(phpReleaseAtLeast('8.3.37', '8.3.37')).toBe(true)
    expect(phpReleaseAtLeast('8.3.100', '8.3.37')).toBe(true)
    expect(phpReleaseAtLeast('8.4.0', '8.3.37')).toBe(true)
    expect(phpReleaseAtLeast('8.2.99', '8.3.37')).toBe(false)
    expect(phpReleaseAtLeast('not-a-version', '8.3.37')).toBe(false)
  })
})

describe('PHP sessions', () => {
  it('are off by default', () => {
    const ini = phpIniEntries()
    for (const name of SESSION_FUNCTIONS) expect(ini.disable_functions!.split(',')).toContain(name)
    expect(ini['session.auto_start']).toBe('0')
  })

  it('stay off whatever a site\'s tuning disables or turns on', () => {
    const ini = phpIniEntries(JSON.stringify({ disable_functions: 'exec', 'session.auto_start': '1', memory_limit: '256M' }))
    expect(ini.disable_functions!.split(',')).toEqual(expect.arrayContaining(['exec', ...SESSION_FUNCTIONS]))
    expect(ini['session.auto_start']).toBe('0')
    expect(ini.memory_limit).toBe('256M')
  })
})

describe('preview links', () => {
  const at = (address: string) => previewLink(new URL(address))

  it('takes the page added after the token as the page to open', () => {
    expect(at('https://s.example/_monpress/preview/abc.def')).toEqual({ token: 'abc.def', location: '/' })
    expect(at('https://s.example/_monpress/preview/abc.def/')).toEqual({ token: 'abc.def', location: '/' })
    expect(at('https://s.example/_monpress/preview/abc.def/about/?x=1')).toEqual({ token: 'abc.def', location: '/about/?x=1' })
  })

  it('still reads the older query form, with or without a page added to the token', () => {
    expect(at('https://s.example/about/?monpress_preview=abc.def&x=1')).toEqual({ token: 'abc.def', location: '/about/?x=1' })
    expect(at('https://s.example/?monpress_preview=abc.def/')).toEqual({ token: 'abc.def', location: '/' })
    expect(at('https://s.example/?monpress_preview=abc.def/shop/')).toEqual({ token: 'abc.def', location: '/shop/' })
  })

  it('never sends anyone to another site', () => {
    expect(at('https://s.example/_monpress/preview/abc.def//evil.example/')?.location).toBe('/evil.example/')
    expect(at('https://s.example/?monpress_preview=abc.def//evil.example')?.location).toBe('/evil.example')
    expect(at('https://s.example/?monpress_preview=abc.def/%5Cevil.example')?.location).toBe('/evil.example')
  })

  it('is not a preview link without a token', () => {
    expect(at('https://s.example/about/')).toBeNull()
  })
})

describe('project code paths', () => {
  it('accepts a theme or plugin file', () => {
    expect(projectCodePath('themes/my-site/style.css')).toBe('themes/my-site/style.css')
    expect(projectCodePath('/plugins/my-site/my-site.php')).toBe('plugins/my-site/my-site.php')
  })

  it('refuses anything else', () => {
    for (const path of ['themes/../wp-config.php', 'mu-plugins/x.php', 'themes/a/../../b.php', 'uploads/x.php', 'themes/', '../themes/a/b', 'themes/a/./b.php']) {
      expect(projectCodePath(path)).toBeNull()
    }
  })
})

describe('mail', async () => {
  const { mailPayload } = await import('../src/mail.ts')
  it('sends plain text by default and keeps the reply-to address', () => {
    expect(mailPayload({ to: ['Ana <ana@example.com>'], subject: 'Hi', message: 'Hello', headers: ['Reply-To: Bob <bob@example.com>'], fromName: 'Site' })).toEqual({
      to: ['ana@example.com'],
      subject: 'Hi',
      text: 'Hello',
      replyTo: 'bob@example.com',
      fromName: 'Site',
    })
  })

  it('sends HTML when wp_mail was given an HTML content type', () => {
    expect(mailPayload({ to: 'ana@example.com', subject: 'Hi', message: '<p>Hello</p>', headers: ['Content-Type: text/html; charset=UTF-8', 'From: "The Shop" <shop@example.com>'] })).toEqual({
      to: ['ana@example.com'],
      subject: 'Hi',
      html: '<p>Hello</p>',
      fromName: 'The Shop',
    })
  })
})

describe("PHP's clock under Cloudflare's still clock", () => {
  it('never reads the same time twice, and follows the real clock once it moves past', () => {
    let real = 1000
    const now = strictlyIncreasing(() => real)
    const first = now()
    const second = now()
    const third = now()
    expect(first).toBe(1000)
    expect(second).toBeGreaterThan(first)
    expect(third).toBeGreaterThan(second)
    real = 1005
    expect(now()).toBe(1005)
  })

  it("gives PHP's gettimeofday a different microsecond on every read (uniqid waits for one)", () => {
    const memory = new WebAssembly.Memory({ initial: 1 })
    const imports = withMovingClock({ env: { emscripten_date_now: () => 0, emscripten_get_now: () => 0, other: () => 7 }, wasi_snapshot_preview1: { clock_time_get: () => 52 } }, () => memory.buffer)
    const clockTimeGet = (imports.wasi_snapshot_preview1 as Record<string, (...a: unknown[]) => number>).clock_time_get!
    const read = () => {
      expect(clockTimeGet(0, 0n, 64)).toBe(0)
      return new BigInt64Array(memory.buffer, 64, 1)[0]!
    }
    const micro = new Set<bigint>()
    for (let i = 0; i < 1000; i++) micro.add(read() / 1000n)
    expect(micro.size).toBe(1000)
    expect(clockTimeGet(9, 0n, 64)).toBe(28)
    expect((imports.env as Record<string, () => number>).other!()).toBe(7)
  })
})
