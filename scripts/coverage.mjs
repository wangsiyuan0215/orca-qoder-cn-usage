import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)

function optionValue(name, envName) {
  const i = args.indexOf(name)
  if (i >= 0 && args[i + 1]) return args[i + 1]
  return process.env[envName]
}

function findRuntimeDir() {
  const explicit = optionValue('--runtime-dir', 'ORCA_TEST_RUNTIME_DIR')
  if (explicit) return explicit
  const candidates = []
  if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/app.asar.unpacked/resources/plugins/declarative'
    )
  } else if (process.platform === 'win32') {
    if (process.env.LOCALAPPDATA) {
      candidates.push(
        path.join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'app.asar.unpacked', 'resources', 'plugins', 'declarative')
      )
    }
    if (process.env.ProgramFiles) {
      candidates.push(
        path.join(process.env.ProgramFiles, 'Orca', 'resources', 'app.asar.unpacked', 'resources', 'plugins', 'declarative')
      )
    }
  } else {
    candidates.push('/opt/Orca/resources/app.asar.unpacked/resources/plugins/declarative')
    candidates.push('/usr/lib/orca/resources/app.asar.unpacked/resources/plugins/declarative')
  }
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'orca-test-register.mjs'))) return dir
  }
  return null
}

function findTests(dir) {
  const found = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) found.push(...findTests(full))
    else if (/\.test\.(?:ts|tsx|mts|js|jsx|mjs)$/.test(entry.name)) found.push(full)
  }
  return found.sort()
}

const runtimeDir = findRuntimeDir()
if (!runtimeDir || !fs.existsSync(path.join(runtimeDir, 'orca-test-register.mjs'))) {
  console.error(
    'Could not locate orca-test-register.mjs. Pass --runtime-dir <dir> or set ORCA_TEST_RUNTIME_DIR to Orca\'s resources/app.asar.unpacked/resources/plugins/declarative directory.'
  )
  process.exit(2)
}

const threshold = optionValue('--threshold', 'COVERAGE_THRESHOLD') || '100'
const tests = findTests(path.join(repoRoot, 'src'))
const registerUrl = pathToFileURL(path.join(runtimeDir, 'orca-test-register.mjs')).href

const result = spawnSync(
  process.execPath,
  [
    '--experimental-test-coverage',
    '--enable-source-maps',
    '--import',
    registerUrl,
    '--test',
    '--test-coverage-include=**/src/**/*.ts',
    '--test-coverage-exclude=**/*.test.ts',
    '--test-coverage-exclude=**/test-cli.ts',
    '--test-coverage-exclude=**/test-kit.ts',
    `--test-coverage-lines=${threshold}`,
    `--test-coverage-branches=${threshold}`,
    `--test-coverage-functions=${threshold}`,
    ...tests
  ],
  { cwd: repoRoot, stdio: 'inherit' }
)

process.exit(result.status ?? 1)
