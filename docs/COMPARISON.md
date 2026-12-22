# Vixi Computer Use compared with other Mac control MCP servers

Measured on 2026-12-22 with the scripts in [`bench/`](../bench) (results in [`bench/results/`](../bench/results)). The versions of
the others are pinned in the scripts. How to rerun it is [at the end of the method](#method).

- [Four tasks, done by an agent](#four-tasks-done-by-an-agent)
- [While somebody types](#while-somebody-types)
- [Reading a window](#reading-a-window)
- [The tools themselves](#the-tools-themselves)
- [Which one to use](#which-one-to-use)

## Four tasks, done by an agent

The same agent, Gemini Helium, did four tasks with each server, three times each. Every trial began in a fresh copy of the same
macOS virtual machine, with the same files open and a window of somebody else's in front. The files an agent leaves behind
decide whether it passed, not its answer and not a screenshot.

cua-driver is in the tables twice, with its default tool list and with its full one. Vixi is built on cua-driver, so the
difference between those columns and Vixi's is what Vixi adds or costs.

Every server passed every trial, though one of Peekaboo's on the canvas was still going when its 600 seconds were over. They
differ in what it took, and in what the person at the Mac noticed.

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

What we make of it:

- **Vixi needs the fewest calls.** It was the fastest in the median of all four tasks mostly because the model was asked less
  often: the time in the tools is nearly the same as cua-driver's. A dialog takes it 6 calls instead of 19
  or more, as one call goes on from the menu into the dialog that opens.
- **Fewer calls and shorter answers are fewer tokens**, about a quarter of cua-driver's in the median. The difference in cost is
  smaller, about half, because most of the tokens come from the cache.
- **Vixi gives the front back between steps.** It had another window in front in 6 of its 12 trials, for 23 seconds in all. The others
  mostly bring the app forward and leave it there, which their options allow, for 15 to 32 minutes in all.
- **For a short read there is little between them.** In the task with two sources the medians are 21 seconds apart, and one trial with
  cua-driver's full tool list was as fast as Vixi's best.

### Method

- **Everyone may do the same.** cua-driver and Peekaboo refuse by default whatever needs the front window. Vixi may take it for a
  moment while nobody uses the Mac, so both ran with the switch that allows them to (`--foreground`, `--allow-foreground`). In
  cua-driver's full tool list there is no such switch: the agent asks for the front in the call (`delivery_mode`).
  cua-driver takes no screenshots in a new virtual machine until it is told that nobody sits at it, so it was
  (`CUA_DRIVER_ALLOW_CAPTURE_CONSENT_ALERT=1`).
- **Everyone starts the same.** Each server runs in the same image with the permissions its own setup asks for, its own
  instructions and its own tool list. The prompt is the same for all and names no tool. The agent has no other tools: no shell and
  no files.
- **A fresh Mac for each trial.** The trials ran in random order, two at a time, on one MacBook Pro (M5 Max). A trial ends after
  600 seconds, done or not.
- **The person is a program.** It keeps its own window in front, notes every time another window takes its place and every move of
  the pointer that is not its own, and in the second part types all the time.
- **Tokens** are what the model's API reported for the whole task: input, cached input and output. Costs are the
  [list prices](https://aistudio.google.com/docs/pricing) of that day.
- **Three trials are few.** One failure more or less is chance, and so is a difference of a few seconds. The ranges in brackets
  show how far apart the trials were.
- **One model, one computer, four tasks.** Another model may do better with another server.
- **We wrote both the tasks and one of the tools.** And we ran these tasks while we built Vixi, and fixed what went wrong in
  them, which nobody did for the others. So tasks of your own will tell you more: the [four here](../bench/tasks.mjs) are
  short, and easy to copy.

To run it, you need a Mac with Apple silicon, [tart](https://tart.run) and a macOS image in which
[`bench/vm/install.sh`](../bench/vm/install.sh) ran:

```sh
node bench/build.mjs <folder>
npm run bench -- --image <image> --share <folder>
npm run bench -- --image <image> --share <folder> --typing 3 --tasks dialogs
npm run bench:reads -- --image <image> --share <folder>
npm run bench:schema -- <running vm>
node bench/report.mjs
```

## While somebody types

The dialog task once more, three times each, with a person who types three keys a second and never pauses.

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

**Here Vixi does not finish.** One step in this task, choosing the file format, only works in front. Vixi waits for a pause of 1.5
seconds before it takes the front, and this person makes none. So the agent does the rest, does not save the wrong format, and says
what is missing. The other servers take the front right away and finish, and 21 to 78% of what the person types never arrives in
the window they type in. Which of the two is better depends on whether you are at the Mac.

Of Vixi's 12 lost keys, 10 are from the one trial in which the agent had a menu open behind the person's window for a few seconds.
The menus in macOS's Save dialog take the keyboard. The other two are the last key of a trial, which the script that types may not
see arrive as it is stopped. That can happen once in each trial, with every server.

**2.0.1 fixes the menus.** In a separate test somebody types while an agent opens such a menu again and again. 2.0.0 lost 56 of 111
keys. 2.0.1 lost 6 of 521 over 24 menus: one as a menu opened, and five at the end, as the script was stopped.

## Reading a window

What each server returns as text when an agent asks for a window, counted with the public `o200k_base` tokenizer. Pictures are
left out, as they cost the same for everyone.

| Tokens                                      | Vixi Computer Use | cua-driver | cua-driver, full tool list | Peekaboo |
| ------------------------------------------- | ----------------: | ---------: | -------------------------: | -------: |
| A spreadsheet of 11 rows (LibreOffice Calc) |               811 |      2,445 |                      2,638 |    3,669 |
| A PDF with one page (Preview)               |               315 |      1,699 |                      1,768 |    3,676 |
| A short text (TextEdit)                     |                87 |        404 |                        443 |      599 |
| A folder of 5 files (Finder)                |               386 |      1,648 |                      2,103 |    3,569 |
| A picture in a painting app (Krita)         |             1,253 |      2,769 |                      4,268 |    4,693 |

Vixi puts a row of a table on one line and leaves out empty cells, positions and identifiers, since an agent acts on a control by
its ref. cua-driver writes a line for every cell, the empty ones too. Peekaboo adds the place and the size of everything it lists.
Whoever needs those finds more in the longer outputs. After steps Vixi returns only what changed in this text.

## The tools themselves

What the list of tools takes in every request to the model, with the server's instructions, by the same tokenizer:

|                                   | Tools | Tokens |
| --------------------------------- | ----: | -----: |
| Vixi Computer Use 2.0.0           |     7 |  1,358 |
| cua-driver 0.83.0                 |     4 |  1,790 |
| cua-driver 0.83.0, full tool list |    60 | 27,500 |
| Peekaboo 4.10.0                   |    26 | 14,088 |

## Which one to use

- **cua-driver** also runs on Windows and Linux, attaches to browsers, records what it does and takes scripts. Use it to build
  something of your own. Vixi stands on it.
- **Peekaboo** is also a command-line tool with an agent of its own, and reaches the Dock, the menu bar and Spaces.
- **Vixi Computer Use** is for work in the apps on your Mac while you go on using it: several agents, one cursor for each that you
  can follow, and a hand-off to you for passwords and payments.
