# How Vixi compares with other Mac control servers

<a name="four-tasks"></a>

## Results

On December 22, 2026, Gemini Helium passed 12/12 trials with each setup — Vixi 2.0.0,
cua-driver 0.83.0 (default and full) and Peekaboo 4.10.0. One Peekaboo canvas run hit the
600 s limit, but its files passed.

This is the latest full [benchmark](../bench). Vixi has since changed foreground clicks and
per-step checks and upgraded to cua-driver 0.84.1.

**Seconds / calls**, median (range) across three trials.

| Task                                      |                       Vixi |                 cua-driver |            cua-driver full |                   Peekaboo |
| ----------------------------------------- | -------------------------: | -------------------------: | -------------------------: | -------------------------: |
| Spreadsheet formula column, sort, save    |    80 (74–87) / 11 (11–12) |  101 (99–171) / 17 (15–23) | 174 (159–292) / 37 (31–39) | 177 (168–197) / 36 (36–42) |
| PDF and photo to text file                |       49 (45–58) / 8 (6–8) |    60 (55–63) / 11 (11–11) |     59 (45–63) / 11 (9–11) |    70 (65–75) / 16 (15–17) |
| Rotate/export image via menus and dialogs |       45 (37–46) / 6 (5–6) |  122 (91–176) / 19 (17–23) |  141 (94–199) / 28 (21–36) |  125 (98–170) / 35 (31–38) |
| Trace two outlines with a brush           | 244 (202–318) / 13 (13–21) | 359 (207–415) / 30 (21–40) | 489 (269–575) / 56 (32–92) | 461 (428–600) / 88 (66–89) |

| Median (range) or total |                Vixi |          cua-driver |     cua-driver full |            Peekaboo |
| ----------------------- | ------------------: | ------------------: | ------------------: | ------------------: |
| Seconds in tools        |     19.3 (8.4–31.2) |     22.2 (5.9–87.8) |     29.9 (8.9–75.4) |    33.0 (12.2–83.3) |
| Tokens                  |   238k (106k–1469k) |   891k (354k–3948k) |  1644k (263k–8155k) | 1922k (402k–10578k) |
| API cost                | $0.13 ($0.07–$0.56) | $0.25 ($0.14–$0.84) | $0.38 ($0.11–$1.35) | $0.42 ($0.15–$1.57) |
| Failed calls            |                   9 |                  54 |                  35 |                  69 |
| Trials losing focus     |                6/12 |               12/12 |                8/12 |               12/12 |
| Seconds without focus   |                23.0 |             1,134.0 |               922.0 |             1,908.8 |
| Pointer jumps           |                   0 |               1,447 |                 706 |                  16 |

Vixi needed fewer calls on every task, with similar time inside tools to cua-driver. Caching
narrowed the cost gap. PDF and photo medians were within 21 seconds.

## While somebody types

| Nonstop typing, median (range) or total |                  Vixi |          cua-driver |     cua-driver full |            Peekaboo |
| --------------------------------------- | --------------------: | ------------------: | ------------------: | ------------------: |
| **User keystrokes preserved**           |             **99.7%** |                 47% |                 79% |                 22% |
| Keys lost / sent                        |              12/3,805 |           568/1,062 |           437/2,087 |         1,146/1,470 |
| Tasks finished                          | 0/3 (yielded to user) |    3/3 (took focus) |    3/3 (took focus) |    3/3 (took focus) |
| Trials losing focus                     |                   0/3 |                 3/3 |                 3/3 |                 3/3 |
| Seconds without focus                   |                   0.0 |               189.4 |               144.6 |               381.6 |
| Pointer jumps                           |                     0 |                   0 |                   0 |                   4 |
| Failed calls                            |                    43 |                  16 |                  16 |                  27 |
| Seconds in tools                        |    319.3 (98.9–371.2) |    20.6 (19.9–29.6) |    35.8 (28.0–36.5) |    26.2 (19.7–41.5) |
| Tokens                                  |     710k (203k–1680k) |    508k (456k–825k) | 1808k (1015k–1919k) | 1798k (1372k–3686k) |
| API cost                                |   $0.32 ($0.14–$0.49) | $0.19 ($0.17–$0.26) | $0.42 ($0.29–$0.44) | $0.39 ($0.32–$0.68) |

A script typed three keys a second throughout the dialog task. Vixi never got the 1.5 s pause
needed to choose the export format. The others took focus after 21–74 s, losing 21–78% of input.

Twice Vixi finished the other steps and reported the block without saving in the wrong format.
The third run timed out with an empty answer. Ten keys went missing while a menu was open.
The other two were final keystrokes, which the script can miss once per trial on any server.

