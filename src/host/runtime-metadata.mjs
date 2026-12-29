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
        // Desktop starts dsh-desktop-host with its bundled runtime directory;
        // Desktop's bundled CLI invokes dsh-desktop-host/lib/cli.js with a sibling @deepseek-ai/dsh package.
        if (pkg.name === '@deepseek-ai/dsh-desktop-host') {
          const candidates = [
            ...(typeof runtimeDir === 'string' && runtimeDir ? [join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')] : []),
            join(dir, '..', 'dsh', 'package.json'),
          ]
          for (const candidate of candidates) {
            try {
              const cli = JSON.parse(io.readFileSync(candidate, 'utf8'))
              if (cli.name === '@deepseek-ai/dsh') return releaseVersion(cli.version)
            } catch { /* Try next candidate. */ }
          }
          return ''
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
