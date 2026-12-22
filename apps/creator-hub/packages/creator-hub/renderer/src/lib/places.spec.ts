import { describe, expect, it } from 'vitest';

import { RoleType } from './land';
import { WorldRoleType, type WorldScene } from './worlds';

import {
  canUnpublish,
  emptyHoldings,
  holdingPath,
  liveCounts,
  parsePlaceKey,
  placeKey,
  placePath,
  scenePlaceHref,
  withPlaceIds,
  worldPlaces,
  type CataloguePlace,
  type Place,
} from './places';

const place = (key: string): Place => ({ key, placeId: null }) as Place;

const CATALOGUE: CataloguePlace[] = [
  {
    id: 'uuid-world',
    world: true,
    world_name: 'plaza.dcl.eth',
    base_position: '0,0',
    user_count: 4,
  },
  { id: 'uuid-land', world: false, world_name: null, base_position: '-10,20', user_count: 0 },
  { id: 'uuid-broken', world: false, world_name: null, base_position: 'nowhere' },
];

describe('placeKey', () => {
  it('should key a world scene by world and base parcel, and a Genesis City scene by parcel', () => {
    expect(placeKey({ world: 'plaza.dcl.eth', x: 0, y: 0 })).toBe('world:plaza.dcl.eth@0,0');
    expect(placeKey({ x: -10, y: 20 })).toBe('land:-10,20');
  });

  it('should read back what it wrote', () => {
    expect(parsePlaceKey('world:plaza.dcl.eth@3,-4')).toEqual({
      world: 'plaza.dcl.eth',
      x: 3,
      y: -4,
    });
    expect(parsePlaceKey('land:-10,20')).toEqual({ x: -10, y: 20 });
    expect(parsePlaceKey('estate:1')).toBeNull();
  });
});

describe('placePath', () => {
  it('should route by the place id when the catalogue lists the place', () => {
    expect(placePath({ key: 'land:1,1', placeId: 'uuid-land' }, 'bans')).toBe(
      '/places/uuid-land/bans',
    );
  });

  it('should route by the key, escaped, when it does not', () => {
    expect(placePath({ key: 'world:plaza.dcl.eth@0,0', placeId: null })).toBe(
      '/places/world%3Aplaza.dcl.eth%400%2C0',
    );
  });
});

describe('scenePlaceHref', () => {
  it('should link a deployed scene to its Place page from its base parcel and world', () => {
    expect(scenePlaceHref('0,0', 'plaza.dcl.eth')).toBe('/places/world%3Aplaza.dcl.eth%400%2C0');
    expect(scenePlaceHref('-10,20')).toBe('/places/land%3A-10%2C20');
  });
});

describe('withPlaceIds', () => {
  it("should attach the catalogue's id to the matching world and Genesis City scenes", () => {
    const places = withPlaceIds(
      [place('world:plaza.dcl.eth@0,0'), place('land:-10,20'), place('land:5,5')],
      CATALOGUE,
    );

    expect(places.map(p => p.placeId)).toEqual(['uuid-world', 'uuid-land', null]);
  });
});

describe('liveCounts', () => {
  it('should count people by place key, skipping rows without a count or a parcel', () => {
    expect(liveCounts(CATALOGUE)).toEqual({ 'world:plaza.dcl.eth@0,0': 4, 'land:-10,20': 0 });
  });
});

