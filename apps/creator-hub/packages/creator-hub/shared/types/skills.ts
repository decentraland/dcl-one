export type SkillsUpdateStatus = {
  installed: boolean;
  // An install (no copy yet) or update (behind decentraland/sdk-skills main) is due, and
  // GitHub can be reached to run it now.
  outdated: boolean;
};
