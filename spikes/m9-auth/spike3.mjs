import { DatabaseSync } from "node:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { twoFactor } from "better-auth/plugins";
const db = new DatabaseSync(":memory:");
try {
  const m = await getMigrations({ database: db, emailAndPassword: { enabled: true }, plugins: [twoFactor()] });
  console.log("migrations object keys", Object.keys(m));
  console.log(JSON.stringify(m, null, 1).slice(0, 2000));
} catch (e) { console.log("getMigrations error", e.message); }
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
const auth = betterAuth({ secret: "spike-secret-spike-secret-spike-secret-0123456789", database: memoryAdapter({user:[],session:[],account:[],verification:[],twoFactor:[]}), emailAndPassword:{enabled:true,disableSignUp:true}, plugins:[twoFactor()] });
console.log("api endpoints:", Object.keys(auth.api).sort().join(", "));
const m2 = await getMigrations({ database: db, emailAndPassword: { enabled: true }, plugins: [twoFactor()] });
const sql = await m2.compileMigrations();
console.log("compiled SQL statements:", sql.split(";").filter(x=>x.trim()).length);
db.exec(sql);
console.log("tables:", db.prepare("select name from sqlite_master where type='table'").all().map(r=>r.name).join(","));
