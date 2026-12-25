use crate::shim_bridge::{http_json, http_sse_post};
use crate::state::{
    ApprovalRecord, AuditEntry, ChatMessage, CommandDescriptor, DaemonStatus,
    PermissionBrokerRequest, PermissionBrokerResponse, SelectorStatus, SessionRecord, StudioAction,
    StudioEvent, StudioState, now_iso_approx,
};
use crate::supervisor::ProcessSupervisor;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

pub type UiNotifyCallback = Arc<dyn Fn() + Send + Sync>;

pub struct StudioController {
    state: Mutex<StudioState>,
    supervisor: ProcessSupervisor,
    next_seq: AtomicU64,
    next_audit_id: AtomicU64,
    next_msg_id: AtomicU64,
    subscribers: Mutex<Vec<mpsc::Sender<StudioEvent>>>,
    ui_notify: Mutex<Option<UiNotifyCallback>>,
    pending_permissions: Mutex<HashMap<String, mpsc::Sender<PermissionBrokerResponse>>>,
    shim_token: Mutex<Option<String>>,
}

impl StudioController {
    pub fn new(repo_root: String, workspace_root: String, api_port: u16) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(StudioState::initial(repo_root, workspace_root, api_port)),
            supervisor: ProcessSupervisor::new(),
            next_seq: AtomicU64::new(1),
            next_audit_id: AtomicU64::new(2),
            next_msg_id: AtomicU64::new(2),
            subscribers: Mutex::new(Vec::new()),
            ui_notify: Mutex::new(None),
            pending_permissions: Mutex::new(HashMap::new()),
            shim_token: Mutex::new(std::env::var("MUSE_SHIM_TOKEN").ok()),
        })
    }

    pub fn set_ui_notifier(&self, cb: UiNotifyCallback) {
        *self.ui_notify.lock().unwrap() = Some(cb);
    }

    pub fn clear_ui_notifier(&self) {
        *self.ui_notify.lock().unwrap() = None;
    }

    pub fn set_shim_token(&self, token: Option<String>) {
        *self.shim_token.lock().unwrap() = token;
    }

    pub fn snapshot(&self) -> StudioState {
        let mut st = self.state.lock().unwrap();
        for daemon in &mut st.daemons {
            if let Some(pid) = self.supervisor.is_running(&daemon.id) {
                daemon.status = DaemonStatus::Running;
                daemon.pid = Some(pid);
            } else if daemon.status == DaemonStatus::Running {
                daemon.status = DaemonStatus::Stopped;
                daemon.pid = None;
            }
        }
        st.clone()
    }

    pub fn subscribe(&self) -> mpsc::Receiver<StudioEvent> {
        let (tx, rx) = mpsc::channel();
        self.subscribers.lock().unwrap().push(tx);
        rx
    }

    pub fn list_commands(&self) -> Vec<CommandDescriptor> {
        vec![
            CommandDescriptor {
                id: "panel.console".into(),
                label: "Focus Muse Console".into(),
                category: "View".into(),
                shortcut: Some("Ctrl+1".into()),
            },
            CommandDescriptor {
                id: "panel.device".into(),
                label: "Focus Android Device".into(),
                category: "View".into(),
                shortcut: Some("Ctrl+2".into()),
            },
            CommandDescriptor {
                id: "panel.approvals".into(),
                label: "Focus Approvals & Diff Gate".into(),
                category: "View".into(),
                shortcut: Some("Ctrl+3".into()),
            },
            CommandDescriptor {
                id: "panel.bridge".into(),
                label: "Focus Bridge & Audit Log".into(),
                category: "View".into(),
                shortcut: Some("Ctrl+4".into()),
            },
            CommandDescriptor {
                id: "panel.inspector".into(),
                label: "Focus Selectors & A11y Tree".into(),
                category: "View".into(),
                shortcut: Some("Ctrl+5".into()),
            },
            CommandDescriptor {
                id: "theme.toggle".into(),
                label: "Toggle Dark / Light Theme".into(),
                category: "View".into(),
                shortcut: Some("Ctrl+Shift+T".into()),
            },
            CommandDescriptor {
                id: "session.new".into(),
                label: "New Muse Session Thread".into(),
                category: "Session".into(),
                shortcut: Some("Ctrl+N".into()),
            },
            CommandDescriptor {
                id: "daemon.start_all".into(),
                label: "Start All Daemons (Shim + MCP)".into(),
                category: "Bridge".into(),
                shortcut: None,
            },
            CommandDescriptor {
                id: "daemon.stop_all".into(),
                label: "Stop All Daemons".into(),
                category: "Bridge".into(),
                shortcut: None,
            },
            CommandDescriptor {
                id: "device.refresh".into(),
                label: "Refresh Emulator Health".into(),
                category: "Device".into(),
                shortcut: Some("F5".into()),
            },
            CommandDescriptor {
                id: "device.inspect".into(),
                label: "Inspect Live Muse UI Tree".into(),
                category: "Device".into(),
                shortcut: None,
            },
            CommandDescriptor {
                id: "device.scrcpy".into(),
                label: "Open scrcpy Device Window".into(),
                category: "Device".into(),
                shortcut: None,
            },
            CommandDescriptor {
                id: "device.boot_avd".into(),
                label: "Boot Android Emulator (Dry-Run / Bootstrap)".into(),
                category: "Device".into(),
                shortcut: None,
            },
        ]
    }

    pub fn emit(&self, kind: &str, payload: Value) {
        let seq = self.next_seq.fetch_add(1, Ordering::Relaxed);
        let ev = StudioEvent {
            seq,
            timestamp: now_iso_approx(),
            kind: kind.to_string(),
            payload,
        };
        let mut subs = self.subscribers.lock().unwrap();
        subs.retain(|tx| tx.send(ev.clone()).is_ok());
        drop(subs);

        if let Some(cb) = self.ui_notify.lock().unwrap().clone() {
            cb();
        }
    }

    pub fn log(&self, level: &str, source: &str, message: impl Into<String>) {
        let msg = message.into();
        let entry = AuditEntry {
            id: self.next_audit_id.fetch_add(1, Ordering::Relaxed),
            timestamp: now_iso_approx(),
            level: level.into(),
            source: source.into(),
            message: msg.clone(),
        };
        {
            let mut st = self.state.lock().unwrap();
            st.audit_log.push(entry.clone());
            if st.audit_log.len() > 250 {
                let drain = st.audit_log.len() - 250;
                st.audit_log.drain(0..drain);
            }
            st.status_line = format!("[{source}] {msg}");
        }
        self.emit("audit.log", serde_json::to_value(entry).unwrap_or(json!({})));
    }

    pub fn t3_acp_config_json(&self) -> Value {
        let st = self.state.lock().unwrap();
        let cli = format!("{}/packages/acp-server/dist/cli.js", st.bridge.repo_root.replace('\\', "/"));
        json!({
            "name": "Meta Muse (with Hands)",
            "command": "node",
            "args": [cli],
            "env": {
                "MUSE_SHIM_URL": st.bridge.shim_url,
                "MUSE_PERMISSION_POLICY": st.bridge.policy,
                "MUSE_REDACT_SECRETS": if st.bridge.redact_secrets { "1" } else { "0" },
                "MUSE_ACP_PERMISSION_URL": format!("http://127.0.0.1:{}/api/permission", st.bridge.api_port)
            }
        })
    }

    pub fn studio_mcp_config_json(&self) -> Value {
        let st = self.state.lock().unwrap();
        json!({
            "name": "muse-hands-studio",
            "transport": "streamable-http",
            "url": format!("http://127.0.0.1:{}/mcp", st.bridge.api_port),
            "hands_mcp_url": format!("http://127.0.0.1:{}/mcp", st.bridge.mcp_port),
            "permission_broker_url": format!("http://127.0.0.1:{}/api/permission", st.bridge.api_port)
        })
    }

    pub fn request_permission_blocking(
        &self,
        req: PermissionBrokerRequest,
        timeout: Duration,
    ) -> PermissionBrokerResponse {
        let id = format!("apr-{}", self.next_seq.fetch_add(1, Ordering::Relaxed));
        let record = ApprovalRecord {
            id: id.clone(),
            tool: req.call.tool.clone(),
            summary: req.summary.clone(),
            unified_diff: req.unified_diff.clone(),
            command_preview: req.command_preview.clone(),
            session_id: req.session_id.clone(),
            created_at: now_iso_approx(),
            status: "pending".into(),
        };

        let (tx, rx) = mpsc::channel();
        self.pending_permissions.lock().unwrap().insert(id.clone(), tx);
        {
            let mut st = self.state.lock().unwrap();
            st.approvals.insert(0, record.clone());
            st.active_panel = "approvals".into();
        }
        self.log(
            "warning",
            "approvals",
            format!("Permission requested for `{}`: {}", req.call.tool, req.summary),
        );
        self.emit(
            "approval.requested",
            serde_json::to_value(&record).unwrap_or(json!({})),
        );

        match rx.recv_timeout(timeout) {
            Ok(resp) => resp,
            Err(_) => {
                self.pending_permissions.lock().unwrap().remove(&id);
                let mut st = self.state.lock().unwrap();
                if let Some(item) = st.approvals.iter_mut().find(|a| a.id == id) {
                    item.status = "deny".into();
                }
                drop(st);
                self.log("error", "approvals", format!("Approval {id} timed out; denied (fail-closed)"));
                PermissionBrokerResponse {
                    decision: "deny".into(),
                    reason: Some("Timed out waiting for Studio approval".into()),
                }
            }
        }
    }

    pub fn dispatch(self: &Arc<Self>, action: StudioAction) -> Result<Value, String> {
        match action {
            StudioAction::Navigate { panel } => {
                let valid = ["sessions", "console", "device", "inspector", "approvals", "bridge"];
                if !valid.contains(&panel.as_str()) {
                    return Err(format!("Unknown panel '{panel}'. Valid: {}", valid.join(", ")));
                }
                {
                    let mut st = self.state.lock().unwrap();
                    st.active_panel = panel.clone();
                }
                self.emit("ui.navigate", json!({ "panel": panel }));
                Ok(json!({ "ok": true, "active_panel": panel }))
            }
            StudioAction::SetTheme { theme } => {
                let normalized = match theme.to_ascii_lowercase().as_str() {
                    "dark" => "dark",
                    "light" => "light",
                    _ => return Err(format!("Invalid theme '{theme}' (expected 'dark' or 'light')")),
                };
                {
                    let mut st = self.state.lock().unwrap();
                    st.theme = normalized.into();
                }
                self.emit("ui.theme", json!({ "theme": normalized }));
                Ok(json!({ "ok": true, "theme": normalized }))
            }
            StudioAction::SetSettingsOpen { open } => {
                {
                    let mut st = self.state.lock().unwrap();
                    st.settings_open = open;
                }
                self.emit("ui.settings", json!({ "open": open }));
                Ok(json!({ "ok": true, "settings_open": open }))
            }
            StudioAction::ShowToast { level, title, message } => {
                self.log(&level, "toast", message.clone());
                self.emit(
                    "ui.toast",
                    json!({ "level": level, "title": title, "message": message }),
                );
                Ok(json!({ "ok": true }))
            }
            StudioAction::InvokeCommand { command_id } => match command_id.as_str() {
                "panel.console" => self.dispatch(StudioAction::Navigate { panel: "console".into() }),
                "panel.device" => self.dispatch(StudioAction::Navigate { panel: "device".into() }),
                "panel.approvals" => self.dispatch(StudioAction::Navigate { panel: "approvals".into() }),
                "panel.bridge" => self.dispatch(StudioAction::Navigate { panel: "bridge".into() }),
                "panel.inspector" => self.dispatch(StudioAction::Navigate { panel: "inspector".into() }),
                "theme.toggle" => {
                    let next = {
                        let st = self.state.lock().unwrap();
                        if st.theme == "dark" { "light" } else { "dark" }.to_string()
                    };
                    self.dispatch(StudioAction::SetTheme { theme: next })
                }
                "session.new" => self.dispatch(StudioAction::SessionCreate {
                    session_id: None,
                    title: None,
                }),
                "daemon.start_all" => {
                    let r1 = self.dispatch(StudioAction::DaemonControl {
                        daemon_id: "app-shim".into(),
                        operation: "start".into(),
                    });
                    let r2 = self.dispatch(StudioAction::DaemonControl {
                        daemon_id: "hands-mcp".into(),
                        operation: "start".into(),
                    });
                    let mut errs = Vec::new();
                    let s1 = match r1 {
                        Ok(v) => Some(v),
                        Err(e) => {
                            errs.push(e);
                            None
                        }
                    };
                    let s2 = match r2 {
                        Ok(v) => Some(v),
                        Err(e) => {
                            errs.push(e);
                            None
                        }
                    };
                    Ok(json!({
                        "app_shim": s1,
                        "hands_mcp": s2,
                        "errors": errs
                    }))
                }
                "daemon.stop_all" => {
                    self.supervisor.stop_all();
                    {
                        let mut st = self.state.lock().unwrap();
                        for d in &mut st.daemons {
                            d.status = DaemonStatus::Stopped;
                            d.pid = None;
                        }
                    }
                    self.log("info", "supervisor", "Stopped all managed daemons");
                    self.emit("daemon.stopped_all", json!({}));
                    Ok(json!({ "ok": true }))
                }
                "device.refresh" => self.dispatch(StudioAction::EmulatorAction {
                    operation: "refresh_health".into(),
                }),
                "device.inspect" => self.dispatch(StudioAction::EmulatorAction {
                    operation: "inspect_tree".into(),
                }),
                "device.scrcpy" => self.dispatch(StudioAction::EmulatorAction {
                    operation: "open_scrcpy".into(),
                }),
                "device.boot_avd" => self.dispatch(StudioAction::EmulatorAction {
                    operation: "boot_avd".into(),
                }),
                other => Err(format!("Unknown command_id: {other}")),
            },
            StudioAction::DaemonControl { daemon_id, operation } => {
                self.handle_daemon_control(&daemon_id, &operation)
            }
            StudioAction::EmulatorAction { operation } => self.handle_emulator_action(&operation),
            StudioAction::SessionCreate { session_id, title } => {
                self.handle_session_create(session_id, title)
            }
            StudioAction::SessionSelect { session_id } => {
                let mut st = self.state.lock().unwrap();
                if !st.sessions.iter().any(|s| s.id == session_id) {
                    return Err(format!("Session '{session_id}' not found"));
                }
                st.selected_session_id = session_id.clone();
                drop(st);
                self.emit("session.selected", json!({ "session_id": session_id }));
                Ok(json!({ "ok": true, "selected_session_id": session_id }))
            }
            StudioAction::SessionSend { session_id, text } => {
                self.handle_session_send(session_id, text)
            }
            StudioAction::SessionCancel { session_id } => self.handle_session_cancel(session_id),
            StudioAction::ApprovalDecide { approval_id, decision } => {
                self.handle_approval_decide(&approval_id, &decision)
            }
            StudioAction::BridgeUpdate {
                workspace_root,
                policy,
                redact_secrets,
                shim_url,
                avd_name,
                driver_mode,
            } => {
                let updated = {
                    let mut st = self.state.lock().unwrap();
                    if let Some(w) = workspace_root {
                        if !w.trim().is_empty() {
                            st.bridge.workspace_root = w;
                        }
                    }
                    if let Some(p) = policy {
                        if !["strict", "workspace-write", "full-auto"].contains(&p.as_str()) {
                            return Err(format!("Invalid policy '{p}'"));
                        }
                        st.bridge.policy = p;
                    }
                    if let Some(r) = redact_secrets {
                        st.bridge.redact_secrets = r;
                    }
                    if let Some(u) = shim_url {
                        if !u.trim().is_empty() {
                            st.bridge.shim_url = u.trim_end_matches('/').into();
                        }
                    }
                    if let Some(a) = avd_name {
                        if !a.trim().is_empty() {
                            st.bridge.avd_name = a.clone();
                            st.device.avd_name = a;
                        }
                    }
                    if let Some(dm) = driver_mode {
                        if !["a11y-bridge", "adb-uiautomator"].contains(&dm.as_str()) {
                            return Err(format!("Invalid driver_mode '{dm}'"));
                        }
                        st.bridge.driver_mode = dm.clone();
                        st.device.driver_mode = dm;
                    }
                    st.bridge.clone()
                };
                self.log(
                    "info",
                    "bridge",
                    format!(
                        "Updated bridge config (policy={}, workspace={})",
                        updated.policy, updated.workspace_root
                    ),
                );
                self.emit(
                    "bridge.updated",
                    serde_json::to_value(&updated).unwrap_or(json!({})),
                );
                Ok(serde_json::to_value(&updated).unwrap_or(json!({})))
            }
        }
    }

    fn handle_daemon_control(
        self: &Arc<Self>,
        daemon_id: &str,
        operation: &str,
    ) -> Result<Value, String> {
        let cfg = self.state.lock().unwrap().bridge.clone();
        match operation {
            "stop" => {
                let stopped = self.supervisor.stop(daemon_id)?;
                {
                    let mut st = self.state.lock().unwrap();
                    if let Some(d) = st.daemons.iter_mut().find(|d| d.id == daemon_id) {
                        d.status = DaemonStatus::Stopped;
                        d.pid = None;
                    }
                }
                self.log("info", "supervisor", format!("Stopped {daemon_id} (was_running={stopped})"));
                self.emit("daemon.changed", json!({ "daemon_id": daemon_id, "status": "stopped" }));
                Ok(json!({ "ok": true, "daemon_id": daemon_id, "status": "stopped" }))
            }
            "start" | "restart" => {
                let weak = Arc::downgrade(self);
                let on_log: Arc<dyn Fn(String, String) + Send + Sync> =
                    Arc::new(move |src, line| {
                        if let Some(ctrl) = weak.upgrade() {
                            ctrl.log("info", &src, line);
                        }
                    });
                match self.supervisor.start_daemon(daemon_id, &cfg, on_log) {
                    Ok(pid) => {
                        {
                            let mut st = self.state.lock().unwrap();
                            if let Some(d) = st.daemons.iter_mut().find(|d| d.id == daemon_id) {
                                d.status = DaemonStatus::Running;
                                d.pid = Some(pid);
                            }
                        }
                        self.log(
                            "success",
                            "supervisor",
                            format!("Started {daemon_id} (pid={pid})"),
                        );
                        self.emit(
                            "daemon.changed",
                            json!({ "daemon_id": daemon_id, "status": "running", "pid": pid }),
                        );
                        Ok(json!({ "ok": true, "daemon_id": daemon_id, "status": "running", "pid": pid }))
                    }
                    Err(e) => {
                        {
                            let mut st = self.state.lock().unwrap();
                            if let Some(d) = st.daemons.iter_mut().find(|d| d.id == daemon_id) {
                                d.status = DaemonStatus::Error;
                                d.pid = None;
                            }
                        }
                        self.log("error", "supervisor", format!("Failed starting {daemon_id}: {e}"));
                        Err(e)
                    }
                }
            }
            other => Err(format!("Unsupported daemon operation: {other}")),
        }
    }

    fn handle_emulator_action(&self, operation: &str) -> Result<Value, String> {
        let (shim_url, repo_root, avd_name) = {
            let st = self.state.lock().unwrap();
            (
                st.bridge.shim_url.clone(),
                st.bridge.repo_root.clone(),
                st.bridge.avd_name.clone(),
            )
        };
        let token = self.shim_token.lock().unwrap().clone();

        match operation {
            "refresh_health" => {
                let url = format!("{shim_url}/health");
                match http_json("GET", &url, None, token.as_deref(), 3_000) {
                    Ok(resp) if resp.status < 400 => {
                        let parsed: Value = serde_json::from_str(&resp.body).unwrap_or(json!({}));
                        let mut st = self.state.lock().unwrap();
                        st.device.connected = parsed.get("ok").and_then(|v| v.as_bool()).unwrap_or(true);
                        if let Some(s) = parsed.get("serial").and_then(|v| v.as_str()) {
                            st.device.serial = s.into();
                        }
                        if let Some(m) = parsed.get("driverMode").and_then(|v| v.as_str()) {
                            st.device.driver_mode = m.into();
                        }
                        if let Some(sc) = parsed.get("screenState").and_then(|v| v.as_str()) {
                            st.device.screen_state = sc.into();
                        }
                        st.device.app_version_code = parsed.get("appVersionCode").and_then(|v| v.as_i64());
                        st.device.queue_depth = parsed
                            .get("queueDepth")
                            .and_then(|v| v.as_u64())
                            .unwrap_or(0) as usize;
                        st.device.last_checked = now_iso_approx();
                        let dev = st.device.clone();
                        drop(st);
                        self.log(
                            "success",
                            "device",
                            format!("Shim healthy: {} ({})", dev.serial, dev.screen_state),
                        );
                        self.emit("device.updated", serde_json::to_value(&dev).unwrap_or(json!({})));
                        Ok(serde_json::to_value(&dev).unwrap_or(json!({})))
                    }
                    Ok(resp) => Err(format!("Shim health returned HTTP {}: {}", resp.status, resp.body)),
                    Err(e) => {
                        {
                            let mut st = self.state.lock().unwrap();
                            st.device.connected = false;
                            st.device.screen_state = "EMULATOR_OFFLINE".into();
                            st.device.last_checked = now_iso_approx();
                        }
                        self.log("warning", "device", format!("App Shim unreachable at {url}: {e}"));
                        self.emit("device.updated", json!({ "connected": false, "error": e }));
                        Ok(json!({ "connected": false, "error": e }))
                    }
                }
            }
            "inspect_tree" => {
                let url = format!("{shim_url}/ui/inspect");
                let resp = http_json("POST", &url, Some(&json!({})), token.as_deref(), 8_000)?;
                let parsed: Value = serde_json::from_str(&resp.body).unwrap_or(json!({}));
                let pretty = serde_json::to_string_pretty(&parsed).unwrap_or(resp.body);
                let mut selector_rows = Vec::new();
                if let Some(matches) = parsed.get("selectors").and_then(|v| v.as_object()) {
                    for (name, val) in matches {
                        let matched = !val.is_null();
                        let summary = if matched {
                            val.get("contentDesc")
                                .or_else(|| val.get("resourceId"))
                                .or_else(|| val.get("className"))
                                .and_then(|s| s.as_str())
                                .unwrap_or("Matched")
                                .to_string()
                        } else {
                            "Not present on current screen".into()
                        };
                        selector_rows.push(SelectorStatus {
                            name: name.clone(),
                            matched,
                            summary,
                        });
                    }
                }
                {
                    let mut st = self.state.lock().unwrap();
                    if !selector_rows.is_empty() {
                        st.selectors = selector_rows;
                    }
                    st.a11y_tree_preview = pretty.chars().take(6000).collect();
                }
                self.log("success", "inspector", "Captured live Accessibility tree & selector report");
                self.emit("inspector.updated", json!({ "ok": true }));
                Ok(parsed)
            }
            "open_scrcpy" => {
                let url = format!("{shim_url}/human/view");
                let resp = http_json("POST", &url, Some(&json!({})), token.as_deref(), 5_000)?;
                self.log("info", "device", "Triggered scrcpy interactive device window");
                self.emit("device.scrcpy", json!({ "status": resp.status }));
                Ok(serde_json::from_str(&resp.body).unwrap_or(json!({ "ok": true })))
            }
            "boot_avd" => {
                let out = ProcessSupervisor::run_one_shot_node(
                    &repo_root,
                    "packages/app-shim/dist/cli.js",
                    &[
                        "bootstrap-avd".into(),
                        "--avd".into(),
                        avd_name,
                        "--dry-run".into(),
                        "--forward-a11y".into(),
                    ],
                )?;
                self.log("info", "device", "AVD bootstrap plan generated (see Bridge & Audit Log)");
                Ok(json!({ "ok": true, "output": out }))
            }
            "save_snapshot" => {
                let out = ProcessSupervisor::run_one_shot_node(
                    &repo_root,
                    "packages/app-shim/dist/cli.js",
                    &["bootstrap-avd".into(), "--snapshot".into(), "muse-ready".into(), "--dry-run".into()],
                )?;
                self.log("info", "device", "Snapshot command prepared: muse-ready");
                Ok(json!({ "ok": true, "output": out }))
            }
            "install_a11y_apk" => {
                self.log(
                    "info",
                    "device",
                    "Run android/muse-a11y-bridge/build-and-install.ps1 against active AVD",
                );
                Ok(json!({
                    "ok": true,
                    "script": format!("{repo_root}/android/muse-a11y-bridge/build-and-install.ps1")
                }))
            }
            other => Err(format!("Unknown emulator operation: {other}")),
        }
    }

    fn handle_session_create(
        &self,
        session_id: Option<String>,
        title: Option<String>,
    ) -> Result<Value, String> {
        let id = session_id.unwrap_or_else(|| {
            format!("sess-{}", self.next_seq.fetch_add(1, Ordering::Relaxed))
        });
        let safe_short: String = id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .take(12)
            .collect();
        let anchor_tag = format!("[T3:{}]", if safe_short.is_empty() { "sess" } else { &safe_short });
        let session_title = title.unwrap_or_else(|| format!("Muse Thread {}", id));

        let shim_url = self.state.lock().unwrap().bridge.shim_url.clone();
        let token = self.shim_token.lock().unwrap().clone();
        let _ = http_json(
            "POST",
            &format!("{shim_url}/sessions"),
            Some(&json!({ "sessionId": id, "title": session_title })),
            token.as_deref(),
            3_000,
        );

        let record = SessionRecord {
            id: id.clone(),
            title: session_title.clone(),
            anchor_tag: anchor_tag.clone(),
            busy: false,
            human_required: false,
            human_message: None,
            messages: vec![ChatMessage {
                id: format!("m-{}", self.next_msg_id.fetch_add(1, Ordering::Relaxed)),
                role: "system".into(),
                text: format!("Created session {session_title} ({anchor_tag})."),
                timestamp: now_iso_approx(),
                streaming: false,
                tool_badge: Some("SESSION".into()),
            }],
        };

        {
            let mut st = self.state.lock().unwrap();
            if !st.sessions.iter().any(|s| s.id == id) {
                st.sessions.insert(0, record.clone());
            }
            st.selected_session_id = id.clone();
        }
        self.log("success", "sessions", format!("Created session {id} ({anchor_tag})"));
        self.emit("session.created", serde_json::to_value(&record).unwrap_or(json!({})));
        Ok(serde_json::to_value(&record).unwrap_or(json!({})))
    }

    fn handle_session_send(
        self: &Arc<Self>,
        session_id: Option<String>,
        text: String,
    ) -> Result<Value, String> {
        let trimmed = text.trim().to_string();
        if trimmed.is_empty() {
            return Err("Message text cannot be empty".into());
        }

        let (sid, shim_url) = {
            let mut st = self.state.lock().unwrap();
            let sid = session_id.unwrap_or_else(|| st.selected_session_id.clone());
            let user_msg = ChatMessage {
                id: format!("m-{}", self.next_msg_id.fetch_add(1, Ordering::Relaxed)),
                role: "user".into(),
                text: trimmed.clone(),
                timestamp: now_iso_approx(),
                streaming: false,
                tool_badge: None,
            };
            let asst_msg = ChatMessage {
                id: format!("m-{}", self.next_msg_id.fetch_add(1, Ordering::Relaxed)),
                role: "assistant".into(),
                text: String::new(),
                timestamp: now_iso_approx(),
                streaming: true,
                tool_badge: Some("MUSE".into()),
            };
            if let Some(sess) = st.sessions.iter_mut().find(|s| s.id == sid) {
                sess.busy = true;
                sess.human_required = false;
                sess.human_message = None;
                sess.messages.push(user_msg);
                sess.messages.push(asst_msg);
            } else {
                return Err(format!("Session '{sid}' not found"));
            }
            (sid, st.bridge.shim_url.clone())
        };

        self.emit("session.turn_started", json!({ "session_id": sid, "prompt": trimmed }));
        let token = self.shim_token.lock().unwrap().clone();
        let url = format!("{shim_url}/sessions/{sid}/turn");

        let mut final_markdown = String::new();
        let mut capture_method = "a11y_tree".to_string();
        let stream_res = http_sse_post(
            &url,
            &json!({ "text": trimmed }),
            token.as_deref(),
            120_000,
            |ev| {
                let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match ev_type {
                    "turn.delta" => {
                        if let Some(delta) = ev.get("textDelta").and_then(|v| v.as_str()) {
                            let mut st = self.state.lock().unwrap();
                            if let Some(sess) = st.sessions.iter_mut().find(|s| s.id == sid) {
                                if let Some(last) = sess.messages.last_mut() {
                                    last.text.push_str(delta);
                                }
                            }
                            drop(st);
                            self.emit("session.delta", json!({ "session_id": sid, "delta": delta }));
                        }
                    }
                    "turn.human_required" => {
                        let msg = ev
                            .get("message")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Human action required on Android emulator")
                            .to_string();
                        let mut st = self.state.lock().unwrap();
                        if let Some(sess) = st.sessions.iter_mut().find(|s| s.id == sid) {
                            sess.human_required = true;
                            sess.human_message = Some(msg.clone());
                        }
                        drop(st);
                        self.log("warning", "device", msg.clone());
                        self.emit("session.human_required", json!({ "session_id": sid, "message": msg }));
                    }
                    "turn.done" => {
                        if let Some(md) = ev.get("fullMarkdown").and_then(|v| v.as_str()) {
                            final_markdown = md.to_string();
                        }
                        if let Some(cm) = ev.get("captureMethod").and_then(|v| v.as_str()) {
                            capture_method = cm.to_string();
                        }
                    }
                    _ => {}
                }
            },
        );

        let mut st = self.state.lock().unwrap();
        if let Some(sess) = st.sessions.iter_mut().find(|s| s.id == sid) {
            sess.busy = false;
            if let Some(last) = sess.messages.last_mut() {
                last.streaming = false;
                match &stream_res {
                    Ok(()) => {
                        if !final_markdown.is_empty() {
                            last.text = final_markdown.clone();
                        }
                    }
                    Err(e) => {
                        last.role = "system".into();
                        last.tool_badge = Some("OFFLINE".into());
                        last.text = format!(
                            "App Shim is not running at {shim_url} ({e}). Start 'Android App Shim' in the left panel or run `npm run shim -- serve`."
                        );
                    }
                }
            }
        }
        drop(st);

        match stream_res {
            Ok(()) => {
                self.log("success", "sessions", format!("Completed turn in {sid} ({capture_method})"));
                self.emit(
                    "session.turn_done",
                    json!({ "session_id": sid, "full_markdown": final_markdown, "capture_method": capture_method }),
                );
                Ok(json!({
                    "ok": true,
                    "session_id": sid,
                    "full_markdown": final_markdown,
                    "capture_method": capture_method
                }))
            }
            Err(e) => {
                self.log("error", "sessions", format!("Turn failed in {sid}: {e}"));
                self.emit("session.turn_error", json!({ "session_id": sid, "error": e }));
                Err(e)
            }
        }
    }

    fn handle_session_cancel(&self, session_id: Option<String>) -> Result<Value, String> {
        let (sid, shim_url) = {
            let mut st = self.state.lock().unwrap();
            let sid = session_id.unwrap_or_else(|| st.selected_session_id.clone());
            if let Some(sess) = st.sessions.iter_mut().find(|s| s.id == sid) {
                sess.busy = false;
            }
            (sid, st.bridge.shim_url.clone())
        };
        let token = self.shim_token.lock().unwrap().clone();
        let _ = http_json(
            "POST",
            &format!("{shim_url}/sessions/{sid}/cancel"),
            Some(&json!({})),
            token.as_deref(),
            3_000,
        );
        self.log("warning", "sessions", format!("Cancelled active turn in {sid}"));
        self.emit("session.cancelled", json!({ "session_id": sid }));
        Ok(json!({ "ok": true, "session_id": sid }))
    }

    fn handle_approval_decide(&self, approval_id: &str, decision: &str) -> Result<Value, String> {
        if !["allow_once", "allow_session", "deny"].contains(&decision) {
            return Err(format!(
                "Invalid decision '{decision}' (expected allow_once, allow_session, or deny)"
            ));
        }

        let found = {
            let mut st = self.state.lock().unwrap();
            if let Some(item) = st.approvals.iter_mut().find(|a| a.id == approval_id) {
                item.status = decision.into();
                true
            } else {
                false
            }
        };
        if !found {
            return Err(format!("Approval '{approval_id}' not found"));
        }

        if let Some(tx) = self.pending_permissions.lock().unwrap().remove(approval_id) {
            let _ = tx.send(PermissionBrokerResponse {
                decision: decision.into(),
                reason: Some(format!("Decided via Muse Hands Studio ({decision})")),
            });
        }

        self.log(
            if decision == "deny" { "warning" } else { "success" },
            "approvals",
            format!("Approval {approval_id} -> {decision}"),
        );
        self.emit(
            "approval.decided",
            json!({ "approval_id": approval_id, "decision": decision }),
        );
        Ok(json!({ "ok": true, "approval_id": approval_id, "decision": decision }))
    }
}
