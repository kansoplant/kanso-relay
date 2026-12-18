// M9 Slice 0 spike — fail-closed evidence runner.
// Output is allowlist-only: check names, statuses, counts, booleans.
// No session tokens, OAuth URLs/state, TOTP secrets or passwords are printed;
// a final scan over every emitted line proves it for this process's own
// lines. Library stdout/stderr (Better Auth ERROR lines) bypasses that
// scan, so evidence.mjs captures both streams at the parent boundary and
// rescans everything; this runner hands it the tracked-secret manifest
// over private fd 3 when present. Exit 1 on any deviation from the
// expected outcome (including expected native-library FAILs).
import "reflect-metadata";
import express from "express";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { twoFactor, genericOAuth } from "better-auth/plugins";
import { toNodeHandler, fromNodeHeaders } from "better-auth/node";
import { hashPassword } from "better-auth/crypto";
import { NestFactory } from "@nestjs/core";
import { Module, Controller, Get, Req } from "@nestjs/common";
import * as OTPAuth from "otpauth";
import { makeClock, makeRelayStore, enforceAbsoluteExpiry, recordStepUp, hasFreshStepUp, clearStepUp, setRole, markTotpVerified, privilegedGate } from "./wrappers.mjs";

const lines = [];
const secrets = []; // values that must never appear in output
const log = (s) => { lines.push(s); console.log(s); };
let deviations = 0;
function check(name, ok, evidence, { expectedFail = false } = {}) {
  const label = expectedFail ? (ok ? "EXPECTED-FAIL" : "UNEXPECTED-PASS") : (ok ? "PASS" : "FAIL");
  if ((expectedFail && !ok) || (!expectedFail && !ok)) deviations++;
  log(`${label} ${name} :: ${evidence}`);
}
const clock = makeClock();
const store = makeRelayStore();

// ---- mock OIDC provider (simulates Google), loopback only ----
const mock = express();
mock.use(express.urlencoded({ extended: true }), express.json());
let mockEmail = "owner@example.test";
mock.get("/authorize", (req, res) => res.redirect(`${req.query.redirect_uri}?code=mock-code&state=${encodeURIComponent(req.query.state)}`));
mock.post("/token", (req, res) => {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const id_token = `${b64({ alg: "none", typ: "JWT" })}.${b64({ sub: "sub-" + mockEmail, email: mockEmail, email_verified: true, name: "Owner Sim", aud: "mock", iss: mockBase, exp: Math.floor(Date.now() / 1000) + 3600 })}.mock`;
  res.json({ access_token: "mock-access", token_type: "Bearer", expires_in: 3600, scope: "openid email profile", id_token });
});
mock.get("/userinfo", (req, res) => res.json({ sub: "sub-" + mockEmail, email: mockEmail, email_verified: true, name: "Owner Sim" }));
const mockServer = mock.listen(0, "127.0.0.1");
await new Promise((res) => mockServer.once("listening", res));
const mockBase = `http://127.0.0.1:${mockServer.address().port}`;

const db = { user: [], session: [], account: [], verification: [], twoFactor: [] };
const sinkMail = [];
const auth = betterAuth({
  appName: "KANSO Relay Spike",
  baseURL: "https://relay.example.test",
  secret: "spike-secret-spike-secret-spike-secret-0123456789",
  database: memoryAdapter(db),
  trustedOrigins: ["https://relay.example.test"],
  emailAndPassword: {
    enabled: true, disableSignUp: true, requireEmailVerification: false,
    sendResetPassword: async ({ user }) => { sinkMail.push({ to: user.email, kind: "reset" }); },
  },
  socialProviders: { google: { clientId: "mock", clientSecret: "mock", disableSignUp: true } },
  account: { accountLinking: { enabled: true, trustedProviders: ["mockgoogle", "google"], allowDifferentEmails: false } },
  session: { expiresIn: 30 * 24 * 3600, updateAge: 60, freshAge: 300, cookieCache: { enabled: false } },
  advanced: { useSecureCookies: true, ipAddress: { ipAddressHeaders: ["x-forwarded-for"] } },
  plugins: [
    twoFactor({ issuer: "KANSO Relay Spike", allowPasswordless: true }),
    genericOAuth({ config: [{ providerId: "mockgoogle", clientId: "mock", clientSecret: "mock", authorizationUrl: `${mockBase}/authorize`, tokenUrl: `${mockBase}/token`, userInfoUrl: `${mockBase}/userinfo`, scopes: ["openid", "email", "profile"], disableSignUp: true }] }),
  ],
});
const ctx = await auth.$context;
const owner = await ctx.internalAdapter.createUser({ email: "owner@example.test", name: "Owner Sim", emailVerified: true });
await ctx.internalAdapter.createAccount({ userId: owner.id, providerId: "credential", accountId: owner.id, password: await hashPassword("OwnerPass123!") });
store.roles.set(owner.id, "owner");
const admin = await ctx.internalAdapter.createUser({ email: "admin@example.test", name: "Admin Sim", emailVerified: true });
store.roles.set(admin.id, "admin"); // Google-only privileged: NO credential account
secrets.push("OwnerPass123!");

