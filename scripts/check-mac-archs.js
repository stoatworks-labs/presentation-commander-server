// Fails when a packaged macOS app holds a binary its own architecture cannot
// load. electron-builder packs whatever .node is on disk into every app it
// builds, without looking at it: client v1.3.5 and server v1.1.7 shipped x64
// apps carrying arm64-only NDI addons, and nothing in the build log said so.
//
//   node scripts/check-mac-archs.js dist
//
// Checks every app electron-builder left under the output directory. Every
// Mach-O file counts, not just the main executable, and each addon in native/
// has to be there, so an empty or half-packed app cannot pass.
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const EXPECTED = {
  mac: ['x86_64'],
  'mac-arm64': ['arm64'],
  'mac-universal': ['x86_64', 'arm64']
}
// Thin 64-bit and fat headers, as the first four bytes sit in the file.
const MACHO_MAGIC = new Set(['cffaedfe', 'cafebabe', 'cafebabf'])

function isMachO(file) {
  const fd = fs.openSync(file, 'r')
  try {
    const head = Buffer.alloc(4)
    return fs.readSync(fd, head, 0, 4, 0) === 4 && MACHO_MAGIC.has(head.toString('hex'))
  } finally {
    fs.closeSync(fd)
  }
}

// Symlinks are skipped: inside a bundle they only point at files walked anyway.
function* files(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) yield* files(full)
    else if (entry.isFile()) yield full
  }
}

const outDir = process.argv[2]
if (!outDir) {
  console.error('usage: node scripts/check-mac-archs.js <electron-builder output dir>')
  process.exit(2)
}

const nativeDir = path.join(__dirname, '..', 'native')
const addons = fs
  .readdirSync(nativeDir)
  .filter((name) => fs.existsSync(path.join(nativeDir, name, 'binding.gyp')))

const problems = []
let apps = 0

for (const [dir, wanted] of Object.entries(EXPECTED)) {
  const appDir = path.join(outDir, dir)
  if (!fs.existsSync(appDir)) continue
  for (const name of fs.readdirSync(appDir).filter((entry) => entry.endsWith('.app'))) {
    apps++
    const app = path.join(appDir, name)
    const binaries = [...files(app)].filter(isMachO)
    console.log(`${app}: ${binaries.length} binaries, each needs ${wanted.join(' + ')}`)

    for (const file of binaries) {
      const archs = execFileSync('lipo', ['-archs', file], { encoding: 'utf8' }).trim().split(/\s+/)
      const missing = wanted.filter((arch) => !archs.includes(arch))
      if (file.endsWith('.node')) console.log(`  ${archs.join(' ')}  ${path.relative(app, file)}`)
      if (missing.length)
        problems.push(`${file} is ${archs.join(' ')}, missing ${missing.join(' ')}`)
    }

    for (const addon of addons) {
      const suffix = path.join('node_modules', addon, 'build', 'Release')
      const packed = binaries.some((f) => f.endsWith('.node') && path.dirname(f).endsWith(suffix))
      if (!packed) problems.push(`${app} has no compiled ${addon} addon`)
    }
  }
}

if (!apps) problems.push(`no macOS app found under ${outDir}`)
for (const problem of problems) console.error(`error: ${problem}`)
if (problems.length) process.exit(1)
console.log(`${apps} app(s) checked, every binary matches`)
