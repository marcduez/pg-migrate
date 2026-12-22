import fs from "fs"
import os from "os"
import path from "path"
import type { ClientBase } from "pg"
import {
  acquireLock,
  getTimestampString,
  normalizeMigrationName,
  releaseLock,
  shouldCreateTransactionForFile,
  splitSqlCommands,
} from "./utils.js"

const createFakeClient = () => {
  const query = vi.fn()
  return { client: { query } as unknown as ClientBase, query }
}

describe("splitSqlCommands()", () => {
  it.each([
    ["a single command", "select 1;", ["select 1"]],
    ["a command without trailing semicolon", "select 1", ["select 1"]],
    ["multiple commands", "select 1; select 2;", ["select 1", "select 2"]],
    [
      "multi-line commands",
      "create table t (\n  id int\n);\n\ninsert into t values (1);\n",
      ["create table t (\n  id int\n)", "insert into t values (1)"],
    ],
    ["empty commands", "select 1;;  ;\n select 2", ["select 1", "select 2"]],
    ["an empty string", "", []],
    ["whitespace only", "  \n\t ", []],
    [
      "a semicolon inside a string literal",
      "update t set c = 'a;b'; select 2;",
      ["update t set c = 'a;b'", "select 2"],
    ],
    [
      "a semicolon inside a string literal with doubled quotes",
      "select 'it''s; fine'; select 2;",
      ["select 'it''s; fine'", "select 2"],
    ],
    [
      "an apostrophe in a comment before the first semicolon",
      "-- don't do this\nselect 1; select 2;",
      ["-- don't do this\nselect 1", "select 2"],
    ],
  ])("splits %s", (_, sql, expected) => {
    expect(splitSqlCommands(sql)).toStrictEqual(expected)
  })

  // The cases below document known limitations of the regex-based splitter. They are expected to fail until the
  // splitter understands more SQL syntax; when one starts passing, change `it.fails` to `it`.

  it.fails("does not split inside dollar-quoted function bodies", () => {
    expect(
      splitSqlCommands(
        "create function f() returns int as $$ begin return 1; end; $$ language plpgsql; select 1;",
      ),
    ).toStrictEqual([
      "create function f() returns int as $$ begin return 1; end; $$ language plpgsql",
      "select 1",
    ])
  })

  it.fails(
    "splits correctly when a line comment after a semicolon contains an apostrophe",
    () => {
      expect(
        splitSqlCommands("select 1; -- don't\nselect 2; select 3;"),
      ).toStrictEqual(["select 1", "-- don't\nselect 2", "select 3"])
    },
  )

  it.fails("does not split inside double-quoted identifiers", () => {
    expect(
      splitSqlCommands('create table "a;b" (id int); select 2;'),
    ).toStrictEqual(['create table "a;b" (id int)', "select 2"])
  })

  it.fails("does not split inside block comments", () => {
    expect(splitSqlCommands("/* x; y */ select 1;")).toStrictEqual([
      "/* x; y */ select 1",
    ])
  })
})

describe("shouldCreateTransactionForFile()", () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pg-migrate-test-"))
  })

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true })
  })

  const writeFile = (content: string) => {
    const filePath = path.join(tempDir, "migration.sql")
    fs.writeFileSync(filePath, content, "utf8")
    return filePath
  }

  it.each([
    {
      name: "a regular migration",
      content: "create table t (id int);",
      expected: true,
    },
    { name: "an empty file", content: "", expected: true },
    {
      name: "the directive on the first line",
      content: "-- no_transaction\nselect 1;",
      expected: false,
    },
    {
      name: "the directive as the only content",
      content: "-- no_transaction",
      expected: false,
    },
    {
      name: "the directive with surrounding whitespace",
      content: "   -- no_transaction  \nselect 1;",
      expected: false,
    },
    {
      name: "the directive with CRLF line endings",
      content: "-- no_transaction\r\nselect 1;",
      expected: false,
    },
    // Only the first line is considered.
    {
      name: "the directive on the second line",
      content: "\n-- no_transaction\nselect 1;",
      expected: true,
    },
    // The directive must match exactly.
    {
      name: "an uppercase directive",
      content: "-- NO_TRANSACTION\nselect 1;",
      expected: true,
    },
    {
      name: "a directive without a space",
      content: "--no_transaction\nselect 1;",
      expected: true,
    },
  ])("returns $expected for $name", async ({ content, expected }) => {
    await expect(
      shouldCreateTransactionForFile(writeFile(content)),
    ).resolves.toBe(expected)
  })

  it("rejects when the file does not exist", async () => {
    await expect(
      shouldCreateTransactionForFile(path.join(tempDir, "missing.sql")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects when the path is a directory", async () => {
    await expect(shouldCreateTransactionForFile(tempDir)).rejects.toMatchObject(
      { code: "EISDIR" },
    )
  })
})

