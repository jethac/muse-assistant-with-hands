use crate::controller::StudioController;
use crate::state::{PermissionBrokerRequest, StudioAction};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub struct StudioApiServer {
    pub addr: SocketAddr,
    stop_flag: Arc<AtomicBool>,
}

impl StudioApiServer {
    pub fn start(
        controller: Arc<StudioController>,
        host: &str,
        port: u16,
        auth_token: Option<String>,
        mode_label: &'static str,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind((host, port))
            .map_err(|e| format!("Failed binding Studio Control API on {host}:{port}: {e}"))?;
        let addr = listener
            .local_addr()
            .map_err(|e| format!("Failed reading bound address: {e}"))?;
        let _ = listener.set_nonblocking(true);

        let stop_flag = Arc::new(AtomicBool::new(false));
        let stop_bg = stop_flag.clone();
        let auth = Arc::new(auth_token.filter(|t| !t.trim().is_empty()));

        std::thread::spawn(move || {
            while !stop_bg.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let ctrl = controller.clone();
                        let auth_c = auth.clone();
                        std::thread::spawn(move || {
                            handle_connection(stream, ctrl, auth_c, addr, mode_label);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(15));
                    }
                    Err(_) => break,
                }
            }
        });

        Ok(Self { addr, stop_flag })
    }

    pub fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn stop(&self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }
}

