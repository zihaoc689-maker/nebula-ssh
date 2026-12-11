use std::time::Duration;

use base64::Engine;
use chrono::Utc;
use russh::ChannelMsg;

use crate::error::{AppError, AppResult};
use crate::models::{DiskMountInfo, ProcessInfo, ServerMetrics};
use crate::ssh::client::SharedSshHandle;

const METRICS_CMD: &str = concat!(
    "sh -c '",
    "echo \"HOST:$(hostname 2>/dev/null || uname -n)\"; ",
    "echo \"OS:$(uname -sr 2>/dev/null)\"; ",
    "if [ -r /proc/uptime ]; then echo \"UP:$(cut -d. -f1 /proc/uptime)\"; else echo \"UP:0\"; fi; ",
    "if [ -r /proc/loadavg ]; then echo \"LOAD:$(awk \"{print \\$1,\\$2,\\$3}\" /proc/loadavg)\"; else echo \"LOAD:0 0 0\"; fi; ",
    "if [ -r /proc/stat ]; then ",
    "C1=$(head -n1 /proc/stat); sleep 0.2; C2=$(head -n1 /proc/stat); ",
    "echo \"CPU1:$C1\"; echo \"CPU2:$C2\"; ",
    "fi; ",
    "if [ -r /proc/meminfo ]; then ",
    "awk \"/^MemTotal:|^MemAvailable:|^MemFree:|^Buffers:|^Cached:|^SwapTotal:|^SwapFree:/ {print \\\"MEM:\\\"\\$1\\\" \\\"\\$2}\" /proc/meminfo; ",
    "fi; ",
    "DF=$(df -P -k / 2>/dev/null | tail -n1 | awk \"{print \\$2,\\$3,\\$5}\"); echo \"DISK:$DF\"; ",
    "df -P -k 2>/dev/null | awk \"NR>1 && \\$1 !~ /^(tmpfs|devtmpfs|udev|overlay|squashfs|none|proc|sysfs|cgroup|efivarfs)$/ && \\$2+0 > 0 {print \\\"MNT:\\\"\\$6\\\"|\\\"\\$2\\\"|\\\"\\$3\\\"|\\\"\\$5}\" | head -n 10; ",
    "if [ -r /proc/net/dev ]; then ",
    "awk -F\"[: ]+\" \"NR>2 && \\$2!=\\\"lo\\\" && \\$2!=\\\"\\\" {rx+=\\$3; tx+=\\$11} END {printf \\\"NET:%.0f %.0f\\n\\\", rx, tx}\" /proc/net/dev; ",
    "fi; ",
    "(ps -eo pid=,user=,%cpu=,%mem=,comm= --sort=-%cpu 2>/dev/null || ps -eo pid=,user=,%cpu=,%mem=,comm= 2>/dev/null) | head -n 5 | awk \"{print \\\"PROC:\\\"\\$1\\\"|\\\"\\$2\\\"|\\\"\\$3\\\"|\\\"\\$4\\\"|\\\"\\$5}\"",
    "'"
);

pub async fn fetch_server_metrics(handle: SharedSshHandle) -> AppResult<ServerMetrics> {
    let mut channel = {
        let guard = handle.read().await;
        guard
            .channel_open_session()
            .await
            .map_err(|e| AppError::Ssh(format!("Monitor channel failed: {}", e)))?
    };

    channel
        .exec(true, METRICS_CMD.as_bytes())
        .await
        .map_err(|e| AppError::Ssh(format!("Monitor exec failed: {}", e)))?;

    let mut out = Vec::new();
    let collect = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => out.extend_from_slice(&data),
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
    };

    tokio::time::timeout(Duration::from_secs(6), collect)
        .await
        .map_err(|_| AppError::Ssh("Server metrics timed out".into()))?;

    let text = String::from_utf8_lossy(&out);
    Ok(parse_metrics_output(&text))
}

async fn exec_short_ssh_cmd(handle: SharedSshHandle, cmd: &str) -> AppResult<String> {
    let mut channel = {
        let guard = handle.read().await;
        guard
            .channel_open_session()
            .await
            .map_err(|e| AppError::Ssh(format!("SSH exec channel failed: {}", e)))?
    };
    channel
        .exec(true, cmd.as_bytes())
        .await
        .map_err(|e| AppError::Ssh(format!("SSH exec failed: {}", e)))?;

    let mut out = Vec::new();
    let mut err_buf = Vec::new();
    let mut exit_code: Option<u32> = None;

    let collect = async {
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } => out.extend_from_slice(&data),
                ChannelMsg::ExtendedData { data, .. } => err_buf.extend_from_slice(&data),
                ChannelMsg::ExitStatus { exit_status } => exit_code = Some(exit_status),
                ChannelMsg::Eof | ChannelMsg::Close => break,
                _ => {}
            }
        }
    };

    tokio::time::timeout(Duration::from_secs(8), collect)
        .await
        .map_err(|_| AppError::Ssh("Remote command timed out".into()))?;

    if let Some(code) = exit_code {
        if code != 0 {
            let err_text = String::from_utf8_lossy(&err_buf).trim().to_string();
            return Err(AppError::Ssh(if err_text.is_empty() {
                format!("Remote command exited with status {}", code)
            } else {
                err_text
            }));
        }
    }
    Ok(String::from_utf8_lossy(&out).to_string())
}

