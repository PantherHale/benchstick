/**
 * Product naming in ONE place.
 *
 * New code (P8 onwards) takes every user-visible name, folder, environment
 * variable and file prefix from here, so a future rename is a change to this
 * file plus the older strings found by `grep -rni benchstick src`.
 */
export const BRAND = Object.freeze({
  /** Name shown in text and HTML. */
  productName: 'Benchstick',
  /** Command name (package.json "bin"). */
  cliName: 'benchstick',
  /** npm package name. */
  packageName: 'benchstick',
  /** Folder under the home directory: ~/.benchstick */
  homeDirName: '.benchstick',
  /** Prefix of environment variables: BENCHSTICK_HOME, BENCHSTICK_BIN... */
  envPrefix: 'BENCHSTICK_',
  /** Short id used in machine-readable payloads and badge labels. */
  slug: 'benchstick',
});

export const envVar = (name: string): string => `${BRAND.envPrefix}${name}`;