impl Drop for StudioApiServer {
    fn drop(&mut self) {
        self.stop();
    }
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn check_auth(headers: &HashMap<String, String>, expected: &Option<String>) -> bool {
    let Some(token) = expected else {
        return true;
    };
    let Some(auth) = headers.get("authorization") else {
        return false;
    };
    let Some(supplied) = auth.strip_prefix("Bearer ").or_else(|| auth.strip_prefix("bearer ")) else {
        return false;
    };
    constant_time_eq(supplied.trim(), token)
}

fn write_json(stream: &mut TcpStream, status: u16, reason: &str, body: &Value) {
    let payload = body.to_string();
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Content-Type, Authorization, Accept\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        payload.len(),
        payload
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn write_empty(stream: &mut TcpStream, status: u16, reason: &str) {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Headers: Content-Type, Authorization, Accept\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn handle_connection(
    stream: TcpStream,
    controller: Arc<StudioController>,
    auth: Arc<Option<String>>,
    addr: SocketAddr,
    mode_label: &'static str,
) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let mut reader = BufReader::new(stream);

    let mut req_line = String::new();
    if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let method = parts[0];
    let path = parts[1].split('?').next().unwrap_or(parts[1]);

    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_len = headers
        .get("content-length")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(0)
        .min(8 * 1024 * 1024);
    let mut body_bytes = vec![0u8; content_len];
    if content_len > 0 && reader.read_exact(&mut body_bytes).is_err() {
        return;
    }
    let body_str = String::from_utf8_lossy(&body_bytes).to_string();
    let mut stream = reader.into_inner();

    if method == "OPTIONS" {
        write_empty(&mut stream, 204, "No Content");
        return;
    }

    if method == "GET" && (path == "/api/health" || path == "/health") {
        write_json(
            &mut stream,
            200,
            "OK",
            &json!({
                "ok": true,
                "service": "muse-hands-studio",
                "version": env!("CARGO_PKG_VERSION"),
                "mode": mode_label,
                "address": addr.to_string(),
                "endpoints": {
                    "state": "/api/state",
                    "events": "/api/events",
                    "commands": "/api/commands",
                    "action": "/api/action",
                    "permission": "/api/permission",
                    "mcp": "/mcp"
                }
            }),
        );
        return;
    }

    if !check_auth(&headers, &auth) {
        write_json(
            &mut stream,
            401,
            "Unauthorized",
            &json!({ "error": "Missing or invalid Bearer token" }),
        );
        return;
    }

    match (method, path) {
        ("GET", "/api/state") => {
            let snap = controller.snapshot();
            write_json(&mut stream, 200, "OK", &serde_json::to_value(snap).unwrap_or(json!({})));
        }
        ("GET", "/api/commands") => {
            let cmds = controller.list_commands();
            write_json(&mut stream, 200, "OK", &json!({ "commands": cmds }));
        }
        ("GET", "/api/events") => {
            let rx = controller.subscribe();
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: keep-alive\r\nAccess-Control-Allow-Origin: *\r\n\r\n";
            if stream.write_all(head.as_bytes()).is_err() {
                return;
            }
            let init = json!({ "kind": "snapshot", "state": controller.snapshot() });
            if stream
                .write_all(format!("event: snapshot\ndata: {init}\n\n").as_bytes())
                .is_err()
            {
                return;
            }
            let _ = stream.flush();
            while let Ok(ev) = rx.recv() {
                let frame = format!(
                    "id: {}\nevent: {}\ndata: {}\n\n",
                    ev.seq,
                    ev.kind,
                    serde_json::to_string(&ev).unwrap_or_else(|_| "{}".into())
                );
                if stream.write_all(frame.as_bytes()).is_err() || stream.flush().is_err() {
                    break;
                }
            }
        }
        ("POST", "/api/action") => match serde_json::from_str::<StudioAction>(&body_str) {
            Ok(action) => match controller.dispatch(action) {
                Ok(result) => write_json(&mut stream, 200, "OK", &result),
                Err(err) => write_json(&mut stream, 400, "Bad Request", &json!({ "error": err })),
            },
            Err(err) => write_json(
                &mut stream,
                400,
                "Bad Request",
                &json!({ "error": format!("Invalid StudioAction JSON: {err}") }),
            ),
        },
        ("POST", "/api/permission") => {
            match serde_json::from_str::<PermissionBrokerRequest>(&body_str) {
                Ok(req) => {
                    let resp =
                        controller.request_permission_blocking(req, Duration::from_secs(120));
                    write_json(
                        &mut stream,
                        200,
                        "OK",
                        &serde_json::to_value(resp).unwrap_or(json!({ "decision": "deny" })),
                    );
                }
                Err(err) => write_json(
                    &mut stream,
                    400,
                    "Bad Request",
                    &json!({ "error": format!("Invalid PermissionBrokerRequest: {err}") }),
                ),
            }
        }
        ("POST", "/mcp") => {
            handle_mcp_rpc(&mut stream, &controller, &body_str, &headers);
        }
        _ => {
            write_json(
                &mut stream,
                404,
                "Not Found",
                &json!({ "error": format!("Route not found: {method} {path}") }),
            );
        }
    }
}

fn mcp_tools_list() -> Value {
    json!([
        {
            "name": "studio_get_state",
            "description": "Read the full live state of Muse Hands Studio (device, daemons, sessions, pending approvals, bridge config, selectors, audit log).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "studio_navigate",
            "description": "Control the Muse Hands Studio UI: switch dock panel, change theme, open/close settings, or show a toast notification.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "panel": { "type": "string", "enum": ["sessions", "console", "device", "inspector", "approvals", "bridge"] },
                    "theme": { "type": "string", "enum": ["dark", "light"] },
                    "settings_open": { "type": "boolean" },
                    "toast_message": { "type": "string" },
                    "toast_level": { "type": "string", "enum": ["info", "success", "warning", "error"] }
                }
            }
        },
        {
            "name": "studio_list_commands",
            "description": "List every registered MenuBar / CommandPalette (Ctrl+K) command ID in Muse Hands Studio.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "studio_invoke_command",
            "description": "Invoke any CommandPalette / MenuBar action by command_id.",
            "inputSchema": {
                "type": "object",
                "properties": { "command_id": { "type": "string" } },
                "required": ["command_id"]
            }
        },
        {
            "name": "studio_daemon_control",
            "description": "Start, stop, or restart a supervised backend daemon (app-shim, hands-mcp, openai-proxy).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "daemon_id": { "type": "string", "enum": ["app-shim", "hands-mcp", "openai-proxy"] },
                    "operation": { "type": "string", "enum": ["start", "stop", "restart"] }
                },
                "required": ["daemon_id", "operation"]
            }
        },
        {
            "name": "studio_emulator_action",
            "description": "Drive the Android emulator / Meta Muse device panel (refresh_health, boot_avd, save_snapshot, open_scrcpy, inspect_tree, install_a11y_apk).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "operation": {
                        "type": "string",
                        "enum": ["refresh_health", "boot_avd", "save_snapshot", "open_scrcpy", "inspect_tree", "install_a11y_apk"]
                    }
                },
                "required": ["operation"]
            }
        },
        {
            "name": "studio_session_create",
            "description": "Create and select a new Muse session thread in the Studio Console.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": { "type": "string" },
                    "title": { "type": "string" }
                }
            }
        },
        {
            "name": "studio_session_send",
            "description": "Send a prompt to Muse through the Studio Console (streams live into the Slint UI and returns Muse's lossless Markdown reply).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": { "type": "string" },
                    "text": { "type": "string" }
                },
                "required": ["text"]
            }
        },
        {
            "name": "studio_session_cancel",
            "description": "Cancel an in-flight Muse generation turn in the active or specified session.",
            "inputSchema": {
                "type": "object",
                "properties": { "session_id": { "type": "string" } }
            }
        },
        {
            "name": "studio_approvals_list",
            "description": "List all pending and recent file-edit / shell permission approvals in the Approvals & Diff Gate.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "studio_approval_decide",
            "description": "Approve or deny a pending permission request in Muse Hands Studio.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "approval_id": { "type": "string" },
                    "decision": { "type": "string", "enum": ["allow_once", "allow_session", "deny"] }
                },
                "required": ["approval_id", "decision"]
            }
        },
        {
            "name": "studio_bridge_config",
            "description": "Update workspace root, permission policy, secret redaction, shim URL, AVD name, or driver mode.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "workspace_root": { "type": "string" },
                    "policy": { "type": "string", "enum": ["strict", "workspace-write", "full-auto"] },
                    "redact_secrets": { "type": "boolean" },
                    "shim_url": { "type": "string" },
                    "avd_name": { "type": "string" },
                    "driver_mode": { "type": "string", "enum": ["a11y-bridge", "adb-uiautomator"] }
                }
            }
        }
    ])
}

