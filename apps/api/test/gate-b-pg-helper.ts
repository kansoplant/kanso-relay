/**
 * Gate B client for the PostgreSQL identity E2E suites (ADR-0028).
 *
 * PR #77 made sensitive routes require a one-shot confirmation
 * bound to action + payload digest. The memory integration suites
 * already model the UI flow in identity-harness.ts; the PG suites
 * kept calling sensitive routes straight after step-up and every
 * such call now correctly returns 403
 * `sensitive_confirmation_required`. This helper models the same
 * UI flow for the PG harnesses: attempt the request, and only on
 * that exact rejection mint a confirmation with the server-issued
 * action + payloadDigest and retry the identical request once.
 * It never computes a digest, never widens authority (negative
 * tests still observe their 403/404/422 after Gate B), and never
 * retries any other failure.
 *
 * Race tests use `prepare` + `barrier`: every sensitive leg is
 * attempted and pre-confirmed first, non-sensitive legs are held
 * as thunks, and only then are all legs fired together, so the
 * concurrency under test is the mutation itself, not the code
 * entry. Identical concurrent requests need distinct sessions:
 * the server keeps one pending confirmation per exact binding
 * (user + session + org + role + action + digest), so two legs
 * on one session cannot both hold a confirmation. A second
 * session for the same manager has a different session id and
 * therefore a different binding, while the actor stays the same.
 *
 * Simulated accounts only; TOTP secrets live in test memory.
 */
import { HEADERS, cookieJar, generateTotp } from './identity-harness';

export interface PgReqOptions {
  cookie?: string;
  body?: unknown;
}

export interface PgReqResult {
  status: number;
  body: Record<string, never> & {
    error?: {
      details?: {
        identityCode?: string;
        action?: string;
        payloadDigest?: string;
      };
    };
  };
  res: Response;
}

export type PgRawReq = (
  method: string, path: string, options?: PgReqOptions,
) => Promise<PgReqResult>;

export class GateBPgClient {
  private readonly secrets = new Map<string, string>();
  private readonly cookieEmails = new Map<string, string>();

  constructor(private readonly rawReq: PgRawReq) {}

  /** Remember a manager session cookie + its simulated TOTP secret. */
  register(cookie: string, email: string, secret: string): void {
    this.secrets.set(email, secret);
    this.cookieEmails.set(cookie, email);
  }

  /**
   * Enroll-and-step-up manager session (first session for a
   * manager), mirroring the PG harnesses' previous managerCookie.
   */
  async managerCookie(
    base: string, email: string, password: string,
  ): Promise<string> {
    const cookie = await this.signIn(base, email, password);
    const enable = await fetch(`${base}/api/auth/two-factor/enable`, {
      method: 'POST', headers: { ...HEADERS, cookie },
      body: JSON.stringify({ password }),
    });
    const enableBody = (await enable.json()) as { totpURI: string };
    const secret = new URL(enableBody.totpURI)
      .searchParams.get('secret') as string;
    const stepped = await this.stepUp(base, cookie, secret);
    this.register(stepped, email, secret);
    return stepped;
  }

  /**
   * Second session for an already-enrolled manager: fresh sign-in
   * + step-up with the stored secret. Distinct session id, so an
   * identical sensitive request gets its own Gate B binding.
   */
  async secondSession(
    base: string, email: string, password: string,
  ): Promise<string> {
    const secret = this.secrets.get(email);
    if (!secret) throw new Error(`no TOTP secret for ${email}`);
    // TOTP-enabled sign-in challenges: verify-code completes the
    // session and records Gate A assurance in one code entry.
    const challenge = await this.signIn(base, email, password);
    const res = await fetch(`${base}/identity/sign-in/verify-code`, {
      method: 'POST', headers: { ...HEADERS, cookie: challenge },
      body: JSON.stringify({ code: generateTotp(secret), method: 'totp' }),
    });
    if (res.status !== 200) {
      throw new Error(`second session verify failed with ${res.status}`);
    }
    const cookie = this.mergeCookies(challenge, cookieJar(res));
    this.register(cookie, email, secret);
    return cookie;
  }

  /** Raw request, no Gate B handling (explicit opt-out). */
  raw: PgRawReq = (method, path, options) =>
    this.rawReq(method, path, options);

  /**
   * UI flow: attempt; on `sensitive_confirmation_required` for a
   * known manager cookie, confirm in place and retry the
   * identical request exactly once.
   */
  req: PgRawReq = async (method, path, options = {}) => {
    const first = await this.rawReq(method, path, options);
    const prepared = await this.confirmIfRequired(method, path, first, options);
    return prepared ? prepared() : first;
  };

  /**
   * Race leg preparation: attempt + pre-confirm a sensitive
   * request without executing it, returning the retry thunk to
   * fire at the barrier. Fails loudly if the attempt was not
   * Gate B-rejected, so a race leg can never silently execute
   * during preparation.
   */
  async prepare(
    method: string, path: string, options: PgReqOptions = {},
  ): Promise<() => Promise<PgReqResult>> {
    const first = await this.rawReq(method, path, options);
    const prepared = await this.confirmIfRequired(method, path, first, options);
    if (!prepared) {
      throw new Error(
        `prepare ${method} ${path}: expected ` +
        `sensitive_confirmation_required, got ${first.status} ` +
        `${first.body.error?.details?.identityCode ?? ''}`,
      );
    }
    return prepared;
  }

  /** Fire every prepared/held leg together. */
  async barrier<T>(legs: Array<() => Promise<T>>): Promise<T[]> {
    return Promise.all(legs.map((leg) => leg()));
  }

  private async confirmIfRequired(
    method: string, path: string,
    first: PgReqResult, options: PgReqOptions,
  ): Promise<(() => Promise<PgReqResult>) | null> {
    const details = first.body.error?.details;
    if (first.status !== 403 ||
        details?.identityCode !== 'sensitive_confirmation_required' ||
        !options.cookie || !details.action || !details.payloadDigest) {
      return null;
    }
    const email = this.cookieEmails.get(options.cookie);
    const secret = email ? this.secrets.get(email) : undefined;
    if (!email || !secret) return null;
    const confirm = await this.rawReq(
      'POST', '/identity/sensitive-confirmations', {
        cookie: options.cookie,
        body: {
          code: generateTotp(secret),
          action: details.action,
          payloadDigest: details.payloadDigest,
        },
      });
    if (confirm.status !== 200) {
      throw new Error(
        `sensitive confirmation failed with ${confirm.status}`);
    }
    return () => this.rawReq(method, path, options);
  }

  private mergeCookies(first: string, second: string): string {
    const jar = new Map<string, string>();
    for (const part of `${first}; ${second}`.split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name) jar.set(name, rest.join('='));
    }
    return [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
  }

  private async signIn(
    base: string, email: string, password: string,
  ): Promise<string> {
    const res = await fetch(`${base}/api/auth/sign-in/email`, {
      method: 'POST', headers: HEADERS,
      body: JSON.stringify({ email, password }),
    });
    return cookieJar(res);
  }

  private async stepUp(
    base: string, cookie: string, secret: string,
  ): Promise<string> {
    const res = await fetch(`${base}/identity/step-up`, {
      method: 'POST', headers: { ...HEADERS, cookie },
      body: JSON.stringify({ code: generateTotp(secret) }),
    });
    // Step-up may rotate the session: keep only the newest cookie
    // per name, or the revoked first token shadows the live one.
    return this.mergeCookies(cookie, cookieJar(res));
  }
}
