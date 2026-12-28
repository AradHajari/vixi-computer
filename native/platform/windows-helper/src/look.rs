//! The live preview. One worker per watched window, shared by its viewers. No work on
//! the input or UIA threads, and no capture sessions left after the viewers go away.
mod capture;

use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::thread::{self, Thread};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use vixi_protocol::LookArg;
use windows::core::Result;
use windows::Foundation::{PropertyType, PropertyValue};
use windows::Graphics::Imaging::{
    BitmapAlphaMode, BitmapEncoder, BitmapInterpolationMode, BitmapPixelFormat, BitmapPropertySet,
    BitmapTypedValue,
};
use windows::Storage::Streams::{DataReader, InMemoryRandomAccessStream};
use windows::Win32::Foundation::{BOOL, HWND, LPARAM};
use windows::Win32::Graphics::Dwm::{
    DwmGetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DONOTROUND, DWMWCP_ROUNDSMALL,
    DWM_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::WindowsAndMessaging::{
    EnumThreadWindows, GetWindow, GetWindowThreadProcessId, IsIconic, IsWindowVisible, IsZoomed,
    GW_HWNDPREV, GW_OWNER,
};
use xxhash_rust::xxh3::xxh3_64_with_seed;

use crate::win32::{
    hwnd_from_u64, hwnd_to_u64, is_cloaked, is_desktop_locked, pid_matches_window, window_bounds,
    window_class, window_pid, window_title, WinRect,
};
use capture::{Device, Layer};

const FRAME: Duration = Duration::from_millis(33);
const STILL: Duration = Duration::from_millis(600);
const LINGER: Duration = Duration::from_secs(2);
const MAX_SIZE: usize = 2_200_000;

struct Question {
    request: LookArg,
    end: Instant,
    cancel: Arc<AtomicBool>,
    reply: Box<dyn Fn(Value) + Send>,
}

struct Worker {
    thread: Thread,
    inbox: Vec<Question>,
}

type Key = (u32, u64);
#[derive(Default, Clone)]
pub struct Cameras(Arc<Mutex<HashMap<Key, Worker>>>);

impl Cameras {
    pub fn ask(
        &self,
        request: LookArg,
        cancel: Arc<AtomicBool>,
        reply: impl Fn(Value) + Send + 'static,
    ) {
        let key = (request.pid, request.window_id);
        let end = Instant::now() + Duration::from_secs_f64(request.ms.clamp(0., 5000.) / 1000.);
        let mut workers = self.0.lock().unwrap();
        let worker = workers.entry(key).or_insert_with(|| {
            let cameras = self.clone();
            let thread = thread::spawn(move || cameras.watch(key)).thread().clone();
            Worker {
                thread,
                inbox: Vec::new(),
            }
        });
        worker.inbox.push(Question {
            request,
            end,
            cancel,
            reply: Box::new(reply),
        });
        worker.thread.unpark();
    }

    fn watch(&self, key: Key) {
        let initialized = unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_ok();
        let (pid, id) = key;
        let hwnd = hwnd_from_u64(id);
        let mut camera = Camera::default();
        let mut pending = Vec::new();
        let mut expires = Instant::now();
        let mut next = Instant::now();
        loop {
            {
                let mut workers = self.0.lock().unwrap();
                pending.append(&mut workers.get_mut(&key).unwrap().inbox);
                if pending.is_empty() && Instant::now() >= expires {
                    workers.remove(&key);
                    break;
                }
            }
            if let Some(last) = pending.last() {
                camera.begin(&last.request.era);
            }
            pending.retain(|q| {
                if q.request.era != camera.era || q.cancel.load(Ordering::Relaxed) {
                    (q.reply)(json!({}));
                    return false;
                }
                true
            });
            let Some(last) = pending.last() else {
                thread::park_timeout(expires.saturating_duration_since(Instant::now()));
                continue;
            };
            let overlay = last.request.overlay;
            let now = Instant::now();
            let due = pending.iter().map(|q| q.end).min().unwrap();
            if now < next {
                thread::park_timeout(next - now);
                continue;
            }
            let started = now;
            let gone = !pid_matches_window(hwnd, pid);
            let locked = !gone && is_desktop_locked();
            let ready = if gone || locked || !initialized || !visible(hwnd) {
                camera = Camera::default();
                false
            } else {
                camera.update(hwnd, pid, overlay).unwrap_or_else(|| {
                    camera = Camera::default();
                    false
                })
            };
            let mut locked = locked || (ready && is_desktop_locked());
            let now = Instant::now();
            let mut sent = false;
            pending.retain(|q| {
                let answer = if q.cancel.load(Ordering::Relaxed) {
                    json!({})
                } else if gone {
                    json!({"gone": true})
                } else if locked {
                    json!({"locked": true})
                } else if ready {
                    let Some(shot) = camera.answer(q, now) else {
                        return true;
                    };
                    sent |= shot.get("data").is_some();
                    if !pid_matches_window(hwnd, pid) {
                        json!({"gone": true})
                    } else if is_desktop_locked() {
                        locked = true;
                        json!({"locked": true})
                    } else if q.cancel.load(Ordering::Relaxed)
                        || !visible(hwnd)
                        || window_title(hwnd) != camera.title
                    {
                        json!({})
                    } else {
                        shot
                    }
                } else if now >= q.end || camera.device.is_none() {
                    json!({})
                } else {
                    return true;
                };
                (q.reply)(answer);
                false
            });
            if locked {
                camera = Camera::default();
            }
            expires = Instant::now() + LINGER;
            if sent {
                // Reading back the surfaces and encoding count towards this frame.
                next = started + FRAME;
            } else if !pending.is_empty() {
                let delay = if ready {
                    Duration::from_millis(100)
                } else {
                    FRAME
                };
                let until = (now + delay).min(due);
                let until = camera
                    .since
                    .map(|since| since + STILL)
                    .filter(|sharp| *sharp > now)
                    .map_or(until, |sharp| until.min(sharp));
                thread::park_timeout(until.saturating_duration_since(Instant::now()));
            }
        }
        drop(camera);
        if initialized {
            unsafe { RoUninitialize() }
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Part {
    hwnd: HWND,
    bounds: WinRect,
}

fn visible(hwnd: HWND) -> bool {
    unsafe { IsWindowVisible(hwnd).as_bool() && !IsIconic(hwnd).as_bool() && !is_cloaked(hwnd) }
}

fn menu(class: &str) -> bool {
    class == "#32768" || class.starts_with("WindowsForms10.Window.20808.")
}

// A WinForms context menu can have no owner, even though it is open on a
// background document. Never guess between two documents on the same thread.
fn unambiguous_menu(hwnd: HWND, target: HWND) -> bool {
    unsafe extern "system" fn check(other: HWND, arg: LPARAM) -> BOOL {
        let target = HWND(arg.0 as *mut _);
        if other == target
            || !IsWindowVisible(other).as_bool()
            || GetWindow(other, GW_OWNER).ok() == Some(target)
        {
            return BOOL(1);
        }
        let class = window_class(other);
        BOOL::from(menu(&class) || class == "SysShadow")
    }
    if !menu(&window_class(hwnd)) {
        return false;
    }
    unsafe {
        let thread = GetWindowThreadProcessId(hwnd, None);
        thread != 0
            && thread == GetWindowThreadProcessId(target, None)
            && EnumThreadWindows(thread, Some(check), LPARAM(target.0 as isize)).as_bool()
    }
}

fn belongs(hwnd: HWND, target: HWND, pid: u32, overlay: Option<u32>) -> bool {
    let Some(owner) = window_pid(hwnd) else {
        return false;
    };
    if Some(owner) == overlay {
        return window_title(hwnd) == format!("vixi:{}", hwnd_to_u64(target));
    }
    if owner != pid {
        return false;
    }
    let mut parent = hwnd;
    for _ in 0..32 {
        let Ok(next) = (unsafe { GetWindow(parent, GW_OWNER) }) else {
            break;
        };
        if next == target {
            return true;
        }
        parent = next;
    }
    parent == hwnd && unambiguous_menu(hwnd, target)
}

fn stack(hwnd: HWND, pid: u32, overlay: Option<u32>) -> Option<Vec<Part>> {
    let base = window_bounds(hwnd)?;
    let mut parts = vec![Part { hwnd, bounds: base }];
    let mut previous = hwnd;
    for _ in 0..2000 {
        let Ok(above) = (unsafe { GetWindow(previous, GW_HWNDPREV) }) else {
            break;
        };
        previous = above;
        if !belongs(above, hwnd, pid, overlay) || !visible(above) {
            continue;
        }
        let Some(b) = window_bounds(above) else {
            continue;
        };
        if window_pid(above) == overlay && window_class(above) == "VixiOverlayGlass" && b != base {
            return None; // Wait for the overlay to follow a move or resize.
        }
        if b.x < base.x + base.width
            && b.y < base.y + base.height
            && b.x + b.width > base.x
            && b.y + b.height > base.y
        {
            parts.push(Part {
                hwnd: above,
                bounds: b,
            });
        }
    }
    Some(parts)
}

#[derive(Default)]
struct Camera {
    era: String,
    device: Option<Device>,
    parts: Vec<Part>,
    layers: Vec<Layer>,
    pixels: Vec<u8>,
    title: String,
    hash: String,
    since: Option<Instant>,
}

impl Camera {
    // Reopen every frame pool, including those of the overlay. Even a queued
    // frame received while nobody was looking may belong to a private window.
    fn begin(&mut self, era: &str) {
        if self.era != era {
            *self = Self {
                era: era.into(),
                device: self.device.take(),
                ..Self::default()
            };
        }
    }

    fn update(&mut self, hwnd: HWND, pid: u32, overlay: Option<u32>) -> Option<bool> {
        if self.device.is_none() {
            self.device = Some(Device::new().ok()?);
        }
        let device = self.device.as_ref()?;
        // A window and its panels can move between reads. Skip this sample,
        // keeping their capture sessions ready for the next one.
        let Some(parts) = stack(hwnd, pid, overlay) else {
            return Some(false);
        };
        let title = window_title(hwnd);
        if self.parts != parts || self.title != title {
            // A menu opening or the overlay restarting must not interrupt a live
            // window session. Reopen only surfaces that need a different pool.
            let mut old: Vec<_> = self.parts.drain(..).zip(self.layers.drain(..)).collect();
            for part in &parts {
                let matching = old.iter().position(|(prev, _)| {
                    prev.hwnd == part.hwnd
                        && prev.bounds.width == part.bounds.width
                        && prev.bounds.height == part.bounds.height
                        && (part.hwnd != hwnd || title == self.title)
                });
                self.layers.push(match matching {
                    Some(index) => old.swap_remove(index).1,
                    None => Layer::open(device, part.hwnd).ok()?,
                });
            }
            self.title = title;
            self.parts = parts;
            self.pixels.clear();
        }
        let dirty = Layer::sample(&mut self.layers, device, &self.parts)?;
        if self.layers.iter().any(|l| l.pixels.is_empty()) {
            return Some(false);
        }
        if dirty || self.pixels.is_empty() {
            if self.title != window_title(hwnd) {
                return None;
            }
            if stack(hwnd, pid, overlay).as_ref() != Some(&self.parts) {
                self.pixels.clear();
                return Some(false);
            }
            let base = self.parts[0].bounds;
            self.pixels.clone_from(&self.layers[0].pixels);
            for (part, layer) in self.parts.iter().zip(&self.layers).skip(1) {
                composite(&mut self.pixels, base, &layer.pixels, part.bounds);
            }
            let hash = format!("{:x}", xxh3_64_with_seed(&self.pixels, base.width as u64));
            if self.hash != hash {
                self.hash = hash;
                self.since = Some(Instant::now());
            }
        }
        Some(true)
    }

    fn answer(&self, q: &Question, now: Instant) -> Option<Value> {
        let same = q.request.hash.as_ref() == Some(&self.hash);
        let sharpen = same && q.request.sharp != Some(true) && now - self.since? >= STILL;
        if same && !sharpen && now < q.end {
            return None;
        }
        let base = self.parts[0];
        // GetDpiForWindow returns 96 for DPI-unaware apps, even on a scaled display.
        let monitor = unsafe { MonitorFromWindow(base.hwnd, MONITOR_DEFAULTTONEAREST) };
        let (mut x, mut y) = (96, 96);
        let _ = unsafe { GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y) };
        let width = base.bounds.width as f64 * 96. / x.max(1) as f64;
        let mut shot = json!({
            "title": self.title, "hash": self.hash, "corner": corner(base.hwnd) / width,
            "width": width,
            "sharp": same && (sharpen || q.request.sharp == Some(true))
        });
        if !same || sharpen {
            let qualities: &[Option<f32>] = if !sharpen {
                &[Some(0.90), Some(0.70), Some(0.40)]
            } else if self.pixels.len() / 4 >= 9_000_000 {
                &[Some(0.98)]
            } else {
                &[None, Some(0.98)]
            };
            let px = if sharpen {
                base.bounds.width as f64
            } else {
                q.request.px
            };
            for &quality in qualities {
                if q.cancel.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok(bytes) = encode(&self.pixels, base.bounds, quality, px) {
                    if bytes.len() <= MAX_SIZE {
                        shot["mime"] = if quality.is_some() {
                            "image/jpeg"
                        } else {
                            "image/png"
                        }
                        .into();
                        shot["data"] = STANDARD.encode(bytes).into();
                        break;
                    }
                }
            }
        }
        Some(shot)
    }
}

fn corner(hwnd: HWND) -> f64 {
    let mut preference = DWM_WINDOW_CORNER_PREFERENCE::default();
    unsafe {
        if IsZoomed(hwnd).as_bool()
            || DwmGetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                (&mut preference as *mut DWM_WINDOW_CORNER_PREFERENCE).cast(),
                std::mem::size_of_val(&preference) as u32,
            )
            .is_err()
            || preference == DWMWCP_DONOTROUND
        {
            return 0.;
        }
        if preference == DWMWCP_ROUNDSMALL {
            4.
        } else {
            8.
        }
    }
}

// WGC supplies premultiplied BGRA. Clip both the destination and the source when
// a popup extends beyond the target, including on displays left of the primary.
fn composite(dst: &mut [u8], base: WinRect, src: &[u8], part: WinRect) {
    let x = base.x.max(part.x);
    let width = (base.x + base.width).min(part.x + part.width) - x;
    if width <= 0 {
        return;
    }
    let bytes = width as usize * 4;
    for y in base.y.max(part.y)..(base.y + base.height).min(part.y + part.height) {
        let d = ((y - base.y) * base.width + x - base.x) as usize * 4;
        let s = ((y - part.y) * part.width + x - part.x) as usize * 4;
        for (dst, src) in dst[d..d + bytes]
            .chunks_exact_mut(4)
            .zip(src[s..s + bytes].chunks_exact(4))
        {
            match src[3] {
                0 => {}
                255 => dst.copy_from_slice(src),
                alpha => {
                    for i in 0..4 {
                        let under = (dst[i] as u16 * (255 - alpha as u16) + 127) / 255;
                        dst[i] = src[i].saturating_add(under as u8);
                    }
                }
            }
        }
    }
}

fn encode(pixels: &[u8], size: WinRect, quality: Option<f32>, px: f64) -> Result<Vec<u8>> {
    let stream = InMemoryRandomAccessStream::new()?;
    let encoder = if let Some(quality) = quality {
        let options = BitmapPropertySet::new()?;
        let value =
            BitmapTypedValue::Create(&PropertyValue::CreateSingle(quality)?, PropertyType::Single)?;
        options.Insert(&"ImageQuality".into(), &value)?;
        BitmapEncoder::CreateWithEncodingOptionsAsync(
            BitmapEncoder::JpegEncoderId()?,
            &stream,
            &options,
        )?
        .get()?
    } else {
        BitmapEncoder::CreateAsync(BitmapEncoder::PngEncoderId()?, &stream)?.get()?
    };
    encoder.SetPixelData(
        BitmapPixelFormat::Bgra8,
        if quality.is_some() {
            BitmapAlphaMode::Ignore
        } else {
            BitmapAlphaMode::Premultiplied
        },
        size.width as u32,
        size.height as u32,
        96.,
        96.,
        pixels,
    )?;
    // Only the encoded motion frame shrinks. The hash and the sharp frame
    // always use the original composite, even when the viewer resizes.
    if px < size.width as f64 {
        let transform = encoder.BitmapTransform()?;
        transform.SetScaledWidth((px as u32).max(1))?;
        transform.SetScaledHeight(((size.height as f64 * px / size.width as f64) as u32).max(1))?;
        transform.SetInterpolationMode(BitmapInterpolationMode::Fant)?;
    }
    encoder.FlushAsync()?.get()?;
    let reader = DataReader::CreateDataReader(&stream.GetInputStreamAt(0)?)?;
    let size = stream.Size()? as u32;
    reader.LoadAsync(size)?.get()?;
    let mut bytes = vec![0; size as usize];
    reader.ReadBytes(&mut bytes)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clips_popups_and_blends_premultiplied_pixels_in_order() {
        let base = WinRect {
            x: -4,
            y: 1,
            width: 3,
            height: 2,
        };
        let popup = WinRect {
            x: -5,
            y: 0,
            width: 3,
            height: 2,
        };
        let mut canvas = [100, 50, 0, 255].repeat(6);
        let mut pixels = [0, 0, 0, 0].repeat(6);
        pixels[16..].copy_from_slice(&[0, 0, 128, 128, 15, 28, 31, 255]);
        composite(&mut canvas, base, &pixels, popup);
        assert_eq!(&canvas[..8], &[50, 25, 128, 255, 15, 28, 31, 255]);
        let menu = WinRect {
            x: -3,
            y: 2,
            width: 3,
            height: 2,
        };
        composite(&mut canvas, base, &pixels, menu);
        assert_eq!(&canvas[8..], &[100, 50, 0, 255].repeat(4));
        composite(&mut canvas, base, &[0, 0, 0, 128].repeat(6), base);
        assert_eq!(&canvas[..8], &[25, 12, 64, 255, 7, 14, 15, 255]);
    }

    #[test]
    fn a_new_era_discards_the_entire_composition() {
        let mut camera = Camera {
            era: "1.0".into(),
            pixels: vec![1, 2, 3, 4],
            title: "Old document".into(),
            hash: "seen".into(),
            since: Some(Instant::now()),
            ..Camera::default()
        };
        camera.begin("1.0");
        assert_eq!(camera.pixels.len(), 4);
        camera.begin("1.1");
        assert!(camera.pixels.is_empty() && camera.hash.is_empty() && camera.title.is_empty());
        assert!(camera.since.is_none());
    }

    #[test]
    fn answers_only_after_a_change_a_sharp_picture_or_the_deadline() {
        let now = Instant::now();
        let mut camera = Camera::default();
        camera.hash = "same".into();
        camera.since = Some(now);
        camera.parts.push(Part {
            hwnd: HWND::default(),
            bounds: WinRect {
                x: 0,
                y: 0,
                width: 2,
                height: 2,
            },
        });
        let mut q = Question {
            request: LookArg {
                pid: 42,
                window_id: 77,
                overlay: None,
                hash: Some("same".into()),
                sharp: Some(false),
                ms: 500.,
                px: 700.,
                era: "1.0".into(),
            },
            end: now + Duration::from_millis(500),
            cancel: Arc::new(AtomicBool::new(false)),
            reply: Box::new(|_| {}),
        };
        assert!(camera.answer(&q, now).is_none());
        let reply = camera.answer(&q, q.end).unwrap();
        assert_eq!(reply["sharp"], false);
        assert!(reply.get("data").is_none());
        q.request.sharp = Some(true);
        q.end = now + LINGER;
        assert!(camera.answer(&q, now + STILL).is_none());
        let reply = camera.answer(&q, q.end).unwrap();
        assert_eq!(reply["sharp"], true);
        assert!(reply.get("data").is_none());
    }
}
