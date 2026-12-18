// M9 Slice 0 — PostgreSQL/TypeORM migration up/down, isolated embedded PG.
// No trial data, loopback only, fail-closed (exit 1 on any deviation).
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { DataSource } from "typeorm";
import { getMigrations } from "better-auth/db/migration";
import { twoFactor } from "better-auth/plugins";
import { mkdtempSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.umask(0o022); // host umask 0007 would make embedded-PG pwfile unreadable by its user
let deviations = 0;
const check = (name, ok, evidence) => { if (!ok) deviations++; console.log(`${ok ? "PASS" : "FAIL"} ${name} :: ${evidence}`); };
const parent = mkdtempSync(join(tmpdir(), "m9-spike-pg-"));
chmodSync(parent, 0o777); // embedded PG runs as its own user when host is root
const dir = join(parent, "data"); // must not pre-exist; initdb creates + owns it
const port = 55432;
const embedded = new EmbeddedPostgres({
  databaseDir: dir, user: "spike", password: "spike-only", port, persistent: false, createPostgresUser: true,
  postgresFlags: ["-c", "listen_addresses=127.0.0.1"], initdbFlags: ["--locale=C", "--encoding=UTF8"],
});
let pool, ds;
try {
  await embedded.initialise();
  await embedded.start();
  await embedded.createDatabase("m9_spike");
  pool = new pg.Pool({ host: "127.0.0.1", port, user: "spike", password: "spike-only", database: "m9_spike" });
  const ver = await pool.query("show server_version");
  check("embedded-postgres-loopback", !!ver.rows[0].server_version, `serverVersion=${ver.rows[0].server_version.split(" ")[0]}`);

  const m = await getMigrations({
    database: pool, secret: "spike-secret-spike-secret-spike-secret-0123456789",
    emailAndPassword: { enabled: true, disableSignUp: true }, plugins: [twoFactor()],
  });
  const sql = await m.compileMigrations();
  const statements = sql.split(";").map((s) => s.trim()).filter(Boolean);
  check("compile-migrations-pg-dialect", statements.length >= 5, `statements=${statements.length}`);

  class BetterAuthSpike1797500000000 {
    async up(qr) { for (const s of statements) await qr.query(s); }
    async down(qr) {
      for (const t of ["twoFactor", "verification", "session", "account", "user"])
        await qr.query(`DROP TABLE IF EXISTS "${t}" CASCADE`);
    }
  }
  ds = new DataSource({
    type: "postgres", host: "127.0.0.1", port, username: "spike", password: "spike-only",
    database: "m9_spike", synchronize: false, logging: false,
    migrations: [BetterAuthSpike1797500000000],
  });
  await ds.initialize();
  check("typeorm-synchronize-off", ds.options.synchronize === false, "synchronize=false");
  await ds.runMigrations();
  const tables = async () => (await pool.query(
    "select table_name from information_schema.tables where table_schema='public' order by 1")).rows.map((r) => r.table_name);
  let names = await tables();
  const expected = ["account", "session", "twoFactor", "user", "verification"];
  check("migration-up-creates-auth-tables", expected.every((t) => names.includes(t)), `tables=${names.join(",")}`);
  // positive control: insert + read a simulated user row
  await pool.query(`insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('u1','Sim','sim@example.test',true,now(),now())`);
  const got = await pool.query(`select email from "user" where id='u1'`);
  check("migration-up-row-roundtrip", got.rows[0]?.email === "sim@example.test", `rows=${got.rowCount}`);
  await ds.undoLastMigration();
  names = await tables();
  check("migration-down-drops-auth-tables", expected.every((t) => !names.includes(t)), `tables=${names.join(",") || "none"}`);
} catch (e) {
  deviations++;
  console.log(`FAIL pg-migration-exception :: ${String(e?.message || e).slice(0, 200)}`);
} finally {
  await ds?.destroy().catch(() => {});
  await pool?.end().catch(() => {});
  await embedded.stop().catch(() => {});
  rmSync(parent, { recursive: true, force: true });
}
console.log(`summary deviations=${deviations}`);
process.exit(deviations === 0 ? 0 : 1);
