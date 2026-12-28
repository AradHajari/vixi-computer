//! The non-activating preview card. Layout uses DIPs; window positions use physical pixels.
use std::mem::size_of;
use std::time::Instant;

use crate::gfx::{rgba, with_alpha, Gfx};
use crate::{query_bounds, WinRect, WM_MOUSELEAVE};
use base64::{engine::general_purpose::STANDARD, Engine};
use vixi_protocol::{FloatMessage, FloatPicture, OverlayStrings};
use windows::core::{w, Result, HSTRING, PCWSTR};
use windows::Foundation::Numerics::Matrix3x2;
use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Direct2D::Common::{D2D1_COLOR_F, D2D_POINT_2F, D2D_RECT_F};
use windows::Win32::Graphics::Direct2D::{
    ID2D1Bitmap, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR, D2D1_BRUSH_PROPERTIES, D2D1_ROUNDED_RECT,
};
use windows::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, HMONITOR, MONITORINFO,
    MONITOR_DEFAULTTONEAREST,
};
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_WICPixelFormat32bppPBGRA, IWICImagingFactory,
    WICBitmapInterpolationModeFant, WICConvertBitmapSource, WICDecodeMetadataCacheOnDemand,
};
use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_INPROC_SERVER};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Registry::{
    RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_DWORD, RRF_RT_REG_DWORD,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetCapture, ReleaseCapture, SetCapture, TrackMouseEvent, TME_LEAVE, TRACKMOUSEEVENT,
};
use windows::Win32::UI::WindowsAndMessaging::*;

const HEADER: f32 = 36.;
const INSET: f32 = 6.;
const PEEK: f32 = 6.;
const MARGIN: f32 = 20.;
const RADIUS: f32 = 16.;
const PREFS: PCWSTR = w!("Software\\Vixi\\Computer");
const CORNER: PCWSTR = w!("FloatingCorner");

fn setting(key: PCWSTR, name: PCWSTR, default: u32) -> u32 {
    let mut value = default;
    unsafe {
        let _ = RegGetValueW(
            HKEY_CURRENT_USER,
            key,
            name,
            RRF_RT_REG_DWORD,
            None,
            Some((&mut value as *mut u32).cast()),
            Some(&mut 4),
        );
    }
    value
}

fn dark() -> bool {
    setting(
        w!("Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize"),
        w!("AppsUseLightTheme"),
        1,
    ) == 0
}

fn rect(x: f32, y: f32, w: f32, h: f32) -> D2D_RECT_F {
    D2D_RECT_F {
        left: x,
        top: y,
        right: x + w,
        bottom: y + h,
    }
}

fn rounded(rect: D2D_RECT_F, radius: f32) -> D2D1_ROUNDED_RECT {
    D2D1_ROUNDED_RECT {
        rect,
        radiusX: radius,
        radiusY: radius,
    }
}

fn fitted(width: u32, height: u32, points: Option<f32>, window: Option<WinRect>) -> (f32, f32) {
    // Motion frames lose a fraction of a pixel in height. Fit the original
    // aspect ratio so the panel stays put when the sharp frame arrives.
    // Use the frame itself if the window has since changed shape.
    let (width, height) = match window {
        Some(b)
            if b.w > width as i32 && (b.h as f64 * width as f64 / b.w as f64) as u32 == height =>
        {
            (b.w as u32, b.h as u32)
        }
        _ => (width, height),
    };
    let limit = points.unwrap_or(width as f32).min(348.);
    let scale = (limit / width as f32).min(300. / height as f32);
    (
        (width as f32 * scale).round().max(1.),
        (height as f32 * scale).round().max(1.),
    )
}

fn radius(corner: Option<f32>, width: f32) -> f32 {
    corner
        .filter(|r| *r > 0.)
        .map_or(RADIUS - INSET, |r| r * width)
}

struct Card {
    bitmap: ID2D1Bitmap,
    width: f32,
    height: f32,
    corner: f32,
    top: f32,
    title: String,
    lost: bool,
    count: String,
    is_tab: bool,
}

