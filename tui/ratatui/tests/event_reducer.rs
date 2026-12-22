use sim_one_ratatui_tui::history::{
    TranscriptActivity, TranscriptActivityKind, TranscriptActivityStatus,
    TranscriptAssistantMessage, TranscriptExchange, TranscriptPrompt, TranscriptPromptVisibility,
};
use sim_one_ratatui_tui::transcript::{
    TranscriptDocument, TranscriptLineKind, format_event_duration,
};

mod support;
use support::chunk;

#[test]
fn event_duration_format_is_stable_across_millisecond_to_hour_ranges() {
    assert_eq!(format_event_duration(13), "13ms");
    assert_eq!(format_event_duration(5_900), "5.9s");
    assert_eq!(format_event_duration(72_000), "1m 12s");
    assert_eq!(format_event_duration(3_720_000), "1h 02m");
}

#[test]
fn transcript_document_renders_snapshot_prompt_activity_and_final_in_order() {
    let mut document = TranscriptDocument::default();
    document.install_snapshot(vec![TranscriptExchange {
        id: "submission:snapshot".to_string(),
        submission_id: "snapshot".to_string(),
        prompt: Some(TranscriptPrompt {
            id: "prompt:snapshot".to_string(),
            text: "Summarize the release\nand include risks.".to_string(),
            received_at: "2026-07-23T10:00:00Z".to_string(),
            visibility: TranscriptPromptVisibility::User,
        }),
        activities: vec![TranscriptActivity {
            id: "snapshot:operation:root".to_string(),
            kind: TranscriptActivityKind::Operation,
            name: "orchestrate".to_string(),
            status: TranscriptActivityStatus::Completed,
            started_at: Some("2026-07-23T10:00:01Z".to_string()),
            completed_at: Some("2026-07-23T10:00:07Z".to_string()),
            duration_ms: Some(5_900),
            preview: None,
            error: None,
        }],
        assistant: Some(TranscriptAssistantMessage {
            id: "snapshot:message:9".to_string(),
            text: "Release summary\n\n- Risk one".to_string(),
            completed_at: "2026-07-23T10:00:08Z".to_string(),
        }),
        status: TranscriptActivityStatus::Completed,
    }]);

    let lines = document.lines();
    let texts = lines
        .iter()
        .map(|line| line.text.as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        texts,
        [
            "you: Summarize the release",
            "  and include risks.",
            "operation: orchestrate completed in 5.9s",
            "assistant: Release summary",
            "  ",
            "  - Risk one",
        ]
    );
    assert_eq!(lines[2].kind, TranscriptLineKind::Operation);
    assert_eq!(lines[3].kind, TranscriptLineKind::Assistant);
}

#[test]
fn transcript_document_hides_internal_prompt_but_keeps_its_greeting() {
    let mut document = TranscriptDocument::default();
    document.install_snapshot(vec![TranscriptExchange {
        id: "submission:greeting".to_string(),
        submission_id: "greeting".to_string(),
        prompt: Some(TranscriptPrompt {
            id: "prompt:greeting".to_string(),
            text: "INTERNAL_STARTUP_SENTINEL".to_string(),
            received_at: "2026-07-23T10:00:00Z".to_string(),
            visibility: TranscriptPromptVisibility::Internal,
        }),
        activities: Vec::new(),
        assistant: Some(TranscriptAssistantMessage {
            id: "greeting:message:4".to_string(),
            text: "Hello Daniel. All systems go.".to_string(),
            completed_at: "2026-07-23T10:00:02Z".to_string(),
        }),
        status: TranscriptActivityStatus::Completed,
    }]);

    let transcript = rendered(&document);
    assert!(!transcript.contains("INTERNAL_STARTUP_SENTINEL"));
    assert!(transcript.contains("assistant: Hello Daniel. All systems go."));
}

#[test]
fn live_chunks_render_reasoning_tools_final_text_and_settlement_in_order() {
    let mut document = TranscriptDocument::default();
    document.apply_chunks(&[
        message_started("submission-a", "message-a"),
        reasoning_delta("submission-a", "message-a", "checking protocol"),
        tool_input("submission-a", "message-a", "tool-a", "load_protocols"),
        tool_output("submission-a", "tool-a", 13),
        text_delta("submission-a", "message-a", "Release ready."),
        message_completed("submission-a", "message-a"),
        settlement("submission-a", "completed"),
    ]);

    let transcript = rendered(&document);
    assert!(transcript.contains("thinking: checking protocol"));
    assert!(transcript.contains("tool: load_protocols completed in 13ms"));
    assert!(transcript.contains("operation: operation completed"));
    assert!(transcript.contains("assistant: Release ready."));
    assert_eq!(document.exchanges().len(), 1);
}

