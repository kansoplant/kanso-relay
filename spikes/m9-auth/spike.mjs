import express from "express";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { twoFactor } from "better-auth/plugins";
import { toNodeHandler } from "better-auth/node";
import { hashPassword } from "better-auth/crypto";
import * as OTPAuth from "otpauth";

const db = { user: [], session: [], account: [], verification: [], twoFactor: [] };
const sinkMail = [];
export const auth = betterAuth({
  appName: "KANSO Relay Spike",
  baseURL: "https://relay.example.test",
  secret: "spike-secret-spike-secret-spike-secret-0123456789",
  database: memoryAdapter(db),
  trustedOrigins: ["https://relay.example.test"],
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    requireEmailVerification: false,
    sendResetPassword: async ({ user, url }) => { sinkMail.push({ to: user.email, kind: "reset" }); },
  },
  socialProviders: {
    google: { clientId: "mock-google-client-id", clientSecret: "mock-google-secret" },
  },
  account: { accountLinking: { enabled: true, trustedProviders: ["google"] } },
  session: {
    expiresIn: 60 * 60 * 24 * 30,
    updateAge: 60 * 60 * 24,
    freshAge: 60 * 5,
    cookieCache: { enabled: false },
  },
  advanced: { useSecureCookies: true, ipAddress: { ipAddressHeaders: ["x-forwarded-for"] } },
  plugins: [twoFactor({ issuer: "KANSO Relay Spike" })],
});

const app = express();
app.set("trust proxy", 1);
app.all("/api/auth/{*any}", toNodeHandler(auth));
app.get("/health", (req, res) => res.json({ ip: req.ip, proto: req.protocol }));
const server = app.listen(0);
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const H = { "content-type": "application/json", origin: "https://relay.example.test", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.7" };
const results = [];
const check = (name, pass, evidence) => { results.push({ name, pass, evidence }); console.log(`${pass ? "PASS" : "FAIL"} ${name} :: ${evidence}`); };

// 1. free sign-up blocked
let r = await fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "stranger@example.test", password: "StrangerPass123!", name: "Stranger", role: "owner" }) });
check("free-signup-blocked", r.status >= 400 && db.user.length === 0, `status=${r.status} users=${db.user.length}`);

// invite simulation: server-side creation (what invite accept would do)
try {
  await auth.api.signUpEmail({ body: { email: "x@example.test", password: "OwnerPass123!", name: "X" } });
  check("server-api-signup-also-blocked", false, "signUpEmail succeeded despite disableSignUp");
} catch (e) {
  check("server-api-signup-also-blocked", true, "disableSignUp blocks auth.api.signUpEmail too; invite accept must use internal adapter");
}
try {
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.createUser({ email: "owner@example.test", name: "Owner Sim", emailVerified: true });
  await ctx.internalAdapter.createAccount({ userId: user.id, providerId: "credential", accountId: user.id, password: await hashPassword("OwnerPass123!") });
  check("invite-create-internal-adapter", db.user.length === 1, `users=${db.user.length} accounts=${db.account.length}`);
} catch (e) {
  check("invite-create-internal-adapter", false, String(e?.message || e));
}

// 2. sign in + cookie flags
r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
const setCookie = r.headers.get("set-cookie") || "";
const cookie = setCookie.split(";")[0];
check("signin-cookie-flags", r.status === 200 && /HttpOnly/i.test(setCookie) && /Secure/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), `status=${r.status} cookie=${setCookie.replace(/=[^;]+/, "=…")}`);
check("no-cookie-cache", !/session_data/.test(setCookie), "no session_data cookie");

// 3. hash-only session token at rest
const cookieToken = decodeURIComponent(cookie.split("=").slice(1).join("=")).split(".")[0];
const stored = db.session[0]?.token;
check("hash-only-session-token", !!stored && stored !== cookieToken, `storedEqualsCookieToken=${stored === cookieToken} storedLen=${stored?.length}`);

// session works
r = await fetch(`${base}/api/auth/get-session`, { headers: { ...H, cookie } });
let sess = await r.json().catch(() => null);
check("get-session", r.status === 200 && sess?.user?.email === "owner@example.test", `status=${r.status}`);

