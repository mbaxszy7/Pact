import Database from 'better-sqlite3'
import { drizzle as createDrizzleDatabase } from 'drizzle-orm/better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  lstatSync,
  readFileSync,
  realpathSync,
  openSync,
  closeSync,
  linkSync,
  unlinkSync,
} from 'node:fs'
import { dirname, basename, join, resolve } from 'node:path'

import type { PactDrizzleDatabase } from './drizzle-database.js'

import { AppUpdatesRepository } from './app-updates-repository.js'
import {
  DrizzleAppearanceSettingsRepository,
  type AppearanceSettingsRepository,
} from './appearance-settings-repository.js'
import {
  computeSchemaFingerprint,
  EXPECTED_BASELINE_SCHEMA_FINGERPRINT,
  EXPECTED_BASELINE_MIGRATION_HASH,
  EXPECTED_BASELINE_MIGRATION_WHEN,
} from './baseline-schema-fingerprint.js'
import {
  DrizzleCodeIntelligenceSettingsRepository,
  type CodeIntelligenceSettingsRepository,
} from './code-intelligence-settings-repository.js'
import { ConversationRepository } from './conversation-repository.js'
import { DatabasePerformance } from './database-performance.js'
import { DefaultSessionSettingsRepository } from './default-session-settings-repository.js'
import {
  DrizzleKeybindingsSettingsRepository,
  type KeybindingsSettingsRepository,
} from './keybindings-settings-repository.js'
import {
  DrizzleLocaleSettingsRepository,
  type LocaleSettingsRepository,
} from './locale-settings-repository.js'
import { PactSkillsRepository } from './pact-skills-repository.js'
import {
  DrizzlePreferredEditorRepository,
  type PreferredEditorRepository,
} from './preferred-editor-repository.js'
import { ProjectCatalogRepository } from './project-catalog-repository.js'
import { ProjectScriptsRepository } from './project-scripts-repository.js'
import {
  DrizzleRuntimePreparationRepository,
  type RuntimePreparationRepository,
} from './runtime-preparation-repository.js'
import { schema } from './schema/index.js'
import { SearchRepository } from './search-repository.js'
import { SessionRepository } from './session-repository.js'
import { SessionWorktreeRepository } from './session-worktree-repository.js'
import { WorkspaceChangesRepository } from './workspace-changes-repository.js'

export interface PactDatabaseOpenOptions {
  filePath: string
  migrationsFolder: string
  signal?: AbortSignal
  measurePerformance?: boolean
}

export type DatabaseFailureCode =
  | 'DATABASE_IN_USE'
  | 'DATABASE_INCOMPATIBLE'
  | 'DATABASE_BACKUP_FAILED'
  | 'DATABASE_MIGRATION_FAILED'
  | 'DATABASE_STORAGE_FAILED'
export class DatabaseOpenError extends Error {
  override readonly cause: unknown
  readonly code: DatabaseFailureCode
  readonly reason: string
  readonly dataFilePath: string
  readonly backupFilePath: string | undefined
  readonly partialBackupFilePath: string | undefined
  readonly stagingFilePath: string | undefined
  constructor(
    code: DatabaseFailureCode,
    reason: string,
    filePath: string,
    options: {
      cause?: unknown
      backupFilePath?: string
      partialBackupFilePath?: string
      stagingFilePath?: string
    } = {},
  ) {
    super(`Pact database startup stopped: ${reason}. The existing data has been preserved.`)
    this.name = 'DatabaseOpenError'
    this.code = code
    this.reason = reason
    this.dataFilePath = filePath
    this.cause = options.cause
    this.backupFilePath = options.backupFilePath
    this.partialBackupFilePath = options.partialBackupFilePath
    this.stagingFilePath = options.stagingFilePath
  }
}
export class DatabaseMigrationError extends DatabaseOpenError {
  constructor(filePath: string, options: { cause: unknown; stagingFilePath?: string }) {
    super('DATABASE_MIGRATION_FAILED', 'migration-failed', filePath, options)
    this.name = 'DatabaseMigrationError'
  }
}
interface Baseline {
  hash: string
  createdAt: number
  source: string
}
const OPEN_DEADLINE_MS = 30_000
const receiptSql =
  'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT NOT NULL, created_at INTEGER NOT NULL)'

