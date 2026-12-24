//! An agent's desktop in the window (docs §18.6p): the viewer's side of RFB (RFC 6143) over a unix socket the app
//! process opened to the daemon. The daemon drops what operates the desktop unless this viewer has taken it over, so
//! nothing here has to be trusted for that.
use flate2::{Decompress, FlushDecompress, Status};
use slint::platform::Key;
use slint::{Rgba8Pixel, SharedPixelBuffer};
use std::io::{BufReader, Error, ErrorKind, Read, Result, Write};
use std::os::unix::net::UnixStream;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant};

pub enum Event {
    /// The whole screen. The next one is asked for once `done` is dropped, so a busy window gets fewer pictures.
    Frame { picture: SharedPixelBuffer<Rgba8Pixel>, done: Sender<()> },
    /// Something was copied in the desktop.
    Clip(String),
}

enum Out { Bytes(Vec<u8>), Wait(Duration) }

/// Drawn at most this often.
const FRAME: Duration = Duration::from_millis(33);
/// Typed text goes one key at a time: the X server lends characters no keyboard has a spare key in turn, and sent at
/// once they come out as others (docs §18.6k).
const KEY_GAP: Duration = Duration::from_millis(10);
const MAX_SIDE: usize = 8192;
const MAX_MESSAGE: usize = 32 * 1024 * 1024;

const RAW: i32 = 0;
const COPY_RECT: i32 = 1;
const ZRLE: i32 = 16;
const DESKTOP_SIZE: i32 = -223;
/// Asked for and its picture skipped: the server then draws the pointer into the screen only while someone else moves it.
const CURSOR: i32 = -239;
const EXTENDED_CLIPBOARD: i32 = 0xC0A1_E5CEu32 as i32;
const CLIP_TEXT: u32 = 1;
const CLIP_REQUEST: u32 = 1 << 25;
const CLIP_NOTIFY: u32 = 1 << 27;
const CLIP_PROVIDE: u32 = 1 << 28;

/// One viewer; ends when dropped.
pub struct Screen { sock: UnixStream, out: Sender<Out>, held: Vec<u32>, buttons: u8, at: (u16, u16), wheel: (f32, f32) }

