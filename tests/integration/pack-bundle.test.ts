/**
 * Integration test: pack a fixture project through the REAL bare-pack JS API
 * (packBundle) and verify the result structurally, through the wrappers
 * writeBundleFile applies, and by executing a converted bundle under a
 * CJS-only module loader (what a JSC/QuickJS worklet effectively is).
 *
 * Nothing here reimplements bare-pack's output — header layout, resolutions
 * and addon hrefs all come from bare-pack itself, so a bare-pack format change
 * breaks this test instead of silently diverging from our assumptions.
 */

import fs from 'fs'
import path from 'path'
import os from 'os'
import { pathToFileURL } from 'url'
import type Bundle from 'bare-bundle'
import { readBundle, writeBundleFile } from '../../src/bundler/bundle-file'
import { packBundle } from '../../src/bundler/pack'
import { discoverLinkedAddons } from '../../src/bundler/linked-addons'

type ModuleFactory = (
  module: { exports: unknown },
  exports: unknown,
  require: (spec: string) => unknown,
  filename: string,
  dirname: string
) => void

function readFile (bundle: Bundle, key: string): string {
  return (bundle.read(key) as unknown as Buffer).toString()
}

/**
 * Minimal CJS-only loader over a bundle: every file loads as CJS regardless
 * of extension, specifiers resolve through the header's resolutions.
 */
function makeLoader (bundle: Bundle): (file: string) => unknown {
  const resolutions = bundle.resolutions as Record<string, Record<string, string>>
  const cache: Record<string, { exports: unknown }> = {}
  const resolve = (spec: string, from: string): string => {
    const viaHeader = resolutions[from]?.[spec]
    if (viaHeader !== undefined) return viaHeader
    if (spec.startsWith('.')) {
      const base = path.posix.join(path.posix.dirname(from), spec)
      for (const cand of [base, `${base}.js`, `${base}.cjs`, `${base}/index.js`]) {
        if (bundle.exists(cand)) return cand
      }
    }
    if (bundle.exists(spec)) return spec
    throw new Error(`Cannot resolve '${spec}' from '${from}'`)
  }
  const requireFile = (file: string): unknown => {
    if (cache[file]) return cache[file].exports
    if (file.endsWith('.json')) {
      cache[file] = { exports: JSON.parse(readFile(bundle, file)) as unknown }
      return cache[file].exports
    }
    const mod: { exports: unknown } = { exports: {} }
    cache[file] = mod
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const fn = new Function('module', 'exports', 'require', '__filename', '__dirname', readFile(bundle, file)) as ModuleFactory
    fn(mod, mod.exports, (s: string) => requireFile(resolve(s, file)), file, path.posix.dirname(file))
    return mod.exports
  }
  return requireFile
}

