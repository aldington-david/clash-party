import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const source = path.resolve(process.argv[2] || fileURLToPath(new URL('..', import.meta.url)))
const read = (name) => readFileSync(path.join(source, name), 'utf8').replace(/\r\n/g, '\n')
const compile = (name) =>
  ts.transpileModule(read(name), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      jsx: ts.JsxEmit.ReactJSX
    }
  }).outputText
const clone = (value) => JSON.parse(JSON.stringify(value))
const tick = () => new Promise((resolve) => setImmediate(resolve))
let passed = 0
async function test(name, action) {
  try {
    await action()
    passed++
  } catch (error) {
    throw new Error(name, { cause: error })
  }
}
function load(name, dependencies, globals = {}) {
  const exports = {}
  vm.runInNewContext(compile(name), {
    exports,
    require(key) {
      assert.ok(key in dependencies, `Unexpected dependency ${key}`)
      return dependencies[key]
    },
    ...globals
  })
  return exports
}

const targetVersion = '2.0.6-anytls-v1.19.36-r6'

function updater(options = {}) {
  const state = {
    cached: true,
    admin: false,
    tun: true,
    failLaunch: true,
    installed: 'v2.0.5-anytls-v1.19.35-r6',
    releaseTag: 'v' + targetVersion,
    githubTag: 'v' + targetVersion,
    ...options
  }
  const calls = {
    spawn: [],
    elevation: [],
    shell: [],
    quit: 0,
    relaunch: 0,
    errors: [],
    requests: [],
    removed: 0,
    events: []
  }
  const config = { githubProxy: 'direct', silentUpdate: true }
  const payload = Buffer.from('synthetic verified installer')
  const digest = createHash('sha256').update(payload).digest('hex')
  let child
  let launched = false
  const expectedFile = () =>
    state.platform === 'darwin'
      ? 'clash-party-macos-2.0.6-x64.pkg'
      : `clash-party-${state.legacy ? 'win7' : 'windows'}-2.0.6-x64-${state.portable ? 'portable.7z' : 'setup.exe'}`
  const dependencies = {
    '../../../.anytls-build.json': { release_tag: state.installed },
    'fs/promises': {
      readFile: async () => (state.stale ? Buffer.from('old package') : payload),
      copyFile: async () => undefined,
      writeFile: async () => {
        state.cached = true
      },
      rm: async () => {
        state.cached = false
        calls.removed++
      }
    },
    path: { default: path },
    fs: { existsSync: () => state.cached },
    os: { default: { release: () => (state.legacy ? '6.1.7601' : '10.0.26100') } },
    events: { once },
    util: { promisify },
    crypto: { createHash },
    child_process: {
      spawn(file, args, settings) {
        calls.spawn.push({ file, args: clone(args), settings })
        calls.events.push('spawn-request')
        child = new EventEmitter()
        child.unref = () => calls.events.push('unref')
        if (!state.deferSpawn)
          queueMicrotask(() => {
            if (state.failLaunch)
              child.emit('error', new Error('simulated installer launch failure'))
            else {
              launched = true
              calls.events.push('spawn-accepted')
              child.emit('spawn')
            }
          })
        return child
      },
      execFile(file, args, settings, callback) {
        calls.elevation.push({ file, args: clone(args), settings })
        if (state.failLaunch) callback(new Error('simulated UAC refusal'))
        else {
          launched = true
          callback(null, '', '')
        }
      },
      exec(command, settings, callback) {
        if (state.failLaunch) callback(new Error('simulated macOS installer failure'))
        else {
          launched = true
          callback(null, '', '')
        }
      },
      execSync: () => '13.0'
    },
    electron: {
      app: {
        getVersion: () => state.installed.slice(1).split('-')[0],
        quit: () => {
          if ((state.platform || 'win32') === 'win32' && !state.portable)
            assert.ok(launched, 'App quit before installer launch')
          calls.quit++
          calls.events.push('quit')
        },
        relaunch: () => calls.relaunch++
      },
      shell: {
        openPath: async (file) => {
          calls.shell.push(file)
          return state.shellError || ''
        }
      }
    },
    i18next: { default: { t: (key) => key } },
    '../window': { mainWindow: null },
    '../utils/logger': {
      appLogger: {
        info: async () => undefined,
        warn: async () => undefined,
        error: async (message, error) => calls.errors.push({ message, error })
      }
    },
    '../utils/dirs': {
      dataDir: () => "C:/synthetic dir/O'Brien",
      exeDir: () => 'C:/synthetic-app',
      exePath: () => 'C:/synthetic-app/Clash Party.exe',
      resourcesFilesDir: () => 'C:/synthetic-resources',
      isPortable: () => !!state.portable
    },
    '../config': {
      getAppConfig: async () => config,
      getControledMihomoConfig: async () => ({ 'mixed-port': 7890, tun: { enable: state.tun } })
    },
    '../../shared/appConfig': { DEFAULT_MIHOMO_PORTS: { mixed: 7890 } },
    '../core/manager': { checkAdminPrivileges: async () => state.admin },
    '../utils/yaml': { parse: JSON.parse },
    '../utils/chromeRequest': {
      get: async (url) => {
        calls.requests.push(url)
        if (url.endsWith('/latest.yml'))
          return {
            status: 200,
            data: JSON.stringify({
              version: state.appVersion ?? (state.releaseTag || 'v2.0.6').slice(1).split('-')[0],
              releaseTag: state.releaseTag,
              changelog: 'Fixture release',
              manualRetryRequired: true,
              keep: 'metadata'
            })
          }
        if (url.endsWith('/releases/latest')) {
          if (state.failRelease) throw new Error('simulated release request failure')
          return { status: 200, data: { tag_name: state.githubTag } }
        }
        if (url.includes('/releases/tags/')) {
          if (state.failDigestApi) throw new Error('simulated digest API failure')
          return {
            status: 200,
            data: { assets: [{ name: expectedFile(), digest: 'sha256:' + digest }] }
          }
        }
        if (url.endsWith('.sha256')) return { status: 200, data: digest + '\n' }
        if (url.includes('/releases/download/')) {
          if (state.tunAfterDownload !== undefined) state.tun = state.tunAfterDownload
          return { status: 200, data: state.tampered ? Buffer.from('tampered installer') : payload }
        }
        throw new Error('Unexpected synthetic request: ' + url)
      }
    }
  }
  const api = load('src/main/resolve/autoUpdater.ts', dependencies, {
    process: { platform: state.platform || 'win32', arch: 'x64' },
    Buffer
  })
  return {
    api,
    calls,
    state,
    config,
    acceptSpawn: () => {
      launched = true
      calls.events.push('spawn-accepted')
      child.emit('spawn')
    }
  }
}