describe('emptyHoldings', () => {
  const placed = [
    { ...place('world:plaza.dcl.eth@0,0'), world: 'plaza.dcl.eth', landId: null },
    // One scene over two LANDs held separately: it records only the first as its own.
    { ...place('land:1,1'), world: null, landId: '1,1', parcels: ['1,1', '3,3'] },
  ] as Place[];
  const land = (id: string, extra: object = {}) =>
    ({ id, name: '', role: RoleType.OWNER, x: 1, y: 1, ...extra }) as never;

  it('should count a LAND as in use when a scene covers any of its parcels', () => {
    const holdings = emptyHoldings([], [land('3,3', { x: 3, y: 3 })], placed, '0xMe');
    expect(holdings).toEqual([]);
  });

  it('should list the Worlds and LAND no place is on, and tell owned NAMEs from the others', () => {
    const holdings = emptyHoldings(
      [
        { subdomain: 'plaza.dcl.eth', nftOwnerAddress: '0xME' },
        { subdomain: 'quiet.dcl.eth', nftOwnerAddress: '0xme' },
        { subdomain: 'friend.dcl.eth', nftOwnerAddress: '0xother' },
        { subdomain: 'quiet.dcl.eth', nftOwnerAddress: '0xme' },
      ],
      [
        land('1,1'),
        land('2,2', { x: 2, y: 2 }),
        land('3,3', { x: 3, y: 3 }),
        land('estate-9', {
          name: 'Farm',
          role: RoleType.OPERATOR,
          x: undefined,
          y: undefined,
          parcels: [{ x: 9, y: 9, id: '9,9', updateOperator: null }],
        }),
      ],
      placed,
      '0xMe',
    );
    expect(holdings.map(({ key, name, role, path }) => [key, name, role, path])).toEqual([
      ['world:quiet.dcl.eth', 'quiet.dcl.eth', 'owner', '/places/world/quiet.dcl.eth'],
      ['world:friend.dcl.eth', 'friend.dcl.eth', 'collaborator', '/places/world/friend.dcl.eth'],
      ['land:2,2', '2,2', 'owner', '/places/land/2%2C2'],
      ['land:estate-9', 'Farm', 'land_manager', '/places/land/estate-9'],
    ]);
  });
});

describe('holdingPath', () => {
  it("should open a place's World page, or the page of the LAND it records", () => {
    expect(holdingPath({ ...place('world:a.dcl.eth@0,0'), world: 'a.dcl.eth', landId: null })).toBe(
      '/places/world/a.dcl.eth',
    );
    expect(holdingPath({ ...place('land:1,1'), world: null, landId: '1,1' })).toBe(
      '/places/land/1%2C1',
    );
    expect(holdingPath({ ...place('land:1,1'), world: null, landId: null })).toBeNull();
  });

  it('should give a streamer no World page', () => {
    expect(
      holdingPath({ ...place('world:a.dcl.eth@0,0'), world: 'a.dcl.eth', role: 'streamer' }),
    ).toBeNull();
  });
});

describe('LAND roles', () => {
  const land = (role: RoleType) => ({ id: `${role},0`, name: '', role, x: role, y: 0 }) as never;

  it('should tell a lessor and a tenant from an owner and a manager', () => {
    const roles = emptyHoldings(
      [],
      [RoleType.OWNER, RoleType.LESSOR, RoleType.TENANT, RoleType.OPERATOR, RoleType.MANAGER].map(
        land,
      ),
      [],
      '0xMe',
    ).map(holding => holding.role);
    expect(roles).toEqual(['owner', 'lessor', 'tenant', 'land_manager', 'land_manager']);
  });
});

describe('canUnpublish', () => {
  it('should let only those who may publish there take a scene down, no World collaborator', () => {
    const roles = [
      'owner',
      'lessor',
      'tenant',
      'land_manager',
      'collaborator',
      'streamer',
    ] as const;
    expect(roles.filter(role => canUnpublish({ role }))).toEqual([
      'owner',
      'tenant',
      'land_manager',
    ]);
  });
});

describe('worldPlaces', () => {
  const scene = {
    entityId: 'bafkreia',
    parcels: ['0,0'],
    entity: { content: [], metadata: { scene: { base: '0,0', parcels: ['0,0'] } } },
  } as unknown as WorldScene;

  it('should mark the scenes of a World the wallet may only stream to', () => {
    const [streamed, owned] = worldPlaces(
      [
        {
          name: 'stage.dcl.eth',
          owner: undefined,
          role: WorldRoleType.COLLABORATOR,
          streamOnly: true,
          scenes: [scene],
        },
        { name: 'mine.dcl.eth', owner: '0xme', role: WorldRoleType.OWNER, scenes: [scene] },
      ],
      hash => hash,
    );
    expect([streamed.role, owned.role]).toEqual(['streamer', 'owner']);
  });
});
