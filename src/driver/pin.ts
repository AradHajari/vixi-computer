// cua-driver (trycua/cua, MIT) pinned to one release. The sha256s are those of the release's checksums.txt:
// https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/checksums.txt
export const CUA_DRIVER_VERSION = "0.84.1";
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
    "7e5dafe638814366f8d97bdb59eafbe06a5791503e05972e62941b68f13270a2",
  ),
  "darwin-x64": asset(
    "darwin-x86_64.tar.gz",
    "5c71fc771ea2ab9b7928ca2807438fc9b4dbb152ab836f5d2a3c6eb5015951f1",
  ),
  "linux-x64": asset(
    "linux-x86_64.tar.gz",
    "59ce8d6038857b7302a50a76ad61465b016dfe82d57122f0a139bbbe6b01f216",
  ),
  "linux-arm64": asset(
    "linux-arm64.tar.gz",
    "2626334f8e5611b6f77cb0693cfc6988e1955ff599beae4b1b629e07c3958adb",
  ),
  "win32-x64": asset(
    "windows-x86_64.zip",
    "73c012fa4b560ea4a7da4e506af82f18ed4fe64614b4f92f47a961cd9a749b3c",
  ),
  "win32-arm64": asset(
    "windows-arm64.zip",
    "141d96162da4caff4860d029545619b81db9a57f7efcb45784cae5d47ee462f3",
  ),
};
