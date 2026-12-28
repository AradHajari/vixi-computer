use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// Native helper multiplexed NDJSON protocol (daemon <-> vixi-helper over stdio)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperRequest {
    pub id: u64,
    #[serde(flatten)]
    pub op: HelperOp,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRef {
    pub pid: u32,
    pub window_id: Option<u64>,
    pub again: Option<bool>,
    pub at: Option<[f64; 2]>,
    pub inspect: Option<bool>,
    pub skip_table_cells: Option<bool>,
    pub ignore_pid: Option<u32>,
    pub any_above: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepBackArg {
    pub id: String,
    pub pid: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LetForwardArg {
    pub holds_keys: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClickArg {
    pub at: [f64; 2],
    pub count: u8,
    pub is_right: bool,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyPressArg {
    pub key: String,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DrawArg {
    pub pid: Option<u32>,
    pub window_id: u64,
    pub strokes: Vec<Vec<f64>>,
    pub ms: Option<f64>,
    #[serde(default)]
    pub background: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeClickArg {
    pub pid: Option<u32>,
    pub window_id: u64,
    pub click: ClickArg,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeKeysArg {
    pub pid: Option<u32>,
    pub window_id: u64,
    pub keys: Vec<KeyPressArg>,
    pub mouse: Option<[f64; 2]>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LookArg {
    pub pid: u32,
    pub window_id: u64,
    pub overlay: Option<u32>,
    pub hash: Option<String>,
    pub sharp: Option<bool>,
    pub ms: f64,
    pub px: f64,
    pub era: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum HelperOp {
    Look(LookArg),
    User,
    Lock,
    Screen,
    Focus {
        window: WindowRef,
    },
    WindowState {
        window: WindowRef,
    },
    CoverAt {
        window: WindowRef,
    },
    Cell {
        window: WindowRef,
    },
    BringForward {
        window: WindowRef,
    },
    MakeKey {
        window: WindowRef,
    },
    KeepBack {
        app: KeepBackArg,
    },
    LetForward {
        forward: LetForwardArg,
    },
    EndHold {
        #[serde(rename = "holdId")]
        hold_id: u64,
    },
    Cancel {
        #[serde(rename = "requestId")]
        request_id: u64,
    },
    Quit {
        pid: u32,
    },
    Reopen {
        pid: u32,
    },
    Draw(DrawArg),
    Click(NativeClickArg),
    Keys(NativeKeysArg),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperReply {
    pub id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ok: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<serde_json::Value>,
}

impl HelperReply {
    pub fn ok(id: u64, value: serde_json::Value) -> Self {
        Self {
            id,
            ok: Some(true),
            code: None,
            error: None,
            value: Some(value),
        }
    }

    pub fn ok_empty(id: u64) -> Self {
        Self {
            id,
            ok: Some(true),
            code: None,
            error: None,
            value: None,
        }
    }

    pub fn err(id: u64, code: impl Into<String>, error: impl Into<String>) -> Self {
        Self {
            id,
            ok: Some(false),
            code: Some(code.into()),
            error: Some(error.into()),
            value: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperProgress {
    pub progress_id: u64,
    pub at: [f64; 2],
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HelperEvent {
    pub event: &'static str,
    pub hold_id: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chosen: Option<ChosenWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub left: Option<LeftApp>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChosenWindow {
    pub pid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeftApp {
    pub pid: u32,
}

// ---------------------------------------------------------------------------
// Overlay NDJSON protocol (exact match with native/overlay/Protocol.swift)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum OverlayState {
    Active,
    Idle,
    Takeover,
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CursorAction {
    Move,
    Click,
    Dblclick,
    Rightclick,
    Type,
    Scroll,
    Hover,
    Drag,
}

impl Default for CursorAction {
    fn default() -> Self {
        Self::Move
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayStrings {
    #[serde(default = "default_using")]
    pub using: String,
    #[serde(default = "default_takeover")]
    pub takeover: String,
    #[serde(default = "default_stop")]
    pub stop: String,
    #[serde(default = "default_control")]
    pub control: String,
    #[serde(default = "default_handback")]
    pub handback: String,
    #[serde(default = "default_stopped")]
    pub stopped: String,
    #[serde(default = "default_resume")]
    pub resume: String,
    #[serde(default = "default_dismiss")]
    pub dismiss: String,
    #[serde(default = "default_show")]
    pub show: String,
    #[serde(default = "default_float_off")]
    pub float_off: String,
    #[serde(default = "default_working")]
    pub working: String,
    #[serde(default = "default_still_working")]
    pub still_working: String,
    #[serde(rename = "continue", default = "default_continue")]
    pub cont: String,
    #[serde(default)]
    pub rtl: bool,
}

fn default_using() -> String {
    "Vixi is using this window".into()
}
fn default_takeover() -> String {
    "Take over".into()
}
fn default_stop() -> String {
    "Stop".into()
}
fn default_control() -> String {
    "You're in control".into()
}
fn default_handback() -> String {
    "Hand back to Vixi".into()
}
fn default_stopped() -> String {
    "Vixi stopped".into()
}
fn default_resume() -> String {
    "Let Vixi continue".into()
}
fn default_dismiss() -> String {
    "Dismiss".into()
}
fn default_show() -> String {
    "Show it".into()
}
fn default_float_off() -> String {
    "Turn off floating previews".into()
}
fn default_working() -> String {
    "Working…".into()
}
fn default_still_working() -> String {
    "Still working…".into()
}
fn default_continue() -> String {
    "Continue".into()
}

impl Default for OverlayStrings {
    fn default() -> Self {
        Self {
            using: default_using(),
            takeover: default_takeover(),
            stop: default_stop(),
            control: default_control(),
            handback: default_handback(),
            stopped: default_stopped(),
            resume: default_resume(),
            dismiss: default_dismiss(),
            show: default_show(),
            float_off: default_float_off(),
            working: default_working(),
            still_working: default_still_working(),
            cont: default_continue(),
            rtl: false,
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CursorMessage {
    #[serde(default)]
    pub action: CursorAction,
    #[serde(default)]
    pub label: String,
    pub at: Option<Point>,
    pub to: Option<Point>,
    #[serde(default)]
    pub up: bool,
    #[serde(default)]
    pub live: bool,
    #[serde(default)]
    pub ms: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FloatMessage {
    pub from: u32,
    pub card: u64,
    pub has_card: bool,
    pub is_watched: bool,
    pub is_lost: bool,
    pub view: String,
    pub kind: String,
    pub title: String,
    pub at: f64,
    pub place: u32,
    pub count: u32,
    pub bounds: Option<[f64; 4]>,
    pub pid: Option<u32>,
    pub window_id: Option<u64>,
    pub picture: Option<FloatPicture>,
}

#[derive(Debug, Deserialize)]
pub struct FloatPicture {
    pub data: String,
    pub width: Option<f32>,
    pub corner: Option<f32>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum OverlayCommand {
    Float {
        chat: String,
        id: Option<u64>,
        #[serde(flatten)]
        message: Option<FloatMessage>,
    },
    Window(RawOverlayCommand),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawOverlayCommand {
    pub op: String,
    pub window_id: Option<u64>,
    pub id: Option<u64>,
    pub state: Option<OverlayState>,
    pub app: Option<String>,
    pub strings: Option<OverlayStrings>,
    pub cursor: Option<CursorMessage>,
    pub open: Option<bool>,
    pub message: Option<String>,
    pub on: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum OverlayEvent {
    Float {
        id: u64,
        wants: bool,
    },
    FloatButton {
        chat: String,
        card: u64,
        view: String,
        action: &'static str,
    },
    Cursor {
        id: u64,
        ms: u32,
        visible: bool,
    },
    Button {
        #[serde(rename = "windowId")]
        window_id: u64,
        action: &'static str,
    },
    WindowClosed {
        #[serde(rename = "windowId")]
        window_id: u64,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn float_can_offer_a_picture_or_withdraw_a_chat() {
        let offer: OverlayCommand = serde_json::from_str(r#"{
            "op":"float","id":1,"chat":"a","from":77,"card":3,"hasCard":true,"isWatched":false,"isLost":true,
            "view":"v","kind":"window","title":"Notebook","at":1,"place":1,"count":1,
            "windowId":42,"picture":{"data":"AA==","corner":0.01}
        }"#).unwrap();
        assert!(matches!(
            offer,
            OverlayCommand::Float {
                id: Some(1),
                message: Some(FloatMessage {
                    card: 3,
                    is_lost: true,
                    window_id: Some(42),
                    picture: Some(_),
                    ..
                }),
                ..
            }
        ));
        let end: OverlayCommand = serde_json::from_str(r#"{"op":"float","chat":"a"}"#).unwrap();
        assert!(matches!(end, OverlayCommand::Float { message: None, .. }));
        let event = OverlayEvent::FloatButton {
            chat: "a".into(),
            card: 3,
            view: "v".into(),
            action: "off",
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            serde_json::json!({
                "event": "float_button", "chat": "a", "card": 3, "view": "v", "action": "off"
            })
        );
    }

    #[test]
    fn deserializes_camel_case_helper_ops() {
        let look: HelperRequest = serde_json::from_str(
            r#"{"id":6,"op":"look","pid":12,"windowId":34,"ms":250,"px":640.5,"era":"1.2"}"#,
        )
        .unwrap();
        assert!(matches!(look.op, HelperOp::Look(arg)
            if arg.window_id == 34 && arg.px == 640.5 && arg.era == "1.2"));

        let end_hold: HelperRequest =
            serde_json::from_str(r#"{"id":7,"op":"endHold","holdId":42}"#).unwrap();
        assert!(matches!(end_hold.op, HelperOp::EndHold { hold_id: 42 }));

        let cancel: HelperRequest =
            serde_json::from_str(r#"{"id":8,"op":"cancel","requestId":99}"#).unwrap();
        assert!(matches!(cancel.op, HelperOp::Cancel { request_id: 99 }));

        let let_fwd: HelperRequest =
            serde_json::from_str(r#"{"id":9,"op":"letForward","forward":{"holdsKeys":true}}"#)
                .unwrap();
        assert!(matches!(
            let_fwd.op,
            HelperOp::LetForward {
                forward: LetForwardArg { holds_keys: true }
            }
        ));
    }
}
