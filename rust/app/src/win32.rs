//! Windows-only helpers Tauri does not expose.
//!
//! Opacity: Tauri v2 has no window-opacity API. Electron solves it with
//! `WS_EX_LAYERED` + `SetLayeredWindowAttributes(LWA_ALPHA)`, which is also the
//! correct Win32 way to fade a whole top-level window including the WebView2
//! child. Uniform alpha only; no click-through flag is touched.

#[cfg(windows)]
pub fn set_opacity(win: &tauri::WebviewWindow, value: f64) -> bool {
    use windows::Win32::Foundation::COLORREF;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE,
        LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
        WS_EX_LAYERED,
    };

    let Ok(hwnd) = win.hwnd() else {
        return false;
    };
    let alpha = (value.clamp(0.0, 1.0) * 255.0).round() as u8;
    /* HWND is a raw pointer, which is not `Send`; the numeric handle is. */
    let raw = hwnd.0 as isize;

    let scheduled = win.run_on_main_thread(move || unsafe {
        let hwnd = windows::Win32::Foundation::HWND(raw as *mut core::ffi::c_void);
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        if style & (WS_EX_LAYERED.0 as isize) == 0 {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED.0 as isize);
            let _ = SetWindowPos(
                hwnd,
                None,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
            );
        }
        let _ = SetLayeredWindowAttributes(hwnd, COLORREF(0), alpha, LWA_ALPHA);
    });

    scheduled.is_ok()
}

#[cfg(not(windows))]
pub fn set_opacity(_win: &tauri::WebviewWindow, _value: f64) -> bool {
    false
}
