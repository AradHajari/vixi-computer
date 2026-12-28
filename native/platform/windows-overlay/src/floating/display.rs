//! Chrome's window bounds use a desktop laid out in DIPs. As in Chromium's
//! ui/display/win/{screen_win,scaling_util}.cc, attach touching monitors to
//! the primary, then their neighbours. Only offsets within a display use its DPI.
use windows::Win32::Foundation::{BOOL, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Gdi::{EnumDisplayMonitors, HDC, HMONITOR};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};

#[derive(Clone, Copy, Default)]
pub struct Display {
    pub monitor: HMONITOR,
    area: RECT,
    scale: f64,
    origin: POINT,
}

pub fn layout() -> Vec<Display> {
    unsafe extern "system" fn collect(
        monitor: HMONITOR,
        _: HDC,
        r: *mut RECT,
        arg: LPARAM,
    ) -> BOOL {
        let (mut x, mut y) = (96, 96);
        if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y).is_ok() && x != 0 {
            (*(arg.0 as *mut Vec<Display>)).push(Display {
                monitor,
                area: *r,
                scale: x as f64 / 96.,
                origin: POINT::default(),
            });
        }
        BOOL(1)
    }
    let mut left = Vec::<Display>::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(collect),
            LPARAM((&mut left as *mut _) as isize),
        );
    }
    let Some(root) = left
        .iter()
        .position(|d| d.area.left == 0 && d.area.top == 0)
    else {
        return vec![];
    };
    let mut visit = vec![left.remove(root)];
    let mut placed = Vec::new();
    while let Some(parent) = visit.pop() {
        placed.push(parent);
        left.retain(|child| {
            if let Some(origin) = parent.place(*child) {
                visit.push(Display { origin, ..*child });
                false
            } else {
                true
            }
        });
    }
    placed
}

fn span(a: i32, b: i32, scale: f64) -> i32 {
    (b as f64 / scale).ceil() as i32 - (a as f64 / scale).floor() as i32
}

// An aligned far edge stays aligned. Otherwise use the edge that falls on
// the parent, or the child's scale if it extends past both ends of the parent.
fn offset(a: i32, b: i32, c: i32, d: i32, parent: f64, child: f64) -> i32 {
    if c < a && d > b {
        ((c - a) as f64 / child).floor() as i32
    } else if c < a || (c != a && b == d) {
        span(a, b, parent) - span(c, d, child) - ((b - d) as f64 / parent).floor() as i32
    } else {
        ((c - a) as f64 / parent).floor() as i32
    }
}

impl Display {
    fn place(self, child: Self) -> Option<POINT> {
        let (p, c) = (self.area, child.area);
        let x = p.right.min(c.right) - p.left.max(c.left);
        let y = p.bottom.min(c.bottom) - p.top.max(c.top);
        if x < 0 || y < 0 || x.min(y) != 0 {
            return None;
        }
        let mut at = self.origin;
        if y == 0 && (x > 0 || p.bottom == c.top || p.right == c.left) {
            at.x += offset(p.left, p.right, c.left, c.right, self.scale, child.scale);
            at.y += if p.bottom == c.top {
                span(p.top, p.bottom, self.scale)
            } else {
                -span(c.top, c.bottom, child.scale)
            };
        } else {
            at.y += offset(p.top, p.bottom, c.top, c.bottom, self.scale, child.scale);
            at.x += if p.right == c.left {
                span(p.left, p.right, self.scale)
            } else {
                -span(c.left, c.right, child.scale)
            };
        }
        Some(at)
    }

    pub fn matches(&self, r: RECT, [x, y, w, h]: [f64; 4]) -> bool {
        let dx = |v| (v - self.area.left) as f64 / self.scale + self.origin.x as f64;
        let dy = |v| (v - self.area.top) as f64 / self.scale + self.origin.y as f64;
        (dx(r.left) - x).abs() <= 2.
            && (dx(r.right) - x - w).abs() <= 2.
            && (dy(r.top) - y).abs() <= 2.
            && (dy(r.bottom) - y - h).abs() <= 2.
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chrome_places_the_edges_in_dips_before_converting_the_window() {
        let screen = |left, top, right, bottom, scale| Display {
            area: RECT {
                left,
                top,
                right,
                bottom,
            },
            scale,
            ..Display::default()
        };
        let primary = screen(0, 0, 3840, 2160, 2.);
        let mut right = screen(3840, 1080, 5760, 2160, 1.);
        right.origin = primary.place(right).unwrap();
        assert_eq!(right.origin, POINT { x: 1920, y: 0 });
        let window = RECT {
            left: 3940,
            top: 1160,
            right: 4840,
            bottom: 1760,
        };
        assert!(right.matches(window, [2020., 80., 900., 600.]));
        assert!(!right.matches(window, [3940., 1160., 900., 600.]));
        let left = screen(-1920, 200, 0, 1280, 1.5);
        assert_eq!(primary.place(left), Some(POINT { x: -1280, y: 100 }));
        let above = screen(3840, -120, 5760, 1080, 1.25);
        assert_eq!(right.place(above), Some(POINT { x: 1920, y: -960 }));
    }
}