// ---- NestJS (repo stack) + Relay wrappers in front of the auth handler ----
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
const app = nest.getHttpAdapter().getInstance();
app.set("trust proxy", 1);

const ALLOW = ["/api/auth/sign-in/email", "/api/auth/sign-in/social", "/api/auth/callback/", "/api/auth/get-session",
  "/api/auth/sign-out", "/api/auth/revoke-session", "/api/auth/two-factor/enable", "/api/auth/two-factor/verify-totp",
  "/api/auth/request-password-reset", "/api/auth/reset-password", "/api/auth/two-factor/get-totp-uri"];
const ENTRY = ["/api/auth/sign-in/", "/api/auth/callback/", "/api/auth/request-password-reset", "/api/auth/reset-password", "/api/auth/two-factor/get-totp-uri"];
async function sessionOf(req) {
  const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null);
  return s?.session ? s : null;
}
// Wrapper 1 on every route + route allowlist (criterion 7).
app.use(async (req, res, next) => {
  if (req.path.startsWith("/api/auth/") && !ALLOW.some((p) => req.path.startsWith(p)))
    return res.status(404).json({ code: "route_not_allowlisted" });
  const s = await sessionOf(req);
  if (s) {
    const verdict = await enforceAbsoluteExpiry({
      session: s.session, clock,
      revoke: (token) => ctx.internalAdapter.deleteSession(token),
    });
    if (!verdict.ok && !ENTRY.some((p) => req.path.startsWith(p))) {
      clearStepUp(store, s.session.id);
      return res.status(401).json({ code: verdict.code });
    }
    if (req.path === "/api/auth/revoke-session" || req.path === "/api/auth/sign-out")
      clearStepUp(store, s.session.id);
    // Enroll-only: privileged session without verified TOTP may reach only
    // enrollment/verify/session-exit routes, nothing else.
    const role = store.roles.get(s.user.id) ?? "participant";
    const ENROLL_ONLY = ["/api/auth/two-factor/enable", "/api/auth/two-factor/verify-totp",
      "/api/auth/get-session", "/api/auth/sign-out", "/relay/step-up"];
    if ((role === "owner" || role === "admin") && !store.totpVerified.has(s.user.id)
        && !ENROLL_ONLY.some((p) => req.path.startsWith(p)))
      return res.status(403).json({ code: "totp_enrollment_required" });
  }
  next();
});
app.use("/relay", express.json());
app.get("/relay/me", async (req, res) => {
  const s = await sessionOf(req);
  if (!s) return res.status(401).json({ code: "no_session" });
  const gate = privilegedGate({ store, userId: s.user.id, sessionId: s.session.id, clock });
  if (!gate.ok) return res.status(403).json({ code: gate.code });
  res.json({ user: s.user.email, role: gate.role });
});
app.post("/relay/sensitive", async (req, res) => {
  const s = await sessionOf(req);
  if (!s) return res.status(401).json({ code: "no_session" });
  if (!hasFreshStepUp(store, s.session.id, clock, s.user.id)) return res.status(403).json({ code: "step_up_stale" });
  res.json({ ok: true });
});
// Wrapper 2: step-up proof recorded only after library TOTP verify succeeds.
app.post("/relay/step-up", async (req, res) => {
  const s = await sessionOf(req);
  if (!s) return res.status(401).json({ code: "no_session" });
  const r = await fetch(`${base}/api/auth/two-factor/verify-totp`, {
    method: "POST", headers: { ...H, cookie: req.headers.cookie || "" },
    body: JSON.stringify({ code: String(req.body?.code || "") }),
  });
  if (r.status !== 200) return res.status(401).json({ code: "totp_rejected", status: r.status });
  const rotated = r.headers.getSetCookie?.() ?? [];
  if (rotated.length) res.setHeader("set-cookie", rotated); // verify rotates session
  markTotpVerified(store, s.user.id);
  // Proof binds to the post-rotation session id, never the pre-verify one.
  let proofSessionId = s.session.id;
  if (rotated.length) {
    const newCookie = rotated.map((c) => c.split(";")[0]).join("; ");
    const ns = await auth.api.getSession({ headers: fromNodeHeaders({ ...H, cookie: newCookie }) }).catch(() => null);
    if (ns?.session?.id) proofSessionId = ns.session.id;
  }
  recordStepUp(store, proofSessionId, clock, "totp", s.user.id);
  res.json({ ok: true });
});
app.all("/api/auth/{*any}", toNodeHandler(auth));
await nest.listen(0, "127.0.0.1");
const base = `http://127.0.0.1:${nest.getHttpServer().address().port}`;
const H = { "content-type": "application/json", origin: "https://relay.example.test", "x-forwarded-proto": "https", "x-forwarded-for": "203.0.113.7" };
const jar = (r) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const trackCookie = (cookie) => { for (const part of cookie.split(";")) { const v = part.split("=").slice(1).join("="); if (v) secrets.push(decodeURIComponent(v)); } return cookie; };

