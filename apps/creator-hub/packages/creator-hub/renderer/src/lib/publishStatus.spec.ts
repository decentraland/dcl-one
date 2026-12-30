import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Project, ProjectDeployment } from '/shared/types/projects';
import type { PublishStatus } from '/shared/types/publish-status';

import { editor } from '#preload';
import { Lands, type LandDeployment } from '/@/lib/land';
import { Worlds, type WorldScenes } from '/@/lib/worlds';

import { checkPublishStatuses } from './publishStatus';

const NOW = Date.UTC(2026, 11, 30);
const HOUR = 3_600_000;
const PUBLISHED = NOW - 10 * HOUR;
const WORLD = 'plaza.dcl.eth';

const record = (overrides: Partial<ProjectDeployment> = {}): ProjectDeployment => ({
  publishedAt: PUBLISHED,
  deploymentHash: 'bafy-mine',
  parcel: '0,0',
  worldName: WORLD,
  ...overrides,
});

const project = (records: ProjectDeployment[], overrides: Partial<Project> = {}) =>
  ({
    path: '/plaza',
    title: 'Plaza',
    scene: { base: '0,0', parcels: ['0,0'] },
    worldConfiguration: { name: WORLD },
    info: {
      id: 'plaza',
      skipPublishWarning: false,
      deployments: Object.fromEntries(records.map((value, index) => [String(index), value])),
    },
    ...overrides,
  }) as Project;

const landProject = (records: ProjectDeployment[]) =>
  project(records, { worldConfiguration: undefined });

const live = (id: string, { at = PUBLISHED, title = 'Plaza', base = '0,0' } = {}) =>
  ({
    total: 1,
    scenes: [
      {
        entityId: id,
        deployer: '0xother',
        createdAt: new Date(at).toISOString(),
        entity: { content: [], metadata: { display: { title }, scene: { base } } },
      },
    ],
  }) as unknown as WorldScenes;

const NOTHING: WorldScenes = { total: 0, scenes: [] };

async function check(...projects: Project[]) {
  const statuses: Record<string, PublishStatus | null> = {};
  await checkPublishStatuses(
    projects,
    (path, status) => {
      statuses[path] = status;
    },
    new AbortController().signal,
  );
  return statuses['/plaza'];
}

