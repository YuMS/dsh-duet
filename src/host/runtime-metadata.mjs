import {readFileSync, realpathSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {releaseVersion} from '../shared/diagnostics.mjs'

// Resolve the running CLI, not a possibly different DSH installed beside the plugin.
export function runningDshVersion(entry = process.argv[1], io = {readFileSync, realpathSync}, runtimeDir = process.argv[2]) {
  try {
    let dir = dirname(io.realpathSync(entry))
    for (let depth = 0; depth < 8; depth++) {
      try {
        const pkg = JSON.parse(io.readFileSync(join(dir, 'package.json'), 'utf8'))
        if (pkg.name === '@deepseek-ai/dsh') return releaseVersion(pkg.version)
        // Desktop starts dsh-desktop-host with its bundled runtime directory.
        if (pkg.name === '@deepseek-ai/dsh-desktop-host' && typeof runtimeDir === 'string') {
          const cli = JSON.parse(io.readFileSync(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
          return cli.name === '@deepseek-ai/dsh' ? releaseVersion(cli.version) : ''
        }
      } catch { /* The entry may sit inside lib/ or src/. */ }
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  } catch { /* Custom launchers may not expose a package manifest. */ }
  return ''
}

export const runtimeMetadata = Object.freeze({dsh_version: runningDshVersion()})
