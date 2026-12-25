use muse_hands_studio::api::StudioApiServer;
use muse_hands_studio::controller::StudioController;
use muse_hands_studio::shim_bridge::http_json;
use serde_json::{Value, json};
use std::time::Duration;

#[test]
fn studio_rest_and_mcp_control_plane_round_trip() {
    let repo_root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("desktop crate has repo parent")
        .to_string_lossy()
        .to_string();
    let ctrl = StudioController::new(repo_root.clone(), repo_root, 0);
    let server = StudioApiServer::start(
        ctrl.clone(),
        "127.0.0.1",
        0,
        Some("secret-token".into()),
        "headless",
    )
    .expect("start studio api server");
    let base = server.url();

    // 1. /api/health works without auth
    let health = http_json("GET", &format!("{base}/api/health"), None, None, 3_000).unwrap();
    assert_eq!(health.status, 200);
    let health_json: Value = serde_json::from_str(&health.body).unwrap();
    assert_eq!(health_json["ok"], true);
    assert_eq!(health_json["service"], "muse-hands-studio");

    // 2. /api/state requires Bearer auth
    let unauth = http_json("GET", &format!("{base}/api/state"), None, None, 3_000).unwrap();
    assert_eq!(unauth.status, 401);

    let state = http_json(
        "GET",
        &format!("{base}/api/state"),
        None,
        Some("secret-token"),
        3_000,
    )
    .unwrap();
    assert_eq!(state.status, 200);
    let state_json: Value = serde_json::from_str(&state.body).unwrap();
    assert_eq!(state_json["theme"], "dark");

    // 3. MCP initialize + tools/list + resources/read
    let init = http_json(
        "POST",
        &format!("{base}/mcp"),
        Some(&json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} })),
        Some("secret-token"),
        3_000,
    )
    .unwrap();
    assert_eq!(init.status, 200);
    let init_json: Value = serde_json::from_str(&init.body).unwrap();
    assert_eq!(init_json["result"]["serverInfo"]["name"], "muse-hands-studio");

    let tools = http_json(
        "POST",
        &format!("{base}/mcp"),
        Some(&json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} })),
        Some("secret-token"),
        3_000,
    )
    .unwrap();
    let tools_json: Value = serde_json::from_str(&tools.body).unwrap();
    assert_eq!(tools_json["result"]["tools"].as_array().unwrap().len(), 12);

    // 4. Drive UI via MCP studio_navigate + studio_bridge_config
    let nav = http_json(
        "POST",
        &format!("{base}/mcp"),
        Some(&json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "studio_navigate",
                "arguments": { "panel": "device", "theme": "light", "toast_message": "Agent switched to device" }
            }
        })),
        Some("secret-token"),
        3_000,
    )
    .unwrap();
    assert_eq!(nav.status, 200);
    let snap = ctrl.snapshot();
    assert_eq!(snap.active_panel, "device");
    assert_eq!(snap.theme, "light");

    let bridge_res = http_json(
        "POST",
        &format!("{base}/mcp"),
        Some(&json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "studio_bridge_config",
                "arguments": { "policy": "workspace-write", "redact_secrets": false }
            }
        })),
        Some("secret-token"),
        3_000,
    )
    .unwrap();
    assert_eq!(bridge_res.status, 200);
    assert_eq!(ctrl.snapshot().bridge.policy, "workspace-write");
    assert_eq!(ctrl.snapshot().bridge.redact_secrets, false);

    // 5. MCP resource read (T3 Code ACP config)
    let res_read = http_json(
        "POST",
        &format!("{base}/mcp"),
        Some(&json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "resources/read",
            "params": { "uri": "studio://config/t3code-acp" }
        })),
        Some("secret-token"),
        3_000,
    )
    .unwrap();
    assert_eq!(res_read.status, 200);
    assert!(res_read.body.contains("MUSE_SHIM_URL"));

    // 6. Blocking /api/permission broker resolved live via MCP studio_approval_decide
    let base_for_req = base.clone();
    let broker_thread = std::thread::spawn(move || {
        http_json(
            "POST",
            &format!("{base_for_req}/api/permission"),
            Some(&json!({
                "call": { "id": "c1", "tool": "fs_edit", "args": { "path": "src/app.ts" } },
                "summary": "Edit src/app.ts (+2/-1)",
                "unifiedDiff": "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n"
            })),
            Some("secret-token"),
            5_000,
        )
        .unwrap()
    });

    // Wait briefly for pending approval to appear in StudioState
    let mut approval_id = None;
    for _ in 0..40 {
        if let Some(found) = ctrl.snapshot().approvals.iter().find(|a| a.status == "pending") {
            approval_id = Some(found.id.clone());
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    let approval_id = approval_id.expect("approval should appear in StudioState");
    assert_eq!(ctrl.snapshot().active_panel, "approvals");

    let decide = http_json(
        "POST",
        &format!("{base}/mcp"),
        Some(&json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "studio_approval_decide",
                "arguments": { "approval_id": approval_id, "decision": "allow_once" }
            }
        })),
        Some("secret-token"),
        3_000,
    )
    .unwrap();
    assert_eq!(decide.status, 200);

    let broker_resp = broker_thread.join().unwrap();
    assert_eq!(broker_resp.status, 200);
    let broker_json: Value = serde_json::from_str(&broker_resp.body).unwrap();
    assert_eq!(broker_json["decision"], "allow_once");

    server.stop();
}
