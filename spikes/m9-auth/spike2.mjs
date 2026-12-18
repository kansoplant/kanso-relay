import "reflect-metadata";
import express from "express";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { twoFactor, genericOAuth } from "better-auth/plugins";
import { toNodeHandler, fromNodeHeaders } from "better-auth/node";
import { hashPassword } from "better-auth/crypto";
import { NestFactory } from "@nestjs/core";
import { Module, Controller, Get, Req } from "@nestjs/common";

// ---- mock OIDC provider (simulates Google) ----
const mock = express();
mock.use(express.urlencoded({ extended: true }), express.json());
let mockEmail = "owner@example.test";
mock.get("/authorize", (req, res) => {
  const { redirect_uri, state } = req.query;
  res.redirect(`${redirect_uri}?code=mock-code&state=${encodeURIComponent(state)}`);
});
mock.post("/token", (req, res) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const id_token = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "sub-" + mockEmail, email: mockEmail, email_verified: true, name: "Owner Sim", aud: "mock", iss: mockBase, exp: Math.floor(Date.now()/1000)+3600 })}.mock`;
  res.json({ access_token: "mock-access", token_type: "Bearer", expires_in: 3600, scope: "openid email profile", id_token });
});
mock.get("/userinfo", (req, res) => res.json({ sub: "sub-" + mockEmail, email: mockEmail, email_verified: true, name: "Owner Sim" }));
const mockServer = mock.listen(0);
const mockBase = `http://127.0.0.1:${mockServer.address().port}`;

const db = { user: [], session: [], account: [], verification: [], twoFactor: [] };
const auth = betterAuth({
  appName: "KANSO Relay Spike",
  baseURL: "https://relay.example.test",
  secret: "spike-secret-spike-secret-spike-secret-0123456789",
  database: memoryAdapter(db),
  trustedOrigins: ["https://relay.example.test"],
  emailAndPassword: { enabled: true, disableSignUp: true },
  socialProviders: { google: { clientId: "mock", clientSecret: "mock", disableSignUp: true } },
  account: { accountLinking: { enabled: true, trustedProviders: ["mockgoogle", "google"], allowDifferentEmails: false } },
  session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60, freshAge: 300, cookieCache: { enabled: false } },
  advanced: { useSecureCookies: true },
  plugins: [
    twoFactor({ issuer: "KANSO Relay Spike" }),
    genericOAuth({ config: [{ providerId: "mockgoogle", clientId: "mock", clientSecret: "mock", authorizationUrl: `${mockBase}/authorize`, tokenUrl: `${mockBase}/token`, userInfoUrl: `${mockBase}/userinfo`, scopes: ["openid", "email", "profile"], disableSignUp: true }] }),
  ],
});
const ctx = await auth.$context;
const user = await ctx.internalAdapter.createUser({ email: "owner@example.test", name: "Owner Sim", emailVerified: true });
await ctx.internalAdapter.createAccount({ userId: user.id, providerId: "credential", accountId: user.id, password: await hashPassword("OwnerPass123!") });