fn mcp_resources_list() -> Value {
    json!([
        {
            "uri": "studio://state",
            "name": "Studio Live State",
            "mimeType": "application/json",
            "description": "Complete live StudioState JSON snapshot."
        },
        {
            "uri": "studio://audit-log",
            "name": "Studio Audit Log",
            "mimeType": "application/json",
            "description": "Timestamped audit log of UI, daemon, device, and permission events."
        },
        {
            "uri": "studio://config/t3code-acp",
            "name": "T3 Code Local ACP Provider Snippet",
            "mimeType": "application/json",
            "description": "Ready-to-paste T3 Code Local ACP provider registration JSON."
        },
        {
            "uri": "studio://config/muse-mcp",
            "name": "Studio & Hands MCP Endpoints",
            "mimeType": "application/json",
            "description": "Local Streamable HTTP MCP endpoint URLs."
        }
    ])
}

fn handle_mcp_rpc(
    stream: &mut TcpStream,
    controller: &Arc<StudioController>,
    body: &str,
    headers: &HashMap<String, String>,
) {
    let req: Value = match serde_json::from_str(body) {
        Ok(v) => v,
        Err(e) => {
            write_json(
                stream,
                400,
                "Bad Request",
                &json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32700, "message": format!("Parse error: {e}") }
                }),
            );
            return;
        }
    };

    let id = req.get("id").cloned();
    let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = req.get("params").cloned().unwrap_or_else(|| json!({}));

    // JSON-RPC Notification (no id)
    if id.is_none() || method == "notifications/initialized" {
        write_empty(stream, 202, "Accepted");
        return;
    }
    let id = id.unwrap();

    let response = match method {
        "initialize" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": {
                "protocolVersion": "2025-03-26",
                "serverInfo": {
                    "name": "muse-hands-studio",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {
                    "tools": { "listChanged": false },
                    "resources": { "subscribe": false, "listChanged": false }
                }
            }
        }),
        "ping" => json!({ "jsonrpc": "2.0", "id": id, "result": {} }),
        "tools/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "tools": mcp_tools_list() }
        }),
        "resources/list" => json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": { "resources": mcp_resources_list() }
        }),
        "resources/read" => {
            let uri = params.get("uri").and_then(|v| v.as_str()).unwrap_or("");
            let content = match uri {
                "studio://state" => Ok(serde_json::to_value(controller.snapshot()).unwrap_or(json!({}))),
                "studio://audit-log" => Ok(json!({ "entries": controller.snapshot().audit_log })),
                "studio://config/t3code-acp" => Ok(controller.t3_acp_config_json()),
                "studio://config/muse-mcp" => Ok(controller.studio_mcp_config_json()),
                _ => Err(format!("Unknown resource URI: {uri}")),
            };
            match content {
                Ok(val) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "contents": [{
                            "uri": uri,
                            "mimeType": "application/json",
                            "text": serde_json::to_string_pretty(&val).unwrap_or_default()
                        }]
                    }
                }),
                Err(msg) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32602, "message": msg }
                }),
            }
        }
        "tools/call" => {
            let tool = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let outcome = execute_mcp_tool(controller, tool, &args);
            match outcome {
                Ok(val) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{
                            "type": "text",
                            "text": serde_json::to_string_pretty(&val).unwrap_or_default()
                        }],
                        "isError": false
                    }
                }),
                Err(msg) => json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": {
                        "content": [{ "type": "text", "text": msg }],
                        "isError": true
                    }
                }),
            }
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": -32601, "message": format!("Method not found: {other}") }
        }),
    };

    let wants_sse = headers
        .get("accept")
        .map(|a| a.contains("text/event-stream") && !a.contains("application/json"))
        .unwrap_or(false);
    if wants_sse {
        let payload = format!("event: message\ndata: {}\n\n", response);
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            payload.len(),
            payload
        );
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
    } else {
        write_json(stream, 200, "OK", &response);
    }
}

