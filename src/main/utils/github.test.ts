import { describe, expect, it, vi } from 'vitest'

const { get, stopCore, rmSync } = vi.hoisted(() => ({
  get: vi.fn(),
  stopCore: vi.fn(),
  rmSync: vi.fn()
}))
vi.mock('./chromeRequest', () => ({ get }))
vi.mock('../core/manager', () => ({ stopCore }))
vi.mock('../config', () => ({
  getAppConfig: async () => ({ githubProxy: 'https://mirror.invalid' })
}))
vi.mock('./dirs', () => ({ mihomoCoreDir: () => 'isolated-core' }))
vi.mock('./logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })
}))
vi.mock('fs', async (original) => ({
  ...(await original<typeof import('fs')>()),
  existsSync: () => true,
  rmSync
}))
vi.mock('fs/promises', () => ({
  writeFile: vi.fn(),
  readFile: async () => Buffer.from('wrong archive')
}))
vi.mock('os', () => ({ platform: () => 'linux' }))

describe('fork core integrity', () => {
  it.each(['v1.19.34-r0', 'v1.19.34-r1/other', 'v1.19.34-beta'])(
    'rejects invalid core tag %s before downloading',
    async (version) => {
      vi.clearAllMocks()
      const { installMihomoCore } = await import('./github')
      await expect(installMihomoCore(version)).rejects.toThrow('Invalid stable core version')
      expect(get).not.toHaveBeenCalled()
      expect(stopCore).not.toHaveBeenCalled()
    }
  )
  it.each(['v1.19.32', 'v1.19.34-r1'])(
    'checks %s against direct release checksums before stopping or replacing the core',
    async (version) => {
      vi.clearAllMocks()
      get.mockImplementation(async (url: string) => ({
        status: 200,
        data: url.endsWith('sha256sum.txt')
          ? `${'0'.repeat(64)}  mihomo-linux-amd64-compatible-${version}.gz\n`
          : Buffer.from('wrong archive')
      }))
      const { installMihomoCore } = await import('./github')
      await expect(installMihomoCore(version)).rejects.toThrow('Core checksum mismatch')
      expect(get.mock.calls[0][0]).toMatch(/^https:\/\/mirror\.invalid\//)
      expect(get.mock.calls[1][0]).toBe(
        `https://github.com/aldington-david/mihomo/releases/download/${version}/sha256sum.txt`
      )
      expect(stopCore).not.toHaveBeenCalled()
      expect(rmSync.mock.calls.every(([path]) => String(path).includes('temp-core.'))).toBe(true)
    }
  )
})
