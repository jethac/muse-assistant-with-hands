use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_iso_approx() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let h = (secs / 3600) % 24;
    let m = (secs / 60) % 60;
    let s = secs % 60;
    format!("{h:02}:{m:02}:{s:02}Z")
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DaemonStatus {
    Stopped,
    Starting,
    Running,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonInfo {
    pub id: String,
    pub label: String,
    pub port: u16,
    pub status: DaemonStatus,
    pub pid: Option<u32>,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceSnapshot {
    pub connected: bool,
    pub serial: String,
    pub avd_name: String,
    pub driver_mode: String,
    pub package_name: String,
    pub app_version_code: Option<i64>,
    pub screen_state: String,
    pub queue_depth: usize,
    pub last_screenshot_path: Option<String>,
    pub last_checked: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub role: String, // "user" | "assistant" | "tool" | "system"
    pub text: String,
    pub timestamp: String,
    pub streaming: bool,
    pub tool_badge: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRecord {
    pub id: String,
    pub title: String,
    pub anchor_tag: String,
    pub busy: bool,
    pub human_required: bool,
    pub human_message: Option<String>,
    pub messages: Vec<ChatMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalRecord {
    pub id: String,
    pub tool: String,
    pub summary: String,
    pub unified_diff: Option<String>,
    pub command_preview: Option<String>,
    pub session_id: Option<String>,
    pub created_at: String,
    pub status: String, // "pending" | "allow_once" | "allow_session" | "deny"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SelectorStatus {
    pub name: String,
    pub matched: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeConfig {
    pub repo_root: String,
    pub workspace_root: String,
    pub policy: String, // "strict" | "workspace-write" | "full-auto"
    pub redact_secrets: bool,
    pub shim_url: String,
    pub mcp_port: u16,
    pub proxy_port: u16,
    pub api_port: u16,
    pub avd_name: String,
    pub driver_mode: String, // "a11y-bridge" | "adb-uiautomator"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub id: u64,
    pub timestamp: String,
    pub level: String, // "info" | "success" | "warning" | "error"
    pub source: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandDescriptor {
    pub id: String,
    pub label: String,
    pub category: String,
    pub shortcut: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudioState {
    pub app_name: String,
    pub app_version: String,
    pub theme: String, // "dark" | "light"
    pub active_panel: String,
    pub settings_open: bool,
    pub status_line: String,
    pub device: DeviceSnapshot,
    pub daemons: Vec<DaemonInfo>,
    pub sessions: Vec<SessionRecord>,
    pub selected_session_id: String,
    pub approvals: Vec<ApprovalRecord>,
    pub bridge: BridgeConfig,
    pub selectors: Vec<SelectorStatus>,
    pub a11y_tree_preview: String,
    pub audit_log: Vec<AuditEntry>,
}

impl StudioState {
    pub fn initial(repo_root: String, workspace_root: String, api_port: u16) -> Self {
        let now = now_iso_approx();
        Self {
            app_name: "Muse Hands Studio".into(),
            app_version: env!("CARGO_PKG_VERSION").into(),
            theme: "dark".into(),
            active_panel: "console".into(),
            settings_open: false,
            status_line: "Ready — Studio Control Plane active".into(),
            device: DeviceSnapshot {
                connected: false,
                serial: "emulator-5554".into(),
                avd_name: "Medium_Phone_API_36.1".into(),
                driver_mode: "a11y-bridge".into(),
                package_name: "com.facebook.aura".into(),
                app_version_code: None,
                screen_state: "EMULATOR_OFFLINE".into(),
                queue_depth: 0,
                last_screenshot_path: None,
                last_checked: now.clone(),
            },
            daemons: vec![
                DaemonInfo {
                    id: "app-shim".into(),
                    label: "Android App Shim".into(),
                    port: 7420,
                    status: DaemonStatus::Stopped,
                    pid: None,
                    detail: "127.0.0.1:7420 (ADB + A11y Bridge)".into(),
                },
                DaemonInfo {
                    id: "hands-mcp".into(),
                    label: "VM FS Bridge (MCP)".into(),
                    port: 7422,
                    status: DaemonStatus::Stopped,
                    pid: None,
                    detail: "127.0.0.1:7422/mcp (Custom Connector)".into(),
                },
                DaemonInfo {
                    id: "openai-proxy".into(),
                    label: "OpenAI Proxy".into(),
                    port: 7421,
                    status: DaemonStatus::Stopped,
                    pid: None,
                    detail: "127.0.0.1:7421/v1 (Optional)".into(),
                },
            ],
            sessions: vec![SessionRecord {
                id: "studio-main".into(),
                title: "Main Workspace Thread".into(),
                anchor_tag: "[T3:studio-main]".into(),
                busy: false,
                human_required: false,
                human_message: None,
                messages: vec![ChatMessage {
                    id: "welcome-1".into(),
                    role: "system".into(),
                    text: "Muse Hands Studio ready. Start the Android App Shim or boot your AVD, then send a prompt here or connect T3 Code via ACP / Studio MCP on 127.0.0.1:7430/mcp.".into(),
                    timestamp: now.clone(),
                    streaming: false,
                    tool_badge: Some("STUDIO".into()),
                }],
            }],
            selected_session_id: "studio-main".into(),
            approvals: Vec::new(),
            bridge: BridgeConfig {
                repo_root,
                workspace_root,
                policy: "strict".into(),
                redact_secrets: true,
                shim_url: "http://127.0.0.1:7420".into(),
                mcp_port: 7422,
                proxy_port: 7421,
                api_port,
                avd_name: "Medium_Phone_API_36.1".into(),
                driver_mode: "a11y-bridge".into(),
            },
            selectors: vec![
                SelectorStatus { name: "composer_input".into(), matched: false, summary: "Not inspected yet".into() },
                SelectorStatus { name: "send_button".into(), matched: false, summary: "Not inspected yet".into() },
                SelectorStatus { name: "stop_button".into(), matched: false, summary: "Not inspected yet".into() },
                SelectorStatus { name: "copy_button_last".into(), matched: false, summary: "Not inspected yet".into() },
                SelectorStatus { name: "assistant_bubble_last".into(), matched: false, summary: "Not inspected yet".into() },
                SelectorStatus { name: "login_wall".into(), matched: false, summary: "Idle".into() },
                SelectorStatus { name: "sentinel_approval_modal".into(), matched: false, summary: "Idle".into() },
            ],
            a11y_tree_preview: "Click 'Inspect Tree' (or call studio_emulator_action: inspect_tree) when the Android App Shim is connected to dump live com.facebook.aura Accessibility nodes.".into(),
            audit_log: vec![AuditEntry {
                id: 1,
                timestamp: now,
                level: "info".into(),
                source: "studio".into(),
                message: format!("Studio Control API + MCP ready on http://127.0.0.1:{api_port}"),
            }],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StudioAction {
    Navigate {
        panel: String,
    },
    SetTheme {
        theme: String,
    },
    SetSettingsOpen {
        open: bool,
    },
    ShowToast {
        level: String,
        title: Option<String>,
        message: String,
    },
    InvokeCommand {
        command_id: String,
    },
    DaemonControl {
        daemon_id: String,
        operation: String, // "start" | "stop" | "restart"
    },
    EmulatorAction {
        operation: String, // "refresh_health" | "boot_avd" | "save_snapshot" | "open_scrcpy" | "inspect_tree" | "install_a11y_apk"
    },
    SessionCreate {
        session_id: Option<String>,
        title: Option<String>,
    },
    SessionSelect {
        session_id: String,
    },
    SessionSend {
        session_id: Option<String>,
        text: String,
    },
    SessionCancel {
        session_id: Option<String>,
    },
    ApprovalDecide {
        approval_id: String,
        decision: String, // "allow_once" | "allow_session" | "deny"
    },
    BridgeUpdate {
        workspace_root: Option<String>,
        policy: Option<String>,
        redact_secrets: Option<bool>,
        shim_url: Option<String>,
        avd_name: Option<String>,
        driver_mode: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StudioEvent {
    pub seq: u64,
    pub timestamp: String,
    pub kind: String,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionBrokerRequest {
    pub call: PermissionToolCall,
    pub summary: String,
    #[serde(rename = "unifiedDiff")]
    pub unified_diff: Option<String>,
    #[serde(rename = "commandPreview")]
    pub command_preview: Option<String>,
    #[serde(rename = "sessionId")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionToolCall {
    pub id: String,
    pub tool: String,
    #[serde(default)]
    pub args: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PermissionBrokerResponse {
    pub decision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
