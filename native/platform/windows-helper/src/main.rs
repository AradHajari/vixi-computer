#![windows_subsystem = "windows"]

mod guard;
mod input;
mod look;
mod uia;
mod win32;

use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc, Arc, Mutex,
};
use std::thread;

use serde_json::json;
use vixi_protocol::{HelperEvent, HelperOp, HelperProgress, HelperReply, HelperRequest};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

use crate::guard::DesktopGuard;
use crate::input::{execute_click, execute_draw, execute_keys};
use crate::uia::UiaWorker;
use crate::win32::{
    bring_forward, cover_at, foreground_window, is_desktop_locked, quit_pid, screen_apps,
};

enum InputTask {
    Draw {
        id: u64,
        arg: vixi_protocol::DrawArg,
        cancel: Arc<AtomicBool>,
    },
    Click {
        id: u64,
        arg: vixi_protocol::NativeClickArg,
        cancel: Arc<AtomicBool>,
    },
    Keys {
        id: u64,
        arg: vixi_protocol::NativeKeysArg,
        cancel: Arc<AtomicBool>,
    },
}

fn write_json_line<T: serde::Serialize>(out: &Mutex<io::Stdout>, value: &T) {
    if let Ok(line) = serde_json::to_string(value) {
        if let Ok(mut guard) = out.lock() {
            let _ = writeln!(guard, "{line}");
            let _ = guard.flush();
        }
    }
}

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }

    let stdout = Arc::new(Mutex::new(io::stdout()));
    let event_out = Arc::clone(&stdout);
    let guard = Arc::new(DesktopGuard::spawn(Arc::new(move |ev: HelperEvent| {
        write_json_line(&event_out, &ev);
    })));
    let uia = UiaWorker::spawn();
    let cameras = look::Cameras::default();

    let cancels: Arc<Mutex<HashMap<u64, Arc<AtomicBool>>>> = Arc::new(Mutex::new(HashMap::new()));
    let (input_tx, input_rx) = mpsc::channel::<InputTask>();

    // Serialized input worker thread ("one hand") so strokes/clicks/keys never interleave.
    {
        let guard = Arc::clone(&guard);
        let out = Arc::clone(&stdout);
        let cancels = Arc::clone(&cancels);
        thread::Builder::new()
            .name("vixi-input".into())
            .spawn(move || {
                while let Ok(task) = input_rx.recv() {
                    match task {
                        InputTask::Draw { id, arg, cancel } => {
                            let res = execute_draw(&guard, &arg, &cancel, |at| {
                                write_json_line(
                                    &out,
                                    &HelperProgress {
                                        progress_id: id,
                                        at,
                                    },
                                );
                            });
                            cancels.lock().unwrap().remove(&id);
                            match res {
                                Ok(()) => write_json_line(&out, &HelperReply::ok_empty(id)),
                                Err(e) => {
                                    write_json_line(&out, &HelperReply::err(id, e.code, e.message))
                                }
                            }
                        }
                        InputTask::Click { id, arg, cancel } => {
                            let res = execute_click(&guard, &arg, &cancel);
                            cancels.lock().unwrap().remove(&id);
                            match res {
                                Ok(()) => write_json_line(&out, &HelperReply::ok_empty(id)),
                                Err(e) => {
                                    write_json_line(&out, &HelperReply::err(id, e.code, e.message))
                                }
                            }
                        }
                        InputTask::Keys { id, arg, cancel } => {
                            let res = execute_keys(&guard, &arg, &cancel);
                            cancels.lock().unwrap().remove(&id);
                            match res {
                                Ok(()) => write_json_line(&out, &HelperReply::ok_empty(id)),
                                Err(e) => {
                                    write_json_line(&out, &HelperReply::err(id, e.code, e.message))
                                }
                            }
                        }
                    }
                }
            })
            .expect("spawn input worker");
    }

    // Signal readiness to daemon.
    write_json_line(&stdout, &json!({ "event": "ready" }));

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let req: HelperRequest = match serde_json::from_str(&line) {
            Ok(r) => r,
            Err(err) => {
                write_json_line(
                    &stdout,
                    &HelperReply::err(0, "invalid", format!("bad request: {err}")),
                );
                continue;
            }
        };
        let id = req.id;
        match req.op {
            HelperOp::Look(request) => {
                let cancel = Arc::new(AtomicBool::new(false));
                cancels.lock().unwrap().insert(id, Arc::clone(&cancel));
                let cancels = Arc::clone(&cancels);
                let out = Arc::clone(&stdout);
                cameras.ask(request, cancel, move |shot| {
                    cancels.lock().unwrap().remove(&id);
                    write_json_line(&out, &HelperReply::ok(id, shot));
                });
            }
            HelperOp::Lock => {
                write_json_line(
                    &stdout,
                    &HelperReply::ok(id, json!({ "locked": is_desktop_locked() })),
                );
            }
            HelperOp::User => {
                let locked = is_desktop_locked();
                let idle_ms = guard.idle_ms();
                let fg = foreground_window();
                let mut val = json!({ "idleMs": idle_ms, "locked": locked });
                if let Some((pid, wid)) = fg {
                    val["pid"] = json!(pid);
                    val["windowId"] = json!(wid);
                }
                write_json_line(&stdout, &HelperReply::ok(id, val));
            }
            HelperOp::Screen => {
                let apps: Vec<_> = screen_apps()
                    .into_iter()
                    .map(|(app_id, name)| json!({ "id": app_id, "name": name }))
                    .collect();
                write_json_line(&stdout, &HelperReply::ok(id, json!({ "apps": apps })));
            }
            HelperOp::Focus { window } => {
                let uia = uia.clone();
                let out = Arc::clone(&stdout);
                thread::spawn(move || {
                    let val = uia.focus(window.pid, window.window_id.unwrap_or(0));
                    write_json_line(&out, &HelperReply::ok(id, val));
                });
            }
            HelperOp::WindowState { window } => {
                let uia = uia.clone();
                let out = Arc::clone(&stdout);
                thread::spawn(move || {
                    let val = uia.window_state(
                        window.pid,
                        window.window_id.unwrap_or(0),
                        window.inspect.unwrap_or(false),
                        window.skip_table_cells.unwrap_or(false),
                    );
                    write_json_line(&out, &HelperReply::ok(id, val));
                });
            }
            HelperOp::CoverAt { window } => {
                let clear = match window.at {
                    Some([x, y]) => cover_at(
                        window.pid,
                        window.window_id.unwrap_or(0),
                        x,
                        y,
                        window.ignore_pid,
                        window.any_above.unwrap_or(false),
                    ),
                    None => false,
                };
                write_json_line(&stdout, &HelperReply::ok(id, json!({ "clear": clear })));
            }
            HelperOp::Cell { window } => {
                let uia = uia.clone();
                let out = Arc::clone(&stdout);
                thread::spawn(move || {
                    let val = match window.at {
                        Some([x, y]) => {
                            uia.cell_at(window.pid, window.window_id.unwrap_or(0), x, y)
                        }
                        None => json!({}),
                    };
                    write_json_line(&out, &HelperReply::ok(id, val));
                });
            }
            HelperOp::BringForward { window } => {
                let ok = bring_forward(window.pid, window.window_id);
                if ok {
                    write_json_line(&stdout, &HelperReply::ok_empty(id));
                } else {
                    write_json_line(
                        &stdout,
                        &HelperReply::err(id, "failed", "could not bring window to front"),
                    );
                }
            }
            HelperOp::MakeKey { .. } => {
                // Windows does not have macOS's per-app background key window without activation.
                write_json_line(&stdout, &HelperReply::ok_empty(id));
            }
            HelperOp::KeepBack { app } => {
                let hold_id = guard.keep_back(app.id, app.pid);
                write_json_line(&stdout, &HelperReply::ok(id, json!({ "holdId": hold_id })));
            }
            HelperOp::LetForward { forward } => match guard.let_forward(forward.holds_keys) {
                Ok(hold_id) => {
                    write_json_line(&stdout, &HelperReply::ok(id, json!({ "holdId": hold_id })))
                }
                Err(msg) => write_json_line(&stdout, &HelperReply::err(id, "hold_failed", msg)),
            },
            HelperOp::EndHold { hold_id } => {
                guard.end_hold(hold_id);
                write_json_line(&stdout, &HelperReply::ok_empty(id));
            }
            HelperOp::Cancel { request_id } => {
                if let Some(flag) = cancels.lock().unwrap().get(&request_id) {
                    flag.store(true, Ordering::Relaxed);
                }
                write_json_line(&stdout, &HelperReply::ok_empty(id));
            }
            HelperOp::Quit { pid } => {
                if quit_pid(pid) {
                    write_json_line(&stdout, &HelperReply::ok_empty(id));
                } else {
                    write_json_line(
                        &stdout,
                        &HelperReply::err(id, "not_found", "no visible window for pid"),
                    );
                }
            }
            HelperOp::Reopen { .. } => {
                write_json_line(
                    &stdout,
                    &HelperReply::err(id, "unsupported", "reopen is macOS-only"),
                );
            }
            HelperOp::Draw(arg) => {
                let flag = Arc::new(AtomicBool::new(false));
                cancels.lock().unwrap().insert(id, Arc::clone(&flag));
                let _ = input_tx.send(InputTask::Draw {
                    id,
                    arg,
                    cancel: flag,
                });
            }
            HelperOp::Click(arg) => {
                let flag = Arc::new(AtomicBool::new(false));
                cancels.lock().unwrap().insert(id, Arc::clone(&flag));
                let _ = input_tx.send(InputTask::Click {
                    id,
                    arg,
                    cancel: flag,
                });
            }
            HelperOp::Keys(arg) => {
                let flag = Arc::new(AtomicBool::new(false));
                cancels.lock().unwrap().insert(id, Arc::clone(&flag));
                let _ = input_tx.send(InputTask::Keys {
                    id,
                    arg,
                    cancel: flag,
                });
            }
        }
    }

    // Stdin EOF: cancel all in-flight input, release hooks, exit cleanly.
    for flag in cancels.lock().unwrap().values() {
        flag.store(true, Ordering::Relaxed);
    }
    guard.shutdown();
}