impl Card {
    fn decode(
        wic: &IWICImagingFactory,
        gfx: &Gfx,
        picture: FloatPicture,
        target: Option<HWND>,
    ) -> Option<Self> {
        let data = STANDARD.decode(picture.data).ok()?;
        let (mut w, mut h) = (0, 0);
        unsafe {
            let stream = wic.CreateStream().ok()?;
            stream.InitializeFromMemory(&data).ok()?;
            let decoder = wic
                .CreateDecoderFromStream(&stream, std::ptr::null(), WICDecodeMetadataCacheOnDemand)
                .ok()?;
            let frame = decoder.GetFrame(0).ok()?;
            frame.GetSize(&mut w, &mut h).ok()?;
            if w == 0 || h == 0 {
                return None;
            }
            let (width, height) = fitted(w, h, picture.width, target.and_then(query_bounds));
            // Decode at up to two pixels per point, independent of the real window's scale.
            let scale = (width * 2. / w as f32).min(1.);
            let scaler = wic.CreateBitmapScaler().ok()?;
            scaler
                .Initialize(
                    &frame,
                    (w as f32 * scale).round().max(1.) as u32,
                    (h as f32 * scale).round().max(1.) as u32,
                    WICBitmapInterpolationModeFant,
                )
                .ok()?;
            let source = WICConvertBitmapSource(&GUID_WICPixelFormat32bppPBGRA, &scaler).ok()?;
            let bitmap = gfx.rt.CreateBitmapFromWicBitmap(&source, None).ok()?;
            Some(Self {
                bitmap,
                width,
                height,
                corner: radius(picture.corner, width),
                top: 0.,
                title: String::new(),
                lost: false,
                count: String::new(),
                is_tab: false,
            })
        }
    }
    fn size(&self) -> (f32, f32) {
        (
            self.width.max(208.) + 2. * INSET,
            self.height + HEADER + self.top + INSET,
        )
    }

    fn draw(
        &self,
        g: &Gfx,
        icon: Option<&ID2D1Bitmap>,
        dark: bool,
        hover: bool,
        rtl: bool,
    ) -> Result<()> {
        let (w, h) = self.size();
        let bg = if dark {
            rgba(29, 29, 29, 1.)
        } else {
            rgba(255, 255, 255, 1.)
        };
        let shade = if dark { 47 } else { 235 };
        let behind = g.brush(rgba(shade, shade, shade, 1.))?;
        let fg = if dark {
            rgba(247, 247, 249, 1.)
        } else {
            rgba(24, 24, 27, 1.)
        };
        let muted = with_alpha(fg, 0.65);
        let bar = self.top;
        let x = |left: f32, width: f32| if rtl { w - left - width } else { left };
        let border = g.brush(with_alpha(fg, 0.12))?;
        unsafe {
            for i in (1..=2).rev() {
                let n = i as f32;
                if bar < n * PEEK {
                    continue;
                }
                let r = rounded(
                    rect(n * 14. + 0.5, bar - n * PEEK + 0.5, w - n * 28. - 1., 59.),
                    RADIUS,
                );
                g.rt.FillRoundedRectangle(&r, &behind);
                g.rt.DrawRoundedRectangle(&r, &border, 1., None);
            }
            let card = rounded(rect(0.5, bar + 0.5, w - 1., h - bar - 1.), RADIUS);
            g.rt.FillRoundedRectangle(&card, &g.brush(bg)?);
            let left = (w - self.width) * 0.5;
            let top = bar + HEADER;
            let size = self.bitmap.GetSize();
            let properties = D2D1_BRUSH_PROPERTIES {
                opacity: 1.,
                transform: Matrix3x2 {
                    M11: self.width / size.width,
                    M22: self.height / size.height,
                    M31: left,
                    M32: top,
                    ..Default::default()
                },
            };
            let photo =
                g.rt.CreateBitmapBrush(&self.bitmap, None, Some(&properties))?;
            g.rt.FillRoundedRectangle(
                &rounded(rect(left, top, self.width, self.height), self.corner),
                &photo,
            );
            g.rt.DrawRoundedRectangle(&card, &border, 1., None);
            let cx = x(11., 16.);
            if let Some(icon) = icon {
                g.rt.DrawBitmap(
                    icon,
                    Some(&rect(cx, bar + 10., 16., 16.)),
                    1.,
                    D2D1_BITMAP_INTERPOLATION_MODE_LINEAR,
                    None,
                );
            } else if self.is_tab {
                globe(g, cx + 8., bar + 18., muted)?;
            } else {
                monitor(g, cx + 8., bar + 18., muted)?;
            }
            let mut end = w - 30.;
            let close = x(end, 24.);
            if hover {
                g.rt.FillRoundedRectangle(
                    &rounded(rect(close, bar + 6., 24., 24.), 7.),
                    &g.brush(with_alpha(fg, 0.08))?,
                );
            }
            let pen = g.brush(muted)?;
            for dy in [-4., 4.] {
                g.rt.DrawLine(
                    D2D_POINT_2F {
                        x: close + 8.,
                        y: bar + 18. - dy,
                    },
                    D2D_POINT_2F {
                        x: close + 16.,
                        y: bar + 18. + dy,
                    },
                    &pen,
                    1.4,
                    &g.stroke_round,
                );
            }
            if !self.count.is_empty() {
                let width = g.measure_text(&self.count, &g.font_tag, 100., false).0;
                end -= width + 4.;
                g.draw_text(
                    &self.count,
                    &g.font_tag,
                    rect(x(end, width), bar, width, HEADER),
                    muted,
                    false,
                    false,
                );
            }
            let room = (end - 8. - 6. - 7. - 34.).max(1.);
            let width = g
                .measure_text(&self.title, &g.font_medium, room, false)
                .0
                .min(room);
            g.draw_text(
                &self.title,
                &g.font_medium,
                rect(x(34., width), bar, width, HEADER),
                fg,
                rtl,
                false,
            );
            let status = if self.lost {
                rgba(229, 165, 61, 1.)
            } else {
                rgba(47, 191, 128, 1.)
            };
            let dot = rect(x(34. + width + 7., 6.), bar + (HEADER - 6.) / 2., 6., 6.);
            g.rt.FillRoundedRectangle(&rounded(dot, 3.), &g.brush(status)?);
        }
        Ok(())
    }
}