export class PactDatabase {
  // An uncertain native close must retain both handles and stop admission until process exit.
  private static readonly failedOpenCleanup = new Set<{
    sqlite: Database.Database | undefined
    writer: Database.Database | undefined
  }>()
  private state: 'open' | 'closing' | 'closed' | 'close-unconfirmed' = 'open'
  private readonly performanceProbe: DatabasePerformance | undefined

  readonly appUpdatesRepository: AppUpdatesRepository
  readonly appearanceSettingsRepository: AppearanceSettingsRepository
  readonly localeSettingsRepository: LocaleSettingsRepository
  readonly keybindingsSettingsRepository: KeybindingsSettingsRepository
  readonly codeIntelligenceSettingsRepository: CodeIntelligenceSettingsRepository
  readonly preferredEditorRepository: PreferredEditorRepository
  readonly conversationRepository: ConversationRepository
  readonly defaultSessionSettingsRepository: DefaultSessionSettingsRepository
  readonly pactSkillsRepository: PactSkillsRepository
  readonly projectCatalogRepository: ProjectCatalogRepository
  readonly projectScriptsRepository: ProjectScriptsRepository
  readonly searchRepository: SearchRepository
  readonly sessionRepository: SessionRepository
  readonly sessionWorktreeRepository: SessionWorktreeRepository
  get worktreePromotionRepository() {
    return this.conversationRepository.worktreePromotions
  }
  readonly runtimePreparationRepository: RuntimePreparationRepository
  readonly workspaceChangesRepository: WorkspaceChangesRepository

  private constructor(
    private readonly sqlite: Database.Database,
    readonly drizzle: PactDrizzleDatabase,
    private readonly writer: Database.Database | undefined,
    filePath: string,
    measurePerformance = false,
  ) {
    this.performanceProbe = measurePerformance
      ? new DatabasePerformance(sqlite, drizzle, filePath)
      : undefined
    this.appUpdatesRepository = new AppUpdatesRepository(drizzle)
    this.appearanceSettingsRepository = new DrizzleAppearanceSettingsRepository(drizzle)
    this.localeSettingsRepository = new DrizzleLocaleSettingsRepository(drizzle)
    this.keybindingsSettingsRepository = new DrizzleKeybindingsSettingsRepository(drizzle)
    this.codeIntelligenceSettingsRepository = new DrizzleCodeIntelligenceSettingsRepository(drizzle)
    this.preferredEditorRepository = new DrizzlePreferredEditorRepository(drizzle)
    this.conversationRepository = new ConversationRepository(drizzle)
    this.conversationRepository.recoverAbandonedBodyInputs()
    this.defaultSessionSettingsRepository = new DefaultSessionSettingsRepository(drizzle)
    this.pactSkillsRepository = new PactSkillsRepository(drizzle)
    this.projectCatalogRepository = new ProjectCatalogRepository(drizzle)
    this.projectScriptsRepository = new ProjectScriptsRepository(drizzle)
    this.searchRepository = new SearchRepository(drizzle)
    this.sessionRepository = new SessionRepository(drizzle)
    this.sessionWorktreeRepository = new SessionWorktreeRepository(drizzle)
    this.runtimePreparationRepository = new DrizzleRuntimePreparationRepository(drizzle)
    this.workspaceChangesRepository = new WorkspaceChangesRepository(drizzle)
  }

