import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import type { QueryResult } from "pg"
import { Client } from "pg"
import type { MockInstance } from "vitest"
import { dumpSchema } from "./dump-schema/dump-schema.js"
import type { WriteSchemaMode } from "./index.js"
import {
  createDatabaseMigration,
  databaseNeedsMigration,
  dumpSchemaToFile,
  migrateDatabase,
  migrateV2ToV3,
  overwriteDatabaseMd5,
} from "./index.js"

vi.mock("pg", () => {
  const Client = vi.fn(
    class {
      query = vi.fn()
    },
  )
  return {
    escapeIdentifier: (identifier: string) => `"${identifier}"`,
    escapeLiteral: (literal: string) => `'${literal}'`,
    Client,
  }
})
vi.mock("./dump-schema/dump-schema")

const getDigestFromString = (str: string) =>
  crypto
    .createHash("md5")
    .update(new Uint8Array(Buffer.from(str, "utf-8")))
    .digest("hex")

type FileTree = { [name: string]: string | FileTree }

/**
 * Writes a tree of directories and files into the test's temp directory (which process.cwd() points at). Keys are
 * names relative to their parent; string values are file contents and object values are directories.
 */
const writeTree = (tree: FileTree, dir = tempDir) => {
  fs.mkdirSync(dir, { recursive: true })
  for (const [name, value] of Object.entries(tree)) {
    const target = path.join(dir, name)
    if (typeof value === "string") {
      fs.writeFileSync(target, value, "utf8")
    } else {
      writeTree(value, target)
    }
  }
}

let tempDir: string

beforeEach(() => {
  // Each test gets its own real directory, and process.cwd() points at it so default paths
  // (./migrations, ./schema.sql, ./pg_migrate_v2_to_v3_migration.sql) land inside it.
  tempDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "pg-migrate-test-")),
  )
  vi.spyOn(process, "cwd").mockReturnValue(tempDir)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe("createDatabaseMigration()", () => {
  it("creates file with required arguments set", async () => {
    vi.setSystemTime(new Date("2020-01-02T03:04:05Z"))

    const actual = await createDatabaseMigration()

    expect(actual).toBe(
      path.join(process.cwd(), "migrations", "20200102030405.sql"),
    )
  })

  it("creates file with all arguments set", async () => {
    vi.setSystemTime(new Date("2020-01-02T03:04:05Z"))

    const actual = await createDatabaseMigration(
      "it's my _new_ migration!",
      path.join(process.cwd(), "migrationDir"),
    )

    expect(actual).toBe(
      path.join(
        process.cwd(),
        "migrationDir",
        "20200102030405_it_s_my_new_migration.sql",
      ),
    )
  })
})

