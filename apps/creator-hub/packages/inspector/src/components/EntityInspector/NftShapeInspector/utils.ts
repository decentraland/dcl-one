import type { PBNftShape } from '@dcl/ecs';
import { NftFrameType } from '@dcl/ecs';

import { t } from '../../../lib/i18n';
import { toColor3, toHex } from '../../ui/ColorField/utils';
import type { NftShapeInput } from './types';

export const fromNftShape = (value: PBNftShape): NftShapeInput => {
  return {
    urn: value.urn,
    color: toHex(value.color),
    style: (value.style ?? NftFrameType.NFT_NONE).toString(),
  };
};

export const toNftShape = (value: NftShapeInput): PBNftShape => {
  return {
    urn: value.urn,
    color: toColor3(value.color),
    style: Number(value.style || NftFrameType.NFT_NONE),
  };
};

export function isValidUrn(urn: string): boolean {
  const regex = new RegExp(
    /^urn:([a-z0-9][a-z0-9-]{1,31}):((?:[-a-z0-9()+,.:=@;$_!*'&~/]|%[0-9a-f]{2})+)(?:(\?\+)((?:(?!\?=)(?:[-a-z0-9()+,.:=@;$_!*'&~/?]|%[0-9a-f]{2}))*))?(?:(\?=)((?:(?!#).)*))?(?:(#)((?:[-a-z0-9()+,.:=@;$_!*'&~/?]|%[0-9a-f]{2})*))?$/i,
  );
  return !!urn.match(regex);
}

export function isValidInput(urn: string): boolean {
  if (!urn) return true;
  return isValidUrn(urn);
}

export const NETWORKS = [
  {
    value: 0,
    // untranslated: the name of a network
    label: 'ethereum',
  },
  {
    value: 1,
    // untranslated: the name of a network
    label: 'kovan',
  },
  {
    value: 2,
    // untranslated: the name of a network
    label: 'rinkeby',
  },
  {
    value: 3,
    // untranslated: the name of a network
    label: 'goerli',
  },
  {
    value: 4,
    // untranslated: the name of a network
    label: 'sepolia',
  },
  {
    value: 5,
    // untranslated: the name of a network
    label: 'matic',
  },
  {
    value: 6,
    // untranslated: the name of a network
    label: 'mumbai',
  },
];

export const NFT_STYLES = [
  {
    value: 0,
    label: t('Classic'),
  },
  {
    value: 1,
    label: t('Baroque Ornament'),
  },
  {
    value: 2,
    label: t('Diamond Ornament'),
  },
  {
    value: 3,
    label: t('Minimal Wide'),
  },
  {
    value: 4,
    label: t('Minimal Grey'),
  },
  {
    value: 5,
    label: t('Blocky'),
  },
  {
    value: 6,
    label: t('Gold Edges'),
  },
  {
    value: 7,
    label: t('Gold Carved'),
  },
  {
    value: 8,
    label: t('Gold Wide'),
  },
  {
    value: 9,
    label: t('Gold Rounded'),
  },
  {
    value: 10,
    label: t('Metal Medium'),
  },
  {
    value: 11,
    label: t('Metal Wide'),
  },
  {
    value: 12,
    label: t('Metal Slim'),
  },
  {
    value: 13,
    label: t('Metal Rounded'),
  },
  {
    value: 14,
    label: t('Pins'),
  },
  {
    value: 15,
    label: t('Minimal Black'),
  },
  {
    value: 16,
    label: t('Minimal White'),
  },
  {
    value: 17,
    label: t('Tape'),
  },
  {
    value: 18,
    label: t('Wood Slim'),
  },
  {
    value: 19,
    label: t('Wood Wide'),
  },
  {
    value: 20,
    label: t('Wood Twigs'),
  },
  {
    value: 21,
    label: t('Canvas'),
  },
  {
    value: 22,
    label: t('None'),
  },
];

export type UrnTokens = {
  network?: number;
  contract?: string;
  token?: string;
};

export const DEFAULT_NETWORK = NETWORKS[0];

export function getUrn({ network, contract, token }: UrnTokens): string {
  const _network = NETWORKS.find($ => $.value === network)?.label || DEFAULT_NETWORK.label;
  return `urn:decentraland:${_network}:erc721:${contract}:${token}`;
}

export function buildUrnTokens(urn?: string): UrnTokens {
  if (!urn) return { network: DEFAULT_NETWORK.value, contract: '', token: '' };
  const [_, _2, network, _3, contract, ...rest] = urn.split(':');
  return {
    network: NETWORKS.find($ => $.label === network)?.value || DEFAULT_NETWORK.value,
    contract: contract?.toLowerCase() ?? '',
    token: rest.join(':'),
  };
}
