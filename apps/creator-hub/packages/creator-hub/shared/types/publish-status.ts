import type { ContentMapping } from '@dcl/schemas/dist/misc/content-mapping';

/** Hashes that tell whether a scene's code is still the one a publish was built from. */
export type CodeFingerprint = {
  /** Of every TypeScript file of the scene. */
  source: string;
  /** Of the bundle they compiled to, as content servers hash it. */
  bundle: string;
};

/** A version of a scene that is live, to compare the local one with. */
export type PublishedVersion = {
  content: ContentMapping[];
  /** Where the content server serves each file, by hash. */
  contentsUrl: string;
  publishedAt: number;
  /** The fingerprint kept of the last publish from this computer. */
  code?: CodeFingerprint;
  /** This is the last publish from this computer, and not one from elsewhere. */
  isRecorded: boolean;
};

/** `unknown`: nothing seen differs, but its code or its files could not be compared. */
export type PublishComparison = 'same' | 'different' | 'unknown';

/**
 * How a scene compares with what is live where it was last published:
 * - `published`: live, and the same as the local scene.
 * - `changed`: live as last published from this computer, and the local scene changed since.
 * - `replaced`: another publish took its place, and it differs from the local scene.
 * - `different`: live and different, with no record of the publish to tell which side changed.
 * - `unverified`: published, but it could not be told what is live or whether it differs.
 */
export type PublishStatusKind = 'published' | 'changed' | 'replaced' | 'different' | 'unverified';

export type PublishStatus = {
  kind: PublishStatusKind;
  /** The World's name, or the base parcel in Genesis City. */
  place: string;
  publishedAt: number;
  /** An `unverified` scene that is live, and could not be compared. */
  isLive?: boolean;
  /** The title and deployer of the scene that took its place. */
  title?: string;
  deployer?: string;
};