#[test]
fn repeated_transport_delivery_is_deduped_by_chunk_position() {
    let mut document = TranscriptDocument::default();
    let chunks = vec![
        message_started("submission-replay", "message-replay"),
        text_delta("submission-replay", "message-replay", "only once"),
        message_completed("submission-replay", "message-replay"),
        settlement("submission-replay", "completed"),
    ];

    document.apply_chunks(&chunks);
    document.apply_chunks(&chunks);

    let transcript = rendered(&document);
    assert_eq!(transcript.matches("assistant: only once").count(), 1);
    assert_eq!(document.exchanges().len(), 1);
}

#[test]
fn chunk_positions_are_deduped_per_conversation_stream() {
    let mut document = TranscriptDocument::default();
    let first = chunk(serde_json::json!({
        "type":"message-appended",
        "conversationId":"generation-one",
        "batch":1,
        "submissionId":"submission-one",
        "message":{"content":"First generation."}
    }));
    let second = chunk(serde_json::json!({
        "type":"message-appended",
        "conversationId":"generation-two",
        "batch":1,
        "submissionId":"submission-two",
        "message":{"content":"Second generation."}
    }));

    document.apply_chunks(&[first, second]);

    let transcript = rendered(&document);
    assert!(transcript.contains("assistant: First generation."));
    assert!(transcript.contains("assistant: Second generation."));
    assert_eq!(document.exchanges().len(), 2);
}

#[test]
fn fresh_reset_materializes_visible_history_and_settlements() {
    let mut document = TranscriptDocument::default();
    document.apply_chunks(&[chunk(serde_json::json!({
        "type":"conversation-reset",
        "conversationId":"conversation-reset",
        "snapshot":{
            "v":1,
            "offset":"0000000000000002_0000000000000000",
            "messages":[{
                "id":"message-history",
                "role":"assistant",
                "purpose":"assistant",
                "display":"visible",
                "submissionId":"submission-history",
                "parts":[
                    {"type":"reasoning","text":"checked history","state":"done"},
                    {"type":"text","text":"Historical answer.","state":"done"}
                ]
            }],
            "settlements":[{
                "submissionId":"submission-history",
                "outcome":"completed"
            }]
        }
    }))]);

    let transcript = rendered(&document);
    assert!(transcript.contains("thinking: checked history"));
    assert!(transcript.contains("assistant: Historical answer."));
    assert!(transcript.contains("operation: operation completed"));
}

#[test]
fn coding_progress_updates_one_public_line_per_task_and_survives_replay() {
    let mut document = TranscriptDocument::default();
    for stage in ["plan", "verification", "private stage"] {
        document.apply_chunk(&chunk(serde_json::json!({
            "type": "data-part", "name": "coding-progress", "submissionId": "work-1",
            "data": {"taskId":"private-id", "stage":stage, "summary":"private text"}
        })));
    }
    let live = rendered(&document);
    assert_eq!(live, "log: Coding · Verification");
    let mut replay = TranscriptDocument::default();
    replay.apply_chunk(&chunk(serde_json::json!({
        "type": "conversation-reset", "batch": 1,
        "snapshot": {"messages": [{
            "role": "assistant", "purpose": "assistant", "display":"visible",
            "submissionId": "work-1", "parts": [
                {"type":"data-coding-progress","data":{"taskId":"private-id","stage":"verification"}}
            ]
        }]}
    })));
    assert_eq!(rendered(&replay), live);
}