describe("databaseNeedsMigration()", () => {
  it("returns true when database does not contain migration table", async () => {
    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: false }] } as QueryResult)

    const actual = await databaseNeedsMigration(client)

    expect(actual).toBe(false)
    expect(mockQuery).toHaveBeenCalledTimes(1)
  })

  it("returns true when there are migrations that have not been applied to database", async () => {
    writeTree({
      migrations: {
        "20200102030405_unapplied_migration.sql": "migration1",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<
        () => Promise<QueryResult<{ exists: boolean }>>
      >
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)

    const actual = await databaseNeedsMigration(client)

    expect(actual).toBe(true)
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it("warns when migration is in database and not in filesystem", async () => {
    const mockWarn = vi.fn<typeof console.warn>()
    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({
        rows: [
          {
            filename: "20200102030405_applied_migration.sql",
            md5: "7efb2a07775469cb63c3b4b2d8302e8e",
          },
        ],
      } as QueryResult)

    await databaseNeedsMigration(client, undefined, undefined, {
      debug: () => {},
      warn: mockWarn,
    })

    expect(mockQuery).toHaveBeenCalledTimes(2)
    expect(mockWarn.mock.calls).toStrictEqual([
      [
        "WARNING: Migration 20200102030405_applied_migration.sql has digest 7efb2a07775469cb63c3b4b2d8302e8e in database, and does not exist in files",
      ],
    ])
  })

  it("throws when migration in database and filesystem have different digests", async () => {
    writeTree({
      migrations: {
        "20200102030405.sql": "migration1",
        "20200102030406.sql": "migration2",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({
        rows: [
          {
            filename: "20200102030405.sql",
            md5: "7efb2a07775469cb63c3b4b2d8302e8e",
          },
          {
            filename: "20200102030406.sql",
            md5: "99836b0f4ca50ed7ed998c0141a334e3",
          },
        ],
      } as QueryResult)

    await expect(databaseNeedsMigration(client)).rejects.toThrow(
      "Migration 20200102030406.sql has digest 99836b0f4ca50ed7ed998c0141a334e4 in files, and digest 99836b0f4ca50ed7ed998c0141a334e3 in database",
    )

    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it("returns false when database does not need migration with all arguments set", async () => {
    writeTree({
      migrationDir: {
        "20200102030405_first_migration.sql": "migration1",
        "20200102030406_second_migration.sql": "migration2",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({
        rows: [
          {
            filename: "20200102030405_first_migration.sql",
            md5: "7efb2a07775469cb63c3b4b2d8302e8e",
          },
          {
            filename: "20200102030406_second_migration.sql",
            md5: "99836b0f4ca50ed7ed998c0141a334e4",
          },
        ],
      } as QueryResult)

    const actual = await databaseNeedsMigration(
      client,
      "migrationDir",
      "migrationTable",
      {
        debug: message => console.debug(message),
        warn: message => console.warn(message),
      },
    )

    expect(actual).toBe(false)
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })

  it("returns false when database does not need migration with required arguments set", async () => {
    writeTree({
      migrations: {
        "20200102030405.sql": "migration1",
        "20200102030406.sql": "migration2",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({
        rows: [
          {
            filename: "20200102030405.sql",
            md5: "7efb2a07775469cb63c3b4b2d8302e8e",
          },
          {
            filename: "20200102030406.sql",
            md5: "99836b0f4ca50ed7ed998c0141a334e4",
          },
        ],
      } as QueryResult)

    const actual = await databaseNeedsMigration(client)

    expect(actual).toBe(false)
    expect(mockQuery).toHaveBeenCalledTimes(2)
  })
})

describe("migrateDatabase()", () => {
  it("creates migration table if it does not exist", async () => {
    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await migrateDatabase(client)

    expect(mockQuery).toHaveBeenCalledTimes(5)
    expect(mockQuery.mock.calls[1]).toStrictEqual([
      expect.stringMatching(/^create\stable\s.*/),
    ])
  })

  it("ignores files with invalid names", async () => {
    writeTree({
      migrations: {
        "my-file.sql": "migration1",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await migrateDatabase(client)

    // If query was only called 5 times, then it ignored the migration file.
    expect(mockQuery).toHaveBeenCalledTimes(5)
    expect(mockQuery.mock.calls).not.toContainEqual(
      expect.arrayContaining([expect.stringMatching(/^insert\sinto\s.*/)]),
    )
  })

  it("warns when migration is in database and not in filesystem", async () => {
    writeTree({
      migrations: {},
    })

    const mockWarn = vi.fn<typeof console.warn>()
    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({
        rows: [
          {
            filename: "20200101000000_applied_migration.sql",
            md5: "7efb2a07775469cb63c3b4b2d8302e8e",
          },
        ],
      } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await migrateDatabase(
      client,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        debug: () => {},
        info: () => {},
        warn: mockWarn,
        error: () => {},
      },
    )

    expect(mockQuery).toHaveBeenCalledTimes(5)
    expect(mockWarn.mock.calls).toStrictEqual([
      [
        "WARNING: Migration 20200101000000_applied_migration.sql has digest 7efb2a07775469cb63c3b4b2d8302e8e in database, and does not exist in files",
      ],
    ])
  })

  it("throws when migration in database and filesystem have different digests", async () => {
    writeTree({
      migrations: {
        "20200101000000_first_migration.sql": "migration1",
        "20200101000001_second_migration.sql": "migration2",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({
        rows: [
          {
            filename: "20200101000000_first_migration.sql",
            md5: "7efb2a07775469cb63c3b4b2d8302e8e",
          },
          {
            filename: "20200101000001_second_migration.sql",
            md5: "99836b0f4ca50ed7ed998c0141a334e3",
          },
        ],
      } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await expect(migrateDatabase(client)).rejects.toThrow(
      "Migration 20200101000001_second_migration.sql has digest 99836b0f4ca50ed7ed998c0141a334e4 in files, and digest 99836b0f4ca50ed7ed998c0141a334e3 in database",
    )

    expect(mockQuery).toHaveBeenCalledTimes(5)
  })

  it("applies migration with transaction", async () => {
    const schemaFilePath = path.join(process.cwd(), "schema.sql")

    // Generate 101 migrations.
    const files = [...Array.from({ length: 101 })].map<{
      filename: string
      content: string
      digest: string
    }>((_, i) => ({
      filename: `2020010100${i.toString().padStart(4, "0")}.sql`,
      content: `migration${i}-1;migration${i}-2;`,
      digest: getDigestFromString(`migration${i}-1;migration${i}-2;`),
    }))

    writeTree({
      "schema.sql": "old-schema",
      migrations: files.reduce(
        (map, { filename, content }) => {
          map[filename] = content
          return map
        },
        {} as Record<string, string>,
      ),
    })

    const mockDumpSchema = vi
      .mocked(dumpSchema)
      .mockResolvedValueOnce("new-schema")

    let queryCount = 0
    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    ).mockImplementation(async () => {
      ++queryCount
      if (queryCount === 1) {
        // Acquire lock
        return { rows: [{ acquired: true }] } as QueryResult
      }
      if (queryCount === 2) {
        // Create migration table if not exists
        return { rows: [] as unknown[] } as QueryResult
      }
      if (queryCount === 3) {
        // Check migration table exists
        return { rows: [{ exists: true }] } as QueryResult
      }
      if (queryCount === 4) {
        // Select existing digests
        return { rows: [] as unknown[] } as QueryResult
      }
      if (queryCount < 101 * 4 + 4) {
        // 4 queries per migration:
        // - Begin transaction
        // - Apply migration
        // - Insert migration row
        // - Commit
        return { rows: [] as unknown[] } as QueryResult
      }
      // Release lock
      return { rows: [{ released: true }] } as QueryResult
    })

    await migrateDatabase(client)

    expect(mockQuery).toHaveBeenCalledTimes(409)
    expect(mockDumpSchema.mock.calls).toStrictEqual([[client, "migrations"]])
    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("new-schema")
  })

  it("applies migration without transaction", async () => {
    const migration = `-- no_transaction
-- Semicolon inside string literal should not be treated as command separator.
update my_table set column = 'value1;value2';
migration2`

    writeTree({
      "schema.sql": "old-schema",
      migrations: {
        "20200101000000.sql": migration,
      },
    })

    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Apply migration command 1
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Apply migration command 2
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Insert migration row
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await migrateDatabase(client)

    expect(mockQuery).toHaveBeenCalledTimes(8)
  })

  it("updates statement_timeout when value is provided", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: {
        "20200101000000_first_migration.sql": "migration1",
      },
    })

    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Select statement timeout
      .mockResolvedValueOnce({
        rows: [{ statement_timeout: "0" }],
      } as QueryResult)
      // Update statement timeout
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Begin transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Apply migration
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Insert migration row
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Commit transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)
      // Update statement timeout
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)

    await migrateDatabase(
      client,
      undefined,
      undefined,
      undefined,
      undefined,
      300,
    )

    expect(mockQuery).toHaveBeenCalledTimes(12)
    expect(mockQuery.mock.calls[0]).toStrictEqual(["show statement_timeout;"])
    expect(mockQuery.mock.calls[1]).toStrictEqual([
      "select set_config('statement_timeout', $1, false);",
      ["300s"],
    ])
    expect(mockQuery.mock.calls[11]).toStrictEqual([
      "select set_config('statement_timeout', $1, false);",
      ["0"],
    ])
  })

  it("throws when throwOnChangedSchema=true and schema is changed by migration", async () => {
    const migration = "migration1"

    writeTree({
      "schema.sql": "old-schema",
      migrations: {
        "20200101000000.sql": migration,
      },
    })

    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")

    const client = new Client()
    ;(vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>)
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Begin transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Run migration
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Insert migration row
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Commit transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await expect(
      migrateDatabase(client, undefined, undefined, undefined, true),
    ).rejects.toThrow("Database schema does not match schema file")
  })

  it("does not throw when throwOnChangedSchema=true and schema is not changed by migration", async () => {
    const migration = "migration1"

    writeTree({
      "schema.sql": "old-schema",
      migrations: {
        "20200101000000.sql": migration,
      },
    })

    vi.mocked(dumpSchema).mockResolvedValueOnce("old-schema")

    const client = new Client()
    ;(vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>)
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Create migration table if not exists
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Select existing digests
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Begin transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Run migration
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Insert migration row
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Commit transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await expect(
      migrateDatabase(client, undefined, undefined, undefined, true),
    ).resolves.not.toThrow()
  })
})

describe("migrateDatabase() error handling", () => {
  // Assigned in beforeEach: process.cwd() only points at the temp dir once a test is running.
  let migrationDir: string
  let schemaFilePath: string

  beforeEach(() => {
    migrationDir = path.join(process.cwd(), "migrations")
    schemaFilePath = path.join(process.cwd(), "schema.sql")
  })

  const createLog = () => ({
    debug: vi.fn<(message: unknown) => void>(),
    info: vi.fn<(message: unknown) => void>(),
    warn: vi.fn<(message: unknown) => void>(),
    error: vi.fn<(message: unknown) => void>(),
  })

  /**
   * Creates a client whose query() responds based on the SQL text rather than call order. `override` runs first; if it
   * returns a value that is used as the result, and if it throws the query rejects.
   */
  const createClient = (
    override: (
      sql: string,
      values?: unknown[],
    ) => Partial<QueryResult> | undefined = () => undefined,
  ) => {
    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as unknown as MockInstance<
        (sql: string, values?: unknown[]) => Promise<QueryResult>
      >
    ).mockImplementation(async (sql: string, values?: unknown[]) => {
      const overridden = override(sql, values)
      if (overridden) {
        return overridden as QueryResult
      }
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ acquired: true }] } as QueryResult
      }
      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ released: true }] } as QueryResult
      }
      if (sql.includes("information_schema.tables")) {
        return { rows: [{ exists: true }] } as QueryResult
      }
      if (sql.startsWith("show statement_timeout")) {
        return { rows: [{ statement_timeout: "0" }] } as QueryResult
      }
      return { rows: [] as unknown[] } as QueryResult
    })
    const sqls = () => mockQuery.mock.calls.map(([sql]) => sql)
    return { client, mockQuery, sqls }
  }

  const runMigrate = (
    client: Client,
    log: ReturnType<typeof createLog>,
    statementTimeoutSeconds?: number,
  ) =>
    migrateDatabase(
      client,
      migrationDir,
      "migrations",
      schemaFilePath,
      false,
      statementTimeoutSeconds,
      log,
    )

  it("throws, rolls back, and releases the lock when a migration file is empty", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000_empty.sql": "  \n\n  " },
    })
    const { client, sqls } = createClient()

    await expect(runMigrate(client, createLog())).rejects.toThrow(
      "File 20200101000000_empty.sql is empty",
    )

    expect(sqls()).toContain("begin transaction;")
    expect(sqls()).toContain("rollback;")
    expect(sqls()).not.toContain("commit;")
    expect(sqls().some(sql => sql.startsWith("insert into"))).toBe(false)
    expect(sqls().at(-1)).toContain("pg_advisory_unlock")
    expect(dumpSchema).not.toHaveBeenCalled()
  })

  it("rolls back, releases the lock, and stops applying migrations when a migration fails", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: {
        "20200101000000_first.sql": "first",
        "20200101000001_second.sql": "second",
        "20200101000002_third.sql": "third",
      },
    })
    const { client, sqls } = createClient(sql => {
      if (sql === "second") {
        throw new Error("syntax error at or near second")
      }
      return undefined
    })

    await expect(runMigrate(client, createLog())).rejects.toThrow(
      "syntax error at or near second",
    )

    const inserts = sqls().filter(sql => sql.startsWith("insert into"))
    expect(inserts).toHaveLength(1)
    expect(inserts[0]).toContain("'20200101000000_first.sql'")
    expect(sqls()).not.toContain("third")
    expect(sqls().filter(sql => sql === "commit;")).toHaveLength(1)
    expect(sqls().filter(sql => sql === "rollback;")).toHaveLength(1)
    expect(sqls().at(-1)).toContain("pg_advisory_unlock")
    expect(dumpSchema).not.toHaveBeenCalled()
    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("old-schema")
  })

  it("logs a rollback failure and rethrows the original migration error", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "bad" },
    })
    const rollbackError = new Error("connection terminated")
    const { client, sqls } = createClient(sql => {
      if (sql === "bad") {
        throw new Error("migration failed")
      }
      if (sql === "rollback;") {
        throw rollbackError
      }
      return undefined
    })
    const log = createLog()

    await expect(runMigrate(client, log)).rejects.toThrow("migration failed")

    expect(log.error).toHaveBeenCalledWith(rollbackError)
    expect(sqls().at(-1)).toContain("pg_advisory_unlock")
  })

  it("does not roll back when a no_transaction migration fails", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: {
        "20200101000000.sql":
          "-- no_transaction\ncreate index concurrently a on t (a);\nbad;",
      },
    })
    const { client, sqls } = createClient(sql => {
      if (sql === "bad") {
        throw new Error("migration failed")
      }
      return undefined
    })

    await expect(runMigrate(client, createLog())).rejects.toThrow(
      "migration failed",
    )

    expect(sqls()).not.toContain("begin transaction;")
    expect(sqls()).not.toContain("rollback;")
    // The first command was applied before the failure.
    expect(sqls()).toContain(
      "-- no_transaction\ncreate index concurrently a on t (a)",
    )
    expect(sqls().some(sql => sql.startsWith("insert into"))).toBe(false)
  })

  it("logs and swallows an error when releasing the lock fails after success", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "migration1" },
    })
    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")
    const unlockError = new Error("unlock failed")
    const { client } = createClient(sql => {
      if (sql.includes("pg_advisory_unlock")) {
        throw unlockError
      }
      return undefined
    })
    const log = createLog()

    await expect(runMigrate(client, log)).resolves.toBeUndefined()

    expect(log.error).toHaveBeenCalledWith(unlockError)
    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("new-schema")
  })

  it("rethrows the migration error, not the lock release error, when both fail", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "bad" },
    })
    const unlockError = new Error("unlock failed")
    const { client } = createClient(sql => {
      if (sql === "bad") {
        throw new Error("migration failed")
      }
      if (sql.includes("pg_advisory_unlock")) {
        throw unlockError
      }
      return undefined
    })
    const log = createLog()

    await expect(runMigrate(client, log)).rejects.toThrow("migration failed")
    expect(log.error).toHaveBeenCalledWith(unlockError)
  })

  it("releases the lock when the migration table cannot be created", async () => {
    writeTree({ migrations: {} })
    const { client, sqls } = createClient(sql => {
      if (sql.startsWith("create table if not exists")) {
        throw new Error("permission denied for schema public")
      }
      return undefined
    })

    await expect(runMigrate(client, createLog())).rejects.toThrow(
      "permission denied for schema public",
    )
    expect(sqls().at(-1)).toContain("pg_advisory_unlock")
  })

  it("does not apply migrations or release the lock when acquiring the lock fails", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "migration1" },
    })
    const { client, sqls } = createClient(sql => {
      if (sql.includes("pg_try_advisory_lock")) {
        throw new Error("connection refused")
      }
      return undefined
    })

    await expect(runMigrate(client, createLog())).rejects.toThrow(
      "connection refused",
    )
    expect(sqls()).not.toContain("migration1")
    expect(sqls().some(sql => sql.includes("pg_advisory_unlock"))).toBe(false)
  })

  it("restores statement_timeout when a migration fails", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "bad" },
    })
    const { client, mockQuery } = createClient(sql => {
      if (sql === "bad") {
        throw new Error("migration failed")
      }
      return undefined
    })

    await expect(runMigrate(client, createLog(), 300)).rejects.toThrow(
      "migration failed",
    )

    expect(mockQuery.mock.calls.at(-1)).toStrictEqual([
      "select set_config('statement_timeout', $1, false);",
      ["0"],
    ])
  })

  it("restores statement_timeout when acquiring the lock fails", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "migration1" },
    })
    const { client, mockQuery } = createClient(sql => {
      if (sql.includes("pg_try_advisory_lock")) {
        throw new Error("connection refused")
      }
      return undefined
    })

    await expect(runMigrate(client, createLog(), 300)).rejects.toThrow(
      "connection refused",
    )

    expect(mockQuery.mock.calls.at(-1)).toStrictEqual([
      "select set_config('statement_timeout', $1, false);",
      ["0"],
    ])
  })

  it("logs a statement_timeout restore failure without masking the migration error", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "bad" },
    })
    const restoreError = new Error("restore failed")
    const { client } = createClient((sql, values) => {
      if (sql === "bad") {
        throw new Error("migration failed")
      }
      if (
        sql.includes("set_config('statement_timeout'") &&
        values?.[0] === "0"
      ) {
        throw restoreError
      }
      return undefined
    })
    const log = createLog()

    await expect(runMigrate(client, log, 300)).rejects.toThrow(
      "migration failed",
    )
    expect(log.error).toHaveBeenCalledWith(restoreError)
  })

  it("restores statement_timeout when there are no migrations to apply", async () => {
    writeTree({ "schema.sql": "old-schema", migrations: {} })
    const { client, mockQuery } = createClient()

    await runMigrate(client, createLog(), 300)

    expect(mockQuery.mock.calls.at(-1)).toStrictEqual([
      "select set_config('statement_timeout', $1, false);",
      ["0"],
    ])
  })
})

