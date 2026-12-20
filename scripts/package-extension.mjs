import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '..')
const sourceDir = path.join(root, 'extension')
const outDir = path.join(root, 'dist', 'extension')

const FILES_TO_COPY = ['background.js', 'content.js', 'popup.html', 'popup.js', 'icons']

function assertRequiredAssets() {
  const manifestPath = path.join(sourceDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    throw new Error(`Missing manifest: ${manifestPath}`)
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  for (const size of ['16', '48', '128']) {
    const iconRel = manifest.icons?.[size]
    if (!iconRel || !existsSync(path.join(sourceDir, iconRel))) {
      throw new Error(`Missing ${size}px icon declared in manifest.json: ${iconRel ?? '(unset)'}`)
    }
  }
  for (const entry of FILES_TO_COPY) {
    if (!existsSync(path.join(sourceDir, entry))) {
      throw new Error(`Missing extension asset: ${path.join(sourceDir, entry)}`)
    }
  }
  return manifest
}

function buildTargetManifest(base, target) {
  const next = structuredClone(base)
  if (target === 'firefox') {
    next.background = { scripts: ['background.js'] }
  } else {
    next.background = { service_worker: 'background.js' }
    delete next.browser_specific_settings
  }
  return next
}

function stageAndZip(baseManifest, target) {
  const version = baseManifest.version
  const stageDir = path.join(outDir, target)
  const zipPath = path.join(outDir, `milo-browser-bridge-${target}-${version}.zip`)

  rmSync(stageDir, { recursive: true, force: true })
  rmSync(zipPath, { force: true })
  mkdirSync(stageDir, { recursive: true })

  for (const entry of FILES_TO_COPY) {
    cpSync(path.join(sourceDir, entry), path.join(stageDir, entry), { recursive: true })
  }

  const targetManifest = buildTargetManifest(baseManifest, target)
  writeFileSync(path.join(stageDir, 'manifest.json'), `${JSON.stringify(targetManifest, null, 2)}\n`, 'utf8')

  execFileSync('zip', ['-r', '-q', zipPath, '.'], { cwd: stageDir, stdio: 'inherit' })
  return zipPath
}

const manifest = assertRequiredAssets()
mkdirSync(outDir, { recursive: true })

const firefoxZip = stageAndZip(manifest, 'firefox')
const chromiumZip = stageAndZip(manifest, 'chromium')

console.log(`Packaged Milo Browser Bridge v${manifest.version}`)
console.log(`  Firefox : ${path.relative(root, firefoxZip)} (dir: ${path.relative(root, path.join(outDir, 'firefox'))})`)
console.log(`  Chromium: ${path.relative(root, chromiumZip)} (dir: ${path.relative(root, path.join(outDir, 'chromium'))})`)
console.log('')
console.log('Next steps:')
console.log('  Firefox (AMO unlisted): npx web-ext sign --source-dir dist/extension/firefox --channel=unlisted')
console.log('  Chromium (Web Store)  : upload dist/extension/milo-browser-bridge-chromium-' + manifest.version + '.zip')
