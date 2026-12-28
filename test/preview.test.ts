import { existsSync, readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";

const OTHER = "../vixi-chrome/src/preview";

// Both repositories can be used without the other, so each has the preview. It is written in vixi-chrome, with its tests.
it.skipIf(!existsSync(OTHER))("is the preview of vixi-chrome", () => {
  for (const file of readdirSync(OTHER)) {
    expect(readFileSync(`src/preview/${file}`, "utf8"), file).toBe(
      readFileSync(`${OTHER}/${file}`, "utf8"),
    );
  }
});