describe("migrateDatabase() writeSchema", () => {
  let schemaFilePath: string

  beforeEach(() => {
    schemaFilePath = path.join(process.cwd(), "schema.sql")
  })

  const createClient = () => {
    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as unknown as MockInstance<
        (sql: string) => Promise<QueryResult>
      >
    ).mockImplementation(async (sql: string) => {
      if (sql.includes("pg_try_advisory_lock")) {
        return { rows: [{ acquired: true }] } as QueryResult
      }
      if (sql.includes("pg_advisory_unlock")) {
        return { rows: [{ released: true }] } as QueryResult
      }
      if (sql.includes("information_schema.tables")) {
        return { rows: [{ exists: true }] } as QueryResult
      }
      return { rows: [] as unknown[] } as QueryResult
    })
    return { client, mockQuery }
  }

  const runMigrate = (
    client: Client,
    writeSchema?: WriteSchemaMode,
    throwOnChangedSchema = false,
    schemaFile?: string,
  ) =>
    migrateDatabase(
      client,
      undefined,
      undefined,
      schemaFile,
      throwOnChangedSchema,
      undefined,
      undefined,
      writeSchema,
    )

  it("does not write schema by default when there are no migrations to apply", async () => {
    writeTree({ "schema.sql": "old-schema", migrations: {} })
    const { client } = createClient()

    await runMigrate(client)

    expect(dumpSchema).not.toHaveBeenCalled()
    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("old-schema")
  })

  it("creates a missing schema file when always and there are no migrations to apply", async () => {
    writeTree({ migrations: {} })
    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")
    const { client } = createClient()

    await runMigrate(client, "always")

    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("new-schema")
  })

  it("throws and releases the lock when always, throwOnChangedSchema=true, and schema differs with no migrations to apply", async () => {
    writeTree({ "schema.sql": "old-schema", migrations: {} })
    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")
    const { client, mockQuery } = createClient()

    await expect(runMigrate(client, "always", true)).rejects.toThrow(
      `Database schema does not match schema file ${schemaFilePath}`,
    )

    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("old-schema")
    expect(mockQuery.mock.calls.at(-1)?.[0]).toContain("pg_advisory_unlock")
  })

  it("applies migrations without writing schema when never", async () => {
    writeTree({
      "schema.sql": "old-schema",
      migrations: { "20200101000000.sql": "migration1" },
    })
    const { client, mockQuery } = createClient()

    await runMigrate(client, "never")

    expect(mockQuery.mock.calls.map(([sql]) => sql)).toContain("migration1")
    expect(dumpSchema).not.toHaveBeenCalled()
    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("old-schema")
  })

  it("throws before querying when never is combined with throwOnChangedSchema=true", async () => {
    const { client, mockQuery } = createClient()

    await expect(runMigrate(client, "never", true)).rejects.toThrow(
      "Cannot throw on changed schema when the schema file is never written",
    )
    expect(mockQuery).not.toHaveBeenCalled()
  })

  it("throws before querying when always is combined with an empty schema file path", async () => {
    const { client, mockQuery } = createClient()

    await expect(runMigrate(client, "always", false, "")).rejects.toThrow(
      "Cannot always write the schema file when no schema file path is provided",
    )
    expect(mockQuery).not.toHaveBeenCalled()
  })
})

