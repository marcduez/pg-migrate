import fs from "fs"
import type { ClientBase } from "pg"
import readline from "readline"

const MIGRATION_LOCK_ID1 = 1477123592
const MIGRATION_LOCK_ID2 = 1012360337
// The time to wait between each attempt to acquire a database lock.
export const ACQUIRE_LOCK_BACK_OFFS_MS = [200, 500, 1000]

export const shouldCreateTransactionForFile = async (filePath: string) => {
  const readStream = fs.createReadStream(filePath)
  try {
    const lineReader = readline.createInterface({ input: readStream })
    return await new Promise<boolean>((resolve, reject) => {
      let result = true
      // Node forwards input stream errors to the readline interface, which throws if it has no "error" listener.
      // Listen on both so a missing or unreadable file rejects instead of hanging.
      readStream.on("error", reject)
      lineReader
        .on("error", reject)
        .on("line", line => {
          result = line.trim() !== "-- no_transaction"
          lineReader.close()
        })
        .on("close", () => {
          resolve(result)
        })
    })
  } finally {
    readStream.close()
  }
}

export const acquireLock = async (client: ClientBase): Promise<void> => {
  let retryIndex = 0
  do {
    const {
      rows: [{ acquired }],
    } = await client.query<{ acquired: boolean }>(
      `select pg_try_advisory_lock($1, $2) as acquired;`,
      [MIGRATION_LOCK_ID1, MIGRATION_LOCK_ID2],
    )
    if (acquired) {
      return
    }
    await new Promise(resolve => {
      const randomMs = Math.floor(Math.random() * 100) - 50
      setTimeout(resolve, ACQUIRE_LOCK_BACK_OFFS_MS[retryIndex] + randomMs)
    })
  } while (++retryIndex < ACQUIRE_LOCK_BACK_OFFS_MS.length)

  throw new Error("Could not acquire lock")
}

export const releaseLock = async (client: ClientBase): Promise<void> => {
  const {
    rows: [{ released }],
  } = await client.query<{ released: boolean }>(
    `select pg_advisory_unlock($1, $2) as released;`,
    [MIGRATION_LOCK_ID1, MIGRATION_LOCK_ID2],
  )

  if (!released) {
    throw new Error("Could not release lock")
  }
}

export const normalizeMigrationName = (name: string) =>
  name
    .toLowerCase()
    // Replace any non-alphanumeric, non-underscore character with an underscore.
    .replace(/[^_a-z0-9]+/g, "_")
    // Replace any sequence of 2 or more underscores with a single underscore.
    .replace(/_{2,}/g, "_")
    // Replace leading or trailing underscores with empty strings.
    .replace(/^_+|_+$/g, "")

export const getTimestampString = (instant = new Date()) => {
  const year = instant.getUTCFullYear()
  const month = String(instant.getUTCMonth() + 1).padStart(2, "0")
  const day = String(instant.getUTCDate()).padStart(2, "0")
  const hours = String(instant.getUTCHours()).padStart(2, "0")
  const minutes = String(instant.getUTCMinutes()).padStart(2, "0")
  const seconds = String(instant.getUTCSeconds()).padStart(2, "0")
  return `${year}${month}${day}${hours}${minutes}${seconds}`
}

const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-￿]/
const DOLLAR_QUOTE_TAG = /^\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/

/**
 * Splits a SQL string into individual commands on top-level semicolons.
 *
 * Semicolons are ignored inside:
 * - single-quoted strings ('...', with '' escapes) and escape strings (E'...', with backslash escapes)
 * - double-quoted identifiers ("...", with "" escapes)
 * - dollar-quoted strings ($$...$$ and $tag$...$tag$)
 * - line comments (-- ...) and block comments, which may be nested
 *
 * Comments are kept in the output. Assumes standard_conforming_strings is on (the default since PostgreSQL 9.1).
 */
export const splitSqlCommands = (sql: string) => {
  const commands: string[] = []
  let start = 0
  let i = 0

  const isIdentifierCharAt = (index: number) =>
    index >= 0 && IDENTIFIER_CHAR.test(sql[index])

  while (i < sql.length) {
    const char = sql[i]
    const next = sql[i + 1]

    if (char === "-" && next === "-") {
      // Line comment: skip to end of line.
      const end = sql.indexOf("\n", i + 2)
      i = end === -1 ? sql.length : end + 1
    } else if (char === "/" && next === "*") {
      // Block comment: PostgreSQL allows nesting.
      let depth = 1
      i += 2
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++
          i += 2
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--
          i += 2
        } else {
          i++
        }
      }
    } else if (char === "'") {
      // String literal. E'...' (not part of a longer identifier) allows backslash escapes.
      const isEscapeString =
        (sql[i - 1] === "E" || sql[i - 1] === "e") && !isIdentifierCharAt(i - 2)
      i++
      while (i < sql.length) {
        if (isEscapeString && sql[i] === "\\") {
          i += 2
        } else if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2
          } else {
            i++
            break
          }
        } else {
          i++
        }
      }
    } else if (char === '"') {
      // Quoted identifier.
      i++
      while (i < sql.length) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2
          } else {
            i++
            break
          }
        } else {
          i++
        }
      }
    } else if (char === "$" && !isIdentifierCharAt(i - 1)) {
      // Dollar-quoted string, unless this is a positional parameter like $1 or part of an identifier like a$b.
      const tag = DOLLAR_QUOTE_TAG.exec(sql.slice(i))?.[0]
      if (tag) {
        const end = sql.indexOf(tag, i + tag.length)
        i = end === -1 ? sql.length : end + tag.length
      } else {
        i++
      }
    } else if (char === ";") {
      commands.push(sql.slice(start, i))
      start = ++i
    } else {
      i++
    }
  }
  commands.push(sql.slice(start))

  return commands.map(c => c.trim()).filter(Boolean)
}
