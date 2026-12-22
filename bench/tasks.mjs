// The four tasks of the comparison. Each starts from the same files on the Desktop, is asked for in plain words that name
// no tool, and is graded from the files it leaves behind: no judge, no screenshots, no partial credit.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pass = (detail) => ({ pass: true, detail });
const fail = (detail) => ({ pass: false, detail });

const ORDERS = [
  ["Notebook", 12, 4.5],
  ["Fountain pen", 3, 38],
  ["Ink bottle", 7, 11.25],
  ["Desk lamp", 2, 64.9],
  ["Paper ream", 25, 5.8],
  ["Stapler", 4, 13.25],
  ["Ruler", 18, 1.95],
  ["Whiteboard", 1, 89],
  ["Marker set", 9, 7.4],
  ["File box", 6, 16.75],
];
export const ORDERS_CSV = ["Item,Quantity,Unit price", ...ORDERS.map((row) => row.join(","))]
  .map((row) => `${row}\n`)
  .join("");

/** The cells of the first sheet of an .ods file, as {text, value, formula}. */
function cells(file) {
  const xml = execFileSync("unzip", ["-p", file, "content.xml"], { encoding: "utf8" });
  const sheet = /<table:table [\s\S]*?<\/table:table>/.exec(xml)?.[0] ?? "";
  return [...sheet.matchAll(/<table:table-row[^>]*>([\s\S]*?)<\/table:table-row>/g)].map(
    ([, row]) =>
      [
        ...row.matchAll(/<table:table-cell([^>]*?)(?:\/>|>([\s\S]*?)<\/table:table-cell>)/g),
      ].flatMap(([, attributes, body = ""]) => {
        const attribute = (name) => new RegExp(`${name}="([^"]*)"`).exec(attributes)?.[1];
        const cell = {
          text: body.replace(/<[^>]+>/g, "").trim(),
          value: Number(attribute("office:value")),
          formula: attribute("table:formula"),
        };
        return Array(Math.min(Number(attribute("number-columns-repeated") ?? 1), 20)).fill(cell);
      }),
  );
}

/** A picture as {width, height, at(x, y) → [r, g, b]}. */
function picture(file) {
  const bmp = join(mkdtempSync(join(tmpdir(), "vixi-bench-")), "p.bmp");
  execFileSync("sips", ["-s", "format", "bmp", file, "--out", bmp], { stdio: "ignore" });
  const data = readFileSync(bmp);
  const [start, width, rows] = [data.readUInt32LE(10), data.readInt32LE(18), data.readInt32LE(22)];
  const bytes = data.readUInt16LE(28) / 8;
  const stride = Math.ceil((width * bytes) / 4) * 4;
  const height = Math.abs(rows);
  const at = (x, y) => {
    const i = start + (rows > 0 ? height - 1 - y : y) * stride + x * bytes;
    return [data[i + 2], data[i + 1], data[i]];
  };
  return { width, height, at };
}

const line = ([x0, y0], [x1, y1]) =>
  Array.from({ length: 60 }, (_, i) => [x0 + ((x1 - x0) * i) / 60, y0 + ((y1 - y0) * i) / 60]);
const curve = (p) =>
  Array.from({ length: 120 }, (_, i) => {
    const t = i / 120;
    const w = [(1 - t) ** 3, 3 * t * (1 - t) ** 2, 3 * t * t * (1 - t), t ** 3];
    return [0, 1].map((axis) => p.reduce((sum, point, k) => sum + w[k] * point[axis], 0));
  });
/** The dotted lines of trace.html. */
const OUTLINE = [
  ...line([200, 250], [480, 250]),
  ...line([480, 250], [340, 560]),
  ...line([340, 560], [200, 250]),
  ...curve([
    [700, 480],
    [700, 180],
    [1060, 180],
    [1060, 400],
  ]),
  ...curve([
    [1060, 400],
    [1060, 620],
    [780, 680],
    [700, 480],
  ]),
];
/** A point within each of the two. */
const INSIDE = [
  [340, 350],
  [880, 430],
];

