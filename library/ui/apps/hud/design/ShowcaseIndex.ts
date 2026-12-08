
export interface ShowcaseEntry {
  name: string
  title: string
  components: readonly string[]
}

export const SHOWCASE_INDEX = [
  { name: 'Palette', title: 'Palette (tokens)', components: [] },
  { name: 'RarityColors', title: 'Rarity name colors', components: [] },
  { name: 'Typography', title: 'Typography (Inter)', components: [] },
  { name: 'Radii', title: 'Radii', components: [] },
  { name: 'ArmedButton', title: "ArmedButton (a confirm that spends or gives away what can't be taken back: SEND GIFT, SEND TIP, BUY ITEM)", components: ['ArmedButton'] },
  { name: 'SignIn', title: 'Sign-in: SubmitField, method buttons, CodeInput, chase spinner', components: [] },
  { name: 'LogoPattern', title: 'Logo pattern (the loading and sign-in backdrop)', components: ['LogoPattern'] },
  { name: 'Dialogs', title: 'Dialogs (imperative popup layer — showDialog / showConfirm)', components: ['PopupHost'] },
  { name: 'Modal', title: 'Modal (the dialog card: ModalShell, or Modal with ModalTitle and ModalActions)', components: ['Modal', 'ModalTitle', 'ModalActions', 'ModalShell'] },
  { name: 'ControlButton', title: 'ControlButton', components: ['ControlButton'] },
  { name: 'Tabs', title: 'Tabs (pill · underline — arrows/Home/End move the selection)', components: ['Tabs'] },
  { name: 'FormControls', title: 'Form controls', components: ['TextInput', 'TextArea', 'Select'] },
  { name: 'FieldLabel', title: 'FieldLabel and CharCounter (a labelled field and its count)', components: ['TextInput'] },
  { name: 'SearchField', title: 'SearchField (dark · light · small, clearable)', components: ['SearchField'] },
  { name: 'Dropdown', title: 'Dropdown (a sort or filter list)', components: ['Dropdown'] },
  { name: 'EmoteSlot', title: 'Emote Wheel Slot (Figma 10386-4701)', components: [] },
  { name: 'HudScale', title: 'DPI · HUD scale', components: ['Select'] },
  { name: 'MenuPanel', title: "MenuPanel (a navigation button's panel)", components: ['Icon'] },
  { name: 'IconButton', title: 'IconButton (navigation bar)', components: ['IconButton'] },
  { name: 'Chip', title: 'Chip (breadcrumb filter)', components: ['Chip'] },
  { name: 'OptionMenu', title: 'OptionMenu', components: ['OptionMenu'] },
  { name: 'ContextMenu', title: 'ContextMenu (icons · submenu · switch · exclusive options)', components: ['ContextMenu'] },
  { name: 'Submenu', title: 'Submenu (a menu row that opens a list beside it: hover or press it)', components: ['Submenu'] },
  { name: 'AnchoredMenu', title: 'AnchoredMenu (a ContextMenu opened from a button, as the photo options use it)', components: ['AnchoredMenu'] },
  { name: 'KebabMenu', title: 'KebabMenu (md · sm)', components: ['KebabMenu'] },
  { name: 'HintsButton', title: 'HintsButton (opens upward) and KeyCap', components: ['HintsButton'] },
  { name: 'Rail', title: 'Rail', components: ['Rail'] },
  { name: 'HeaderButton', title: 'HeaderButton', components: ['HeaderButton'] },
  { name: 'VerifiedBadge', title: 'VerifiedBadge', components: [] },
  { name: 'Pager', title: 'Pager', components: ['Pager'] },
  { name: 'BrowsePage', title: 'Browse page (BrowseToolbar · BrowseControl · BrowsePanel · BrowseLoading)', components: ['Tabs', 'SearchField', 'Dropdown'] },
  { name: 'ColorPicker', title: 'ColorPicker (avatar colors)', components: ['ColorPicker'] },
  { name: 'NameColorPicker', title: 'ColorPicker (swatch, hue only: name colour)', components: ['ColorPicker'] },
  { name: 'Brand', title: 'Brand', components: [] },
  { name: 'Avatar', title: 'Avatar', components: ['Avatar'] },
  { name: 'WearableCard', title: 'WearableCard (backpack)', components: ['WearableCard'] },
  { name: 'WearableCardPick', title: 'WearableCard pick (gift picker)', components: ['WearableCard'] },
  { name: 'EquippedItemCard', title: 'EquippedItemCard (passport)', components: ['Icon'] },
  { name: 'Toast', title: 'Toast (plain · error · keyed progress · action + dismiss)', components: ['ToastHost'] },
  { name: 'Chat', title: 'Chat components', components: [] }
] as const satisfies readonly ShowcaseEntry[]

export type ShowcaseName = (typeof SHOWCASE_INDEX)[number]['name']

export const SHOWCASE_EXCLUSIONS: readonly { name: string; reason: string }[] = []

export const SHOWCASE_NOT_COMPONENTS: Readonly<Record<string, string>> = {
  ARM_MS: 'a number: how long ArmedButton ignores presses after it appears',
  anchoredMenuPosition: 'where AnchoredMenu opens, a function',
  closeTopPopup: 'the popup layer API, which PopupHost draws',
  dismissToast: 'the toast queue API, which ToastHost draws',
  hasOpenPopup: 'the popup layer API, which PopupHost draws',
  openPopup: 'the popup layer API, which PopupHost draws',
  preloadRarityPanels: 'fetches the rarity art ahead; it draws nothing',
  rarityOf: 'a rarity art lookup the cards use',
  rarityPanel: 'a rarity art lookup the cards use',
  rarityTile: 'a rarity art lookup the cards use',
  resetPopups: 'the popup layer API, which PopupHost draws',
  showConfirm: 'opens a dialog on the popup layer: the Dialogs section calls it',
  showDialog: 'opens a dialog on the popup layer: the Dialogs section calls it',
  showToast: 'shows a toast: the Toast section calls it',
  subscribePopups: 'the popup layer API, which PopupHost draws',
  topPopupOrder: 'the popup layer API, which PopupHost draws',
  useArmed: 'a hook: whether ArmedButton’s wait has passed, for a confirm pressed on more than its button'
}