await test('app, bundled core and package revision are compared in numeric order', async () => {
  const installed = 'v2.0.6-anytls-v1.19.35-r6'
  for (const [releaseTag, newer] of [
    [installed, false],
    ['v' + targetVersion, true],
    ['v2.0.5-anytls-v1.19.36-r9', false],
    ['v2.0.7-anytls-v1.19.35-r5', true],
    ['v2.0.6-anytls-v1.19.34-r99', false],
    ['v2.0.6-anytls-v1.19.36-r5', true],
    ['v2.0.6-anytls-v2.0.0-r1', true],
    ['v2.0.6-anytls-v1.19.35-r5', false],
    ['v2.0.6-anytls-v1.19.35-r10', true]
  ]) {
    const h = updater({ installed, releaseTag })
    const result = await h.api.checkUpdate()
    assert.equal(result?.version, newer ? releaseTag.slice(1) : undefined, releaseTag)
  }
  const old = updater({ installed, releaseTag: undefined })
  assert.equal(await old.api.checkUpdate(), undefined)
  for (const releaseTag of ['v2.0.6-anytls-v1.19.36-r1/other', 'v2.0.6-anytls-v1.19.36-r0']) {
    await assert.rejects(updater({ installed, releaseTag }).api.checkUpdate())
  }
  await assert.rejects(updater({ installed, appVersion: '2.0.7' }).api.checkUpdate())
})

