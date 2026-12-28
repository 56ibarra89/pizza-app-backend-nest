import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';

export const R2_CREDENTIAL_KEYS = [
  'R2_ACCOUNT_ID',
  'R2_BUCKET_NAME',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
] as const;

export type R2Credentials = Partial<
  Record<(typeof R2_CREDENTIAL_KEYS)[number], string>
>;

// La ruta nunca forma parte del código PowerShell y el token administrativo
// de Cloudflare no se devuelve al proceso de la API.
const readProtectedFile = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Security
  $bytes = [IO.File]::ReadAllBytes($env:R2_CREDENTIAL_FILE)
  $json = [Security.Cryptography.ProtectedData]::Unprotect(
    $bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Text.Encoding]::UTF8.GetString($json) | ConvertFrom-Json |
    Select-Object ${R2_CREDENTIAL_KEYS.join(',')} | ConvertTo-Json -Compress
`;

/** Lee un JSON protegido con DPAPI. Devuelve `{}` si no se puede abrir. */
export function readR2CredentialFile(file: string): R2Credentials {
  if (
    process.platform !== 'win32' ||
    !isAbsolute(file) ||
    !process.env.SystemRoot
  ) {
    return {};
  }
  try {
    const powershell = join(
      process.env.SystemRoot,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const output = execFileSync(
      powershell,
      ['-NoProfile', '-NonInteractive', '-Command', readProtectedFile],
      {
        env: { ...process.env, R2_CREDENTIAL_FILE: file },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 8192,
      },
    );
    return JSON.parse(output) as R2Credentials;
  } catch {
    return {};
  }
}