fn globe(g: &Gfx, x: f32, y: f32, color: D2D1_COLOR_F) -> Result<()> {
    let brush = g.brush(color)?;
    unsafe {
        for radius in [7., 3.] {
            g.rt.DrawEllipse(
                &windows::Win32::Graphics::Direct2D::D2D1_ELLIPSE {
                    point: D2D_POINT_2F { x, y },
                    radiusX: radius,
                    radiusY: 7.,
                },
                &brush,
                1.2,
                None,
            );
        }
        g.rt.DrawLine(
            D2D_POINT_2F { x: x - 7., y },
            D2D_POINT_2F { x: x + 7., y },
            &brush,
            1.1,
            None,
        );
    }
    Ok(())
}

/// The same screen as in the chat's card.
fn monitor(g: &Gfx, x: f32, y: f32, color: D2D1_COLOR_F) -> Result<()> {
    let brush = g.brush(color)?;
    let line = |x1, y1, x2, y2| unsafe {
        g.rt.DrawLine(
            D2D_POINT_2F { x: x1, y: y1 },
            D2D_POINT_2F { x: x2, y: y2 },
            &brush,
            1.2,
            &g.stroke_round,
        );
    };
    let screen = rounded(rect(x - 7., y - 6., 14., 9.5), 1.8);
    unsafe { g.rt.DrawRoundedRectangle(&screen, &brush, 1.2, None) };
    line(x, y + 3.5, x, y + 6.);
    line(x - 3., y + 6., x + 3., y + 6.);
    Ok(())
}

fn icon(wic: &IWICImagingFactory, gfx: &Gfx, hwnd: HWND) -> Option<ID2D1Bitmap> {
    unsafe {
        let ask = |size: u32| {
            let mut raw = 0;
            let _ = SendMessageTimeoutW(
                hwnd,
                WM_GETICON,
                WPARAM(size as usize),
                LPARAM(0),
                SMTO_ABORTIFHUNG,
                30,
                Some(&mut raw),
            );
            Some(raw).filter(|raw| *raw != 0)
        };
        let class = |size| Some(GetClassLongPtrW(hwnd, size)).filter(|raw| *raw != 0);
        // A window's own icon comes before the one of its class. Some have only a big one.
        let raw = ask(ICON_SMALL2)
            .or_else(|| ask(ICON_SMALL))
            .or_else(|| class(GCLP_HICONSM))
            .or_else(|| ask(ICON_BIG))
            .or_else(|| class(GCLP_HICON))?;
        let source = wic.CreateBitmapFromHICON(HICON(raw as *mut _)).ok()?;
        // Direct2D takes no other kind of transparency.
        let source = WICConvertBitmapSource(&GUID_WICPixelFormat32bppPBGRA, &source).ok()?;
        gfx.rt.CreateBitmapFromWicBitmap(&source, None).ok()
    }
}