impl Screen {
    /// `on` is called on the reading thread.
    pub fn open(path: &str, on: impl Fn(Event) + Send + 'static) -> Result<Screen> { Self::over(UnixStream::connect(path)?, on) }

    pub fn over(sock: UnixStream, on: impl Fn(Event) + Send + 'static) -> Result<Screen> {
        let (out, rx) = channel();
        let (reader, writer) = (sock.try_clone()?, sock.try_clone()?);
        std::thread::spawn(move || write(writer, rx));
        let o = out.clone();
        std::thread::spawn(move || {
            // An end is told by the app process, which knows why.
            let r = reader.try_clone().and_then(|s| Reader { s: BufReader::with_capacity(1 << 16, s), out: o, on: &on }.run());
            if let Err(e) = r {
                if e.kind() == ErrorKind::InvalidData { eprintln!("uniqlaw-window: the desktop's screen: {e}"); }
            }
            let _ = reader.shutdown(std::net::Shutdown::Both);
        });
        Ok(Screen { sock, out, held: vec![], buttons: 0, at: (0, 0), wheel: (0., 0.) })
    }

    fn send(&self, b: Vec<u8>) { let _ = self.out.send(Out::Bytes(b)); }
    fn point(&self, buttons: u8) {
        let ((x, y), mut b) = (self.at, vec![5, buttons]);
        b.extend(x.to_be_bytes());
        b.extend(y.to_be_bytes());
        self.send(b);
    }
    /// The pointer moved to a pixel of the desktop, or `button` (0 left, 1 middle, 2 right) went down or up there.
    pub fn pointer(&mut self, x: f32, y: f32, button: Option<(u8, bool)>) {
        self.at = (x.clamp(0., 65535.) as u16, y.clamp(0., 65535.) as u16);
        if let Some((b, down)) = button { if down { self.buttons |= 1 << b } else { self.buttons &= !(1 << b) } }
        self.point(self.buttons);
    }
    /// Turning the wheel is a click of buttons 4 to 7, one for each step.
    pub fn scroll(&mut self, dx: f32, dy: f32) {
        const STEP: f32 = 40.;
        self.wheel = (self.wheel.0 + dx, self.wheel.1 + dy);
        let turn = |d: f32, up: u8, down: u8| {
            let n = (d / STEP).trunc();
            for _ in 0..(n.abs() as usize).min(20) { let b = 1 << if n > 0. { up } else { down }; self.point(self.buttons | b); self.point(self.buttons); }
            d - n * STEP
        };
        self.wheel = (turn(self.wheel.0, 5, 6), turn(self.wheel.1, 3, 4));
    }
    /// A key as Slint names it. False: not one the desktop can have.
    pub fn key(&mut self, text: &str, down: bool) -> bool {
        let Some(k) = keysym(text) else { return false };
        if down {
            if !self.held.contains(&k) { self.held.push(k); }
            self.send(key_event(k, true));
        } else if let Some(i) = self.held.iter().position(|x| *x == k) {
            self.held.remove(i);
            self.send(key_event(k, false));
        } else {
            // Another character than went down ("!" with Shift let go first is "1"): which key it was isn't told.
            let (keep, up): (Vec<u32>, Vec<u32>) = self.held.iter().partition(|k| (0xffe1..=0xffee).contains(*k) || **k == 0xfe03);
            self.held = keep;
            for k in up { self.send(key_event(k, false)); }
        }
        true
    }
    /// Lets go of whatever is down (the window lost the keyboard, or the desktop is given back).
    pub fn let_go(&mut self) {
        for k in std::mem::take(&mut self.held) { self.send(key_event(k, false)); }
        if std::mem::take(&mut self.buttons) != 0 { self.point(0); }
    }
    pub fn type_text(&self, text: &str) {
        for c in text.chars().filter(|c| *c != '\r') {
            let k = if c == '\n' { 0xff0d } else if c == '\t' { 0xff09 } else { char_keysym(c) };
            self.send([key_event(k, true), key_event(k, false)].concat());
            let _ = self.out.send(Out::Wait(KEY_GAP));
        }
    }
}
impl Drop for Screen { fn drop(&mut self) { let _ = self.sock.shutdown(std::net::Shutdown::Both); } }

fn write(mut s: UnixStream, rx: Receiver<Out>) {
    for o in rx {
        match o {
            Out::Bytes(b) => if s.write_all(&b).is_err() { return },
            Out::Wait(d) => std::thread::sleep(d),
        }
    }
}

fn key_event(k: u32, down: bool) -> Vec<u8> { let mut b = vec![4, down as u8, 0, 0]; b.extend(k.to_be_bytes()); b }
fn char_keysym(c: char) -> u32 { match c as u32 { u @ (0x20..=0x7e | 0xa0..=0xff) => u, u => 0x0100_0000 | u } }

/// X's name for a key Slint reports.
pub fn keysym(text: &str) -> Option<u32> {
    let mut it = text.chars();
    let (c, None) = (it.next()?, it.next()) else { return None };
    const KEYS: [(Key, u32); 33] = [
        (Key::Backspace, 0xff08), (Key::Tab, 0xff09), (Key::Backtab, 0xff09), (Key::Return, 0xff0d), (Key::Escape, 0xff1b), (Key::Delete, 0xffff),
        (Key::Shift, 0xffe1), (Key::ShiftR, 0xffe2), (Key::Control, 0xffe3), (Key::ControlR, 0xffe4), (Key::Alt, 0xffe9), (Key::AltGr, 0xfe03),
        (Key::Meta, 0xffeb), (Key::MetaR, 0xffec),
        (Key::Home, 0xff50), (Key::LeftArrow, 0xff51), (Key::UpArrow, 0xff52), (Key::RightArrow, 0xff53), (Key::DownArrow, 0xff54),
        (Key::PageUp, 0xff55), (Key::PageDown, 0xff56), (Key::End, 0xff57), (Key::Insert, 0xff63), (Key::Menu, 0xff67), (Key::Pause, 0xff13),
        (Key::F1, 0xffbe), (Key::F2, 0xffbf), (Key::F3, 0xffc0), (Key::F4, 0xffc1), (Key::F5, 0xffc2), (Key::F6, 0xffc3), (Key::F7, 0xffc4), (Key::F8, 0xffc5),
    ];
    const MORE: [(Key, u32); 4] = [(Key::F9, 0xffc6), (Key::F10, 0xffc7), (Key::F11, 0xffc8), (Key::F12, 0xffc9)];
    if let Some((_, k)) = KEYS.iter().chain(&MORE).find(|(k, _)| char::from(k.clone()) == c) { return Some(*k); }
    // Slint's other keys are in a private area; other control characters are no keys.
    if c.is_control() || ('\u{f700}'..='\u{f8ff}').contains(&c) { return None; }
    Some(char_keysym(c))
}

fn bad(why: &str) -> Error { Error::new(ErrorKind::InvalidData, why.to_string()) }

struct Reader<'a> { s: BufReader<UnixStream>, out: Sender<Out>, on: &'a dyn Fn(Event) }

