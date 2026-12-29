// Chat reactions: situational ones, an emoji a player picks, shown over their avatar and, while the
// setting below is on, on screen; and the ones under a chat message.

/** The engine setting that has reactions shown on screen too. The engine lists it by this name. */
export const CHAT_REACTIONS_SETTING = 'Chat Reactions'

/** How many different emoji a chat message can hold, whoever added them. The engine keeps the same
 *  number when it reads a stored conversation (`MAX_MESSAGE_REACTIONS` in `dm_history.rs`). */
export const MAX_MESSAGE_REACTIONS = 18
