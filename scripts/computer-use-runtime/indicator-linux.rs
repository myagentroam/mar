//! A shaped, input-transparent X11 overlay. The owner pipe defines its lifetime.
use std::{
    error::Error,
    io::{self, Read, Write},
    os::fd::AsRawFd,
};
use x11rb::{
    connection::Connection,
    protocol::{randr, shape, xproto::*, Event},
    rust_connection::RustConnection,
    COPY_DEPTH_FROM_PARENT,
};

fn main() -> Result<(), Box<dyn Error>> {
    let (conn, screen_number) = x11rb::connect(None)?;
    let screen = &conn.setup().roots[screen_number];
    let monitor = randr::get_monitors(&conn, screen.root, true)
        .ok()
        .and_then(|cookie| cookie.reply().ok())
        .and_then(|reply| reply.monitors.into_iter().find(|monitor| monitor.primary));
    let (x, y, w, h) = monitor.map(|m| (m.x, m.y, m.width, m.height)).unwrap_or((
        0,
        0,
        screen.width_in_pixels,
        screen.height_in_pixels,
    ));
    if w < 128 || h < 42 || w > i16::MAX as u16 || h > i16::MAX as u16 {
        return Err("unsupported primary display geometry".into());
    }
    let orange = conn
        .alloc_color(screen.default_colormap, u16::MAX, 0x8080, 0)?
        .reply()?
        .pixel;
    let window = conn.generate_id()?;
    let gc = conn.generate_id()?;
    let font = conn.generate_id()?;
    conn.open_font(font, b"fixed")?.check()?;
    conn.create_window(
        COPY_DEPTH_FROM_PARENT,
        window,
        screen.root,
        x,
        y,
        w,
        h,
        0,
        WindowClass::INPUT_OUTPUT,
        screen.root_visual,
        &CreateWindowAux::new()
            .background_pixel(orange)
            .override_redirect(1)
            .save_under(1)
            .event_mask(EventMask::VISIBILITY_CHANGE),
    )?
    .check()?;
    conn.change_property(
        PropMode::REPLACE,
        window,
        AtomEnum::WM_NAME,
        AtomEnum::STRING,
        8,
        10,
        b"AI CONTROL",
    )?
    .check()?;
    conn.create_gc(
        gc,
        window,
        &CreateGCAux::new()
            .foreground(screen.white_pixel)
            .background(orange)
            .font(font),
    )?
    .check()?;
    let rect = |x, y, width, height| Rectangle {
        x,
        y,
        width,
        height,
    };
    let frame = [
        rect(0, 0, w, 4),
        rect(0, (h - 4) as i16, w, 4),
        rect(0, 4, 4, h - 8),
        rect((w - 4) as i16, 4, 4, h - 8),
        rect(10, 10, 104, 26),
    ];
    shape::rectangles(
        &conn,
        shape::SO::SET,
        shape::SK::BOUNDING,
        ClipOrdering::UNSORTED,
        window,
        0,
        0,
        &frame,
    )?
    .check()?;
    shape::rectangles(
        &conn,
        shape::SO::SET,
        shape::SK::INPUT,
        ClipOrdering::UNSORTED,
        window,
        0,
        0,
        &[],
    )?
    .check()?;
    // The server repaints the label from its background pixmap after exposure.
    let badge = conn.generate_id()?;
    conn.create_pixmap(screen.root_depth, badge, window, 104, 26)?
        .check()?;
    conn.change_gc(gc, &ChangeGCAux::new().foreground(orange))?
        .check()?;
    conn.poly_fill_rectangle(badge, gc, &[rect(0, 0, 104, 26)])?
        .check()?;
    conn.change_gc(gc, &ChangeGCAux::new().foreground(screen.white_pixel))?
        .check()?;
    conn.image_text8(badge, gc, 19, 17, b"AI CONTROL")?
        .check()?;
    let label = conn.generate_id()?;
    conn.create_window(
        COPY_DEPTH_FROM_PARENT,
        label,
        window,
        10,
        10,
        104,
        26,
        0,
        WindowClass::INPUT_OUTPUT,
        screen.root_visual,
        &CreateWindowAux::new().background_pixmap(badge),
    )?
    .check()?;
    conn.map_window(label)?.check()?;
    conn.map_window(window)?.check()?;
    println!("MAR_INDICATOR_READY");
    io::stdout().flush()?;
    keep_visible(&conn, window)?;
    conn.destroy_window(window)?.check()?;
    Ok(())
}

fn keep_visible(conn: &RustConnection, window: Window) -> Result<(), Box<dyn Error>> {
    let mut owner = io::stdin().lock();
    let mut fds = [
        libc::pollfd {
            fd: owner.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: conn.stream().as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    loop {
        // Drain before polling: x11rb can already have read events while waiting
        // for a checked request. Restacking does not activate the window.
        let mut obscured = false;
        while let Some(event) = conn.poll_for_event()? {
            if let Event::VisibilityNotify(event) = event {
                obscured = event.state != Visibility::UNOBSCURED;
            }
        }
        if obscured {
            conn.configure_window(
                window,
                &ConfigureWindowAux::new().stack_mode(StackMode::ABOVE),
            )?
            .check()?;
            continue;
        }
        // SAFETY: poll borrows the live array of descriptors for this call only.
        if unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, -1) } < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(error.into());
        }
        if fds[0].revents != 0 && owner.read(&mut [0; 256])? == 0 {
            return Ok(());
        }
    }
}
