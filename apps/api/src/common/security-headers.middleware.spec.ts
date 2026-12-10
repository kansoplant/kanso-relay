import type { NextFunction, Request, Response } from 'express';
import { SecurityHeadersMiddleware } from './security-headers.middleware';

function mockRes(): {
  res: Response;
  setHeader: jest.Mock;
  removeHeader: jest.Mock;
} {
  const setHeader = jest.fn();
  const removeHeader = jest.fn();
  const res = {
    setHeader,
    removeHeader,
  } as unknown as Response;
  return { res, setHeader, removeHeader };
}

// Repro for CODE-REVIEW-REMEDIATION-2026-12-08 finding 4.7(b): the API
// sets no security headers and leaves Express `x-powered-by` enabled.
// Fails until SecurityHeadersMiddleware exists and sets them.
describe('SecurityHeadersMiddleware', () => {
  it('sets the hardening headers and removes x-powered-by', () => {
    const middleware = new SecurityHeadersMiddleware();
    const { res, setHeader, removeHeader } = mockRes();
    const next: NextFunction = jest.fn();

    middleware.use({} as Request, res, next);

    expect(setHeader).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    expect(setHeader).toHaveBeenCalledWith('X-Frame-Options', 'DENY');
    expect(setHeader).toHaveBeenCalledWith('Referrer-Policy', 'no-referrer');
    expect(setHeader).toHaveBeenCalledWith(
      'Cross-Origin-Opener-Policy',
      'same-origin',
    );
    expect(removeHeader).toHaveBeenCalledWith('X-Powered-By');
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('does not set a Content-Security-Policy (JSON-only API; CSP lives on nginx)', () => {
    const middleware = new SecurityHeadersMiddleware();
    const { res, setHeader } = mockRes();
    middleware.use({} as Request, res, jest.fn());
    const names = setHeader.mock.calls.map((c) => String(c[0]).toLowerCase());
    expect(names).not.toContain('content-security-policy');
  });
});
