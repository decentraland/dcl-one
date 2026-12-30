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
  /** Another publish put this version in place of the last one from this computer. */
  replacedRecorded: boolean;
};

/**
 * How a scene compares with what is live where it was last published:
 * - `published`: live, and the same as the local scene.
 * - `changed`: live as last published from this computer, and the local scene changed since.
 * - `replaced`: another publish took its place, and it differs from the local scene.
 * - `different`: live and different, with no record of the publish to tell which side changed.
 * - `unverified`: published from this computer, but the content server could not be asked.
 */
export type PublishStatusKind = 'published' | 'changed' | 'replaced' | 'different' | 'unverified';

export type PublishStatus = {
  kind: PublishStatusKind;
  /** The World's name, or the base parcel in Genesis City. */
  place: string;
  publishedAt: number;
  /** The title and deployer of the scene that took its place. */
  title?: string;
  deployer?: string;
};
