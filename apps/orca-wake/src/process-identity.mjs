// Stable PID-reuse guard sourced from operating-system process data.
// This deliberately does not accept or inspect a watcher PID record.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export function observeProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'win32') {
      const script = [
        `$p = Get-Process -Id ${pid} -ErrorAction Stop`,
        '$p.StartTime.ToUniversalTime().Ticks',
      ].join('; ');
      const started = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
      return started ? `${pid}:win-ticks:${started}` : null;
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const fieldsAfterCommand = stat.slice(close + 2).trim().split(/\s+/);
      const startTicks = fieldsAfterCommand[19];
      return startTicks ? `${pid}:linux-ticks:${startTicks}` : null;
    }
    const started = execFileSync(
      'ps',
      ['-o', 'lstart=', '-p', String(pid)],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    return started ? `${pid}:ps-start:${started}` : null;
  } catch {
    return null;
  }
}
