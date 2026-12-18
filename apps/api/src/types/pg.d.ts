/** Minimal pg typings (only Pool construction used by identity). */
declare module 'pg' {
  export interface PoolConfig {
    connectionString?: string;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    ssl?: { rejectUnauthorized: boolean };
    max?: number;
  }
  export class Pool {
    constructor(config?: PoolConfig);
    end(): Promise<void>;
  }
}
