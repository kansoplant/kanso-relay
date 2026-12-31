//! Minimal RFC 6455 client for the Codex app-server control socket.
//!
//! `codex app-server proxy` tunnels raw bytes to that socket; it does
//! not translate newline JSON. The proxied stream therefore starts
//! with an HTTP Upgrade handshake and then carries one JSON-RPC
//! message per WebSocket text frame. Zero dependencies, fail closed
//! on any framing violation.

use std::io::{Read, Write};
use std::time::{SystemTime, UNIX_EPOCH};

const GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_HEADER: usize = 16 * 1024;
const MAX_MESSAGE: usize = 4 * 1024 * 1024;

pub struct WsClient<R: Read, W: Write> {
    reader: R,
    writer: W,
    counter: u64,
}

impl<R: Read, W: Write> WsClient<R, W> {
    pub fn connect(mut reader: R, mut writer: W) -> Result<Self, String> {
        let key = base64(&nonce(16));
        let request = format!(
            "GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\n\
             Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n\
             Sec-WebSocket-Version: 13\r\n\r\n"
        );
        writer
            .write_all(request.as_bytes())
            .and_then(|_| writer.flush())
            .map_err(|e| format!("websocket handshake write: {e}"))?;
        let head = read_head(&mut reader)?;
        validate_handshake(&head, &key)?;
        Ok(Self { reader, writer, counter: 0 })
    }

    pub fn send_text(&mut self, text: &str) -> Result<(), String> {
        self.counter += 1;
        let mask = nonce(4);
        let frame = encode_frame(0x1, text.as_bytes(), [mask[0], mask[1], mask[2], mask[3]]);
        self.writer
            .write_all(&frame)
            .and_then(|_| self.writer.flush())
            .map_err(|e| format!("websocket write: {e}"))
    }

    /// Next complete text message; ping is answered, close and any
    /// protocol violation fail closed.
    pub fn recv_text(&mut self) -> Result<String, String> {
        let mut message: Vec<u8> = Vec::new();
        let mut started = false;
        loop {
            let (fin, opcode, payload) = read_frame(&mut self.reader)?;
            match opcode {
                0x9 => self.send_control(0xA, &payload)?,
                0xA => {}
                0x8 => return Err("websocket closed by app-server".into()),
                0x1 if !started => {
                    started = true;
                    message.extend_from_slice(&payload);
                }
                0x0 if started => message.extend_from_slice(&payload),
                _ => return Err(format!("websocket unexpected opcode {opcode}")),
            }
            if message.len() > MAX_MESSAGE {
                return Err("websocket message too large".into());
            }
            if started && fin && (opcode == 0x1 || opcode == 0x0) {
                return String::from_utf8(message)
                    .map_err(|_| "websocket message not utf-8".to_string());
            }
        }
    }

    fn send_control(&mut self, opcode: u8, payload: &[u8]) -> Result<(), String> {
        let mask = nonce(4);
        let frame = encode_frame(opcode, payload, [mask[0], mask[1], mask[2], mask[3]]);
        self.writer
            .write_all(&frame)
            .and_then(|_| self.writer.flush())
            .map_err(|e| format!("websocket write: {e}"))
    }
}

fn nonce(len: usize) -> Vec<u8> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let seed = format!("{}:{}:{now}", std::process::id(), len);
    let hex = crate::sha256::sha256_hex(seed.as_bytes());
    (0..len)
        .map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap_or(0))
        .collect()
}

fn read_head(reader: &mut impl Read) -> Result<String, String> {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        if buf.len() > MAX_HEADER {
            return Err("websocket handshake header too large".into());
        }
        let read = reader
            .read(&mut byte)
            .map_err(|e| format!("websocket handshake read: {e}"))?;
        if read == 0 {
            return Err("websocket handshake closed".into());
        }
        buf.push(byte[0]);
        if buf.ends_with(b"\r\n\r\n") {
            return String::from_utf8(buf)
                .map_err(|_| "websocket handshake not utf-8".to_string());
        }
    }
}

