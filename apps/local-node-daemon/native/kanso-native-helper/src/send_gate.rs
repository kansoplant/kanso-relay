//! Final admission gate at the turn/start write boundary.
//!
//! The helper is one-shot and JS spawns it synchronously, so no
//! revocation can reach it after spawn: the only authority it
//! can still enforce is the absolute deadline JS pinned in the
//! request (`validUntilMs` = min(permission, Pool lease)). A
//! timeout computed before connect cannot do that — proxy
//! startup and the app-server handshake happen after it — so
//! this gate sits on the proxy byte stream itself. The upstream
//! client speaks WebSocket over the proxy stdio: one HTTP
//! upgrade, then one masked frame per JSON-RPC message. The
//! gate buffers bytes until a whole frame is present, unmasks
//! it, and only forwards a submission-bearing frame
//! (`turn/start`, or `thread/inject_items` which writes thread
//! history) while the deadline is still in the future.
//!
//! Refusing here forwards zero bytes of that frame: proven not
//! submitted. Once any byte of a turn/start frame is forwarded,
//! `forwarded_turn_start` stays set and a later failure is
//! ambiguous, never proven-not-submitted. Fragmented frames
//! never occur at the pinned upstream rev and are refused
//! outright, so a method name split across fragments cannot
//! slip past the substring check.

use std::io;

/// Per-phase send budget cap (handshake/loaded, then the
/// upstream start_turn wait gets a fresh one): 12s each keeps
/// the whole helper call inside the JS 30s spawn guard, and
/// the absolute deadline may only shorten it.
pub const SEND_TIMEOUT_MS: i64 = 12_000;
/// A send with less than this much validity left never starts.
pub const SEND_TIMEOUT_FLOOR_MS: i64 = 1_000;
/// Frames larger than this are refused, never forwarded.
const MAX_FRAME_BYTES: u64 = 16 * 1024 * 1024;

/// Timeout for one phase of a send, recomputed from the
/// absolute deadline at that phase — never halved and never
/// carried over from before connect. `None` when the deadline
/// is expired or too close to start the phase safely.
pub fn remaining_timeout_ms(valid_until_ms: i64, now_ms: i64) -> Option<i64> {
    let timeout = SEND_TIMEOUT_MS.min(valid_until_ms - now_ms);
    (timeout >= SEND_TIMEOUT_FLOOR_MS).then_some(timeout)
}

/// Whether an unmasked text payload asks the host to submit:
/// start a turn, or inject items into thread history first.
fn is_submission(payload: &[u8]) -> bool {
    let text = String::from_utf8_lossy(payload);
    text.contains("\"method\":\"turn/start\"")
        || text.contains("\"method\": \"turn/start\"")
        || text.contains("\"method\":\"thread/inject_items\"")
        || text.contains("\"method\": \"thread/inject_items\"")
}

/// One parsed WebSocket frame's bounds in the gate buffer.
struct Frame {
    opcode: u8,
    fragmented: bool,
    payload_start: usize,
    payload_len: usize,
    mask: Option<[u8; 4]>,
    end: usize,
}

/// Parse the frame at the head of `buffer`: `Ok(None)` while
/// it is still incomplete (nothing is forwarded yet), `Err`
/// for a frame shape this gate refuses on sight.
fn parse_frame(buffer: &[u8]) -> io::Result<Option<Frame>> {
    if buffer.len() < 2 {
        return Ok(None);
    }
    let fragmented = buffer[0] & 0x80 == 0;
    let opcode = buffer[0] & 0x0f;
    let masked = buffer[1] & 0x80 != 0;
    let mut offset = 2;
    let mut length = u64::from(buffer[1] & 0x7f);
    if length == 126 {
        if buffer.len() < offset + 2 {
            return Ok(None);
        }
        length = u64::from(u16::from_be_bytes([buffer[2], buffer[3]]));
        offset += 2;
    } else if length == 127 {
        if buffer.len() < offset + 8 {
            return Ok(None);
        }
        let mut bytes = [0u8; 8];
        bytes.copy_from_slice(&buffer[offset..offset + 8]);
        length = u64::from_be_bytes(bytes);
        offset += 8;
    }
    if length > MAX_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "proxy frame too large",
        ));
    }
    let mask = if masked {
        if buffer.len() < offset + 4 {
            return Ok(None);
        }
        let mut key = [0u8; 4];
        key.copy_from_slice(&buffer[offset..offset + 4]);
        offset += 4;
        Some(key)
    } else {
        None
    };
    let end = offset + length as usize;
    if buffer.len() < end {
        return Ok(None);
    }
    Ok(Some(Frame {
        opcode,
        fragmented,
        payload_start: offset,
        payload_len: length as usize,
        mask,
        end,
    }))
}

