import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { RolesGuard, UserRoleDto } from '../common';
import type { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { BackupsController } from './backups.controller';
import { BackupsService } from './backups.service';

class HeaderTestAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest();
    const roleHeader = (req.headers['x-test-role'] as string) || 'admin';
    const permsHeader = req.headers['x-test-permissions'] as string | undefined;
    const permissions = permsHeader
      ? permsHeader
          .split(',')
          .map((p) => p.trim())
          .filter(Boolean)
      : [];

    req.user = {
      id: 'user-test-1',
      username: `user-${roleHeader}`,
      role: roleHeader as UserRoleDto,
      permissions,
    } satisfies AuthenticatedUser;
    return true;
  }
}

describe('BackupsController HTTP Contract & RBAC Integration', () => {
  let app: INestApplication;
  const backupsServiceMock = {
    listBackups: jest.fn().mockResolvedValue([]),
    getStatus: jest.fn().mockResolvedValue({
      externalDestinationConfigured: false,
      singleDiskRisk: true,
      availableDiskBytes: 50 * 1024 * 1024 * 1024,
      availableDiskMb: 51200,
      totalDiskBytes: 200 * 1024 * 1024 * 1024,
      totalDiskMb: 204800,
      minFreeDiskMb: 2048,
      lowDiskAlert: false,
      failureAlertThreshold: 2,
      consecutiveFailures: 0,
      repeatedFailureAlert: false,
      lastAttemptAt: '2026-12-06T09:00:00.000Z',
      lastResult: 'SUCCESS',
      lastBackupFilename: 'backup-auto_2026-12-06_09-00-00-000.sql',
      lastBackupType: 'AUTOMATIC',
      lastSizeBytes: 12582912,
      lastSizeMb: 12,
      lastError: null,
    }),
    getConfig: jest.fn().mockResolvedValue({
      enabled: true,
      hour: 3,
      minute: 0,
      backupOnShiftClose: true,
      retentionDays: 30,
      minFreeDiskMb: 2048,
      failureAlertThreshold: 2,
    }),
    updateConfig: jest.fn(async (dto) => ({
      enabled: dto.enabled ?? true,
      hour: dto.hour ?? 3,
      minute: dto.minute ?? 0,
      backupOnShiftClose: dto.backupOnShiftClose ?? true,
      retentionDays: dto.retentionDays ?? 30,
      minFreeDiskMb: dto.minFreeDiskMb ?? 2048,
      failureAlertThreshold: dto.failureAlertThreshold ?? 2,
    })),
  };

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      controllers: [BackupsController],
      providers: [
        { provide: BackupsService, useValue: backupsServiceMock },
        { provide: APP_GUARD, useClass: HeaderTestAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /backups/status exige rol admin y permiso backups.read', async () => {
    const forbiddenRole = await request(app.getHttpServer())
      .get('/backups/status')
      .set('x-test-role', 'cajero_principal')
      .set('x-test-permissions', 'backups.read');
    expect(forbiddenRole.status).toBe(403);

    const missingPerm = await request(app.getHttpServer())
      .get('/backups/status')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'orders.read');
    expect(missingPerm.status).toBe(403);

    const allowed = await request(app.getHttpServer())
      .get('/backups/status')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'backups.read');
    expect(allowed.status).toBe(200);
    expect(allowed.body).toMatchObject({
      singleDiskRisk: true,
      availableDiskMb: 51200,
      lastResult: 'SUCCESS',
      repeatedFailureAlert: false,
      lowDiskAlert: false,
    });
  });

  it('PUT /backups/config valida umbrales de disco libre y fallos consecutivos', async () => {
    const invalidRes = await request(app.getHttpServer())
      .put('/backups/config')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'backups.manage')
      .send({ minFreeDiskMb: 16, failureAlertThreshold: 0 });
    expect(invalidRes.status).toBe(400);

    const validRes = await request(app.getHttpServer())
      .put('/backups/config')
      .set('x-test-role', 'admin')
      .set('x-test-permissions', 'backups.manage')
      .send({ minFreeDiskMb: 4096, failureAlertThreshold: 3 });
    expect(validRes.status).toBe(200);
    expect(validRes.body).toMatchObject({
      minFreeDiskMb: 4096,
      failureAlertThreshold: 3,
    });
  });
});