impl Reader<'_> {
    fn bytes(&mut self, n: usize) -> Result<Vec<u8>> {
        if n > MAX_MESSAGE.max(MAX_SIDE * MAX_SIDE * 4) { return Err(bad("a message that is too long")); }
        let mut b = vec![0; n];
        self.s.read_exact(&mut b)?;
        Ok(b)
    }
    fn u8(&mut self) -> Result<u8> { Ok(self.bytes(1)?[0]) }
    fn u16(&mut self) -> Result<usize> { let b = self.bytes(2)?; Ok(u16::from_be_bytes([b[0], b[1]]) as usize) }
    fn i32(&mut self) -> Result<i32> { let b = self.bytes(4)?; Ok(i32::from_be_bytes([b[0], b[1], b[2], b[3]])) }
    fn send(&self, b: Vec<u8>) { let _ = self.out.send(Out::Bytes(b)); }
    fn ask(&self, f: &Frame, incremental: bool) {
        let mut b = vec![3, incremental as u8, 0, 0, 0, 0];
        b.extend((f.w as u16).to_be_bytes());
        b.extend((f.h as u16).to_be_bytes());
        self.send(b);
    }

    fn run(mut self) -> Result<()> {
        if !self.bytes(12)?.starts_with(b"RFB 003.") { return Err(bad("not a VNC server")); }
        self.send(b"RFB 003.008\n".to_vec());
        let n = self.u8()? as usize;
        if !self.bytes(n)?.contains(&1) { return Err(bad("it wants a password")); }
        self.send(vec![1]);
        if self.i32()? != 0 { return Err(bad("refused")); }
        self.send(vec![1]);
        let (w, h) = (self.u16()?, self.u16()?);
        self.bytes(16)?;
        let n = self.i32()? as usize;
        self.bytes(n)?;
        let mut f = Frame::new(w, h)?;
        // 32 bits, red first: the bytes of a pixel are R, G, B and one unused.
        self.send(vec![0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0]);
        let enc = [ZRLE, COPY_RECT, RAW, DESKTOP_SIZE, CURSOR, EXTENDED_CLIPBOARD];
        let mut b = vec![2, 0, 0, enc.len() as u8];
        for e in enc { b.extend(e.to_be_bytes()); }
        self.send(b);
        self.ask(&f, false);
        let mut z = Decompress::new(true);
        loop {
            match self.u8()? {
                0 => self.update(&mut f, &mut z)?,
                1 => { self.bytes(3)?; let n = self.u16()?; self.bytes(6 * n)?; }
                2 => {}
                3 => self.clipboard()?,
                t => return Err(bad(&format!("unknown message {t}"))),
            }
        }
    }

    fn update(&mut self, f: &mut Frame, z: &mut Decompress) -> Result<()> {
        let began = Instant::now();
        self.u8()?;
        let (mut resized, mut drawn) = (false, false);
        for _ in 0..self.u16()? {
            let (x, y, w, h, enc) = (self.u16()?, self.u16()?, self.u16()?, self.u16()?, self.i32()?);
            match enc {
                DESKTOP_SIZE => { *f = Frame::new(w, h)?; resized = true; continue; }
                CURSOR => { self.bytes(w * h * 4 + w.div_ceil(8) * h)?; continue; }
                _ => {}
            }
            if x + w > f.w || y + h > f.h { return Err(bad("a piece outside the screen")); }
            drawn = true;
            match enc {
                RAW => { let b = self.bytes(w * h * 4)?; for (i, p) in b.chunks_exact(4).enumerate() { f.set(x + i % w, y + i / w, [p[0], p[1], p[2]]); } }
                COPY_RECT => { let (sx, sy) = (self.u16()?, self.u16()?); f.copy(sx, sy, x, y, w, h)?; }
                ZRLE => { let n = self.i32()? as usize; let b = self.bytes(n)?; let b = inflate(z, &b, w * h * 4 + 1_000_000)?; f.zrle(&b, x, y, w, h)?; }
                e => return Err(bad(&format!("unknown encoding {e}"))),
            }
        }
        if drawn {
            let (done, wait) = channel();
            (self.on)(Event::Frame { picture: SharedPixelBuffer::clone_from_slice(&f.px, f.w as u32, f.h as u32), done });
            let _ = wait.recv_timeout(Duration::from_secs(1));
            std::thread::sleep(FRAME.saturating_sub(began.elapsed()));
        }
        self.ask(f, !resized);
        Ok(())
    }

    fn clipboard(&mut self) -> Result<()> {
        self.bytes(3)?;
        let n = self.i32()?;
        let b = self.bytes(n.unsigned_abs() as usize)?;
        if n >= 0 { (self.on)(Event::Clip(b.iter().map(|c| *c as char).collect())); return Ok(()); }
        let Some((flags, data)) = b.split_first_chunk::<4>() else { return Err(bad("a clipboard message that is too short")) };
        let flags = u32::from_be_bytes(*flags);
        if flags & CLIP_NOTIFY != 0 && flags & CLIP_TEXT != 0 {
            let mut m = vec![6, 0, 0, 0];
            m.extend((-4i32).to_be_bytes());
            m.extend((CLIP_REQUEST | CLIP_TEXT).to_be_bytes());
            self.send(m);
        } else if flags & CLIP_PROVIDE != 0 && flags & CLIP_TEXT != 0 {
            let t = inflate(&mut Decompress::new(true), data, MAX_MESSAGE)?;
            if let Some((len, t)) = t.split_first_chunk::<4>() {
                let t = &t[..t.len().min(u32::from_be_bytes(*len) as usize)];
                (self.on)(Event::Clip(String::from_utf8_lossy(t).trim_end_matches('\0').replace("\r\n", "\n")));
            }
        }
        Ok(())
    }
}