  static async open(options: PactDatabaseOpenOptions): Promise<PactDatabase> {
    if (PactDatabase.failedOpenCleanup.size)
      throw new DatabaseOpenError(
        'DATABASE_STORAGE_FAILED',
        'writer-cleanup-unconfirmed',
        options.filePath,
      )
    const memory = options.filePath === ':memory:'
    const deadline = performance.now() + OPEN_DEADLINE_MS
    const checkDeadline = (): void => {
      if (options.signal?.aborted || performance.now() > deadline)
        throw new DatabaseOpenError(
          'DATABASE_STORAGE_FAILED',
          'opening-cancelled-or-deadline',
          options.filePath,
        )
    }
    let filePath = options.filePath
    let writer: Database.Database | undefined, sqlite: Database.Database | undefined
    let stagingFilePath: string | undefined
    try {
      if (!memory) {
        const requested = resolve(options.filePath)
        PactDatabase.requireExactDriverPath(requested, options.filePath)
        mkdirSync(dirname(requested), { recursive: true, mode: 0o700 })
        filePath = join(realpathSync(dirname(requested)), basename(requested))
        const lockPath = join(dirname(filePath), '.pact-writer.sqlite')
        if (existsSync(lockPath)) PactDatabase.requireRegularFile(lockPath)
        writer = new Database(lockPath, { timeout: 0 })
        try {
          writer.exec('BEGIN EXCLUSIVE')
        } catch (cause) {
          throw new DatabaseOpenError(
            'DATABASE_IN_USE',
            'another-writer-owns-data-directory',
            filePath,
            { cause },
          )
        }
      }
      checkDeadline()
      const baseline = PactDatabase.loadBaseline(options.migrationsFolder)
      const initialize = (db: Database.Database) => {
        db.pragma('foreign_keys = ON')
        db.pragma('synchronous = FULL')
        try {
          db.transaction(() => {
            db.exec(receiptSql)
            const statements = baseline.source.split('--> statement-breakpoint')
            if (statements.length > 4096) throw new Error('Baseline exceeds its statement budget.')
            for (const statement of statements) {
              checkDeadline()
              db.exec(statement)
            }
            db.prepare('INSERT INTO __drizzle_migrations VALUES (1, ?, ?)').run(
              baseline.hash,
              baseline.createdAt,
            )
            PactDatabase.verifyBaseline(db, baseline, filePath)
          })()
        } catch (cause) {
          if (cause instanceof DatabaseOpenError) throw cause
          throw new DatabaseMigrationError(filePath, {
            cause,
            ...(stagingFilePath ? { stagingFilePath } : {}),
          })
        }
      }
      if (memory) {
        sqlite = new Database(':memory:')
        initialize(sqlite)
      } else {
        if (!existsSync(filePath)) {
          stagingFilePath = join(dirname(filePath), `.pact-initialize-${randomUUID()}.sqlite`)
          closeSync(openSync(stagingFilePath, 'wx', 0o600))
          sqlite = new Database(stagingFilePath, { fileMustExist: true })
          initialize(sqlite)
          sqlite.close()
          checkDeadline()
          linkSync(stagingFilePath, filePath)
          unlinkSync(stagingFilePath)
          stagingFilePath = undefined
        } else {
          PactDatabase.requireRegularFile(filePath)
          sqlite = new Database(filePath, { readonly: true, fileMustExist: true, timeout: 0 })
          PactDatabase.verifyBaseline(sqlite, baseline, filePath)
          sqlite.close()
        }
        checkDeadline()
        PactDatabase.requireRegularFile(filePath)
        sqlite = new Database(filePath, { fileMustExist: true, timeout: 0 })
        PactDatabase.verifyBaseline(sqlite, baseline, filePath)
        sqlite.pragma('foreign_keys = ON')
        sqlite.pragma('journal_mode = WAL')
        sqlite.pragma('synchronous = FULL')
        if (
          sqlite.pragma('foreign_keys', { simple: true }) !== 1 ||
          sqlite.pragma('journal_mode', { simple: true }) !== 'wal' ||
          sqlite.pragma('synchronous', { simple: true }) !== 2
        )
          throw new Error('SQLite durability settings were not applied.')
      }
      checkDeadline()
      return new PactDatabase(
        sqlite,
        createDrizzleDatabase(sqlite, { schema }),
        writer,
        filePath,
        options.measurePerformance,
      )
    } catch (cause) {
      // A connection which has not physically closed retains its writer reservation.
      try {
        if (sqlite?.open) sqlite.close()
        if (sqlite?.open) throw new Error('Database close was not confirmed.', { cause })
        if (writer?.open) writer.close()
        if (writer?.open) throw new Error('Writer close was not confirmed.', { cause })
      } catch (closeCause) {
        PactDatabase.failedOpenCleanup.add({ sqlite, writer })
        throw new DatabaseOpenError(
          'DATABASE_STORAGE_FAILED',
          'writer-cleanup-unconfirmed',
          filePath,
          {
            cause: closeCause,
            ...(stagingFilePath ? { stagingFilePath } : {}),
          },
        )
      }
      if (cause instanceof DatabaseOpenError) throw cause
      if (cause instanceof Database.SqliteError && /^SQLITE_(CORRUPT|NOTADB)/u.test(cause.code))
        throw new DatabaseOpenError('DATABASE_INCOMPATIBLE', 'invalid-baseline', filePath, {
          cause,
        })
      throw new DatabaseOpenError(
        'DATABASE_STORAGE_FAILED',
        'storage-or-migration-package-unavailable',
        filePath,
        {
          cause,
          ...(stagingFilePath ? { stagingFilePath } : {}),
        },
      )
    }
  }

