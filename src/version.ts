import manifest from "../package.json" with { type: "json" };

export const VERSION = manifest.version;
/** Bumped when safety-critical daemon/native capabilities change within the same package version. */
export const DAEMON_PROTOCOL = 2;