/// All that `data` gives; `z` goes on from the piece before (ZRLE is one stream over all of them).
fn inflate(z: &mut Decompress, data: &[u8], max: usize) -> Result<Vec<u8>> {
    let (mut out, start) = (Vec::with_capacity((data.len() * 4).clamp(4096, 1 << 22)), z.total_in());
    loop {
        if out.len() == out.capacity() { out.reserve(out.len().max(4096)); }
        let at = (z.total_in() - start) as usize;
        let before = out.len();
        let s = z.decompress_vec(&data[at..], &mut out, FlushDecompress::Sync).map_err(|_| bad("data that can't be unpacked"))?;
        if out.len() > max { return Err(bad("too much data for its size")); }
        // Room left and nothing new: that was all.
        if s == Status::StreamEnd || (out.len() < out.capacity() && ((z.total_in() - start) as usize == data.len() || out.len() == before)) { return Ok(out); }
    }
}

struct Frame { w: usize, h: usize, px: Vec<u8> }

impl Frame {
    fn new(w: usize, h: usize) -> Result<Frame> {
        if w == 0 || h == 0 || w > MAX_SIDE || h > MAX_SIDE { return Err(bad("a screen of an impossible size")); }
        Ok(Frame { w, h, px: [0, 0, 0, 255].repeat(w * h) })
    }
    fn set(&mut self, x: usize, y: usize, c: [u8; 3]) { let i = (y * self.w + x) * 4; self.px[i..i + 3].copy_from_slice(&c); }
    fn copy(&mut self, sx: usize, sy: usize, x: usize, y: usize, w: usize, h: usize) -> Result<()> {
        if sx + w > self.w || sy + h > self.h { return Err(bad("a copy from outside the screen")); }
        let row = |i: usize| if y > sy { h - 1 - i } else { i };
        for r in (0..h).map(row) { let from = ((sy + r) * self.w + sx) * 4; self.px.copy_within(from..from + w * 4, ((y + r) * self.w + x) * 4); }
        Ok(())
    }

