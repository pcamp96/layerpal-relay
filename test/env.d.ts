// The two things the tests use that the Workers types don't have.
declare module "node:sqlite" {
  type Value = null | number | bigint | string | Uint8Array;
  export class StatementSync {
    all(...values: Value[]): Record<string, unknown>[];
    get(...values: Value[]): Record<string, unknown> | undefined;
    run(...values: Value[]): unknown;
  }
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): StatementSync;
  }
}

declare module "*.sql?raw" {
  const text: string;
  export default text;
}
