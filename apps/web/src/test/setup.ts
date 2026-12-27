import '@testing-library/jest-dom/vitest';
import { configure } from '@testing-library/react';

// CI runners are slower than local: findBy/waitFor default 1s
// flakes on deep-link renders (PR #76). 5s keeps failures real.
configure({ asyncUtilTimeout: 5000 });
import { beforeEach } from 'vitest';

// Canonical-URL workspaces read the pathname on mount; reset it
// between tests so one test's deep-link cannot leak into the next.
beforeEach(() => {
  // Node-environment suites (real-browser geometry) have no window.
  if (typeof window !== 'undefined') {
    window.history.replaceState(null, '', '/');
  }
});