// Nest + proxy positive control
let r = await fetch(`${base}/me`, { headers: H });
let body = await r.json();
check("nest-trust-proxy", r.status === 200 && body.ip === "203.0.113.7" && body.proto === "https", `status=${r.status} ipOk=${body.ip === "203.0.113.7"} protoOk=${body.proto === "https"}`);

// Criterion 1: free sign-up blocked (exact), role field ignored, users stay 1
r = await fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "stranger@example.test", password: "StrangerPass123!", name: "S", role: "owner" }) });
check("free-signup-blocked", r.status === 404 && db.user.length === 2, `status=${r.status} users=${db.user.length} (allowlist 404 before library)`);
try {
  await auth.api.signUpEmail({ body: { email: "x@example.test", password: "OwnerPass123!", name: "X" } });
  check("server-api-signup-blocked", false, "signUpEmail succeeded despite disableSignUp");
} catch { check("server-api-signup-blocked", db.user.length === 2, `users=${db.user.length}`); }

// Positive control: password sign-in, cookie flags, no cookie cache
r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
const setCookie = r.headers.get("set-cookie") || "";
const cookieA = trackCookie(jar(r));
check("signin-positive-control", r.status === 200, `status=${r.status}`);
check("cookie-flags", /HttpOnly/i.test(setCookie) && /Secure/i.test(setCookie) && /SameSite=Lax/i.test(setCookie), "httponly+secure+samesite-lax");
check("no-cookie-cache", !/session_data/.test(setCookie), "no session_data cookie");

// Criterion 2: hash-only session token — native library FAIL (expected)
const cookieToken = decodeURIComponent(cookieA.split("=").slice(1).join("=")).split(".")[0];
secrets.push(cookieToken, db.session[0]?.token);
check("hash-only-session-token-native", db.session[0]?.token === cookieToken,
  `storedEqualsCookieToken=${db.session[0]?.token === cookieToken}`, { expectedFail: true });

// Origin check exact
r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: { ...H, origin: "https://evil.example" }, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
check("origin-check", r.status === 403, `status=${r.status}`);

