import { readdirSync, readFileSync, statSync } from 'node:fs';

// Browsers can start new process groups and outlive the CLI. Match an inherited
// launch nonce, never a reusable run ID, process name or orphaned parent PID.
export function killPlaywrightProcesses(owner) {
  if (process.platform !== 'linux' || !owner) return;
  const marker = Buffer.from(`MAR_PLAYWRIGHT_OWNER=${owner}\0`);
  const field = Buffer.from(`\0MAR_PLAYWRIGHT_OWNER=${owner}\0`);
  const uid = process.getuid();
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/u.test(entry)) continue;
    const pid = Number(entry);
    if (pid <= 1 || pid === process.pid) continue;
    let env;
    try {
      if (statSync(`/proc/${pid}`).uid !== uid) continue;
      env = readFileSync(`/proc/${pid}/environ`);
    } catch (error) {
      // Unrelated processes can exit or deny access while /proc is enumerated.
      if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) continue;
      throw error;
    }
    if (!env.subarray(0, marker.length).equals(marker) && !env.includes(field)) continue;
    try {
      process.kill(pid, 'SIGKILL');
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
}
