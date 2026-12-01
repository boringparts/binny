import { fileURLToPath } from "node:url";

import { DrizzleQueryError, type SQL } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  Client,
  Pool,
  Query,
  type ClientConfig,
  type Connection,
  type QueryConfig,
  type QueryResult,
} from "pg";

import { archiveWriteClock } from "./schema.ts";

export type Database = NodePgDatabase;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

export type ReservedDatabaseConnection = {
  readonly database: Database;
  /** Return the session to the pool, discarding it if its state is uncertain. */
  readonly release: (discard?: boolean) => void;
};

export type CancellableDatabaseQuery<Row> = {
  readonly rows: Promise<readonly Row[]>;
  readonly cancel: () => void;
};

export type CancellableQueryExecutor = <Row extends Record<string, unknown>>(
  query: SQL<Row[]>,
) => CancellableDatabaseQuery<Row>;

export type DatabaseConnection = {
  readonly database: Database;
  readonly reserveSession: () => Promise<ReservedDatabaseConnection>;
  readonly executeCancellableQuery: CancellableQueryExecutor;
  readonly close: () => Promise<void>;
};

const connectionTimeoutMs = 10_000;

class DatabaseClient extends Client {
  constructor(config?: ClientConfig) {
    // The pool also applies its connect timeout to queued checkouts.
    super({ ...config, connectionTimeoutMillis: connectionTimeoutMs });
    // Cover the event handoff from pg-pool to the checkout or transaction.
    this.on("error", () => undefined);
  }
}

async function checkout(pool: Pool) {
  const client = await pool.connect();
  let connectionError: Error | undefined;
  const markBroken = (error: Error): void => {
    connectionError ??= error;
  };
  client.on("error", markBroken);
  return {
    client,
    release: (discard = false) => {
      if (!discard && connectionError === undefined)
        client.off("error", markBroken);
      client.release(connectionError ?? discard);
    },
  };
}

function queryCancelled(): Error {
  return Object.assign(new Error("PostgreSQL query was cancelled."), {
    code: "57014",
  });
}

class CancellablePgQuery<Row extends Record<string, unknown>> extends Query<
  Row,
  unknown[]
> {
  readonly #beforeSubmit: () => boolean;

  constructor(
    config: QueryConfig<unknown[]>,
    callback: (error: Error | undefined, result: QueryResult<Row>) => void,
    beforeSubmit: () => boolean,
  ) {
    super(config, callback);
    this.#beforeSubmit = beforeSubmit;
  }

  override submit = (connection: Connection) => {
    // A previously used client can still be waiting for ReadyForQuery.
    if (!this.#beforeSubmit()) return queryCancelled();
    return Query.prototype.submit.call(this, connection);
  };
}

// pg exposes the cancel protocol on Connection. These pg 8 members are absent
// from @types/pg, and Client.cancel sends before TLS negotiation completes.
type CancelReceiver = Client & {
  readonly processID: number;
  readonly secretKey: number;
  readonly sslNegotiation: "postgres" | "direct";
};
type CancelConnection = Connection & {
  connect(port: number, host: string): void;
  connect(path: string): void;
  requestSsl(): void;
  cancel(processId: number, secretKey: number): void;
};

async function sendCancelRequest(
  target: Client,
  signal: AbortSignal,
): Promise<void> {
  const receiver = target as CancelReceiver;
  const connection = new Client({
    host: receiver.host,
    port: receiver.port,
    ssl: receiver.ssl,
    sslnegotiation: receiver.sslNegotiation,
  }).connection as CancelConnection;
  return new Promise((resolve, reject) => {
    const stop = () => connection.stream.destroy();
    signal.addEventListener("abort", stop, { once: true });
    connection.on("error", (error) => {
      stop();
      reject(error);
    });
    connection.once("end", () => {
      signal.removeEventListener("abort", stop);
      resolve();
    });
    if (receiver.ssl && receiver.sslNegotiation === "postgres")
      connection.once("connect", () => connection.requestSsl());
    connection.once(receiver.ssl ? "sslconnect" : "connect", () => {
      try {
        connection.cancel(receiver.processID, receiver.secretKey);
      } catch (error) {
        stop();
        reject(error);
      }
    });
    if (target.host.startsWith("/")) {
      connection.connect(`${target.host}/.s.PGSQL.${target.port}`);
    } else {
      connection.connect(target.port, target.host);
    }
  });
}

/** Open one connection pool. Call close when the service shuts down. */
export function connectDatabase(connectionString: string): DatabaseConnection {
  const pool = new Pool({
    connectionString,
    Client: DatabaseClient,
    max: 10,
    idleTimeoutMillis: 20_000,
  });
  pool.on("error", (error) => {
    console.error("Idle PostgreSQL connection failed:", error.message);
  });
  const dialect = new PgDialect();

  return {
    database: drizzle({ client: pool }),
    reserveSession: async () => {
      const { client, release } = await checkout(pool);
      return { database: drizzle({ client }), release };
    },
    executeCancellableQuery<Row extends Record<string, unknown>>(
      query: SQL<Row[]>,
    ) {
      const { sql: text, params: values } = dialect.sqlToQuery(query);
      let cancelled = false;
      let cancelInFlight: (() => void) | undefined;
      const rows = (async () => {
        const { client, release } = await checkout(pool);
        let cancelTimer: NodeJS.Timeout | undefined;
        const cancelTransport = new AbortController();
        let discard = false;
        try {
          if (cancelled) throw queryCancelled();
          return await new Promise<Row[]>((resolve, reject) => {
            client.query(
              new CancellablePgQuery<Row>(
                { text, values },
                (error, result) => {
                  cancelInFlight = undefined;
                  if (error) reject(error);
                  else resolve(result.rows);
                },
                () => {
                  if (cancelled) return false;
                  cancelInFlight = () => {
                    // A late cancel can hit a later statement on the same backend.
                    discard = true;
                    const disconnect = () => client.connection.stream.destroy();
                    cancelTimer = setTimeout(disconnect, connectionTimeoutMs);
                    cancelTimer.unref();
                    void sendCancelRequest(
                      client,
                      cancelTransport.signal,
                    ).catch(disconnect);
                  };
                  return true;
                },
              ),
            );
          });
        } finally {
          cancelInFlight = undefined;
          clearTimeout(cancelTimer);
          cancelTransport.abort();
          release(discard);
        }
      })();
      return {
        rows,
        cancel: () => {
          if (cancelled) return;
          cancelled = true;
          cancelInFlight?.();
        },
      };
    },
    close: () => pool.end(),
  };
}

/** Extract the driver's SQLSTATE from nested Drizzle query errors. */
export function databaseErrorCode(error: unknown): string | undefined {
  if (error instanceof DrizzleQueryError) {
    return databaseErrorCode(error.cause);
  }
  if (error === null || typeof error !== "object" || !("code" in error)) {
    return undefined;
  }
  return typeof error.code === "string" ? error.code : undefined;
}

/** Apply the packaged migrations and seed the archive write clock. */
export async function migrateDatabase(database: Database): Promise<void> {
  const migrationsFolder = fileURLToPath(
    new URL("../migrations/", import.meta.url),
  );
  await migrate(database, { migrationsFolder });

  await database
    .insert(archiveWriteClock)
    .values({ clockId: 1, lastSequence: 0n })
    .onConflictDoNothing({ target: archiveWriteClock.clockId });
}