  close(): void {
    if (this.state === 'closed') return
    if (this.state !== 'open') throw new Error('Database close is already pending or unconfirmed.')
    this.state = 'closing'
    let probeFailure: unknown
    try {
      this.performanceProbe?.dispose(this.drizzle)
    } catch (error) {
      probeFailure = error
    }
    try {
      if (this.sqlite.open) this.sqlite.close()
      if (this.sqlite.open) throw new Error('Database close was not confirmed.')
      if (this.writer?.open) this.writer.close()
      if (this.writer?.open) throw new Error('Writer close was not confirmed.')
      this.state = 'closed'
    } catch (error) {
      this.state = 'close-unconfirmed'
      PactDatabase.failedOpenCleanup.add({ sqlite: this.sqlite, writer: this.writer })
      throw error
    }
    if (probeFailure !== undefined) throw probeFailure
  }

  private static requireExactDriverPath(path: string, filePath: string): void {
    if (path !== path.trim() || path.includes('\0'))
      throw new DatabaseOpenError(
        'DATABASE_STORAGE_FAILED',
        'database-path-normalization-ambiguous',
        filePath,
      )
  }

  isHealthy(): boolean {
    return this.state === 'open' && this.sqlite.open
  }

  performanceDiagnostics(): ReturnType<DatabasePerformance['snapshot']> | undefined {
    return this.performanceProbe?.snapshot()
  }

  private static requireRegularFile(path: string): void {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
      throw new Error('Database and writer files must be owned regular single-link files')
  }

  private static loadBaseline(folder: string): Baseline {
    const read = (name: string) => {
      const path = join(folder, name)
      const info = lstatSync(path)
      if (!info.isFile() || info.size === 0 || info.size > 1024 * 1024)
        throw new Error('Invalid baseline resource.')
      return readFileSync(path)
    }
    const journal: unknown = JSON.parse(read('meta/_journal.json').toString('utf8'))
    if (!journal || typeof journal !== 'object' || Reflect.get(journal, 'dialect') !== 'sqlite')
      throw new Error('Invalid baseline journal.')
    const entries: unknown = Reflect.get(journal, 'entries')
    if (!Array.isArray(entries) || entries.length !== 1)
      throw new Error('Expected a single baseline.')
    const entry: unknown = entries[0]
    if (
      !entry ||
      typeof entry !== 'object' ||
      Reflect.get(entry, 'idx') !== 0 ||
      Reflect.get(entry, 'tag') !== '0000_initial'
    )
      throw new Error('Unexpected baseline.')
    const createdAt: unknown = Reflect.get(entry, 'when')
    if (typeof createdAt !== 'number' || !Number.isSafeInteger(createdAt) || createdAt <= 0)
      throw new Error('Invalid baseline timestamp.')
    const source = new TextDecoder('utf-8', { fatal: true })
      .decode(read('0000_initial.sql'))
      .replaceAll('\r\n', '\n')
    const hash = createHash('sha256').update(source).digest('hex')
    if (hash !== EXPECTED_BASELINE_MIGRATION_HASH || createdAt !== EXPECTED_BASELINE_MIGRATION_WHEN)
      throw new Error('Invalid baseline migration.')
    return { createdAt, hash, source }
  }

  private static verifyBaseline(db: Database.Database, base: Baseline, filePath: string) {
    try {
      const table = db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='__drizzle_migrations' AND sql=?",
        )
        .get(receiptSql)
      if (
        table &&
        db
          .prepare(
            'SELECT (SELECT count(*) FROM (SELECT 1 FROM __drizzle_migrations LIMIT 2))=1 AND EXISTS (SELECT 1 FROM __drizzle_migrations WHERE id=1 AND hash=? AND created_at=?)',
          )
          .pluck()
          .get(base.hash, base.createdAt) === 1 &&
        db.prepare('SELECT 1 FROM session_catalog_revisions WHERE id=1').pluck().get() === 1 &&
        computeSchemaFingerprint(db) === EXPECTED_BASELINE_SCHEMA_FINGERPRINT
      )
        return
    } catch (cause) {
      if (
        cause instanceof Database.SqliteError &&
        !/^SQLITE_(CORRUPT|NOTADB|ERROR)/u.test(cause.code)
      )
        throw cause
      throw new DatabaseOpenError('DATABASE_INCOMPATIBLE', 'invalid-baseline', filePath, { cause })
    }
    throw new DatabaseOpenError('DATABASE_INCOMPATIBLE', 'baseline-mismatch', filePath)
  }
}
