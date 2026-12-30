import { useCallback } from 'react';
import { AiOutlineSound as AudioIcon } from 'react-icons/ai';
import { IoIosImage as ImageIcon } from 'react-icons/io';
import { IoCubeOutline as ModelIcon, IoVideocamOutline as VideoIcon } from 'react-icons/io5';
import { FaFile as AssetIcon } from 'react-icons/fa';
import { GoClock as RecentIcon } from 'react-icons/go';
import { MdOutlineEmojiPeople as EmoteIcon } from 'react-icons/md';
import { GiShirt as WearableIcon } from 'react-icons/gi';
import { SiTypescript as ScriptIcon } from 'react-icons/si';
import { t } from '../../../lib/i18n';
import { cx } from '../../../lib/utils/cx';

import { type PropTypes, Filter } from './types';

import './Filters.css';

export function Filters({ filters, active, onClick }: PropTypes) {
  const getFilter = useCallback((type: Filter) => {
    switch (type) {
      case Filter.All:
        return { title: t('All Assets'), icon: AssetIcon };
      case Filter.Recents:
        return { title: t('Recents'), icon: RecentIcon };
      case Filter.Models:
        return { title: t('Models'), icon: ModelIcon };
      case Filter.Emotes:
        return { title: t('Avatar Animations'), icon: EmoteIcon };
      case Filter.Wearables:
        return { title: t('Wearables'), icon: WearableIcon };
      case Filter.Images:
        return { title: t('Images'), icon: ImageIcon };
      case Filter.Audio:
        return { title: t('Audio'), icon: AudioIcon };
      case Filter.Video:
        return { title: t('Video'), icon: VideoIcon };
      case Filter.Scripts:
        return { title: t('Scripts'), icon: ScriptIcon };
      default:
        return { title: t('Other'), icon: AssetIcon };
    }
  }, []);

  const handleClick = useCallback((type: Filter) => () => onClick(type), []);

  return (
    <div className="ProjectFilters">
      {filters.map($ => {
        const _filter = getFilter($);
        return (
          <button
            key={_filter.title}
            type="button"
            className={cx('filter', { active: $ === active })}
            onClick={handleClick($)}
            title={_filter.title}
            aria-pressed={$ === active}
          >
            {<_filter.icon />}
            <span className="label">{_filter.title}</span>
          </button>
        );
      })}
    </div>
  );
}
