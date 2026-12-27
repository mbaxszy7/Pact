import { describe, expect, it } from 'vitest'

import { projectFileLanguage } from './project-file-language'

describe('projectFileLanguage', () => {
  it('R04: resolves mainstream languages beyond TS/JS including modern ESM, mobile, systems, infra, and templates', () => {
    expect(projectFileLanguage('scripts/build.mjs')).toBe('javascript')
    expect(projectFileLanguage('scripts/build.cjs')).toBe('javascript')
    expect(projectFileLanguage('src/types.mts')).toBe('typescript')
    expect(projectFileLanguage('src/types.cts')).toBe('typescript')
    expect(projectFileLanguage('app/Main.kt')).toBe('kotlin')
    expect(projectFileLanguage('build.gradle.kts')).toBe('kotlin')
    expect(projectFileLanguage('ios/AppDelegate.swift')).toBe('swift')
    expect(projectFileLanguage('lib/main.dart')).toBe('dart')
    expect(projectFileLanguage('src/lib.rs')).toBe('rust')
    expect(projectFileLanguage('cmd/server/main.go')).toBe('go')
    expect(projectFileLanguage('api/schema.proto')).toBe('proto')
    expect(projectFileLanguage('infra/main.tf')).toBe('hcl')
    expect(projectFileLanguage('docs/guide.mdx')).toBe('mdx')
    expect(projectFileLanguage('components/Card.vue')).toBe('html')
    expect(projectFileLanguage('components/Card.svelte')).toBe('html')
    expect(projectFileLanguage('native/engine.cxx')).toBe('cpp')
    expect(projectFileLanguage('native/engine.mm')).toBe('cpp')
    expect(projectFileLanguage('ios/Bridge.m')).toBe('objective-c')
    expect(projectFileLanguage('contracts/Token.sol')).toBe('sol')
    expect(projectFileLanguage('shaders/blur.wgsl')).toBe('wgsl')
    expect(projectFileLanguage('lib/worker.ex')).toBe('elixir')
    expect(projectFileLanguage('src/core.clj')).toBe('clojure')
    expect(projectFileLanguage('src/main.scala')).toBe('scala')
    expect(projectFileLanguage('scripts/init.lua')).toBe('lua')
    expect(projectFileLanguage('db/schema.sql')).toBe('sql')
    expect(projectFileLanguage('assets/icon.svg')).toBe('xml')
  })

  it('R04: resolves special filenames and extensionless shebang scripts', () => {
    expect(projectFileLanguage('CMakeLists.txt')).toBe('shell')
    expect(projectFileLanguage('docker/Dockerfile.prod')).toBe('dockerfile')
    expect(projectFileLanguage('Makefile')).toBe('shell')
    expect(projectFileLanguage('Justfile')).toBe('shell')
    expect(projectFileLanguage('ios/Podfile')).toBe('ruby')
    expect(projectFileLanguage('.env.local')).toBe('ini')
    expect(projectFileLanguage('.zshrc')).toBe('shell')

    expect(projectFileLanguage('bin/run-checks', '#!/usr/bin/env python3\nprint("ok")\n')).toBe(
      'python',
    )
    expect(projectFileLanguage('bin/cli', '#!/usr/bin/env node\nconsole.log(1)\n')).toBe(
      'javascript',
    )
    expect(projectFileLanguage('.husky/pre-commit', '#!/bin/sh\npnpm lint\n')).toBe('shell')
    expect(projectFileLanguage('config/manifest', '<?xml version="1.0"?>\n<root/>\n')).toBe('xml')
    expect(projectFileLanguage('notes/plain', 'just plain text\n')).toBeUndefined()

    // Ensure at least 70 distinct reachable Monaco language IDs are mapped.
    const probePaths = [
      'a.abap',
      'a.cls',
      'a.azcli',
      'a.bat',
      'a.bicep',
      'a.c',
      'a.clj',
      'a.coffee',
      'a.cpp',
      'a.cs',
      'a.css',
      'a.cypher',
      'a.dart',
      'Dockerfile',
      'a.ex',
      'a.flow',
      'a.ftl',
      'a.fs',
      'a.go',
      'a.gql',
      'a.hbs',
      'a.tf',
      'a.html',
      'a.ini',
      'a.java',
      'a.js',
      'a.json',
      'a.jl',
      'a.kt',
      'a.less',
      'a.liquid',
      'a.lua',
      'a.md',
      'a.mdx',
      'a.s',
      'a.mysql',
      'a.m',
      'a.pas',
      'a.pl',
      'a.pgsql',
      'a.php',
      'a.pq',
      'a.ps1',
      'a.proto',
      'a.pug',
      'a.py',
      'a.qs',
      'a.r',
      'a.cshtml',
      'a.redis',
      'a.rst',
      'a.rb',
      'a.rs',
      'a.scala',
      'a.scm',
      'a.scss',
      'a.sh',
      'a.sol',
      'a.rq',
      'a.sql',
      'a.st',
      'a.swift',
      'a.sv',
      'a.tcl',
      'a.twig',
      'a.ts',
      'a.tsp',
      'a.vb',
      'a.v',
      'a.wgsl',
      'a.xml',
      'a.yaml',
    ]
    const distinctIds = new Set(probePaths.map((p) => projectFileLanguage(p)).filter(Boolean))
    expect(distinctIds.size).toBeGreaterThanOrEqual(70)
  })
})
