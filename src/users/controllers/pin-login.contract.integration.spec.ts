import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ExtractJwt, Strategy } from 'passport-jwt';
import request from 'supertest';
import { AppController } from '../../app.controller';
import { AppService } from '../../app.service';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { UsersService } from '../services/users.service';
import { AuthController } from './auth.controller';
import { UsersController } from './users.controller';

const SECRET = 'secreto-de-prueba-con-mas-de-32-caracteres';

class TestJwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor() {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: SECRET,
    });
  }
  validate(payload: { permissions?: string[] }) {
    return { id: 'u1', role: 'admin', permissions: payload.permissions ?? [] };
  }
}

describe('Entrada con PIN y revisión de seguridad', () => {
  let app: INestApplication;
  const initialEnv = { ...process.env };
  const loginWithPin = jest.fn().mockResolvedValue({
    username: 'supervisor',
    permissions: ['authorizations.approve'],
    access_token: 'sesion',
    refresh_token: 'renovacion',
  });
  const getSecurityReview = jest.fn().mockResolvedValue({ activeUsers: 3 });
  const bearer = (permissions: string[] = []) =>
    `Bearer ${new JwtService({ secret: SECRET }).sign({ permissions })}`;
  const enterPin = (authorization?: string) => {
    const call = request(app.getHttpServer()).post('/auth/pin');
    if (authorization) void call.set('Authorization', authorization);
    return call.send({ pin: '482913' });
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AppController, AuthController, UsersController],
      providers: [
        AppService,
        TestJwtStrategy,
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        {
          provide: UsersService,
          useValue: { loginWithPin, getSecurityReview },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
  });

  beforeEach(() => {
    loginWithPin.mockClear();
    delete process.env.DYNO;
    delete process.env.PIN_LOGIN_ENABLED;
    process.env.SYNC_ROLE = 'sender';
  });

  afterAll(async () => {
    process.env = initialEnv;
    await app.close();
  });

  const announced = async () =>
    (await request(app.getHttpServer()).get('/health/server-info')).body
      .pinLoginEnabled as boolean;

  it('en el servidor del negocio el PIN sigue abriendo sesión', async () => {
    const response = await enterPin().expect(201);
    expect(response.body.access_token).toBe('sesion');
    expect(await announced()).toBe(true);
  });

  it.each([{ SYNC_ROLE: 'receiver' }, { DYNO: 'web.1' }])(
    'en la nube no abre sesión ni comprueba el PIN: %o',
    async (env) => {
      Object.assign(process.env, env);
      const response = await enterPin().expect(403);
      expect(response.body.message).toMatch(/usuario y contraseña/);
      await enterPin('Bearer falso').expect(403);
      expect(loginWithPin).not.toHaveBeenCalled();
      expect(await announced()).toBe(false);
    },
  );

  it('en la nube autoriza dentro de una sesión sin entregar otra', async () => {
    process.env.SYNC_ROLE = 'receiver';
    const { body } = await enterPin(bearer()).expect(201);
    expect(body).toEqual({
      username: 'supervisor',
      permissions: ['authorizations.approve'],
    });
  });

  it('PIN_LOGIN_ENABLED decide por encima del tipo de servidor', async () => {
    process.env.SYNC_ROLE = 'receiver';
    process.env.PIN_LOGIN_ENABLED = 'true';
    await enterPin().expect(201);
    process.env.SYNC_ROLE = 'sender';
    process.env.PIN_LOGIN_ENABLED = 'false';
    await enterPin().expect(403);
  });

  it('la revisión de seguridad exige administrar usuarios', async () => {
    const review = (authorization: string) =>
      request(app.getHttpServer())
        .get('/users/security-review')
        .set('Authorization', authorization);
    await review(bearer(['users.read'])).expect(403);
    await review(bearer(['users.manage'])).expect(200, { activeUsers: 3 });
  });
});