#[derive(Clone, Copy)]
enum Press {
    Drag(POINT),
    Close,
    Open,
}

#[derive(Default)]
pub struct Panel {
    pub hwnd: HWND,
    clickthrough: bool,
    wic: Option<IWICImagingFactory>,
    card: Option<Card>,
    icon: Option<ID2D1Bitmap>,
    source: Option<u64>,
    dark: bool,
    hover: bool,
    dirty: bool,
    work: RECT,
    scale: f32,
    pos: POINT,
    corner: u32,
    home: Option<HMONITOR>,
    press: Option<Press>,
    fade: Option<Instant>,
    glide: Option<(Instant, POINT)>,
}

impl Panel {
    pub fn interactive(&mut self, on: bool) {
        self.clickthrough = !on;
        if !self.hwnd.0.is_null() {
            crate::set_window_clickthrough(self.hwnd, !on);
            if !on {
                self.cancel_press();
                self.hover = false;
                self.dirty = true;
            }
        }
    }

    pub fn cancel_press(&mut self) {
        self.press = None;
        unsafe {
            if !self.hwnd.0.is_null() && GetCapture() == self.hwnd {
                let _ = ReleaseCapture();
            }
        }
    }

    fn create(&mut self) -> Result<()> {
        if self.hwnd.0.is_null() {
            unsafe {
                self.wic = Some(CoCreateInstance(
                    &CLSID_WICImagingFactory,
                    None,
                    CLSCTX_INPROC_SERVER,
                )?);
                let hwnd = CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED,
                    w!("VixiPreview"),
                    w!("Vixi Preview"),
                    WS_POPUP,
                    0,
                    0,
                    1,
                    1,
                    None,
                    None,
                    GetModuleHandleW(None)?,
                    None,
                )?;
                // There is no global notification for every screen recorder.
                // Keep the card out of Windows capture surfaces by default.
                if !super::may_share() {
                    if let Err(error) = SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) {
                        let _ = DestroyWindow(hwnd);
                        return Err(error);
                    }
                }
                self.hwnd = hwnd;
                crate::set_window_clickthrough(hwnd, self.clickthrough);
            }
            self.corner = setting(PREFS, CORNER, 1);
        }
        Ok(())
    }

    fn screen(&mut self) {
        unsafe {
            let mut info = MONITORINFO {
                cbSize: size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let monitor = self
                .home
                .filter(|&m| GetMonitorInfoW(m, &mut info).as_bool())
                .unwrap_or_else(|| {
                    let m = MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTONEAREST);
                    let _ = GetMonitorInfoW(m, &mut info);
                    m
                });
            self.work = info.rcWork;
            let (mut x, mut y) = (96, 96);
            let _ = GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y);
            self.scale = x as f32 / 96.;
        }
    }

    pub fn show(
        &mut self,
        picture: Option<FloatPicture>,
        message: &FloatMessage,
        gfx: &Gfx,
        strings: &OverlayStrings,
        reduced: bool,
    ) -> Option<()> {
        self.create().ok()?;
        let first = self.card.is_none();
        let target = message.window_id.map(|id| HWND(id as *mut _));
        if let Some(picture) = picture {
            self.card = Some(Card::decode(self.wic.as_ref()?, gfx, picture, target)?);
            self.dirty = true;
        }
        let card = self.card.as_mut()?;
        let count = if message.count > 1 {
            format!("{}/{}", message.place, message.count)
        } else {
            String::new()
        };
        let is_tab = message.kind == "tab";
        if card.title != message.title
            || card.count != count
            || card.lost != message.is_lost
            || card.is_tab != is_tab
        {
            card.lost = message.is_lost;
            card.title.clone_from(&message.title);
            card.count = count;
            card.is_tab = is_tab;
            card.top = message.count.saturating_sub(1).min(2) as f32 * PEEK;
            self.dirty = true;
        }
        if first {
            self.dark = dark();
            self.screen();
            self.fade = (!reduced).then(Instant::now);
        }
        if message.window_id != self.source {
            self.source = message.window_id;
            self.icon = target.and_then(|h| icon(self.wic.as_ref()?, gfx, h));
        }
        if !self.tick(gfx, strings) {
            return None;
        }
        if first {
            unsafe {
                let _ = ShowWindow(self.hwnd, SW_SHOWNOACTIVATE);
            }
        }
        Some(())
    }

    pub fn hide(&mut self) {
        // A different window may have this handle when the panel next appears.
        self.source = None;
        self.icon = None;
        if self.card.take().is_some() {
            self.cancel_press();
            unsafe {
                let _ = ShowWindow(self.hwnd, SW_HIDE);
            }
            self.glide = None;
            self.fade = None;
            self.hover = false;
        }
    }

    fn anchor(&self, w: i32, h: i32) -> POINT {
        let margin = (MARGIN * self.scale).round() as i32;
        POINT {
            x: if self.corner & 1 != 0 {
                self.work.right - w - margin
            } else {
                self.work.left + margin
            },
            y: if self.corner & 2 != 0 {
                self.work.top + margin
            } else {
                self.work.bottom - h - margin
            },
        }
    }

    pub fn tick(&mut self, gfx: &Gfx, strings: &OverlayStrings) -> bool {
        let Some(card) = &self.card else { return true };
        if self.press.is_some() && unsafe { GetCapture() } != self.hwnd {
            self.press = None;
            self.dirty = true;
        }
        if !self.dirty && self.fade.is_none() && self.glide.is_none() {
            return true;
        }
        self.dirty = false;
        let (w, h) = card.size();
        let (width, height) = (
            (w * self.scale).round() as i32,
            (h * self.scale).round() as i32,
        );
        if !matches!(self.press, Some(Press::Drag(_))) {
            self.pos = self.anchor(width, height);
            if let Some((start, from)) = self.glide {
                let t = (start.elapsed().as_secs_f32() / 0.22).min(1.);
                let ease = (1. - t).powi(3);
                self.pos.x += ((from.x - self.pos.x) as f32 * ease).round() as i32;
                self.pos.y += ((from.y - self.pos.y) as f32 * ease).round() as i32;
                if t >= 1. {
                    self.glide = None;
                }
            }
        }
        let opacity = self
            .fade
            .map_or(1., |start| (start.elapsed().as_secs_f32() / 0.16).min(1.));
        if opacity >= 1. {
            self.fade = None;
        }
        gfx.render_with_alpha(
            self.hwnd,
            self.pos.x,
            self.pos.y,
            width,
            height,
            (255. * opacity) as u8,
            |g| unsafe {
                g.rt.SetDpi(self.scale * 96., self.scale * 96.);
                let result = card.draw(g, self.icon.as_ref(), self.dark, self.hover, strings.rtl);
                g.rt.SetDpi(96., 96.);
                result.is_ok()
            },
        )
    }

    pub fn input(
        &mut self,
        msg: u32,
        param: LPARAM,
        strings: &OverlayStrings,
        reduced: bool,
    ) -> Option<&'static str> {
        let card = self.card.as_ref()?;
        let x = (param.0 as i16) as f32 / self.scale;
        let y = ((param.0 >> 16) as i16) as f32 / self.scale - card.top;
        let edge = if strings.rtl { x } else { card.size().0 - x };
        let close = (6. ..30.).contains(&edge) && (6. ..30.).contains(&y);
        let (width, height) = card.size();
        let picture = (HEADER..HEADER + card.height).contains(&y)
            && (x - width / 2.).abs() <= card.width / 2.;
        unsafe {
            match msg {
                WM_SETTINGCHANGE => {
                    self.dark = dark();
                    self.dirty = true;
                }
                WM_DPICHANGED | WM_DISPLAYCHANGE => {
                    self.screen();
                    self.dirty = true;
                }
                WM_LBUTTONDOWN => {
                    self.press = Some(if close {
                        Press::Close
                    } else if picture {
                        Press::Open
                    } else if (0. ..HEADER).contains(&y) {
                        self.glide = None;
                        Press::Drag(POINT {
                            x: param.0 as i16 as i32,
                            y: (param.0 >> 16) as i16 as i32,
                        })
                    } else {
                        return None;
                    });
                    SetCapture(self.hwnd);
                }
                WM_MOUSEMOVE => {
                    if let Some(Press::Drag(offset)) = self.press {
                        let mut pt = POINT::default();
                        if GetCursorPos(&mut pt).is_ok() {
                            self.pos = POINT {
                                x: pt.x - offset.x,
                                y: pt.y - offset.y,
                            };
                            self.dirty = true;
                        }
                    }
                    if self.hover != close {
                        self.hover = close;
                        self.dirty = true;
                        let _ = TrackMouseEvent(&mut TRACKMOUSEEVENT {
                            cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
                            dwFlags: TME_LEAVE,
                            hwndTrack: self.hwnd,
                            dwHoverTime: 0,
                        });
                    }
                }
                WM_MOUSELEAVE => {
                    self.hover = false;
                    self.dirty = true;
                }
                WM_LBUTTONUP => {
                    let press = self.press.take()?;
                    if GetCapture() != self.hwnd {
                        return None;
                    }
                    let _ = ReleaseCapture();
                    let offset = match press {
                        Press::Close => return close.then_some("close"),
                        Press::Open => return picture.then_some("open"),
                        Press::Drag(offset) => offset,
                    };
                    // The last move may not have reached UpdateLayeredWindow yet.
                    let mut pt = POINT::default();
                    GetCursorPos(&mut pt).ok()?;
                    self.pos = POINT {
                        x: pt.x - offset.x,
                        y: pt.y - offset.y,
                    };
                    let center = POINT {
                        x: self.pos.x + (width * self.scale * 0.5).round() as i32,
                        y: self.pos.y + (height * self.scale * 0.5).round() as i32,
                    };
                    self.home = Some(MonitorFromPoint(center, MONITOR_DEFAULTTONEAREST));
                    self.screen();
                    self.corner = u32::from(2 * center.x > self.work.left + self.work.right)
                        | (u32::from(2 * center.y < self.work.top + self.work.bottom) << 1);
                    let _ = RegSetKeyValueW(
                        HKEY_CURRENT_USER,
                        PREFS,
                        CORNER,
                        REG_DWORD.0,
                        Some((&self.corner as *const u32).cast()),
                        4,
                    );
                    self.glide = (!reduced).then(|| (Instant::now(), self.pos));
                    self.dirty = true;
                }
                _ => {}
            }
        }
        None
    }
}

