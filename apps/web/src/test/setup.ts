import '@testing-library/jest-dom/vitest';
import { beforeEach } from 'vitest';

// Canonical-URL workspaces read the pathname on mount; reset it
// between tests so one test's deep-link cannot leak into the next.
beforeEach(() => {
  window.history.replaceState(null, '', '/');
});
