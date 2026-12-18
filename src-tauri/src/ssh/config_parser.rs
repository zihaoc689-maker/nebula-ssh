use std::fs;
use std::path::PathBuf;

use chrono::Utc;
use uuid::Uuid;

use crate::error::AppResult;
use crate::models::{AuthMethod, ParsedSshConfigHost, ProxyJumpHop, Session};

pub fn default_ssh_config_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".ssh").join("config"))
}

pub fn expand_tilde(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\")) {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    path.to_string()
}

pub fn parse_ssh_config_file(custom_path: Option<&str>) -> AppResult<Vec<ParsedSshConfigHost>> {
    let path = match custom_path {
        Some(p) if !p.trim().is_empty() => PathBuf::from(expand_tilde(p.trim())),
        _ => match default_ssh_config_path() {
            Some(p) => p,
            None => return Ok(Vec::new()),
        },
    };
    if !path.exists() {
        return Ok(Vec::new());
    }
    let content = fs::read_to_string(&path)?;
    Ok(parse_ssh_config_str(&content))
}

#[derive(Default, Clone)]
struct RawBlock {
    patterns: Vec<String>,
    host_name: Option<String>,
    port: Option<u16>,
    user: Option<String>,
    identity_file: Option<String>,
    proxy_jump: Option<String>,
}

pub fn parse_ssh_config_str(content: &str) -> Vec<ParsedSshConfigHost> {
    let mut blocks: Vec<RawBlock> = Vec::new();
    let mut current: Option<RawBlock> = None;

    for raw_line in content.lines() {
        let line = strip_comment(raw_line).trim();
        if line.is_empty() {
            continue;
        }
        let Some((key, value)) = split_directive(line) else {
            continue;
        };
        let key_lower = key.to_ascii_lowercase();
        let value = strip_quotes(value.trim());

        if key_lower == "host" {
            if let Some(block) = current.take() {
                blocks.push(block);
            }
            let patterns = value
                .split_whitespace()
                .map(|s| s.to_string())
                .collect::<Vec<_>>();
            current = Some(RawBlock {
                patterns,
                ..Default::default()
            });
            continue;
        }

        if let Some(block) = current.as_mut() {
            match key_lower.as_str() {
                "hostname" => block.host_name = Some(value.to_string()),
                "port" => {
                    if let Ok(p) = value.parse::<u16>() {
                        block.port = Some(p);
                    }
                }
                "user" => block.user = Some(value.to_string()),
                "identityfile" => {
                    if block.identity_file.is_none() {
                        block.identity_file = Some(expand_tilde(value));
                    }
                }
                "proxyjump" => block.proxy_jump = Some(value.to_string()),
                _ => {}
            }
        }
    }
    if let Some(block) = current {
        blocks.push(block);
    }

    let wildcard_defaults: Vec<&RawBlock> = blocks
        .iter()
        .filter(|b| b.patterns.iter().any(|p| p == "*"))
        .collect();

    let default_user = wildcard_defaults
        .iter()
        .find_map(|b| b.user.clone())
        .or_else(|| std::env::var("USER").ok())
        .or_else(|| std::env::var("USERNAME").ok())
        .unwrap_or_else(|| "root".to_string());
    let default_port = wildcard_defaults.iter().find_map(|b| b.port).unwrap_or(22);
    let default_identity = wildcard_defaults
        .iter()
        .find_map(|b| b.identity_file.clone());

    let mut parsed = Vec::new();
    for block in &blocks {
        for pat in &block.patterns {
            if pat.contains('*') || pat.contains('?') || pat.starts_with('!') {
                continue;
            }
            let host_name = block.host_name.clone().unwrap_or_else(|| pat.clone());
            parsed.push(ParsedSshConfigHost {
                alias: pat.clone(),
                host_name,
                port: block.port.unwrap_or(default_port),
                user: block.user.clone().unwrap_or_else(|| default_user.clone()),
                identity_file: block
                    .identity_file
                    .clone()
                    .or_else(|| default_identity.clone()),
                proxy_jump: block.proxy_jump.clone(),
            });
        }
    }
    parsed
}

