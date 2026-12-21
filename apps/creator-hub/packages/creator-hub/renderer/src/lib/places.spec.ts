import { describe, expect, it } from 'vitest';

import {
  liveCounts,
  parsePlaceKey,
  placeKey,
  placePath,
  scenePlaceHref,
  withPlaceIds,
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
