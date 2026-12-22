// cua-driver (trycua/cua, MIT) pinned to one release. sha256s are copied from the release's checksums.txt:
// https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.77.1/checksums.txt
export const CUA_DRIVER_VERSION = "0.77.1";
export const CUA_DRIVER_URL_BASE = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${CUA_DRIVER_VERSION}`;

export interface DriverAsset {
  readonly file: string;
  readonly sha256: string;
}

/** Keyed by `${process.platform}-${process.arch}`. */
export const CUA_DRIVER_ASSETS: Readonly<Record<string, DriverAsset>> = {
  "darwin-arm64": {
    file: `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-arm64.tar.gz`,
    sha256: "ee656649ed2a7b1cfaec9126f0ec2be41e9d94445fb15019c6e8ede2637a89a3",
  },
  "darwin-x64": {
    file: `cua-driver-rs-${CUA_DRIVER_VERSION}-darwin-x86_64.tar.gz`,
    sha256: "bcd19f99aa2d7116b220005f381d690d74078f7cd376a34dc85acb6346b5fc0e",
  },
  "linux-x64": {
    file: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-x86_64.tar.gz`,
    sha256: "e4d88ed3a577575c322c10cd0474d5cbb807a7038f1ce6c103f4edb318863c3e",
  },
  "linux-arm64": {
    file: `cua-driver-rs-${CUA_DRIVER_VERSION}-linux-arm64.tar.gz`,
    sha256: "a43056d2e05bcfecdea91ddbe1a11fb84e04f1704720e5f1aaa2c2d03baff999",
  },
  "win32-x64": {
    file: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-x86_64.zip`,
    sha256: "196df982778c279aada0cc74b38b947110c14e8fd345d02bab03c7a27f92506d",
  },
  "win32-arm64": {
    file: `cua-driver-rs-${CUA_DRIVER_VERSION}-windows-arm64.zip`,
    sha256: "8948e06279c1c42bcf8b29b6205bf7bdb92f7f6dd1b341800a78b2c3241b54c2",
  },
};

export function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}