impl Drop for Panel {
    fn drop(&mut self) {
        if !self.hwnd.0.is_null() {
            unsafe {
                let _ = DestroyWindow(self.hwnd);
            }
        }
    }
}

pub fn menu(hwnd: HWND, strings: &OverlayStrings) -> Option<&'static str> {
    unsafe {
        let mut pt = POINT::default();
        GetCursorPos(&mut pt).ok()?;
        let menu = CreatePopupMenu().ok()?;
        for (i, label) in [&strings.show, &strings.dismiss, &strings.float_off]
            .iter()
            .enumerate()
        {
            let _ = AppendMenuW(menu, MF_STRING, i + 1, &HSTRING::from(label.as_str()));
        }
        let item = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON,
            pt.x,
            pt.y,
            0,
            hwnd,
            None,
        )
        .0;
        let _ = DestroyMenu(menu);
        match item {
            1 => Some("open"),
            2 => Some("close"),
            3 => Some("off"),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hiding_forgets_the_icon_source_even_if_windows_reuses_the_handle() {
        let mut panel = Panel::default();
        panel.source = Some(42);
        panel.hide();
        assert!(panel.source.is_none());
        assert!(panel.icon.is_none());
    }

    #[test]
    fn tabs_and_square_windows_use_the_inner_radius() {
        assert_eq!(radius(None, 348.), 10.);
        assert_eq!(radius(Some(0.), 348.), 10.);
        assert_eq!(radius(Some(0.01), 300.), 3.);
    }

    #[test]
    fn fits_wide_and_tall_pictures_without_stretching() {
        assert_eq!(fitted(1600, 900, None, None), (348., 196.));
        assert_eq!(fitted(600, 1200, None, None), (150., 300.));
        assert_eq!(fitted(300, 200, Some(150.), None), (150., 100.));
        assert_eq!(fitted(100, 50, None, None), (100., 50.));
    }

    #[test]
    fn motion_and_sharp_frames_keep_the_same_panel_size() {
        let source = Some(WinRect {
            x: 0,
            y: 0,
            w: 866,
            h: 539,
        });
        let fit = |w, h| fitted(w, h, Some(866.), source);
        assert_eq!(fit(700, 435), fit(866, 539));
        // The source may already have been resized since the picture was taken.
        assert_eq!(fit(700, 350), (348., 174.));
    }
}
