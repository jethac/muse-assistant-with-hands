use crate::state::BridgeConfig;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};

pub struct ProcessSupervisor {
    children: Mutex<HashMap<String, Child>>,
}

impl ProcessSupervisor {
    pub fn new() -> Self {
        Self {
            children: Mutex::new(HashMap::new()),
        }
    }

    pub fn is_running(&self, id: &str) -> Option<u32> {
        let mut map = self.children.lock().unwrap();
        if let Some(child) = map.get_mut(id) {
            match child.try_wait() {
                Ok(None) => return Some(child.id()),
                _ => {
                    map.remove(id);
                }
            }
        }
        None
    }

    pub fn stop(&self, id: &str) -> Result<bool, String> {
        let mut map = self.children.lock().unwrap();
        if let Some(mut child) = map.remove(id) {
            let _ = child.kill();
            let _ = child.wait();
            Ok(true)
        } else {
            Ok(false)
        }
    }

    pub fn stop_all(&self) {
        let mut map = self.children.lock().unwrap();
        for (_, mut child) in map.drain() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    pub fn start_daemon(
        &self,
        id: &str,
        cfg: &BridgeConfig,
        on_log: Arc<dyn Fn(String, String) + Send + Sync>,
    ) -> Result<u32, String> {
        let _ = self.stop(id);

        let repo = PathBuf::from(&cfg.repo_root);
        let (script_rel, args): (&str, Vec<String>) = match id {
            "app-shim" => (
                "packages/app-shim/dist/cli.js",
                vec![
                    "serve".into(),
                    "--driver".into(),
                    cfg.driver_mode.clone(),
                    "--port".into(),
                    "7420".into(),
                ],
            ),
            "hands-mcp" => (
                "packages/hands-mcp/dist/cli.js",
                vec![
                    "--port".into(),
                    cfg.mcp_port.to_string(),
                    "--workspace".into(),
                    cfg.workspace_root.clone(),
                    "--policy".into(),
                    cfg.policy.clone(),
                    "--permission-url".into(),
                    format!("http://127.0.0.1:{}/api/permission", cfg.api_port),
                ],
            ),
            "openai-proxy" => (
                "packages/openai-proxy/dist/cli.js",
                vec![
                    "--port".into(),
                    cfg.proxy_port.to_string(),
                    "--shim-url".into(),
                    cfg.shim_url.clone(),
                ],
            ),
            other => return Err(format!("Unknown daemon id: {other}")),
        };

        let script_path = repo.join(script_rel);
        if !script_path.exists() {
            return Err(format!(
                "Daemon entrypoint not built yet: {} (run `npm run build` in {})",
                script_path.display(),
                repo.display()
            ));
        }

        let mut cmd = Command::new("node");
        cmd.arg(&script_path)
            .args(&args)
            .current_dir(&repo)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        if !cfg.redact_secrets {
            cmd.env("MUSE_REDACT_SECRETS", "0");
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed spawning {id}: {e}"))?;
        let pid = child.id();

        if let Some(stdout) = child.stdout.take() {
            let log_cb = on_log.clone();
            let source = id.to_string();
            std::thread::spawn(move || {
                let reader = BufReader::new(stdout);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim().to_string();
                    if !trimmed.is_empty() {
                        log_cb(source.clone(), trimmed);
                    }
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let log_cb = on_log;
            let source = id.to_string();
            std::thread::spawn(move || {
                let reader = BufReader::new(stderr);
                for line in reader.lines().map_while(Result::ok) {
                    let trimmed = line.trim().to_string();
                    if !trimmed.is_empty() {
                        log_cb(source.clone(), trimmed);
                    }
                }
            });
        }

        self.children.lock().unwrap().insert(id.to_string(), child);
        Ok(pid)
    }

    pub fn run_one_shot_node(
        repo_root: &str,
        script_rel: &str,
        args: &[String],
    ) -> Result<String, String> {
        let repo = PathBuf::from(repo_root);
        let script = repo.join(script_rel);
        let output = Command::new("node")
            .arg(&script)
            .args(args)
            .current_dir(&repo)
            .output()
            .map_err(|e| format!("Failed executing {}: {e}", script.display()))?;
        let stdout = String::from_utf8_lossy(&output.stdout).to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).to_string();
        if output.status.success() {
            Ok(if stdout.trim().is_empty() {
                stderr
            } else {
                stdout
            })
        } else {
            Err(format!(
                "Command exited {}: {}",
                output.status,
                if stderr.trim().is_empty() {
                    stdout.trim()
                } else {
                    stderr.trim()
                }
            ))
        }
    }
}

impl Drop for ProcessSupervisor {
    fn drop(&mut self) {
        self.stop_all();
    }
}
