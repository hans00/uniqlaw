// Canvas spike (docs/design/apps.md §6, P4): three ways to draw N nodes in the desktop window, timed.
//   a  one Slint Path a node (`for`)          b  tiny-skia into one Image        c  an SVG string as one Image
// usage: canvas-spike <a|b|c|text> <n> <frames> [static]
slint::include_modules!();
use slint::{ComponentHandle, Image, Model, ModelRc, Rgba8Pixel, SharedPixelBuffer, VecModel};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Instant;

#[derive(Clone, Copy)]
struct Shape { kind: u8, x: f32, y: f32, s: f32, rgb: (u8, u8, u8) }

fn scene(n: usize, t: f32) -> Vec<Shape> {
    let cols = (n as f32 * 4.0 / 3.0).sqrt().ceil() as usize;
    let rows = n.div_ceil(cols);
    let (cw, ch) = (800.0 / cols as f32, 600.0 / rows as f32);
    (0..n).map(|i| {
        let (cx, cy) = ((i % cols) as f32 * cw + cw / 2.0, (i / cols) as f32 * ch + ch / 2.0);
        let wob = (t + i as f32 * 0.37).sin() * cw * 0.15;
        let h = (i * 47 % 360) as f32;
        Shape { kind: (i % 4) as u8, x: cx + wob, y: cy, s: cw.min(ch) * 0.4, rgb: hsl(h) }
    }).collect()
}
fn hsl(h: f32) -> (u8, u8, u8) {
    let f = |n: f32| { let k = (n + h / 30.0) % 12.0; let a = 0.6 * 0.5; ((0.5 - a * (k - 3.0).min(9.0 - k).min(1.0).max(-1.0)) * 255.0) as u8 };
    (f(0.0), f(8.0), f(4.0))
}
/// Every shape as SVG path data (what way a needs, and what the shared module would hand over).
fn d(s: &Shape) -> String {
    let (x, y, r) = (s.x, s.y, s.s);
    match s.kind {
        0 => format!("M{:.2} {:.2}h{:.2}v{:.2}h{:.2}Z", x - r, y - r, 2.0 * r, 2.0 * r, -2.0 * r),
        1 => format!("M{:.2} {:.2}A{r:.2} {r:.2} 0 1 0 {:.2} {:.2}A{r:.2} {r:.2} 0 1 0 {:.2} {:.2}Z", x - r, y, x + r, y, x - r, y),
        2 => format!("M{:.2} {:.2}C{:.2} {:.2} {:.2} {:.2} {:.2} {:.2}", x - r, y + r, x - r, y - r, x + r, y + r, x + r, y - r),
        _ => format!("M{:.2} {:.2}L{:.2} {:.2}L{:.2} {:.2}Z", x, y - r, x + r, y + r, x - r, y + r),
    }
}
fn svg(shapes: &[Shape], text: bool) -> String {
    let mut s = String::with_capacity(shapes.len() * 120);
    s.push_str(r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" width="800" height="600">"#);
    for (i, sh) in shapes.iter().enumerate() {
        let (r, g, b) = sh.rgb;
        if sh.kind == 2 { s.push_str(&format!(r#"<path d="{}" fill="none" stroke="rgb({r},{g},{b})" stroke-width="2"/>"#, d(sh))); }
        else { s.push_str(&format!(r#"<path d="{}" fill="rgb({r},{g},{b})"/>"#, d(sh))); }
        if text && i % 10 == 0 { s.push_str(&format!(r#"<text x="{:.1}" y="{:.1}" font-size="12" fill="white" text-anchor="middle">{}</text>"#, sh.x, sh.y, i)); }
    }
    s.push_str("</svg>");
    s
}
#[cfg(feature = "direct")]
fn raster(shapes: &[Shape], w: u32, h: u32) -> SharedPixelBuffer<Rgba8Pixel> {
    use tiny_skia::*;
    let mut pm = Pixmap::new(w, h).unwrap();
    let tf = Transform::from_scale(w as f32 / 800.0, h as f32 / 600.0);
    for sh in shapes {
        let (x, y, r) = (sh.x, sh.y, sh.s);
        let mut pb = PathBuilder::new();
        match sh.kind {
            0 => { pb.push_rect(Rect::from_xywh(x - r, y - r, 2.0 * r, 2.0 * r).unwrap()); }
            1 => { pb.push_circle(x, y, r); }
            2 => { pb.move_to(x - r, y + r); pb.cubic_to(x - r, y - r, x + r, y + r, x + r, y - r); }
            _ => { pb.move_to(x, y - r); pb.line_to(x + r, y + r); pb.line_to(x - r, y + r); pb.close(); }
        }
        let Some(path) = pb.finish() else { continue };
        let mut paint = Paint::default();
        paint.set_color_rgba8(sh.rgb.0, sh.rgb.1, sh.rgb.2, 255);
        paint.anti_alias = true;
        if sh.kind == 2 { pm.stroke_path(&path, &paint, &Stroke { width: 2.0, ..Default::default() }, tf, None); }
        else { pm.fill_path(&path, &paint, FillRule::Winding, tf, None); }
    }
    SharedPixelBuffer::clone_from_slice(pm.data(), w, h)
}
#[cfg(not(feature = "direct"))]
fn raster(_: &[Shape], w: u32, h: u32) -> SharedPixelBuffer<Rgba8Pixel> { SharedPixelBuffer::new(w, h) }

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let mode = a.get(1).cloned().unwrap_or("c".into());
    let n: usize = a.get(2).and_then(|s| s.parse().ok()).unwrap_or(1000);
    let frames: u32 = a.get(3).and_then(|s| s.parse().ok()).unwrap_or(120);
    let still = a.get(4).map(|s| s == "static").unwrap_or(false);
    let ui = Spike::new().unwrap();
    let model = Rc::new(VecModel::<N>::default());
    ui.set_nodes(ModelRc::from(model.clone()));
    ui.set_mode(if mode == "a" { 0 } else { 1 });
    if mode == "text" { ui.set_label("Slint 的字 Text 123 視窗".into()); }

    let prep = Rc::new(Cell::new(0f64));
    let update = {
        let (ui, model, mode, prep) = (ui.as_weak(), model.clone(), mode.clone(), prep.clone());
        move |t: f32| {
            let ui = ui.unwrap();
            let t0 = Instant::now();
            let shapes = scene(n, t);
            match mode.as_str() {
                "a" => {
                    let rows: Vec<N> = shapes.iter().map(|s| { let c = slint::Color::from_rgb_u8(s.rgb.0, s.rgb.1, s.rgb.2);
                        N { d: d(s).into(), fill: if s.kind == 2 { slint::Color::from_argb_u8(0, 0, 0, 0) } else { c }, stroke: if s.kind == 2 { c } else { slint::Color::from_argb_u8(0, 0, 0, 0) }, sw: if s.kind == 2 { 2.0 } else { 0.0 } } }).collect();
                    if model.row_count() == rows.len() { for (i, r) in rows.into_iter().enumerate() { model.set_row_data(i, r); } } else { model.set_vec(rows); }
                }
                "b" => { let f = ui.window().scale_factor(); ui.set_img(Image::from_rgba8_premultiplied(raster(&shapes, (800.0 * f) as u32, (600.0 * f) as u32))); }
                "text" => {
                    let s = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600" width="800" height="600"><rect width="800" height="600" fill="#101418"/><text x="20" y="260" font-size="20" fill="white">SVG 的字 Text 123 視窗</text><g transform="translate(400 150) rotate(30)"><text x="0" y="0" font-size="28" font-weight="700" fill="#35c6b1" text-anchor="middle">轉 30° Bold 粗體</text></g><clipPath id="c"><circle cx="600" cy="400" r="60"/></clipPath><g clip-path="url(#c)"><rect x="500" y="300" width="200" height="200" fill="#5b8def"/><text x="600" y="410" font-size="40" fill="white" text-anchor="middle">CLIPPED 裁切</text></g></svg>"##;
                    ui.set_img(Image::load_from_svg_data(s.as_bytes()).unwrap());
                }
                _ => { let s = svg(&shapes, mode == "ct"); ui.set_img(Image::load_from_svg_data(s.as_bytes()).unwrap()); }
            }
            prep.set(prep.get() + t0.elapsed().as_secs_f64() * 1000.0);
        }
    };
    let start = Instant::now();
    update(0.0);
    let first_prep = prep.get();
    prep.set(0.0);

    let count = Rc::new(Cell::new(0u32));
    let stamps = Rc::new(RefCell::new(Vec::<f64>::new()));
    let first = Rc::new(Cell::new(0f64));
    {
        let (count, stamps, first) = (count.clone(), stamps.clone(), first.clone());
        ui.window().set_rendering_notifier(move |state, _| {
            if let slint::RenderingState::AfterRendering = state {
                if count.get() == 0 { first.set(start.elapsed().as_secs_f64() * 1000.0); }
                count.set(count.get() + 1);
                stamps.borrow_mut().push(start.elapsed().as_secs_f64() * 1000.0);
            }
        }).unwrap();
    }
    let timer = slint::Timer::default();
    {
        let (count, stamps, first, prep, ui2, mode) = (count.clone(), stamps.clone(), first.clone(), prep.clone(), ui.as_weak(), mode.clone());
        let seen = Cell::new(0u32);
        let ticks = Cell::new(0u32);
        timer.start(slint::TimerMode::Repeated, std::time::Duration::from_millis(1), move || {
            let c = count.get();
            ticks.set(ticks.get() + 1);
            if mode == "text" && c >= 3 { if let Ok(buf) = ui2.unwrap().window().take_snapshot() { let _ = std::fs::write("text.rgba", buf.as_bytes()); println!("snapshot {}x{}", buf.width(), buf.height()); } slint::quit_event_loop().unwrap(); return; }
            if c > frames || (still && ticks.get() > 400) {
                let s = stamps.borrow();
                let span = s[s.len() - 1] - s[1.min(s.len() - 1)];
                let per = if s.len() > 2 { span / (s.len() - 2) as f64 } else { 0.0 };
                println!("mode={mode} n={n} first_prep_ms={first_prep:.2} first_frame_ms={:.1} frames={} frame_ms={per:.2} prep_ms={:.2}", first.get(), s.len(), prep.get() / (seen.get().max(1)) as f64);
                slint::quit_event_loop().unwrap();
                return;
            }
            if still || c == seen.get() { return; } // wait for the frame to be drawn before the next change
            seen.set(c);
            update(c as f32 * 0.1);
        });
    }
    ui.run().unwrap();
}
