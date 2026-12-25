use muse_hands_studio::api::StudioApiServer;
use muse_hands_studio::controller::StudioController;
use muse_hands_studio::state::{DaemonStatus, StudioAction, StudioState};
use slint::{ComponentHandle, ModelRc, VecModel};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;
use tools_frontend_slint::docking::{
    Axis, DockLayout, DockNode, DockPanelSpec, DockSplit, DockTabs, DockingRegistration,
};
use tools_frontend_slint::gpu::{GpuContext, GpuOptions};
use tools_frontend_slint::preferences::JsonFilePreferenceStore;
use tools_frontend_slint::settings::{
    AppearanceBinding, SettingField, SettingKind as FieldKind, SettingScope, SettingsCategory,
    SettingsDraft, SettingsRegistration,
};
use tools_frontend_slint::toasts::{ToastKind as Kind, ToastOptions};
use tools_frontend_slint::{Action, Commands, DockHooks, Menu, MenuItem, ShellWindow, ThemeName};

slint::include_modules!();
tools_frontend_slint::shell_window!(AppWindow);

struct CliOptions {
    dark: bool,
    headless: bool,
    api_host: String,
    api_port: u16,
    api_token: Option<String>,
    repo_root: String,
    workspace_root: String,
    screenshot: Option<String>,
}

fn parse_cli() -> CliOptions {
    let default_repo = std::env::var("MUSE_REPO_ROOT").unwrap_or_else(|_| {
        std::env::current_dir()
            .ok()
            .and_then(|p| {
                if p.ends_with("desktop") {
                    p.parent().map(|pp| pp.to_string_lossy().to_string())
                } else {
                    Some(p.to_string_lossy().to_string())
                }
            })
            .unwrap_or_else(|| ".".into())
    });

    let mut opts = CliOptions {
        dark: true,
        headless: false,
        api_host: "127.0.0.1".into(),
        api_port: std::env::var("MUSE_STUDIO_API_PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(7430),
        api_token: std::env::var("MUSE_STUDIO_API_TOKEN").ok(),
        workspace_root: std::env::var("MUSE_WORKSPACE_ROOT").unwrap_or_else(|_| default_repo.clone()),
        repo_root: default_repo,
        screenshot: None,
    };

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--dark" => opts.dark = true,
            "--light" => opts.dark = false,
            "--headless" => opts.headless = true,
            "--api-host" => {
                if let Some(v) = args.next() {
                    opts.api_host = v;
                }
            }
            "--api-port" => {
                if let Some(v) = args.next().and_then(|s| s.parse().ok()) {
                    opts.api_port = v;
                }
            }
            "--api-token" => {
                opts.api_token = args.next();
            }
            "--repo" => {
                if let Some(v) = args.next() {
                    opts.repo_root = v;
                }
            }
            "--workspace" => {
                if let Some(v) = args.next() {
                    opts.workspace_root = v;
                }
            }
            "--screenshot" => {
                opts.screenshot = args.next();
            }
            other => eprintln!("ignoring unknown argument: {other}"),
        }
    }
    opts
}

fn studio_panels() -> Vec<DockPanelSpec> {
    vec![
        DockPanelSpec::new("sessions", "Sessions & Daemons").viewport().min_size(Some(220.0), Some(200.0)),
        DockPanelSpec::new("console", "Muse Console").viewport().min_size(Some(360.0), Some(260.0)),
        DockPanelSpec::new("device", "Android Device").viewport().min_size(Some(260.0), Some(220.0)),
        DockPanelSpec::new("inspector", "Selectors & A11y").viewport().min_size(Some(260.0), Some(220.0)),
        DockPanelSpec::new("approvals", "Approvals & Diff Gate").viewport().min_size(Some(300.0), Some(160.0)),
        DockPanelSpec::new("bridge", "Bridge & Audit Log").viewport().min_size(Some(300.0), Some(160.0)),
    ]
}

