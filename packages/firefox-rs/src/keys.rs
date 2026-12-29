// Keyboard translation for WebDriver BiDi.
//
// BiDi has no virtual-keycode channel: `input.performActions` key sources take
// the WebDriver key *value*, which is a single grapheme — printable characters
// are themselves, control keys use the private-use WebDriver codes below.
use anyhow::{bail, Result};

pub const ENTER: &str = "\u{E007}";
pub const SHIFT: &str = "\u{E008}";
pub const CONTROL: &str = "\u{E009}";
pub const ALT: &str = "\u{E00A}";
pub const META: &str = "\u{E03D}";

/// WebDriver key value for a named key, or `None` for unknown names.
pub fn named(name: &str) -> Option<&'static str> {
    Some(match name {
        "Enter" => ENTER,
        "Tab" => "\u{E004}",
        "Escape" => "\u{E00C}",
        "Backspace" => "\u{E003}",
        "Delete" => "\u{E017}",
        "ArrowLeft" => "\u{E012}",
        "ArrowUp" => "\u{E013}",
        "ArrowRight" => "\u{E014}",
        "ArrowDown" => "\u{E015}",
        "Home" => "\u{E011}",
        "End" => "\u{E010}",
        "PageUp" => "\u{E00E}",
        "PageDown" => "\u{E00F}",
        "Insert" => "\u{E016}",
        "Space" => "\u{E00D}",
        "Shift" => SHIFT,
        "Control" => CONTROL,
        "Alt" => ALT,
        "Meta" => META,
        "F1" => "\u{E031}",
        "F2" => "\u{E032}",
        "F3" => "\u{E033}",
        "F4" => "\u{E034}",
        "F5" => "\u{E035}",
        "F6" => "\u{E036}",
        "F7" => "\u{E037}",
        "F8" => "\u{E038}",
        "F9" => "\u{E039}",
        "F10" => "\u{E03A}",
        "F11" => "\u{E03B}",
        "F12" => "\u{E03C}",
        _ => return None,
    })
}

fn alias(part: &str) -> &str {
    match part {
        "Ctrl" => "Control",
        "Cmd" | "Command" => "Meta",
        "Esc" => "Escape",
        " " => "Space",
        other => other,
    }
}

/// Split a chord such as `Control+A` into modifier key values and the main key
/// value. Printable single-character keys pass through unchanged.
pub fn parse_chord(key: &str) -> Result<(Vec<&'static str>, String)> {
    let parts: Vec<&str> = key.split('+').map(alias).collect();
    let (main, modifiers) = parts.split_last().unwrap();
    let mut modifier_values = Vec::new();
    for part in modifiers {
        let value = match *part {
            "Alt" => ALT,
            "Control" => CONTROL,
            "Meta" => META,
            "Shift" => SHIFT,
            other => bail!("press: unsupported modifier {other}"),
        };
        modifier_values.push(value);
    }
    let main_value = if main.chars().count() == 1 {
        main.to_string()
    } else if let Some(value) = named(main) {
        value.to_string()
    } else {
        bail!("press: unsupported key {main}; use type for text")
    };
    Ok((modifier_values, main_value))
}

/// Split text into BiDi key values (one grapheme per action).
pub fn text_keys(text: &str) -> Vec<String> {
    text.chars().map(|c| c.to_string()).collect()
}