describe('checkPublishStatuses', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Worlds.prototype, 'fetchWorldScenes').mockResolvedValue(live('bafy-mine'));
    vi.spyOn(Lands.prototype, 'fetchLandPublishedScenes').mockResolvedValue([]);
    vi.spyOn(Lands.prototype, 'fetchDeployers').mockResolvedValue({ 'bafy-land': '0xland' });
    vi.mocked(editor.compareWithPublished).mockResolvedValue('same');
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('when the last publish is still live', () => {
    it('should be published while the scene is the same', async () => {
      expect(await check(project([record()]))).toEqual({
        kind: 'published',
        place: WORLD,
        publishedAt: PUBLISHED,
      });
    });

    it('should be changed once the scene differs', async () => {
      vi.mocked(editor.compareWithPublished).mockResolvedValue('different');

      expect((await check(project([record()])))?.kind).toBe('changed');
    });

    it('should compare with the fingerprint kept of the publish', async () => {
      const code = { source: 'a', bundle: 'b' };

      await check(project([record({ code })]));

      expect(editor.compareWithPublished).toHaveBeenCalledWith(
        '/plaza',
        expect.objectContaining({ code, isRecorded: true, publishedAt: PUBLISHED }),
      );
    });
  });

  describe('when another publish took its place', () => {
    beforeEach(() => {
      vi.mocked(Worlds.prototype.fetchWorldScenes).mockResolvedValue(
        live('bafy-theirs', { at: NOW - HOUR, title: 'Theirs' }),
      );
    });

    it('should tell what, when and by whom, if it differs', async () => {
      vi.mocked(editor.compareWithPublished).mockResolvedValue('different');

      expect(await check(project([record()]))).toEqual({
        kind: 'replaced',
        place: WORLD,
        publishedAt: NOW - HOUR,
        title: 'Theirs',
        deployer: '0xother',
      });
    });

    it('should be published if it is the same as the scene', async () => {
      expect((await check(project([record()])))?.kind).toBe('published');
    });
  });

  describe('when the server answers with a scene older than the last publish', () => {
    beforeEach(() => {
      vi.mocked(Worlds.prototype.fetchWorldScenes).mockResolvedValue(
        live('bafy-before', { at: PUBLISHED - HOUR }),
      );
      vi.mocked(editor.compareWithPublished).mockResolvedValue('different');
    });

    it('should be unverified, since an older scene can not have replaced it', async () => {
      expect(await check(project([record()]))).toEqual({
        kind: 'unverified',
        place: WORLD,
        publishedAt: PUBLISHED,
      });
    });
  });

  describe('when nothing is live any more', () => {
    beforeEach(() => {
      vi.mocked(Worlds.prototype.fetchWorldScenes).mockResolvedValue(NOTHING);
    });

    it('should have no status', async () => {
      expect(await check(project([record()]))).toBeNull();
    });

    it('should be unverified minutes after a publish, which the server may not list yet', async () => {
      expect((await check(project([record({ publishedAt: NOW - 60_000 })])))?.kind).toBe(
        'unverified',
      );
    });
  });

  describe('when the content server can not be asked', () => {
    beforeEach(() => {
      vi.mocked(Worlds.prototype.fetchWorldScenes).mockResolvedValue(null);
      vi.mocked(Lands.prototype.fetchLandPublishedScenes).mockRejectedValue(new Error('down'));
    });

    it.each([
      ['a World', project([record()])],
      ['LAND', landProject([record({ worldName: undefined })])],
    ])('should be unverified if it was published to %s from here', async (_, scene) => {
      expect((await check(scene))?.kind).toBe('unverified');
    });

    it('should have no status without a record of a publish', async () => {
      expect(await check(project([]))).toBeNull();
    });
  });

  describe('when the scene can not be compared', () => {
    it('should be unverified', async () => {
      vi.mocked(editor.compareWithPublished).mockResolvedValue('unknown');

      expect(await check(project([record()]))).toEqual({
        kind: 'unverified',
        place: WORLD,
        publishedAt: PUBLISHED,
        isLive: true,
      });
    });
  });

  describe('when there is no record of a publish', () => {
    it('should find the scene by its name and base parcel where scene.json points', async () => {
      expect((await check(project([])))?.kind).toBe('published');
    });

    it('should not tell which side changed when they differ', async () => {
      vi.mocked(editor.compareWithPublished).mockResolvedValue('different');

      expect((await check(project([])))?.kind).toBe('different');
    });

    it.each([
      ['has another name', { title: 'Other' }],
      ['has another base parcel', { base: '3,3' }],
    ])('should ignore a scene live there that %s', async (_, other) => {
      vi.mocked(Worlds.prototype.fetchWorldScenes).mockResolvedValue(live('bafy-x', other));

      expect(await check(project([]))).toBeNull();
      expect(editor.compareWithPublished).not.toHaveBeenCalled();
    });
  });

  describe('when scenes were published to LAND', () => {
    beforeEach(() => {
      vi.mocked(Lands.prototype.fetchLandPublishedScenes).mockResolvedValue([
        {
          id: 'bafy-land',
          pointers: ['0,0', '0,1'],
          timestamp: NOW - HOUR,
          content: [],
          metadata: { display: { title: 'Theirs' }, scene: { base: '0,1' } },
        } as unknown as LandDeployment,
      ]);
    });

    it('should ask for all of them at once', async () => {
      await check(
        landProject([record({ worldName: undefined })]),
        landProject([record({ worldName: undefined, parcel: '5,5' })]),
      );

      expect(Lands.prototype.fetchLandPublishedScenes).toHaveBeenCalledTimes(1);
      expect(Worlds.prototype.fetchWorldScenes).not.toHaveBeenCalled();
    });

    it('should tell who replaced a scene', async () => {
      vi.mocked(editor.compareWithPublished).mockResolvedValue('different');

      expect(await check(landProject([record({ worldName: undefined })]))).toMatchObject({
        kind: 'replaced',
        place: '0,0',
        deployer: '0xland',
      });
    });
  });

  describe('when the check is aborted', () => {
    const scenes = Array.from({ length: 8 }, (_, index) =>
      project([record()], { path: `/scene-${index}` }),
    );

    it('should ask for no more Worlds, compare nothing and report nothing', async () => {
      const abort = new AbortController();
      const answers: (() => void)[] = [];
      vi.mocked(Worlds.prototype.fetchWorldScenes).mockImplementation(
        () => new Promise(resolve => answers.push(() => resolve(live('bafy-mine')))),
      );
      const onStatus = vi.fn();

      const checking = checkPublishStatuses(scenes, onStatus, abort.signal);
      await vi.waitFor(() => expect(answers).toHaveLength(6));
      abort.abort();
      answers.forEach(answer => answer());
      await checking;

      expect(answers).toHaveLength(6);
      expect(editor.compareWithPublished).not.toHaveBeenCalled();
      expect(onStatus).not.toHaveBeenCalled();
    });

    it('should share the limit of World requests with the next check', async () => {
      const abort = new AbortController();
      const answers: (() => void)[] = [];
      vi.mocked(Worlds.prototype.fetchWorldScenes).mockImplementation(
        () => new Promise(resolve => answers.push(() => resolve(NOTHING))),
      );

      const first = checkPublishStatuses(scenes, vi.fn(), abort.signal);
      await vi.waitFor(() => expect(answers).toHaveLength(6));
      abort.abort();
      const second = checkPublishStatuses(
        scenes.slice(0, 2),
        vi.fn(),
        new AbortController().signal,
      );
      await new Promise(resolve => setTimeout(resolve));
      expect(answers).toHaveLength(6);

      answers.splice(0).forEach(answer => answer());
      await first;
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers.forEach(answer => answer());
      await second;
    });
  });

  describe('when a scene was published to several places', () => {
    it('should check the one scene.json points to', async () => {
      await check(
        project([record(), record({ worldName: 'other.dcl.eth', publishedAt: NOW - HOUR })]),
      );

      expect(Worlds.prototype.fetchWorldScenes).toHaveBeenCalledTimes(1);
      expect(Worlds.prototype.fetchWorldScenes).toHaveBeenCalledWith(WORLD, expect.anything());
    });
  });
});
