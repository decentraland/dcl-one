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
    logout: 'Logout'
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
    logout: 'Cerrar sesión'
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
    logout: 'Se déconnecter'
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
    logout: '退出登录'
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
    logout: '로그아웃'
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
    logout: 'ログアウト'
  }
}

/** The profile's copy in the site's language; English outside a Sites locale provider. */
export function useProfileCopy(): ProfileCopy {
  return profileCopy[useContext(SitesLocaleContext)?.locale ?? 'en']
}
