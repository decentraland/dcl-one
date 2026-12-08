import { analytics, Event } from '../../../lib/logic/analytics';

/** An add counts only when the creator picks the new row's first type; retyping an existing action is not an add. */
export function trackActionTypeSelected(
  previousType: string,
  actionType: string,
  itemPath?: string,
) {
  if (previousType) return;
  analytics.track(Event.ADD_SMART_ITEM_ACTION, { actionType, itemPath });
}
