type LanguageLoader = () => Promise<unknown>

export interface ProjectFileLanguageSupport {
  createWorker: () => Worker
  release: () => void
}

const basicLanguages: Readonly<Record<string, LanguageLoader>> = {
  abap: () => import('monaco-editor/languages/definitions/abap/register.js'),
  apex: () => import('monaco-editor/languages/definitions/apex/register.js'),
  azcli: () => import('monaco-editor/languages/definitions/azcli/register.js'),
  bat: () => import('monaco-editor/languages/definitions/bat/register.js'),
  bicep: () => import('monaco-editor/languages/definitions/bicep/register.js'),
  c: () => import('monaco-editor/languages/definitions/cpp/register.js'),
  clojure: () => import('monaco-editor/languages/definitions/clojure/register.js'),
  coffeescript: () => import('monaco-editor/languages/definitions/coffee/register.js'),
  cpp: () => import('monaco-editor/languages/definitions/cpp/register.js'),
  csharp: () => import('monaco-editor/languages/definitions/csharp/register.js'),
  css: () => import('monaco-editor/languages/definitions/css/register.js'),
  cypher: () => import('monaco-editor/languages/definitions/cypher/register.js'),
  dart: () => import('monaco-editor/languages/definitions/dart/register.js'),
  dockerfile: () => import('monaco-editor/languages/definitions/dockerfile/register.js'),
  elixir: () => import('monaco-editor/languages/definitions/elixir/register.js'),
  flow9: () => import('monaco-editor/languages/definitions/flow9/register.js'),
  freemarker2: () => import('monaco-editor/languages/definitions/freemarker2/register.js'),
  fsharp: () => import('monaco-editor/languages/definitions/fsharp/register.js'),
  go: () => import('monaco-editor/languages/definitions/go/register.js'),
  graphql: () => import('monaco-editor/languages/definitions/graphql/register.js'),
  handlebars: () => import('monaco-editor/languages/definitions/handlebars/register.js'),
  hcl: () => import('monaco-editor/languages/definitions/hcl/register.js'),
  html: () => import('monaco-editor/languages/definitions/html/register.js'),
  ini: () => import('monaco-editor/languages/definitions/ini/register.js'),
  java: () => import('monaco-editor/languages/definitions/java/register.js'),
  javascript: () => import('monaco-editor/languages/definitions/javascript/register.js'),
  julia: () => import('monaco-editor/languages/definitions/julia/register.js'),
  kotlin: () => import('monaco-editor/languages/definitions/kotlin/register.js'),
  less: () => import('monaco-editor/languages/definitions/less/register.js'),
  liquid: () => import('monaco-editor/languages/definitions/liquid/register.js'),
  lua: () => import('monaco-editor/languages/definitions/lua/register.js'),
  markdown: () => import('monaco-editor/languages/definitions/markdown/register.js'),
  mdx: () => import('monaco-editor/languages/definitions/mdx/register.js'),
  mips: () => import('monaco-editor/languages/definitions/mips/register.js'),
  mysql: () => import('monaco-editor/languages/definitions/mysql/register.js'),
  'objective-c': () => import('monaco-editor/languages/definitions/objective-c/register.js'),
  pascal: () => import('monaco-editor/languages/definitions/pascal/register.js'),
  perl: () => import('monaco-editor/languages/definitions/perl/register.js'),
  pgsql: () => import('monaco-editor/languages/definitions/pgsql/register.js'),
  php: () => import('monaco-editor/languages/definitions/php/register.js'),
  powerquery: () => import('monaco-editor/languages/definitions/powerquery/register.js'),
  powershell: () => import('monaco-editor/languages/definitions/powershell/register.js'),
  proto: () => import('monaco-editor/languages/definitions/protobuf/register.js'),
  pug: () => import('monaco-editor/languages/definitions/pug/register.js'),
  python: () => import('monaco-editor/languages/definitions/python/register.js'),
  qsharp: () => import('monaco-editor/languages/definitions/qsharp/register.js'),
  r: () => import('monaco-editor/languages/definitions/r/register.js'),
  razor: () => import('monaco-editor/languages/definitions/razor/register.js'),
  redis: () => import('monaco-editor/languages/definitions/redis/register.js'),
  restructuredtext: () =>
    import('monaco-editor/languages/definitions/restructuredtext/register.js'),
  ruby: () => import('monaco-editor/languages/definitions/ruby/register.js'),
  rust: () => import('monaco-editor/languages/definitions/rust/register.js'),
  scala: () => import('monaco-editor/languages/definitions/scala/register.js'),
  scheme: () => import('monaco-editor/languages/definitions/scheme/register.js'),
  scss: () => import('monaco-editor/languages/definitions/scss/register.js'),
  shell: () => import('monaco-editor/languages/definitions/shell/register.js'),
  sol: () => import('monaco-editor/languages/definitions/solidity/register.js'),
  sparql: () => import('monaco-editor/languages/definitions/sparql/register.js'),
  sql: () => import('monaco-editor/languages/definitions/sql/register.js'),
  st: () => import('monaco-editor/languages/definitions/st/register.js'),
  swift: () => import('monaco-editor/languages/definitions/swift/register.js'),
  systemverilog: () => import('monaco-editor/languages/definitions/systemverilog/register.js'),
  tcl: () => import('monaco-editor/languages/definitions/tcl/register.js'),
  twig: () => import('monaco-editor/languages/definitions/twig/register.js'),
  typescript: () => import('monaco-editor/languages/definitions/typescript/register.js'),
  typespec: () => import('monaco-editor/languages/definitions/typespec/register.js'),
  vb: () => import('monaco-editor/languages/definitions/vb/register.js'),
  verilog: () => import('monaco-editor/languages/definitions/systemverilog/register.js'),
  wgsl: () => import('monaco-editor/languages/definitions/wgsl/register.js'),
  xml: () => import('monaco-editor/languages/definitions/xml/register.js'),
  yaml: () => import('monaco-editor/languages/definitions/yaml/register.js'),
}

export interface ProjectFileLanguageLoadOptions {
  beforeEnableJson?: ((createWorker: () => Worker) => void) | undefined
  afterDisableJson?: (() => void) | undefined
}

const jsonWorkerLeases = new Set<{ createWorker: () => Worker }>()

export function getActiveJsonWorkerLease(): { createWorker: () => Worker } | undefined {
  return jsonWorkerLeases.values().next().value
}

export async function loadProjectFileLanguage(
  language: string,
  options?: ProjectFileLanguageLoadOptions,
): Promise<ProjectFileLanguageSupport | undefined> {
  if (language === 'json') {
    const module = await import('./project-json-support')
    let lease: { createWorker: () => Worker } | undefined
    return module.acquireJsonSupport({
      beforeEnable: (createWorker) => {
        lease = { createWorker }
        jsonWorkerLeases.add(lease)
        options?.beforeEnableJson?.(createWorker)
      },
      afterDisable: () => {
        if (lease) {
          jsonWorkerLeases.delete(lease)
          lease = undefined
        }
        options?.afterDisableJson?.()
      },
    })
  }
  await basicLanguages[language]?.()
  return undefined
}