// ---- NestJS on Express, bodyParser off, trust proxy ----
class MeController {
  async me(req) {
    const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    return { user: s?.user?.email ?? null, ip: req.ip, proto: req.protocol };
  }
}
Get("me")(MeController.prototype, "me", Object.getOwnPropertyDescriptor(MeController.prototype, "me"));
Req()(MeController.prototype, "me", 0);
Controller()(MeController);
class AppModule {}
Module({ controllers: [MeController] })(AppModule);
const nest = await NestFactory.create(AppModule, { bodyParser: false, logger: false });
const expressApp = nest.getHttpAdapter().getInstance();
expressApp.set("trust proxy", 1);
expressApp.all("/api/auth/{*any}", toNodeHandler(auth));
await nest.listen(0);
const port = nest.getHttpServer().address().port;
const base = `http://127.0.0.1:${port}`;
const H = { "content-type": "application/json", origin: "https://relay.example.test", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.7" };
const check = (n, p, e) => console.log(`${p ? "PASS" : "FAIL"} ${n} :: ${e}`);
const jar = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

// Nest + proxy headers
let r = await fetch(`${base}/me`, { headers: H });
let body = await r.json();
check("nest-trust-proxy", body.ip === "203.0.113.7" && body.proto === "https", JSON.stringify(body));

// password sign-in through Nest-mounted handler
r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
const cookie = jar(r);
check("nest-signin", r.status === 200, `status=${r.status}`);

// absolute expiry: backdate session so refresh triggers; expiresAt extends beyond created+30d
const s = db.session[0];
const created = Date.now() - 29 * 86400e3;
s.createdAt = new Date(Date.now() - 29 * 86400e3); s.updatedAt = new Date(Date.now() - 2 * 86400e3);
s.expiresAt = new Date(created + 30 * 86400e3);
r = await fetch(`${base}/api/auth/get-session`, { headers: { ...H, cookie } });
const sessBody = await r.json().catch(()=>({})); console.log("refresh probe", JSON.stringify(sessBody.session)); const newExpiry = new Date(db.session[0].expiresAt).getTime();
check("absolute-expiry-cap-native", newExpiry <= created + 30 * 86400e3 + 5000, `created+30d=${new Date(created + 30 * 86400e3).toISOString()} afterRefresh=${new Date(newExpiry).toISOString()} extended=${newExpiry > created + 30 * 86400e3 + 5000}`);

// enable TOTP for owner first
import * as OTPAuth from "otpauth";
r = await fetch(`${base}/api/auth/two-factor/enable`, { method: "POST", headers: { ...H, cookie }, body: JSON.stringify({ password: "OwnerPass123!" }) });
body = await r.json().catch(() => ({}));
const secret = body?.totpURI ? new URL(body.totpURI).searchParams.get("secret") : null;
const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 });
r = await fetch(`${base}/api/auth/two-factor/verify-totp`, { method: "POST", headers: { ...H, cookie }, body: JSON.stringify({ code: totp.generate() }) });
console.log("totp enable+verify", r.status, db.user[0].twoFactorEnabled);
// mock Google same-email linking
async function oauthFlow() {
  let rr = await fetch(`${base}/api/auth/sign-in/social`, { method: "POST", headers: H, body: JSON.stringify({ provider: "mockgoogle", callbackURL: "/" }) });
  let bb = await rr.json().catch(() => ({}));
  const authUrl = bb.url; console.log("oauth2 signin", rr.status, JSON.stringify(bb).slice(0,300));
  const stateCookie = jar(rr);
  rr = await fetch(authUrl, { redirect: "manual" });
  const loc = rr.headers.get("location");
  // callback path is on baseURL host; rewrite to local
  const cb = new URL(loc);
  rr = await fetch(`${base}${cb.pathname}${cb.search}`, { headers: { ...H, cookie: stateCookie }, redirect: "manual" });
  return { status: rr.status, location: rr.headers.get("location"), cookie: jar(rr) };
}
let flow = await oauthFlow();
check("google-privileged-totp-gate", flow.location?.includes("two-factor") || !flow.cookie.includes("session_token"), `loc=${flow.location} sessionCookieIssued=${flow.cookie.includes("session_token")}`);
check("mockgoogle-same-email-links-one-user", db.user.length === 1 && db.account.some((a) => a.providerId === "mockgoogle" && a.userId === user.id), `status=${flow.status} users=${db.user.length} accounts=${db.account.map((a) => a.providerId).join(",")}`);

// stranger Google email, disableSignUp -> no new user
mockEmail = "stranger@example.test";
flow = await oauthFlow();
check("mockgoogle-stranger-no-signup", db.user.length === 1, `status=${flow.status} users=${db.user.length} loc=${flow.location}`);

await nest.close();
mockServer.close();
process.exit(0);
