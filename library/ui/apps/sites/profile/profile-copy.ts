import { useContext } from 'react'
import type { PlaceDetailPanelLabels } from '../../../components/PlaceDetailPanel/PlaceDetailPanel'
import type { FriendCTALabels } from '../../../components/FriendCTA/FriendCTA'
import type { CopyAddressLabels } from '../CopyAddress'
import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'

/** A count as a community card shows it: 1343 is "1.3K" in English. */
function compactCount(locale: string, count: number) {
  return new Intl.NumberFormat(locale, { notation: 'compact', compactDisplay: 'short' }).format(
    count
  )
}

export type ProfileTabCopy = {
  overview: string
  creations: string
  assets: string
  communities: string
  myCommunities: string
  places: string
  myPlaces: string
  photos: string
  referralRewards: string
}

export type ProfileCopy = {
  placeDetail: {
    close: string
    jumpIn: string
    copied: string
    createdBy: string
    scene: string
    rate: string
    like: string
    dislike: string
    favorite: string
    loading: string
    share: (title: string) => string
    shareOnX: string
    copyLink: string
    panel: PlaceDetailPanelLabels
  }
  /** The BCP 47 tag dates are formatted with. */
  dateLocale: string
  tabs: ProfileTabCopy
  sectionsLabel: string
  menuLabel: string
  backToMenu: (section: string) => string
  manageWorld: string
  getUniqueName: string
  logout: string
  unlockedOn: (date: string) => string
  noEquippedItems: string
  equippedUnavailable: string
  loadingEquipped: string
  equippedCount: (count: number) => string
  tryAgain: string
  privatePhotosFailed: string
  view: string
  transfer: string
  viewItem: (name: string) => string
  transferItemLabel: (name: string) => string
  moreActions: string
  shareProfile: string
  profileLinkCopied: string
  linkCopyFailed: string
  addressLabels: CopyAddressLabels
  verified: string
  avatarAlt: (name: string) => string
  equippedItems: string
  emptyBioOwn: string
  emptyBioMember: string
  editProfile: string
  edit: string
  about: string
  links: string
  badges: string
  loadingBadges: string
  badgeCount: (count: number) => string
  noBadges: string
  badgesUnavailable: string
  /** The About list's field names, by the field's key; a key not listed keeps the caller's label. */
  infoLabels: Record<string, string>
  communitiesUnavailable: string
  loadingCommunities: string
  noCommunitiesTitle: string
  memberNoCommunities: string
  communitiesEmptySubtitle: string
  exploreCommunities: string
  communityCount: (shown: number, total: number) => string
  joined: string
  public: string
  private: string
  joinedCommunity: (name: string) => string
  viewCommunity: (name: string) => string
  communityLinkCopied: string
  communityLinkCopyFailed: string
  copyCommunityLink: (name: string) => string
  /** A community card's member count, "1.3K Members". */
  communityMembers: (count: number) => string
  /** The badge of a community the member owns or moderates; a plain member's card has none. */
  communityRole: Record<'owner' | 'moderator', string>
  placesEmptyTitle: string
  placesEmptyWithName: string
  placesEmptyWithoutName: string
  getName: string
  placeBy: string
  placeJump: string
  placesShown: string
  favourites: string
  loadingPlaces: string
  referrals: ReferralsCopy
  friends: FriendsCopy
  collectibles: CollectiblesCopy
  photoViewer: PhotoViewerCopy
  screens: ScreensCopy
  photos: PhotosCopy
}

/** The Sites tabs' own text: filters, counts, list states and the route's error screen. */
export type ScreensCopy = {
  photosAll: string
  all: string
  wearables: string
  emotes: string
  names: string
  lands: string
  estates: string
  assetsShown: string
  assetCount: (count: number) => string
  assetsNoun: string
  assetsUnavailable: string
  assetsUnreadable: string
  noNamesTitle: string
  noNamesSubtitle: string
  noAssetsTitle: string
  noAssetsSubtitle: string
  goToShop: string
  creationsShown: string
  creationCount: (shown: number, total: number) => string
  creationsNoun: string
  creationsUnavailable: string
  creationsUnreadable: string
  viewAll: string
  ownCreationsEmpty: string
  memberCreationsEmpty: string
  /** A list's loading, re-reading and failed-retry lines, with the list's own noun. */
  loadingList: (noun: string) => string
  readingAgain: (noun: string) => string
  retryFailed: (unreadable: string) => string
  photosShown: string
  photosPublic: string
  photosPrivate: string
  privateMark: string
  photoCount: (shown: number, total: number) => string
  photosNoun: string
  photosUnavailable: string
  loadingPhotos: string
  noPhotosTitle: string
  noPhotosSubtitle: string
  memberNoPhotos: string
  noPhotoMatch: string
  noLoadedPhotos: string
  photoPosition: (label: string, index: number, total: number) => string
  placeCount: (shown: number, total: number) => string
  favouritesSignIn: string
  signIn: string
  favouritesUnavailable: string
  placesUnavailable: string
  nothingSavedTitle: string
  nothingSavedSubtitle: string
  explorePlaces: string
  memberNoPlaces: string
  backToProfile: string
  /** The scene picker's name for a World's entry scene; read by Places' scene hook (#5031). */
  worldEntry: string
  notFoundTitle: string
  notFoundBody: (address: string) => string
  unavailableTitle: string
  unavailableBody: string
}

/** A photo's label and its viewer's actions; the Reels pages use the English defaults. */
export type PhotosCopy = {
  dateLocale: string
  photoAt: (place: string, date: string) => string
  shareText: string
  linkCopied: string
  copyFallback: string
  downloadStarted: string
  downloadFailed: string
}

export type PhotoViewerCopy = {
  shareToX: string
  copyLink: string
  download: string
  information: string
  photoUnavailable: string
  previous: string
  next: string
  /** The details panel's headings; the design sets them in lower case. */
  informationTitle: string
  place: string
  people: string
  guest: string
  /** "Photo taken by {name}", split around the name's link. */
  takenByBefore: string
  takenByAfter: string
  collectibleWearables: string
  jumpLabel: string
  jumpIn: (place: string) => string
  close: string
}

export type CollectiblesCopy = {
  /** `noun` is the list's own, in the same language: "items", "photos". */
  loadingMore: (noun: string) => string
  moreFailed: (noun: string) => string
  loadMore: string
  unisex: string
  forMale: string
  forFemale: string
  smartWearable: string
  creditsUnavailable: string
  notForSale: string
  buy: string
  buyItem: (name: string) => string
  viewInShop: string
  viewInShopItem: (name: string) => string
  /** Wearable slot names by the catalogue's key; a slot not listed keeps its derived English name. */
  categories: Record<string, string>
}

export type FriendsCopy = {
  dialogTitle: (mutual: boolean, total: number) => string
  back: (mutual: boolean) => string
  clearSearch: string
  search: string
  loading: (mutual: boolean) => string
  unavailable: (mutual: boolean) => string
  none: (mutual: boolean) => string
  noMatchLoaded: string
  noMatch: string
  matches: (count: number) => string
  viewProfile: string
  loadingMore: string
  moreFailed: string
  loadMore: string
  /** A friend's profile opened inside the Friends dialog. */
  loadingProfile: string
  profileFailed: string
  /** The Friends button: "3 Friends", or "3 Mutual". */
  button: (count: number, mutual: boolean) => string
  /** The Mutual button's full name, "3 Mutual friends". */
  mutualButtonName: (count: number) => string
  inviteCopied: string
  inviteCopyFailed: string
  inviteCopiedButton: string
  copyFailedButton: string
  inviteFriends: string
  friendshipUnavailable: string
  loadingFriendship: string
  acceptRequest: string
  accept: string
  rejectRequest: string
  blockUser: string
  unblockUser: string
  blockUnavailable: string
  /** The shared friendship button's states, passed to `FriendCTA`'s `labels`. */
  cta: FriendCTALabels
  /** What another member's page announces after a friendship or block write. */
  notices: {
    requestSent: string
    requestCancelled: string
    nowFriends: (name: string) => string
    requestRejected: string
    removed: (name: string) => string
    friendshipFailed: string
    blocked: (name: string) => string
    unblocked: (name: string) => string
    blockFailed: (name: string) => string
    unblockFailed: (name: string) => string
  }
}

export type ReferralsCopy = {
  rarities: Record<'epic' | 'legendary' | 'exotic' | 'mythic' | 'swag', string>
  steps: readonly [string, string, string]
  friendsJoined: (count: number) => string
  heroTitle: string
  heroSubtitle: string
  programDetails: string
  /** The terms note, split around its link. */
  termsBefore: string
  termsLink: string
  termsAfter: string
  linkCopied: string
  inviteLink: string
  copyLink: string
  share: string
  shareOnX: string
  howItWorks: string
  /** Read after a tier's number of invites, e.g. "5 invites". */
  invitesSuffix: string
  unlocked: string
  locked: string
  isNew: string
  nextReward: (remaining: number) => string
  allUnlocked: string
  journeyTitle: string
  journeyLabel: string
  signIn: string
  unavailable: string
  loading: string
  /** The post the Share on X action prefills. */
  shareText: string
}

