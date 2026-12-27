import type { Instance } from '../../local-node.ts';
import type { NodeLabels } from '../../node-labels.ts';

// execFile errors include the encoded invocation. Persist only known codes, never raw output.
const installerSteps = ['npmInstall', 'ptyBuild', 'ffmpeg', 'chromium', 'mediaSetup'] as const;
export function failureDetail(step: keyof NodeLabels, error: unknown, issue: Instance['issue']) {
  if (issue === 'account' || issue === 'incompatible' || issue === 'missing') return issue;
  const e = error as { code?: unknown; cause?: { code?: unknown }; status?: unknown } | undefined;
  switch (step) {
    case 'runtime':
    case 'verify':
      step = 'runtimeCheck';
      break;
    case 'connect':
      step = 'onlineCheck';
      break;
    case 'register':
      step = 'registrationCheck';
      break;
    case 'launchPermission':
      step = 'permissionCheck';
      break;
  }
  // DOMException.code is a legacy browser identifier, not a process exit status.
  if (error instanceof Error && error.name === 'TimeoutError') return step + ' TIMEOUT';
  if (error instanceof DOMException) return step;
  const code = e?.code ?? e?.cause?.code;
  if (typeof code === 'number' && Number.isInteger(code)) {
    // windows.ps1 packs the substep and child exit into the elevated process exit status.
    const child = installerSteps[Math.floor(code / 1000) - 41];
    if (child && (step === 'package' || step === 'permission')) {
      const status = code % 1000;
      return (
        child +
        (status === 999
          ? ' SPAWN_FAILED'
          : status === 998
            ? ' EXIT_OUT_OF_RANGE'
            : ' exit=' + status)
      );
    }
  }
  if (step === 'package') step = 'packageCheck';
  if (step === 'permission') step = 'permissionCheck';
  if (typeof code === 'number' && Number.isInteger(code)) return step + ' exit=' + code;
  if (
    typeof e?.status === 'number' &&
    Number.isInteger(e.status) &&
    e.status >= 100 &&
    e.status <= 599
  )
    return step + ' HTTP=' + e.status;
  if (
    typeof code === 'string' &&
    /^(ETIMEDOUT|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EACCES|EPERM|ENOSPC|EISDIR|ENOENT|EBUSY|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UND_ERR_CONNECT_TIMEOUT|INVALID_ARCHIVE)$/.test(
      code
    )
  )
    return step + ' ' + code;
  return step;
}
