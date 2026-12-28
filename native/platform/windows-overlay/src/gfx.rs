use std::mem::size_of;
use std::ptr::null_mut;

use windows::core::HSTRING;
use windows::Win32::Foundation::{COLORREF, HWND, POINT, RECT, SIZE};
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_BEZIER_SEGMENT, D2D1_COLOR_F, D2D1_FIGURE_BEGIN_FILLED,
    D2D1_FIGURE_BEGIN_HOLLOW, D2D1_FIGURE_END_CLOSED, D2D1_FIGURE_END_OPEN, D2D1_GRADIENT_STOP,
    D2D1_PIXEL_FORMAT, D2D_POINT_2F, D2D_RECT_F,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1CreateFactory, ID2D1DCRenderTarget, ID2D1Factory, ID2D1PathGeometry, ID2D1SolidColorBrush,
    ID2D1StrokeStyle, D2D1_BRUSH_PROPERTIES, D2D1_CAP_STYLE_ROUND, D2D1_DASH_STYLE_CUSTOM,
    D2D1_DASH_STYLE_SOLID, D2D1_ELLIPSE, D2D1_EXTEND_MODE_CLAMP, D2D1_FACTORY_TYPE_SINGLE_THREADED,
    D2D1_GAMMA_2_2, D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES, D2D1_LINE_JOIN_ROUND,
    D2D1_RENDER_TARGET_PROPERTIES, D2D1_RENDER_TARGET_TYPE_DEFAULT, D2D1_ROUNDED_RECT,
    D2D1_STROKE_STYLE_PROPERTIES,
};
use windows::Win32::Graphics::DirectWrite::{
    DWriteCreateFactory, IDWriteFactory, IDWriteTextFormat, IDWriteTextLayout,
    DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL, DWRITE_FONT_STYLE_NORMAL,
    DWRITE_FONT_WEIGHT_BOLD, DWRITE_FONT_WEIGHT_MEDIUM, DWRITE_FONT_WEIGHT_SEMI_BOLD,
    DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_READING_DIRECTION_RIGHT_TO_LEFT,
    DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_METRICS, DWRITE_TRIMMING,
    DWRITE_TRIMMING_GRANULARITY_CHARACTER, DWRITE_WORD_WRAPPING_NO_WRAP, DWRITE_WORD_WRAPPING_WRAP,
};
use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC, SelectObject,
    AC_SRC_ALPHA, AC_SRC_OVER, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS,
};
use windows::Win32::UI::WindowsAndMessaging::{UpdateLayeredWindow, ULW_ALPHA};

pub struct BrandColors;
impl BrandColors {
    pub const STAGE: D2D1_COLOR_F = rgba(11, 11, 16, 0.96);
    pub const TEXT: D2D1_COLOR_F = rgba(245, 245, 247, 1.0);
    pub const WHITE: D2D1_COLOR_F = rgba(255, 255, 255, 1.0);
    pub const STAR: D2D1_COLOR_F = rgba(239, 64, 54, 1.0);
    pub const DANGER: D2D1_COLOR_F = rgba(255, 99, 105, 1.0);
    pub const DANGER_SOFT: D2D1_COLOR_F = rgba(255, 99, 105, 0.16);
    pub const DANGER_HOVER: D2D1_COLOR_F = rgba(255, 99, 105, 0.28);
    pub const HAIRLINE: D2D1_COLOR_F = rgba(255, 255, 255, 0.12);
    pub const BUTTON: D2D1_COLOR_F = rgba(255, 255, 255, 0.08);
    pub const BUTTON_HOVER: D2D1_COLOR_F = rgba(255, 255, 255, 0.15);
    pub const TEAL: D2D1_COLOR_F = rgba(0, 184, 170, 1.0);
    pub const INDIGO: D2D1_COLOR_F = rgba(91, 79, 245, 1.0);
    pub const LAVENDER: D2D1_COLOR_F = rgba(157, 144, 255, 1.0);
    pub const RIPPLE: D2D1_COLOR_F = rgba(124, 108, 255, 1.0);
}

