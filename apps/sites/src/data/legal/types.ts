import type { LegalBlock, LegalSection, LegalTocEntry } from "@dcl/one-ui";

export type {
  LegalBlock,
  LegalInline,
  LegalLink,
  LegalSection,
  LegalTocEntry,
} from "@dcl/one-ui";

export type LegalKey =
  | "brand"
  | "content"
  | "creatorFund"
  | "ethics"
  | "rewards"
  | "credits"
  | "security"
  | "privacy"
  | "referral"
  | "terms";

export type LegalDocument = {
  key: LegalKey;
  slug: string;
  title: string;
  pageTitle: string;
  toc: readonly LegalTocEntry[];
  intro: readonly LegalBlock[];
  sections: readonly LegalSection[];
  cta?: { href: string; target?: string; rel?: string; label: string };
};
