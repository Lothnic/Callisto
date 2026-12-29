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

/// Chord that selects all text in the focused field.
pub const SELECT_ALL: &str = if cfg!(target_os = "macos") {
    "Meta+A"
} else {
    "Control+A"
};

fn alias(part: &str) -> &str {
    match part {
        "Ctrl" => "Control",
        "Cmd" | "Command" => "Meta",
        "Esc" => "Escape",
        " " => "Space",
        other => other,
    }
}

/// Modifier names and the main key, without aliases such as `Ctrl` or `Esc`.
/// The plus key itself follows the separator, as in `Control++`.
fn split_chord(key: &str) -> (Vec<&str>, &str) {
    let (modifiers, main) = if key == "+" {
        (None, key)
    } else if let Some(modifiers) = key.strip_suffix("++") {
        (Some(modifiers), "+")
    } else {
        key.rsplit_once('+')
            .map_or((None, key), |(modifiers, main)| (Some(modifiers), main))
    };
    let modifiers = modifiers.into_iter().flat_map(|held| held.split('+'));
    (modifiers.map(alias).collect(), alias(main))
}

/// The same chord in the names that `KeyboardEvent.key` uses.
pub fn dom_chord(key: &str) -> String {
    let (mut parts, main) = split_chord(key);
    parts.push(if main == "Space" { " " } else { main });
    parts.join("+")
}

/// Split a chord such as `Control+A` into modifier key values and the main key
/// value. Printable single-character keys pass through unchanged.
pub fn parse_chord(key: &str) -> Result<(Vec<&'static str>, String)> {
    let (modifiers, main) = split_chord(key);
    let mut modifier_values = Vec::new();
    for part in modifiers {
        let value = match part {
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chords_include_the_plus_key() {
        let chord = |key| parse_chord(key).unwrap();
        assert_eq!(chord("+"), (vec![], "+".into()));
        assert_eq!(chord("Ctrl++"), (vec![CONTROL], "+".into()));
        assert_eq!(chord("Control+Shift+A"), (vec![CONTROL, SHIFT], "A".into()));
        assert_eq!(chord("Esc"), (vec![], named("Escape").unwrap().into()));
        assert_eq!(dom_chord("Ctrl+Shift+Space"), "Control+Shift+ ");
        assert_eq!(dom_chord("Cmd++"), "Meta++");
        assert_eq!(dom_chord("Esc"), "Escape");
        for key in ["", "Control+", "+A", "++", "Hyper+A", "Control+text"] {
            assert!(parse_chord(key).is_err(), "{key}");
        }
    }
}