pub const fn rgba(r: u8, g: u8, b: u8, a: f32) -> D2D1_COLOR_F {
    D2D1_COLOR_F {
        r: (r as f32) / 255.0,
        g: (g as f32) / 255.0,
        b: (b as f32) / 255.0,
        a,
    }
}

pub fn with_alpha(c: D2D1_COLOR_F, a: f32) -> D2D1_COLOR_F {
    D2D1_COLOR_F {
        a: (c.a * a).clamp(0.0, 1.0),
        ..c
    }
}

pub struct Gfx {
    pub d2d: ID2D1Factory,
    pub dwrite: IDWriteFactory,
    pub rt: ID2D1DCRenderTarget,
    pub font_medium: IDWriteTextFormat,
    pub font_semibold: IDWriteTextFormat,
    pub font_bold: IDWriteTextFormat,
    pub font_tag: IDWriteTextFormat,
    pub stroke_round: ID2D1StrokeStyle,
    pub stroke_dashed: ID2D1StrokeStyle,
}

impl Gfx {
    pub fn new() -> windows::core::Result<Self> {
        let d2d: ID2D1Factory =
            unsafe { D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None)? };
        let dwrite: IDWriteFactory = unsafe { DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)? };
        let props = D2D1_RENDER_TARGET_PROPERTIES {
            r#type: D2D1_RENDER_TARGET_TYPE_DEFAULT,
            pixelFormat: D2D1_PIXEL_FORMAT {
                format: DXGI_FORMAT_B8G8R8A8_UNORM,
                alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
            },
            dpiX: 96.0,
            dpiY: 96.0,
            ..Default::default()
        };
        let rt = unsafe { d2d.CreateDCRenderTarget(&props)? };

        let make_font = |size: f32, weight| -> windows::core::Result<IDWriteTextFormat> {
            let fmt = unsafe {
                dwrite.CreateTextFormat(
                    &HSTRING::from("Segoe UI"),
                    None,
                    weight,
                    DWRITE_FONT_STYLE_NORMAL,
                    DWRITE_FONT_STRETCH_NORMAL,
                    size,
                    &HSTRING::from("en-US"),
                )?
            };
            unsafe {
                let _ = fmt.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING);
                let _ = fmt.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER);
                let _ = fmt.SetWordWrapping(DWRITE_WORD_WRAPPING_NO_WRAP);
                let trim = DWRITE_TRIMMING {
                    granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER,
                    delimiter: 0,
                    delimiterCount: 0,
                };
                let ellipsis = dwrite.CreateEllipsisTrimmingSign(&fmt).ok();
                let _ = fmt.SetTrimming(&trim, ellipsis.as_ref());
            }
            Ok(fmt)
        };

        let font_medium = make_font(13.0, DWRITE_FONT_WEIGHT_MEDIUM)?;
        let font_semibold = make_font(13.0, DWRITE_FONT_WEIGHT_SEMI_BOLD)?;
        let font_bold = make_font(13.0, DWRITE_FONT_WEIGHT_BOLD)?;
        let font_tag = make_font(12.0, DWRITE_FONT_WEIGHT_SEMI_BOLD)?;

        let stroke_round = unsafe {
            d2d.CreateStrokeStyle(
                &D2D1_STROKE_STYLE_PROPERTIES {
                    startCap: D2D1_CAP_STYLE_ROUND,
                    endCap: D2D1_CAP_STYLE_ROUND,
                    dashCap: D2D1_CAP_STYLE_ROUND,
                    lineJoin: D2D1_LINE_JOIN_ROUND,
                    miterLimit: 10.0,
                    dashStyle: D2D1_DASH_STYLE_SOLID,
                    dashOffset: 0.0,
                },
                None,
            )?
        };
        let stroke_dashed = unsafe {
            d2d.CreateStrokeStyle(
                &D2D1_STROKE_STYLE_PROPERTIES {
                    startCap: D2D1_CAP_STYLE_ROUND,
                    endCap: D2D1_CAP_STYLE_ROUND,
                    dashCap: D2D1_CAP_STYLE_ROUND,
                    lineJoin: D2D1_LINE_JOIN_ROUND,
                    miterLimit: 10.0,
                    dashStyle: D2D1_DASH_STYLE_CUSTOM,
                    dashOffset: 0.0,
                },
                Some(&[4.0, 3.0]),
            )?
        };

        Ok(Self {
            d2d,
            dwrite,
            rt,
            font_medium,
            font_semibold,
            font_bold,
            font_tag,
            stroke_round,
            stroke_dashed,
        })
    }

    pub fn brush(&self, color: D2D1_COLOR_F) -> windows::core::Result<ID2D1SolidColorBrush> {
        unsafe { self.rt.CreateSolidColorBrush(&color, None) }
    }

    pub fn measure_text(
        &self,
        text: &str,
        fmt: &IDWriteTextFormat,
        max_w: f32,
        wrap: bool,
    ) -> (f32, f32) {
        let wide: Vec<u16> = text.encode_utf16().collect();
        let Ok(layout) = (unsafe {
            self.dwrite
                .CreateTextLayout(&wide, fmt, max_w.max(1.0), 200.0)
        }) else {
            return (0.0, 16.0);
        };
        unsafe {
            let _ = layout.SetWordWrapping(if wrap {
                DWRITE_WORD_WRAPPING_WRAP
            } else {
                DWRITE_WORD_WRAPPING_NO_WRAP
            });
            let mut metrics = DWRITE_TEXT_METRICS::default();
            if layout.GetMetrics(&mut metrics).is_ok() {
                return (
                    metrics.widthIncludingTrailingWhitespace.ceil(),
                    metrics.height.ceil(),
                );
            }
        }
        (0.0, 16.0)
    }

    pub fn draw_text(
        &self,
        text: &str,
        fmt: &IDWriteTextFormat,
        rect: D2D_RECT_F,
        color: D2D1_COLOR_F,
        rtl: bool,
        wrap: bool,
    ) {
        let wide: Vec<u16> = text.encode_utf16().collect();
        let w = (rect.right - rect.left).max(1.0);
        let h = (rect.bottom - rect.top).max(1.0);
        let Ok(layout): windows::core::Result<IDWriteTextLayout> =
            (unsafe { self.dwrite.CreateTextLayout(&wide, fmt, w, h) })
        else {
            return;
        };
        unsafe {
            let _ = layout.SetWordWrapping(if wrap {
                DWRITE_WORD_WRAPPING_WRAP
            } else {
                DWRITE_WORD_WRAPPING_NO_WRAP
            });
            if rtl {
                let _ = layout.SetReadingDirection(DWRITE_READING_DIRECTION_RIGHT_TO_LEFT);
            }
            if let Ok(br) = self.brush(color) {
                self.rt.DrawTextLayout(
                    D2D_POINT_2F {
                        x: rect.left,
                        y: rect.top,
                    },
                    &layout,
                    &br,
                    Default::default(),
                );
            }
        }
    }

    /// Render via offscreen 32bpp premultiplied DIB and commit atomically with `UpdateLayeredWindow`.
    pub fn render_layered<F>(&self, hwnd: HWND, x: i32, y: i32, width: i32, height: i32, draw: F)
    where
        F: FnOnce(&Gfx),
    {
        self.render_with_alpha(hwnd, x, y, width, height, 255, |g| {
            draw(g);
            true
        });
    }

    pub fn render_with_alpha<F>(
        &self,
        hwnd: HWND,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        alpha: u8,
        draw: F,
    ) -> bool
    where
        F: FnOnce(&Gfx) -> bool,
    {
        if width <= 0 || height <= 0 {
            return false;
        }
        let mut presented = false;
        unsafe {
            let screen_dc = GetDC(HWND::default());
            let mem_dc = CreateCompatibleDC(screen_dc);
            let bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    biHeight: -height, // top-down DIB
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut std::ffi::c_void = null_mut();
            let dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0);
            if let Ok(hbmp) = dib {
                if !hbmp.is_invalid() {
                    let old = SelectObject(mem_dc, hbmp);
                    let bind_rect = RECT {
                        left: 0,
                        top: 0,
                        right: width,
                        bottom: height,
                    };
                    let mut drawn = false;
                    if self.rt.BindDC(mem_dc, &bind_rect).is_ok() {
                        self.rt.BeginDraw();
                        self.rt.Clear(Some(&D2D1_COLOR_F {
                            r: 0.0,
                            g: 0.0,
                            b: 0.0,
                            a: 0.0,
                        }));
                        let ok = draw(self);
                        drawn = self.rt.EndDraw(None, None).is_ok() && ok;
                    }
                    let pt_dst = POINT { x, y };
                    let sz = SIZE {
                        cx: width,
                        cy: height,
                    };
                    let pt_src = POINT { x: 0, y: 0 };
                    let blend = BLENDFUNCTION {
                        BlendOp: AC_SRC_OVER as u8,
                        BlendFlags: 0,
                        SourceConstantAlpha: alpha,
                        AlphaFormat: AC_SRC_ALPHA as u8,
                    };
                    presented = drawn
                        && UpdateLayeredWindow(
                            hwnd,
                            screen_dc,
                            Some(&pt_dst),
                            Some(&sz),
                            mem_dc,
                            Some(&pt_src),
                            COLORREF(0),
                            Some(&blend),
                            ULW_ALPHA,
                        )
                        .is_ok();
                    SelectObject(mem_dc, old);
                    let _ = DeleteObject(hbmp);
                }
            }
            let _ = DeleteDC(mem_dc);
            ReleaseDC(HWND::default(), screen_dc);
        }
        presented
    }

    pub fn draw_vixi_logo(&self, x: f32, y: f32, size: f32) {
        // Exact match with Brand.logoSquares and Brand.logoStar in native/overlay/Brand.swift (416x416 box).
        let s = size / 416.0;
        let Ok(white) = self.brush(BrandColors::WHITE) else {
            return;
        };
        let Ok(star) = self.brush(BrandColors::STAR) else {
            return;
        };
        unsafe {
            for (ox, oy) in [(0.0f32, 0.0f32), (292.0, 0.0), (0.0, 292.0), (292.0, 292.0)] {
                let rr = D2D1_ROUNDED_RECT {
                    rect: D2D_RECT_F {
                        left: x + ox * s,
                        top: y + oy * s,
                        right: x + (ox + 124.0) * s,
                        bottom: y + (oy + 124.0) * s,
                    },
                    radiusX: 30.0 * s,
                    radiusY: 30.0 * s,
                };
                self.rt.FillRoundedRectangle(&rr, &white);
            }
            // Exact CoreGraphics addArc(tangent1End, tangent2End, radius) path from Brand.logoStar.
            if let Ok(path) = self.d2d.CreatePathGeometry() {
                if let Ok(sink) = path.Open() {
                    let rot = |px: f32, py: f32, turn: i32| -> (f32, f32) {
                        let dx = px - 208.0;
                        let dy = py - 208.0;
                        let (rx, ry) = match turn & 3 {
                            0 => (dx, dy),
                            1 => (-dy, dx),
                            2 => (-dx, -dy),
                            _ => (dy, -dx),
                        };
                        (208.0 + rx, 208.0 + ry)
                    };
                    let mut cur = (145.0f32, 21.0f32);
                    let to_pt = |p: (f32, f32)| D2D_POINT_2F {
                        x: x + p.0 * s,
                        y: y + p.1 * s,
                    };
                    sink.BeginFigure(to_pt(cur), D2D1_FIGURE_BEGIN_FILLED);

                    // CoreGraphics CGPathAddArcToPoint equivalent (tangent corner p1 from cur -> p1 -> p2 with radius r)
                    let add_arc_to =
                        |sink: &windows::Win32::Graphics::Direct2D::ID2D1GeometrySink,
                         cur: &mut (f32, f32),
                         p1: (f32, f32),
                         p2: (f32, f32),
                         r: f32| {
                            let v1x = cur.0 - p1.0;
                            let v1y = cur.1 - p1.1;
                            let v2x = p2.0 - p1.0;
                            let v2y = p2.1 - p1.1;
                            let l1 = v1x.hypot(v1y);
                            let l2 = v2x.hypot(v2y);
                            if l1 < 1e-4 || l2 < 1e-4 {
                                sink.AddLine(to_pt(p1));
                                *cur = p1;
                                return;
                            }
                            let u1 = (v1x / l1, v1y / l1);
                            let u2 = (v2x / l2, v2y / l2);
                            let dot = (u1.0 * u2.0 + u1.1 * u2.1).clamp(-1.0, 1.0);
                            let half = dot.acos() * 0.5;
                            let tan_h = half.tan();
                            if tan_h.abs() < 1e-4 {
                                sink.AddLine(to_pt(p1));
                                *cur = p1;
                                return;
                            }
                            let dist = r / tan_h;
                            let t1 = (p1.0 + u1.0 * dist, p1.1 + u1.1 * dist);
                            let t2 = (p1.0 + u2.0 * dist, p1.1 + u2.1 * dist);
                            // Cross product determines sweep direction in Y-down coordinates
                            let cross = u1.0 * u2.1 - u1.1 * u2.0;
                            let sweep = if cross > 0.0 {
                                windows::Win32::Graphics::Direct2D::D2D1_SWEEP_DIRECTION_COUNTER_CLOCKWISE
                            } else {
                                windows::Win32::Graphics::Direct2D::D2D1_SWEEP_DIRECTION_CLOCKWISE
                            };
                            sink.AddLine(to_pt(t1));
                            sink.AddArc(&windows::Win32::Graphics::Direct2D::D2D1_ARC_SEGMENT {
                                point: to_pt(t2),
                                size: windows::Win32::Graphics::Direct2D::Common::D2D_SIZE_F {
                                    width: r * s,
                                    height: r * s,
                                },
                                rotationAngle: 0.0,
                                sweepDirection: sweep,
                                arcSize: windows::Win32::Graphics::Direct2D::D2D1_ARC_SIZE_SMALL,
                            });
                            *cur = t2;
                        };

                    for turn in 0..4 {
                        let tip = rot(271.0, 21.0, turn);
                        let shoulder = rot(271.0, 145.0, turn);
                        let arm = rot(395.0, 145.0, turn);
                        add_arc_to(&sink, &mut cur, (208.0, 208.0), tip, 11.0);
                        sink.AddLine(to_pt(tip));
                        cur = tip;
                        add_arc_to(&sink, &mut cur, shoulder, arm, 51.0);
                        sink.AddLine(to_pt(arm));
                        cur = arm;
                    }
                    sink.EndFigure(D2D1_FIGURE_END_CLOSED);
                    let _ = sink.Close();
                    self.rt.FillGeometry(&path, &star, None);
                }
            }
        }
    }

    pub fn draw_arrow_cursor(&self, tx: f32, ty: f32, scale: f32, opacity: f32) {
        // Matches Brand.arrow in native/overlay/Brand.swift (tip at (3, 3) in a 24x24 box).
        let pt = |px: f32, py: f32| D2D_POINT_2F {
            x: tx + (px - 3.0) * scale,
            y: ty + (py - 3.0) * scale,
        };
        let Ok(path): windows::core::Result<ID2D1PathGeometry> =
            (unsafe { self.d2d.CreatePathGeometry() })
        else {
            return;
        };
        unsafe {
            let Ok(sink) = path.Open() else { return };
            sink.BeginFigure(pt(3.6, 3.1), D2D1_FIGURE_BEGIN_FILLED);
            sink.AddBezier(&D2D1_BEZIER_SEGMENT {
                point1: pt(2.5, 2.7),
                point2: pt(1.5, 3.7),
                point3: pt(1.9, 4.8),
            });
            sink.AddLine(pt(8.4, 23.8));
            sink.AddBezier(&D2D1_BEZIER_SEGMENT {
                point1: pt(8.8, 24.9),
                point2: pt(10.3, 24.9),
                point3: pt(10.7, 23.8),
            });
            sink.AddLine(pt(13.8, 15.6));
            sink.AddLine(pt(22.0, 12.5));
            sink.AddBezier(&D2D1_BEZIER_SEGMENT {
                point1: pt(23.1, 12.1),
                point2: pt(23.1, 10.6),
                point3: pt(22.0, 10.2),
            });
            sink.EndFigure(D2D1_FIGURE_END_CLOSED);
            let _ = sink.Close();

            // Soft drop shadow
            if let Ok(shadow) = self.brush(rgba(0, 0, 0, 0.30 * opacity)) {
                let mut m = windows::Foundation::Numerics::Matrix3x2::translation(0.0, 2.5);
                self.rt.SetTransform(&m);
                self.rt.FillGeometry(&path, &shadow, None);
                m = windows::Foundation::Numerics::Matrix3x2::identity();
                self.rt.SetTransform(&m);
            }

            // Teal -> Indigo -> Lavender gradient fill
            let stops = [
                D2D1_GRADIENT_STOP {
                    position: 0.0,
                    color: with_alpha(BrandColors::TEAL, opacity),
                },
                D2D1_GRADIENT_STOP {
                    position: 0.45,
                    color: with_alpha(BrandColors::INDIGO, opacity),
                },
                D2D1_GRADIENT_STOP {
                    position: 1.0,
                    color: with_alpha(BrandColors::LAVENDER, opacity),
                },
            ];
            if let Ok(stop_col) =
                self.rt
                    .CreateGradientStopCollection(&stops, D2D1_GAMMA_2_2, D2D1_EXTEND_MODE_CLAMP)
            {
                let gprops = D2D1_LINEAR_GRADIENT_BRUSH_PROPERTIES {
                    startPoint: pt(3.0, 3.0),
                    endPoint: pt(19.0, 20.0),
                };
                let bprops = D2D1_BRUSH_PROPERTIES {
                    opacity: 1.0,
                    transform: windows::Foundation::Numerics::Matrix3x2::identity(),
                };
                if let Ok(grad) =
                    self.rt
                        .CreateLinearGradientBrush(&gprops, Some(&bprops), &stop_col)
                {
                    self.rt.FillGeometry(&path, &grad, None);
                }
            }
            if let Ok(edge) = self.brush(with_alpha(BrandColors::WHITE, opacity)) {
                self.rt
                    .DrawGeometry(&path, &edge, 1.8 * scale, Some(&self.stroke_round));
            }
        }
    }

    pub fn draw_chevron(&self, cx: f32, cy: f32, up: bool, opacity: f32) {
        let Ok(path) = (unsafe { self.d2d.CreatePathGeometry() }) else {
            return;
        };
        unsafe {
            let Ok(sink) = path.Open() else { return };
            let dy = if up { -2.0 } else { 2.0 };
            sink.BeginFigure(
                D2D_POINT_2F {
                    x: cx - 3.5,
                    y: cy - dy,
                },
                D2D1_FIGURE_BEGIN_HOLLOW,
            );
            sink.AddLine(D2D_POINT_2F { x: cx, y: cy + dy });
            sink.AddLine(D2D_POINT_2F {
                x: cx + 3.5,
                y: cy - dy,
            });
            sink.EndFigure(D2D1_FIGURE_END_OPEN);
            let _ = sink.Close();
            if let Ok(br) = self.brush(with_alpha(BrandColors::WHITE, opacity)) {
                self.rt
                    .DrawGeometry(&path, &br, 1.8, Some(&self.stroke_round));
            }
        }
    }

    pub fn draw_ellipse_ring(
        &self,
        cx: f32,
        cy: f32,
        radius: f32,
        color: D2D1_COLOR_F,
        width: f32,
        dashed: bool,
    ) {
        let ellipse = D2D1_ELLIPSE {
            point: D2D_POINT_2F { x: cx, y: cy },
            radiusX: radius,
            radiusY: radius,
        };
        if let Ok(br) = self.brush(color) {
            unsafe {
                self.rt.DrawEllipse(
                    &ellipse,
                    &br,
                    width,
                    if dashed {
                        Some(&self.stroke_dashed)
                    } else {
                        None
                    },
                );
            }
        }
    }

    pub fn fill_ellipse(&self, cx: f32, cy: f32, radius: f32, color: D2D1_COLOR_F) {
        let ellipse = D2D1_ELLIPSE {
            point: D2D_POINT_2F { x: cx, y: cy },
            radiusX: radius,
            radiusY: radius,
        };
        if let Ok(br) = self.brush(color) {
            unsafe { self.rt.FillEllipse(&ellipse, &br) };
        }
    }
}
