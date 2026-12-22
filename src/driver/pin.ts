// cua-driver (trycua/cua, MIT) pinned to one release. The sha256s are those of the release's checksums.txt:
// https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.83.0/checksums.txt
export const CUA_DRIVER_VERSION = "0.83.0";
export const CUA_DRIVER_URL = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}`;

export interface DriverAsset {
  readonly file: string;
  readonly sha256: string;
}

const asset = (platform: string, sha256: string): DriverAsset => ({
  file: `cua-driver-rs-${CUA_DRIVER_VERSION}-${platform}`,
  sha256,
});

/** By `${process.platform}-${process.arch}`. */
export const CUA_DRIVER_ASSETS: Readonly<Record<string, DriverAsset>> = {
  "darwin-arm64": asset(
    "darwin-arm64.tar.gz",
    "3ddc3bf0022639b961c868844348532f3daf0cea978f79b4babd2c0a9bca44ff",
  ),
  "darwin-x64": asset(
    "darwin-x86_64.tar.gz",
    "a5ac113562377ed6e7fbffc5927371bc19d980d39ed0821965212150158cfeb0",
  ),
  "linux-x64": asset(
    "linux-x86_64.tar.gz",
    "0712e1c56daf1d152e22d05439608f9848e6ed8e5db39d4d46a0a17d94815b08",
  ),
  "linux-arm64": asset(
    "linux-arm64.tar.gz",
    "87fb16d6170e2d99f22920a9229fa1612b918a9c32b53590ef637e41e759849d",
  ),
  "win32-x64": asset(
    "windows-x86_64.zip",
    "43ccae80c42fcf6b5487ebec813f53e39c14aeb254b10755e0122f080cd2ddc9",
  ),
  "win32-arm64": asset(
    "windows-arm64.zip",
    "ac8643d043351a3df5e2bf72952e0ebc92297117da6731c4b8058a9f6430d108",
  ),
};