export const profileCopy: Record<SitesLocale, ProfileCopy> = {
  en: {
    placeDetail: {
      close: 'Close',
      jumpIn: 'Jump in',
      copied: 'Copied!',
      createdBy: 'created by',
      scene: 'Scene',
      rate: 'Rate and save this place',
      like: 'Like',
      dislike: 'Dislike',
      favorite: 'Favorite',
      loading: 'Loading saved place actions',
      share: (title: string) => `Share ${title}`,
      shareOnX: 'Share on X',
      copyLink: 'Copy link',
      panel: {
        live: 'Live',
        online: (count: number) => `${count} online`,
        visits: 'Visits',
        likeRate: 'Like rate',
        details: 'Place details',
        description: 'DESCRIPTION',
        empty: 'No description.',
        categories: 'CATEGORIES',
        location: 'LOCATION',
        parcels: 'PARCELS',
        favorites: 'FAVORITES',
        updated: 'UPDATED',
        categoryNames: {
          featured: 'Featured',
          social: 'Social',
          game: 'Game',
          music: 'Music',
          art: 'Art',
          fashion: 'Fashion',
          sports: 'Sports',
          education: 'Education',
          business: 'Business',
          shop: 'Shop'
        }
      }
    },
    dateLocale: 'en-US',
    tabs: {
      overview: 'Overview',
      creations: 'Creations',
      assets: 'My Assets',
      communities: 'Communities',
      myCommunities: 'My Communities',
      places: 'Places',
      myPlaces: 'My Places',
      photos: 'Photos',
      referralRewards: 'Referral Rewards'
    },
    sectionsLabel: 'Profile sections',
    menuLabel: 'Profile menu',
    backToMenu: (section) => `${section}, back to the profile menu`,
    manageWorld: 'Manage World',
    getUniqueName: 'Get a Unique Name',
    logout: 'Logout',
    unlockedOn: (date) => `Unlocked on ${date}`,
    noEquippedItems: 'No equipped items yet.',
    equippedUnavailable: 'Equipped items are unavailable right now.',
    loadingEquipped: 'Loading equipped items',
    equippedCount: (count) => (count === 1 ? '1 equipped item' : `${count} equipped items`),
    tryAgain: 'Try again',
    privatePhotosFailed: 'Your private photos could not be loaded.',
    view: 'View',
    transfer: 'Transfer',
    viewItem: (name) => `View ${name}`,
    transferItemLabel: (name) => `Transfer ${name}`,
    moreActions: 'More actions',
    shareProfile: 'Share profile',
    profileLinkCopied: 'Profile link copied',
    linkCopyFailed: "Couldn't copy the link",
    addressLabels: {
      copy: 'Copy address',
      copied: 'Address copied!',
      failed: "Couldn't copy the address"
    },
    verified: 'Verified',
    avatarAlt: (name) => `${name}'s avatar`,
    equippedItems: 'Equipped items',
    emptyBioOwn: 'No information yet. Jump in world and complete your bio!',
    emptyBioMember: 'This member has not added a bio yet.',
    editProfile: 'Edit profile in Decentraland',
    edit: 'Edit',
    about: 'About',
    links: 'Links',
    badges: 'Badges',
    loadingBadges: 'Loading badges…',
    badgeCount: (count) => (count === 1 ? '1 badge' : `${count} badges`),
    noBadges: 'No badges yet. Jump in world and start collecting badges!',
    badgesUnavailable: 'Badges are unavailable right now.',
    infoLabels: {
      country: 'Country',
      language: 'Language',
      pronouns: 'Pronouns',
      relationship_status: 'Relationship status',
      gender: 'Gender',
      profession: 'Profession',
      real_name: 'Real name',
      favorite_hobby: 'Favorite hobby'
    },
    communitiesUnavailable: 'Communities are unavailable right now.',
    loadingCommunities: 'Loading communities',
    noCommunitiesTitle: 'No communities yet',
    memberNoCommunities: 'This member has not joined any communities yet.',
    communitiesEmptySubtitle:
      'Jump into Decentraland and join the community that better aligns with you. You can also create your own!',
    exploreCommunities: 'Explore communities',
    communityCount: (shown, total) => {
      const noun = (n: number) => (n === 1 ? '1 community' : `${n} communities`)
      return total > shown ? `Showing ${shown} of ${noun(total)}` : noun(shown)
    },
    joined: 'Joined',
    public: 'Public',
    private: 'Private',
    joinedCommunity: (name) => `Joined ${name}`,
    viewCommunity: (name) => `View ${name}`,
    communityLinkCopied: 'Community link copied.',
    communityLinkCopyFailed: "Couldn't copy the community link.",
    copyCommunityLink: (name) => `Copy link to ${name}`,
    communityMembers: (count) => `${compactCount('en-US', count)} Members`,
    communityRole: { owner: 'Owner', moderator: 'Moderator' },
    placesEmptyTitle: "Nothing here yet, but that's easy to change",
    placesEmptyWithName:
      'My Places shows the spaces you own or manage in Decentraland. You already have a NAME: publish a World on it and it will appear here.',
    placesEmptyWithoutName:
      'My Places shows the spaces you own or manage in Decentraland. The easiest way to start is with a NAME, which unlocks your own World.',
    getName: 'Get a name',
    placeBy: 'By',
    placeJump: 'Jump in',
    placesShown: 'Places shown',
    favourites: 'Favourites',
    loadingPlaces: 'Loading places',
    referrals: {
      rarities: {
        epic: 'Epic',
        legendary: 'Legendary',
        exotic: 'Exotic',
        mythic: 'Mythic',
        swag: 'IRL Swag Pack'
      },
      steps: [
        'Invite friends to hang out in-world by sharing your referral link.',
        'Your friends download Decentraland and jump in on 3 separate days.',
        'You earn exclusive rewards for helping grow our community!'
      ],
      friendsJoined: (count) => (count === 1 ? '1 Friend Joined' : `${count} Friends Joined`),
      heroTitle: 'Decentraland is Better With Friends',
      heroSubtitle: 'Invite yours and get rewards!',
      programDetails: 'Referral program details',
      termsBefore:
        'Invitees must be new to Decentraland and must jump in-world on 3 separate days to count toward reward goals. See ',
      termsLink: 'Terms & Conditions',
      termsAfter: '.',
      linkCopied: 'Link copied successfully',
      inviteLink: 'Your invite link',
      copyLink: 'Copy link',
      share: 'Share',
      shareOnX: 'Share on X',
      howItWorks: 'How it works',
      invitesSuffix: ' invites',
      unlocked: 'Unlocked',
      locked: 'Locked',
      isNew: 'New',
      nextReward: (remaining) =>
        `${remaining} more ${remaining === 1 ? 'friend' : 'friends'} for your next reward`,
      allUnlocked: 'Every reward unlocked',
      journeyTitle: 'Your Reward Journey',
      journeyLabel: 'Reward journey',
      signIn: 'Sign in to invite friends and unlock rewards.',
      unavailable: 'Referral rewards are unavailable right now.',
      loading: 'Loading referral rewards',
      shareText:
        'Wanna hang out in Decentraland? Use my referral link to make your account and download Decentraland so we can explore together! #DCL #Decentraland'
    },
    friends: {
      dialogTitle: (mutual, total) => `${mutual ? 'Mutual friends' : 'Friends'} (${total})`,
      back: (mutual) => (mutual ? 'Back to mutual friends' : 'Back to friends'),
      clearSearch: 'Clear search',
      search: 'Search friends',
      loading: (mutual) => (mutual ? 'Loading mutual friends' : 'Loading friends'),
      unavailable: (mutual) =>
        mutual ? 'Mutual friends are unavailable right now.' : 'Friends are unavailable right now.',
      none: (mutual) =>
        mutual ? 'You have no mutual friends.' : "You don't have any friends yet.",
      noMatchLoaded: 'No matches in the loaded friends.',
      noMatch: 'No friends match your search.',
      matches: (count) =>
        `${count} ${count === 1 ? 'friend matches' : 'friends match'} your search.`,
      viewProfile: 'View profile',
      loadingMore: 'Loading more friends',
      moreFailed: 'More friends could not be loaded.',
      loadMore: 'Load more',
      loadingProfile: 'Loading profile',
      profileFailed: 'This profile could not be loaded.',
      button: (count, mutual) =>
        mutual ? `${count} Mutual` : `${count} ${count === 1 ? 'Friend' : 'Friends'}`,
      mutualButtonName: (count) => `${count} Mutual ${count === 1 ? 'friend' : 'friends'}`,
      inviteCopied: 'Invite link copied.',
      inviteCopyFailed: "Couldn't copy the invite link.",
      inviteCopiedButton: 'Invite Copied',
      copyFailedButton: 'Copy failed',
      inviteFriends: 'Invite Friends',
      friendshipUnavailable: 'Friendship unavailable',
      loadingFriendship: 'Loading friendship',
      acceptRequest: 'Accept friend request',
      accept: 'Accept',
      rejectRequest: 'Reject friend request',
      blockUser: 'Block user',
      unblockUser: 'Unblock user',
      blockUnavailable: 'Block unavailable',
      cta: {
        add: 'Add friend',
        sent: 'Request sent',
        cancel: 'Cancel request',
        friend: 'Friend',
        unfriend: 'Unfriend',
        reject: 'Reject',
        blocked: 'Blocked',
        unblock: 'Unblock'
      },
      notices: {
        requestSent: 'Friend request sent.',
        requestCancelled: 'Friend request cancelled.',
        nowFriends: (name) => `You and ${name} are now friends.`,
        requestRejected: 'Friend request rejected.',
        removed: (name) => `${name} is no longer your friend.`,
        friendshipFailed: 'The friendship could not be updated. Try again.',
        blocked: (name) => `${name} has been blocked.`,
        unblocked: (name) => `${name} has been unblocked.`,
        blockFailed: (name) => `${name} could not be blocked. Try again.`,
        unblockFailed: (name) => `${name} could not be unblocked. Try again.`
      }
    },
    collectibles: {
      loadingMore: (noun) => `Loading more ${noun}`,
      moreFailed: (noun) => `More ${noun} could not be loaded.`,
      loadMore: 'Load more',
      unisex: 'Unisex',
      forMale: 'For male',
      forFemale: 'For female',
      smartWearable: 'Smart wearable',
      creditsUnavailable: 'Credits price unavailable',
      notForSale: 'Not for sale',
      buy: 'Buy',
      buyItem: (name) => `Buy ${name}`,
      viewInShop: 'View in Shop',
      viewInShopItem: (name) => `View in Shop: ${name}`,
      categories: {
        body_shape: 'Body Shape',
        earring: 'Earring',
        eyebrows: 'Eyebrows',
        eyes: 'Eyes',
        eyewear: 'Eyewear',
        facial_hair: 'Facial Hair',
        feet: 'Feet',
        hair: 'Hair',
        hands_wear: 'Hands Wear',
        hat: 'Hat',
        helmet: 'Helmet',
        lower_body: 'Lower Body',
        mask: 'Mask',
        mouth: 'Mouth',
        skin: 'Skin',
        tiara: 'Tiara',
        top_head: 'Top Head',
        upper_body: 'Upper Body'
      }
    },
    photoViewer: {
      shareToX: 'Share to X',
      copyLink: 'Copy link',
      download: 'Download photo',
      information: 'Information',
      photoUnavailable: 'Photo could not be loaded.',
      previous: 'Previous photo',
      next: 'Next photo',
      informationTitle: 'information',
      place: 'place',
      people: 'people',
      guest: 'guest',
      takenByBefore: 'Photo taken by ',
      takenByAfter: '',
      collectibleWearables: 'Collectible wearables',
      jumpLabel: 'Jump in',
      jumpIn: (place) => `Jump in to ${place}`,
      close: 'Close'
    },
    screens: {
      photosAll: 'All',
      all: 'All',
      wearables: 'Wearables',
      emotes: 'Emotes',
      names: 'Names',
      lands: 'Lands',
      estates: 'Estates',
      assetsShown: 'Assets shown',
      assetCount: (count) => (count === 1 ? '1 asset' : `${count} assets`),
      assetsNoun: 'assets',
      assetsUnavailable: 'Assets are unavailable right now.',
      assetsUnreadable: 'These assets could not be read right now.',
      noNamesTitle: 'No NAMEs yet',
      noNamesSubtitle: 'Claim a unique NAME and make your profile yours',
      noAssetsTitle: 'No assets yet',
      noAssetsSubtitle: 'Go to the Shop and start creating your unique look',
      goToShop: 'Go to the Shop',
      creationsShown: 'Creations shown',
      creationCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 creation' : `${n} creations`)
        return total > shown ? `Showing ${shown} of ${noun(total)}` : noun(shown)
      },
      creationsNoun: 'creations',
      creationsUnavailable: 'Creations are unavailable right now.',
      creationsUnreadable: 'These creations could not be read right now.',
      viewAll: 'View all',
      ownCreationsEmpty: 'Items you create will appear here.',
      memberCreationsEmpty: 'This account has not created anything yet.',
      loadingList: (noun) => `Loading ${noun}`,
      readingAgain: (noun) => `Reading the ${noun} again.`,
      retryFailed: (unreadable) => `${unreadable} Trying again failed.`,
      photosShown: 'Photos shown',
      photosPublic: 'Public',
      photosPrivate: 'Private',
      privateMark: 'private',
      photoCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 photo' : `${n} photos`)
        return total > shown ? `Showing ${shown} of ${noun(total)}` : noun(shown)
      },
      photosNoun: 'photos',
      photosUnavailable: 'Photos are unavailable right now.',
      loadingPhotos: 'Loading photos',
      noPhotosTitle: 'No photos yet',
      noPhotosSubtitle:
        "Jump in and start collecting memories! Press 'C' to open the Camera and 'Space bar' to snap a photo.",
      memberNoPhotos: 'This member has not taken any photos yet.',
      noPhotoMatch: 'No photos match this filter.',
      noLoadedPhotos: 'None of the photos loaded so far can be shown.',
      photoPosition: (label, index, total) => `${label}, ${index} of ${total}`,
      placeCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 place' : `${n} places`)
        return total > shown ? `Showing ${shown} of ${noun(total)}` : noun(shown)
      },
      favouritesSignIn: 'Sign in to see your favourites.',
      signIn: 'Sign in',
      favouritesUnavailable: 'Your favourites are unavailable right now.',
      placesUnavailable: 'Places are unavailable right now.',
      nothingSavedTitle: 'Nothing saved yet',
      nothingSavedSubtitle:
        "Add favorite Places by tapping the heart on a place card or the map in Decentraland. You'll find them all here.",
      explorePlaces: 'Explore places',
      memberNoPlaces: 'This member has not registered any places yet.',
      backToProfile: 'Back to Profile',
      worldEntry: 'World entry',
      notFoundTitle: 'Profile not found',
      notFoundBody: (address) => `The address "${address}" is not a valid Ethereum address.`,
      unavailableTitle: 'Profile unavailable',
      unavailableBody: "We couldn't load this profile right now. Try again in a moment."
    },
    photos: {
      dateLocale: 'en-US',
      photoAt: (place, date) => (date ? `Photo at ${place}, ${date}` : `Photo at ${place}`),
      shareText: 'Happening right now in @decentraland.\n\nCome hang out 👋',
      linkCopied: 'Link copied!',
      copyFallback: 'Could not copy automatically. Copy this link instead.',
      downloadStarted: 'Download started.',
      downloadFailed: 'Could not download this photo. Try again.'
    }
  },
  es: {
    placeDetail: {
      close: 'Cerrar',
      jumpIn: 'Entrar',
      copied: '¡Copiado!',
      createdBy: 'creado por',
      scene: 'Escena',
      rate: 'Valorar y guardar este lugar',
      like: 'Me gusta',
      dislike: 'No me gusta',
      favorite: 'Favorito',
      loading: 'Cargando acciones del lugar guardado',
      share: (title: string) => `Compartir ${title}`,
      shareOnX: 'Compartir en X',
      copyLink: 'Copiar enlace',
      panel: {
        live: 'En vivo',
        online: (count: number) => `${count} en línea`,
        visits: 'Visitas',
        likeRate: 'Porcentaje de Me gusta',
        details: 'Detalles del lugar',
        description: 'DESCRIPCIÓN',
        empty: 'Sin descripción.',
        categories: 'CATEGORÍAS',
        location: 'UBICACIÓN',
        parcels: 'PARCELAS',
        favorites: 'FAVORITOS',
        updated: 'ACTUALIZADO',
        categoryNames: {
          featured: 'Destacado',
          social: 'Social',
          game: 'Juego',
          music: 'Música',
          art: 'Arte',
          fashion: 'Moda',
          sports: 'Deportes',
          education: 'Educación',
          business: 'Negocios',
          shop: 'Tienda'
        }
      }
    },
    dateLocale: 'es-ES',
    tabs: {
      overview: 'Resumen',
      creations: 'Creaciones',
      assets: 'Mis activos',
      communities: 'Comunidades',
      myCommunities: 'Mis comunidades',
      places: 'Lugares',
      myPlaces: 'Mis lugares',
      photos: 'Fotos',
      referralRewards: 'Recompensas por referidos'
    },
    sectionsLabel: 'Secciones del perfil',
    menuLabel: 'Menú del perfil',
    backToMenu: (section) => `${section}, volver al menú del perfil`,
    manageWorld: 'Administrar World',
    getUniqueName: 'Obtén un nombre único',
    logout: 'Cerrar sesión',
    unlockedOn: (date) => `Desbloqueada el ${date}`,
    noEquippedItems: 'Todavía no hay objetos equipados.',
    equippedUnavailable: 'Los objetos equipados no están disponibles en este momento.',
    loadingEquipped: 'Cargando objetos equipados',
    equippedCount: (count) => (count === 1 ? '1 objeto equipado' : `${count} objetos equipados`),
    tryAgain: 'Reintentar',
    privatePhotosFailed: 'No se pudieron cargar tus fotos privadas.',
    view: 'Ver',
    transfer: 'Transferir',
    viewItem: (name) => `Ver ${name}`,
    transferItemLabel: (name) => `Transferir ${name}`,
    moreActions: 'Más acciones',
    shareProfile: 'Compartir perfil',
    profileLinkCopied: 'Enlace del perfil copiado',
    linkCopyFailed: 'No se pudo copiar el enlace',
    addressLabels: {
      copy: 'Copiar dirección',
      copied: '¡Dirección copiada!',
      failed: 'No se pudo copiar la dirección'
    },
    verified: 'Verificado',
    avatarAlt: (name) => `Avatar de ${name}`,
    equippedItems: 'Objetos equipados',
    emptyBioOwn: 'Todavía no hay información. ¡Entra al mundo y completa tu biografía!',
    emptyBioMember: 'Este miembro todavía no agregó una biografía.',
    editProfile: 'Editar perfil en Decentraland',
    edit: 'Editar',
    about: 'Acerca de',
    links: 'Enlaces',
    badges: 'Insignias',
    loadingBadges: 'Cargando insignias…',
    badgeCount: (count) => (count === 1 ? '1 insignia' : `${count} insignias`),
    noBadges: 'Todavía no hay insignias. ¡Entra al mundo y empieza a coleccionarlas!',
    badgesUnavailable: 'Las insignias no están disponibles en este momento.',
    infoLabels: {
      country: 'País',
      language: 'Idioma',
      pronouns: 'Pronombres',
      relationship_status: 'Estado civil',
      gender: 'Género',
      profession: 'Profesión',
      real_name: 'Nombre real',
      favorite_hobby: 'Pasatiempo favorito'
    },
    communitiesUnavailable: 'Las comunidades no están disponibles en este momento.',
    loadingCommunities: 'Cargando comunidades',
    noCommunitiesTitle: 'Todavía no hay comunidades',
    memberNoCommunities: 'Este miembro todavía no se unió a ninguna comunidad.',
    communitiesEmptySubtitle:
      'Entra a Decentraland y únete a la comunidad que más se parezca a ti. ¡También puedes crear la tuya!',
    exploreCommunities: 'Explorar comunidades',
    communityCount: (shown, total) => {
      const noun = (n: number) => (n === 1 ? '1 comunidad' : `${n} comunidades`)
      return total > shown ? `Mostrando ${shown} de ${noun(total)}` : noun(shown)
    },
    joined: 'Te uniste',
    public: 'Pública',
    private: 'Privada',
    joinedCommunity: (name) => `Te uniste a ${name}`,
    viewCommunity: (name) => `Ver ${name}`,
    communityLinkCopied: 'Enlace de la comunidad copiado.',
    communityLinkCopyFailed: 'No se pudo copiar el enlace de la comunidad.',
    copyCommunityLink: (name) => `Copiar el enlace de ${name}`,
    communityMembers: (count) =>
      `${compactCount('es-ES', count)} ${count === 1 ? 'miembro' : 'miembros'}`,
    communityRole: { owner: 'Propietario', moderator: 'Moderador' },
    placesEmptyTitle: 'Todavía no hay nada, pero es fácil cambiarlo',
    placesEmptyWithName:
      'Mis lugares muestra los espacios que tienes o administras en Decentraland. Ya tienes un NAME: publica un World en él y aparecerá aquí.',
    placesEmptyWithoutName:
      'Mis lugares muestra los espacios que tienes o administras en Decentraland. La forma más fácil de empezar es con un NAME, que desbloquea tu propio World.',
    getName: 'Obtén un nombre',
    placeBy: 'Por',
    placeJump: 'Entrar',
    placesShown: 'Lugares mostrados',
    favourites: 'Favoritos',
    loadingPlaces: 'Cargando lugares',
    referrals: {
      rarities: {
        epic: 'Épico',
        legendary: 'Legendario',
        exotic: 'Exótico',
        mythic: 'Mítico',
        swag: 'Pack de merch físico'
      },
      steps: [
        'Invita a tus amigos a pasar el rato en el mundo compartiendo tu enlace de referido.',
        'Tus amigos descargan Decentraland y entran en 3 días distintos.',
        '¡Ganas recompensas exclusivas por ayudar a hacer crecer nuestra comunidad!'
      ],
      friendsJoined: (count) => (count === 1 ? '1 amigo se unió' : `${count} amigos se unieron`),
      heroTitle: 'Decentraland es mejor con amigos',
      heroSubtitle: '¡Invita a los tuyos y gana recompensas!',
      programDetails: 'Detalles del programa de referidos',
      termsBefore:
        'Los invitados deben ser nuevos en Decentraland y entrar al mundo en 3 días distintos para contar para las metas de recompensas. Consulta los ',
      termsLink: 'Términos y condiciones',
      termsAfter: '.',
      linkCopied: 'Enlace copiado',
      inviteLink: 'Tu enlace de invitación',
      copyLink: 'Copiar enlace',
      share: 'Compartir',
      shareOnX: 'Compartir en X',
      howItWorks: 'Cómo funciona',
      invitesSuffix: ' invitaciones',
      unlocked: 'Desbloqueada',
      locked: 'Bloqueada',
      isNew: 'Nueva',
      nextReward: (remaining) =>
        remaining === 1
          ? 'Falta 1 amigo para tu próxima recompensa'
          : `Faltan ${remaining} amigos para tu próxima recompensa`,
      allUnlocked: 'Todas las recompensas desbloqueadas',
      journeyTitle: 'Tu camino de recompensas',
      journeyLabel: 'Camino de recompensas',
      signIn: 'Inicia sesión para invitar amigos y desbloquear recompensas.',
      unavailable: 'Las recompensas por referidos no están disponibles en este momento.',
      loading: 'Cargando recompensas por referidos',
      shareText:
        '¿Quieres pasar el rato en Decentraland? Usa mi enlace de referido para crear tu cuenta y descargar Decentraland, ¡así exploramos juntos! #DCL #Decentraland'
    },
    friends: {
      dialogTitle: (mutual, total) => `${mutual ? 'Amigos en común' : 'Amigos'} (${total})`,
      back: (mutual) => (mutual ? 'Volver a amigos en común' : 'Volver a amigos'),
      clearSearch: 'Borrar búsqueda',
      search: 'Buscar amigos',
      loading: (mutual) => (mutual ? 'Cargando amigos en común' : 'Cargando amigos'),
      unavailable: (mutual) =>
        mutual
          ? 'Los amigos en común no están disponibles en este momento.'
          : 'Los amigos no están disponibles en este momento.',
      none: (mutual) => (mutual ? 'No tienes amigos en común.' : 'Todavía no tienes amigos.'),
      noMatchLoaded: 'No hay coincidencias entre los amigos cargados.',
      noMatch: 'Ningún amigo coincide con tu búsqueda.',
      matches: (count) =>
        count === 1
          ? '1 amigo coincide con tu búsqueda.'
          : `${count} amigos coinciden con tu búsqueda.`,
      viewProfile: 'Ver perfil',
      loadingMore: 'Cargando más amigos',
      moreFailed: 'No se pudieron cargar más amigos.',
      loadMore: 'Cargar más',
      loadingProfile: 'Cargando perfil',
      profileFailed: 'No se pudo cargar este perfil.',
      button: (count, mutual) =>
        mutual ? `${count} en común` : `${count} ${count === 1 ? 'amigo' : 'amigos'}`,
      mutualButtonName: (count) => `${count} ${count === 1 ? 'amigo' : 'amigos'} en común`,
      inviteCopied: 'Enlace de invitación copiado.',
      inviteCopyFailed: 'No se pudo copiar el enlace de invitación.',
      inviteCopiedButton: 'Invitación copiada',
      copyFailedButton: 'No se pudo copiar',
      inviteFriends: 'Invitar amigos',
      friendshipUnavailable: 'Amistad no disponible',
      loadingFriendship: 'Cargando amistad',
      acceptRequest: 'Aceptar solicitud de amistad',
      accept: 'Aceptar',
      rejectRequest: 'Rechazar solicitud de amistad',
      blockUser: 'Bloquear usuario',
      unblockUser: 'Desbloquear usuario',
      blockUnavailable: 'Bloqueo no disponible',
      cta: {
        add: 'Agregar amigo',
        sent: 'Solicitud enviada',
        cancel: 'Cancelar solicitud',
        friend: 'Amigo',
        unfriend: 'Eliminar amigo',
        reject: 'Rechazar',
        blocked: 'Bloqueado',
        unblock: 'Desbloquear'
      },
      notices: {
        requestSent: 'Solicitud de amistad enviada.',
        requestCancelled: 'Solicitud de amistad cancelada.',
        nowFriends: (name) => `Ahora tú y ${name} son amigos.`,
        requestRejected: 'Solicitud de amistad rechazada.',
        removed: (name) => `${name} ya no es tu amigo.`,
        friendshipFailed: 'No se pudo actualizar la amistad. Inténtalo de nuevo.',
        blocked: (name) => `Has bloqueado a ${name}.`,
        unblocked: (name) => `Has desbloqueado a ${name}.`,
        blockFailed: (name) => `No se pudo bloquear a ${name}. Inténtalo de nuevo.`,
        unblockFailed: (name) => `No se pudo desbloquear a ${name}. Inténtalo de nuevo.`
      }
    },
    collectibles: {
      loadingMore: (noun) => `Cargando más ${noun}`,
      moreFailed: (noun) => `No se pudieron cargar más ${noun}.`,
      loadMore: 'Cargar más',
      unisex: 'Unisex',
      forMale: 'Para cuerpo masculino',
      forFemale: 'Para cuerpo femenino',
      smartWearable: 'Smart wearable',
      creditsUnavailable: 'Precio en créditos no disponible',
      notForSale: 'No está a la venta',
      buy: 'Comprar',
      buyItem: (name) => `Comprar ${name}`,
      viewInShop: 'Ver en la tienda',
      viewInShopItem: (name) => `Ver en la tienda: ${name}`,
      categories: {
        body_shape: 'Forma del cuerpo',
        earring: 'Aretes',
        eyebrows: 'Cejas',
        eyes: 'Ojos',
        eyewear: 'Gafas',
        facial_hair: 'Vello facial',
        feet: 'Calzado',
        hair: 'Cabello',
        hands_wear: 'Guantes',
        hat: 'Sombrero',
        helmet: 'Casco',
        lower_body: 'Parte inferior',
        mask: 'Máscara',
        mouth: 'Boca',
        skin: 'Piel',
        tiara: 'Tiara',
        top_head: 'Cabeza',
        upper_body: 'Parte superior'
      }
    },
    photoViewer: {
      shareToX: 'Compartir en X',
      copyLink: 'Copiar enlace',
      download: 'Descargar foto',
      information: 'Información',
      photoUnavailable: 'No se pudo cargar la foto.',
      previous: 'Foto anterior',
      next: 'Foto siguiente',
      informationTitle: 'información',
      place: 'lugar',
      people: 'personas',
      guest: 'invitado',
      takenByBefore: 'Foto tomada por ',
      takenByAfter: '',
      collectibleWearables: 'Wearables coleccionables',
      jumpLabel: 'Entrar',
      jumpIn: (place) => `Entrar a ${place}`,
      close: 'Cerrar'
    },
    screens: {
      photosAll: 'Todas',
      all: 'Todos',
      wearables: 'Wearables',
      emotes: 'Emotes',
      names: 'Nombres',
      lands: 'Lands',
      estates: 'Estates',
      assetsShown: 'Activos mostrados',
      assetCount: (count) => (count === 1 ? '1 activo' : `${count} activos`),
      assetsNoun: 'activos',
      assetsUnavailable: 'Los activos no están disponibles en este momento.',
      assetsUnreadable: 'No se pudieron leer estos activos en este momento.',
      noNamesTitle: 'Todavía no hay NAMEs',
      noNamesSubtitle: 'Obtén un NAME único y haz tuyo tu perfil',
      noAssetsTitle: 'Todavía no hay activos',
      noAssetsSubtitle: 'Ve a la tienda y empieza a crear tu look único',
      goToShop: 'Ir a la tienda',
      creationsShown: 'Creaciones mostradas',
      creationCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 creación' : `${n} creaciones`)
        return total > shown ? `Mostrando ${shown} de ${noun(total)}` : noun(shown)
      },
      creationsNoun: 'creaciones',
      creationsUnavailable: 'Las creaciones no están disponibles en este momento.',
      creationsUnreadable: 'No se pudieron leer estas creaciones en este momento.',
      viewAll: 'Ver todo',
      ownCreationsEmpty: 'Los objetos que crees aparecerán aquí.',
      memberCreationsEmpty: 'Esta cuenta todavía no creó nada.',
      loadingList: (noun) => `Cargando ${noun}`,
      readingAgain: (noun) => `Volviendo a cargar ${noun}.`,
      retryFailed: (unreadable) => `${unreadable} El reintento falló.`,
      photosShown: 'Fotos mostradas',
      photosPublic: 'Públicas',
      photosPrivate: 'Privadas',
      privateMark: 'privada',
      photoCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 foto' : `${n} fotos`)
        return total > shown ? `Mostrando ${shown} de ${noun(total)}` : noun(shown)
      },
      photosNoun: 'fotos',
      photosUnavailable: 'Las fotos no están disponibles en este momento.',
      loadingPhotos: 'Cargando fotos',
      noPhotosTitle: 'Todavía no hay fotos',
      noPhotosSubtitle:
        "¡Entra y empieza a coleccionar recuerdos! Pulsa 'C' para abrir la cámara y la barra espaciadora para sacar una foto.",
      memberNoPhotos: 'Este miembro todavía no sacó ninguna foto.',
      noPhotoMatch: 'Ninguna foto coincide con este filtro.',
      noLoadedPhotos: 'No se puede mostrar ninguna de las fotos cargadas hasta ahora.',
      photoPosition: (label, index, total) => `${label}, ${index} de ${total}`,
      placeCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 lugar' : `${n} lugares`)
        return total > shown ? `Mostrando ${shown} de ${noun(total)}` : noun(shown)
      },
      favouritesSignIn: 'Inicia sesión para ver tus favoritos.',
      signIn: 'Iniciar sesión',
      favouritesUnavailable: 'Tus favoritos no están disponibles en este momento.',
      placesUnavailable: 'Los lugares no están disponibles en este momento.',
      nothingSavedTitle: 'Todavía no guardaste nada',
      nothingSavedSubtitle:
        'Agrega lugares favoritos tocando el corazón en una tarjeta de lugar o en el mapa de Decentraland. Los encontrarás todos aquí.',
      explorePlaces: 'Explorar lugares',
      memberNoPlaces: 'Este miembro todavía no registró ningún lugar.',
      backToProfile: 'Volver al perfil',
      worldEntry: 'Entrada del World',
      notFoundTitle: 'Perfil no encontrado',
      notFoundBody: (address) =>
        `La dirección "${address}" no es una dirección de Ethereum válida.`,
      unavailableTitle: 'Perfil no disponible',
      unavailableBody:
        'No pudimos cargar este perfil en este momento. Vuelve a intentarlo en un rato.'
    },
    photos: {
      dateLocale: 'es-ES',
      photoAt: (place, date) => (date ? `Foto en ${place}, ${date}` : `Foto en ${place}`),
      shareText: 'Pasando ahora mismo en @decentraland.\n\nVen a pasar el rato 👋',
      linkCopied: '¡Enlace copiado!',
      copyFallback: 'No se pudo copiar automáticamente. Copia este enlace.',
      downloadStarted: 'Descarga iniciada.',
      downloadFailed: 'No se pudo descargar esta foto. Vuelve a intentarlo.'
    }
  },
  fr: {
    placeDetail: {
      close: 'Fermer',
      jumpIn: 'Entrer',
      copied: 'Copié !',
      createdBy: 'créé par',
      scene: 'Scène',
      rate: 'Évaluer et enregistrer ce lieu',
      like: 'J’aime',
      dislike: 'Je n’aime pas',
      favorite: 'Favori',
      loading: 'Chargement des actions du lieu enregistré',
      share: (title: string) => `Partager ${title}`,
      shareOnX: 'Partager sur X',
      copyLink: 'Copier le lien',
      panel: {
        live: 'En direct',
        online: (count: number) => `${count} en ligne`,
        visits: 'Visites',
        likeRate: 'Taux de mentions J’aime',
        details: 'Détails du lieu',
        description: 'DESCRIPTION',
        empty: 'Aucune description.',
        categories: 'CATÉGORIES',
        location: 'EMPLACEMENT',
        parcels: 'PARCELLES',
        favorites: 'FAVORIS',
        updated: 'MIS À JOUR',
        categoryNames: {
          featured: 'À la une',
          social: 'Social',
          game: 'Jeu',
          music: 'Musique',
          art: 'Art',
          fashion: 'Mode',
          sports: 'Sports',
          education: 'Éducation',
          business: 'Affaires',
          shop: 'Boutique'
        }
      }
    },
    dateLocale: 'fr-FR',
    tabs: {
      overview: 'Aperçu',
      creations: 'Créations',
      assets: 'Mes objets',
      communities: 'Communautés',
      myCommunities: 'Mes communautés',
      places: 'Lieux',
      myPlaces: 'Mes lieux',
      photos: 'Photos',
      referralRewards: 'Récompenses de parrainage'
    },
    sectionsLabel: 'Sections du profil',
    menuLabel: 'Menu du profil',
    backToMenu: (section) => `${section}, retour au menu du profil`,
    manageWorld: 'Gérer le World',
    getUniqueName: 'Obtenir un nom unique',
    logout: 'Se déconnecter',
    unlockedOn: (date) => `Débloqué le ${date}`,
    noEquippedItems: 'Aucun objet équipé pour le moment.',
    equippedUnavailable: 'Les objets équipés sont indisponibles pour le moment.',
    loadingEquipped: 'Chargement des objets équipés',
    equippedCount: (count) => (count === 1 ? '1 objet équipé' : `${count} objets équipés`),
    tryAgain: 'Réessayer',
    privatePhotosFailed: "Vos photos privées n'ont pas pu être chargées.",
    view: 'Voir',
    transfer: 'Transférer',
    viewItem: (name) => `Voir ${name}`,
    transferItemLabel: (name) => `Transférer ${name}`,
    moreActions: "Plus d'actions",
    shareProfile: 'Partager le profil',
    profileLinkCopied: 'Lien du profil copié',
    linkCopyFailed: 'Impossible de copier le lien',
    addressLabels: {
      copy: 'Copier l’adresse',
      copied: 'Adresse copiée !',
      failed: 'Impossible de copier l’adresse'
    },
    verified: 'Vérifié',
    avatarAlt: (name) => `Avatar de ${name}`,
    equippedItems: 'Objets équipés',
    emptyBioOwn: "Aucune information pour l'instant. Entrez dans le monde et complétez votre bio !",
    emptyBioMember: "Ce membre n'a pas encore ajouté de bio.",
    editProfile: 'Modifier le profil dans Decentraland',
    edit: 'Modifier',
    about: 'À propos',
    links: 'Liens',
    badges: 'Badges',
    loadingBadges: 'Chargement des badges…',
    badgeCount: (count) => (count === 1 ? '1 badge' : `${count} badges`),
    noBadges:
      'Aucun badge pour le moment. Entrez dans le monde et commencez à collectionner des badges !',
    badgesUnavailable: 'Les badges sont indisponibles pour le moment.',
    infoLabels: {
      country: 'Pays',
      language: 'Langue',
      pronouns: 'Pronoms',
      relationship_status: 'Situation amoureuse',
      gender: 'Genre',
      profession: 'Profession',
      real_name: 'Vrai nom',
      favorite_hobby: 'Loisir préféré'
    },
    communitiesUnavailable: 'Les communautés sont indisponibles pour le moment.',
    loadingCommunities: 'Chargement des communautés',
    noCommunitiesTitle: 'Aucune communauté pour le moment',
    memberNoCommunities: "Ce membre n'a encore rejoint aucune communauté.",
    communitiesEmptySubtitle:
      'Entrez dans Decentraland et rejoignez la communauté qui vous ressemble le plus. Vous pouvez aussi créer la vôtre !',
    exploreCommunities: 'Explorer les communautés',
    communityCount: (shown, total) => {
      const noun = (n: number) => (n === 1 ? '1 communauté' : `${n} communautés`)
      return total > shown ? `${shown} affichées sur ${noun(total)}` : noun(shown)
    },
    joined: 'Membre',
    public: 'Publique',
    private: 'Privée',
    joinedCommunity: (name) => `Membre de ${name}`,
    viewCommunity: (name) => `Voir ${name}`,
    communityLinkCopied: 'Lien de la communauté copié.',
    communityLinkCopyFailed: 'Impossible de copier le lien de la communauté.',
    copyCommunityLink: (name) => `Copier le lien de ${name}`,
    communityMembers: (count) =>
      `${compactCount('fr-FR', count)} ${count < 2 ? 'membre' : 'membres'}`,
    communityRole: { owner: 'Propriétaire', moderator: 'Modérateur' },
    placesEmptyTitle: "Rien pour l'instant, mais c'est facile à changer",
    placesEmptyWithName:
      'Mes lieux affiche les espaces que vous possédez ou gérez dans Decentraland. Vous avez déjà un NAME : publiez-y un World et il apparaîtra ici.',
    placesEmptyWithoutName:
      'Mes lieux affiche les espaces que vous possédez ou gérez dans Decentraland. Le plus simple pour commencer est un NAME, qui débloque votre propre World.',
    getName: 'Obtenir un nom',
    placeBy: 'Par',
    placeJump: 'Entrer',
    placesShown: 'Lieux affichés',
    favourites: 'Favoris',
    loadingPlaces: 'Chargement des lieux',
    referrals: {
      rarities: {
        epic: 'Épique',
        legendary: 'Légendaire',
        exotic: 'Exotique',
        mythic: 'Mythique',
        swag: 'Pack de goodies physique'
      },
      steps: [
        'Invitez vos amis à passer du temps dans le monde en partageant votre lien de parrainage.',
        'Vos amis téléchargent Decentraland et y entrent 3 jours différents.',
        'Vous gagnez des récompenses exclusives pour avoir aidé notre communauté à grandir !'
      ],
      friendsJoined: (count) => (count === 1 ? '1 ami a rejoint' : `${count} amis ont rejoint`),
      heroTitle: "Decentraland, c'est mieux entre amis",
      heroSubtitle: 'Invitez les vôtres et gagnez des récompenses !',
      programDetails: 'Détails du programme de parrainage',
      termsBefore:
        'Les invités doivent être nouveaux sur Decentraland et entrer dans le monde 3 jours différents pour compter dans les objectifs de récompenses. Voir les ',
      termsLink: 'Conditions générales',
      termsAfter: '.',
      linkCopied: 'Lien copié',
      inviteLink: "Votre lien d'invitation",
      copyLink: 'Copier le lien',
      share: 'Partager',
      shareOnX: 'Partager sur X',
      howItWorks: 'Comment ça marche',
      invitesSuffix: ' invitations',
      unlocked: 'Débloquée',
      locked: 'Verrouillée',
      isNew: 'Nouveau',
      nextReward: (remaining) =>
        remaining === 1
          ? 'Encore 1 ami pour votre prochaine récompense'
          : `Encore ${remaining} amis pour votre prochaine récompense`,
      allUnlocked: 'Toutes les récompenses sont débloquées',
      journeyTitle: 'Votre parcours de récompenses',
      journeyLabel: 'Parcours de récompenses',
      signIn: 'Connectez-vous pour inviter des amis et débloquer des récompenses.',
      unavailable: 'Les récompenses de parrainage sont indisponibles pour le moment.',
      loading: 'Chargement des récompenses de parrainage',
      shareText:
        'Envie de passer du temps dans Decentraland ? Utilise mon lien de parrainage pour créer ton compte et télécharger Decentraland, et on explorera ensemble ! #DCL #Decentraland'
    },
    friends: {
      dialogTitle: (mutual, total) => `${mutual ? 'Amis en commun' : 'Amis'} (${total})`,
      back: (mutual) => (mutual ? 'Retour aux amis en commun' : 'Retour aux amis'),
      clearSearch: 'Effacer la recherche',
      search: 'Rechercher des amis',
      loading: (mutual) => (mutual ? 'Chargement des amis en commun' : 'Chargement des amis'),
      unavailable: (mutual) =>
        mutual
          ? 'Les amis en commun sont indisponibles pour le moment.'
          : 'Les amis sont indisponibles pour le moment.',
      none: (mutual) =>
        mutual ? "Vous n'avez aucun ami en commun." : "Vous n'avez pas encore d'amis.",
      noMatchLoaded: 'Aucun résultat parmi les amis chargés.',
      noMatch: 'Aucun ami ne correspond à votre recherche.',
      matches: (count) =>
        count === 1
          ? '1 ami correspond à votre recherche.'
          : `${count} amis correspondent à votre recherche.`,
      viewProfile: 'Voir le profil',
      loadingMore: "Chargement d'autres amis",
      moreFailed: "D'autres amis n'ont pas pu être chargés.",
      loadMore: 'Charger plus',
      loadingProfile: 'Chargement du profil',
      profileFailed: "Ce profil n'a pas pu être chargé.",
      button: (count, mutual) =>
        mutual ? `${count} en commun` : `${count} ${count === 1 ? 'ami' : 'amis'}`,
      mutualButtonName: (count) => `${count} ${count === 1 ? 'ami' : 'amis'} en commun`,
      inviteCopied: "Lien d'invitation copié.",
      inviteCopyFailed: "Impossible de copier le lien d'invitation.",
      inviteCopiedButton: 'Invitation copiée',
      copyFailedButton: 'Échec de la copie',
      inviteFriends: 'Inviter des amis',
      friendshipUnavailable: 'Amitié indisponible',
      loadingFriendship: "Chargement de l'amitié",
      acceptRequest: "Accepter la demande d'ami",
      accept: 'Accepter',
      rejectRequest: "Refuser la demande d'ami",
      blockUser: "Bloquer l'utilisateur",
      unblockUser: "Débloquer l'utilisateur",
      blockUnavailable: 'Blocage indisponible',
      cta: {
        add: 'Ajouter en ami',
        sent: 'Demande envoyée',
        cancel: 'Annuler la demande',
        friend: 'Ami',
        unfriend: 'Retirer des amis',
        reject: 'Refuser',
        blocked: 'Bloqué',
        unblock: 'Débloquer'
      },
      notices: {
        requestSent: "Demande d'ami envoyée.",
        requestCancelled: "Demande d'ami annulée.",
        nowFriends: (name) => `${name} et vous êtes maintenant amis.`,
        requestRejected: "Demande d'ami refusée.",
        removed: (name) => `${name} ne fait plus partie de vos amis.`,
        friendshipFailed: "L'amitié n'a pas pu être mise à jour. Réessayez.",
        blocked: (name) => `${name} a été bloqué.`,
        unblocked: (name) => `${name} a été débloqué.`,
        blockFailed: (name) => `${name} n'a pas pu être bloqué. Réessayez.`,
        unblockFailed: (name) => `${name} n'a pas pu être débloqué. Réessayez.`
      }
    },
    collectibles: {
      loadingMore: (noun) => `Chargement d'autres ${noun}`,
      moreFailed: (noun) => `Impossible de charger d'autres ${noun}.`,
      loadMore: 'Charger plus',
      unisex: 'Unisexe',
      forMale: 'Pour corps masculin',
      forFemale: 'Pour corps féminin',
      smartWearable: 'Smart wearable',
      creditsUnavailable: 'Prix en crédits indisponible',
      notForSale: 'Pas à vendre',
      buy: 'Acheter',
      buyItem: (name) => `Acheter ${name}`,
      viewInShop: 'Voir dans la boutique',
      viewInShopItem: (name) => `Voir dans la boutique : ${name}`,
      categories: {
        body_shape: 'Morphologie',
        earring: 'Boucles d’oreilles',
        eyebrows: 'Sourcils',
        eyes: 'Yeux',
        eyewear: 'Lunettes',
        facial_hair: 'Pilosité faciale',
        feet: 'Chaussures',
        hair: 'Cheveux',
        hands_wear: 'Gants',
        hat: 'Chapeau',
        helmet: 'Casque',
        lower_body: 'Bas du corps',
        mask: 'Masque',
        mouth: 'Bouche',
        skin: 'Peau',
        tiara: 'Tiare',
        top_head: 'Tête',
        upper_body: 'Haut du corps'
      }
    },
    photoViewer: {
      shareToX: 'Partager sur X',
      copyLink: 'Copier le lien',
      download: 'Télécharger la photo',
      information: 'Informations',
      photoUnavailable: "La photo n'a pas pu être chargée.",
      previous: 'Photo précédente',
      next: 'Photo suivante',
      informationTitle: 'informations',
      place: 'lieu',
      people: 'personnes',
      guest: 'invité',
      takenByBefore: 'Photo prise par ',
      takenByAfter: '',
      collectibleWearables: 'Wearables à collectionner',
      jumpLabel: 'Entrer',
      jumpIn: (place) => `Entrer dans ${place}`,
      close: 'Fermer'
    },
    screens: {
      photosAll: 'Toutes',
      all: 'Tous',
      wearables: 'Wearables',
      emotes: 'Emotes',
      names: 'Noms',
      lands: 'Lands',
      estates: 'Estates',
      assetsShown: 'Objets affichés',
      assetCount: (count) => (count === 1 ? '1 objet' : `${count} objets`),
      assetsNoun: 'objets',
      assetsUnavailable: 'Les objets sont indisponibles pour le moment.',
      assetsUnreadable: "Ces objets n'ont pas pu être lus pour le moment.",
      noNamesTitle: 'Aucun NAME pour le moment',
      noNamesSubtitle: 'Obtenez un NAME unique et personnalisez votre profil',
      noAssetsTitle: 'Aucun objet pour le moment',
      noAssetsSubtitle: 'Allez dans la boutique et créez votre look unique',
      goToShop: 'Aller à la boutique',
      creationsShown: 'Créations affichées',
      creationCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 création' : `${n} créations`)
        return total > shown ? `${shown} affichées sur ${noun(total)}` : noun(shown)
      },
      creationsNoun: 'créations',
      creationsUnavailable: 'Les créations sont indisponibles pour le moment.',
      creationsUnreadable: "Ces créations n'ont pas pu être lues pour le moment.",
      viewAll: 'Tout voir',
      ownCreationsEmpty: 'Les objets que vous créez apparaîtront ici.',
      memberCreationsEmpty: "Ce compte n'a encore rien créé.",
      loadingList: (noun) => `Chargement des ${noun}`,
      readingAgain: (noun) => `Nouvelle lecture des ${noun}.`,
      retryFailed: (unreadable) => `${unreadable} La nouvelle tentative a échoué.`,
      photosShown: 'Photos affichées',
      photosPublic: 'Publiques',
      photosPrivate: 'Privées',
      privateMark: 'privée',
      photoCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 photo' : `${n} photos`)
        return total > shown ? `${shown} affichées sur ${noun(total)}` : noun(shown)
      },
      photosNoun: 'photos',
      photosUnavailable: 'Les photos sont indisponibles pour le moment.',
      loadingPhotos: 'Chargement des photos',
      noPhotosTitle: 'Aucune photo pour le moment',
      noPhotosSubtitle:
        "Entrez et commencez à collectionner des souvenirs ! Appuyez sur 'C' pour ouvrir l'appareil photo et sur la barre d'espace pour prendre une photo.",
      memberNoPhotos: "Ce membre n'a encore pris aucune photo.",
      noPhotoMatch: 'Aucune photo ne correspond à ce filtre.',
      noLoadedPhotos: 'Aucune des photos chargées pour le moment ne peut être affichée.',
      photoPosition: (label, index, total) => `${label}, ${index} sur ${total}`,
      placeCount: (shown, total) => {
        const noun = (n: number) => (n === 1 ? '1 lieu' : `${n} lieux`)
        return total > shown ? `${shown} affichés sur ${noun(total)}` : noun(shown)
      },
      favouritesSignIn: 'Connectez-vous pour voir vos favoris.',
      signIn: 'Se connecter',
      favouritesUnavailable: 'Vos favoris sont indisponibles pour le moment.',
      placesUnavailable: 'Les lieux sont indisponibles pour le moment.',
      nothingSavedTitle: 'Rien d’enregistré pour le moment',
      nothingSavedSubtitle:
        'Ajoutez des lieux favoris en touchant le cœur sur une carte de lieu ou sur la carte de Decentraland. Vous les retrouverez tous ici.',
      explorePlaces: 'Explorer les lieux',
      memberNoPlaces: "Ce membre n'a encore enregistré aucun lieu.",
      backToProfile: 'Retour au profil',
      worldEntry: 'Entrée du World',
      notFoundTitle: 'Profil introuvable',
      notFoundBody: (address) => `L'adresse « ${address} » n'est pas une adresse Ethereum valide.`,
      unavailableTitle: 'Profil indisponible',
      unavailableBody:
        "Nous n'avons pas pu charger ce profil pour le moment. Réessayez dans un instant."
    },
    photos: {
      dateLocale: 'fr-FR',
      photoAt: (place, date) => (date ? `Photo à ${place}, ${date}` : `Photo à ${place}`),
      shareText: 'En ce moment sur @decentraland.\n\nVenez nous rejoindre 👋',
      linkCopied: 'Lien copié !',
      copyFallback: 'Copie automatique impossible. Copiez plutôt ce lien.',
      downloadStarted: 'Téléchargement lancé.',
      downloadFailed: 'Impossible de télécharger cette photo. Réessayez.'
    }
  },
  zh: {
    placeDetail: {
      close: '关闭',
      jumpIn: '进入',
      copied: '已复制！',
      createdBy: '创作者',
      scene: '场景',
      rate: '评价并收藏此地点',
      like: '赞',
      dislike: '踩',
      favorite: '收藏',
      loading: '正在加载已收藏地点的操作',
      share: (title: string) => `分享${title}`,
      shareOnX: '分享到 X',
      copyLink: '复制链接',
      panel: {
        live: '直播中',
        online: (count: number) => `${count} 人在线`,
        visits: '访问量',
        likeRate: '好评率',
        details: '地点详情',
        description: '描述',
        empty: '暂无描述。',
        categories: '类别',
        location: '位置',
        parcels: '地块',
        favorites: '收藏数',
        updated: '更新时间',
        categoryNames: {
          featured: '精选',
          social: '社交',
          game: '游戏',
          music: '音乐',
          art: '艺术',
          fashion: '时尚',
          sports: '运动',
          education: '教育',
          business: '商业',
          shop: '商店'
        }
      }
    },
    dateLocale: 'zh-CN',
    tabs: {
      overview: '概览',
      creations: '创作',
      assets: '我的资产',
      communities: '社区',
      myCommunities: '我的社区',
      places: '地点',
      myPlaces: '我的地点',
      photos: '照片',
      referralRewards: '推荐奖励'
    },
    sectionsLabel: '个人资料分区',
    menuLabel: '个人资料菜单',
    backToMenu: (section) => `${section}，返回个人资料菜单`,
    manageWorld: '管理 World',
    getUniqueName: '获取专属名称',
    logout: '退出登录',
    unlockedOn: (date) => `解锁于 ${date}`,
    noEquippedItems: '暂无已装备的物品。',
    equippedUnavailable: '已装备的物品暂时无法显示。',
    loadingEquipped: '正在加载已装备的物品',
    equippedCount: (count) => `${count} 件已装备的物品`,
    tryAgain: '重试',
    privatePhotosFailed: '无法加载你的私密照片。',
    view: '查看',
    transfer: '转移',
    viewItem: (name) => `查看 ${name}`,
    transferItemLabel: (name) => `转移 ${name}`,
    moreActions: '更多操作',
    shareProfile: '分享个人资料',
    profileLinkCopied: '已复制个人资料链接',
    linkCopyFailed: '无法复制链接',
    addressLabels: { copy: '复制地址', copied: '地址已复制！', failed: '无法复制地址' },
    verified: '已认证',
    avatarAlt: (name) => `${name} 的头像`,
    equippedItems: '已装备的物品',
    emptyBioOwn: '暂无信息。进入世界，完善你的个人简介吧！',
    emptyBioMember: '该成员尚未添加个人简介。',
    editProfile: '在 Decentraland 中编辑个人资料',
    edit: '编辑',
    about: '关于',
    links: '链接',
    badges: '徽章',
    loadingBadges: '正在加载徽章…',
    badgeCount: (count) => `${count} 枚徽章`,
    noBadges: '暂无徽章。进入世界，开始收集徽章吧！',
    badgesUnavailable: '徽章暂时无法显示。',
    infoLabels: {
      country: '国家/地区',
      language: '语言',
      pronouns: '代词',
      relationship_status: '感情状况',
      gender: '性别',
      profession: '职业',
      real_name: '真实姓名',
      favorite_hobby: '爱好'
    },
    communitiesUnavailable: '社区暂时无法显示。',
    loadingCommunities: '正在加载社区',
    noCommunitiesTitle: '暂无社区',
    memberNoCommunities: '该成员尚未加入任何社区。',
    communitiesEmptySubtitle: '进入 Decentraland，加入最适合你的社区。你也可以创建自己的社区！',
    exploreCommunities: '探索社区',
    communityCount: (shown, total) =>
      total > shown ? `显示 ${shown} 个，共 ${total} 个社区` : `${shown} 个社区`,
    joined: '已加入',
    public: '公开',
    private: '私密',
    joinedCommunity: (name) => `已加入 ${name}`,
    viewCommunity: (name) => `查看 ${name}`,
    communityLinkCopied: '已复制社区链接。',
    communityLinkCopyFailed: '无法复制社区链接。',
    copyCommunityLink: (name) => `复制 ${name} 的链接`,
    communityMembers: (count) => `${compactCount('zh-CN', count)} 位成员`,
    communityRole: { owner: '所有者', moderator: '版主' },
    placesEmptyTitle: '这里还什么都没有，但很容易改变',
    placesEmptyWithName:
      '“我的地点”会显示你在 Decentraland 中拥有或管理的空间。你已经拥有一个 NAME：在上面发布一个 World，它就会出现在这里。',
    placesEmptyWithoutName:
      '“我的地点”会显示你在 Decentraland 中拥有或管理的空间。最简单的开始方式是获取一个 NAME，它会解锁你自己的 World。',
    getName: '获取名称',
    placeBy: '作者',
    placeJump: '进入',
    placesShown: '显示的地点',
    favourites: '收藏',
    loadingPlaces: '正在加载地点',
    referrals: {
      rarities: {
        epic: '史诗',
        legendary: '传说',
        exotic: '异域',
        mythic: '神话',
        swag: '实体周边礼包'
      },
      steps: [
        '分享你的推荐链接，邀请好友一起在世界中玩耍。',
        '你的好友下载 Decentraland，并在 3 个不同的日子进入世界。',
        '帮助社区成长，赢取专属奖励！'
      ],
      friendsJoined: (count) => `${count} 位好友已加入`,
      heroTitle: '和好友一起，Decentraland 更精彩',
      heroSubtitle: '邀请好友，赢取奖励！',
      programDetails: '推荐计划详情',
      termsBefore:
        '受邀者必须是 Decentraland 新用户，并在 3 个不同的日子进入世界，才计入奖励目标。参见',
      termsLink: '条款与条件',
      termsAfter: '。',
      linkCopied: '链接已复制',
      inviteLink: '你的邀请链接',
      copyLink: '复制链接',
      share: '分享',
      shareOnX: '分享到 X',
      howItWorks: '运作方式',
      invitesSuffix: ' 次邀请',
      unlocked: '已解锁',
      locked: '未解锁',
      isNew: '新',
      nextReward: (remaining) => `再邀请 ${remaining} 位好友即可获得下一个奖励`,
      allUnlocked: '已解锁全部奖励',
      journeyTitle: '你的奖励之旅',
      journeyLabel: '奖励之旅',
      signIn: '登录即可邀请好友并解锁奖励。',
      unavailable: '推荐奖励暂时无法显示。',
      loading: '正在加载推荐奖励',
      shareText:
        '想一起在 Decentraland 玩吗？用我的推荐链接创建账号并下载 Decentraland，我们一起去探索吧！#DCL #Decentraland'
    },
    friends: {
      dialogTitle: (mutual, total) => `${mutual ? '共同好友' : '好友'} (${total})`,
      back: (mutual) => (mutual ? '返回共同好友' : '返回好友'),
      clearSearch: '清除搜索',
      search: '搜索好友',
      loading: (mutual) => (mutual ? '正在加载共同好友' : '正在加载好友'),
      unavailable: (mutual) => (mutual ? '共同好友暂时无法显示。' : '好友暂时无法显示。'),
      none: (mutual) => (mutual ? '你们没有共同好友。' : '你还没有好友。'),
      noMatchLoaded: '已加载的好友中没有匹配项。',
      noMatch: '没有与搜索匹配的好友。',
      matches: (count) => `${count} 位好友与搜索匹配。`,
      viewProfile: '查看个人资料',
      loadingMore: '正在加载更多好友',
      moreFailed: '无法加载更多好友。',
      loadMore: '加载更多',
      loadingProfile: '正在加载个人资料',
      profileFailed: '无法加载此个人资料。',
      button: (count, mutual) => (mutual ? `${count} 位共同好友` : `${count} 位好友`),
      mutualButtonName: (count) => `${count} 位共同好友`,
      inviteCopied: '已复制邀请链接。',
      inviteCopyFailed: '无法复制邀请链接。',
      inviteCopiedButton: '已复制邀请',
      copyFailedButton: '复制失败',
      inviteFriends: '邀请好友',
      friendshipUnavailable: '好友状态不可用',
      loadingFriendship: '正在加载好友状态',
      acceptRequest: '接受好友请求',
      accept: '接受',
      rejectRequest: '拒绝好友请求',
      blockUser: '屏蔽用户',
      unblockUser: '取消屏蔽用户',
      blockUnavailable: '屏蔽功能不可用',
      cta: {
        add: '添加好友',
        sent: '已发送请求',
        cancel: '取消请求',
        friend: '好友',
        unfriend: '删除好友',
        reject: '拒绝',
        blocked: '已屏蔽',
        unblock: '取消屏蔽'
      },
      notices: {
        requestSent: '好友请求已发送。',
        requestCancelled: '好友请求已取消。',
        nowFriends: (name) => `你和 ${name} 现在是好友了。`,
        requestRejected: '好友请求已拒绝。',
        removed: (name) => `${name} 已不再是你的好友。`,
        friendshipFailed: '无法更新好友关系，请重试。',
        blocked: (name) => `已屏蔽 ${name}。`,
        unblocked: (name) => `已取消屏蔽 ${name}。`,
        blockFailed: (name) => `无法屏蔽 ${name}，请重试。`,
        unblockFailed: (name) => `无法取消屏蔽 ${name}，请重试。`
      }
    },
    collectibles: {
      loadingMore: (noun) => `正在加载更多${noun}`,
      moreFailed: (noun) => `无法加载更多${noun}。`,
      loadMore: '加载更多',
      unisex: '男女通用',
      forMale: '男性体型',
      forFemale: '女性体型',
      smartWearable: '智能穿戴',
      creditsUnavailable: '积分价格不可用',
      notForSale: '非卖品',
      buy: '购买',
      buyItem: (name) => `购买 ${name}`,
      viewInShop: '在商店中查看',
      viewInShopItem: (name) => `在商店中查看：${name}`,
      categories: {
        body_shape: '体型',
        earring: '耳饰',
        eyebrows: '眉毛',
        eyes: '眼睛',
        eyewear: '眼镜',
        facial_hair: '胡须',
        feet: '鞋子',
        hair: '发型',
        hands_wear: '手套',
        hat: '帽子',
        helmet: '头盔',
        lower_body: '下装',
        mask: '面具',
        mouth: '嘴巴',
        skin: '皮肤',
        tiara: '头冠',
        top_head: '头部',
        upper_body: '上装'
      }
    },
    photoViewer: {
      shareToX: '分享到 X',
      copyLink: '复制链接',
      download: '下载照片',
      information: '信息',
      photoUnavailable: '无法加载照片。',
      previous: '上一张照片',
      next: '下一张照片',
      informationTitle: '信息',
      place: '地点',
      people: '人物',
      guest: '访客',
      takenByBefore: '拍摄者：',
      takenByAfter: '',
      collectibleWearables: '收藏级穿戴物品',
      jumpLabel: '进入',
      jumpIn: (place) => `进入 ${place}`,
      close: '关闭'
    },
    screens: {
      photosAll: '全部',
      all: '全部',
      wearables: '穿戴物品',
      emotes: '表情动作',
      names: '名称',
      lands: '土地',
      estates: '地产',
      assetsShown: '显示的资产',
      assetCount: (count) => `${count} 项资产`,
      assetsNoun: '资产',
      assetsUnavailable: '资产暂时无法显示。',
      assetsUnreadable: '暂时无法读取这些资产。',
      noNamesTitle: '暂无 NAME',
      noNamesSubtitle: '获取一个专属 NAME，打造属于你的个人资料',
      noAssetsTitle: '暂无资产',
      noAssetsSubtitle: '前往商店，开始打造你的独特造型',
      goToShop: '前往商店',
      creationsShown: '显示的创作',
      creationCount: (shown, total) =>
        total > shown ? `显示 ${shown} 件，共 ${total} 件创作` : `${shown} 件创作`,
      creationsNoun: '创作',
      creationsUnavailable: '创作暂时无法显示。',
      creationsUnreadable: '暂时无法读取这些创作。',
      viewAll: '查看全部',
      ownCreationsEmpty: '你创建的物品将显示在这里。',
      memberCreationsEmpty: '该账户还没有创作任何内容。',
      loadingList: (noun) => `正在加载${noun}`,
      readingAgain: (noun) => `正在重新读取${noun}。`,
      retryFailed: (unreadable) => `${unreadable}重试失败。`,
      photosShown: '显示的照片',
      photosPublic: '公开',
      photosPrivate: '私密',
      privateMark: '私密',
      photoCount: (shown, total) =>
        total > shown ? `显示 ${shown} 张，共 ${total} 张照片` : `${shown} 张照片`,
      photosNoun: '照片',
      photosUnavailable: '照片暂时无法显示。',
      loadingPhotos: '正在加载照片',
      noPhotosTitle: '暂无照片',
      noPhotosSubtitle: "进入世界，开始收集回忆吧！按 'C' 打开相机，按空格键拍照。",
      memberNoPhotos: '该成员还没有拍摄任何照片。',
      noPhotoMatch: '没有与此筛选匹配的照片。',
      noLoadedPhotos: '目前已加载的照片都无法显示。',
      photoPosition: (label, index, total) => `${label}，第 ${index} 张，共 ${total} 张`,
      placeCount: (shown, total) =>
        total > shown ? `显示 ${shown} 个，共 ${total} 个地点` : `${shown} 个地点`,
      favouritesSignIn: '登录即可查看你的收藏。',
      signIn: '登录',
      favouritesUnavailable: '你的收藏暂时无法显示。',
      placesUnavailable: '地点暂时无法显示。',
      nothingSavedTitle: '暂无收藏',
      nothingSavedSubtitle:
        '在 Decentraland 的地点卡片或地图上点击爱心即可收藏地点。你会在这里找到它们。',
      explorePlaces: '探索地点',
      memberNoPlaces: '该成员还没有登记任何地点。',
      backToProfile: '返回个人资料',
      worldEntry: 'World 入口',
      notFoundTitle: '未找到个人资料',
      notFoundBody: (address) => `地址“${address}”不是有效的以太坊地址。`,
      unavailableTitle: '个人资料不可用',
      unavailableBody: '暂时无法加载此个人资料，请稍后再试。'
    },
    photos: {
      dateLocale: 'zh-CN',
      photoAt: (place, date) => (date ? `${place} 的照片，${date}` : `${place} 的照片`),
      shareText: '@decentraland 正在发生的精彩。\n\n快来一起玩 👋',
      linkCopied: '链接已复制！',
      copyFallback: '无法自动复制，请手动复制此链接。',
      downloadStarted: '已开始下载。',
      downloadFailed: '无法下载这张照片，请重试。'
    }
  },
  ko: {
    placeDetail: {
      close: '닫기',
      jumpIn: '입장',
      copied: '복사했습니다!',
      createdBy: '제작자',
      scene: '장면',
      rate: '장소 평가 및 저장',
      like: '좋아요',
      dislike: '싫어요',
      favorite: '즐겨찾기',
      loading: '저장한 장소의 작업을 불러오는 중',
      share: (title: string) => `${title} 공유`,
      shareOnX: 'X에 공유',
      copyLink: '링크 복사',
      panel: {
        live: '라이브',
        online: (count: number) => `${count}명 온라인`,
        visits: '방문 수',
        likeRate: '좋아요 비율',
        details: '장소 세부 정보',
        description: '설명',
        empty: '설명이 없습니다.',
        categories: '카테고리',
        location: '위치',
        parcels: '필지',
        favorites: '즐겨찾기',
        updated: '업데이트',
        categoryNames: {
          featured: '추천',
          social: '소셜',
          game: '게임',
          music: '음악',
          art: '예술',
          fashion: '패션',
          sports: '스포츠',
          education: '교육',
          business: '비즈니스',
          shop: '상점'
        }
      }
    },
    dateLocale: 'ko-KR',
    tabs: {
      overview: '개요',
      creations: '창작물',
      assets: '내 자산',
      communities: '커뮤니티',
      myCommunities: '내 커뮤니티',
      places: '장소',
      myPlaces: '내 장소',
      photos: '사진',
      referralRewards: '추천 보상'
    },
    sectionsLabel: '프로필 섹션',
    menuLabel: '프로필 메뉴',
    backToMenu: (section) => `${section}, 프로필 메뉴로 돌아가기`,
    manageWorld: 'World 관리',
    getUniqueName: '고유한 이름 받기',
    logout: '로그아웃',
    unlockedOn: (date) => `${date}에 획득`,
    noEquippedItems: '아직 착용한 아이템이 없습니다.',
    equippedUnavailable: '지금은 착용한 아이템을 볼 수 없습니다.',
    loadingEquipped: '착용한 아이템을 불러오는 중',
    equippedCount: (count) => `착용한 아이템 ${count}개`,
    tryAgain: '다시 시도',
    privatePhotosFailed: '비공개 사진을 불러올 수 없습니다.',
    view: '보기',
    transfer: '전송',
    viewItem: (name) => `${name} 보기`,
    transferItemLabel: (name) => `${name} 전송`,
    moreActions: '더 보기',
    shareProfile: '프로필 공유',
    profileLinkCopied: '프로필 링크를 복사했습니다',
    linkCopyFailed: '링크를 복사할 수 없습니다',
    addressLabels: {
      copy: '주소 복사',
      copied: '주소가 복사되었습니다!',
      failed: '주소를 복사할 수 없습니다'
    },
    verified: '인증됨',
    avatarAlt: (name) => `${name}의 아바타`,
    equippedItems: '착용한 아이템',
    emptyBioOwn: '아직 정보가 없습니다. 월드에 접속해 소개를 완성해 보세요!',
    emptyBioMember: '이 멤버는 아직 소개를 추가하지 않았습니다.',
    editProfile: 'Decentraland에서 프로필 편집',
    edit: '편집',
    about: '소개',
    links: '링크',
    badges: '배지',
    loadingBadges: '배지를 불러오는 중…',
    badgeCount: (count) => `배지 ${count}개`,
    noBadges: '아직 배지가 없습니다. 월드에 접속해 배지를 모아 보세요!',
    badgesUnavailable: '지금은 배지를 볼 수 없습니다.',
    infoLabels: {
      country: '국가',
      language: '언어',
      pronouns: '대명사',
      relationship_status: '연애 상태',
      gender: '성별',
      profession: '직업',
      real_name: '실명',
      favorite_hobby: '취미'
    },
    communitiesUnavailable: '지금은 커뮤니티를 볼 수 없습니다.',
    loadingCommunities: '커뮤니티를 불러오는 중',
    noCommunitiesTitle: '아직 커뮤니티가 없습니다',
    memberNoCommunities: '이 멤버는 아직 어떤 커뮤니티에도 가입하지 않았습니다.',
    communitiesEmptySubtitle:
      'Decentraland에 접속해 나에게 가장 잘 맞는 커뮤니티에 가입해 보세요. 직접 만들 수도 있습니다!',
    exploreCommunities: '커뮤니티 둘러보기',
    communityCount: (shown, total) =>
      total > shown ? `커뮤니티 ${total}개 중 ${shown}개 표시` : `커뮤니티 ${shown}개`,
    joined: '가입함',
    public: '공개',
    private: '비공개',
    joinedCommunity: (name) => `${name} 가입함`,
    viewCommunity: (name) => `${name} 보기`,
    communityLinkCopied: '커뮤니티 링크를 복사했습니다.',
    communityLinkCopyFailed: '커뮤니티 링크를 복사할 수 없습니다.',
    copyCommunityLink: (name) => `${name} 링크 복사`,
    communityMembers: (count) => `멤버 ${compactCount('ko-KR', count)}명`,
    communityRole: { owner: '소유자', moderator: '모더레이터' },
    placesEmptyTitle: '아직 아무것도 없지만, 쉽게 바꿀 수 있어요',
    placesEmptyWithName:
      '내 장소에는 Decentraland에서 소유하거나 관리하는 공간이 표시됩니다. 이미 NAME이 있으니 World를 게시하면 여기에 표시됩니다.',
    placesEmptyWithoutName:
      '내 장소에는 Decentraland에서 소유하거나 관리하는 공간이 표시됩니다. 가장 쉬운 시작 방법은 나만의 World를 열어 주는 NAME입니다.',
    getName: '이름 받기',
    placeBy: '제작자',
    placeJump: '입장',
    placesShown: '표시할 장소',
    favourites: '즐겨찾기',
    loadingPlaces: '장소를 불러오는 중',
    referrals: {
      rarities: {
        epic: '에픽',
        legendary: '레전더리',
        exotic: '익조틱',
        mythic: '신화',
        swag: '실물 굿즈 팩'
      },
      steps: [
        '추천 링크를 공유해 친구들을 월드로 초대하세요.',
        '친구가 Decentraland를 다운로드하고 서로 다른 3일 동안 접속합니다.',
        '커뮤니티 성장에 기여한 보답으로 독점 보상을 받으세요!'
      ],
      friendsJoined: (count) => `친구 ${count}명 참여`,
      heroTitle: 'Decentraland는 친구와 함께하면 더 즐거워요',
      heroSubtitle: '친구를 초대하고 보상을 받으세요!',
      programDetails: '추천 프로그램 세부 정보',
      termsBefore:
        '초대받은 사람은 Decentraland 신규 사용자여야 하며, 서로 다른 3일 동안 월드에 접속해야 보상 목표에 포함됩니다. 자세한 내용은 ',
      termsLink: '이용 약관',
      termsAfter: '을 참조하세요.',
      linkCopied: '링크를 복사했습니다',
      inviteLink: '내 초대 링크',
      copyLink: '링크 복사',
      share: '공유',
      shareOnX: 'X에 공유',
      howItWorks: '이용 방법',
      invitesSuffix: '회 초대',
      unlocked: '잠금 해제됨',
      locked: '잠김',
      isNew: '신규',
      nextReward: (remaining) => `다음 보상까지 친구 ${remaining}명 남음`,
      allUnlocked: '모든 보상 잠금 해제',
      journeyTitle: '나의 보상 여정',
      journeyLabel: '보상 여정',
      signIn: '로그인하고 친구를 초대해 보상을 잠금 해제하세요.',
      unavailable: '지금은 추천 보상을 볼 수 없습니다.',
      loading: '추천 보상을 불러오는 중',
      shareText:
        'Decentraland에서 같이 놀래? 내 추천 링크로 계정을 만들고 Decentraland를 다운로드해서 함께 탐험하자! #DCL #Decentraland'
    },
    friends: {
      dialogTitle: (mutual, total) => `${mutual ? '함께 아는 친구' : '친구'} (${total})`,
      back: (mutual) => (mutual ? '함께 아는 친구로 돌아가기' : '친구 목록으로 돌아가기'),
      clearSearch: '검색 지우기',
      search: '친구 검색',
      loading: (mutual) => (mutual ? '함께 아는 친구를 불러오는 중' : '친구를 불러오는 중'),
      unavailable: (mutual) =>
        mutual ? '지금은 함께 아는 친구를 볼 수 없습니다.' : '지금은 친구 목록을 볼 수 없습니다.',
      none: (mutual) => (mutual ? '함께 아는 친구가 없습니다.' : '아직 친구가 없습니다.'),
      noMatchLoaded: '불러온 친구 중에 일치하는 항목이 없습니다.',
      noMatch: '검색과 일치하는 친구가 없습니다.',
      matches: (count) => `검색과 일치하는 친구 ${count}명`,
      viewProfile: '프로필 보기',
      loadingMore: '친구를 더 불러오는 중',
      moreFailed: '친구를 더 불러올 수 없습니다.',
      loadMore: '더 불러오기',
      loadingProfile: '프로필을 불러오는 중',
      profileFailed: '이 프로필을 불러올 수 없습니다.',
      button: (count, mutual) => (mutual ? `함께 아는 친구 ${count}명` : `친구 ${count}명`),
      mutualButtonName: (count) => `함께 아는 친구 ${count}명`,
      inviteCopied: '초대 링크를 복사했습니다.',
      inviteCopyFailed: '초대 링크를 복사할 수 없습니다.',
      inviteCopiedButton: '초대 링크 복사됨',
      copyFailedButton: '복사 실패',
      inviteFriends: '친구 초대',
      friendshipUnavailable: '친구 상태를 볼 수 없음',
      loadingFriendship: '친구 상태를 불러오는 중',
      acceptRequest: '친구 요청 수락',
      accept: '수락',
      rejectRequest: '친구 요청 거절',
      blockUser: '사용자 차단',
      unblockUser: '사용자 차단 해제',
      blockUnavailable: '차단 기능을 사용할 수 없음',
      cta: {
        add: '친구 추가',
        sent: '요청 보냄',
        cancel: '요청 취소',
        friend: '친구',
        unfriend: '친구 삭제',
        reject: '거절',
        blocked: '차단됨',
        unblock: '차단 해제'
      },
      notices: {
        requestSent: '친구 요청을 보냈습니다.',
        requestCancelled: '친구 요청을 취소했습니다.',
        nowFriends: (name) => `이제 ${name}님과 친구입니다.`,
        requestRejected: '친구 요청을 거절했습니다.',
        removed: (name) => `${name}님은 더 이상 친구가 아닙니다.`,
        friendshipFailed: '친구 관계를 업데이트할 수 없습니다. 다시 시도하세요.',
        blocked: (name) => `${name}님을 차단했습니다.`,
        unblocked: (name) => `${name}님의 차단을 해제했습니다.`,
        blockFailed: (name) => `${name}님을 차단할 수 없습니다. 다시 시도하세요.`,
        unblockFailed: (name) => `${name}님의 차단을 해제할 수 없습니다. 다시 시도하세요.`
      }
    },
    collectibles: {
      loadingMore: (noun) => `${noun} 더 불러오는 중`,
      moreFailed: (noun) => `${noun}을(를) 더 불러올 수 없습니다.`,
      loadMore: '더 불러오기',
      unisex: '남녀 공용',
      forMale: '남성 체형용',
      forFemale: '여성 체형용',
      smartWearable: '스마트 웨어러블',
      creditsUnavailable: '크레딧 가격을 확인할 수 없음',
      notForSale: '판매하지 않음',
      buy: '구매',
      buyItem: (name) => `${name} 구매`,
      viewInShop: '상점에서 보기',
      viewInShopItem: (name) => `상점에서 보기: ${name}`,
      categories: {
        body_shape: '체형',
        earring: '귀걸이',
        eyebrows: '눈썹',
        eyes: '눈',
        eyewear: '안경',
        facial_hair: '수염',
        feet: '신발',
        hair: '헤어',
        hands_wear: '장갑',
        hat: '모자',
        helmet: '헬멧',
        lower_body: '하의',
        mask: '마스크',
        mouth: '입',
        skin: '피부',
        tiara: '티아라',
        top_head: '머리',
        upper_body: '상의'
      }
    },
    photoViewer: {
      shareToX: 'X에 공유',
      copyLink: '링크 복사',
      download: '사진 다운로드',
      information: '정보',
      photoUnavailable: '사진을 불러올 수 없습니다.',
      previous: '이전 사진',
      next: '다음 사진',
      informationTitle: '정보',
      place: '장소',
      people: '사람',
      guest: '게스트',
      takenByBefore: '촬영: ',
      takenByAfter: '',
      collectibleWearables: '수집용 웨어러블',
      jumpLabel: '입장',
      jumpIn: (place) => `${place}에 입장`,
      close: '닫기'
    },
    screens: {
      photosAll: '전체',
      all: '전체',
      wearables: '웨어러블',
      emotes: '이모트',
      names: '이름',
      lands: '랜드',
      estates: '에스테이트',
      assetsShown: '표시할 자산',
      assetCount: (count) => `자산 ${count}개`,
      assetsNoun: '자산',
      assetsUnavailable: '지금은 자산을 볼 수 없습니다.',
      assetsUnreadable: '지금은 이 자산을 읽을 수 없습니다.',
      noNamesTitle: '아직 NAME이 없습니다',
      noNamesSubtitle: '고유한 NAME을 받아 나만의 프로필을 만드세요',
      noAssetsTitle: '아직 자산이 없습니다',
      noAssetsSubtitle: '상점에서 나만의 스타일을 만들어 보세요',
      goToShop: '상점으로 가기',
      creationsShown: '표시할 창작물',
      creationCount: (shown, total) =>
        total > shown ? `창작물 ${total}개 중 ${shown}개 표시` : `창작물 ${shown}개`,
      creationsNoun: '창작물',
      creationsUnavailable: '지금은 창작물을 볼 수 없습니다.',
      creationsUnreadable: '지금은 이 창작물을 읽을 수 없습니다.',
      viewAll: '모두 보기',
      ownCreationsEmpty: '내가 만든 아이템이 여기에 표시됩니다.',
      memberCreationsEmpty: '이 계정은 아직 아무것도 만들지 않았습니다.',
      loadingList: (noun) => `${noun} 불러오는 중`,
      readingAgain: (noun) => `${noun}을(를) 다시 읽는 중입니다.`,
      retryFailed: (unreadable) => `${unreadable} 다시 시도했지만 실패했습니다.`,
      photosShown: '표시할 사진',
      photosPublic: '공개',
      photosPrivate: '비공개',
      privateMark: '비공개',
      photoCount: (shown, total) =>
        total > shown ? `사진 ${total}장 중 ${shown}장 표시` : `사진 ${shown}장`,
      photosNoun: '사진',
      photosUnavailable: '지금은 사진을 볼 수 없습니다.',
      loadingPhotos: '사진을 불러오는 중',
      noPhotosTitle: '아직 사진이 없습니다',
      noPhotosSubtitle:
        "월드에 접속해 추억을 남겨 보세요! 'C'를 눌러 카메라를 열고 스페이스바를 눌러 촬영하세요.",
      memberNoPhotos: '이 멤버는 아직 사진을 찍지 않았습니다.',
      noPhotoMatch: '이 필터와 일치하는 사진이 없습니다.',
      noLoadedPhotos: '지금까지 불러온 사진 중 표시할 수 있는 사진이 없습니다.',
      photoPosition: (label, index, total) => `${label}, ${total}장 중 ${index}번째`,
      placeCount: (shown, total) =>
        total > shown ? `장소 ${total}개 중 ${shown}개 표시` : `장소 ${shown}개`,
      favouritesSignIn: '로그인하고 즐겨찾기를 확인하세요.',
      signIn: '로그인',
      favouritesUnavailable: '지금은 즐겨찾기를 볼 수 없습니다.',
      placesUnavailable: '지금은 장소를 볼 수 없습니다.',
      nothingSavedTitle: '아직 저장한 장소가 없습니다',
      nothingSavedSubtitle:
        'Decentraland의 장소 카드나 지도에서 하트를 눌러 즐겨찾는 장소를 추가하세요. 모두 여기에서 볼 수 있습니다.',
      explorePlaces: '장소 둘러보기',
      memberNoPlaces: '이 멤버는 아직 장소를 등록하지 않았습니다.',
      backToProfile: '프로필로 돌아가기',
      worldEntry: 'World 입구',
      notFoundTitle: '프로필을 찾을 수 없음',
      notFoundBody: (address) => `"${address}"은(는) 유효한 이더리움 주소가 아닙니다.`,
      unavailableTitle: '프로필을 볼 수 없음',
      unavailableBody: '지금은 이 프로필을 불러올 수 없습니다. 잠시 후 다시 시도하세요.'
    },
    photos: {
      dateLocale: 'ko-KR',
      photoAt: (place, date) =>
        date ? `${place}에서 찍은 사진, ${date}` : `${place}에서 찍은 사진`,
      shareText: '지금 @decentraland에서 일어나는 일.\n\n같이 놀러 와요 👋',
      linkCopied: '링크를 복사했습니다!',
      copyFallback: '자동으로 복사할 수 없습니다. 이 링크를 직접 복사하세요.',
      downloadStarted: '다운로드를 시작했습니다.',
      downloadFailed: '이 사진을 다운로드할 수 없습니다. 다시 시도하세요.'
    }
  },
  ja: {
    placeDetail: {
      close: '閉じる',
      jumpIn: '入る',
      copied: 'コピーしました！',
      createdBy: '制作者',
      scene: 'シーン',
      rate: 'この場所を評価して保存',
      like: 'いいね',
      dislike: 'よくないね',
      favorite: 'お気に入り',
      loading: '保存した場所の操作を読み込み中',
      share: (title: string) => `${title}を共有`,
      shareOnX: 'Xで共有',
      copyLink: 'リンクをコピー',
      panel: {
        live: 'ライブ',
        online: (count: number) => `${count}人がオンライン`,
        visits: '訪問数',
        likeRate: '高評価率',
        details: '場所の詳細',
        description: '説明',
        empty: '説明はありません。',
        categories: 'カテゴリー',
        location: '位置',
        parcels: '区画',
        favorites: 'お気に入り',
        updated: '更新日',
        categoryNames: {
          featured: '注目',
          social: '交流',
          game: 'ゲーム',
          music: '音楽',
          art: 'アート',
          fashion: 'ファッション',
          sports: 'スポーツ',
          education: '教育',
          business: 'ビジネス',
          shop: 'ショップ'
        }
      }
    },
    dateLocale: 'ja-JP',
    tabs: {
      overview: '概要',
      creations: '作品',
      assets: 'マイアセット',
      communities: 'コミュニティ',
      myCommunities: 'マイコミュニティ',
      places: 'プレイス',
      myPlaces: 'マイプレイス',
      photos: '写真',
      referralRewards: '紹介報酬'
    },
    sectionsLabel: 'プロフィールのセクション',
    menuLabel: 'プロフィールメニュー',
    backToMenu: (section) => `${section}、プロフィールメニューに戻る`,
    manageWorld: 'World を管理',
    getUniqueName: 'ユニークな名前を入手',
    logout: 'ログアウト',
    unlockedOn: (date) => `${date}に獲得`,
    noEquippedItems: '装備中のアイテムはまだありません。',
    equippedUnavailable: '装備中のアイテムは現在表示できません。',
    loadingEquipped: '装備中のアイテムを読み込み中',
    equippedCount: (count) => `装備中のアイテム ${count} 個`,
    tryAgain: '再試行',
    privatePhotosFailed: '非公開の写真を読み込めませんでした。',
    view: '表示',
    transfer: '転送',
    viewItem: (name) => `${name}を表示`,
    transferItemLabel: (name) => `${name}を転送`,
    moreActions: 'その他の操作',
    shareProfile: 'プロフィールを共有',
    profileLinkCopied: 'プロフィールのリンクをコピーしました',
    linkCopyFailed: 'リンクをコピーできませんでした',
    addressLabels: {
      copy: 'アドレスをコピー',
      copied: 'アドレスをコピーしました！',
      failed: 'アドレスをコピーできませんでした'
    },
    verified: '認証済み',
    avatarAlt: (name) => `${name}のアバター`,
    equippedItems: '装備中のアイテム',
    emptyBioOwn: 'まだ情報がありません。ワールドに入って自己紹介を完成させましょう！',
    emptyBioMember: 'このメンバーはまだ自己紹介を追加していません。',
    editProfile: 'Decentraland でプロフィールを編集',
    edit: '編集',
    about: '自己紹介',
    links: 'リンク',
    badges: 'バッジ',
    loadingBadges: 'バッジを読み込み中…',
    badgeCount: (count) => `バッジ ${count} 個`,
    noBadges: 'まだバッジがありません。ワールドに入ってバッジを集めましょう！',
    badgesUnavailable: 'バッジは現在表示できません。',
    infoLabels: {
      country: '国',
      language: '言語',
      pronouns: '代名詞',
      relationship_status: '交際ステータス',
      gender: '性別',
      profession: '職業',
      real_name: '本名',
      favorite_hobby: '趣味'
    },
    communitiesUnavailable: 'コミュニティは現在表示できません。',
    loadingCommunities: 'コミュニティを読み込み中',
    noCommunitiesTitle: 'まだコミュニティがありません',
    memberNoCommunities: 'このメンバーはまだどのコミュニティにも参加していません。',
    communitiesEmptySubtitle:
      'Decentraland に入って、自分にぴったりのコミュニティに参加しましょう。自分で作ることもできます！',
    exploreCommunities: 'コミュニティを探す',
    communityCount: (shown, total) =>
      total > shown ? `${total} 件中 ${shown} 件のコミュニティを表示` : `コミュニティ ${shown} 件`,
    joined: '参加中',
    public: '公開',
    private: '非公開',
    joinedCommunity: (name) => `${name}に参加中`,
    viewCommunity: (name) => `${name}を表示`,
    communityLinkCopied: 'コミュニティのリンクをコピーしました。',
    communityLinkCopyFailed: 'コミュニティのリンクをコピーできませんでした。',
    copyCommunityLink: (name) => `${name}のリンクをコピー`,
    communityMembers: (count) => `メンバー ${compactCount('ja-JP', count)} 人`,
    communityRole: { owner: 'オーナー', moderator: 'モデレーター' },
    placesEmptyTitle: 'まだ何もありませんが、すぐに変えられます',
    placesEmptyWithName:
      'マイプレイスには、Decentraland で所有または管理しているスペースが表示されます。NAME をお持ちなので、World を公開するとここに表示されます。',
    placesEmptyWithoutName:
      'マイプレイスには、Decentraland で所有または管理しているスペースが表示されます。まずは自分の World を開放できる NAME から始めるのが簡単です。',
    getName: '名前を入手',
    placeBy: '作者',
    placeJump: '入る',
    placesShown: '表示するプレイス',
    favourites: 'お気に入り',
    loadingPlaces: 'プレイスを読み込み中',
    referrals: {
      rarities: {
        epic: 'エピック',
        legendary: 'レジェンダリー',
        exotic: 'エキゾチック',
        mythic: 'ミシック',
        swag: 'リアルグッズパック'
      },
      steps: [
        '紹介リンクをシェアして、友だちをワールドに招待しましょう。',
        '友だちが Decentraland をダウンロードし、別々の 3 日間にワールドに入ります。',
        'コミュニティの成長に貢献すると、限定報酬がもらえます！'
      ],
      friendsJoined: (count) => `${count} 人の友だちが参加`,
      heroTitle: 'Decentraland は友だちと一緒がもっと楽しい',
      heroSubtitle: '友だちを招待して報酬をもらおう！',
      programDetails: '紹介プログラムの詳細',
      termsBefore:
        '招待された人は Decentraland の新規ユーザーで、別々の 3 日間にワールドに入る必要があります。詳しくは',
      termsLink: '利用規約',
      termsAfter: 'をご覧ください。',
      linkCopied: 'リンクをコピーしました',
      inviteLink: 'あなたの招待リンク',
      copyLink: 'リンクをコピー',
      share: 'シェア',
      shareOnX: 'X でシェア',
      howItWorks: '仕組み',
      invitesSuffix: ' 人の招待',
      unlocked: '獲得済み',
      locked: 'ロック中',
      isNew: 'NEW',
      nextReward: (remaining) => `次の報酬まであと ${remaining} 人`,
      allUnlocked: 'すべての報酬を獲得済み',
      journeyTitle: 'あなたの報酬ジャーニー',
      journeyLabel: '報酬ジャーニー',
      signIn: 'ログインして友だちを招待し、報酬を獲得しましょう。',
      unavailable: '紹介報酬は現在表示できません。',
      loading: '紹介報酬を読み込み中',
      shareText:
        'Decentraland で一緒に遊ばない？私の紹介リンクからアカウントを作って Decentraland をダウンロードして、一緒に探検しよう！#DCL #Decentraland'
    },
    friends: {
      dialogTitle: (mutual, total) => `${mutual ? '共通の友だち' : '友だち'} (${total})`,
      back: (mutual) => (mutual ? '共通の友だちに戻る' : '友だちに戻る'),
      clearSearch: '検索をクリア',
      search: '友だちを検索',
      loading: (mutual) => (mutual ? '共通の友だちを読み込み中' : '友だちを読み込み中'),
      unavailable: (mutual) =>
        mutual ? '共通の友だちは現在表示できません。' : '友だちは現在表示できません。',
      none: (mutual) => (mutual ? '共通の友だちはいません。' : 'まだ友だちがいません。'),
      noMatchLoaded: '読み込んだ友だちの中に一致する人はいません。',
      noMatch: '検索に一致する友だちはいません。',
      matches: (count) => `検索に一致する友だち: ${count} 人`,
      viewProfile: 'プロフィールを表示',
      loadingMore: 'さらに友だちを読み込み中',
      moreFailed: 'これ以上友だちを読み込めませんでした。',
      loadMore: 'さらに読み込む',
      loadingProfile: 'プロフィールを読み込み中',
      profileFailed: 'このプロフィールを読み込めませんでした。',
      button: (count, mutual) => (mutual ? `共通 ${count} 人` : `友だち ${count} 人`),
      mutualButtonName: (count) => `共通の友だち ${count} 人`,
      inviteCopied: '招待リンクをコピーしました。',
      inviteCopyFailed: '招待リンクをコピーできませんでした。',
      inviteCopiedButton: '招待をコピーしました',
      copyFailedButton: 'コピーに失敗しました',
      inviteFriends: '友だちを招待',
      friendshipUnavailable: '友だちの状態を取得できません',
      loadingFriendship: '友だちの状態を読み込み中',
      acceptRequest: '友だちリクエストを承認',
      accept: '承認',
      rejectRequest: '友だちリクエストを拒否',
      blockUser: 'ユーザーをブロック',
      unblockUser: 'ユーザーのブロックを解除',
      blockUnavailable: 'ブロック機能を利用できません',
      cta: {
        add: '友だちに追加',
        sent: 'リクエスト送信済み',
        cancel: 'リクエストを取り消す',
        friend: '友だち',
        unfriend: '友だちから削除',
        reject: '拒否',
        blocked: 'ブロック中',
        unblock: 'ブロック解除'
      },
      notices: {
        requestSent: '友だちリクエストを送信しました。',
        requestCancelled: '友だちリクエストを取り消しました。',
        nowFriends: (name) => `${name} さんと友だちになりました。`,
        requestRejected: '友だちリクエストを拒否しました。',
        removed: (name) => `${name} さんは友だちではなくなりました。`,
        friendshipFailed: '友だちの情報を更新できませんでした。もう一度お試しください。',
        blocked: (name) => `${name} さんをブロックしました。`,
        unblocked: (name) => `${name} さんのブロックを解除しました。`,
        blockFailed: (name) => `${name} さんをブロックできませんでした。もう一度お試しください。`,
        unblockFailed: (name) =>
          `${name} さんのブロックを解除できませんでした。もう一度お試しください。`
      }
    },
    collectibles: {
      loadingMore: (noun) => `さらに${noun}を読み込み中`,
      moreFailed: (noun) => `これ以上${noun}を読み込めませんでした。`,
      loadMore: 'さらに読み込む',
      unisex: 'ユニセックス',
      forMale: '男性体型用',
      forFemale: '女性体型用',
      smartWearable: 'スマートウェアラブル',
      creditsUnavailable: 'クレジット価格を取得できません',
      notForSale: '非売品',
      buy: '購入',
      buyItem: (name) => `${name}を購入`,
      viewInShop: 'ショップで見る',
      viewInShopItem: (name) => `ショップで見る: ${name}`,
      categories: {
        body_shape: '体型',
        earring: 'イヤリング',
        eyebrows: '眉',
        eyes: '目',
        eyewear: 'アイウェア',
        facial_hair: 'ひげ',
        feet: '靴',
        hair: '髪',
        hands_wear: '手袋',
        hat: '帽子',
        helmet: 'ヘルメット',
        lower_body: 'ボトムス',
        mask: 'マスク',
        mouth: '口',
        skin: '肌',
        tiara: 'ティアラ',
        top_head: '頭',
        upper_body: 'トップス'
      }
    },
    photoViewer: {
      shareToX: 'X でシェア',
      copyLink: 'リンクをコピー',
      download: '写真をダウンロード',
      information: '情報',
      photoUnavailable: '写真を読み込めませんでした。',
      previous: '前の写真',
      next: '次の写真',
      informationTitle: '情報',
      place: '場所',
      people: '人物',
      guest: 'ゲスト',
      takenByBefore: '',
      takenByAfter: 'が撮影',
      collectibleWearables: 'コレクタブルウェアラブル',
      jumpLabel: '入る',
      jumpIn: (place) => `${place}に入る`,
      close: '閉じる'
    },
    screens: {
      photosAll: 'すべて',
      all: 'すべて',
      wearables: 'ウェアラブル',
      emotes: 'エモート',
      names: '名前',
      lands: 'LAND',
      estates: 'エステート',
      assetsShown: '表示するアセット',
      assetCount: (count) => `アセット ${count} 件`,
      assetsNoun: 'アセット',
      assetsUnavailable: 'アセットは現在表示できません。',
      assetsUnreadable: 'これらのアセットは現在読み込めません。',
      noNamesTitle: 'まだ NAME がありません',
      noNamesSubtitle: 'ユニークな NAME を手に入れて、自分だけのプロフィールにしましょう',
      noAssetsTitle: 'まだアセットがありません',
      noAssetsSubtitle: 'ショップで自分だけのスタイルを作りましょう',
      goToShop: 'ショップへ',
      creationsShown: '表示する作品',
      creationCount: (shown, total) =>
        total > shown ? `${total} 件中 ${shown} 件の作品を表示` : `作品 ${shown} 件`,
      creationsNoun: '作品',
      creationsUnavailable: '作品は現在表示できません。',
      creationsUnreadable: 'これらの作品は現在読み込めません。',
      viewAll: 'すべて表示',
      ownCreationsEmpty: '作成したアイテムはここに表示されます。',
      memberCreationsEmpty: 'このアカウントはまだ何も作成していません。',
      loadingList: (noun) => `${noun}を読み込み中`,
      readingAgain: (noun) => `${noun}を再読み込みしています。`,
      retryFailed: (unreadable) => `${unreadable}再試行に失敗しました。`,
      photosShown: '表示する写真',
      photosPublic: '公開',
      photosPrivate: '非公開',
      privateMark: '非公開',
      photoCount: (shown, total) =>
        total > shown ? `${total} 枚中 ${shown} 枚の写真を表示` : `写真 ${shown} 枚`,
      photosNoun: '写真',
      photosUnavailable: '写真は現在表示できません。',
      loadingPhotos: '写真を読み込み中',
      noPhotosTitle: 'まだ写真がありません',
      noPhotosSubtitle:
        "ワールドに入って思い出を集めましょう！'C' でカメラを開き、スペースキーで撮影できます。",
      memberNoPhotos: 'このメンバーはまだ写真を撮っていません。',
      noPhotoMatch: 'このフィルターに一致する写真はありません。',
      noLoadedPhotos: 'これまでに読み込んだ写真はどれも表示できません。',
      photoPosition: (label, index, total) => `${label}、${total} 枚中 ${index} 枚目`,
      placeCount: (shown, total) =>
        total > shown ? `${total} 件中 ${shown} 件のプレイスを表示` : `プレイス ${shown} 件`,
      favouritesSignIn: 'ログインするとお気に入りを表示できます。',
      signIn: 'ログイン',
      favouritesUnavailable: 'お気に入りは現在表示できません。',
      placesUnavailable: 'プレイスは現在表示できません。',
      nothingSavedTitle: 'まだ保存したプレイスはありません',
      nothingSavedSubtitle:
        'Decentraland のプレイスカードやマップでハートをタップすると、お気に入りに追加できます。ここにすべて表示されます。',
      explorePlaces: 'プレイスを探す',
      memberNoPlaces: 'このメンバーはまだプレイスを登録していません。',
      backToProfile: 'プロフィールに戻る',
      worldEntry: 'World の入口',
      notFoundTitle: 'プロフィールが見つかりません',
      notFoundBody: (address) => `アドレス「${address}」は有効な Ethereum アドレスではありません。`,
      unavailableTitle: 'プロフィールを表示できません',
      unavailableBody:
        '現在このプロフィールを読み込めません。しばらくしてからもう一度お試しください。'
    },
    photos: {
      dateLocale: 'ja-JP',
      photoAt: (place, date) => (date ? `${place}の写真、${date}` : `${place}の写真`),
      shareText: '今まさに @decentraland で開催中。\n\n遊びに来てね 👋',
      linkCopied: 'リンクをコピーしました！',
      copyFallback: '自動でコピーできませんでした。代わりにこのリンクをコピーしてください。',
      downloadStarted: 'ダウンロードを開始しました。',
      downloadFailed: 'この写真をダウンロードできませんでした。もう一度お試しください。'
    }
  }
}

/** The profile's copy in the site's language; English outside a Sites locale provider. */
export function useProfileCopy(): ProfileCopy {
  return profileCopy[useContext(SitesLocaleContext)?.locale ?? 'en']
}