pub fn hosts_to_sessions(
    hosts: &[ParsedSshConfigHost],
    all_parsed: &[ParsedSshConfigHost],
    group_id: Option<String>,
) -> Vec<Session> {
    let now = Utc::now().to_rfc3339();
    hosts
        .iter()
        .enumerate()
        .map(|(idx, h)| {
            let proxy_jumps = parse_proxy_jump_chain(h.proxy_jump.as_deref(), all_parsed);
            let auth_method = if h.identity_file.is_some() {
                AuthMethod::PublicKey
            } else {
                AuthMethod::Agent
            };
            Session {
                id: Uuid::new_v4().to_string(),
                name: h.alias.clone(),
                group_id: group_id.clone(),
                sort_order: idx as i32,
                host: h.host_name.clone(),
                port: h.port,
                username: h.user.clone(),
                auth_method,
                private_key_path: h.identity_file.clone(),
                has_password: false,
                has_passphrase: false,
                proxy_jumps,
                port_forwards: Vec::new(),
                reconnect_attempts: 3,
                reconnect_interval_ms: 2000,
                keepalive_interval_sec: 30,
                environment: None,
                notes: Some("Imported from ~/.ssh/config".to_string()),
                created_at: now.clone(),
                updated_at: now.clone(),
            }
        })
        .collect()
}

pub fn parse_proxy_jump_chain(
    raw: Option<&str>,
    known_hosts: &[ParsedSshConfigHost],
) -> Vec<ProxyJumpHop> {
    let Some(raw) = raw else {
        return Vec::new();
    };
    let raw = raw.trim();
    if raw.is_empty() || raw.eq_ignore_ascii_case("none") {
        return Vec::new();
    }
    raw.split(',')
        .filter_map(|part| {
            let token = part.trim();
            if token.is_empty() {
                return None;
            }
            // Match alias from ~/.ssh/config first
            if let Some(found) = known_hosts.iter().find(|h| h.alias == token) {
                return Some(ProxyJumpHop {
                    id: Uuid::new_v4().to_string(),
                    host: found.host_name.clone(),
                    port: found.port,
                    username: found.user.clone(),
                    auth_method: if found.identity_file.is_some() {
                        AuthMethod::PublicKey
                    } else {
                        AuthMethod::Agent
                    },
                    private_key_path: found.identity_file.clone(),
                    has_password: false,
                    has_passphrase: false,
                });
            }
            let (user, host, port) = parse_user_host_port(token)?;
            Some(ProxyJumpHop {
                id: Uuid::new_v4().to_string(),
                host,
                port,
                username: user,
                auth_method: AuthMethod::Agent,
                private_key_path: None,
                has_password: false,
                has_passphrase: false,
            })
        })
        .collect()
}

pub fn parse_user_host_port(input: &str) -> Option<(String, String, u16)> {
    let raw_trimmed = input.trim();
    let trimmed = if raw_trimmed.len() >= 6 && raw_trimmed[..6].eq_ignore_ascii_case("ssh://") {
        raw_trimmed[6..].trim()
    } else {
        raw_trimmed
    };
    if trimmed.is_empty() {
        return None;
    }
    let (user, host_port) = if let Some((u, rest)) = trimmed.split_once('@') {
        let u = u.trim();
        if u.is_empty() {
            return None;
        }
        (u.to_string(), rest.trim())
    } else {
        let default_u = std::env::var("USER")
            .or_else(|_| std::env::var("USERNAME"))
            .unwrap_or_else(|_| "root".to_string());
        (default_u, trimmed)
    };
    if host_port.is_empty() {
        return None;
    }
    // Support [ipv6]:port, [ipv6], bare IPv6 (multiple ':'), host:port, or host (#12)
    let (host, port) = if let Some(rest) = host_port.strip_prefix('[') {
        if let Some((h, after)) = rest.split_once(']') {
            let h = h.trim();
            let after = after.trim();
            if after.is_empty() {
                (h.to_string(), 22)
            } else if let Some(port_str) = after.strip_prefix(':') {
                let p = port_str.parse::<u16>().ok()?;
                if p == 0 {
                    return None;
                }
                (h.to_string(), p)
            } else {
                return None;
            }
        } else {
            return None;
        }
    } else if host_port.matches(':').count() > 1 {
        // Bare IPv6 address without brackets: preserve whole host and use default port 22
        (host_port.to_string(), 22)
    } else if let Some((h, p_str)) = host_port.rsplit_once(':') {
        let p = p_str.parse::<u16>().ok()?;
        if p == 0 {
            return None;
        }
        (h.trim().to_string(), p)
    } else {
        (host_port.to_string(), 22)
    };

    if host.is_empty() {
        return None;
    }
    Some((user, host, port))
}