// 4. CSRF/origin: cross-origin POST rejected
r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { ...H, origin: "https://evil.example" }, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
check("origin-check", r.status >= 400, `status=${r.status}`);

// 5. Google wiring: redirect to accounts.google.com with state; bad callback creates no user
r = await fetch(`${base}/api/auth/sign-in/social`, { method: "POST", headers: H, body: JSON.stringify({ provider: "google", callbackURL: "/" }) });
let body = await r.json().catch(() => ({}));
check("google-redirect-wiring", typeof body?.url === "string" && body.url.includes("accounts.google.com"), `status=${r.status} urlHost=${body?.url ? new URL(body.url).host : "none"}`);
const usersBefore = db.user.length;
r = await fetch(`${base}/api/auth/callback/google?code=bad&state=bad`, { headers: H, redirect: "manual" });
check("google-bad-callback-no-user", db.user.length === usersBefore, `status=${r.status} users=${db.user.length}`);

// 6. TOTP enable + verify (step-up primitive)
r = await fetch(`${base}/api/auth/two-factor/enable`, { method: "POST", headers: { ...H, cookie }, body: JSON.stringify({ password: "OwnerPass123!" }) });
body = await r.json().catch(() => ({}));
const totpUri = body?.totpURI || "";
const secret = totpUri ? new URL(totpUri).searchParams.get("secret") : null;
check("totp-enable", r.status === 200 && !!secret, `status=${r.status} hasSecret=${!!secret} backupCodes=${body?.backupCodes?.length ?? 0}`);
if (secret) {
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 });
  const code = totp.generate();
  r = await fetch(`${base}/api/auth/two-factor/verify-totp`, { method: "POST", headers: { ...H, cookie }, body: JSON.stringify({ code }) });
  check("totp-verify", r.status === 200, `status=${r.status}`);
  // sign in again -> should require 2FA
  r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
  body = await r.json().catch(() => ({}));
  const twoFaCookie = r.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
  check("totp-required-on-signin", body?.twoFactorRedirect === true, `status=${r.status} twoFactorRedirect=${body?.twoFactorRedirect}`);
  r = await fetch(`${base}/api/auth/two-factor/verify-totp`, { method: "POST", headers: { ...H, cookie: twoFaCookie }, body: JSON.stringify({ code: totp.generate() }) });
  globalThis.__cookie2 = r.headers.getSetCookie().map(c=>c.split(";")[0]).join("; ");
  check("totp-signin-verify", r.status === 200, `status=${r.status}`);
}

// 7. absolute expiry / freshAge fields
const s0 = db.session[0];
check("session-expiry-fields", !!s0?.expiresAt && !!s0?.createdAt, `createdAt=${s0?.createdAt} expiresAt=${s0?.expiresAt}`);

// 8. revoke -> next request denied
const cookie2 = globalThis.__cookie2 || cookie;
const tokenToRevoke = db.session[db.session.length-1]?.token;
r = await fetch(`${base}/api/auth/revoke-session`, { method: "POST", headers: { ...H, cookie: cookie2 }, body: JSON.stringify({ token: tokenToRevoke }) });
const revokeStatus = r.status;
r = await fetch(`${base}/api/auth/get-session`, { headers: { ...H, cookie: cookie2 } });
sess = await r.json().catch(() => null);
check("revoke-immediate", !sess?.user, `revokeStatus=${revokeStatus} nextStatus=${r.status} user=${sess?.user?.email ?? "none"}`);

// 9. route inventory via openapi? list known endpoints probe negative
for (const p of ["/api/auth/sign-up/email", "/api/auth/admin/list-users", "/api/auth/organization/list", "/api/auth/magic-link/verify"]) {
  r = await fetch(`${base}${p}`, { method: "POST", headers: H, body: "{}" });
  console.log(`route-probe ${p} -> ${r.status}`);
}

console.log(JSON.stringify({ results, sinkMail: sinkMail.length, tables: Object.fromEntries(Object.entries(db).map(([k, v]) => [k, v.length])) }, null, 1));
server.close();
process.exit(0);
