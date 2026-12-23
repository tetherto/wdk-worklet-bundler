/**
 * JSON Schema for wdk.config.js validation
 */

import Ajv from 'ajv'
import type { WdkBundleConfig } from './types'

export const configSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['networks'],
  additionalProperties: false,
  definitions: {
    protocolAllowedMethods: {
      type: 'object',
      properties: {
        methods: { type: 'array', items: { type: 'string' }, description: 'Methods allowed on this protocol surface' }
      },
      additionalProperties: false
    }
  },
  properties: {
    networks: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['package'],
        properties: {
          package: { type: 'string', description: 'WDK wallet/protocol module name' }
        }
      },
      minProperties: 1,
      description: 'Map of module keys to package name'
    },
    protocols: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['package'],
        properties: {
          package: { type: 'string', description: 'WDK protocol module name' }
        }
      },
      description: 'Map of protocol keys to package name'
    },
    modules: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['package'],
        properties: {
          package: { type: 'string', description: 'Module package exporting a createModule(ctx) factory' },
          factory: { type: 'string', description: "Named factory export to call (default: the package's default export)" },
          events: { type: 'array', items: { type: 'string' }, description: 'Events forwarded host-ward as moduleEvent' },
          keySalt: { type: 'string', minLength: 1, description: 'Salt of the key the module gets, derived from the wallet seed. One module per salt. Without it the module gets no key.' }
        }
      },
      description: 'Map of module keys to a generic module package + optional factory/events'
    },
    preloadModules: {
      type: 'array',
      items: { type: 'string' },
      description: 'Modules to preload (native addons)'
    },
    allowedMethods: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        properties: {
          methods: { type: 'array', items: { type: 'string' }, description: 'Methods allowed directly on this network\'s account' },
          protocols: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              additionalProperties: { $ref: '#/definitions/protocolAllowedMethods' }
            },
            description: 'protocolType -> protocolName -> allowed methods for that protocol surface'
          }
        },
        additionalProperties: false
      },
      description: 'Map of network name to the methods (and nested protocol surfaces) it allows'
    },
    allowedModuleMethods: {
      type: 'object',
      additionalProperties: { $ref: '#/definitions/protocolAllowedMethods' },
      description: 'Map of module name to the methods it allows (for callModule)'
    },
    transport: {
      type: 'string',
      enum: ['hrpc', 'jsonrpc'],
      description: 'Transport mechanism for worklet communication'
    },
    output: {
      type: 'object',
      properties: {
        bundle: { type: 'string', description: 'Output bundle path' },
        types: { type: 'string', description: 'Output types path' },
        addons: {
          type: 'object',
          properties: {
            ios: { type: 'string', description: 'iOS addons output directory' },
            macos: { type: 'string', description: 'macOS addons output directory' },
            android: { type: 'string', description: 'Android addons output directory' },
            linux: { type: 'string', description: 'Linux addons output directory' },
            windows: { type: 'string', description: 'Windows addons output directory' }
          }
        },
        addonsYml: { type: 'string', description: 'Path for the generated addons.yml' }
      }
    },
    options: {
      type: 'object',
      properties: {
        minify: { type: 'boolean', description: 'Minify output' },
        sourceMaps: { type: 'boolean', description: 'Generate source maps' },
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Target platforms for bare-pack'
        },
        linkAddons: { type: 'boolean', description: 'Link native addons via bare-link' },
        swiftTarget: { type: 'string', description: 'Xcode target name used in addons.yml' },
        convertEsmToCjs: { type: 'boolean', description: 'Convert ESM to CJS while packing (for engines without ESM support in Bare, e.g. JSC, QuickJS). Defaults to false.' },
        builtins: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'array' }, { type: 'object' }] },
          description: 'Modules and addons the host runtime embeds (bare-pack builtins); matching specifiers resolve to builtin: URLs instead of being packed or linked.'
        },
        handleLeakCheck: {
          oneOf: [
            { const: true },
            { type: 'number', exclusiveMinimum: 0 }
          ],
          description: "Enable pear-wrk-wdk's handle-leak diagnostic. Set to `true` for its default tick interval, or a positive number of ms to override it. Omit to disable entirely."
        }
      }
    }
  }
}

const ajv = new Ajv({ allErrors: true, verbose: true })
const validate = ajv.compile(configSchema)

/**
 * Validate configuration against JSON schema
 */
export function validateConfigSchema (config: unknown): asserts config is WdkBundleConfig {
  const valid = validate(config)

  if (!valid && (validate.errors != null)) {
    const errors = validate.errors.map((e) => {
      const path = e.instancePath || 'root'
      const extraKey = e.keyword === 'additionalProperties'
        ? (e.params as { additionalProperty?: unknown }).additionalProperty
        : undefined
      const detail = typeof extraKey === 'string'
        ? `${e.message} '${extraKey}'`
        : e.message
      return `  - ${path}: ${detail}`
    })
    throw new Error(`Invalid configuration:\n${errors.join('\n')}`)
  }
}

/**
 * Run all validations
 */
export function validateConfig (config: unknown): asserts config is WdkBundleConfig {
  validateConfigSchema(config)
  rejectRemovedPlatformsOption(config)
  rejectSharedKeySalts(config)
}

/**
 * `options.platforms` was removed: the platforms addons are linked for are
 * derived from `options.targets`. A leftover key would otherwise be ignored
 * silently, so it fails loading with the migration instead.
 *
 * @throws {Error} If the config still carries `options.platforms`.
 */
function rejectRemovedPlatformsOption (config: WdkBundleConfig): void {
  if (config.options !== undefined && 'platforms' in config.options) {
    throw new Error(
      'Invalid configuration:\n  - /options/platforms: this option was removed. ' +
      'Addon platforms are derived from options.targets (ios-* → ios, darwin-* → macos, android-* → android); remove the key.'
    )
  }
}

/**
 * Two modules with the same key salt would get the same key, so a salt
 * belongs to one module only. All duplicates are reported together.
 *
 * @throws {Error} If two modules declare the same `keySalt`.
 */
function rejectSharedKeySalts (config: WdkBundleConfig): void {
  const owners = new Map<string, string>()
  const errors: string[] = []

  for (const [name, { keySalt }] of Object.entries(config.modules ?? {})) {
    if (keySalt === undefined) continue

    const owner = owners.get(keySalt)
    if (owner === undefined) {
      owners.set(keySalt, name)
    } else {
      errors.push(`  - /modules/${name}/keySalt: '${keySalt}' is already the key salt of module '${owner}'. Two modules with one salt would get the same key.`)
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n${errors.join('\n')}`)
  }
}
