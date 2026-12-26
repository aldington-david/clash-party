import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync
} from 'fs'
import { createHash } from 'crypto'
import { tmpdir } from 'os'
import { join } from 'path'
import { gzipSync } from 'zlib'
import AdmZip from 'adm-zip'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

let testDir = ''

const mocks = vi.hoisted(() => ({
  githubProxy: 'direct',
  get: vi.fn(),
  stopCore: vi.fn()
}))

vi.mock('./chromeRequest', () => ({ get: mocks.get }))
vi.mock('../core/manager', () => ({ stopCore: mocks.stopCore }))
vi.mock('../config', () => ({
  getAppConfig: () => Promise.resolve({ githubProxy: mocks.githubProxy })
}))
vi.mock('./dirs', () => ({
  specificCoreDir: () => join(testDir, 'data', 'cores'),
  mihomoCoreDir: () => join(testDir, 'bundle', 'sidecar')
}))
vi.mock('./logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))

const isWin = process.platform === 'win32'
const coreFile = `mihomo-anytls-specific${isWin ? '.exe' : ''}`

function archive(content: string): Buffer {
  if (!isWin) return gzipSync(Buffer.from(content))
  const zip = new AdmZip()
  zip.addFile(`mihomo-windows-amd64-compatible.exe`, Buffer.from(content))
  return zip.toBuffer()
}

function mockRelease(version: string, corrupt = false): void {
  const payload = archive('core ' + version)
  const hash = corrupt ? '0'.repeat(64) : createHash('sha256').update(payload).digest('hex')
  const os = isWin ? 'windows' : process.platform
  const arch = process.arch === 'x64' ? 'amd64-compatible' : process.arch
  const suffix = isWin && process.env.LEGACY_BUILD === 'true' ? '-go120' : ''
  const asset = `mihomo-${os}-${arch}${suffix}-${version}.${isWin ? 'zip' : 'gz'}`
  const base = `https://github.com/aldington-david/mihomo/releases/download/${version}`
  const prefix = mocks.githubProxy === 'direct' ? '' : mocks.githubProxy + '/'
  mocks.get.mockImplementation(async (url: string) => {
    if (url === `${prefix}${base}/${asset}`) return { status: 200, data: payload }
    if (url === `${base}/sha256sum.txt`) return { status: 200, data: `${hash}  ${asset}\n` }
    throw new Error('Unexpected download: ' + url)
  })
}

beforeEach(() => {
  vi.stubGlobal('__LEGACY_BUILD__', process.env.LEGACY_BUILD === 'true')
  mocks.githubProxy = 'direct'
  testDir = mkdtempSync(join(tmpdir(), 'mihomo-party-github-test-'))
  // the bundled sidecar is read-only for the user (root-owned app bundle on macOS/Linux)
  const bundle = join(testDir, 'bundle', 'sidecar')
  mkdirSync(bundle, { recursive: true })
  chmodSync(bundle, 0o555)
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
  chmodSync(join(testDir, 'bundle', 'sidecar'), 0o755)
  rmSync(testDir, { recursive: true, force: true })
})

describe('installMihomoCore (#1269)', () => {
  it('installs into the user data directory even though the bundled sidecar is read-only', async () => {
    mockRelease('v1.19.24')
    const { installMihomoCore } = await import('./github')

    await installMihomoCore('v1.19.24')

    const coreDir = join(testDir, 'data', 'cores')
    expect(readFileSync(join(coreDir, coreFile), 'utf8')).toBe('core v1.19.24')
    // the downloaded archive is removed afterwards
    expect(readdirSync(coreDir)).toEqual([coreFile])
    expect(readdirSync(join(testDir, 'bundle', 'sidecar'))).toEqual([])
    expect(mocks.stopCore).not.toHaveBeenCalled()
  })

  it('stops the running core before replacing an installed one', async () => {
    mockRelease('v1.19.24')
    const { installMihomoCore } = await import('./github')
    await installMihomoCore('v1.19.24')

    mockRelease('v1.19.25-r1')
    await installMihomoCore('v1.19.25-r1')

    expect(mocks.stopCore).toHaveBeenCalledWith(true)
    expect(readFileSync(join(testDir, 'data', 'cores', coreFile), 'utf8')).toBe('core v1.19.25-r1')
  })

  it.each(['v1.19.34-r0', 'v1.19.34-r1/other', 'v1.19.34-beta'])(
    'rejects invalid core tag %s before downloading',
    async (version) => {
      const { installMihomoCore } = await import('./github')
      await expect(installMihomoCore(version)).rejects.toThrow('Invalid stable core version')
      expect(mocks.get).not.toHaveBeenCalled()
      expect(mocks.stopCore).not.toHaveBeenCalled()
    }
  )

  it.each(['v1.19.32', 'v1.19.34-r1'])(
    'checks %s against direct release checksums before stopping or replacing the core',
    async (version) => {
      const { installMihomoCore } = await import('./github')
      mockRelease('v1.19.24')
      await installMihomoCore('v1.19.24')
      mocks.githubProxy = 'https://mirror.invalid'
      mockRelease(version, true)
      await expect(installMihomoCore(version)).rejects.toThrow('Core checksum mismatch')
      expect(mocks.stopCore).not.toHaveBeenCalled()
      const coreDir = join(testDir, 'data', 'cores')
      expect(readFileSync(join(coreDir, coreFile), 'utf8')).toBe('core v1.19.24')
      expect(readdirSync(coreDir)).toEqual([coreFile])
    }
  )

  it('leaves no archive behind when the download fails', async () => {
    mocks.get.mockResolvedValue({ status: 404, statusText: 'Not Found', data: Buffer.alloc(0) })
    const { installMihomoCore } = await import('./github')

    await expect(installMihomoCore('v0.0.0')).rejects.toThrow('HTTP 404')
    expect(existsSync(join(testDir, 'data', 'cores', `temp-core.${isWin ? 'zip' : 'gz'}`))).toBe(
      false
    )
  })
})