### The menu fix in 2.0.1

A separate Save menu test lost 56/111 keys in 2.0.0. With key forwarding in 2.0.1,
6/521 were lost across 24 menus, one on opening and five at shutdown. Raw data is unpublished.

## Which one to use

- **Vixi** for sharing a macOS, Windows or Linux desktop with agents, visible overlays/cursors,
  strict zero-cursor/zero-keyboard-steal defaults and handoffs.
- **cua-driver** for custom tools, browser attachment, recording or scripts.
- **Peekaboo** for its CLI, built-in agent and access to the macOS Dock, menu bar and Spaces.

<a name="reading-a-window"></a>

## Read and tool-list size

**Vixi v2.0.0 benchmark** (`o200k_base`). Read sizes exclude pictures.

| Window, in tokens     | Vixi 2.0.0 | cua-driver | cua-driver full | Peekaboo |
| --------------------- | ---------: | ---------: | --------------: | -------: |
| Calc, 11 rows         |        811 |      2,445 |           2,638 |    3,669 |
| Preview, one-page PDF |        315 |      1,699 |           1,768 |    3,676 |
| TextEdit, short text  |         87 |        404 |             443 |      599 |
| Finder, 5 files       |        386 |      1,648 |           2,103 |    3,569 |
| Krita, picture        |      1,253 |      2,769 |           4,268 |    4,693 |

Vixi [compacts rows](ARCHITECTURE.md#8-small-reads) and omits positions and raw IDs.
cua-driver prints each cell separately. Peekaboo includes positions and sizes.

<a name="the-tool-list"></a>

| Per model request      | Tools | Tokens including instructions |
| ---------------------- | ----: | ----------------------------: |
| Vixi 2.0.0             |     7 |                         1,358 |
| cua-driver 0.83.0      |     4 |                         1,790 |
| cua-driver 0.83.0 full |    60 |                        27,500 |
| Peekaboo 4.10.0        |    26 |                        14,088 |

## Method

We wrote Vixi and [the tasks and graders](../bench/tasks.mjs). Only Vixi got fixes based on
these tasks. [Results](../bench/results) cover one Mac, one model and three trials per task.

- Trials ran in random order, two at a time, on an M5 Max MacBook Pro (600 s limit). Each used
  a fresh copy of the same macOS VM. [A script](../bench/vm/user.swift) tracked focus and pointer
  jumps from its front window.
- Identical tool-neutral prompts, each server's instructions and setup permissions. No shell or
  workspace tools. Gemini could read CLI-generated schemas and screenshots only.
- We enabled foreground access for cua-driver (`--foreground`) and Peekaboo (`--allow-foreground`),
  both off by default. They could leave windows in front. Full cua-driver uses `delivery_mode` per call.
  Fresh VMs needed `CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1` for cua-driver screenshots.
- API totals include input, cached input and output at [that day's prices](https://aistudio.google.com/docs/pricing).

## Run it yourself

<details>
<summary>VM setup, commands and overwrite warnings</summary>

**API calls cost money. Use a fresh `--out` folder.** The default `trials.jsonl` already
contains all 60 IDs, so reruns skip them even across versions. `bench:reads` and `bench:schema`
overwrite `bench/results` files. Restore them with Git. Update fixed version labels in [systems.mjs](../bench/systems.mjs).

**Host** — Apple silicon Mac, [Tart](https://tart.run), Node 22+, Apple command line tools,
Chrome (or `CHROME` pointing to Chromium) and Google's `agy` command line tool, signed in.
Alternatively, use `claude` with `--model` set to a Claude model. Its parser omits `toolSeconds`
and `report.mjs` uses Gemini prices.

**macOS guest** — SIP off for direct permission database writes, signed-in sudo user, Tart guest
agent with Accessibility and Screen Recording (also used by Peekaboo), Homebrew Node 24,
LibreOffice and Krita.

1. Run `node bench/build.mjs <share>` to populate `<share>/bench`.
2. Put npm packages in `<share>/bench/npm` and unpack cua-driver into `<share>/bench/cua`.
   Follow [install.sh](../bench/vm/install.sh) for filenames.
3. Mount `<share>` as `share`, boot the image and run `install.sh` once inside it.
4. Run on the host.

```sh
npm run bench -- --image <image> --share <share> --out <results>
npm run bench -- --image <image> --share <share> --out <results> --typing 3 --tasks dialogs
npm run bench:reads -- --image <image> --share <share>
npm run bench:schema -- <running vm>
cp bench/results/reads.json bench/results/schema.json <results>/
node bench/report.mjs <results>
```

</details>
