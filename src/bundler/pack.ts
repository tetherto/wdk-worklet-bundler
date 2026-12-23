/**
 * Pack a worklet module graph into a bare-bundle Bundle with bare-pack's
 * `pack()` API, optionally converting ES modules to CommonJS while the graph
 * is read, and stamp the bundle id. Writing the bundle to disk in its output
 * wrapper is bundle-file.ts's job.
 */

import path from 'path'
import { fileURLToPath, pathToFileURL } from 'url'
import type Bundle from 'bare-bundle'
import type { PackOptions } from 'bare-pack'
import { transformSync } from 'esbuild'
import { isJavaScriptPath, stripModuleType, transformEsmToCjs } from './esm-to-cjs'

/** A module specifier, optionally nested under resolution conditions (bare-module-resolve's shape, via bare-pack's typings). */
export type ConditionalSpecifier = NonNullable<PackOptions['builtins']>[number]

/**
 * bare-pack's own options, forwarded to `pack()` verbatim. `resolve` and
 * `aliases` are set by packBundle. `defer` — specifiers bare-pack records as
 * `deferred:` URLs for the runtime to resolve instead of resolving them at
 * pack time — is consumed by bare-module-resolve but missing from the
 * upstream typings, so it is declared here.
 */
export type BarePackOptions = Omit<PackOptions, 'resolve' | 'aliases'> & { defer?: string[] }

export interface PackBundleOptions {
  /** Absolute path of the entry module. */
  entry: string
  /** Options for bare-pack: at least `base` (file URL of the project root) and `hosts`. */
  packOptions: BarePackOptions
  /**
   * Convert ES modules to CommonJS while packing and store former `.mjs`
   * modules under `.js` keys, for engines whose Bare port can't load ESM
   * (JSC, QuickJS). Defaults to false.
   */
  convertEsmToCjs?: boolean
  /** Minify JavaScript sources and compact JSON while packing. Defaults to true. */
  minify?: boolean
}

export interface EsmToCjsStats {
  /** JavaScript modules rewritten to CommonJS. */
  converted: number
  /** package.json files that lost `"type": "module"`. */
  packagesPatched: number
}

export interface PackBundleResult {
  /** The packed bundle, keys relative to `packOptions.base`, header id stamped. */
  bundle: Bundle
  /** Hex content hash of the bundle (bare-bundle-id), also set on the header. */
  id: string
  /** Hosts the bundle was packed for, as passed in `packOptions.hosts`. */
  hosts: string[]
  /** Addon hrefs recorded in the header (`linked:` or `builtin:` URLs). */
  addons: string[]
  /** Number of files in the bundle. */
  files: number
  /** Conversion counters, or null when `convertEsmToCjs` was off. */
  esmToCjs: EsmToCjsStats | null
}

type ReadModule = (url: URL) => Promise<Buffer | null>
type ListPrefix = (url: URL) => AsyncIterable<URL>
type BarePack = (
  entry: URL,
  opts: BarePackOptions & { resolve: unknown, aliases?: PackOptions['aliases'] },
  readModule: ReadModule,
  listPrefix: ListPrefix
) => Promise<Bundle>

// Loaded with require and typed locally: bare-pack and bare-bundle-id declare
// their URL and Buffer parameters with bare-url and bare-buffer, which Node's
// URL and Buffer do not satisfy; bare-pack/fs ships no typings and
// bare-module-traverse's typings omit `resolve`.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pack = require('bare-pack') as BarePack
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { readModule: readModuleFromDisk, listPrefix } = require('bare-pack/fs') as { readModule: ReadModule, listPrefix: ListPrefix }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolve: traverseResolve } = require('bare-module-traverse') as { resolve: { bare: unknown } }
// eslint-disable-next-line @typescript-eslint/no-require-imports
const bundleId = require('bare-bundle-id') as (bundle: Bundle) => Buffer

/**
 * Pack the module graph rooted at `options.entry`.
 *
 * @throws {Error} Whatever bare-pack throws: a bare-module-traverse error
 *   with a `code` such as `MODULE_NOT_FOUND` (with `specifier` and
 *   `referrer`), or esbuild's TransformFailure for the first module that
 *   cannot be converted (`convertEsmToCjs`) or minified (`minify`), naming
 *   the file.
 */
