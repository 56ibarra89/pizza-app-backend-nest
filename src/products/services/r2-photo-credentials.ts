import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import type { ConfigService } from '@nestjs/config';

const keys = [
  'R2_ACCOUNT_ID',
  'R2_BUCKET_NAME',
  'R2_ACCESS_KEY_ID',
  'R2_SECRET_ACCESS_KEY',
] as const;

// La ruta nunca forma parte del código PowerShell y el token administrativo
// de Cloudflare no se devuelve al proceso de la API.
const readProtectedFile = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Security
  $bytes = [IO.File]::ReadAllBytes($env:R2_PHOTO_CREDENTIAL_FILE)
  $json = [Security.Cryptography.ProtectedData]::Unprotect(
    $bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)
  [Text.Encoding]::UTF8.GetString($json) | ConvertFrom-Json |
    Select-Object ${keys.join(',')} | ConvertTo-Json -Compress
`;

export function photoCredentials(
  config: ConfigService,
): Partial<Record<(typeof keys)[number], string>> {
  const file = config.get<string>('R2_PHOTO_CREDENTIAL_FILE')?.trim();
  if (!file) {
    return Object.fromEntries(
      keys.map((key) => [key, config.get<string>(key)?.trim()]),
    );
  }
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
        env: { ...process.env, R2_PHOTO_CREDENTIAL_FILE: file },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 8192,
      },
    );
    return JSON.parse(output) as Record<string, string>;
  } catch {
    return {};
  }
}