await test('same-app update verifies the exact release and replaces stale cached bytes', async () => {
  const h = updater({ installed: 'v2.0.6-anytls-v1.19.35-r6', failLaunch: false, stale: true })
  const next = await h.api.checkUpdate()
  assert.equal(next.version, targetVersion)
  await h.api.downloadAndInstallUpdate(next.version)
  assert.ok(
    h.calls.requests.some((url) =>
      url.endsWith('/v' + targetVersion + '/clash-party-windows-2.0.6-x64-setup.exe')
    )
  )
  assert.equal(h.calls.quit, 1)
  const changed = updater({ githubTag: 'v2.0.6-anytls-v1.19.36-r7', failLaunch: false })
  await assert.rejects(changed.api.downloadAndInstallUpdate(targetVersion))
  assert.equal(changed.calls.elevation.length + changed.calls.spawn.length, 0)
  const bad = updater({ stale: true, tampered: true, failLaunch: false })
  await assert.rejects(bad.api.downloadAndInstallUpdate(targetVersion), /integrity check failed/)
  assert.equal(bad.calls.elevation.length + bad.calls.spawn.length, 0)
})

await test('UAC refusal rejects, leaves the app running and allows manual retry', async () => {
  const h = updater()
  await assert.rejects(h.api.downloadAndInstallUpdate(targetVersion), /simulated UAC refusal/)
  assert.equal(h.calls.shell.length, 0)
  assert.equal(h.calls.quit, 0)
  assert.equal(h.calls.errors.length, 1)
  assert.equal((await h.api.checkUpdate()).manualRetryRequired, true)
  const requests = h.calls.requests.length
  await assert.rejects(
    h.api.downloadAndInstallUpdate(targetVersion, true),
    /Automatic update paused/
  )
  assert.equal(
    h.calls.requests.length,
    requests,
    'Stale automatic request started another operation'
  )
  h.state.failLaunch = false
  await h.api.downloadAndInstallUpdate(targetVersion)
  assert.equal(h.calls.elevation.length, 2)
  assert.equal(h.calls.quit, 1)
  assert.deepEqual(h.config, { githubProxy: 'direct', silentUpdate: true })
})
await test('direct spawn failure rejects and does not quit', async () => {
  const h = updater({ admin: true })
  await assert.rejects(
    h.api.downloadAndInstallUpdate(targetVersion),
    /simulated installer launch failure/
  )
  assert.equal(h.calls.quit, 0)
  assert.equal(h.calls.shell.length, 0)
  assert.equal(h.calls.errors.length, 1)
})
await test('release failures outside the download block are logged and pause automatic updates', async () => {
  const h = updater({ failRelease: true })
  await assert.rejects(
    h.api.downloadAndInstallUpdate(targetVersion, true),
    /simulated release request failure/
  )
  assert.equal(h.calls.errors.length, 1)
  assert.equal(h.calls.quit, 0)
  assert.equal((await h.api.checkUpdate()).manualRetryRequired, true)
})
for (const [label, options, marked] of [
  ['admin with TUN', { admin: true, tun: true }, true],
  ['admin without TUN', { admin: true, tun: false }, false],
  ['Win7 admin with TUN', { admin: true, tun: true, legacy: true }, true]
])
  await test(label + ' launch arguments', async () => {
    const h = updater({ ...options, failLaunch: false })
    await h.api.downloadAndInstallUpdate(targetVersion)
    assert.deepEqual(h.calls.spawn[0].args, [
      '/S',
      '--updated',
      '--force-run',
      ...(marked ? ['--keep-tun-admin'] : [])
    ])
    assert.equal(h.calls.quit, 1)
    if (options.legacy) assert.match(h.calls.spawn[0].file, /win7/)
  })