pub async fn kill_remote_process(
    handle: SharedSshHandle,
    pid: u32,
    signal: &str,
) -> AppResult<()> {
    if pid <= 1 {
        return Err(AppError::InvalidInput("Refusing to signal PID <= 1".into()));
    }
    let sig = match signal.to_uppercase().as_str() {
        "KILL" | "9" => "KILL",
        "HUP" | "1" => "HUP",
        "INT" | "2" => "INT",
        _ => "TERM",
    };
    let cmd = format!("kill -{} {}", sig, pid);
    exec_short_ssh_cmd(handle, &cmd).await?;
    Ok(())
}

pub async fn deploy_public_key_on_host(
    handle: SharedSshHandle,
    public_key: &str,
) -> AppResult<String> {
    let trimmed = public_key.trim();
    if trimmed.is_empty() || trimmed.contains('\n') || trimmed.contains('\r') {
        return Err(AppError::InvalidInput("Invalid single-line SSH public key".into()));
    }
    let b64 = base64::engine::general_purpose::STANDARD.encode(trimmed.as_bytes());
    let cmd = format!(
        "sh -c 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && KEY=$(printf \"%s\" \"{}\" | base64 -d) && if grep -Fqx \"$KEY\" ~/.ssh/authorized_keys 2>/dev/null; then echo EXISTS; else printf \"%s\\n\" \"$KEY\" >> ~/.ssh/authorized_keys && echo ADDED; fi'",
        b64
    );
    let out = exec_short_ssh_cmd(handle, &cmd).await?;
    Ok(out.trim().to_string())
}

fn parse_cpu_line(line: &str) -> Option<(u64, u64)> {
    let nums: Vec<u64> = line
        .split_whitespace()
        .skip(1)
        .filter_map(|s| s.parse::<u64>().ok())
        .collect();
    if nums.len() < 4 {
        return None;
    }
    let idle = nums[3] + nums.get(4).copied().unwrap_or(0);
    let total: u64 = nums.iter().sum();
    Some((idle, total))
}