// Criterion 7: inventory + allowlist negative tests (exact 404s)
const endpoints = Object.keys(auth.api).sort();
log(`inventory auth.api endpoints=${endpoints.length} names=${endpoints.join(",")}`);
for (const p of ["/api/auth/delete-user", "/api/auth/change-email", "/api/auth/unlink-account", "/api/auth/get-access-token", "/api/auth/admin/list-users", "/api/auth/organization/list", "/api/auth/magic-link/verify"]) {
  r = await fetch(`${base}${p}`, { method: "POST", headers: H, body: "{}" });
  check(`allowlist-negative ${p}`, r.status === 404, `status=${r.status}`);
}

// TOTP enable + verify (positive control), then password sign-in is gated
r = await fetch(`${base}/api/auth/two-factor/enable`, { method: "POST", headers: { ...H, cookie: cookieA }, body: JSON.stringify({ password: "OwnerPass123!" }) });
body = await r.json().catch(() => ({}));
const secret = body?.totpURI ? new URL(body.totpURI).searchParams.get("secret") : null;
if (secret) secrets.push(secret);
check("totp-enable", r.status === 200 && !!secret && (body?.backupCodes?.length ?? 0) === 10, `status=${r.status} backupCodes=${body?.backupCodes?.length ?? 0}`);
const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret), digits: 6, period: 30 });
const nextCode = () => totp.generate(); // library accepts current-window code; future codes rejected
secrets.push(totp.generate());
r = await fetch(`${base}/api/auth/two-factor/verify-totp`, { method: "POST", headers: { ...H, cookie: cookieA }, body: JSON.stringify({ code: nextCode() }) });
check("totp-verify-positive-control", r.status === 200, `status=${r.status}`);
r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
body = await r.json().catch(() => ({}));
check("totp-required-password-signin", r.status === 200 && body?.twoFactorRedirect === true, `status=${r.status} twoFactorRedirect=${body?.twoFactorRedirect === true}`);

// Mock-Google flow (same email links; privileged session issued w/o TOTP)
async function oauthFlow() {
  let rr = await fetch(`${base}/api/auth/sign-in/social`, { method: "POST", headers: H, body: JSON.stringify({ provider: "mockgoogle", callbackURL: "/" }) });
  const bb = await rr.json().catch(() => ({}));
  if (bb?.url) secrets.push(bb.url, new URL(bb.url).searchParams.get("state"));
  const stateCookie = trackCookie(jar(rr));
  rr = await fetch(bb.url, { redirect: "manual" });
  const cb = new URL(rr.headers.get("location"));
  secrets.push(cb.searchParams.get("state"), cb.searchParams.get("code"));
  rr = await fetch(`${base}${cb.pathname}${cb.search}`, { headers: { ...H, cookie: stateCookie }, redirect: "manual" });
  const loc = rr.headers.get("location") || "";
  return { status: rr.status, cookie: trackCookie(jar(rr)), signupDisabled: loc.includes("signup_disabled") };
}
let flow = await oauthFlow();
let cookieB = flow.cookie;
check("google-same-email-links-one-user", db.user.length === 2 && db.account.some((a) => a.providerId === "mockgoogle" && a.userId === owner.id),
  `users=${db.user.length} accounts=${db.account.map((a) => a.providerId).sort().join(",")}`);
check("google-issued-session-without-totp-native", cookieB.includes("session_token"),
  `sessionCookieIssued=${cookieB.includes("session_token")}`, { expectedFail: true });