impl Frame {
    fn payload(&self, buffer: &[u8]) -> Vec<u8> {
        let mut payload =
            buffer[self.payload_start..self.payload_start + self.payload_len]
                .to_vec();
        if let Some(mask) = self.mask {
            payload
                .iter_mut()
                .enumerate()
                .for_each(|(i, byte)| *byte ^= mask[i % 4]);
        }
        payload
    }
}

/// The write-boundary gate. Feed it every byte the upstream
/// client writes; it forwards whole units (the HTTP upgrade,
/// then whole frames) through the caller's sink.
pub struct TurnStartGate {
    valid_until_ms: i64,
    buffer: Vec<u8>,
    upgraded: bool,
    /// A submission frame was refused at the deadline: zero
    /// bytes of it were forwarded.
    pub refused: bool,
    /// Forwarding of a submission frame has begun; any later
    /// failure is ambiguous.
    pub forwarded_turn_start: bool,
}

impl TurnStartGate {
    pub fn new(valid_until_ms: i64) -> Self {
        TurnStartGate {
            valid_until_ms,
            buffer: Vec::new(),
            upgraded: false,
            refused: false,
            forwarded_turn_start: false,
        }
    }

    /// Buffer `bytes` and forward every complete unit now
    /// present. `clock` is read again for each submission
    /// frame, so time spent in proxy startup and handshake
    /// counts against the deadline at the write itself.
    pub fn feed(
        &mut self,
        bytes: &[u8],
        clock: &dyn Fn() -> i64,
        forward: &mut dyn FnMut(&[u8]) -> io::Result<()>,
    ) -> io::Result<()> {
        self.buffer.extend_from_slice(bytes);
        loop {
            if !self.upgraded {
                let Some(end) = self
                    .buffer
                    .windows(4)
                    .position(|window| window == b"\r\n\r\n")
                    .map(|at| at + 4)
                else {
                    return Ok(());
                };
                let unit: Vec<u8> = self.buffer.drain(..end).collect();
                forward(&unit)?;
                self.upgraded = true;
                continue;
            }
            let Some(frame) = parse_frame(&self.buffer)? else {
                return Ok(());
            };
            if frame.fragmented || frame.opcode == 0 {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "fragmented proxy frame refused",
                ));
            }
            let submission = frame.opcode == 1
                && is_submission(&frame.payload(&self.buffer));
            if submission && clock() >= self.valid_until_ms {
                // Refuse before forwarding any byte of this
                // frame: proven not submitted.
                self.refused = true;
                self.buffer.clear();
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "permit expired before turn/start write",
                ));
            }
            let unit: Vec<u8> = self.buffer.drain(..frame.end).collect();
            if submission {
                // Set before forwarding: a partial write from
                // here on is ambiguous, never not-submitted.
                self.forwarded_turn_start = true;
            }
            forward(&unit)?;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    /// One masked client text frame, as the upstream client
    /// writes it.
    fn frame(payload: &str) -> Vec<u8> {
        let mask = [0x11, 0x22, 0x33, 0x44];
        let mut bytes = vec![0x81];
        if payload.len() < 126 {
            bytes.push(payload.len() as u8 | 0x80);
        } else {
            bytes.push(126 | 0x80);
            bytes.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        bytes.extend_from_slice(&mask);
        bytes.extend(
            payload
                .bytes()
                .enumerate()
                .map(|(i, byte)| byte ^ mask[i % 4]),
        );
        bytes
    }

    const UPGRADE: &[u8] = b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
    const TURN: &str =
        "{\"method\":\"turn/start\",\"id\":3,\"params\":{}}";

    #[test]
    fn remaining_timeout_is_absolute_not_halved() {
        assert_eq!(remaining_timeout_ms(1_000_000, 0), Some(12_000));
        assert_eq!(remaining_timeout_ms(10_000, 0), Some(10_000));
        assert_eq!(remaining_timeout_ms(10_000, 9_500), None);
        assert_eq!(remaining_timeout_ms(10_000, 10_000), None);
        assert_eq!(remaining_timeout_ms(0, 5_000), None);
    }

    #[test]
    fn expiry_during_handshake_refuses_before_any_turn_byte() {
        // Precheck passes, then proxy startup + handshake eat
        // the whole validity window: the gate must refuse at
        // the write and forward no turn/start byte.
        let now = Cell::new(0);
        let clock = || now.get();
        let mut gate = TurnStartGate::new(10_000);
        let mut sink: Vec<u8> = Vec::new();
        let mut forward = |bytes: &[u8]| {
            sink.extend_from_slice(bytes);
            Ok(())
        };
        gate.feed(UPGRADE, &clock, &mut forward).unwrap();
        gate.feed(
            &frame("{\"method\":\"initialize\",\"id\":1}"),
            &clock,
            &mut forward,
        )
        .unwrap();
        now.set(10_000); // deadline reached during handshake
        let result = gate.feed(&frame(TURN), &clock, &mut forward);
        assert!(result.is_err());
        assert!(gate.refused);
        assert!(!gate.forwarded_turn_start);
        // Only upgrade + initialize reached the sink.
        assert_eq!(
            sink.len(),
            UPGRADE.len()
                + frame("{\"method\":\"initialize\",\"id\":1}").len()
        );
    }

    #[test]
    fn split_turn_frame_is_held_until_complete_then_gated() {
        let now = Cell::new(0);
        let clock = || now.get();
        let mut gate = TurnStartGate::new(5_000);
        let mut sink: Vec<u8> = Vec::new();
        gate.feed(UPGRADE, &clock, &mut |bytes| {
            sink.extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        let turn = frame(TURN);
        let (first, rest) = turn.split_at(turn.len() / 2);
        gate.feed(first, &clock, &mut |bytes| {
            sink.extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        assert_eq!(sink.len(), UPGRADE.len(), "partial frame held");
        now.set(6_000);
        let result = gate.feed(rest, &clock, &mut |bytes| {
            sink.extend_from_slice(bytes);
            Ok(())
        });
        assert!(result.is_err());
        assert!(gate.refused && !gate.forwarded_turn_start);
        assert_eq!(sink.len(), UPGRADE.len());
    }

    #[test]
    fn valid_turn_forwards_and_partial_failure_is_marked() {
        let clock = || 1_000;
        let mut gate = TurnStartGate::new(10_000);
        let mut sink: Vec<u8> = Vec::new();
        gate.feed(UPGRADE, &clock, &mut |bytes| {
            sink.extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        // Inject-items is submission-bearing too.
        let inject = frame(
            "{\"method\":\"thread/inject_items\",\"id\":4}",
        );
        gate.feed(&inject, &clock, &mut |bytes| {
            sink.extend_from_slice(bytes);
            Ok(())
        })
        .unwrap();
        assert!(gate.forwarded_turn_start);
        // A sink failure mid-forward leaves the marker set:
        // the caller must classify this ambiguous.
        let mut gate = TurnStartGate::new(10_000);
        gate.feed(UPGRADE, &clock, &mut |_| Ok(())).unwrap();
        let result = gate.feed(&frame(TURN), &clock, &mut |_| {
            Err(io::Error::new(io::ErrorKind::BrokenPipe, "gone"))
        });
        assert!(result.is_err());
        assert!(gate.forwarded_turn_start && !gate.refused);
    }
}