describe("migrateV2ToV3", () => {
  it("throws if migration directory does not exist", async () => {
    await expect(migrateV2ToV3(new Client())).rejects.toThrow(
      /^The directory .* does not exist$/,
    )
  })

  it("throws if migration table does not exist", async () => {
    writeTree({
      migrations: {
        "20200101000000_first_migration.sql": "migration1",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: false }] } as QueryResult)

    await expect(migrateV2ToV3(client)).rejects.toThrow(
      "The migration table migrations does not exist",
    )

    expect(mockQuery).toHaveBeenCalledTimes(1)
  })

  it("drops and recreates migration table, renames files, and writes pg_migrate_v2_to_v3_migration.sql", async () => {
    const schemaFilePath = path.join(process.cwd(), "schema.sql")
    writeTree({
      migrations: {
        "0001.sql": "migration1",
        "0002.sql": "migration2",
        "0003.sql": "migration3",
      },
    })

    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Begin transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Select existing migrations
      .mockResolvedValueOnce({
        rows: [
          {
            version: 1,
            md5: "7efb2a07775469cb63c3b4b2d8302e8e",
            applied_at: "2020-01-02T03:04:05Z",
          },
          {
            version: 2,
            md5: "99836b0f4ca50ed7ed998c0141a334e4",
            applied_at: "2020-02-03T04:05:06Z",
          },
          {
            version: 3,
            md5: "855c86c7fb7b67c95e7de5a0a8b63b84",
            applied_at: "2020-03-04T05:06:07Z",
          },
        ],
      } as QueryResult)
      // Drop migrations table
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Create migrations table
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Insert migration 1
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Insert migration 2
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Insert migration 3
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Commit transaction
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await migrateV2ToV3(client)

    const actualFilenames = (
      await fs.promises.readdir(path.join(process.cwd(), "migrations"))
    ).sort()
    const actualV2ToV3MigrationScript = await fs.promises.readFile(
      path.join(process.cwd(), "pg_migrate_v2_to_v3_migration.sql"),
      "utf-8",
    )

    expect(mockQuery).toHaveBeenCalledTimes(11)
    expect(mockQuery.mock.calls[3]).toStrictEqual([
      "select version, md5, to_json(applied_at_utc at time zone 'UTC') as applied_at from public.\"migrations\" order by version;",
    ])
    expect(mockQuery.mock.calls[4]).toStrictEqual([
      'drop table if exists public."migrations";',
    ])
    expect(mockQuery.mock.calls[6]).toStrictEqual([
      "insert into public.\"migrations\" (filename, md5, applied_at_utc) values ('20200102030405.sql', '7efb2a07775469cb63c3b4b2d8302e8e', '2020-01-02T03:04:05.000Z');",
    ])
    expect(mockQuery.mock.calls[7]).toStrictEqual([
      "insert into public.\"migrations\" (filename, md5, applied_at_utc) values ('20200203040506.sql', '99836b0f4ca50ed7ed998c0141a334e4', '2020-02-03T04:05:06.000Z');",
    ])
    expect(mockQuery.mock.calls[8]).toStrictEqual([
      "insert into public.\"migrations\" (filename, md5, applied_at_utc) values ('20200304050607.sql', '855c86c7fb7b67c95e7de5a0a8b63b84', '2020-03-04T05:06:07.000Z');",
    ])
    expect(actualFilenames).toStrictEqual([
      "20200102030405.sql",
      "20200203040506.sql",
      "20200304050607.sql",
    ])
    expect(actualV2ToV3MigrationScript).toStrictEqual(`begin transaction;
drop table if exists public."migrations";
create table if not exists public."migrations" (filename text collate "C" not null primary key, md5 char(32) not null, applied_at_utc timestamp not null default (now() at time zone 'UTC'));
insert into public."migrations" (filename, md5, applied_at_utc) values ('20200102030405.sql', '7efb2a07775469cb63c3b4b2d8302e8e', '2020-01-02T03:04:05.000Z');
insert into public."migrations" (filename, md5, applied_at_utc) values ('20200203040506.sql', '99836b0f4ca50ed7ed998c0141a334e4', '2020-02-03T04:05:06.000Z');
insert into public."migrations" (filename, md5, applied_at_utc) values ('20200304050607.sql', '855c86c7fb7b67c95e7de5a0a8b63b84', '2020-03-04T05:06:07.000Z');
commit;`)
    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("new-schema")
  })
})