// Wrapper 3: privileged Google gate + bypass attempts
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieB } });
check("wrapper-privileged-google-gate", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieB, "x-step-up": "true", "x-role": "participant" } });
check("wrapper-gate-bypass-headers", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/sensitive`, { method: "POST", headers: { ...H, cookie: cookieB }, body: JSON.stringify({ stepUp: true, role: "participant" }) });
check("wrapper-gate-bypass-body-claim", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/step-up`, { method: "POST", headers: { ...H, cookie: cookieB }, body: JSON.stringify({ code: "000000" }) });
check("wrapper-stepup-wrong-code-rejected", r.status === 401, `status=${r.status}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieB } });
check("wrapper-gate-still-closed-after-wrong-code", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/step-up`, { method: "POST", headers: { ...H, cookie: cookieB }, body: JSON.stringify({ code: nextCode() }) });
cookieB = trackCookie(jar(r)) || cookieB; // verify rotates session
check("wrapper-stepup-correct-code", r.status === 200, `status=${r.status}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieB } });
body = await r.json().catch(() => ({}));
check("wrapper-gate-opens-after-stepup", r.status === 200 && body.role === "owner", `status=${r.status} role=${body.role}`);
r = await fetch(`${base}/relay/sensitive`, { method: "POST", headers: { ...H, cookie: cookieB }, body: "{}" });
check("wrapper-sensitive-fresh-stepup", r.status === 200, `status=${r.status}`);
// Wrapper 2 freshness: fake-clock travel past 5 min -> stale, re-step-up reopens
clock.advance(6 * 60e3);
r = await fetch(`${base}/relay/sensitive`, { method: "POST", headers: { ...H, cookie: cookieB }, body: "{}" });
check("wrapper-stepup-stale-after-6min", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/step-up`, { method: "POST", headers: { ...H, cookie: cookieB }, body: JSON.stringify({ code: nextCode() }) });
cookieB = trackCookie(jar(r)) || cookieB;
const stepUp2 = r.status;
r = await fetch(`${base}/relay/sensitive`, { method: "POST", headers: { ...H, cookie: cookieB }, body: "{}" });
check("wrapper-stepup-renewal", stepUp2 === 200 && r.status === 200, `stepUpStatus=${stepUp2} sensitiveStatus=${r.status}`);

// ---- P1: Google-only privileged (admin, no credential) TOTP enrollment ----
// allowPasswordless:true — credential users still must present password,
// passwordless (Google-only) users enroll directly; Relay keeps the session
// enroll-only with zero authority until TOTP verify succeeds.
mockEmail = "admin@example.test";
flow = await oauthFlow();
const cookieAdmin = flow.cookie;
const adminAccounts = db.account.filter((a) => a.userId === admin.id).map((a) => a.providerId);
check("google-only-admin-no-credential", adminAccounts.length === 1 && adminAccounts[0] === "mockgoogle",
  `accounts=${adminAccounts.join(",")}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdmin } });
body = await r.json().catch(() => ({}));
check("enroll-only-no-authority-me", r.status === 403 && body.code === "totp_enrollment_required", `status=${r.status} code=${body.code}`);
r = await fetch(`${base}/relay/sensitive`, { method: "POST", headers: { ...H, cookie: cookieAdmin }, body: "{}" });
check("enroll-only-no-authority-sensitive", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/api/auth/request-password-reset`, { method: "POST", headers: { ...H, cookie: cookieAdmin }, body: JSON.stringify({ email: "admin@example.test" }) });
body = await r.json().catch(() => ({}));
check("enroll-only-other-auth-route-blocked", r.status === 403 && body.code === "totp_enrollment_required", `status=${r.status} code=${body.code}`);
r = await fetch(`${base}/api/auth/two-factor/enable`, { method: "POST", headers: { ...H, cookie: cookieAdmin }, body: "{}" });
body = await r.json().catch(() => ({}));
const adminSecret = body?.totpURI ? new URL(body.totpURI).searchParams.get("secret") : null;
if (adminSecret) secrets.push(adminSecret, ...(body?.backupCodes ?? []));
check("google-only-totp-enable-passwordless", r.status === 200 && !!adminSecret && (body?.backupCodes?.length ?? 0) === 10,
  `status=${r.status} backupCodes=${body?.backupCodes?.length ?? 0} (recovery codes issued)`);