fn execute_mcp_tool(
    controller: &Arc<StudioController>,
    tool: &str,
    args: &Value,
) -> Result<Value, String> {
    match tool {
        "studio_get_state" => Ok(serde_json::to_value(controller.snapshot()).unwrap_or(json!({}))),
        "studio_list_commands" => Ok(json!({ "commands": controller.list_commands() })),
        "studio_navigate" => {
            let mut results = serde_json::Map::new();
            if let Some(panel) = args.get("panel").and_then(|v| v.as_str()) {
                results.insert(
                    "panel".into(),
                    controller.dispatch(StudioAction::Navigate {
                        panel: panel.into(),
                    })?,
                );
            }
            if let Some(theme) = args.get("theme").and_then(|v| v.as_str()) {
                results.insert(
                    "theme".into(),
                    controller.dispatch(StudioAction::SetTheme {
                        theme: theme.into(),
                    })?,
                );
            }
            if let Some(open) = args.get("settings_open").and_then(|v| v.as_bool()) {
                results.insert(
                    "settings".into(),
                    controller.dispatch(StudioAction::SetSettingsOpen { open })?,
                );
            }
            if let Some(msg) = args.get("toast_message").and_then(|v| v.as_str()) {
                let level = args
                    .get("toast_level")
                    .and_then(|v| v.as_str())
                    .unwrap_or("info")
                    .to_string();
                results.insert(
                    "toast".into(),
                    controller.dispatch(StudioAction::ShowToast {
                        level,
                        title: Some("Agent".into()),
                        message: msg.into(),
                    })?,
                );
            }
            Ok(Value::Object(results))
        }
        "studio_invoke_command" => {
            let cmd = args
                .get("command_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required argument: command_id".to_string())?;
            controller.dispatch(StudioAction::InvokeCommand {
                command_id: cmd.into(),
            })
        }
        "studio_daemon_control" => {
            let daemon_id = args
                .get("daemon_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required argument: daemon_id".to_string())?;
            let operation = args
                .get("operation")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required argument: operation".to_string())?;
            controller.dispatch(StudioAction::DaemonControl {
                daemon_id: daemon_id.into(),
                operation: operation.into(),
            })
        }
        "studio_emulator_action" => {
            let operation = args
                .get("operation")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required argument: operation".to_string())?;
            controller.dispatch(StudioAction::EmulatorAction {
                operation: operation.into(),
            })
        }
        "studio_session_create" => controller.dispatch(StudioAction::SessionCreate {
            session_id: args.get("session_id").and_then(|v| v.as_str()).map(Into::into),
            title: args.get("title").and_then(|v| v.as_str()).map(Into::into),
        }),
        "studio_session_send" => {
            let text = args
                .get("text")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required argument: text".to_string())?;
            controller.dispatch(StudioAction::SessionSend {
                session_id: args.get("session_id").and_then(|v| v.as_str()).map(Into::into),
                text: text.into(),
            })
        }
        "studio_session_cancel" => controller.dispatch(StudioAction::SessionCancel {
            session_id: args.get("session_id").and_then(|v| v.as_str()).map(Into::into),
        }),
        "studio_approvals_list" => {
            let snap = controller.snapshot();
            Ok(json!({ "approvals": snap.approvals }))
        }
        "studio_approval_decide" => {
            let approval_id = args
                .get("approval_id")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required argument: approval_id".to_string())?;
            let decision = args
                .get("decision")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "Missing required argument: decision".to_string())?;
            controller.dispatch(StudioAction::ApprovalDecide {
                approval_id: approval_id.into(),
                decision: decision.into(),
            })
        }
        "studio_bridge_config" => controller.dispatch(StudioAction::BridgeUpdate {
            workspace_root: args.get("workspace_root").and_then(|v| v.as_str()).map(Into::into),
            policy: args.get("policy").and_then(|v| v.as_str()).map(Into::into),
            redact_secrets: args.get("redact_secrets").and_then(|v| v.as_bool()),
            shim_url: args.get("shim_url").and_then(|v| v.as_str()).map(Into::into),
            avd_name: args.get("avd_name").and_then(|v| v.as_str()).map(Into::into),
            driver_mode: args.get("driver_mode").and_then(|v| v.as_str()).map(Into::into),
        }),
        other => Err(format!("Unknown studio MCP tool: {other}")),
    }
}
