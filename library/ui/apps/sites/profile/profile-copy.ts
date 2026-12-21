import { useContext } from 'react'
import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'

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
  moreActions: string
  shareProfile: string
  profileLinkCopied: string
  linkCopyFailed: string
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
}

export const profileCopy: Record<SitesLocale, ProfileCopy> = {
  en: {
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
    moreActions: 'More actions',
    shareProfile: 'Share profile',
    profileLinkCopied: 'Profile link copied',
    linkCopyFailed: "Couldn't copy the link",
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
    }
  },
  es: {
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
    moreActions: 'Más acciones',
    shareProfile: 'Compartir perfil',
    profileLinkCopied: 'Enlace del perfil copiado',
    linkCopyFailed: 'No se pudo copiar el enlace',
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
    }
  },
  fr: {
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
    moreActions: "Plus d'actions",
    shareProfile: 'Partager le profil',
    profileLinkCopied: 'Lien du profil copié',
    linkCopyFailed: 'Impossible de copier le lien',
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
    }
  },
  zh: {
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
    moreActions: '更多操作',
    shareProfile: '分享个人资料',
    profileLinkCopied: '已复制个人资料链接',
    linkCopyFailed: '无法复制链接',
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
    }
  },
  ko: {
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
    moreActions: '더 보기',
    shareProfile: '프로필 공유',
    profileLinkCopied: '프로필 링크를 복사했습니다',
    linkCopyFailed: '링크를 복사할 수 없습니다',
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
    }
  },
  ja: {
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
    moreActions: 'その他の操作',
    shareProfile: 'プロフィールを共有',
    profileLinkCopied: 'プロフィールのリンクをコピーしました',
    linkCopyFailed: 'リンクをコピーできませんでした',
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
    }
  }
}

/** The profile's copy in the site's language; English outside a Sites locale provider. */
export function useProfileCopy(): ProfileCopy {
  return profileCopy[useContext(SitesLocaleContext)?.locale ?? 'en']
}
