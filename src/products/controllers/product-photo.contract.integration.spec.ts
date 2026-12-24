import {
  INestApplication,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { mkdtemp, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import request from 'supertest';
import { RolesGuard } from '../../common';
import { SyncConfigService } from '../../sync/services/sync-config.service';
import {
  ProductPhotoRepository,
  type ProductPhoto,
} from '../interfaces/product-photo.repository';
import { LocalProductPhotoStore } from '../services/local-product-photo.store';
import { ProductPhotoService } from '../services/product-photo.service';
import { R2ProductPhotoStore } from '../services/r2-product-photo.store';
import { ProductPhotoController } from './product-photo.controller';

describe('Fotografías locales de productos (HTTP)', () => {
  const id = '00000000-0000-4000-8000-000000000002';
  const route = '/products/' + id + '/photo';
  const admin = { role: 'admin', permissions: 'products.manage' };
  const reader = { role: 'cajero', permissions: 'products.read' };
  const sync = { getRole: () => 'sender', getOperationalMode: () => 'local' };
  let version: string | null = null;
  const remote = { reader: false, read: jest.fn() };
  const repo = {
    productExists: async (productId: string) => productId === id,
    findVersion: async () => version,
    replace: jest.fn(async (productId: string, photo: ProductPhoto | null) => {
      if (productId !== id) throw new NotFoundException();
      const previous = version;
      version = photo?.version ?? null;
      return previous;
    }),
    isReferenced: async (candidate: string) => candidate === version,
  };
  let app: INestApplication;
  let directory: string;
  let jpeg: Buffer;
  const api = () => request(app.getHttpServer());
  const upload = () => api().put(route).set(admin);

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'pos-photo-'));
    jpeg = await sharp({
      create: { width: 1600, height: 900, channels: 3, background: 'red' },
    })
      .withExif({ IFD0: { Artist: 'test' } })
      .jpeg()
      .toBuffer();
    const module = await Test.createTestingModule({
      controllers: [ProductPhotoController],
      providers: [
        RolesGuard,
        ProductPhotoService,
        { provide: R2ProductPhotoStore, useValue: remote },
        LocalProductPhotoStore,
        {
          provide: ConfigService,
          useValue: new ConfigService({ PRODUCT_PHOTO_DIR: directory }),
        },
        { provide: SyncConfigService, useValue: sync },
        { provide: ProductPhotoRepository, useValue: repo },
      ],
    }).compile();
    app = module.createNestApplication();
    app.use((req, _res, next) => {
      req.user = {
        role: req.headers.role,
        permissions: [req.headers.permissions],
      };
      next();
    });
    app.useGlobalGuards(module.get(RolesGuard));
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    if (version) await api().delete(route).set(admin).expect(204);
    expect(await readdir(directory)).toEqual([]);
  });

  afterAll(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('exige permisos y rol de administrador incluso si el cajero tiene products.manage', async () => {
    await api().get(route).expect(403);
    await api().get(route).set(admin).expect(403);
    for (const user of [
      { ...admin, role: 'cajero' },
      { ...reader, role: 'admin' },
    ]) {
      await api()
        .put(route)
        .set(user)
        .attach('file', jpeg, 'foto.jpg')
        .expect(403);
      await api().delete(route).set(user).expect(403);
    }
    jest.spyOn(sync, 'getRole').mockReturnValue('receiver');
    await upload().attach('file', jpeg, 'foto.jpg').expect(403);
    await api().get(route).set(reader).expect(403);
    jest.spyOn(sync, 'getRole').mockReturnValue('sender');
    jest.spyOn(sync, 'getOperationalMode').mockReturnValue('contingency');
    await api().delete(route).set(admin).expect(403);
  });

  it('en la nube solo permite lectura autorizada de productos existentes', async () => {
    const webp = await sharp(jpeg).webp().toBuffer();
    remote.reader = true;
    remote.read.mockResolvedValue(webp);
    try {
      await api().get(route).expect(403);
      await api()
        .get(route.replace(id, '00000000-0000-4000-8000-000000000099'))
        .set(reader)
        .expect(404);
      expect(remote.read).not.toHaveBeenCalled();
      const res = await api().get(route).set(reader).expect(200);
      expect(res.body).toEqual(webp);
      expect(res.headers['content-type']).toMatch(/image\/webp/);
      await upload().attach('file', jpeg, 'foto.jpg').expect(403);
      await api().delete(route).set(admin).expect(403);
    } finally {
      remote.reader = false;
    }
  });

  it('convierte, sustituye sin conservar el original y permite retirar la foto dos veces', async () => {
    await api().get(route).set(reader).expect(404);
    const saved = await upload().attach('file', jpeg, 'foto.jpg').expect(200);
    expect(saved.body).toMatchObject({
      width: 800,
      height: 450,
      version: expect.any(String),
    });
    const response = await api()
      .get(route)
      .set(reader)
      .expect(200)
      .expect('Content-Type', 'image/webp');
    const info = await sharp(response.body).metadata();
    expect(info).toMatchObject({ format: 'webp', width: 800, height: 450 });
    expect(info.exif).toBeUndefined();
    expect(saved.body.byteSize).toBe(response.body.length);
    const small = await sharp(jpeg).resize(60, 120).png().toBuffer();
    const next = await upload().attach('file', small, 'otra.png').expect(200);
    expect(next.body).toMatchObject({ width: 60, height: 120 });
    expect(next.body.version).not.toEqual(saved.body.version);
    expect(await readdir(directory)).toEqual([next.body.version + '.webp']);
    await api().delete(route).set(admin).expect(204);
    await api().delete(route).set(admin).expect(204);
    await api().get(route).set(reader).expect(404);
  });

  it('rechaza archivos falsos, incompletos, duplicados o de más de 10 MiB', async () => {
    await upload().expect(400);
    await upload()
      .attach('file', Buffer.from('<svg/>'), 'foto.jpg')
      .expect(400);
    await upload().attach('file', jpeg.subarray(0, 12), 'foto.jpg').expect(400);
    await upload().attach('file', jpeg, 'foto.png').expect(400);
    await upload()
      .attach('file', jpeg, 'a.jpg')
      .attach('file', jpeg, 'b.jpg')
      .expect(400);
    await upload()
      .attach('file', Buffer.alloc(10 * 1024 * 1024 + 1), 'foto.jpg')
      .expect(413);
    await api()
      .put('/products/invalido/photo')
      .set(admin)
      .attach('file', jpeg, 'foto.jpg')
      .expect(400);
  });

  it('mantiene la foto vigente si falla la base y elimina el archivo no publicado', async () => {
    const webp = await sharp(jpeg).webp().toBuffer();
    const saved = await upload().attach('file', webp, 'foto.webp').expect(200);
    repo.replace.mockRejectedValueOnce(new NotFoundException());
    await upload().attach('file', jpeg, 'otra.jpg').expect(404);
    expect(await readdir(directory)).toEqual([saved.body.version + '.webp']);
    await api().get(route).set(reader).expect(200);
    await unlink(join(directory, saved.body.version + '.webp'));
    await api().get(route).set(reader).expect(404);
  });
});
