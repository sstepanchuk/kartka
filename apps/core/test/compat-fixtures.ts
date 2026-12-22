// Values a live deployment carries across the move to one Worker and two hosts (decisions Q92-Q98), minted on
// 2026-12-22 by the two-Worker code (git HEAD before the rework) with the fixed test keys of vitest.config.ts. They are
// written out, not computed, so a change to any token format or MAC message fails compat.test.ts.

export const FIXTURE = {
  link: "Lnk0_-9z.6EEjl259whS4eVSlK5SSog",
  owner: "oMid0_-9z.4000000000.W20hSS_tHE7jcHpk6dqGbg",
  content: "4000000000.nqai6ebSn88ideuotv_9vQ",
  view: "vmMid0_-9z.4000000000.q8uRjryUjFDzq39z7_VBwQ",
  /** The MAC of IMAGE_URL under K_IMAGE. */
  imageMac: "EfTp5i8oOjFvvbWsj3Y0ow",
} as const;
export const IMAGE_URL = "https://pics.example.org/cat.png";
/** The old image host's path for IMAGE_URL, exactly as pages made before the move hold it: `/<mac>/<b64url>`. */
export const LEGACY_IMAGE_PATH = "/EfTp5i8oOjFvvbWsj3Y0ow/aHR0cHM6Ly9waWNzLmV4YW1wbGUub3JnL2NhdC5wbmc";