const adminTotp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(adminSecret), digits: 6, period: 30 });
secrets.push(adminTotp.generate());
r = await fetch(`${base}/relay/step-up`, { method: "POST", headers: { ...H, cookie: cookieAdmin }, body: JSON.stringify({ code: "000000" }) });
check("google-only-enroll-wrong-code-rejected", r.status === 401, `status=${r.status}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdmin } });
check("google-only-still-enroll-only-after-wrong-code", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/step-up`, { method: "POST", headers: { ...H, cookie: cookieAdmin }, body: JSON.stringify({ code: adminTotp.generate() }) });
const cookieAdminRotated = trackCookie(jar(r)) || cookieAdmin;
check("google-only-enroll-verify-correct-code", r.status === 200 && cookieAdminRotated.includes("session_token"), `status=${r.status} sessionRotated=${cookieAdminRotated !== cookieAdmin}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdminRotated } });
body = await r.json().catch(() => ({}));
check("google-only-authority-after-enroll-verify", r.status === 200 && body.role === "admin", `status=${r.status} role=${body.role}`);
// allowPasswordless must NOT weaken credential users: owner needs password.
r = await fetch(`${base}/api/auth/two-factor/get-totp-uri`, { method: "POST", headers: { ...H, cookie: cookieB }, body: "{}" });
check("credential-user-password-still-required", r.status === 400, `status=${r.status}`);
r = await fetch(`${base}/api/auth/two-factor/get-totp-uri`, { method: "POST", headers: { ...H, cookie: cookieB }, body: JSON.stringify({ password: "OwnerPass123!" }) });
check("credential-user-password-accepted", r.status === 200, `status=${r.status}`);

// ---- P2: step-up lifecycle (isolation / promotion / rotation / revoke) ----
// Session A (cookieB, owner) proof must not leak to session B (new sign-in).
mockEmail = "owner@example.test";
flow = await oauthFlow();
const cookieB2 = flow.cookie;
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieB2 } });
check("stepup-session-isolation-new-session", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieB } });
check("stepup-session-isolation-original-keeps-proof", r.status === 200, `status=${r.status}`);
// Role change clears proofs: demote admin -> participant (open), promote
// back -> proof gone, must step up again (no inherited proof).
setRole(store, admin.id, "participant");
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdminRotated } });
body = await r.json().catch(() => ({}));
check("stepup-demotion-participant-open", r.status === 200 && body.role === "participant", `status=${r.status} role=${body.role}`);
setRole(store, admin.id, "admin");
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdminRotated } });
body = await r.json().catch(() => ({}));
check("stepup-promotion-no-inherited-proof", r.status === 403 && body.code === "step_up_required", `status=${r.status} code=${body.code}`);
r = await fetch(`${base}/relay/step-up`, { method: "POST", headers: { ...H, cookie: cookieAdminRotated }, body: JSON.stringify({ code: adminTotp.generate() }) });
const cookieAdminFinal = trackCookie(jar(r)) || cookieAdminRotated;
const adminStepUp2 = r.status;
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdminFinal } });
check("stepup-after-promotion-restepup-opens", adminStepUp2 === 200 && r.status === 200, `stepUpStatus=${adminStepUp2} meStatus=${r.status}`);
// Revoke clears proof + session: reuse denied everywhere.
const adminSess = db.session.filter((x) => x.userId === admin.id).pop();
if (adminSess?.token) secrets.push(adminSess.token);
r = await fetch(`${base}/api/auth/revoke-session`, { method: "POST", headers: { ...H, cookie: cookieAdminFinal }, body: JSON.stringify({ token: adminSess?.token }) });
const adminRevoke = r.status;
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdminFinal } });
check("stepup-revoke-reuse-denied", adminRevoke === 200 && r.status === 401 && !hasFreshStepUp(store, adminSess.id, clock, admin.id),
  `revokeStatus=${adminRevoke} reuseStatus=${r.status} proofCleared=${!hasFreshStepUp(store, adminSess.id, clock, admin.id)}`);
// Rotation/re-login: fresh Google session carries no proof until step-up.
mockEmail = "admin@example.test";
flow = await oauthFlow();
const cookieAdmin2 = flow.cookie;
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdmin2 } });
check("stepup-rotation-new-session-no-proof", r.status === 403, `status=${r.status}`);
r = await fetch(`${base}/relay/step-up`, { method: "POST", headers: { ...H, cookie: cookieAdmin2 }, body: JSON.stringify({ code: adminTotp.generate() }) });
const cookieAdmin2Final = trackCookie(jar(r)) || cookieAdmin2;
const adminStepUp3 = r.status;
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieAdmin2Final } });
check("stepup-rotation-restepup-opens", adminStepUp3 === 200 && r.status === 200, `stepUpStatus=${adminStepUp3} meStatus=${r.status}`);
mockEmail = "owner@example.test";

// Stranger Google: no user created
mockEmail = "stranger@example.test";
flow = await oauthFlow();
check("google-stranger-no-signup", db.user.length === 2 && flow.signupDisabled, `users=${db.user.length} signupDisabled=${flow.signupDisabled}`);
mockEmail = "owner@example.test";

// Criterion 4 native: idle refresh extends past created+30d (expected FAIL),
// then Wrapper 1 with fake clock past cap blocks every route + revokes.
const tokenB = decodeURIComponent(cookieB.split(";").map((c) => c.trim()).find((c) => c.includes("session_token")).split("=").slice(1).join("=")).split(".")[0];
const sessB = db.session.find((x) => x.token === tokenB);
const created = clock.now() - 29 * 86400e3;
sessB.createdAt = new Date(created); sessB.updatedAt = new Date(clock.now() - 2 * 86400e3);
sessB.expiresAt = new Date(created + 30 * 86400e3);
await auth.api.getSession({ headers: fromNodeHeaders({ ...H, cookie: cookieB }) }).catch(() => null);
const extended = new Date(sessB.expiresAt).getTime() > created + 30 * 86400e3 + 5000;
check("absolute-expiry-native", extended, `extendedPastCap=${extended}`, { expectedFail: true });
clock.advance(2 * 86400e3); // now created+31d, past absolute cap
const sessionsBefore = db.session.length;
r = await fetch(`${base}/api/auth/get-session`, { headers: { ...H, cookie: cookieB } });
body = await r.json().catch(() => null);
check("wrapper-absolute-expiry-auth-route", r.status === 401 && !body?.user, `status=${r.status}`);
r = await fetch(`${base}/relay/me`, { headers: { ...H, cookie: cookieB } });
check("wrapper-absolute-expiry-relay-route", r.status === 401, `status=${r.status}`);
check("wrapper-absolute-expiry-revoked", db.session.length < sessionsBefore, `sessions ${sessionsBefore}->${db.session.length}`);

// Criterion 3: immediate revocation, next request denied (fresh sign-in first)
r = await fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: H, body: JSON.stringify({ email: "owner@example.test", password: "OwnerPass123!" }) });
body = await r.json().catch(() => ({}));
const twoFaCookie = trackCookie(jar(r));
r = await fetch(`${base}/api/auth/two-factor/verify-totp`, { method: "POST", headers: { ...H, cookie: twoFaCookie }, body: JSON.stringify({ code: nextCode() }) });
const cookieC = trackCookie(jar(r));
check("fresh-signin-after-cap-positive-control", r.status === 200 && cookieC.includes("session_token"), `status=${r.status}`);
const tokenC = db.session[db.session.length - 1]?.token;
if (tokenC) secrets.push(tokenC);
r = await fetch(`${base}/api/auth/revoke-session`, { method: "POST", headers: { ...H, cookie: cookieC }, body: JSON.stringify({ token: tokenC }) });
const revokeStatus = r.status;
r = await fetch(`${base}/api/auth/get-session`, { headers: { ...H, cookie: cookieC } });
body = await r.json().catch(() => null);
check("revoke-immediate-next-request", revokeStatus === 200 && !body?.user, `revokeStatus=${revokeStatus} nextStatus=${r.status} userPresent=${!!body?.user}`);

// Redaction scan over every emitted line
const joined = lines.join("\n");
const leaked = secrets.filter((s) => s && String(s).length >= 6 && joined.includes(String(s)));
check("output-redaction-scan", leaked.length === 0, `secretsTracked=${secrets.filter(Boolean).length} leaked=${leaked.length}`);

// Hand the tracked-secret manifest to the parent evidence runner over
// fd 3 only — never stdout/stderr. Absent when run standalone.
try {
  const { writeSync } = await import("node:fs");
  writeSync(3, JSON.stringify([...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 6))]));
} catch { /* no parent capture; in-process scan above still applies */ }
log(`summary deviations=${deviations} sinkMail=${sinkMail.length} users=${db.user.length} sessions=${db.session.length}`);
await nest.close();
mockServer.close();
process.exit(deviations === 0 ? 0 : 1);
