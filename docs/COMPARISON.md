# How Vixi compares with other Mac control servers

Vixi Computer Use 2.0.0, cua-driver 0.83.0 and Peekaboo 4.10.0, measured on December 22, 2026.

**These are results for Vixi 2.0.0.** The repository has no full benchmark of a later version. Vixi
has since changed how it clicks in front and what it checks before each step, and it now uses
cua-driver 0.84.1. So take the numbers as a record of that day. The scripts are in
[`bench/`](../bench) and the data is in [`bench/results/`](../bench/results).

- [Four tasks](#four-tasks)
- [While somebody types](#while-somebody-types)
- [Reading a window](#reading-a-window)
- [The tool list](#the-tool-list)
- [Method and limits](#method)
- [Run it yourself](#run-it-yourself)
- [Which one to use](#which-one-to-use)

## Four tasks

The same agent, Gemini Helium, did each task three times with each server. Every trial started in a
fresh copy of the same macOS VM, with another window in front. A script graded the files the agent
left behind.

Vixi is built on cua-driver, so the difference between those two is what Vixi adds or costs.
cua-driver is listed twice, with its default tools and with its full tool list.

All servers passed all trials. One Peekaboo trial on the canvas was still running when its 600
seconds were up, and its files passed.

| Passed                                                 | Vixi 2.0.0 | cua-driver 0.83.0 | cua-driver 0.83.0, full tool list | Peekaboo 4.10.0 |
| ------------------------------------------------------ | ---------: | ----------------: | --------------------------------: | --------------: |
| Spreadsheet: add a formula column, sort, save          |        3/3 |               3/3 |                               3/3 |             3/3 |
| Two sources: read a PDF and a photo, write a text file |        3/3 |               3/3 |                               3/3 |             3/3 |
| Menus and dialogs: rotate a picture and export it      |        3/3 |               3/3 |                               3/3 |             3/3 |
| Canvas: trace two outlines with a brush                |        3/3 |               3/3 |                               3/3 |             3/3 |
| **All**                                                |  **12/12** |         **12/12** |                         **12/12** |       **12/12** |

| Seconds, median (range); calls                         |                Vixi 2.0.0 |         cua-driver 0.83.0 | cua-driver 0.83.0, full tool list |           Peekaboo 4.10.0 |
| ------------------------------------------------------ | ------------------------: | ------------------------: | --------------------------------: | ------------------------: |
| Spreadsheet: add a formula column, sort, save          |    80 (74–87); 11 (11–12) |  101 (99–171); 17 (15–23) |         174 (159–292); 37 (31–39) | 177 (168–197); 36 (36–42) |
| Two sources: read a PDF and a photo, write a text file |       49 (45–58); 8 (6–8) |    60 (55–63); 11 (11–11) |             59 (45–63); 11 (9–11) |    70 (65–75); 16 (15–17) |
| Menus and dialogs: rotate a picture and export it      |       45 (37–46); 6 (5–6) |  122 (91–176); 19 (17–23) |          141 (94–199); 28 (21–36) |  125 (98–170); 35 (31–38) |
| Canvas: trace two outlines with a brush                | 244 (202–318); 13 (13–21) | 359 (207–415); 30 (21–40) |         489 (269–575); 56 (32–92) | 461 (428–600); 88 (66–89) |

| All trials                                       |          Vixi 2.0.0 |   cua-driver 0.83.0 | cua-driver 0.83.0, full tool list |     Peekaboo 4.10.0 |
| ------------------------------------------------ | ------------------: | ------------------: | --------------------------------: | ------------------: |
| Seconds in the tools per trial, median (range)   |     19.3 (8.4–31.2) |     22.2 (5.9–87.8) |                   29.9 (8.9–75.4) |    33.0 (12.2–83.3) |
| Tool calls that failed                           |                   9 |                  54 |                                35 |                  69 |
| Tokens per trial, median (range)                 |   238k (106k–1469k) |   891k (354k–3948k) |                1644k (263k–8155k) | 1922k (402k–10578k) |
| API cost per trial, median (range)               | $0.13 ($0.07–$0.56) | $0.25 ($0.14–$0.84) |               $0.38 ($0.11–$1.35) | $0.42 ($0.15–$1.57) |
| Trials in which another window came to the front |                6/12 |               12/12 |                              8/12 |               12/12 |
| Seconds the person's window was not in front     |                23.0 |              1134.0 |                             922.0 |              1908.8 |
| Times the pointer moved by itself                |                   0 |                1447 |                               706 |                  16 |

What stands out:

- **Vixi needed the fewest calls.** That is most of why it had the fastest median in all four tasks.
  Its time inside the tools was close to cua-driver's.
- **It used about a quarter of cua-driver's tokens** in the median, and cost about half as much. The
  gap in cost is smaller because most tokens come from the cache.
- **It gave the front back.** Another window was in front in 6 of its 12 trials, for 23 seconds in
  total. With the others that was 15 to 32 minutes. Their options allow them to leave an app in
  front.
- **On short reads there is little difference.** In the task with two sources, all medians are
  within 21 seconds.

## While somebody types

This is the dialog task again, three times per server, with **a program that types three keys a
second and never pauses**. No real person types like that. It is the worst case for a tool that
waits for a pause.

| Passed                                            | Vixi 2.0.0 | cua-driver 0.83.0 | cua-driver 0.83.0, full tool list | Peekaboo 4.10.0 |
| ------------------------------------------------- | ---------: | ----------------: | --------------------------------: | --------------: |
| Menus and dialogs: rotate a picture and export it |        0/3 |               3/3 |                               3/3 |             3/3 |
| **All**                                           |    **0/3** |           **3/3** |                           **3/3** |         **3/3** |

| All trials                                       |          Vixi 2.0.0 |   cua-driver 0.83.0 | cua-driver 0.83.0, full tool list |     Peekaboo 4.10.0 |
| ------------------------------------------------ | ------------------: | ------------------: | --------------------------------: | ------------------: |
| Seconds in the tools per trial, median (range)   |  319.3 (98.9–371.2) |    20.6 (19.9–29.6) |                  35.8 (28.0–36.5) |    26.2 (19.7–41.5) |
| Tool calls that failed                           |                  43 |                  16 |                                16 |                  27 |
| Tokens per trial, median (range)                 |   710k (203k–1680k) |    508k (456k–825k) |               1808k (1015k–1919k) | 1798k (1372k–3686k) |
| API cost per trial, median (range)               | $0.32 ($0.14–$0.49) | $0.19 ($0.17–$0.26) |               $0.42 ($0.29–$0.44) | $0.39 ($0.32–$0.68) |
| Trials in which another window came to the front |                 0/3 |                 3/3 |                               3/3 |                 3/3 |
| Seconds the person's window was not in front     |                 0.0 |               189.4 |                             144.6 |               381.6 |
| Times the pointer moved by itself                |                   0 |                   0 |                                 0 |                   4 |
| Keys lost                                        |          12 of 3805 |         568 of 1062 |                       437 of 2087 |        1146 of 1470 |

**Vixi finished none of the three trials, and 99.7% of the keys arrived.** Choosing the file format
only works in front. Vixi waits for a pause of 1.5 seconds before it takes the front, and this
typist never makes one. In two of the three trials the agent did the rest, didn't save the wrong
format, and reported what was blocked; the third trial timed out with an empty answer.

The other servers took the front during the trial (first taking focus 21 to 74 seconds in) and
finished all three trials. In return, 21 to 78% of the keys never arrived in the typist's window.
Which is better depends on whether you are at the Mac.

Of Vixi's 12 lost keys, 10 are from one trial in which the agent had a menu open for a few seconds.
The other two were the last key of a trial, which may not register before the typing program is
stopped. That can happen once per trial with every server.

### The menu fix in 2.0.1

Menus in macOS's Save dialog can take the keyboard from the window in front. Version 2.0.1 sends
those keys back. In a separate test, somebody typed while an agent opened such a menu again and
again:

| Version | Keys lost |
| ------- | --------: |
| 2.0.0   | 56 of 111 |
| 2.0.1   |  6 of 521 |

The 2.0.1 run had 24 menus. One key was lost as a menu opened, and five at the end as the script was
stopped. This test covers only the menu problem. Its raw data is not in the repository, and the
four tasks were not run again.

## Reading a window

The text each server returns for the same window, in tokens (`o200k_base`). Pictures are left out.

| Tokens                                      | Vixi Computer Use | cua-driver | cua-driver, full tool list | Peekaboo |
| ------------------------------------------- | ----------------: | ---------: | -------------------------: | -------: |
| A spreadsheet of 11 rows (LibreOffice Calc) |               811 |      2,445 |                      2,638 |    3,669 |
| A PDF with one page (Preview)               |               315 |      1,699 |                      1,768 |    3,676 |
| A short text (TextEdit)                     |                87 |        404 |                        443 |      599 |
| A folder of 5 files (Finder)                |               386 |      1,648 |                      2,103 |    3,569 |
| A picture in a painting app (Krita)         |             1,253 |      2,769 |                      4,268 |    4,693 |

Vixi writes a table row on one line and leaves out empty cells, positions and identifiers.
cua-driver has a line for every cell. Peekaboo adds the position and size of everything, which is
useful if you need them. After steps, Vixi returns only what changed.

## The tool list

Every request to the model carries the server's tool list and instructions. Counted with the same
tokenizer:

|                                   | Tools | Tokens |
| --------------------------------- | ----: | -----: |
| Vixi Computer Use 2.0.0           |     7 |  1,358 |
| cua-driver 0.83.0                 |     4 |  1,790 |
| cua-driver 0.83.0, full tool list |    60 | 27,500 |
| Peekaboo 4.10.0                   |    26 | 14,088 |

## Method

- **Same start.** All servers ran in the same VM image, with the permissions their setup asks for
  and their own instructions. The prompt was the same and named no tool. The agent had no shell
  access and no workspace file tools (Gemini was only allowed to read CLI-generated tool schemas and
  screenshots).
- **Same rights.** cua-driver and Peekaboo refuse by default what needs the front window. Vixi may
  take it during a pause, so the others ran with the option that allows it (`--foreground`,
  `--allow-foreground`). In cua-driver's full tool list the agent asks for it in the call
  (`delivery_mode`). cua-driver also needed `CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1` to take
  screenshots in a new VM.
- **Order.** The trials ran in random order, two at a time, on a MacBook Pro (M5 Max), for at most
  600 seconds each.
- **The person is a program** ([`user.swift`](../bench/vm/user.swift)). It keeps its own window in
  front and notes when another one takes its place or the pointer moves by itself.
- **Tokens** are what the model's API reported: input, cached input and output. Costs use the
  [list prices](https://aistudio.google.com/docs/pricing) of that day.

Keep in mind:

- **Three trials are few.** One failure or a few seconds can be chance. The ranges in brackets show
  the spread.
- **It is one model on one computer with four tasks.** Another model may do better with another
  server.
- **We made the tasks and one of the tools.** We also ran these tasks while building Vixi and fixed
  what went wrong, which nobody did for the others. Your own tasks will tell you more. The
  [four here](../bench/tasks.mjs) are easy to copy.

## Run it yourself

This takes some preparation, and the agent's API use costs money.

**On the host**

- a Mac with Apple silicon and [tart](https://tart.run)
- Node.js 22 or newer, Apple's command line tools and Google Chrome (or another Chromium, with its
  path in `CHROME`)
- Google's `agy` command line tool, signed in, or `claude` with `--model` set to a Claude model
  (note: the `claude` parser does not populate `toolSeconds`, and `report.mjs` prices all runs using
  Gemini list prices)

**In the macOS image**

- SIP turned off, because the install script writes the permissions directly into macOS's database
- a signed-in desktop user who can use `sudo`
- tart's guest agent, with Accessibility and Screen Recording allowed. Peekaboo runs with its
  permissions
- Node 24 from Homebrew, LibreOffice and Krita

**Steps**

1. Run `node bench/build.mjs <share>`. It puts the scripts and task files in `<share>/bench`.
2. Add the servers there: the npm packages in `<share>/bench/npm`, and the unpacked cua-driver
   release in `<share>/bench/cua`. The exact names are at the top of
   [`install.sh`](../bench/vm/install.sh).
3. Start the image with `<share>` shared as `share`, and run `install.sh` in it once.
4. Run the trials **with a new output folder**:

   ```sh
   npm run bench -- --image <image> --share <share> --out <results>
   npm run bench -- --image <image> --share <share> --out <results> --typing 3 --tasks dialogs
   ```

5. Measure reads and tool lists, then make the tables:

   ```sh
   npm run bench:reads -- --image <image> --share <share>
   npm run bench:schema -- <running vm>
   cp bench/results/reads.json bench/results/schema.json <results>/
   node bench/report.mjs <results>
   ```

Three things to know first:

- **Without `--out`, nothing runs.** The default folder has the 60 trials from this page in
  `trials.jsonl`, and a trial whose id is already there is skipped. The ids don't include a version,
  so this also happens with a newer Vixi.
- **`bench:reads` and `bench:schema` overwrite the files in `bench/results`.** Restore them with git
  afterwards.
- **The names in the tables are fixed text.** If you test other versions, change them in
  [`systems.mjs`](../bench/systems.mjs).

## Which one to use

- **Vixi Computer Use** is for work in the apps on your Mac while you go on using it. Several agents
  can work at once, each with a cursor you can follow, recognized password fields are blocked, and
  agents are instructed to hand passwords, 2FA codes and payments back to you.
- **cua-driver** also runs on Windows and Linux, attaches to browsers, records what it does and
  takes scripts. Use it to build something of your own. Vixi is built on it.
- **Peekaboo** is also a command line tool with its own agent, and reaches the Dock, the menu bar
  and Spaces.
