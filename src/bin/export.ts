import os from 'node:os'
import process from 'node:process'
import {
  exportInstallation,
  formatBackupSummary,
  summarizeBackupEntries,
} from '../core/backup.js'
import { MILO_HOME } from '../core/config/paths.js'
import { errorMessage } from '../util/errors.js'
import { humanSize, plural, shortenPath } from '../util/format.js'

export interface ExportInstallIo {
  out(line: string): void
  err(line: string): void
}

export interface ExportInstallDeps {
  miloHome?: string
}

const USAGE = [
  'Usage:',
  '  milo export [path]          Export this Milo installation (~/.milo) to a .tar.gz archive',
  '',
  'Options:',
  '  --include-browser           Include browser profiles (skips downloaded Chrome binary)',
  '  --include-embed             Include the local embedding engine and models',
  '  --include-caches            Include derived caches (models.json, mcp-cache.json)',
  '  --all                       Include browser profiles, embed engine, and caches',
  '  --no-secrets                Exclude auth.json and devices.json',
].join('\n')

interface ParsedExportArgs {
  outPath?: string
  includeBrowser: boolean
  includeEmbed: boolean
  includeCaches: boolean
  includeSecrets: boolean
  help: boolean
  error?: string
}

function parseExportArgs(argv: string[]): ParsedExportArgs {
  const args = argv[0] === 'export' ? argv.slice(1) : argv
  const parsed: ParsedExportArgs = {
    includeBrowser: false,
    includeEmbed: false,
    includeCaches: false,
    includeSecrets: true,
    help: false,
  }

  for (const arg of args) {
    if (arg === '--help' || arg === '-h' || arg === 'help') {
      parsed.help = true
    } else if (arg === '--include-browser') {
      parsed.includeBrowser = true
    } else if (arg === '--include-embed') {
      parsed.includeEmbed = true
    } else if (arg === '--include-caches') {
      parsed.includeCaches = true
    } else if (arg === '--all') {
      parsed.includeBrowser = true
      parsed.includeEmbed = true
      parsed.includeCaches = true
    } else if (arg === '--no-secrets') {
      parsed.includeSecrets = false
    } else if (arg.startsWith('-')) {
      return {
        ...parsed,
        error: `Unknown option "${arg}". Valid options: --include-browser, --include-embed, --include-caches, --all, --no-secrets, --help (-h).`,
      }
    } else if (!parsed.outPath) {
      parsed.outPath = arg
    } else {
      return {
        ...parsed,
        error: `Unexpected argument "${arg}". Give at most one output path.`,
      }
    }
  }

  return parsed
}

/**
 * `milo export`: writes a portable `.tar.gz` archive of `MILO_HOME`
 * (config, credentials, sessions, memory, history, skills, routines, crew, projects).
 */
export async function runExport(
  argv: string[] = [],
  io: Partial<ExportInstallIo> = {},
  deps: ExportInstallDeps = {},
): Promise<number> {
  const out = io.out ?? ((line: string) => console.log(line))
  const err = io.err ?? ((line: string) => console.error(line))
  const useColor = !io.out && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR
  const style = (code: string, text: string) => (useColor ? `\u001b[${code}m${text}\u001b[0m` : text)
  const bold = (text: string) => style('1', text)
  const dim = (text: string) => style('2', text)
  const green = (text: string) => style('32', text)
  const yellow = (text: string) => style('33', text)

  const parsed = parseExportArgs(argv)
  if (parsed.help) {
    out(USAGE)
    return 0
  }
  if (parsed.error) {
    err(parsed.error)
    err(USAGE)
    return 1
  }

  try {
    const miloHome = deps.miloHome ?? MILO_HOME
    const outcome = exportInstallation({
      miloHome,
      outPath: parsed.outPath,
      includeBrowser: parsed.includeBrowser,
      includeEmbed: parsed.includeEmbed,
      includeCaches: parsed.includeCaches,
      includeSecrets: parsed.includeSecrets,
    })
    if (!outcome.ok) {
      err(outcome.error)
      return 1
    }

    const { path: archivePath, bytes, manifest, entries } = outcome.result
    const home = process.env.HOME?.trim() || os.homedir()
    const displayArchive = shortenPath(archivePath, home)
    const displaySource = shortenPath(manifest.miloHome, home)
    const summaryLines = formatBackupSummary(summarizeBackupEntries(entries))

    const excluded: string[] = []
    if (!manifest.includes.secrets) excluded.push('auth.json and devices.json (--no-secrets)')
    if (!manifest.includes.browser) excluded.push('browser profiles (--include-browser)')
    if (!manifest.includes.embed) excluded.push('embed engine (--include-embed)')
    if (!manifest.includes.caches) excluded.push('derived caches (--include-caches)')

    out(`${green('✓')} ${bold('Exported Milo backup')}`)
    out(`  ${dim('Archive:')}  ${displayArchive}`)
    out(`  ${dim('Size:')}     ${humanSize(bytes)} compressed (${humanSize(manifest.rawBytes)} raw, ${plural(manifest.fileCount, 'file')})`)
    out(`  ${dim('Source:')}   ${displaySource}`)
    out(`  ${dim('Version:')}  ${manifest.appVersion}${manifest.commit ? ` (${manifest.commit})` : ''}`)

    if (summaryLines.length > 0) {
      out('')
      out(`  ${bold('Included:')}`)
      for (const line of summaryLines) {
        out(`    • ${line}`)
      }
    }

    if (excluded.length > 0) {
      out('')
      out(`  ${bold('Excluded:')}`)
      for (const item of excluded) {
        out(`    • ${dim(item)}`)
      }
    }

    out('')
    if (manifest.includes.secrets) {
      out(`  ${yellow('Note:')} archive contains API keys and tokens (mode 0600). Transfer it privately.`)
    } else {
      out(`  ${yellow('Note:')} secrets excluded (--no-secrets). Re-run \`milo setup\` or restore auth.json on the target.`)
    }
    out(`  ${dim('Next:')} run \`milo import ${displayArchive}\` on the target machine.`)
    return 0
  } catch (error) {
    err(errorMessage(error))
    return 1
  }
}
