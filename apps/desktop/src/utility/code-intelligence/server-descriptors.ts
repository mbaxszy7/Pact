import type { CodeIntelligenceSettings, CustomCodeServer } from '@pact/contracts'

export interface Descriptor {
  id: string
  displayName: string
  command: string
  args: string[]
  languages: Record<string, string>
  trust?: boolean
  node?: boolean
  custom?: CustomCodeServer
  settings?: Record<string, unknown>
}
export const builtins: Descriptor[] = [
  {
    id: 'typescript',
    displayName: 'TypeScript',
    command: 'tsc',
    args: ['--lsp', '--stdio'],
    languages: {
      ts: 'typescript',
      tsx: 'typescriptreact',
      mts: 'typescript',
      cts: 'typescript',
      js: 'javascript',
      jsx: 'javascriptreact',
      mjs: 'javascript',
      cjs: 'javascript',
    },
    settings: {
      typescript: { disableAutomaticTypeAcquisition: true },
      javascript: { disableAutomaticTypeAcquisition: true },
    },
  },
  {
    id: 'angular',
    displayName: 'Angular',
    command: 'ngserver',
    args: ['--stdio'],
    languages: { html: 'html', ts: 'typescript' },
    trust: true,
    node: true,
  },
  {
    id: 'vue',
    displayName: 'Vue',
    command: 'vue-language-server',
    args: ['--stdio'],
    languages: { vue: 'vue' },
    trust: true,
    node: true,
  },
  {
    id: 'python',
    displayName: 'Python',
    command: 'ty',
    args: ['server'],
    languages: { py: 'python', pyi: 'python' },
  },
  {
    id: 'go',
    displayName: 'Go',
    command: 'gopls',
    args: [],
    languages: { go: 'go' },
    settings: { gopls: { expandWorkspaceToModule: false } },
  },
  {
    id: 'rust',
    displayName: 'Rust',
    command: 'rust-analyzer',
    args: [],
    languages: { rs: 'rust' },
    trust: true,
    settings: {
      'rust-analyzer': {
        cargo: { buildScripts: { enable: false } },
        procMacro: { enable: false },
        checkOnSave: false,
      },
    },
  },
  {
    id: 'cpp',
    displayName: 'C/C++',
    command: 'clangd',
    args: [],
    languages: {
      c: 'c',
      h: 'cpp',
      cpp: 'cpp',
      cc: 'cpp',
      cxx: 'cpp',
      hpp: 'cpp',
      hh: 'cpp',
      hxx: 'cpp',
    },
  },
  {
    id: 'java',
    displayName: 'Java',
    command: 'jdtls',
    args: [],
    languages: { java: 'java' },
    trust: true,
    settings: {
      java: {
        autobuild: { enabled: false },
        import: { generatesMetadataFilesAtProjectRoot: false },
      },
    },
  },
]
export function descriptors(settings: CodeIntelligenceSettings, projectId?: string): Descriptor[] {
  const custom = settings.customServers.filter(
    (server) => !projectId || !server.projectId || server.projectId === projectId,
  )
  return [
    ...custom.map((server) => ({
      id: server.id,
      displayName: server.displayName,
      command: server.executablePath,
      args: server.args,
      custom: server,
      trust: true,
      languages: Object.fromEntries(
        server.fileExtensions.map((ext, i) => [
          ext.replace(/^\./u, '').toLowerCase(),
          server.languageIds[i] ?? server.languageIds[0]!,
        ]),
      ),
    })),
    ...builtins,
  ]
}
export function languageFor(d: Descriptor, path: string) {
  const name = path.toLowerCase()
  return Object.entries(d.languages).find(([ext]) => name.endsWith('.' + ext))?.[1]
}