#[test]
fn public_worker_steps_replay_without_leaking_inputs_or_ending_dispatch() {
    let mut document = TranscriptDocument::default();
    let data = serde_json::json!({"steps":[{"stage":"edit","file":"busy.js","added":4,"removed":2,"summary":"private"},
        {"stage":"passed","count":1,"total":1},{"stage":"read","file":"/private/key"}]});
    for _ in 0..2 {
        document.apply_chunk(&chunk(serde_json::json!({
            "type":"data-part","name":"coding-progress","submissionId":"work-1","data":data
        })));
    }
    let live = rendered(&document);
    assert_eq!(live.matches("Edited busy.js  +4 −2").count(), 1, "{live}");
    assert!(live.contains("Checks passed 1/1") && !live.contains("private"));
    document.apply_chunk(&chunk(serde_json::json!({
        "type":"conversation-reset","batch":1,"snapshot":{"messages":[{
            "role":"system","display":"diagnostic","submissionId":"work-1","signal":{"tagName":"orchestrator-context"},
            "parts":[{"type":"text","text":"private bundle"}]
        },{
            "role":"assistant","purpose":"assistant","display":"visible","submissionId":"work-1","parts":[
            {"type":"data-coding-progress","data":data},
            {"type":"data-research-progress","data":{"steps":[{"stage":"sources","count":3}]}},
            {"type":"text","text":"Starting now."},
            {"type":"dynamic-tool","toolName":"task","toolCallId":"t1","state":"input-available","input":{"agent":"researcher"}}
        ]}]}
    })));
    let text = rendered(&document);
    assert!(
        !text.contains("private bundle")
            && text.contains(&live)
            && text.contains("Research · Retrieved 3 sources"),
        "{text}"
    );
    assert!(
        text.contains("Research running") && !text.contains("no result"),
        "{text}"
    );
}

#[test]
fn reconnected_worker_names_match_live_handoffs_without_showing_private_fields() {
    let mut document = TranscriptDocument::default();
    document.apply_chunk(&chunk(serde_json::json!({
        "type": "conversation-reset", "batch": 1,
        "snapshot": {"messages": [{
            "role": "assistant", "purpose": "assistant", "display":"visible",
            "submissionId": "work-1", "parts": [
                {"type":"dynamic-tool","toolName":"task","toolCallId":"c1","state":"output-available",
                    "input":{"agent":"coding-worker","prompt":"private input"},"output":"private result","durationMs":1200},
                {"type":"dynamic-tool","toolName":"task","toolCallId":"r1","state":"input-available",
                    "input":{"agent":"researcher"}},
                {"type":"dynamic-tool","toolName":"qa_verify_research_result","toolCallId":"q1","state":"output-error",
                    "errorText":"private stack trace"}
            ]
        }]}
    })));
    let text = rendered(&document);
    assert!(text.contains("task: Coding returned in 1.2s"), "{text}");
    assert!(text.contains("task: Research running"), "{text}");
    assert!(text.contains("tool: Source check failed"), "{text}");
    assert!(
        !text.contains("private") && !text.contains("qa_verify"),
        "{text}"
    );
    document.apply_chunk(&chunk(serde_json::json!({
        "type": "submission-settled","submissionId":"work-1","outcome":"aborted","batch": 2
    })));
    let text = rendered(&document);
    assert!(text.contains("task: Research no result"), "{text}");
    assert!(!text.contains("Research running"), "{text}");
}

#[test]
fn live_completion_reuses_the_existing_gateway_task_id_on_resume() {
    let mut document = TranscriptDocument::default();
    document.install_snapshot(vec![TranscriptExchange {
        id: "exchange:resume".to_string(),
        submission_id: "resume".to_string(),
        prompt: None,
        activities: vec![TranscriptActivity {
            id: "call-8".to_string(),
            kind: TranscriptActivityKind::Task,
            name: "researcher".to_string(),
            status: TranscriptActivityStatus::Running,
            started_at: None,
            completed_at: None,
            duration_ms: None,
            preview: None,
            error: None,
        }],
        assistant: None,
        status: TranscriptActivityStatus::Running,
    }]);
    document.apply_chunk(&tool_output("resume", "call-8", 2100));
    assert_eq!(rendered(&document), "task: Research returned in 2.1s");
    assert_eq!(document.exchanges()[0].activities.len(), 1);
}

#[test]
fn failed_tool_and_submission_remain_failed() {
    let mut document = TranscriptDocument::default();
    document.apply_chunks(&[
        message_started("submission-failed", "message-failed"),
        tool_input(
            "submission-failed",
            "message-failed",
            "tool-failed",
            "write_file",
        ),
        chunk(serde_json::json!({
            "type":"tool-output-error",
            "conversationId":"conversation-failed",
            "submissionId":"submission-failed",
            "toolCallId":"tool-failed",
            "errorText":"permission denied",
            "durationMs":21
        })),
        chunk(serde_json::json!({
            "type":"submission-settled",
            "conversationId":"conversation-failed",
            "submissionId":"submission-failed",
            "outcome":"failed",
            "error":{"message":"model failed"}
        })),
    ]);

    let transcript = rendered(&document);
    assert!(transcript.contains("tool: write_file failed in 21ms - permission denied"));
    assert!(
        transcript
            .contains("operation: operation failed - model failed [submission submission-failed]")
    );
    assert_eq!(
        document.exchanges()[0].status,
        TranscriptActivityStatus::Failed
    );
}

