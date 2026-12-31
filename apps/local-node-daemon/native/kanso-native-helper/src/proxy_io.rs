//! Deadline-bound proxy child I/O.
//!
//! `ChildStdout`/`ChildStdin` have no read/write timeout, so a
//! silent or non-reading proxy could block the helper past the
//! daemon's spawn timeout and be orphaned when the daemon kills
//! the helper. Reads and writes therefore run on worker threads
//! behind bounded channels and fail with `TimedOut` once the
//! shared deadline passes. The child guard kills and reaps the
//! proxy on every exit path, which also unblocks the I/O threads.

use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::process::Child;
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::time::Instant;

/// Owns the proxy child from spawn to reap. Dropping a bare
/// `Child` neither kills nor waits, so every early return in
/// `connect` (handshake refused, initialize error, ...) would
/// leak a live proxy process; the guard kills and waits on
/// every path, including panic unwind.
pub struct ChildGuard(pub Option<Child>);

impl ChildGuard {
    fn shutdown(&mut self) {
        if let Some(mut child) = self.0.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn remaining(deadline: Instant) -> io::Result<std::time::Duration> {
    deadline.checked_duration_since(Instant::now()).ok_or_else(|| {
        io::Error::new(io::ErrorKind::TimedOut, "app-server proxy timeout")
    })
}

/// Pipe reads with a hard deadline: a reader thread forwards
/// chunks over a bounded channel and reads fail with `TimedOut`
/// once the deadline passes, however silent the proxy is. The
/// thread ends on EOF (child killed/exited) or when this reader
/// is dropped.
pub struct TimedReader {
    chunks: Receiver<io::Result<Vec<u8>>>,
    buffered: VecDeque<u8>,
    deadline: Instant,
}

impl TimedReader {
    pub fn new(mut source: impl Read + Send + 'static, deadline: Instant) -> Self {
        // Bounded: a flooding proxy cannot grow memory without
        // limit while the consumer is stalled.
        let (sender, chunks) = sync_channel::<io::Result<Vec<u8>>>(64);
        std::thread::spawn(move || loop {
            let mut buf = vec![0u8; 8192];
            match source.read(&mut buf) {
                Ok(0) => break,
                Ok(read) => {
                    buf.truncate(read);
                    if sender.send(Ok(buf)).is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = sender.send(Err(e));
                    break;
                }
            }
        });
        Self { chunks, buffered: VecDeque::new(), deadline }
    }
}

impl Read for TimedReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        while self.buffered.is_empty() {
            match self.chunks.recv_timeout(remaining(self.deadline)?) {
                Ok(Ok(chunk)) => self.buffered.extend(chunk),
                Ok(Err(e)) => return Err(e),
                // Sender dropped: proxy stdout closed (EOF).
                Err(RecvTimeoutError::Disconnected) => return Ok(0),
                Err(RecvTimeoutError::Timeout) => {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "app-server proxy timeout",
                    ));
                }
            }
        }
        let read = out.len().min(self.buffered.len());
        for slot in &mut out[..read] {
            *slot = self.buffered.pop_front().expect("buffered non-empty");
        }
        Ok(read)
    }
}

/// Pipe writes with the same hard deadline. A writer thread owns
/// the sink and acknowledges each write only after `write_all`
/// and `flush` complete, so a proxy that stops reading fails
/// with `TimedOut` at the deadline instead of blocking the
/// helper in `write_all` past it. The thread ends when this
/// writer is dropped or the sink errors (child killed/exited).
pub struct TimedWriter {
    jobs: SyncSender<(Vec<u8>, SyncSender<io::Result<()>>)>,
    deadline: Instant,
}

impl TimedWriter {
    pub fn new(mut sink: impl Write + Send + 'static, deadline: Instant) -> Self {
        let (jobs, queue) = sync_channel::<(Vec<u8>, SyncSender<io::Result<()>>)>(1);
        std::thread::spawn(move || {
            while let Ok((bytes, ack)) = queue.recv() {
                let result = sink.write_all(&bytes).and_then(|_| sink.flush());
                let failed = result.is_err();
                let _ = ack.send(result);
                if failed {
                    break;
                }
            }
        });
        Self { jobs, deadline }
    }
}

impl Write for TimedWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let (ack, done) = sync_channel::<io::Result<()>>(1);
        self.jobs
            .send((buf.to_vec(), ack))
            .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "app-server proxy writer gone"))?;
        match done.recv_timeout(remaining(self.deadline)?) {
            Ok(Ok(())) => Ok(buf.len()),
            Ok(Err(e)) => Err(e),
            Err(_) => Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "app-server proxy timeout",
            )),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        // Every write is flushed by the writer thread before its
        // acknowledgement, so there is nothing buffered here.
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    #[test]
    fn timed_reader_delivers_then_times_out_on_silence() {
        // Source yields two bytes, then stays open and silent.
        struct Trickle {
            sent: bool,
            gate: Receiver<()>,
        }
        impl Read for Trickle {
            fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
                if !self.sent {
                    self.sent = true;
                    out[..2].copy_from_slice(b"hi");
                    return Ok(2);
                }
                let _ = self.gate.recv();
                Ok(0)
            }
        }
        let (_hold, gate) = std::sync::mpsc::channel::<()>();
        let deadline = Instant::now() + Duration::from_millis(300);
        let mut reader = TimedReader::new(Trickle { sent: false, gate }, deadline);
        let mut buf = [0u8; 2];
        reader.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"hi");
        let started = Instant::now();
        let err = reader.read(&mut buf).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn timed_writer_times_out_when_sink_stops_reading() {
        // Sink accepts nothing: its write blocks until released,
        // modelling a proxy whose stdin pipe buffer is full.
        struct Blocked {
            gate: Receiver<()>,
        }
        impl Write for Blocked {
            fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
                let _ = self.gate.recv();
                Ok(0)
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let (_hold, gate) = std::sync::mpsc::channel::<()>();
        let deadline = Instant::now() + Duration::from_millis(300);
        let mut writer = TimedWriter::new(Blocked { gate }, deadline);
        let started = Instant::now();
        let err = writer.write_all(b"frame").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::TimedOut);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn timed_writer_delivers_and_flushes() {
        let (sender, received) = sync_channel::<Vec<u8>>(1);
        struct Forward(SyncSender<Vec<u8>>);
        impl Write for Forward {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                let _ = self.0.send(buf.to_vec());
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut writer = TimedWriter::new(Forward(sender), deadline);
        writer.write_all(b"hello").unwrap();
        assert_eq!(received.recv().unwrap(), b"hello");
    }

    #[cfg(unix)]
    #[test]
    fn child_guard_kills_and_reaps_on_drop() {
        let child = Command::new("sh")
            .args(["-c", "sleep 60"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        let started = Instant::now();
        drop(ChildGuard(Some(child)));
        assert!(started.elapsed() < Duration::from_secs(5));
        // Reaped, not a zombie: /proc entry is gone.
        assert!(!std::path::Path::new(&format!("/proc/{pid}")).exists());
    }
}