await test('the app waits for spawn acceptance and deduplicates concurrent requests', async () => {
  const h = updater({ admin: true, failLaunch: false, deferSpawn: true })
  const first = h.api.downloadAndInstallUpdate(targetVersion)
  assert.equal(first, h.api.downloadAndInstallUpdate(targetVersion))
  await tick()
  assert.equal(h.calls.quit, 0)
  h.acceptSpawn()
  await first
  assert.deepEqual(h.calls.events, ['spawn-request', 'spawn-accepted', 'unref', 'quit'])
})
await test('elevation uses argument-safe PowerShell and stops on launch errors', async () => {
  const h = updater({ failLaunch: false })
  await h.api.downloadAndInstallUpdate(targetVersion)
  const call = h.calls.elevation[0]
  assert.equal(call.file, 'powershell.exe')
  assert.deepEqual(call.args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command'])
  assert.match(call.args[3], /O''Brien/)
  assert.match(call.args[3], /-ErrorAction Stop/)
  assert.match(call.args[3], /-WindowStyle Hidden/)
  assert.equal(call.settings.windowsHide, true)
  assert.doesNotMatch(call.args[3], /keep-tun-admin/)
})
await test('TUN is read again at installation handoff', async () => {
  const h = updater({
    admin: true,
    cached: false,
    failLaunch: false,
    tun: true,
    tunAfterDownload: false
  })
  await h.api.downloadAndInstallUpdate(targetVersion)
  assert.ok(!h.calls.spawn[0].args.includes('--keep-tun-admin'))
})
await test('digest fallback remains usable and tampered downloads cannot launch', async () => {
  const good = updater({ admin: true, cached: false, failLaunch: false, failDigestApi: true })
  await good.api.downloadAndInstallUpdate(targetVersion)
  assert.ok(good.calls.requests.some((url) => url.endsWith('.sha256')))
  assert.equal(good.calls.quit, 1)
  const bad = updater({ cached: false, tampered: true, failLaunch: false })
  await assert.rejects(bad.api.downloadAndInstallUpdate(targetVersion), /integrity check failed/)
  assert.equal(bad.calls.spawn.length + bad.calls.elevation.length, 0)
  assert.equal(bad.calls.quit, 0)
})
await test('session state is local to the main process and ignores source metadata', async () => {
  const old = updater()
  assert.equal((await old.api.checkUpdate()).manualRetryRequired, false)
  await assert.rejects(old.api.downloadAndInstallUpdate(targetVersion))
  assert.equal((await old.api.checkUpdate()).manualRetryRequired, true)
  const restarted = updater()
  const version = await restarted.api.checkUpdate()
  assert.equal(version.manualRetryRequired, false)
  assert.equal(version.keep, 'metadata')
})
for (const options of [{ platform: 'darwin' }, { portable: true }, { platform: 'linux' }]) {
  await test(
    'other update modes omit the Windows session policy: ' + JSON.stringify(options),
    async () => {
      const h = updater({ ...options, failLaunch: false })
      assert.equal((await h.api.checkUpdate()).manualRetryRequired, undefined)
      if (options.platform === 'linux')
        await assert.rejects(h.api.downloadAndInstallUpdate(targetVersion))
      else await h.api.downloadAndInstallUpdate(targetVersion)
      assert.equal((await h.api.checkUpdate()).manualRetryRequired, undefined)
    }
  )
}

function component(name, { store, config, install, checkVersion, props = {} }) {
  const values = []
  const effects = []
  const calls = { detailed: [], toast: [], closed: 0, mutations: 0 }
  let cursor = 0
  const jsx = (type, attributes) => ({ type, props: attributes || {} })
  const mutate = (...args) => {
    const update = typeof args[0] === 'string' ? args[1] : args[0]
    store.value = typeof update === 'function' ? update(store.value) : update
    calls.mutations++
    return Promise.resolve(store.value)
  }
  const react = {
    useState(initial) {
      const index = cursor++
      if (!(index in values)) values[index] = initial
      return [
        values[index],
        (next) => {
          values[index] = typeof next === 'function' ? next(values[index]) : next
        }
      ]
    },
    useRef(initial) {
      const index = cursor++
      if (!(index in values)) values[index] = { current: initial }
      return values[index]
    },
    useEffect(action) {
      effects.push(action)
    },
    lazy: () => 'UpdaterModal',
    Suspense: 'Suspense'
  }
  const ui = Object.fromEntries(
    [
      'Button',
      'Tooltip',
      'Code',
      'Modal',
      'ModalBody',
      'ModalContent',
      'ModalFooter',
      'ModalHeader'
    ].map((key) => [key, key])
  )
  const api = load(
    name,
    {
      react,
      'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: 'Fragment' },
      '@heroui/react': ui,
      '@renderer/hooks/use-app-config': { useAppConfig: () => ({ appConfig: config }) },
      '@renderer/utils/ipc': { checkUpdate: checkVersion, downloadAndInstallUpdate: install },
      '@renderer/utils/init': { platform: 'win32', version: '2.0.5' },
      swr: { default: () => ({ data: store.value, mutate }), mutate },
      'react-icons/md': { MdNewReleases: 'MdNewReleases' },
      'react-icons/io': { IoIosHelpCircle: 'IoIosHelpCircle' },
      'react-i18next': { useTranslation: () => ({ t: (key) => key }) },
      'react-markdown': { default: 'ReactMarkdown' },
      '@renderer/components/base/toast': {
        toast: {
          detailedError: (value) => calls.detailed.push(value),
          error: (value) => calls.toast.push(value)
        }
      },
      '@renderer/App': { getDriver: () => undefined },
      '../updater/updater-modal': { default: 'UpdaterModal' },
      '../base/base-setting-item': { default: 'SettingItem' },
      '../base/base-setting-card': { default: 'SettingCard' },
      '../base/base-confirm-modal': { default: 'ConfirmModal' }
    },
    { window: { electron: { ipcRenderer: { on: () => () => undefined } }, Notification: class {} } }
  )
  return {
    calls,
    render() {
      cursor = 0
      effects.length = 0
      return api.default({
        version: targetVersion,
        changelog: 'Fixture',
        onClose: () => calls.closed++,
        ...props
      })
    },
    async effects() {
      for (const effect of effects.splice(0)) effect()
      await tick()
    }
  }
}
function find(tree, predicate) {
  if (Array.isArray(tree)) return tree.flatMap((child) => find(child, predicate))
  if (!tree || typeof tree !== 'object') return []
  return [...(predicate(tree) ? [tree] : []), ...find(tree.props?.children, predicate)]
}
const buttonFile = 'src/renderer/src/components/updater/updater-button.tsx'
const modalFile = 'src/renderer/src/components/updater/updater-modal.tsx'
const actionsFile = 'src/renderer/src/components/settings/actions.tsx'
await test('background failure is quiet, restores the badge and survives stale remounts', async () => {
  const h = updater()
  const store = { value: await h.api.checkUpdate() }
  const config = { autoCheckUpdate: true, silentUpdate: true }
  const inputs = {
    store,
    config,
    install: (...args) => h.api.downloadAndInstallUpdate(...args),
    checkVersion: () => h.api.checkUpdate()
  }
  const first = component(buttonFile, inputs)
  assert.equal(first.render(), null)
  await first.effects()
  assert.equal(first.calls.toast.length + first.calls.detailed.length, 0)
  assert.equal(store.value.manualRetryRequired, true)
  assert.ok(first.render())
  await first.effects()
  const attempts = h.calls.elevation.length
  store.value.manualRetryRequired = false
  const stale = component(buttonFile, inputs)
  stale.render()
  await stale.effects()
  assert.equal(h.calls.elevation.length, attempts)
  assert.equal(store.value.manualRetryRequired, true)
  const recreated = component(buttonFile, {
    ...inputs,
    store: { value: await h.api.checkUpdate() }
  })
  assert.ok(recreated.render())
  await recreated.effects()
  assert.equal(h.calls.elevation.length, attempts)
})
await test('manual modal preserves detailed error and synchronizes the shared session cache', async () => {
  const store = {
    value: { version: targetVersion, changelog: 'Fixture', manualRetryRequired: false }
  }
  let attempts = 0
  const modal = component(modalFile, {
    store,
    config: {},
    install: async () => {
      attempts++
      throw new Error('Manual error details')
    },
    props: { windowsInstaller: true }
  })
  let tree = modal.render()
  await find(
    tree,
    (node) => node.type === 'Button' && node.props.children === 'common.updater.update'
  )[0].props.onPress()
  assert.equal(modal.calls.detailed.length, 1)
  assert.match(modal.calls.detailed[0], /Manual error details/)
  assert.equal(store.value.manualRetryRequired, true)
  tree = modal.render()
  const button = find(
    tree,
    (node) => node.type === 'Button' && node.props.children === 'common.updater.update'
  )[0]
  assert.equal(button.props.isLoading, false)
  assert.equal(find(tree, (node) => node.props.role === 'status').length, 0)
  await button.props.onPress()
  assert.equal(attempts, 2)
})
await test('settings retains its error prompt, then offers the existing manual update dialog', async () => {
  const store = {
    value: { version: targetVersion, changelog: 'Fixture', manualRetryRequired: false }
  }
  let attempts = 0
  const settings = component(actionsFile, {
    store,
    config: { silentUpdate: true },
    checkVersion: async () => store.value,
    install: async () => {
      attempts++
      throw new Error('Settings error details')
    }
  })
  let tree = settings.render()
  await find(
    tree,
    (node) => node.type === 'Button' && node.props.children === 'actions.update.button'
  )[0].props.onPress()
  assert.equal(settings.calls.toast.length, 1)
  assert.match(settings.calls.toast[0], /Settings error details/)
  assert.equal(store.value.manualRetryRequired, true)
  tree = settings.render()
  await find(
    tree,
    (node) => node.type === 'Button' && node.props.children === 'actions.update.button'
  )[0].props.onPress()
  tree = settings.render()
  assert.equal(attempts, 1)
  assert.equal(find(tree, (node) => node.type === 'UpdaterModal')[0].props.windowsInstaller, true)
})

await test('NSIS extension uses only the installed elevated update route and preserves the template', async () => {
  const script = read('build/installer.nsh')
  const macro = script.split('!macro customInstall\n')[1]?.split('!macroend')[0]
  assert.ok(macro)
  for (const gate of [
    '${Silent}',
    '${isUpdated}',
    '${isForceRun}',
    '${UAC_IsAdmin}',
    '${StdUtils.TestParameter} $R9 "keep-tun-admin"',
    '$R9 == "true"'
  ])
    assert.ok(macro.includes(gate), gate)
  assert.match(macro, /ClearErrors\s+Exec '"\$appExe" --updated'/)
  assert.match(macro, /\$\{Errors\}[\s\S]*SetErrorLevel 2[\s\S]*Return/)
  assert.doesNotMatch(macro, /MessageBox|Quit|Abort|ExecShellAsUser/)
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.devDependencies['electron-builder'], '26.15.7')
  const require = createRequire(path.join(source, 'package.json'))
  const builderRequire = createRequire(require.resolve('electron-builder/package.json'))
  const builder = path.dirname(builderRequire.resolve('app-builder-lib/package.json'))
  assert.equal(
    JSON.parse(readFileSync(path.join(builder, 'package.json'), 'utf8')).version,
    '26.15.7'
  )
  const section = readFileSync(path.join(builder, 'templates/nsis/installSection.nsh'), 'utf8')
  const processCheck = readFileSync(
    path.join(builder, 'templates/nsis/include/allowOnlyOneInstallerInstance.nsh'),
    'utf8'
  )
  assert.doesNotMatch(script, /customCheckAppRunning|taskkill/i)
  assert.match(section, /!insertmacro CHECK_APP_RUNNING[\s\S]+!insertmacro uninstallOldVersion/)
  assert.match(processCheck, /!insertmacro _CHECK_APP_RUNNING/)
  assert.ok(processCheck.includes("Path.StartsWith('$INSTDIR'"))
  assert.ok(processCheck.includes('!insertmacro FIND_PROCESS "${APP_EXECUTABLE_FILENAME}"'))
  assert.ok(processCheck.includes('!insertmacro KILL_PROCESS "${APP_EXECUTABLE_FILENAME}"'))
  const hook = section.indexOf('!insertmacro customInstall')
  for (const instruction of [
    'StrCpy $appExe',
    '!insertmacro installApplicationFiles',
    '!insertmacro registryAddInstallInfo',
    '!insertmacro addStartMenuLink',
    '!insertmacro addDesktopLink',
    '!insertmacro registerFileAssociations'
  ])
    assert.ok(section.indexOf(instruction) >= 0 && section.indexOf(instruction) < hook, instruction)
  assert.ok(hook < section.indexOf('!macro doStartApp'))
  const config = read('electron-builder.yml')
  assert.match(config, /oneClick: false/)
  assert.match(config, /perMachine: true/)
})
console.log(`${passed} Windows update handoff, retry, UI and NSIS contract checks passed`)
