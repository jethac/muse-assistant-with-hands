use serde_json::Value;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

fn parse_http_url(url: &str) -> Result<(String, u16, String), String> {
    let stripped = url
        .strip_prefix("http://")
        .ok_or_else(|| format!("Only http:// local shim URLs are supported, got: {url}"))?;
    let (host_port, path) = match stripped.find('/') {
        Some(idx) => (&stripped[..idx], &stripped[idx..]),
        None => (stripped, "/"),
    };
    let (host, port) = match host_port.rsplit_once(':') {
        Some((h, p)) => (
            h.to_string(),
            p.parse::<u16>()
                .map_err(|e| format!("Invalid port in {url}: {e}"))?,
        ),
        None => (host_port.to_string(), 80),
    };
    Ok((host, port, path.to_string()))
}

pub fn http_json(
    method: &str,
    url: &str,
    body: Option<&Value>,
    token: Option<&str>,
    timeout_ms: u64,
) -> Result<HttpResponse, String> {
    let (host, port, path) = parse_http_url(url)?;
    let addr = format!("{host}:{port}");
    let mut stream = TcpStream::connect_timeout(
        &addr
            .parse()
            .map_err(|e| format!("Invalid socket addr {addr}: {e}"))?,
        Duration::from_millis(timeout_ms.min(5_000)),
    )
    .map_err(|e| format!("Failed connecting to {addr}: {e}"))?;
    let timeout = Some(Duration::from_millis(timeout_ms));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);

    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if let Some(t) = token {
        if !t.is_empty() {
            req.push_str(&format!("Authorization: Bearer {t}\r\n"));
        }
    }
    if body.is_some() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    }
    req.push_str("\r\n");
    req.push_str(&payload);

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("Write failed: {e}"))?;
    let _ = stream.flush();

    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|e| format!("Read failed: {e}"))?;

    let (head, rest) = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| "Malformed HTTP response from shim".to_string())?;
    let status = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .unwrap_or(500);
    let is_chunked = head
        .lines()
        .any(|l| l.to_ascii_lowercase().contains("transfer-encoding: chunked"));
    let decoded = if is_chunked {
        decode_chunked(rest)
    } else {
        rest.to_string()
    };
    Ok(HttpResponse {
        status,
        body: decoded,
    })
}

fn decode_chunked(input: &str) -> String {
    let mut out = String::new();
    let mut rem = input;
    while let Some((size_hex, after_size)) = rem.split_once("\r\n") {
        let size = usize::from_str_radix(size_hex.trim().split(';').next().unwrap_or("0"), 16)
            .unwrap_or(0);
        if size == 0 {
            break;
        }
        if after_size.len() < size {
            out.push_str(after_size);
            break;
        }
        out.push_str(&after_size[..size]);
        rem = after_size[size..].strip_prefix("\r\n").unwrap_or("");
    }
    out
}

pub fn http_sse_post<F>(
    url: &str,
    body: &Value,
    token: Option<&str>,
    timeout_ms: u64,
    mut on_event: F,
) -> Result<(), String>
where
    F: FnMut(Value),
{
    let (host, port, path) = parse_http_url(url)?;
    let addr = format!("{host}:{port}");
    let mut stream = TcpStream::connect_timeout(
        &addr
            .parse()
            .map_err(|e| format!("Invalid socket addr {addr}: {e}"))?,
        Duration::from_millis(5_000),
    )
    .map_err(|e| format!("Failed connecting to {addr}: {e}"))?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(10_000)));

    let payload = body.to_string();
    let mut req = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nAccept: text/event-stream\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        payload.len()
    );
    if let Some(t) = token {
        if !t.is_empty() {
            req.push_str(&format!("Authorization: Bearer {t}\r\n"));
        }
    }
    req.push_str("\r\n");
    req.push_str(&payload);

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("SSE write failed: {e}"))?;
    let _ = stream.flush();

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    reader
        .read_line(&mut status_line)
        .map_err(|e| format!("SSE read status failed: {e}"))?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(500);

    // Drain headers
    loop {
        let mut line = String::new();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("SSE header read failed: {e}"))?;
        if n == 0 || line == "\r\n" || line == "\n" {
            break;
        }
    }

    if status >= 400 {
        let mut err_body = String::new();
        let _ = reader.read_to_string(&mut err_body);
        return Err(format!("Shim returned HTTP {status}: {}", err_body.trim()));
    }

    let mut data_buf = String::new();
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => {
                if !data_buf.trim().is_empty() {
                    if let Ok(val) = serde_json::from_str::<Value>(data_buf.trim()) {
                        on_event(val);
                    }
                }
                break;
            }
            Ok(_) => {
                let trimmed = line.trim_end_matches(['\r', '\n']);
                if trimmed.is_empty() {
                    if !data_buf.trim().is_empty() {
                        if let Ok(val) = serde_json::from_str::<Value>(data_buf.trim()) {
                            on_event(val);
                        }
                        data_buf.clear();
                    }
                } else if let Some(rest) = trimmed.strip_prefix("data:") {
                    if !data_buf.is_empty() {
                        data_buf.push('\n');
                    }
                    data_buf.push_str(rest.trim_start());
                }
            }
            Err(e) => return Err(format!("SSE stream read error: {e}")),
        }
    }

    Ok(())
}
