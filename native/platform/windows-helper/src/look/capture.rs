//! A free-threaded Windows Graphics Capture session per HWND. Never sample the desktop.
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use windows::core::{factory, Interface, Result};
use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat};
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{HMODULE, HWND, RECT};
use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP};
use windows::Win32::Graphics::Direct3D11::*;
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::UI::WindowsAndMessaging::GetWindowRect;

use crate::win32::WinRect;

pub struct Device {
    gpu: ID3D11Device,
    context: ID3D11DeviceContext,
    device: IDirect3DDevice,
}

impl Device {
    pub fn new() -> Result<Self> {
        let mut gpu = None;
        let mut context = None;
        let mut create = |driver| unsafe {
            D3D11CreateDevice(
                None,
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut gpu),
                None,
                Some(&mut context),
            )
        };
        create(D3D_DRIVER_TYPE_HARDWARE).or_else(|_| create(D3D_DRIVER_TYPE_WARP))?;
        let gpu = gpu.unwrap();
        let dxgi: IDXGIDevice = gpu.cast()?;
        let device = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi)? }.cast()?;
        Ok(Self {
            gpu,
            context: context.unwrap(),
            device,
        })
    }
}

pub struct Layer {
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    size: SizeInt32,
    staging: Option<ID3D11Texture2D>,
    frames: Arc<Mutex<VecDeque<Frame>>>,
    pub pixels: Vec<u8>,
}

struct Frame {
    time: i64,
    arrived: Instant,
    image: Direct3D11CaptureFrame,
}

impl Drop for Layer {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

impl Layer {
    pub fn open(device: &Device, hwnd: HWND) -> Result<Self> {
        let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd)? };
        let size = item.Size()?;
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &device.device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            3,
            size,
        )?;
        let session = pool.CreateCaptureSession(&item)?;
        let layer = Self {
            pool,
            session,
            size,
            staging: None,
            frames: Arc::default(),
            pixels: Vec::new(),
        };
        // Windows 10 can't leave out its own yellow border around the window, and an early one not the cursor either.
        let _ = layer.session.SetIsCursorCaptureEnabled(false);
        let _ = layer.session.SetIsBorderRequired(false);
        let worker = thread::current();
        let frames = Arc::clone(&layer.frames);
        layer.pool.FrameArrived(&TypedEventHandler::new(
            move |pool: &Option<Direct3D11CaptureFramePool>, _| {
                if let Some(image) = pool.as_ref().and_then(|pool| pool.TryGetNextFrame().ok()) {
                    let time = image.SystemRelativeTime()?.Duration;
                    let mut frames = frames.lock().unwrap();
                    // Leave a buffer for DWM even when the next question is late.
                    if frames.len() == 2 {
                        frames.pop_front();
                    }
                    frames.push_back(Frame {
                        time,
                        arrived: Instant::now(),
                        image,
                    });
                    worker.unpark();
                }
                Ok(())
            },
        ))?;
        layer.session.StartCapture()?;
        Ok(layer)
    }

    // WGC timestamps all surfaces on one clock, but delivers their frames on
    // separate threads. Allow callbacks for this composition to arrive, then
    // take the newest frame at or before that instant from each pool. A layer
    // with no new frame keeps its last pixels (e.g. only the cursor moved).
    pub fn sample(layers: &mut [Layer], device: &Device, parts: &[super::Part]) -> Option<bool> {
        let latest = layers
            .iter()
            .filter_map(|layer| {
                layer
                    .frames
                    .lock()
                    .unwrap()
                    .back()
                    .map(|f| (f.time, f.arrived))
            })
            .max();
        let Some((time, arrived)) = latest else {
            return Some(false);
        };
        if layers.len() > 1 {
            let grace = Duration::from_millis(2).saturating_sub(arrived.elapsed());
            if !grace.is_zero() {
                thread::sleep(grace);
            }
        }
        for (layer, part) in layers.iter_mut().zip(parts) {
            let mut image = None;
            {
                let mut frames = layer.frames.lock().unwrap();
                while frames.front().is_some_and(|f| f.time <= time) {
                    image = frames.pop_front();
                }
            }
            if let Some(frame) = image {
                layer.read(device, &frame.image, part.hwnd, part.bounds)?;
            }
        }
        Some(true)
    }

    fn read(
        &mut self,
        device: &Device,
        frame: &Direct3D11CaptureFrame,
        hwnd: HWND,
        bounds: WinRect,
    ) -> Option<()> {
        let size = frame.ContentSize().ok()?;
        if size != self.size {
            return None; // The pool's textures still have the old dimensions.
        }
        let (x, y) = if (size.Width, size.Height) == (bounds.width, bounds.height) {
            (0, 0)
        } else {
            let mut outer = RECT::default();
            unsafe { GetWindowRect(hwnd, &mut outer) }.ok()?;
            if size.Width != outer.right - outer.left
                || size.Height != outer.bottom - outer.top
                || bounds.x < outer.left
                || bounds.y < outer.top
                || bounds.x + bounds.width > outer.right
                || bounds.y + bounds.height > outer.bottom
            {
                return None;
            }
            (bounds.x - outer.left, bounds.y - outer.top)
        };
        let access: IDirect3DDxgiInterfaceAccess = frame.Surface().ok()?.cast().ok()?;
        let texture: ID3D11Texture2D = unsafe { access.GetInterface() }.ok()?;
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        unsafe { texture.GetDesc(&mut desc) };
        if desc.Width < size.Width as u32 || desc.Height < size.Height as u32 {
            return None;
        }
        if self.staging.is_none() {
            desc.Usage = D3D11_USAGE_STAGING;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            desc.BindFlags = 0;
            desc.MiscFlags = 0;
            unsafe {
                device
                    .gpu
                    .CreateTexture2D(&desc, None, Some(&mut self.staging))
            }
            .ok()?;
        }
        let staging = self.staging.as_ref()?;
        let stride = bounds.width as usize * 4;
        self.pixels.resize(stride * bounds.height as usize, 0);
        let mut map = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            device.context.CopyResource(staging, &texture);
            device
                .context
                .Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut map))
                .ok()?;
            // RowPitch includes driver padding. The crop above is wholly inside this texture.
            let start = map
                .pData
                .cast::<u8>()
                .add(y as usize * map.RowPitch as usize + x as usize * 4);
            for (i, row) in self.pixels.chunks_exact_mut(stride).enumerate() {
                let src = start.add(i * map.RowPitch as usize);
                std::ptr::copy_nonoverlapping(src, row.as_mut_ptr(), stride);
            }
            device.context.Unmap(staging, 0);
        }
        Some(())
    }
}
