import type { ConfigService } from '@nestjs/config';
import {
  R2_CREDENTIAL_KEYS,
  type R2Credentials,
  readR2CredentialFile,
} from '../../common/security/r2-credentials';

export function photoCredentials(config: ConfigService): R2Credentials {
  const file = config.get<string>('R2_PHOTO_CREDENTIAL_FILE')?.trim();
  if (file) return readR2CredentialFile(file);
  return Object.fromEntries(
    R2_CREDENTIAL_KEYS.map((key) => [key, config.get<string>(key)?.trim()]),
  );
}
