use std::time::Duration;

use crate::http::{
    connect_tcp, percent_encode, read_http_response, write_http_request, HttpEndpoint, HttpResponse,
};

const AGENT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const AGENT_READ_TIMEOUT: Duration = Duration::from_secs(240);
const AGENT_WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const SESSION_LIFECYCLE_READ_TIMEOUT: Duration = Duration::from_secs(10);
const LOCAL_TUI_SCOPE_ID: &str = "local-tui";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentContextUsage {
    Unavailable,
    Authoritative {
        model: Option<String>,
        used_tokens: u64,
        total_capacity: u64,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentReply {
    pub text: String,
    pub submission_id: Option<String>,
    pub stream_offset: Option<String>,
    pub stream_url: Option<String>,
    pub session_id: Option<String>,
    pub session_title: Option<String>,
    pub command_name: Option<String>,
    pub session_created: Option<bool>,
    pub context_usage: Option<AgentContextUsage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentPromptOrigin {
    User,
    StartupPreflight,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionSummary {
    pub id: String,
    pub origin: String,
    pub title: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionLifecycleReply {
    pub id: String,
    pub title: Option<String>,
    pub created: bool,
    pub stream_url: String,
    pub stream_offset: String,
}

pub fn create_chat_session(base_url: &str) -> Result<SessionLifecycleReply, String> {
    send_session_lifecycle_request(base_url, "/api/chat/sessions")
}

pub fn resume_chat_session(
    base_url: &str,
    session_id: &str,
) -> Result<SessionLifecycleReply, String> {
    let session_id = session_id.trim();
    if session_id.is_empty() {
        return Err("Session id is required for resume.".to_string());
    }
    send_session_lifecycle_request(
        base_url,
        &format!("/api/chat/sessions/{}/resume", percent_encode(session_id)),
    )
}

pub fn send_agent_prompt(base_url: &str, session_id: &str, prompt: &str) -> Result<String, String> {
    send_agent_prompt_reply(base_url, session_id, prompt, AgentPromptOrigin::User)
        .map(|reply| reply.text)
}

pub fn send_agent_prompt_reply(
    base_url: &str,
    session_id: &str,
    prompt: &str,
    origin: AgentPromptOrigin,
) -> Result<AgentReply, String> {
    let endpoint = HttpEndpoint::parse(base_url)?;
    let path = "/api/chat/events";
    let mut body = serde_json::json!({
        "connector": "tui",
        "text": prompt,
        "actorId": LOCAL_TUI_SCOPE_ID,
        "actorDisplayName": "Local TUI",
        "conversationId": LOCAL_TUI_SCOPE_ID,
        "threadId": LOCAL_TUI_SCOPE_ID,
    });
    if !session_id.trim().is_empty() {
        body["session"] = serde_json::Value::String(session_id.to_string());
    }
    if origin == AgentPromptOrigin::StartupPreflight {
        body["workflow"] = serde_json::Value::String("tui.startup-preflight".to_string());
    }
    let body = body.to_string();

    let mut stream = connect_tcp(
        &endpoint,
        AGENT_CONNECT_TIMEOUT,
        AGENT_READ_TIMEOUT,
        AGENT_WRITE_TIMEOUT,
    )?;

    let request = format!(
        "POST {path} HTTP/1.1\r\n\
Host: {host}:{port}\r\n\
Content-Type: application/json\r\n\
Content-Length: {length}\r\n\
Connection: close\r\n\
\r\n\
{body}",
        host = endpoint.host,
        port = endpoint.port,
        length = body.len(),
    );

    write_http_request(&mut stream, &request, "prompt")?;

    parse_agent_response(read_http_response(&mut stream, "Gateway")?)
}

pub fn list_chat_sessions(base_url: &str, limit: usize) -> Result<Vec<SessionSummary>, String> {
    let endpoint = HttpEndpoint::parse(base_url)?;
    let limit = limit.clamp(1, 50);
    let path = format!(
        "/api/chat/sessions?connector=tui&actorId={scope}&conversationId={scope}&threadId={scope}&limit={limit}",
        scope = LOCAL_TUI_SCOPE_ID,
    );

    let mut stream = connect_tcp(
        &endpoint,
        AGENT_CONNECT_TIMEOUT,
        Duration::from_secs(10),
        AGENT_WRITE_TIMEOUT,
    )?;

    let request = format!(
        "GET {path} HTTP/1.1\r\n\
Host: {host}:{port}\r\n\
Accept: application/json\r\n\
Connection: close\r\n\
\r\n",
        host = endpoint.host,
        port = endpoint.port,
    );

    write_http_request(&mut stream, &request, "session list")?;

    parse_session_list_response(read_http_response(&mut stream, "Gateway")?)
}

fn send_session_lifecycle_request(
    base_url: &str,
    path: &str,
) -> Result<SessionLifecycleReply, String> {
    let endpoint = HttpEndpoint::parse(base_url)?;
    let body = local_tui_identity_body();
    let mut stream = connect_tcp(
        &endpoint,
        AGENT_CONNECT_TIMEOUT,
        SESSION_LIFECYCLE_READ_TIMEOUT,
        AGENT_WRITE_TIMEOUT,
    )?;
    let request = format!(
        "POST {path} HTTP/1.1\r\n\
Host: {host}:{port}\r\n\
Content-Type: application/json\r\n\
Content-Length: {length}\r\n\
Connection: close\r\n\
\r\n\
{body}",
        host = endpoint.host,
        port = endpoint.port,
        length = body.len(),
    );
    write_http_request(&mut stream, &request, "session lifecycle")?;

    parse_session_lifecycle_response(read_http_response(&mut stream, "Gateway")?)
}

fn local_tui_identity_body() -> String {
    serde_json::json!({
        "connector": "tui",
        "actorId": LOCAL_TUI_SCOPE_ID,
        "conversationId": LOCAL_TUI_SCOPE_ID,
        "threadId": LOCAL_TUI_SCOPE_ID,
    })
    .to_string()
}

fn parse_session_lifecycle_response(
    response: HttpResponse,
) -> Result<SessionLifecycleReply, String> {
    let body = String::from_utf8(response.body)
        .map_err(|error| format!("Gateway returned a non-UTF-8 session lifecycle body: {error}"))?;
    if !(200..300).contains(&response.status) {
        return Err(format!(
            "Gateway returned HTTP {} for session lifecycle: {}",
            response.status,
            body.trim().chars().take(500).collect::<String>()
        ));
    }

    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|error| format!("Gateway returned invalid JSON for session lifecycle: {error}"))?;
    let session = json.get("session").and_then(serde_json::Value::as_object);
    let id = session
        .and_then(|session| session.get("id"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let surface = session
        .and_then(|session| session.get("surface"))
        .and_then(serde_json::Value::as_str);
    let created = session
        .and_then(|session| session.get("created"))
        .and_then(serde_json::Value::as_bool);
    let (Some(id), Some(created)) = (id, created) else {
        return Err(format!(
            "Gateway session lifecycle response did not contain session metadata: {}",
            body.trim().chars().take(500).collect::<String>()
        ));
    };
    if surface != Some("tui") {
        return Err(format!(
            "Gateway session lifecycle response did not contain TUI session metadata: {}",
            body.trim().chars().take(500).collect::<String>()
        ));
    }

    let title = session
        .and_then(|session| session.get("title"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .map(str::to_string);
    let stream_metadata = json.get("stream").and_then(serde_json::Value::as_object);
    let stream_url = stream_metadata
        .and_then(|stream| stream.get("url"))
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|url| url.starts_with('/'))
        .ok_or_else(|| {
            "Gateway session lifecycle response did not contain a Flue stream URL.".to_string()
        })?;
    let stream_offset = stream_metadata
        .and_then(|stream| stream.get("nextOffset"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("-1");
    Ok(SessionLifecycleReply {
        id: id.to_string(),
        title,
        created,
        stream_url: stream_url.to_string(),
        stream_offset: stream_offset.to_string(),
    })
}

fn parse_agent_response(response: HttpResponse) -> Result<AgentReply, String> {
    let body = String::from_utf8(response.body)
        .map_err(|error| format!("Gateway returned a non-UTF-8 response body: {error}"))?;

    if !(200..300).contains(&response.status) {
        return Err(format!(
            "Gateway returned HTTP {}: {}",
            response.status,
            body.trim().chars().take(500).collect::<String>()
        ));
    }

    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|error| format!("Gateway returned invalid JSON: {error}"))?;
    extract_agent_reply(&json).ok_or_else(|| {
        format!(
            "Gateway response did not contain assistant text: {}",
            body.trim().chars().take(500).collect::<String>()
        )
    })
}

fn extract_agent_reply(value: &serde_json::Value) -> Option<AgentReply> {
    let text = value
        .get("text")
        .and_then(|text| text.as_str())
        .or_else(|| value.get("result")?.get("text")?.as_str())
        .or_else(|| value.get("result")?.as_str())
        .map(str::to_string)?;

    let session_id = value
        .get("session")
        .and_then(|session| session.get("id"))
        .and_then(|id| id.as_str())
        .map(str::to_string);
    let submission = value
        .get("submission")
        .and_then(serde_json::Value::as_object);
    let submission_id = value
        .get("submissionId")
        .and_then(serde_json::Value::as_str)
        .or_else(|| {
            submission
                .and_then(|submission| submission.get("id"))
                .and_then(serde_json::Value::as_str)
        })
        .map(str::to_string);
    let stream = value.get("stream").and_then(serde_json::Value::as_object);
    let stream_offset = stream
        .and_then(|stream| stream.get("nextOffset"))
        .or_else(|| value.get("offset"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let stream_url = stream
        .and_then(|stream| stream.get("url"))
        .or_else(|| value.get("streamUrl"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let session_title = value
        .get("session")
        .and_then(|session| session.get("title"))
        .and_then(|title| title.as_str())
        .map(str::to_string);

    let command_name = value
        .get("result")
        .and_then(|result| result.get("command"))
        .and_then(|command| command.get("name"))
        .and_then(|name| name.as_str())
        .map(str::to_string);
    let session_created = value
        .get("session")
        .and_then(|session| session.get("created"))
        .and_then(|created| created.as_bool());
    let context_usage = extract_context_usage(value);

    Some(AgentReply {
        text,
        submission_id,
        stream_offset,
        stream_url,
        session_id,
        session_title,
        command_name,
        session_created,
        context_usage,
    })
}

fn extract_context_usage(value: &serde_json::Value) -> Option<AgentContextUsage> {
    let context_usage = value.get("contextUsage")?;
    match context_usage
        .get("available")
        .and_then(serde_json::Value::as_bool)
    {
        Some(false) => Some(AgentContextUsage::Unavailable),
        Some(true) => {
            let used_tokens = context_usage
                .get("usedTokens")
                .and_then(serde_json::Value::as_u64)?;
            let total_capacity = context_usage
                .get("capacityTokens")
                .and_then(serde_json::Value::as_u64)?;
            if total_capacity == 0 {
                Some(AgentContextUsage::Unavailable)
            } else {
                let model = context_usage
                    .get("modelSpecifier")
                    .and_then(serde_json::Value::as_str)
                    .filter(|name| {
                        !name.is_empty()
                            && name.len() <= 128
                            && name
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"-/_.:".contains(&b))
                    })
                    .map(str::to_owned);
                Some(AgentContextUsage::Authoritative {
                    model,
                    used_tokens: used_tokens.min(total_capacity),
                    total_capacity,
                })
            }
        }
        None => None,
    }
}

fn parse_session_list_response(response: HttpResponse) -> Result<Vec<SessionSummary>, String> {
    let body = String::from_utf8(response.body)
        .map_err(|error| format!("Gateway returned a non-UTF-8 session list body: {error}"))?;

    if !(200..300).contains(&response.status) {
        return Err(format!(
            "Gateway returned HTTP {} for session list: {}",
            response.status,
            body.trim().chars().take(500).collect::<String>()
        ));
    }

    let json: serde_json::Value = serde_json::from_str(&body)
        .map_err(|error| format!("Gateway returned invalid session list JSON: {error}"))?;
    let sessions = json
        .get("sessions")
        .and_then(|sessions| sessions.as_array())
        .ok_or_else(|| {
            format!(
                "Gateway session list did not contain sessions: {}",
                body.trim().chars().take(500).collect::<String>()
            )
        })?;

    Ok(sessions
        .iter()
        .filter_map(extract_session_summary)
        .collect())
}

fn extract_session_summary(value: &serde_json::Value) -> Option<SessionSummary> {
    let id = value
        .get("sessionId")
        .or_else(|| value.get("session_id"))
        .and_then(|id| id.as_str())?
        .to_string();
    let origin = value
        .get("origin")
        .and_then(|origin| origin.as_str())
        .unwrap_or("unknown")
        .to_string();
    let title = value
        .get("displayName")
        .or_else(|| value.get("display_name"))
        .or_else(|| value.get("title"))
        .and_then(|title| title.as_str())
        .map(str::to_string);
    let updated_at = value
        .get("updatedAt")
        .or_else(|| value.get("updated_at"))
        .and_then(|updated_at| updated_at.as_str())
        .unwrap_or("")
        .to_string();

    Some(SessionSummary {
        id,
        origin,
        title,
        updated_at,
    })
}
