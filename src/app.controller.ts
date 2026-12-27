import { Controller, Get, Optional } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AppService } from './app.service';
import { Public } from './common/decorators/public.decorator';
import { isPinLoginEnabled } from './common/security/security-config';
import {
  DEFAULT_CONTINGENCY_ALLOWED_OPERATIONS,
  WriteAuthorityService,
} from './sync/services/write-authority.service';

@ApiTags('app')
@Public()
@Controller()
export class AppController {
  constructor(
    private readonly appService: AppService,
    @Optional() private readonly writeAuthority?: WriteAuthorityService,
  ) {}

  @Get()
  getHello(): string {
    return this.appService.getHello();
  }

  @Get('health')
  getHealth(): { status: string; timestamp: string } {
    return { status: 'ok', timestamp: new Date().toISOString() };
  }

  @Get('health/ready')
  getReadiness(): Promise<{
    status: 'ok';
    database: 'up';
    timestamp: string;
  }> {
    return this.appService.getReadiness();
  }

  @Get('health/server-info')
  getServerInfo() {
    const snap = this.writeAuthority?.getSnapshot();
    return {
      status: 'ok' as const,
      service: 'pizza-pos-api' as const,
      nodeOriginId: snap?.nodeOriginId ?? 'local-primary',
      nodeRole: snap?.nodeRole ?? 'primary',
      operationalMode: snap?.operationalMode ?? 'local',
      writeEnabled: snap?.writeEnabled ?? true,
      isDraining: snap?.isDraining ?? false,
      generation: snap?.generation ?? 1,
      activeOriginId: snap?.activeOriginId ?? null,
      allowedOperations:
        snap?.allowedOperations ?? DEFAULT_CONTINGENCY_ALLOWED_OPERATIONS,
      diskFenceActive: snap?.diskFenceActive ?? false,
      uncertainTableCount: snap?.uncertainTableIds.length ?? 0,
      uncertainShiftCount: snap?.uncertainShiftIds.length ?? 0,
      pinLoginEnabled: isPinLoginEnabled(),
      timestamp: new Date().toISOString(),
    };
  }
}