pub fn parse_metrics_output(output: &str) -> ServerMetrics {
    let mut hostname = String::new();
    let mut os_info = String::new();
    let mut uptime_secs = 0u64;
    let mut load = [0f32; 3];
    let mut cpu1: Option<(u64, u64)> = None;
    let mut cpu2: Option<(u64, u64)> = None;
    let mut mem_total_kb = 0f64;
    let mut mem_avail_kb: Option<f64> = None;
    let mut mem_free_kb = 0f64;
    let mut mem_buffers_kb = 0f64;
    let mut mem_cached_kb = 0f64;
    let mut swap_total_kb = 0f64;
    let mut swap_free_kb = 0f64;
    let mut disk_total_kb = 0f64;
    let mut disk_used_kb = 0f64;
    let mut disk_percent = 0f32;
    let mut net_rx = 0u64;
    let mut net_tx = 0u64;
    let mut disks: Vec<DiskMountInfo> = Vec::new();
    let mut top_processes: Vec<ProcessInfo> = Vec::new();

    for raw_line in output.lines() {
        let line = raw_line.trim();
        if let Some(rest) = line.strip_prefix("HOST:") {
            hostname = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("OS:") {
            os_info = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("UP:") {
            uptime_secs = rest.trim().parse::<u64>().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("LOAD:") {
            let parts: Vec<f32> = rest
                .split_whitespace()
                .filter_map(|s| s.parse::<f32>().ok())
                .collect();
            for i in 0..parts.len().min(3) {
                load[i] = parts[i];
            }
        } else if let Some(rest) = line.strip_prefix("CPU1:") {
            cpu1 = parse_cpu_line(rest);
        } else if let Some(rest) = line.strip_prefix("CPU2:") {
            cpu2 = parse_cpu_line(rest);
        } else if let Some(rest) = line.strip_prefix("MEM:") {
            let mut it = rest.split_whitespace();
            if let (Some(k), Some(v)) = (it.next(), it.next()) {
                let val = v.parse::<f64>().unwrap_or(0.0);
                match k {
                    "MemTotal:" => mem_total_kb = val,
                    "MemAvailable:" => mem_avail_kb = Some(val),
                    "MemFree:" => mem_free_kb = val,
                    "Buffers:" => mem_buffers_kb = val,
                    "Cached:" => mem_cached_kb = val,
                    "SwapTotal:" => swap_total_kb = val,
                    "SwapFree:" => swap_free_kb = val,
                    _ => {}
                }
            }
        } else if let Some(rest) = line.strip_prefix("DISK:") {
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if parts.len() >= 2 {
                disk_total_kb = parts[0].parse::<f64>().unwrap_or(0.0);
                disk_used_kb = parts[1].parse::<f64>().unwrap_or(0.0);
                if let Some(pct_str) = parts.get(2) {
                    disk_percent = pct_str
                        .trim_end_matches('%')
                        .parse::<f32>()
                        .unwrap_or(if disk_total_kb > 0.0 {
                            (disk_used_kb / disk_total_kb * 100.0) as f32
                        } else {
                            0.0
                        });
                }
            }
        } else if let Some(rest) = line.strip_prefix("NET:") {
            let parts: Vec<u64> = rest
                .split_whitespace()
                .filter_map(|s| s.parse::<u64>().ok())
                .collect();
            if parts.len() >= 2 {
                net_rx = parts[0];
                net_tx = parts[1];
            }
        } else if let Some(rest) = line.strip_prefix("MNT:") {
            let parts: Vec<&str> = rest.split('|').collect();
            if parts.len() >= 4 {
                let mount = parts[0].trim().to_string();
                let total_kb = parts[1].trim().parse::<f64>().unwrap_or(0.0);
                let used_kb = parts[2].trim().parse::<f64>().unwrap_or(0.0);
                let pct = parts[3]
                    .trim()
                    .trim_end_matches('%')
                    .parse::<f32>()
                    .unwrap_or(if total_kb > 0.0 {
                        (used_kb / total_kb * 100.0) as f32
                    } else {
                        0.0
                    });
                if !mount.is_empty() && !disks.iter().any(|d| d.mount == mount) {
                    disks.push(DiskMountInfo {
                        mount,
                        used_gb: (used_kb / 1_048_576.0 * 100.0).round() / 100.0,
                        total_gb: (total_kb / 1_048_576.0 * 100.0).round() / 100.0,
                        percent: pct,
                    });
                }
            }
        } else if let Some(rest) = line.strip_prefix("PROC:") {
            let parts: Vec<&str> = rest.split('|').collect();
            if parts.len() >= 5 {
                if let Ok(pid) = parts[0].trim().parse::<u32>() {
                    top_processes.push(ProcessInfo {
                        pid,
                        user: parts[1].trim().to_string(),
                        cpu_percent: parts[2].trim().parse::<f32>().unwrap_or(0.0),
                        mem_percent: parts[3].trim().parse::<f32>().unwrap_or(0.0),
                        command: parts[4].trim().to_string(),
                    });
                }
            }
        }
    }

    let cpu_percent = match (cpu1, cpu2) {
        (Some((i1, t1)), Some((i2, t2))) if t2 > t1 => {
            let dt = (t2 - t1) as f64;
            let di = i2.saturating_sub(i1) as f64;
            (((dt - di) / dt) * 100.0).clamp(0.0, 100.0) as f32
        }
        _ => 0.0,
    };

    let avail_kb = mem_avail_kb.unwrap_or(mem_free_kb + mem_buffers_kb + mem_cached_kb);
    let mem_used_kb = (mem_total_kb - avail_kb).max(0.0);
    let swap_used_kb = (swap_total_kb - swap_free_kb).max(0.0);

    ServerMetrics {
        hostname,
        os_info,
        uptime_secs,
        cpu_percent: (cpu_percent * 10.0).round() / 10.0,
        mem_used_mb: (mem_used_kb / 1024.0 * 10.0).round() / 10.0,
        mem_total_mb: (mem_total_kb / 1024.0 * 10.0).round() / 10.0,
        swap_used_mb: (swap_used_kb / 1024.0 * 10.0).round() / 10.0,
        swap_total_mb: (swap_total_kb / 1024.0 * 10.0).round() / 10.0,
        disk_used_gb: (disk_used_kb / 1_048_576.0 * 100.0).round() / 100.0,
        disk_total_gb: (disk_total_kb / 1_048_576.0 * 100.0).round() / 100.0,
        disk_percent,
        load_1: load[0],
        load_5: load[1],
        load_15: load[2],
        net_rx_bytes: net_rx,
        net_tx_bytes: net_tx,
        sampled_at_ms: Utc::now().timestamp_millis(),
        disks,
        top_processes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_linux_metrics_snapshot() {
        let sample = "\
HOST:prod-web-01
OS:Linux 6.1.0-18-amd64
UP:86420
LOAD:0.42 0.35 0.28
CPU1:cpu  1000 0 200 8800 0 0 0 0
CPU2:cpu  1060 0 220 8920 0 0 0 0
MEM:MemTotal: 8192000
MEM:MemAvailable: 4096000
MEM:SwapTotal: 2048000
MEM:SwapFree: 1536000
DISK:104857600 41943040 40%
NET:12345678 87654321
";
        let m = parse_metrics_output(sample);
        assert_eq!(m.hostname, "prod-web-01");
        assert_eq!(m.uptime_secs, 86420);
        assert!((m.cpu_percent - 40.0).abs() < 0.2);
        assert!((m.mem_total_mb - 8000.0).abs() < 0.5);
        assert!((m.mem_used_mb - 4000.0).abs() < 0.5);
        assert_eq!(m.disk_percent, 40.0);
        assert_eq!(m.net_rx_bytes, 12345678);
    }
}
