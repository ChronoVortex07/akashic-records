import type { InstalledBuild } from './update/updater';

/** The release this bundle was built as (null for development builds). Injected at build time. */
export const INSTALLED_BUILD: InstalledBuild | null = __LS_RELEASE__;
export const RELEASE_PUBLIC_KEY: string = __LS_RELEASE_PUBKEY__;