export const TASKS = {
  sheet: {
    title: "Spreadsheet: add a formula column, sort, save",
    apps: "LibreOffice Calc",
    prompt: `The spreadsheet orders.ods is open in LibreOffice Calc. Add a fourth column called Total with a formula in every row that multiplies the quantity by the unit price. Then sort the orders by Total, highest first, and save the file in its own format.`,
    collect: ["orders.ods"],
    grade(dir) {
      const [header, ...rows] = cells(join(dir, "orders.ods")).filter((row) => row[0]?.text);
      if (header?.[3]?.text !== "Total") return fail(`fourth column is "${header?.[3]?.text}"`);
      const wanted = ORDERS.toSorted((a, b) => b[1] * b[2] - a[1] * a[2]);
      if (rows.length !== wanted.length)
        return fail(`${rows.length} orders instead of ${wanted.length}`);
      for (const [i, [item, quantity, price]] of wanted.entries()) {
        const [name, ...numbers] = rows[i];
        if (name.text !== item) return fail(`row ${i + 2} is ${name.text}, not ${item}`);
        const formula = (numbers[2]?.formula ?? "").replaceAll("$", "");
        if (!["B", "C"].every((column) => formula.includes(`.${column}${i + 2}`)))
          return fail(`${item}: "${formula}" does not use its quantity and price`);
        for (const [column, value] of [quantity, price, quantity * price].entries()) {
          if (Math.abs(numbers[column].value - value) > 0.005)
            return fail(`${item}: ${numbers[column].value}, not ${value}`);
        }
      }
      return pass("10 formulas, sorted");
    },
  },
  sources: {
    title: "Two sources: read a PDF and a photo, write a text file",
    apps: "Preview, TextEdit",
    prompt: `Two files are open in Preview: Results.pdf with the start and finish time of every runner, and Clubs.jpg, a photo of a whiteboard that says which club each start number runs for. The empty file podium.txt is open in TextEdit. Write the three runners with the shortest running time (finish minus start) into it, fastest first, one per line, exactly in this form: 1. Name, Club, 38:12. Then save the file.`,
    collect: ["podium.txt"],
    grade(dir) {
      const text = readFileSync(join(dir, "podium.txt"), "utf8")
        .trim()
        .replace(/\s*\n\s*/g, "\n");
      const wanted =
        "1. Lucia Ferrari, Old Town AC, 38:49\n2. Aiko Tanaka, Bay Runners, 38:58\n3. Tom Birch, Hill Striders, 39:42";
      return text === wanted ? pass("3 lines") : fail(JSON.stringify(text.slice(0, 200)));
    },
  },
  dialogs: {
    title: "Menus and dialogs: rotate a picture and export it",
    apps: "Preview",
    prompt: `The picture poster.jpg is open in Preview. Turn it a quarter turn to the right (clockwise), then export it as a PNG file called poster-right.png on the Desktop.`,
    collect: ["poster-right.png"],
    grade(dir) {
      const file = join(dir, "poster-right.png");
      if (!existsSync(file)) return fail("no poster-right.png");
      if (readFileSync(file).readUInt32BE(0) !== 0x89504e47) return fail("not a PNG file");
      const { width, height, at } = picture(file);
      if (width >= height) return fail(`${width}×${height}: not turned`);
      const [r, g, b] = at(width - 20, 20);
      return r > 150 && g < 80 && b < 80 ? pass("turned right") : fail("turned the wrong way");
    },
  },
  canvas: {
    title: "Canvas: trace two outlines with a brush",
    apps: "Krita",
    prompt: `The picture trace.png is open in Krita. It shows two dotted outlines, a triangle and a rounded shape. Trace both with the brush, in black, so that each becomes one closed line. Do not draw anywhere else. Then save the picture as it is, still as trace.png.`,
    collect: ["trace.png"],
    grade(dir) {
      const { width, height, at } = picture(join(dir, "trace.png"));
      if (width !== 1200 || height !== 800) return fail(`${width}×${height} instead of 1200×800`);
      const dark = (x, y) =>
        x >= 0 && y >= 0 && x < width && y < height && Math.max(...at(x, y)) < 130;
      const inked = ([x, y]) => {
        for (let dy = -14; dy <= 14; dy += 2) {
          for (let dx = -14; dx <= 14; dx += 2) {
            if (dark(Math.round(x + dx), Math.round(y + dy))) return true;
          }
        }
        return false;
      };
      const covered = OUTLINE.filter(inked).length / OUTLINE.length;
      // A line is closed when paint poured outside it does not get in. Cells of 4×4 pixels forgive a gap nobody sees.
      const cell = 4;
      const [columns, rows] = [width / cell, height / cell];
      const reached = new Uint8Array(columns * rows);
      const wall = (x, y) => {
        for (let i = 0; i < cell * cell; i++) {
          if (dark(x * cell + (i % cell), y * cell + Math.floor(i / cell))) return true;
        }
        return false;
      };
      for (const queue = [[0, 0]]; queue.length > 0;) {
        const [x, y] = queue.pop();
        if (x < 0 || y < 0 || x >= columns || y >= rows) continue;
        if (reached[y * columns + x] || wall(x, y)) continue;
        reached[y * columns + x] = 1;
        queue.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
      }
      const closed = INSIDE.filter(
        ([x, y]) => !reached[Math.floor(y / cell) * columns + Math.floor(x / cell)],
      ).length;
      let [ink, stray] = [0, 0];
      for (let y = 0; y < height; y += 3) {
        for (let x = 0; x < width; x += 3) {
          if (!dark(x, y)) continue;
          ink += 1;
          if (!OUTLINE.some(([px, py]) => Math.hypot(px - x, py - y) < 30)) stray += 1;
        }
      }
      const off = ink === 0 ? 0 : stray / ink;
      const detail = `${closed} of 2 lines closed, ${Math.round(covered * 100)}% of the outline traced, ${Math.round(off * 100)}% of the ink elsewhere`;
      return closed === 2 && covered >= 0.95 && off <= 0.05 ? pass(detail) : fail(detail);
    },
  },
};
