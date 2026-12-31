import { constants } from 'node:fs'
import { access, lstat, opendir, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

import { verifiedRead } from './workspace-scope'

const windows = process.platform === 'win32'
const java = windows ? 'java.exe' : 'java'
const launcher = /^org\.eclipse\.equinox\.launcher(?:_[^/\\]+)?\.jar$/u

// Wrappers are installation hints only. Never execute them or source a release file.
export async function discoverJava(
  pin: string | undefined,
  dirs: string[],
  allowed: (path: string) => boolean,
  signal: AbortSignal,
) {
  async function locate(path: string, directory = false) {
    signal.throwIfAborted()
    if (!allowed(path)) return undefined
    const file = await realpath(path).catch(() => undefined)
    if (!file || !allowed(file)) return undefined
    const stat = await lstat(file).catch(() => undefined)
    return (directory ? stat?.isDirectory() : stat?.isFile()) ? file : undefined
  }
  async function entries(dir: string, limit: number) {
    const root = await locate(dir, true)
    if (!root) return []
    const handle = await opendir(root).catch(() => undefined)
    if (!handle) return []
    const paths: string[] = []
    for await (const entry of handle) {
      signal.throwIfAborted()
      if (paths.length === limit) return []
      paths.push(join(root, entry.name))
    }
    return paths
  }
  const homes = new Set<string>()
  let pinnedJar: string | undefined
  async function addEntry(file: string) {
    const path = await locate(file)
    if (!path) return
    if (launcher.test(basename(path))) {
      pinnedJar = path
      homes.add(dirname(dirname(path)))
    } else if (/^jdtls(?:\.(?:exe|py|cmd|bat))?$/iu.test(basename(file))) {
      for (const dir of [dirname(path), dirname(file)]) {
        homes.add(dir)
        homes.add(dirname(dir))
        homes.add(join(dir, '../libexec'))
        if (windows && basename(dir).toLowerCase() === 'shims')
          homes.add(join(dir, '../apps/jdtls/current'))
      }
    }
  }
  if (pin) {
    const home = await locate(pin, true)
    if (home) homes.add(home)
    else await addEntry(pin)
  } else {
    for (const dir of dirs) {
      // oxlint-disable-next-line no-await-in-loop -- Preserve PATH order without running a wrapper.
      await addEntry(join(dir, 'jdtls'))
      if (windows) {
        // oxlint-disable-next-line no-await-in-loop -- Scoop exposes a shim instead of the installation.
        await Promise.all(
          ['jdtls.exe', 'jdtls.cmd', 'jdtls.bat'].map((name) => addEntry(join(dir, name))),
        )
        if (basename(dir).toLowerCase() === 'shims') homes.add(join(dir, '../apps/jdtls/current'))
      }
    }
  }
  async function installation(home: string) {
    const jars = (await entries(join(home, 'plugins'), 2048)).filter((path) =>
      launcher.test(basename(path)),
    )
    if (jars.length !== 1) return undefined
    const jar = await locate(jars[0]!)
    if (!jar || (pinnedJar && pinnedJar !== jar)) return undefined
    const configs = windows
      ? ['config_win']
      : process.arch === 'arm64'
        ? ['config_mac_arm', 'config_mac']
        : ['config_mac']
    for (const name of configs) {
      // oxlint-disable-next-line no-await-in-loop -- Prefer the native architecture configuration.
      const config = await locate(join(home, name, 'config.ini'))
      if (config) return { jar, config }
    }
    return undefined
  }
  let server
  for (const home of homes) {
    // oxlint-disable-next-line no-await-in-loop -- Keep one bounded plugins directory in memory.
    server = await installation(home)
    if (server) break
  }
  if (!server) return undefined

  const candidates = new Set<string>()
  if (process.env.JAVA_HOME) candidates.add(join(process.env.JAVA_HOME, 'bin', java))
  for (const dir of dirs) candidates.add(join(dir, java))
  const standard = windows
    ? ['Eclipse Adoptium', 'Java'].map((name) =>
        join(process.env.ProgramFiles ?? 'C:\\Program Files', name),
      )
    : ['/Library/Java/JavaVirtualMachines']
  for (const dir of standard) {
    // oxlint-disable-next-line no-await-in-loop -- Bound directory handles during static JDK discovery.
    for (const home of await entries(dir, 128))
      candidates.add(join(home, windows ? 'bin' : 'Contents/Home/bin', java))
  }
  const seen = new Set<string>()
  let jdkFound = false
  let best: { exe: string; release: string; major: number } | undefined
  for (const candidate of candidates) {
    // oxlint-disable-next-line no-await-in-loop -- Deduplicate canonical JVMs before reading release metadata.
    const exe = await locate(candidate)
    if (!exe || seen.has(exe)) continue
    seen.add(exe)
    // oxlint-disable-next-line no-await-in-loop -- No JVM invocation during discovery.
    const release = await locate(join(dirname(exe), '../release'))
    if (!release) continue
    jdkFound = true
    // oxlint-disable-next-line no-await-in-loop -- Read only the current candidate's metadata.
    const text = (await verifiedRead(release, 65536).catch(() => undefined))?.content ?? ''
    const major = Number(/^JAVA_VERSION="?(\d+)(?=[."+-]|$)/mu.exec(text)?.[1])
    const arch = /^OS_ARCH="?([\w-]+)"?\s*$/mu.exec(text)?.[1]?.toLowerCase()
    if (
      !arch ||
      !(process.arch === 'arm64' ? ['aarch64', 'arm64'] : ['x86_64', 'amd64', 'x64']).includes(arch)
    )
      continue
    if (
      Number.isSafeInteger(major) &&
      major >= 21 &&
      (!best || major > best.major) &&
      // oxlint-disable-next-line no-await-in-loop -- Select the highest executable compatible JDK.
      (await access(exe, constants.X_OK).then(
        () => true,
        () => false,
      ))
    )
      best = { exe, release, major }
  }
  const { jar, config } = server
  if (!best)
    return { jar, issue: jdkFound ? ('jdk_incompatible' as const) : ('jdk_missing' as const) }
  return {
    jar,
    exe: best.exe,
    files: [config, best.release],
    args: [
      '-Declipse.application=org.eclipse.jdt.ls.core.id1',
      '-Dosgi.bundles.defaultStartLevel=4',
      '-Declipse.product=org.eclipse.jdt.ls.core.product',
      '-Dosgi.checkConfiguration=true',
      '-Dosgi.sharedConfiguration.area=' + dirname(config),
      '-Dosgi.sharedConfiguration.area.readOnly=true',
      '-Dosgi.configuration.cascaded=true',
      '--add-modules=ALL-SYSTEM',
      '--add-opens',
      'java.base/java.util=ALL-UNNAMED',
      '--add-opens',
      'java.base/java.lang=ALL-UNNAMED',
      '-jar',
      jar,
    ],
  }
}
