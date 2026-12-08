// Windows borderless companion placement & drag support.
// Allows the transparent carrier (with 420px top/bottom panel space) to exceed
// primary monitor height at high DPI and to be dragged above y = 0 smoothly.

pub fn drag_target(start_origin: (i32, i32), start_cursor: (i32, i32), cursor: (i32, i32)) -> (i32, i32) {
    (
        start_origin.0.saturating_add(cursor.0.saturating_sub(start_cursor.0)),
        start_origin.1.saturating_add(cursor.1.saturating_sub(start_cursor.1)),
    )
}

#[cfg(target_os = "windows")]
mod imp {
    use std::ffi::c_void;
    use std::sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    };
    use std::time::Duration;
    use tauri::Manager;

    type Handle = *mut c_void;

    const GWLP_WNDPROC: i32 = -4;
    const WM_GETMINMAXINFO: u32 = 0x0024;
    const SM_SWAPBUTTON: i32 = 23;
    const VK_LBUTTON: i32 = 0x01;
    const VK_RBUTTON: i32 = 0x02;
    const SWP_NOSIZE: u32 = 0x0001;
    const SWP_NOZORDER: u32 = 0x0004;
    const SWP_NOACTIVATE: u32 = 0x0010;

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub(super) struct Point {
        pub x: i32,
        pub y: i32,
    }

    #[repr(C)]
    #[derive(Default, Clone, Copy)]
    pub(super) struct Rect {
        pub left: i32,
        pub top: i32,
        pub right: i32,
        pub bottom: i32,
    }

    #[repr(C)]
    pub(super) struct MinMaxInfo {
        pub reserved: Point,
        pub max_size: Point,
        pub max_position: Point,
        pub min_track_size: Point,
        pub max_track_size: Point,
    }

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowLongPtrW(hwnd: Handle, index: i32, new_long: isize) -> isize;
        fn CallWindowProcW(prev: usize, hwnd: Handle, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn DefWindowProcW(hwnd: Handle, msg: u32, wparam: usize, lparam: isize) -> isize;
        fn GetAsyncKeyState(vkey: i32) -> i16;
        fn GetSystemMetrics(index: i32) -> i32;
        fn GetCursorPos(point: *mut Point) -> i32;
        fn GetWindowRect(hwnd: Handle, rect: *mut Rect) -> i32;
        fn SetWindowPos(hwnd: Handle, after: Handle, x: i32, y: i32, cx: i32, cy: i32, flags: u32) -> i32;
        fn IsWindow(hwnd: Handle) -> i32;
        fn IsWindowVisible(hwnd: Handle) -> i32;
    }

    static PREV_WNDPROC: AtomicUsize = AtomicUsize::new(0);
    static DRAGGING: AtomicBool = AtomicBool::new(false);

    unsafe extern "system" fn wnd_proc(hwnd: Handle, msg: u32, wparam: usize, lparam: isize) -> isize {
        let prev = PREV_WNDPROC.load(Ordering::Acquire);
        let result = if prev != 0 {
            CallWindowProcW(prev, hwnd, msg, wparam, lparam)
        } else {
            DefWindowProcW(hwnd, msg, wparam, lparam)
        };
        if msg == WM_GETMINMAXINFO && lparam != 0 {
            let info = &mut *(lparam as *mut MinMaxInfo);
            info.max_track_size.x = info.max_track_size.x.max(4096);
            info.max_track_size.y = info.max_track_size.y.max(8192);
            return 0;
        }
        result
    }

    fn primary_button_down() -> bool {
        unsafe {
            let vk = if GetSystemMetrics(SM_SWAPBUTTON) != 0 {
                VK_RBUTTON
            } else {
                VK_LBUTTON
            };
            (GetAsyncKeyState(vk) as u16 & 0x8000) != 0
        }
    }

    pub fn install(window: &tauri::WebviewWindow) -> Result<(), String> {
        let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as Handle;
        let prev = unsafe { SetWindowLongPtrW(hwnd, GWLP_WNDPROC, wnd_proc as usize as isize) };
        if prev == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        PREV_WNDPROC.store(prev as usize, Ordering::Release);
        Ok(())
    }

    pub fn is_dragging() -> bool {
        DRAGGING.load(Ordering::Acquire)
    }

    // Native SC_MOVE / HTCAPTION dragging clamps borderless windows to the work
    // area top and triggers Aero Snap. Track physical cursor deltas and move via
    // SetWindowPos on the UI thread instead, matching macOS free placement.
    pub fn begin_drag(window: tauri::WebviewWindow) -> Result<(), String> {
        if !primary_button_down() {
            return Ok(());
        }
        if DRAGGING.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let hwnd = match window.hwnd() {
            Ok(h) => h.0 as usize,
            Err(e) => {
                DRAGGING.store(false, Ordering::Release);
                return Err(e.to_string());
            }
        };
        let mut start_cursor = Point::default();
        let mut start_rect = Rect::default();
        let ok = unsafe {
            GetCursorPos(&mut start_cursor) != 0 && GetWindowRect(hwnd as Handle, &mut start_rect) != 0
        };
        if !ok {
            DRAGGING.store(false, Ordering::Release);
            return Err(std::io::Error::last_os_error().to_string());
        }

        std::thread::spawn(move || {
            let mut last = (start_rect.left, start_rect.top);
            let pending = Arc::new(AtomicBool::new(false));
            loop {
                std::thread::sleep(Duration::from_millis(8));
                let alive = primary_button_down()
                    && unsafe { IsWindow(hwnd as Handle) != 0 && IsWindowVisible(hwnd as Handle) != 0 };
                let mut cur = Point::default();
                let has_cursor = unsafe { GetCursorPos(&mut cur) != 0 };
                let next = if has_cursor {
                    super::drag_target((start_rect.left, start_rect.top), (start_cursor.x, start_cursor.y), (cur.x, cur.y))
                } else {
                    last
                };
                if !alive {
                    if next != last && unsafe { IsWindow(hwnd as Handle) != 0 } {
                        let _ = window.app_handle().run_on_main_thread(move || unsafe {
                            if IsWindow(hwnd as Handle) != 0 {
                                SetWindowPos(
                                    hwnd as Handle,
                                    std::ptr::null_mut(),
                                    next.0,
                                    next.1,
                                    0,
                                    0,
                                    SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                                );
                            }
                        });
                    }
                    break;
                }
                if !has_cursor || next == last || pending.swap(true, Ordering::AcqRel) {
                    continue;
                }
                last = next;
                let flag = pending.clone();
                let res = window.app_handle().run_on_main_thread(move || {
                    unsafe {
                        if IsWindow(hwnd as Handle) != 0 {
                            SetWindowPos(
                                hwnd as Handle,
                                std::ptr::null_mut(),
                                next.0,
                                next.1,
                                0,
                                0,
                                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
                            );
                        }
                    }
                    flag.store(false, Ordering::Release);
                });
                if res.is_err() {
                    break;
                }
            }
            DRAGGING.store(false, Ordering::Release);
        });
        Ok(())
    }
}

#[cfg(target_os = "windows")]
pub use imp::{begin_drag, install, is_dragging};

#[cfg(not(target_os = "windows"))]
#[allow(dead_code)]
pub fn is_dragging() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drag_target_allows_negative_upper_screen_and_multimonitor_coords() {
        // Dragging upward by 650px moves window.y to -550 so the visible character reaches screen top.
        assert_eq!(drag_target((400, 100), (520, 700), (520, 50)), (400, -550));
        // Dragging onto a secondary monitor with negative X/Y coordinates preserves 1:1 cursor offset.
        assert_eq!(drag_target((-1500, -400), (-1300, 200), (-1700, -100)), (-1900, -700));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn win64_abi_matches_window_structs() {
        assert_eq!(std::mem::size_of::<imp::Point>(), 8);
        assert_eq!(std::mem::size_of::<imp::Rect>(), 16);
        assert_eq!(std::mem::size_of::<imp::MinMaxInfo>(), 40);
    }
}
