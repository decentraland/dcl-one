import { useCallback } from 'react';
import { AiOutlineSound as AudioIcon } from 'react-icons/ai';
import { IoVideocamOutline as VideoIcon } from 'react-icons/io5';
import { GoClock as RecentIcon } from 'react-icons/go';
import { GiShirt as WearableIcon } from 'react-icons/gi';
import { SiTypescript as ScriptIcon } from 'react-icons/si';
import { cx } from '../../../lib/utils/cx';

import { AllIcon, EmotesIcon, ImagesIcon, ModelsIcon, OtherIcon } from './icons';
import { type PropTypes, Filter } from './types';

import './Filters.css';

export function Filters({ filters, active, onClick }: PropTypes) {
  const getFilter = useCallback((type: Filter) => {
    switch (type) {
      case Filter.All:
        return { title: 'All', icon: AllIcon };
      case Filter.Recents:
        return { title: 'Recents', icon: RecentIcon };
      case Filter.Models:
        return { title: 'Models', icon: ModelsIcon };
      case Filter.Emotes:
        return { title: 'Avatar Animations', icon: EmotesIcon };
      case Filter.Wearables:
        return { title: 'Wearables', icon: WearableIcon };
      case Filter.Images:
        return { title: 'Images', icon: ImagesIcon };
      case Filter.Audio:
        return { title: 'Audio', icon: AudioIcon };
      case Filter.Video:
        return { title: 'Video', icon: VideoIcon };
      case Filter.Scripts:
        return { title: 'Scripts', icon: ScriptIcon };
      default:
        return { title: 'Other', icon: OtherIcon };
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