describe("normalizeMigrationName()", () => {
  it.each([
    ["add_users_table", "add_users_table"],
    ["Add Users Table", "add_users_table"],
    ["CamelCase123", "camelcase123"],
    ["it's my _new_ migration!", "it_s_my_new_migration"],
    ["  A--B  ", "a_b"],
    ["___leading_and_trailing___", "leading_and_trailing"],
    ["!!!", ""],
    ["", ""],
    // Non-ASCII letters are not in [a-z0-9] and are replaced.
    ["Héllo Wörld", "h_llo_w_rld"],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeMigrationName(input)).toBe(expected)
  })
})

describe("getTimestampString()", () => {
  it.each([
    ["2020-01-02T03:04:05Z", "20200102030405"],
    ["2020-12-31T23:59:59.999Z", "20201231235959"],
    ["1999-09-09T09:09:09Z", "19990909090909"],
    // Non-UTC instants are converted to UTC (this rolls over to the next day).
    ["2020-06-15T23:30:00-05:00", "20200616043000"],
  ])("formats %s as %s", (iso, expected) => {
    expect(getTimestampString(new Date(iso))).toBe(expected)
  })

  it("defaults to the current time", () => {
    vi.useFakeTimers({ now: new Date("2021-03-04T05:06:07Z") })
    try {
      expect(getTimestampString()).toBe("20210304050607")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("acquireLock()", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    // Remove jitter so backoff times are exact.
    vi.spyOn(Math, "random").mockReturnValue(0.5)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("resolves immediately when the lock is acquired on the first attempt", async () => {
    const { client, query } = createFakeClient()
    query.mockResolvedValueOnce({ rows: [{ acquired: true }] })

    await acquireLock(client)

    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0]).toStrictEqual([
      "select pg_try_advisory_lock($1, $2) as acquired;",
      [1477123592, 1012360337],
    ])
  })

  it("retries with backoff until the lock is acquired", async () => {
    const { client, query } = createFakeClient()
    query
      .mockResolvedValueOnce({ rows: [{ acquired: false }] })
      .mockResolvedValueOnce({ rows: [{ acquired: false }] })
      .mockResolvedValueOnce({ rows: [{ acquired: true }] })

    const promise = acquireLock(client)

    await vi.advanceTimersByTimeAsync(0)
    expect(query).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(199)
    expect(query).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(query).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(499)
    expect(query).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(query).toHaveBeenCalledTimes(3)

    await expect(promise).resolves.toBeUndefined()
  })

  it("throws after exhausting all retries", async () => {
    const { client, query } = createFakeClient()
    query.mockResolvedValue({ rows: [{ acquired: false }] })

    // Capture the outcome eagerly so a rejection is never unhandled while timers advance.
    const outcome = acquireLock(client).then(
      () => undefined,
      (error: unknown) => error,
    )

    await vi.advanceTimersByTimeAsync(200 + 500 + 1000)
    expect(await outcome).toMatchObject({ message: "Could not acquire lock" })

    expect(query).toHaveBeenCalledTimes(3)
  })

  it("applies jitter to the backoff", async () => {
    // Math.random() = 0 gives -50ms of jitter.
    vi.mocked(Math.random).mockReturnValue(0)
    const { client, query } = createFakeClient()
    query
      .mockResolvedValueOnce({ rows: [{ acquired: false }] })
      .mockResolvedValueOnce({ rows: [{ acquired: true }] })

    const promise = acquireLock(client)

    await vi.advanceTimersByTimeAsync(149)
    expect(query).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(query).toHaveBeenCalledTimes(2)

    await promise
  })

  it("propagates query errors without retrying", async () => {
    const { client, query } = createFakeClient()
    query.mockRejectedValueOnce(new Error("connection lost"))

    await expect(acquireLock(client)).rejects.toThrow("connection lost")
    expect(query).toHaveBeenCalledTimes(1)
  })
})

describe("releaseLock()", () => {
  it("resolves when the lock is released", async () => {
    const { client, query } = createFakeClient()
    query.mockResolvedValueOnce({ rows: [{ released: true }] })

    await releaseLock(client)

    expect(query.mock.calls[0]).toStrictEqual([
      "select pg_advisory_unlock($1, $2) as released;",
      [1477123592, 1012360337],
    ])
  })

  it("throws when the lock was not held", async () => {
    const { client, query } = createFakeClient()
    query.mockResolvedValueOnce({ rows: [{ released: false }] })

    await expect(releaseLock(client)).rejects.toThrow("Could not release lock")
  })
})