describe('packBundle against the real bare-pack', () => {
  let tempDir: string
  let projDir: string
  let entry: string
  let trickyJson: string

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wdk-pack-bundle-'))
    projDir = path.join(tempDir, 'proj')
    entry = path.join(projDir, 'entry.js')
    base = pathToFileURL(projDir).href

    // Fixture: CJS entry -> ESM package ("type": "module") -> dynamic import
    // of an .mjs file, plus a native addon package required directly.
    const dep = path.join(projDir, 'node_modules/esm-dep')
    fs.mkdirSync(dep, { recursive: true })
    fs.writeFileSync(path.join(dep, 'package.json'), JSON.stringify({
      name: 'esm-dep', version: '1.0.0', type: 'module', main: 'index.js'
    }, null, 2))
    fs.writeFileSync(path.join(dep, 'index.js'),
      "export async function lazy () { return (await import('./extra.mjs')).default }\n" +
      'export const value = 42\n')
    fs.writeFileSync(path.join(dep, 'extra.mjs'), "export default 'extra-loaded'\n")

    // JSON fixture: numbers and key order that JSON.parse/stringify would rewrite.
    trickyJson = '{\n  "137": 1,\n  "1": 2,\n  "big": 1e400,\n  "neg": -0,\n  "s": "a b\\nc",\n  "dup": 1,\n  "dup": 2\n}\n'
    fs.writeFileSync(path.join(projDir, 'data.json'), trickyJson)
    fs.writeFileSync(path.join(projDir, 'bad.json'), '{"a": 1,}\n')

    const native = path.join(projDir, 'node_modules/native-dep')
    fs.mkdirSync(native, { recursive: true })
    fs.writeFileSync(path.join(native, 'package.json'), JSON.stringify({
      name: 'native-dep', version: '1.2.3', addon: true, main: 'index.js'
    }))
    fs.writeFileSync(path.join(native, 'index.js'), 'module.exports = require.addon()\n')

    fs.writeFileSync(entry,
      "const dep = require('esm-dep')\n" +
      "exports.dep = dep\n" +
      "exports.data = require('./data.json')\n" +
      "exports.loadNative = () => require('native-dep')\n")
  })

  afterAll(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const hosts = ['ios-arm64', 'android-arm64']
  let base: string

  describe('with convertEsmToCjs on', () => {
    it('should pack a CJS-only bundle under .js keys that executes', async () => {
      // Act
      const result = await packBundle({ entry, packOptions: { base, hosts, linked: true }, convertEsmToCjs: true })

      // Assert — keys, header, counters
      const keys = [...result.bundle.keys()]
      expect(keys).toContain('/node_modules/esm-dep/extra.js')
      expect(keys.some(k => k.endsWith('.mjs'))).toBe(false)
      expect(JSON.parse(readFile(result.bundle, '/node_modules/esm-dep/package.json'))).not.toHaveProperty('type')
      expect(result.bundle.main).toBe('/entry.js')
      expect(result.esmToCjs).toEqual({ converted: 4, packagesPatched: 1 })
      expect(result.files).toBe(keys.length)
      expect(result.hosts).toEqual(hosts)

      // Assert — no ESM syntax survives
      for (const key of keys.filter(k => /\.(js|cjs)$/.test(k))) {
        const code = readFile(result.bundle, key)
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        expect(() => new Function(code)).not.toThrow()
        expect(code).not.toMatch(/[^.\w]import\s*\(/)
      }

      // Assert — the converted graph runs under a CJS-only loader, across the former .mjs
      const requireFile = makeLoader(result.bundle)
      const exported = requireFile(result.bundle.main!) as { dep: { value: number, lazy: () => Promise<string> } }
      expect(exported.dep.value).toBe(42)
      await expect(exported.dep.lazy()).resolves.toBe('extra-loaded')
    })

    it('should stamp a content-hash id that only changes with the content', async () => {
      // Act
      const a = await packBundle({ entry, packOptions: { base, hosts, linked: true }, convertEsmToCjs: true })
      const b = await packBundle({ entry, packOptions: { base, hosts, linked: true }, convertEsmToCjs: true })
      const readable = await packBundle({ entry, packOptions: { base, hosts, linked: true }, convertEsmToCjs: true, minify: false })

      // Assert
      expect(a.id).toMatch(/^[0-9a-f]{64}$/)
      expect(a.bundle.id).toBe(a.id)
      expect(b.id).toBe(a.id)
      expect(readable.id).not.toBe(a.id)

      // Minify: false keeps names and line structure in the converted output
      const readableDep = readFile(readable.bundle, '/node_modules/esm-dep/index.js')
      expect(readableDep).toContain('async function lazy')
      expect(readableDep).toContain('const value = 42')
      expect(readableDep).not.toBe(readFile(a.bundle, '/node_modules/esm-dep/index.js'))
    })
  })

  describe('with convertEsmToCjs off', () => {
    it('should keep ES modules verbatim when minify is off', async () => {
      // Act
      const result = await packBundle({ entry, packOptions: { base, hosts, linked: true }, minify: false })

      // Assert
      expect([...result.bundle.keys()]).toContain('/node_modules/esm-dep/extra.mjs')
      expect(readFile(result.bundle, '/node_modules/esm-dep/extra.mjs')).toBe("export default 'extra-loaded'\n")
      expect((JSON.parse(readFile(result.bundle, '/node_modules/esm-dep/package.json')) as { type?: string }).type).toBe('module')
      expect(result.esmToCjs).toBeNull()
    })
  })

  describe('with minify', () => {
    it('should minify every JavaScript file for every host when convertEsmToCjs is off', async () => {
      // Act
      const minified = await packBundle({ entry, packOptions: { base, hosts, linked: true } })
      const readable = await packBundle({ entry, packOptions: { base, hosts, linked: true }, minify: false })

      // Assert — the code shrinks, exported names survive, and the hash follows
      const minifiedEntry = readFile(minified.bundle, '/entry.js')
      const readableEntry = readFile(readable.bundle, '/entry.js')
      expect(minifiedEntry.length).toBeLessThan(readableEntry.length)
      expect(minifiedEntry).toContain('exports.dep')
      expect(minified.id).not.toBe(readable.id)

      const minifiedDep = readFile(minified.bundle, '/node_modules/esm-dep/index.js')
      expect(minifiedDep).toContain('export')
      expect(minifiedDep.length).toBeLessThan(readFile(readable.bundle, '/node_modules/esm-dep/index.js').length)
    })

    it('should compact JSON when minifying and keep it when not', async () => {
      // Act
      const minified = await packBundle({ entry, packOptions: { base, hosts, linked: true } })
      const readable = await packBundle({ entry, packOptions: { base, hosts, linked: true }, minify: false })

      // Assert — same data, only the whitespace differs
      const minifiedPkg = readFile(minified.bundle, '/node_modules/esm-dep/package.json')
      const readablePkg = readFile(readable.bundle, '/node_modules/esm-dep/package.json')
      expect(JSON.parse(minifiedPkg)).toEqual(JSON.parse(readablePkg))
      expect(minifiedPkg).not.toMatch(/\n/)
      expect(readablePkg).toMatch(/\n/)
    })

    it('should preserve JSON numbers, key order and strings when compacting', async () => {
      // Act
      const minified = await packBundle({ entry, packOptions: { base, hosts, linked: true } })
      const readable = await packBundle({ entry, packOptions: { base, hosts, linked: true }, minify: false })

      // Assert — whitespace goes, the data stays byte-faithful
      expect(readFile(readable.bundle, '/data.json')).toBe(trickyJson)
      expect(readFile(minified.bundle, '/data.json')).toBe('{"137":1,"1":2,"big":1e400,"neg":-0,"s":"a b\\nc","dup":1,"dup":2}')
    })

    it('should leave invalid JSON unchanged', async () => {
      // Arrange
      const badEntry = path.join(projDir, 'bad-entry.js')
      fs.writeFileSync(badEntry, "module.exports = require('./bad.json')\n")

      // Act
      const result = await packBundle({ entry: badEntry, packOptions: { base, hosts, linked: true } })

      // Assert
      expect(readFile(result.bundle, '/bad.json')).toBe('{"a": 1,}\n')
    })
  })

  describe('addon resolution', () => {
    it('should record linked: addon hrefs per host family by default', async () => {
      // Act
      const result = await packBundle({ entry, packOptions: { base, hosts, linked: true } })

      // Assert
      expect(result.addons).toEqual([
        'linked:libnative-dep.1.2.3.so',
        'linked:native-dep.1.2.3.framework/native-dep.1.2.3'
      ])
      expect(result.bundle.addons).toEqual(result.addons)
    })

    it('should resolve an addon listed in builtins to a builtin: href instead of linking it', async () => {
      // Act
      const result = await packBundle({ entry, packOptions: { base, hosts, linked: true, builtins: [{ addon: 'native-dep' }] } })

      // Assert — the href carries the packed package's version: the host must embed that one
      expect(result.addons).toEqual(['builtin:native-dep@1.2.3'])
      // The addon's JavaScript is still packed; only the native part comes from the host.
      expect([...result.bundle.keys()]).toContain('/node_modules/native-dep/index.js')
      // Nothing is left for bare-link to produce.
      expect(discoverLinkedAddons(result.bundle, projDir)).toEqual([])
    })
  })

  describe('resolution failures', () => {
    it('should surface bare-pack\'s MODULE_NOT_FOUND error with the specifier and the importing module', async () => {
      // Arrange
      const broken = path.join(projDir, 'broken.js')
      fs.writeFileSync(broken, "require('not-installed-pkg')\n")

      // Act
      const error = await packBundle({ entry: broken, packOptions: { base, hosts, linked: true } }).then(() => null, (e: unknown) => e as { code: string, specifier: string, referrer: URL, message: string })

      // Assert
      expect(error).not.toBeNull()
      expect(error!.code).toBe('MODULE_NOT_FOUND')
      expect(error!.specifier).toBe('not-installed-pkg')
      expect(String(error!.referrer)).toBe(pathToFileURL(broken).href)
      expect(error!.message).toContain("Cannot find module 'not-installed-pkg'")
    })

    it('should record a deferred specifier instead of failing', async () => {
      // Arrange
      const deferring = path.join(projDir, 'deferring.js')
      fs.writeFileSync(deferring, "module.exports = () => require('optional-peer')\n")

      // Act
      const result = await packBundle({ entry: deferring, packOptions: { base, hosts, linked: true, defer: ['optional-peer'] } })

      // Assert
      const resolutions = result.bundle.resolutions as Record<string, Record<string, string>>
      expect(resolutions['/deferring.js']['optional-peer']).toBe('deferred:optional-peer')
    })
  })

  describe('conversion failures', () => {
    const tlaDep = (): void => {
      const dep = path.join(projDir, 'node_modules/tla-dep')
      fs.mkdirSync(dep, { recursive: true })
      fs.writeFileSync(path.join(dep, 'package.json'), JSON.stringify({ name: 'tla-dep', version: '1.0.0', type: 'module', main: 'index.js' }))
      fs.writeFileSync(path.join(dep, 'index.js'), "export const ready = true\nawait Promise.resolve()\n")
    }

    it('should fail the pack with esbuild\'s error naming the file, line and cause', async () => {
      // Arrange: top-level await has no CommonJS lowering for the es2020 target
      tlaDep()
      const tlaEntry = path.join(projDir, 'tla-entry.js')
      fs.writeFileSync(tlaEntry, "module.exports = require('tla-dep')\n")

      // Act
      const act = packBundle({ entry: tlaEntry, packOptions: { base, hosts, linked: true }, convertEsmToCjs: true })

      // Assert
      await expect(act).rejects.toThrow(
        `${path.join(projDir, 'node_modules/tla-dep/index.js')}:2:0: ERROR: Top-level await is not available in the configured target environment ("es2020" + 1 override)`
      )
    })

    it('should report the conversion failure of a module before resolving its own imports', async () => {
      // Arrange: the module both fails to convert and imports something that does not resolve
      const dep = path.join(projDir, 'node_modules/tla-missing-dep')
      fs.mkdirSync(dep, { recursive: true })
      fs.writeFileSync(path.join(dep, 'package.json'), JSON.stringify({ name: 'tla-missing-dep', version: '1.0.0', type: 'module', main: 'index.js' }))
      fs.writeFileSync(path.join(dep, 'index.js'), "import 'not-installed-anywhere'\nawait Promise.resolve()\nexport const x = 1\n")
      const bothEntry = path.join(projDir, 'tla-and-missing.js')
      fs.writeFileSync(bothEntry, "module.exports = require('tla-missing-dep')\n")

      // Act
      const act = packBundle({ entry: bothEntry, packOptions: { base, hosts, linked: true }, convertEsmToCjs: true })

      // Assert
      await expect(act).rejects.toThrow(/tla-missing-dep\/index\.js:2:0: ERROR: Top-level await/)
      await expect(act).rejects.not.toMatchObject({ code: 'MODULE_NOT_FOUND' })
    })
  })

  describe('writeBundleFile', () => {
    const cases: Array<{ outName: string, expectedPrefix: string }> = [
      { outName: 'raw.bundle', expectedPrefix: '' },
      { outName: 'app.bundle.js', expectedPrefix: 'module.exports = "' },
      { outName: 'app.bundle.cjs', expectedPrefix: 'module.exports = "' },
      { outName: 'app.bundle.mjs', expectedPrefix: 'export default "' },
      { outName: 'app.bundle.json', expectedPrefix: '"' }
    ]

    it.each(cases)('should write $outName in the wrapper bare-pack uses for that extension and read it back', async ({ outName, expectedPrefix }) => {
      // Arrange
      const { bundle } = await packBundle({ entry, packOptions: { base, hosts, linked: true }, convertEsmToCjs: true })
      const out = path.join(projDir, 'out', outName)

      // Act
      const written = writeBundleFile(out, bundle)

      // Assert
      const onDisk = fs.readFileSync(out)
      expect(onDisk.equals(written)).toBe(true)
      expect(onDisk.subarray(0, expectedPrefix.length).toString()).toBe(expectedPrefix)
      const reread = readBundle(out)
      expect([...reread.keys()].sort()).toEqual([...bundle.keys()].sort())
      expect(reread.id).toBe(bundle.id)
      expect(Buffer.from(reread.toBuffer()).equals(Buffer.from(bundle.toBuffer()))).toBe(true)
    })
  })
})
