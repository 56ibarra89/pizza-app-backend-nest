import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SyncConfigService } from './services/sync-config.service';
import {
  WriteAuthorityService,
  type RemoteAuthorityProbe,
} from './services/write-authority.service';

describe('Verificación de autoridad después de arrancar sin internet', () => {
  const fenceFile = path.join(os.tmpdir(), `pos-fence-${randomUUID()}.json`);
  const offline = () => Promise.reject(new Error('ENETUNREACH'));
  const cloud = (
    overrides: Partial<RemoteAuthorityProbe> = {},
  ): RemoteAuthorityProbe => ({
    operationalMode: 'read_only_query',
    activeOriginId: null,
    generation: 1,
    ...overrides,
  });

  async function startOffline(env: Record<string, string> = {}) {
    const values: Record<string, string> = {
      SYNC_ROLE: 'sender',
      POS_OPERATIONAL_MODE: 'local',
      SYNC_ORIGIN_ID: 'local-primary',
      SYNC_REMOTE_URL: 'https://nube.example',
      SYNC_SHARED_TOKEN: 'x'.repeat(40),
      POS_ISOLATION_FENCE_FILE: fenceFile,
      ...env,
    };
    const transitions = jest.fn().mockResolvedValue({});
    const authority = new WriteAuthorityService(
      { writeAuthorityTransition: { create: transitions } } as never,
      new SyncConfigService({ get: (key: string) => values[key] } as never),
    );
    await authority.initializeAuthorityOnStartup({ remoteProbeFn: offline });
    return { authority, transitions };
  }

  afterEach(() => fs.rmSync(fenceFile, { force: true }));

  it('conserva el bloqueo mientras Heroku no responde', async () => {
    const { authority, transitions } = await startOffline();
    await authority.recheckUncertainAuthority(offline);
    expect(authority.getSnapshot()).toMatchObject({
      operationalMode: 'uncertain_blocked',
      writeEnabled: false,
    });
    expect(transitions).not.toHaveBeenCalled();
  });

  it('se desbloquea solo cuando Heroku confirma que sigue en consulta', async () => {
    const { authority, transitions } = await startOffline();
    await authority.recheckUncertainAuthority(() => Promise.resolve(cloud()));
    expect(authority.getSnapshot()).toMatchObject({
      operationalMode: 'local',
      writeEnabled: true,
      incidentNotes: null,
    });
    expect(transitions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['está en contingencia', cloud({ operationalMode: 'contingency' })],
    ['tiene una generación posterior', cloud({ generation: 2 })],
    ['declara otro origen activo', cloud({ activeOriginId: 'heroku-cloud' })],
  ])('pasa a recuperación si Heroku %s', async (_case, remote) => {
    const { authority } = await startOffline();
    await authority.recheckUncertainAuthority(() => Promise.resolve(remote));
    expect(authority.getSnapshot()).toMatchObject({
      operationalMode: 'recovery',
      writeEnabled: false,
      diskFenceActive: true,
    });
  });

  it('no altera la confirmación del responsable si la respuesta llega después', async () => {
    const { authority, transitions } = await startOffline();
    let answer: (remote: RemoteAuthorityProbe) => void = () => undefined;
    const pending = authority.recheckUncertainAuthority(
      () => new Promise((resolve) => (answer = resolve)),
    );
    await authority.confirmLocalAuthorityAfterUncertainReboot({
      actorUsername: 'admin',
      reason: 'Se verificó por teléfono',
      attestedHerokuNotInContingency: true,
    });
    answer(cloud({ generation: 9 }));
    await pending;
    expect(authority.getSnapshot()).toMatchObject({
      operationalMode: 'local',
      authorizedBy: 'admin',
    });
    expect(transitions).toHaveBeenCalledTimes(1);
  });

  it('no consulta a Heroku si el servidor ya opera en local', async () => {
    const { authority } = await startOffline();
    await authority.recheckUncertainAuthority(() => Promise.resolve(cloud()));
    const probe = jest.fn();
    await authority.recheckUncertainAuthority(probe);
    expect(probe).not.toHaveBeenCalled();
  });
});