describe("overwriteDatabaseMd5()", () => {
  it("throws when migration file does not exist", async () => {
    await expect(
      overwriteDatabaseMd5(new Client(), "path/to/migration-file.sql"),
    ).rejects.toThrow(/^The file .* does not exist$/)
  })

  it("throws when migration table does not exist", async () => {
    writeTree({
      migrations: {
        "20200101000000_first_migration.sql": "migration1",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: false }] } as QueryResult)

    await expect(
      overwriteDatabaseMd5(
        client,
        path.join(
          process.cwd(),
          "migrations",
          "20200101000000_first_migration.sql",
        ),
      ),
    ).rejects.toThrow("The migration table migrations does not exist")

    expect(mockQuery).toHaveBeenCalledTimes(1)
  })

  it("throws when migration row is not in table", async () => {
    writeTree({
      migrations: {
        "20200101000000_first_migration.sql": "migration1",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Acquire lock
      .mockResolvedValueOnce({
        rows: [{ acquired: true }],
        rowCount: 0,
      } as QueryResult)
      // Select existing digest
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await expect(
      overwriteDatabaseMd5(
        client,
        path.join(
          process.cwd(),
          "migrations",
          "20200101000000_first_migration.sql",
        ),
      ),
    ).rejects.toThrow(
      "No migration with filename 20200101000000_first_migration.sql exists in the database, cannot overwrite MD5 digest",
    )

    expect(mockQuery).toHaveBeenCalledTimes(4)
  })

  it("updates database md5 to match file md5", async () => {
    writeTree({
      migrations: {
        "20200101000000_first_migration.sql": "migration1",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Select existing digest
      .mockResolvedValueOnce({
        rows: [{ md5: "7efb2a07775469cb63c3b4b2d8302e8f" }],
      } as QueryResult)
      // Update md5
      .mockResolvedValueOnce({ rows: [] as unknown[] } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await overwriteDatabaseMd5(
      client,
      path.join(
        process.cwd(),
        "migrations",
        "20200101000000_first_migration.sql",
      ),
    )

    expect(mockQuery).toHaveBeenCalledTimes(5)
    expect(mockQuery.mock.calls[3]).toStrictEqual([
      `update public."migrations" set
        md5 = $2
      where
        filename = $1`,
      [
        "20200101000000_first_migration.sql",
        "7efb2a07775469cb63c3b4b2d8302e8e",
      ],
    ])
  })

  it("does not update database md5 when digests already match", async () => {
    writeTree({
      migrations: {
        "20200101000000_first_migration.sql": "migration1",
      },
    })

    const client = new Client()
    const mockQuery = (
      vi.spyOn(client, "query") as MockInstance<() => Promise<QueryResult>>
    )
      // Check migration table exists
      .mockResolvedValueOnce({ rows: [{ exists: true }] } as QueryResult)
      // Acquire lock
      .mockResolvedValueOnce({ rows: [{ acquired: true }] } as QueryResult)
      // Select existing digest
      .mockResolvedValueOnce({
        rows: [{ md5: "7efb2a07775469cb63c3b4b2d8302e8e" }],
      } as QueryResult)
      // Release lock
      .mockResolvedValueOnce({ rows: [{ released: true }] } as QueryResult)

    await overwriteDatabaseMd5(
      client,
      path.join(
        process.cwd(),
        "migrations",
        "20200101000000_first_migration.sql",
      ),
    )

    // If it was called 4 times, then no update command was sent.
    expect(mockQuery).toHaveBeenCalledTimes(4)
  })
})

describe("dumpSchemaToFile()", () => {
  it("updates schema file with current database schema", async () => {
    const schemaFilePath = path.join(process.cwd(), "schema.sql")

    writeTree({
      "schema.sql": "old-schema",
    })

    const mockDumpSchema = vi
      .mocked(dumpSchema)
      .mockResolvedValueOnce("new-schema")

    const client = new Client()

    await dumpSchemaToFile(client, schemaFilePath, "migration_table")

    expect(mockDumpSchema.mock.calls).toStrictEqual([
      [client, "migration_table"],
    ])
    expect(fs.readFileSync(schemaFilePath, "utf-8")).toBe("new-schema")
  })

  it("throws when throwOnChangedSchema=true and schema is changed by migration", async () => {
    const schemaFilePath = path.join(process.cwd(), "schema.sql")

    writeTree({
      "schema.sql": "old-schema",
    })

    vi.mocked(dumpSchema).mockResolvedValueOnce("new-schema")

    const client = new Client()

    await expect(
      dumpSchemaToFile(client, schemaFilePath, undefined, true),
    ).rejects.toThrow("Database schema does not match schema file")
  })

  it("does not throw when throwOnChangedSchema=true and schema is not changed by migration", async () => {
    const schemaFilePath = path.join(process.cwd(), "schema.sql")

    writeTree({
      "schema.sql": "old-schema",
    })

    const mockInfo = vi.fn<typeof console.warn>()

    vi.mocked(dumpSchema).mockResolvedValueOnce("old-schema")

    const client = new Client()

    await expect(
      dumpSchemaToFile(client, schemaFilePath, undefined, false, {
        info: mockInfo,
      }),
    ).resolves.not.toThrow()
    expect(mockInfo).toHaveBeenCalledWith(
      "Not updating schema file - no changes detected",
    )
  })

  it("logs and exits when schema path is falsy", async () => {
    const mockInfo = vi.fn<typeof console.warn>()

    const client = new Client()

    await dumpSchemaToFile(client, "", undefined, undefined, {
      info: mockInfo,
    })

    expect(mockInfo.mock.calls).toStrictEqual([
      ["Not updating schema file - no path was provided"],
    ])
    expect(vi.mocked(dumpSchema)).not.toHaveBeenCalled()
  })
})
