from __future__ import annotations

from callisto.tools.repl import repl


async def test_repl_prepends_agent_signals_to_string_value(fake_sidecar_client):
    result = await repl(
        "return 'ok'",
        fake_sidecar_client({
            "value": "snapshot text",
            "_signals": [
                {"type": "popup", "message": "popup opened", "url": "https://example.com"},
                {"type": "download", "message": "download started", "filename": "report.pdf"},
            ],
        }),
    )

    assert result["value"].startswith(
        "[Agent signal: popup opened at https://example.com]\n"
        "[Agent signal: download started: report.pdf]\n"
    )


async def test_repl_signal_includes_target_id(fake_sidecar_client):
    result = await repl(
        "return 'ok'",
        fake_sidecar_client({
            "value": "ok",
            "_signals": [
                {
                    "type": "tab",
                    "message": "focused new tab",
                    "url": "https://grok.com/supergrok",
                    "targetId": "T1",
                },
            ],
        }),
    )

    assert (
        result["value"]
        == "[Agent signal: focused new tab at https://grok.com/supergrok targetId=T1]\nok"
    )


async def test_repl_puts_agent_signals_in_note_for_non_string_value(fake_sidecar_client):
    result = await repl(
        "return 1",
        fake_sidecar_client({
            "value": {"ok": True},
            "_signals": [{"type": "tab", "message": "tab closed", "url": "https://old.example"}],
        }),
    )

    assert result["value"] == {"ok": True}
    assert result["_note"] == "[Agent signal: tab closed at https://old.example]"