fn studio_default_layout() -> DockLayout {
    fn split(id: &str, axis: Axis, ratio: f64, first: DockNode, second: DockNode) -> DockNode {
        DockNode::Split(DockSplit {
            id: id.into(),
            axis,
            ratio,
            first: Box::new(first),
            second: Box::new(second),
        })
    }

    let left = DockNode::Tabs(DockTabs::with_id("left-tabs", vec!["sessions".into()]));
    let center = DockNode::Tabs(DockTabs::with_id("center-tabs", vec!["console".into()]));
    let right = DockNode::Tabs(DockTabs::with_id(
        "right-tabs",
        vec!["device".into(), "inspector".into()],
    ));
    let bottom = DockNode::Tabs(DockTabs::with_id(
        "bottom-tabs",
        vec!["approvals".into(), "bridge".into()],
    ));

    let main_top = split("center-right-split", Axis::Horizontal, 0.66, center, right);
    let main_col = split("top-bottom-split", Axis::Vertical, 0.70, main_top, bottom);
    let root = split("left-main-split", Axis::Horizontal, 0.21, left, main_col);

    DockLayout {
        version: 1,
        root: Some(root),
        floating: Vec::new(),
    }
}

fn project_state_to_window(
    window: &AppWindow,
    state: &StudioState,
    controller: &StudioController,
) {
    window.set_theme(if state.theme == "light" {
        ThemeName::Light
    } else {
        ThemeName::Dark
    });
    window.set_status_message(state.status_line.clone().into());
    window.set_device_connected(state.device.connected);
    window.set_device_serial(state.device.serial.clone().into());
    window.set_device_avd(state.device.avd_name.clone().into());
    window.set_device_driver(state.device.driver_mode.clone().into());
    window.set_device_version(
        state
            .device
            .app_version_code
            .map(|v| v.to_string())
            .unwrap_or_else(|| "Not detected".into())
            .into(),
    );
    window.set_device_screen_state(state.device.screen_state.clone().into());
    window.set_device_queue_depth(state.device.queue_depth as i32);
    window.set_device_last_checked(state.device.last_checked.clone().into());

    let daemon_rows: Vec<DaemonRow> = state
        .daemons
        .iter()
        .map(|d| DaemonRow {
            id: d.id.clone().into(),
            label: d.label.clone().into(),
            port: d.port.to_string().into(),
            status: match d.status {
                DaemonStatus::Running => "running",
                DaemonStatus::Starting => "starting",
                DaemonStatus::Error => "error",
                DaemonStatus::Stopped => "stopped",
            }
            .into(),
            detail: d.detail.clone().into(),
            running: d.status == DaemonStatus::Running,
        })
        .collect();
    window.set_daemons(ModelRc::new(VecModel::from(daemon_rows)));

    let session_rows: Vec<SessionRow> = state
        .sessions
        .iter()
        .map(|s| SessionRow {
            id: s.id.clone().into(),
            title: s.title.clone().into(),
            anchor_tag: s.anchor_tag.clone().into(),
            selected: s.id == state.selected_session_id,
            busy: s.busy,
            human_required: s.human_required,
            message_count: s.messages.len() as i32,
        })
        .collect();
    window.set_sessions(ModelRc::new(VecModel::from(session_rows)));

    if let Some(active) = state
        .sessions
        .iter()
        .find(|s| s.id == state.selected_session_id)
        .or_else(|| state.sessions.first())
    {
        window.set_active_session_title(active.title.clone().into());
        window.set_active_session_anchor(active.anchor_tag.clone().into());
        window.set_active_session_busy(active.busy);
        window.set_active_session_human_required(active.human_required);
        window.set_active_session_human_message(
            active.human_message.clone().unwrap_or_default().into(),
        );
        let msg_rows: Vec<MessageRow> = active
            .messages
            .iter()
            .map(|m| MessageRow {
                id: m.id.clone().into(),
                role: m.role.clone().into(),
                text: m.text.clone().into(),
                timestamp: m.timestamp.clone().into(),
                streaming: m.streaming,
                badge: m.tool_badge.clone().unwrap_or_default().into(),
            })
            .collect();
        window.set_messages(ModelRc::new(VecModel::from(msg_rows)));
    }

    let pending_count = state.approvals.iter().filter(|a| a.status == "pending").count();
    window.set_pending_approval_count(pending_count as i32);
    let approval_rows: Vec<ApprovalRow> = state
        .approvals
        .iter()
        .map(|a| ApprovalRow {
            id: a.id.clone().into(),
            tool: a.tool.clone().into(),
            summary: a.summary.clone().into(),
            preview: a
                .unified_diff
                .clone()
                .or_else(|| a.command_preview.clone())
                .unwrap_or_default()
                .into(),
            status: a.status.clone().into(),
            timestamp: a.created_at.clone().into(),
        })
        .collect();
    window.set_approvals(ModelRc::new(VecModel::from(approval_rows)));

    window.set_workspace_root(state.bridge.workspace_root.clone().into());
    window.set_bridge_policy(state.bridge.policy.clone().into());
    window.set_redact_secrets(state.bridge.redact_secrets);
    window.set_shim_url(state.bridge.shim_url.clone().into());
    window.set_t3_acp_snippet(
        serde_json::to_string_pretty(&controller.t3_acp_config_json())
            .unwrap_or_default()
            .into(),
    );
    window.set_mcp_endpoint_snippet(
        serde_json::to_string_pretty(&controller.studio_mcp_config_json())
            .unwrap_or_default()
            .into(),
    );

    let selector_rows: Vec<SelectorRow> = state
        .selectors
        .iter()
        .map(|s| SelectorRow {
            name: s.name.clone().into(),
            matched: s.matched,
            summary: s.summary.clone().into(),
        })
        .collect();
    window.set_selectors(ModelRc::new(VecModel::from(selector_rows)));
    window.set_a11y_tree_preview(state.a11y_tree_preview.clone().into());

    let audit_rows: Vec<AuditRow> = state
        .audit_log
        .iter()
        .rev()
        .take(40)
        .map(|e| AuditRow {
            id: e.id.to_string().into(),
            timestamp: e.timestamp.clone().into(),
            level: e.level.clone().into(),
            source: e.source.clone().into(),
            message: e.message.clone().into(),
        })
        .collect();
    window.set_audit_log(ModelRc::new(VecModel::from(audit_rows)));
}