export async function packBundle (options: PackBundleOptions): Promise<PackBundleResult> {
  const { entry, packOptions, convertEsmToCjs = false, minify = true } = options

  const stats: EsmToCjsStats = { converted: 0, packagesPatched: 0 }
  const readModule = (convertEsmToCjs || minify)
    ? transformingReadModule(stats, convertEsmToCjs, minify)
    : readModuleFromDisk

  const bundle = await pack(pathToFileURL(entry), {
    ...packOptions,
    resolve: traverseResolve.bare,
    // Converted .mjs modules are CommonJS now; storing them under .js keys
    // makes Bare pick the CJS loader by extension, with no runtime patch.
    ...(convertEsmToCjs ? { aliases: { '.mjs': '.js' } } : {})
  }, readModule, listPrefix)

  const id = Buffer.from(bundleId(bundle)).toString('hex')
  bundle.id = id

  return {
    bundle,
    id,
    hosts: packOptions.hosts ?? [],
    addons: [...bundle.addons],
    files: [...bundle.keys()].length,
    esmToCjs: convertEsmToCjs ? stats : null
  }
}

/**
 * readModule that applies the configured transforms to each file as bare-pack
 * reads it: minifies every JavaScript module and compacts JSON when `minify`
 * is on, and additionally converts JavaScript to CommonJS and strips
 * `"type": "module"` from package manifests when `convertEsmToCjs` is on.
 * bare-pack ≥ 2.2 memoizes reads, so each file is transformed once however
 * many hosts are packed. A file that cannot be transformed fails the pack
 * right there.
 */
function transformingReadModule (stats: EsmToCjsStats, convertEsmToCjs: boolean, minify: boolean): ReadModule {
  return async (url) => {
    const source = await readModuleFromDisk(url)
    if (source === null) return null

    const filePath = fileURLToPath(url)
    if (isJavaScriptPath(filePath)) {
      if (convertEsmToCjs) {
        const code = transformEsmToCjs(source.toString(), { minify, sourcefile: filePath })
        stats.converted++
        return Buffer.from(code)
      }
      return minify ? Buffer.from(minifyJavaScript(source.toString(), filePath)) : source
    }
    if (filePath.endsWith(`${path.sep}package.json`)) {
      if (convertEsmToCjs) {
        let patched: string | null
        try {
          patched = stripModuleType(source.toString())
        } catch (e) {
          throw new Error(`${filePath}: ${e instanceof Error ? e.message : String(e)}`)
        }
        if (patched !== null) {
          stats.packagesPatched++
          return Buffer.from(patched)
        }
      }
      return minify ? Buffer.from(compactJson(source.toString())) : source
    }
    if (minify && filePath.endsWith('.json')) {
      return Buffer.from(compactJson(source.toString()))
    }
    return source
  }
}

/**
 * Minify one JavaScript module with esbuild, keeping its module format: ESM
 * sources keep `import`/`export` and CommonJS sources keep `require` and
 * `module.exports`. Comments are dropped, so the bundle carries code only.
 *
 * @throws {TransformFailure} If esbuild cannot parse the source; its message
 *   names `sourcefile`, line and column.
 */
function minifyJavaScript (source: string, sourcefile: string): string {
  return transformSync(source, {
    sourcefile,
    minify: true,
    legalComments: 'none'
  }).code
}

/**
 * Strip insignificant whitespace from JSON textually, without re-serializing:
 * `JSON.parse`/`JSON.stringify` would rewrite numbers (`1e400` becomes
 * `null`, `-0` becomes `0`) and reorder integer-like keys, changing the data
 * the bundle carries. String literals are copied verbatim, escapes included.
 * A file that does not parse is returned unchanged: bare-pack will report it
 * when the module is loaded, and a minify pass must not turn a packaging
 * failure into a different one.
 */
function compactJson (source: string): string {
  try {
    JSON.parse(source)
  } catch {
    return source
  }

  let out = ''
  let inString = false
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (inString) {
      out += char
      if (char === '\\') {
        out += source[++i] ?? ''
      } else if (char === '"') {
        inString = false
      }
      continue
    }
    if (char === '"') {
      inString = true
      out += char
    } else if (char !== ' ' && char !== '\t' && char !== '\r' && char !== '\n') {
      out += char
    }
  }
  return out
}