fn strip_comment(line: &str) -> &str {
    let mut in_quotes = false;
    for (idx, ch) in line.char_indices() {
        match ch {
            '"' => in_quotes = !in_quotes,
            '#' if !in_quotes => return &line[..idx],
            _ => {}
        }
    }
    line
}

fn split_directive(line: &str) -> Option<(&str, &str)> {
    for (idx, ch) in line.char_indices() {
        if ch.is_whitespace() || ch == '=' {
            let key = &line[..idx];
            let rest = line[idx + ch.len_utf8()..].trim_start_matches(|c: char| c.is_whitespace() || c == '=');
            return Some((key, rest));
        }
    }
    None
}

fn strip_quotes(val: &str) -> &str {
    if val.len() >= 2 && val.starts_with('"') && val.ends_with('"') {
        &val[1..val.len() - 1]
    } else {
        val
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ssh_config_with_proxy_jump() {
        let cfg = r#"
Host *
    User ubuntu
    IdentityFile ~/.ssh/id_ed25519

Host bastion
    HostName 10.0.0.1
    Port 2222
    User ops

Host prod-api
    HostName 10.0.1.50
    ProxyJump bastion
"#;
        let hosts = parse_ssh_config_str(cfg);
        assert_eq!(hosts.len(), 2);
        assert_eq!(hosts[0].alias, "bastion");
        assert_eq!(hosts[0].port, 2222);
        assert_eq!(hosts[0].user, "ops");
        assert_eq!(hosts[1].alias, "prod-api");
        assert_eq!(hosts[1].proxy_jump.as_deref(), Some("bastion"));
        let sessions = hosts_to_sessions(&hosts, &hosts, None);
        assert_eq!(sessions[1].proxy_jumps.len(), 1);
        assert_eq!(sessions[1].proxy_jumps[0].host, "10.0.0.1");
        assert_eq!(sessions[1].proxy_jumps[0].port, 2222);
    }

    #[test]
    fn parses_quick_connect_targets() {
        assert_eq!(
            parse_user_host_port("alice@192.168.1.10:2222"),
            Some(("alice".into(), "192.168.1.10".into(), 2222))
        );
        assert_eq!(
            parse_user_host_port("root@example.com"),
            Some(("root".into(), "example.com".into(), 22))
        );
    }

    #[test]
    fn parse_user_host_port_handles_ipv6_and_omitted_user() {
        // R10 #12: Bracketed IPv6, bare IPv6, explicit port, and invalid port rejection
        assert_eq!(
            parse_user_host_port("alice@[2001:db8::1]"),
            Some(("alice".into(), "2001:db8::1".into(), 22))
        );
        assert_eq!(
            parse_user_host_port("alice@[2001:db8::1]:2222"),
            Some(("alice".into(), "2001:db8::1".into(), 2222))
        );
        assert_eq!(
            parse_user_host_port("alice@2001:db8::1"),
            Some(("alice".into(), "2001:db8::1".into(), 22))
        );
        let (_, host, port) = parse_user_host_port("2001:db8::1").unwrap();
        assert_eq!(host, "2001:db8::1");
        assert_eq!(port, 22);
        assert_eq!(parse_user_host_port("alice@[2001:db8::1]:invalid"), None);
        assert_eq!(parse_user_host_port("alice@example.com:0"), None);
    }
}
