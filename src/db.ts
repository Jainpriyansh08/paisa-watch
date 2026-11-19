/**
 * Minimal database interface. Production: Cloudflare D1. Tests: node:sqlite.
 * D1 has no interactive transactions; multi-statement atomic writes use batch().
 */
export interface Stmt { sql: string; params: unknown[] }
export interface RunResult { changes: number }

export interface Db {
  run(sql: string, ...params: unknown[]): Promise<RunResult>;
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null>;
  /** All-or-nothing. */
  batch(stmts: Stmt[]): Promise<RunResult[]>;
}

export const stmt = (sql: string, ...params: unknown[]): Stmt => ({ sql, params });

export function d1Db(d1: D1Database): Db {
  const prep = (sql: string, params: unknown[]) => d1.prepare(sql).bind(...params);
  return {
    async run(sql, ...params) {
      const r = await prep(sql, params).run();
      return { changes: r.meta.changes ?? 0 };
    },
    async all<T>(sql: string, ...params: unknown[]) {
      return (await prep(sql, params).all<T>()).results;
    },
    async first<T>(sql: string, ...params: unknown[]) {
      return (await prep(sql, params).first<T>()) ?? null;
    },
    async batch(stmts) {
      const rs = await d1.batch(stmts.map((s) => prep(s.sql, s.params)));
      return rs.map((r) => ({ changes: r.meta.changes ?? 0 }));
    },
  };
}

export function isUniqueViolation(e: unknown): boolean {
  return /UNIQUE constraint failed/i.test(String((e as Error)?.message ?? e));
}