fn validate_handshake(head: &str, key: &str) -> Result<(), String> {
    let mut lines = head.lines();
    let status = lines.next().unwrap_or("");
    if !status.starts_with("HTTP/1.1 101") && !status.starts_with("HTTP/1.0 101") {
        return Err(format!("websocket upgrade refused: {status}"));
    }
    let header = |name: &str| {
        head.lines().skip(1).find_map(|line| {
            let (k, v) = line.split_once(':')?;
            k.trim().eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    };
    let has_token = |name: &str, token: &str| {
        header(name).is_some_and(|v| {
            v.split(',').any(|t| t.trim().eq_ignore_ascii_case(token))
        })
    };
    if !has_token("upgrade", "websocket") || !has_token("connection", "upgrade") {
        return Err("websocket upgrade headers missing".into());
    }
    let expected = accept_key(key);
    match header("sec-websocket-accept") {
        Some(value) if value == expected => Ok(()),
        _ => Err("websocket accept mismatch".into()),
    }
}

pub fn accept_key(key: &str) -> String {
    base64(&sha1(format!("{key}{GUID}").as_bytes()))
}

fn encode_frame(opcode: u8, payload: &[u8], mask: [u8; 4]) -> Vec<u8> {
    let mut frame = vec![0x80 | opcode];
    let len = payload.len();
    if len < 126 {
        frame.push(0x80 | len as u8);
    } else if len <= u16::MAX as usize {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(len as u64).to_be_bytes());
    }
    frame.extend_from_slice(&mask);
    frame.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    frame
}

fn read_exact(reader: &mut impl Read, buf: &mut [u8]) -> Result<(), String> {
    reader
        .read_exact(buf)
        .map_err(|e| format!("websocket read: {e}"))
}

fn read_frame(reader: &mut impl Read) -> Result<(bool, u8, Vec<u8>), String> {
    let mut head = [0u8; 2];
    read_exact(reader, &mut head)?;
    let fin = head[0] & 0x80 != 0;
    if head[0] & 0x70 != 0 {
        return Err("websocket RSV bits set".into());
    }
    let opcode = head[0] & 0x0f;
    if head[1] & 0x80 != 0 {
        return Err("websocket server frame masked".into());
    }
    let mut len = (head[1] & 0x7f) as u64;
    if len == 126 {
        let mut ext = [0u8; 2];
        read_exact(reader, &mut ext)?;
        len = u16::from_be_bytes(ext) as u64;
    } else if len == 127 {
        let mut ext = [0u8; 8];
        read_exact(reader, &mut ext)?;
        len = u64::from_be_bytes(ext);
    }
    if opcode >= 0x8 && (!fin || len > 125) {
        return Err("websocket invalid control frame".into());
    }
    if len > MAX_MESSAGE as u64 {
        return Err("websocket frame too large".into());
    }
    let mut payload = vec![0u8; len as usize];
    read_exact(reader, &mut payload)?;
    Ok((fin, opcode, payload))
}

fn base64(data: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

fn sha1(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let (mut a, mut b, mut c, mut d, mut e) = (h[0], h[1], h[2], h[3], h[4]);
        for (i, word) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5a827999),
                20..=39 => (b ^ c ^ d, 0x6ed9eba1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8f1bbcdc),
                _ => (b ^ c ^ d, 0xca62c1d6),
            };
            let tmp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(*word);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = tmp;
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0u8; 20];
    for (i, word) in h.iter().enumerate() {
        out[i * 4..i * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn rfc6455_accept_vector() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
    }

    #[test]
    fn client_frame_is_masked_text() {
        let frame = encode_frame(0x1, b"hi", [1, 2, 3, 4]);
        assert_eq!(frame[0], 0x81);
        assert_eq!(frame[1], 0x82);
        assert_eq!(&frame[2..6], &[1, 2, 3, 4]);
        assert_eq!(frame[6], b'h' ^ 1);
        assert_eq!(frame[7], b'i' ^ 2);
    }

    #[test]
    fn fragmented_text_and_ping() {
        // Server frames: text(fin=0,"hel"), ping("x"), continuation(fin=1,"lo").
        let wire = vec![
            0x01, 0x03, b'h', b'e', b'l', 0x89, 0x01, b'x', 0x80, 0x02, b'l', b'o',
        ];
        let mut client = WsClient { reader: Cursor::new(wire), writer: Vec::new(), counter: 0 };
        assert_eq!(client.recv_text().unwrap(), "hello");
        // Pong was written back, masked, opcode 0xA.
        assert_eq!(client.writer[0], 0x8A);
        assert!(client.writer[1] & 0x80 != 0);
    }

    #[test]
    fn close_and_masked_server_frame_fail() {
        let mut client = WsClient {
            reader: Cursor::new(vec![0x88, 0x00]),
            writer: Vec::new(),
            counter: 0,
        };
        assert!(client.recv_text().is_err());
        let mut client = WsClient {
            reader: Cursor::new(vec![0x81, 0x80, 0, 0, 0, 0]),
            writer: Vec::new(),
            counter: 0,
        };
        assert!(client.recv_text().is_err());
    }
}