fn write_png(path: &str, width: u32, height: u32, rgba: &[u8]) -> Result<(), String> {
    // Minimal uncompressed PNG encoder (zero extra crate dependencies)
    fn crc32(data: &[u8]) -> u32 {
        let mut crc: u32 = 0xffff_ffff;
        for &b in data {
            crc ^= b as u32;
            for _ in 0..8 {
                crc = if (crc & 1) != 0 {
                    (crc >> 1) ^ 0xedb8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }
    fn adler32(data: &[u8]) -> u32 {
        let (mut a, mut b) = (1u32, 0u32);
        for &byte in data {
            a = (a + byte as u32) % 65521;
            b = (b + a) % 65521;
        }
        (b << 16) | a
    }
    fn push_chunk(out: &mut Vec<u8>, tag: &[u8; 4], data: &[u8]) {
        out.extend_from_slice(&(data.len() as u32).to_be_bytes());
        out.extend_from_slice(tag);
        out.extend_from_slice(data);
        let mut crc_in = Vec::with_capacity(4 + data.len());
        crc_in.extend_from_slice(tag);
        crc_in.extend_from_slice(data);
        out.extend_from_slice(&crc32(&crc_in).to_be_bytes());
    }

    let stride = (width as usize) * 4;
    let mut raw = Vec::with_capacity((stride + 1) * height as usize);
    for y in 0..height as usize {
        raw.push(0);
        raw.extend_from_slice(&rgba[y * stride..(y + 1) * stride]);
    }

    let mut zlib = Vec::new();
    zlib.push(0x78);
    zlib.push(0x01);
    let mut offset = 0;
    while offset < raw.len() {
        let chunk_len = (raw.len() - offset).min(65535);
        let is_last = offset + chunk_len == raw.len();
        zlib.push(if is_last { 0x01 } else { 0x00 });
        zlib.extend_from_slice(&(chunk_len as u16).to_le_bytes());
        zlib.extend_from_slice(&(!(chunk_len as u16)).to_le_bytes());
        zlib.extend_from_slice(&raw[offset..offset + chunk_len]);
        offset += chunk_len;
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // RGBA
    ihdr.push(0);
    ihdr.push(0);
    ihdr.push(0);
    push_chunk(&mut png, b"IHDR", &ihdr);
    push_chunk(&mut png, b"IDAT", &zlib);
    push_chunk(&mut png, b"IEND", &[]);

    if let Some(parent) = PathBuf::from(path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(path, png).map_err(|e| format!("Failed writing PNG {path}: {e}"))
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let opts = parse_cli();
    let controller = StudioController::new(
        opts.repo_root.clone(),
        opts.workspace_root.clone(),
        opts.api_port,
    );
    let _ = controller.dispatch(StudioAction::SetTheme {
        theme: if opts.dark { "dark" } else { "light" }.into(),
    });

    let api_server = StudioApiServer::start(
        controller.clone(),
        &opts.api_host,
        opts.api_port,
        opts.api_token.clone(),
        if opts.headless { "headless" } else { "gui" },
    )?;
    let api_url = api_server.url();
    eprintln!("Muse Hands Studio Control API & MCP listening at {api_url}");
    eprintln!("  REST: {api_url}/api/state | {api_url}/api/action | {api_url}/api/events");
    eprintln!("  MCP : {api_url}/mcp");

    if opts.headless {
        eprintln!("Running in --headless mode. Press Ctrl+C to exit.");
        loop {
            std::thread::sleep(Duration::from_secs(60));
        }
    }

    let gpu = GpuContext::new(&GpuOptions::default())?;
    gpu.select_slint_backend()?;

    let window = AppWindow::new()?;
    window.install_runtime();
    window.set_api_endpoint(api_url.into());

    let toasts = tools_frontend_slint::install_toasts(&window);

    // Register Settings screen with theme preference
    let ctrl_theme = controller.clone();
    let mut settings_reg = SettingsRegistration::new(
        "muse-hands-studio",
        1,
        vec![SettingsCategory {
            id: "appearance".into(),
            label: "Appearance".into(),
            description: Some("Applies across Muse Hands Studio.".into()),
            fields: vec![SettingField::new(
                "theme",
                "Theme",
                SettingScope::Device,
                FieldKind::Choice {
                    default: if opts.dark { "dark" } else { "light" }.into(),
                    choices: vec![
                        ("dark".into(), "Dark".into()),
                        ("light".into(), "Light".into()),
                    ],
                },
            )],
        }],
    );
    settings_reg.store = Some(Arc::new(JsonFilePreferenceStore::new(
        std::env::temp_dir().join("muse-hands-studio"),
    )));
    settings_reg.appearance = Some(AppearanceBinding {
        field_id: "theme".into(),
        on_value_change: Rc::new(move |val: &str| {
            let _ = ctrl_theme.dispatch(StudioAction::SetTheme {
                theme: val.into(),
            });
        }),
    });
    let _settings =
        tools_frontend_slint::install_settings(&window, settings_reg, SettingsDraft::new());

    // DockWorkspace setup
    let mut dock_reg = DockingRegistration::new("muse-hands-studio");
    dock_reg.preference_store = Some(Arc::new(JsonFilePreferenceStore::new(
        std::env::temp_dir().join("muse-hands-studio"),
    )));
    let dock = tools_frontend_slint::install_dock(
        &window,
        studio_panels(),
        studio_default_layout(),
        Some(dock_reg),
        DockHooks::default(),
    );

    // Unified MenuBar + CommandPalette (Ctrl+K) actions routed through StudioController
    let mk_cmd = |id: &str, label: &str, shortcut: Option<&str>, ctrl: Arc<StudioController>| {
        let cid = id.to_string();
        let mut act = Action::new(id, label).on_invoke(move || {
            let _ = ctrl.dispatch(StudioAction::InvokeCommand {
                command_id: cid.clone(),
            });
        });
        if let Some(sc) = shortcut {
            act = act.shortcut(sc);
        }
        act
    };

    let weak_about = window.as_weak();
    let commands = Rc::new(
        Commands::new(
            vec![
                mk_cmd("session.new", "New Muse Session Thread", Some("Ctrl N"), controller.clone()),
                mk_cmd("daemon.start_all", "Start All Daemons", None, controller.clone()),
                mk_cmd("daemon.stop_all", "Stop All Daemons", None, controller.clone()),
                mk_cmd("device.refresh", "Refresh Emulator Health", Some("F5"), controller.clone()),
                mk_cmd("device.inspect", "Inspect Live Muse UI Tree", None, controller.clone()),
                mk_cmd("device.scrcpy", "Open scrcpy Device Window", None, controller.clone()),
                mk_cmd("device.boot_avd", "Bootstrap Android Emulator", None, controller.clone()),
                mk_cmd("panel.console", "Focus Muse Console", Some("Ctrl 1"), controller.clone()),
                mk_cmd("panel.device", "Focus Android Device", Some("Ctrl 2"), controller.clone()),
                mk_cmd("panel.approvals", "Focus Approvals & Diff Gate", Some("Ctrl 3"), controller.clone()),
                mk_cmd("panel.bridge", "Focus Bridge & Audit Log", Some("Ctrl 4"), controller.clone()),
                mk_cmd("panel.inspector", "Focus Selectors & A11y Tree", Some("Ctrl 5"), controller.clone()),
                mk_cmd("theme.toggle", "Toggle Dark / Light Theme", Some("Ctrl Shift T"), controller.clone()),
                Action::new("help.about", "About Muse Hands Studio").on_invoke(move || {
                    if let Some(w) = weak_about.upgrade() {
                        w.set_about_open(true);
                    }
                }),
            ],
            vec![
                Menu::new("file", "File", vec![MenuItem::of("session.new")]),
                Menu::new(
                    "device",
                    "Device",
                    vec![
                        MenuItem::of("device.refresh"),
                        MenuItem::of("device.inspect"),
                        MenuItem::of("device.scrcpy"),
                        MenuItem::separator("sep1"),
                        MenuItem::of("device.boot_avd"),
                    ],
                ),
                Menu::new(
                    "bridge",
                    "Bridge",
                    vec![
                        MenuItem::of("daemon.start_all"),
                        MenuItem::of("daemon.stop_all"),
                    ],
                ),
                Menu::new(
                    "view",
                    "View",
                    vec![
                        MenuItem::of("panel.console"),
                        MenuItem::of("panel.device"),
                        MenuItem::of("panel.approvals"),
                        MenuItem::of("panel.bridge"),
                        MenuItem::of("panel.inspector"),
                        MenuItem::separator("sep2"),
                        MenuItem::of("theme.toggle"),
                    ],
                ),
                Menu::new("help", "Help", vec![MenuItem::of("help.about")]),
            ],
        )
        .with_settings_action("Settings", None),
    );
    window.set_commands(commands);

    // Wire Slint callbacks directly into canonical StudioController
    {
        let ctrl = controller.clone();
        window.on_new_session(move || {
            let _ = ctrl.dispatch(StudioAction::SessionCreate {
                session_id: None,
                title: None,
            });
        });
    }
    {
        let ctrl = controller.clone();
        window.on_select_session(move |id| {
            let _ = ctrl.dispatch(StudioAction::SessionSelect {
                session_id: id.into(),
            });
        });
    }
    {
        let ctrl = controller.clone();
        window.on_send_prompt(move |text| {
            let c = ctrl.clone();
            let prompt = text.to_string();
            std::thread::spawn(move || {
                let _ = c.dispatch(StudioAction::SessionSend {
                    session_id: None,
                    text: prompt,
                });
            });
        });
    }
    {
        let ctrl = controller.clone();
        window.on_cancel_turn(move || {
            let _ = ctrl.dispatch(StudioAction::SessionCancel { session_id: None });
        });
    }
    {
        let ctrl = controller.clone();
        let toast_ref = toasts.clone();
        window.on_daemon_toggle(move |id, start| {
            let op = if start { "start" } else { "stop" };
            match ctrl.dispatch(StudioAction::DaemonControl {
                daemon_id: id.to_string(),
                operation: op.into(),
            }) {
                Ok(_) => {
                    let _ = toast_ref.show(
                        format!("{id}: {op} ok"),
                        ToastOptions::kind(Kind::Success).title("Supervisor"),
                    );
                }
                Err(e) => {
                    let _ = toast_ref.show(
                        e,
                        ToastOptions::kind(Kind::Error).title("Supervisor"),
                    );
                }
            }
        });
    }
    {
        let ctrl = controller.clone();
        window.on_daemon_restart(move |id| {
            let _ = ctrl.dispatch(StudioAction::DaemonControl {
                daemon_id: id.to_string(),
                operation: "restart".into(),
            });
        });
    }
    {
        let ctrl = controller.clone();
        window.on_emulator_action(move |op| {
            let c = ctrl.clone();
            let op_s = op.to_string();
            std::thread::spawn(move || {
                let _ = c.dispatch(StudioAction::EmulatorAction { operation: op_s });
            });
        });
    }
    {
        let ctrl = controller.clone();
        window.on_approval_decide(move |id, decision| {
            let _ = ctrl.dispatch(StudioAction::ApprovalDecide {
                approval_id: id.to_string(),
                decision: decision.to_string(),
            });
        });
    }
    {
        let ctrl = controller.clone();
        let toast_ref = toasts.clone();
        window.on_apply_bridge_config(move |workspace, policy, redact, shim_url| {
            match ctrl.dispatch(StudioAction::BridgeUpdate {
                workspace_root: Some(workspace.to_string()),
                policy: Some(policy.to_string()),
                redact_secrets: Some(redact),
                shim_url: Some(shim_url.to_string()),
                avd_name: None,
                driver_mode: None,
            }) {
                Ok(_) => {
                    let _ = toast_ref.show(
                        "Bridge settings updated.",
                        ToastOptions::kind(Kind::Success).title("Bridge"),
                    );
                }
                Err(e) => {
                    let _ = toast_ref.show(e, ToastOptions::kind(Kind::Error).title("Bridge"));
                }
            }
        });
    }
    {
        let ctrl = controller.clone();
        window.on_toggle_theme(move || {
            let _ = ctrl.dispatch(StudioAction::InvokeCommand {
                command_id: "theme.toggle".into(),
            });
        });
    }
    {
        let weak = window.as_weak();
        window.on_open_command_palette(move || {
            if let Some(w) = weak.upgrade() {
                w.global::<ShellCommands>().set_palette_open(true);
            }
        });
    }

    // Live UI sync whenever ANY human action OR agent MCP/REST call mutates StudioController
    thread_local! {
        static ACTIVE_DOCK: std::cell::RefCell<Option<tools_frontend_slint::docking::DockController>> =
            const { std::cell::RefCell::new(None) };
    }
    ACTIVE_DOCK.with(|slot| *slot.borrow_mut() = Some(dock));

    let weak_sync = window.as_weak();
    let ctrl_sync = controller.clone();
    let last_panel = Arc::new(std::sync::Mutex::new(String::from("console")));
    controller.set_ui_notifier(Arc::new(move || {
        let weak = weak_sync.clone();
        let ctrl = ctrl_sync.clone();
        let lp = last_panel.clone();
        let _ = slint::invoke_from_event_loop(move || {
            if let Some(w) = weak.upgrade() {
                let snap = ctrl.snapshot();
                project_state_to_window(&w, &snap, &ctrl);
                let mut prev = lp.lock().unwrap();
                if *prev != snap.active_panel {
                    let target = snap.active_panel.clone();
                    ACTIVE_DOCK.with(|slot| {
                        if let Some(dock_ref) = slot.borrow().as_ref() {
                            let _ = dock_ref.activate(&target);
                        }
                    });
                    *prev = target;
                }
            }
        });
    }));

    // Initial UI projection
    project_state_to_window(&window, &controller.snapshot(), &controller);

    if let Some(path) = opts.screenshot.clone() {
        let weak = window.as_weak();
        slint::Timer::single_shot(Duration::from_millis(1200), move || {
            if let Some(w) = weak.upgrade() {
                match w.window().take_snapshot() {
                    Ok(snap) => match write_png(&path, snap.width(), snap.height(), snap.as_bytes())
                    {
                        Ok(()) => eprintln!("wrote screenshot: {path}"),
                        Err(e) => eprintln!("screenshot write error: {e}"),
                    },
                    Err(e) => eprintln!("take_snapshot failed: {e}"),
                }
            }
            let _ = slint::quit_event_loop();
        });
    }

    window.run()?;
    controller.clear_ui_notifier();
    ACTIVE_DOCK.with(|slot| *slot.borrow_mut() = None);
    drop(_settings);
    drop(toasts);
    drop(window);
    api_server.stop();
    Ok(())
}
