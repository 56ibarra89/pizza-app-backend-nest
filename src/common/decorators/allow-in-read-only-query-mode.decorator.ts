import { SetMetadata } from '@nestjs/common';

export const ALLOW_IN_READ_ONLY_QUERY_MODE_KEY = 'allowInReadOnlyQueryMode';

export const AllowInReadOnlyQueryMode = () =>
  SetMetadata(ALLOW_IN_READ_ONLY_QUERY_MODE_KEY, true);
