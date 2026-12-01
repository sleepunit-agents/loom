import { and, asc, gte, isNotNull, lte, type SQL } from 'drizzle-orm';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import type { DataDatabase } from './database.js';

/** The earliest instant in a UTC time column (one whose CHECK is schema.ts `utc`) over the rows `where` picks, as
 * epoch milliseconds, or undefined when there is none: what `min(Date.parse(column))` over those rows would be,
 * read through an index on the column instead of the whole table.
 *
 * A stored time is `YYYY-MM-DDTHH:MM:SSZ` or `YYYY-MM-DDTHH:MM:SS.sssZ`. Their first 19 characters (to the second)
 * sort as the times do; what follows does not (`…:05.300Z` sorts before `…:05Z`). So the column's first value in
 * text order is in the earliest second, and the earliest instant is the least of that second's values: two short
 * range reads of the index, the first stopping at one row. */
export function earliest(db: DataDatabase, table: SQLiteTable, column: SQLiteColumn, where?: SQL): number | undefined {
  const first = db.select({ at: column }).from(table).where(and(isNotNull(column), where)).orderBy(asc(column)).limit(1).get()?.at;
  if (typeof first !== 'string') return;
  const second = first.slice(0, 19);
  const same = db.select({ at: column }).from(table).where(and(gte(column, second), lte(column, second + '~'), where)).all();
  const times = same.map(row => Date.parse(row.at as string)).filter(Number.isFinite);
  return times.length ? Math.min(...times) : undefined;
}