#[test]
fn separate_submissions_with_same_message_text_preserve_history() {
    let mut document = TranscriptDocument::default();
    for (submission_id, message_id) in [
        ("submission-first", "message-first"),
        ("submission-second", "message-second"),
    ] {
        document.apply_chunks(&[
            message_started(submission_id, message_id),
            text_delta(submission_id, message_id, "same answer"),
            message_completed(submission_id, message_id),
            settlement(submission_id, "completed"),
        ]);
    }

    let transcript = rendered(&document);
    assert_eq!(transcript.matches("assistant: same answer").count(), 2);
    assert_eq!(document.exchanges().len(), 2);
}

fn rendered(document: &TranscriptDocument) -> String {
    document
        .lines()
        .into_iter()
        .map(|line| line.text)
        .collect::<Vec<_>>()
        .join("\n")
}

fn message_started(
    submission_id: &str,
    message_id: &str,
) -> sim_one_ratatui_tui::flue::events::ConversationChunk {
    chunk(serde_json::json!({
        "type":"message-started",
        "conversationId":"conversation-live",
        "messageId":message_id,
        "submissionId":submission_id,
        "timestamp":"2026-08-01T12:00:00Z"
    }))
}

fn reasoning_delta(
    submission_id: &str,
    message_id: &str,
    delta: &str,
) -> sim_one_ratatui_tui::flue::events::ConversationChunk {
    chunk(serde_json::json!({
        "type":"message-delta",
        "conversationId":"conversation-live",
        "messageId":message_id,
        "submissionId":submission_id,
        "kind":"reasoning",
        "delta":delta
    }))
}

fn text_delta(
    submission_id: &str,
    message_id: &str,
    delta: &str,
) -> sim_one_ratatui_tui::flue::events::ConversationChunk {
    chunk(serde_json::json!({
        "type":"message-delta",
        "conversationId":"conversation-live",
        "messageId":message_id,
        "submissionId":submission_id,
        "kind":"text",
        "delta":delta
    }))
}

fn tool_input(
    submission_id: &str,
    message_id: &str,
    tool_call_id: &str,
    tool_name: &str,
) -> sim_one_ratatui_tui::flue::events::ConversationChunk {
    chunk(serde_json::json!({
        "type":"tool-input",
        "conversationId":"conversation-live",
        "messageId":message_id,
        "submissionId":submission_id,
        "toolCallId":tool_call_id,
        "toolName":tool_name,
        "input":{}
    }))
}

fn tool_output(
    submission_id: &str,
    tool_call_id: &str,
    duration_ms: u64,
) -> sim_one_ratatui_tui::flue::events::ConversationChunk {
    chunk(serde_json::json!({
        "type":"tool-output",
        "conversationId":"conversation-live",
        "submissionId":submission_id,
        "toolCallId":tool_call_id,
        "output":{},
        "durationMs":duration_ms
    }))
}

fn message_completed(
    submission_id: &str,
    message_id: &str,
) -> sim_one_ratatui_tui::flue::events::ConversationChunk {
    chunk(serde_json::json!({
        "type":"message-completed",
        "conversationId":"conversation-live",
        "messageId":message_id,
        "submissionId":submission_id,
        "timestamp":"2026-08-01T12:00:01Z"
    }))
}

fn settlement(
    submission_id: &str,
    outcome: &str,
) -> sim_one_ratatui_tui::flue::events::ConversationChunk {
    chunk(serde_json::json!({
        "type":"submission-settled",
        "conversationId":"conversation-live",
        "submissionId":submission_id,
        "outcome":outcome,
        "timestamp":"2026-08-01T12:00:02Z"
    }))
}

#[test]
fn empty_delegate_does_not_render_as_success() {
    let mut document = TranscriptDocument::default();
    document.apply_chunks(&[
        chunk(serde_json::json!({
            "type":"tool-input","toolName":"task","toolCallId":"c1","input":{"agent":"researcher"},
            "submissionId":"s1","messageId":"m1","conversationId":"test-empty"
        })),
        chunk(serde_json::json!({
            "type":"tool-output","toolCallId":"c1","output":"(task completed with no text)",
            "submissionId":"s1","conversationId":"test-empty"
        })),
    ]);
    let text = rendered(&document);
    assert!(text.contains("Research failed (no answer)"), "{text}");
}
