import type { SitesLocale } from "@dcl/one-ui";

type Copy = {
  hub: string;
  description: (section: string) => string;
  collections: string;
  collection: string;
  editor: string;
  curation: string;
  livePreview: string;
};

const copy: Record<SitesLocale, Copy> = {
  en: {
    hub: "Creator Hub",
    description: (section) => `${section} in Decentraland’s Creator Hub. Create and manage scenes, wearables, emotes, and virtual experiences.`,
    collections: "Collections",
    collection: "Collection",
    editor: "Item editor",
    curation: "Curation",
    livePreview: "Live preview",
  },
  es: {
    hub: "Creator Hub",
    description: (section) => `${section} en el Creator Hub de Decentraland. Crea y administra escenas, wearables, emotes y experiencias virtuales.`,
    collections: "Colecciones",
    collection: "Colección",
    editor: "Editor de ítems",
    curation: "Curaduría",
    livePreview: "Vista previa en vivo",
  },
  fr: {
    hub: "Creator Hub",
    description: (section) => `${section} dans le Creator Hub de Decentraland. Créez et gérez des scènes, des wearables, des emotes et des expériences virtuelles.`,
    collections: "Collections",
    collection: "Collection",
    editor: "Éditeur d’objets",
    curation: "Curation",
    livePreview: "Aperçu en direct",
  },
  zh: {
    hub: "创作者中心",
    description: (section) => `Decentraland 创作者中心的${section}。创建并管理场景、可穿戴物品、表情动作和虚拟体验。`,
    collections: "系列",
    collection: "系列详情",
    editor: "物品编辑器",
    curation: "审核",
    livePreview: "实时预览",
  },
  ko: {
    hub: "크리에이터 허브",
    description: (section) => `Decentraland 크리에이터 허브의 ${section}. 장면, 웨어러블, 이모트, 가상 경험을 만들고 관리하세요.`,
    collections: "컬렉션",
    collection: "컬렉션 상세",
    editor: "아이템 에디터",
    curation: "큐레이션",
    livePreview: "실시간 미리보기",
  },
  ja: {
    hub: "クリエイターハブ",
    description: (section) => `Decentraland クリエイターハブの${section}。シーン、ウェアラブル、エモート、バーチャル体験を作成・管理できます。`,
    collections: "コレクション",
    collection: "コレクション詳細",
    editor: "アイテムエディター",
    curation: "キュレーション",
    livePreview: "ライブプレビュー",
  },
};

export type CreatorsPageName = Exclude<keyof Copy, "hub" | "description">;

export function creatorHubMeta(section: string, locale: SitesLocale = "en") {
  const { hub, description } = copy[locale];
  return [
    { title: `${section} \u{2014} ${hub} | Decentraland` },
    { name: "description", content: description(section) },
  ];
}

/** The head of a localized creators page. */
export function creatorsPageMeta(page: CreatorsPageName, locale: SitesLocale) {
  return creatorHubMeta(copy[locale][page], locale);
}