    /// RFC 6143 §7.7.6: tiles of 64x64, each in the way that was shortest.
    fn zrle(&mut self, b: &[u8], x: usize, y: usize, w: usize, h: usize) -> Result<()> {
        let mut b = Tiles { b };
        for ty in (y..y + h).step_by(64) {
            for tx in (x..x + w).step_by(64) {
                let (tw, th) = (64.min(x + w - tx), 64.min(y + h - ty));
                let kind = b.byte()? as usize;
                let colours = match kind { 0 | 128 => 0, 1 => 1, 2..=16 => kind, 130..=255 => kind - 128, _ => return Err(bad("an unknown kind of tile")) };
                let palette = (0..colours).map(|_| b.pixel()).collect::<Result<Vec<_>>>()?;
                let pick = |i: usize| palette.get(i).copied().ok_or_else(|| bad("a colour the tile doesn't have"));
                match kind {
                    0 => for i in 0..tw * th { let c = b.pixel()?; self.set(tx + i % tw, ty + i / tw, c); },
                    1 => for i in 0..tw * th { self.set(tx + i % tw, ty + i / tw, palette[0]); },
                    2..=16 => {
                        let bits = match kind { 2 => 1, 3 | 4 => 2, _ => 4 };
                        for r in 0..th {
                            let line = b.take((tw * bits).div_ceil(8))?;
                            for c in 0..tw { let i = line[c * bits / 8] >> (8 - bits - c * bits % 8) & ((1 << bits) - 1); self.set(tx + c, ty + r, pick(i as usize)?); }
                        }
                    }
                    _ => {
                        let mut i = 0;
                        while i < tw * th {
                            let (c, run) = if kind == 128 { (b.pixel()?, b.run()?) } else {
                                let k = b.byte()? as usize;
                                (pick(k & 127)?, if k & 128 != 0 { b.run()? } else { 1 })
                            };
                            if i + run > tw * th { return Err(bad("a run past its tile")); }
                            for i in i..i + run { self.set(tx + i % tw, ty + i / tw, c); }
                            i += run;
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

struct Tiles<'a> { b: &'a [u8] }
impl<'a> Tiles<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8]> {
        let (a, rest) = self.b.split_at_checked(n).ok_or_else(|| bad("a picture that ends early"))?;
        self.b = rest;
        Ok(a)
    }
    fn byte(&mut self) -> Result<u8> { Ok(self.take(1)?[0]) }
    fn pixel(&mut self) -> Result<[u8; 3]> { let p = self.take(3)?; Ok([p[0], p[1], p[2]]) }
    fn run(&mut self) -> Result<usize> { let mut n = 1; loop { let b = self.byte()? as usize; n += b; if b != 255 { return Ok(n); } } }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compress, Compression, FlushCompress};

    fn deflate(z: &mut Compress, b: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(b.len() + 1000);
        z.compress_vec(b, &mut out, FlushCompress::Sync).unwrap();
        out
    }
    fn rect(x: u16, y: u16, w: u16, h: u16, enc: i32, body: &[u8]) -> Vec<u8> {
        let mut b: Vec<u8> = [x, y, w, h].iter().flat_map(|v| v.to_be_bytes()).collect();
        b.extend(enc.to_be_bytes());
        b.extend(body);
        b
    }
    fn update(rects: &[Vec<u8>]) -> Vec<u8> { let mut b = vec![0, 0, 0, rects.len() as u8]; b.extend(rects.concat()); b }

    #[test]
    fn every_kind_of_piece_and_what_goes_back() {
        const R: [u8; 3] = [200, 0, 0];
        const G: [u8; 3] = [0, 200, 0];
        const B: [u8; 3] = [0, 0, 200];
        let (mut srv, cli) = UnixStream::pair().unwrap();
        srv.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let (tx, rx) = channel();
        let mut s = Screen::over(cli, move |e| { let _ = tx.send(match e { Event::Frame { picture, .. } => (Some(picture), String::new()), Event::Clip(t) => (None, t) }); }).unwrap();
        let mut tell = srv.try_clone().unwrap();
        let mut got = |n: usize| { let mut b = vec![0; n]; srv.read_exact(&mut b).unwrap(); b };
        let mut say = |b: &[u8]| tell.write_all(b).unwrap();
        say(b"RFB 003.008\n");
        assert_eq!(got(12), b"RFB 003.008\n");
        say(&[1, 1]);
        assert_eq!(got(1), [1]);
        say(&[0; 4]);
        assert_eq!(got(1), [1]);
        // 100 x 70: tiles of 64 and what is left of them.
        say(&[&[0, 100, 0, 70][..], &[0; 16], &[0, 0, 0, 1, b'x']].concat());
        got(20 + 4 + 24);
        assert_eq!(got(10), [3, 0, 0, 0, 0, 0, 0, 100, 0, 70]);
        let mut z = Compress::new(Compression::fast(), true);
        // Four tiles: one colour; two colours by bits (36 wide: 5 bytes a row); runs of colours; runs of a palette.
        let mut t = [&[1][..], &R].concat();
        t.push(2); t.extend(G); t.extend(B);
        for _ in 0..64 { t.extend([0b0111_1111, 255, 255, 255, 0b1110_0000]); }
        t.push(128); t.extend(R); t.push(63); t.extend(B); t.extend([255, 64]);
        t.push(130); t.extend(G); t.extend(R); t.push(0); t.extend([129, 214]);
        let packed = deflate(&mut z, &t);
        let first = rect(0, 0, 100, 70, ZRLE, &[&(packed.len() as u32).to_be_bytes()[..], &packed].concat());
        say(&update(&[first, rect(0, 0, 3, 1, CURSOR, &[7; 3 * 4 + 1])]));
        let px = |p: &SharedPixelBuffer<Rgba8Pixel>, x: usize, y: usize| { let c = p.as_slice()[y * 100 + x]; [c.r, c.g, c.b] };
        let p = rx.recv_timeout(Duration::from_secs(5)).unwrap().0.unwrap();
        assert_eq!([px(&p, 0, 0), px(&p, 63, 63), px(&p, 64, 0), px(&p, 65, 0), px(&p, 98, 63), px(&p, 99, 63)], [R, R, G, B, B, G]);
        assert_eq!([px(&p, 0, 64), px(&p, 63, 64), px(&p, 0, 65), px(&p, 63, 69)], [R, R, B, B]);
        assert_eq!([px(&p, 64, 64), px(&p, 65, 64), px(&p, 99, 69)], [G, R, R]);
        assert_eq!(got(10)[..2], [3, 1]);
        // The same stream goes on; a copy that overlaps itself; plain pixels.
        let packed = deflate(&mut z, &[&[1][..], &B].concat());
        say(&update(&[rect(0, 0, 10, 10, ZRLE, &[&(packed.len() as u32).to_be_bytes()[..], &packed].concat()), rect(0, 5, 10, 10, COPY_RECT, &[0; 4]), rect(99, 0, 1, 1, RAW, &[1, 2, 3, 0])]));
        let p = rx.recv_timeout(Duration::from_secs(5)).unwrap().0.unwrap();
        assert_eq!([px(&p, 9, 14), px(&p, 9, 15), px(&p, 99, 0)], [B, R, [1, 2, 3]]);
        got(10);

        // Copied there: told of first, then asked for, then given, in any script.
        let ext = |flags: u32, d: &[u8]| { let mut b = vec![3, 0, 0, 0]; b.extend((-(4 + d.len() as i32)).to_be_bytes()); b.extend(flags.to_be_bytes()); b.extend(d); b };
        say(&ext(CLIP_NOTIFY | CLIP_TEXT, &[]));
        assert_eq!(got(12)[8..], (CLIP_REQUEST | CLIP_TEXT).to_be_bytes());
        let text = "你好 ✓\r\nb\0".as_bytes();
        say(&ext(CLIP_PROVIDE | CLIP_TEXT, &deflate(&mut Compress::new(Compression::fast(), true), &[&(text.len() as u32).to_be_bytes()[..], text].concat())));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap().1, "你好 ✓\nb");

        // Keys and the pointer.
        let ks = |b: Vec<u8>| (b[1], u32::from_be_bytes([b[4], b[5], b[6], b[7]]));
        s.pointer(10.7, 20., Some((2, true)));
        assert_eq!(got(6), [5, 4, 0, 10, 0, 20]);
        s.scroll(0., -90.);
        assert_eq!(got(24)[..8], [5, 4 | 16, 0, 10, 0, 20, 5, 4]);
        // Shift let go before the key it made "!" with: the key goes up too, not a "1" that never went down.
        s.key(&slint::SharedString::from(Key::Shift), true);
        s.key("!", true);
        s.key(&slint::SharedString::from(Key::Shift), false);
        s.key("1", false);
        assert_eq!([ks(got(8)), ks(got(8)), ks(got(8)), ks(got(8))], [(1, 0xffe1), (1, 0x21), (0, 0xffe1), (0, 0x21)]);
        s.key(&slint::SharedString::from(Key::Control), true);
        s.let_go();
        assert_eq!([ks(got(8)), ks(got(8))], [(1, 0xffe3), (0, 0xffe3)]);
        assert_eq!(got(6)[1], 0);
        s.type_text("a好\n");
        assert_eq!((0..3).map(|_| (ks(got(8)).1, ks(got(8)).0)).collect::<Vec<_>>(), [(0x61, 0), (0x0100_597d, 0), (0xff0d, 0)]);
        assert_eq!(keysym("\u{f8f0}"), None);
        drop(s);
        assert_eq!(srv.read(&mut [0; 1]).unwrap(), 0);
    }

    #[test]
    fn what_makes_no_sense_ends_it() {
        let mut f = Frame::new(10, 10).unwrap();
        assert!(f.zrle(&[1, 0], 0, 0, 10, 10).is_err());
        assert!(f.zrle(&[129], 0, 0, 10, 10).is_err());
        assert!(f.zrle(&[128, 1, 2, 3, 200], 0, 0, 10, 10).is_err());
        assert!(f.zrle(&[3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 255, 255], 0, 0, 10, 1).is_err());
        assert!(f.copy(5, 5, 0, 0, 6, 1).is_err());
        assert!(Frame::new(0, 5).is_err() && Frame::new(9000, 5).is_err());
        let bomb = deflate(&mut Compress::new(Compression::fast(), true), &vec![0; 4_000_000]);
        assert!(inflate(&mut Decompress::new(true), &bomb, 1_000_000).is_err());
    }
}
