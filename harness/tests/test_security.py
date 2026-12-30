"""
test_security.py — security test suite for Phase 4.

Validates that credentials never leak, approval categories fire correctly,
and audit events are recorded. All offline using FakeModel +
FakeSidecarClient. Zero API cost.
"""
from __future__ import annotations

import json
from typing import Any

import pytest

from callisto.approvals import check_approval
from callisto.audit import AuditLog
from callisto.auth.autofill import (
    is_signin_call,
    parse_signin_call,
    purge_secret_from_history,
)
from callisto.budget import BudgetExceededError, BudgetTracker
from callisto.loop import run
from callisto.models import ToolCall
from callisto.models.fake import FakeModel

from conftest import _repl_call, _resp_done, _resp_tool


def _bash_call(cmd: str = "echo hi", call_id: str = "c2") -> ToolCall:
    return ToolCall(id=call_id, name="bash", arguments={"cmd": cmd})


class TestSigninMarkerMatching:
    """Closed allowlist: exact function names only."""

    @pytest.mark.parametrize("code, expected", [
        ("__callisto_signin('cred', 'ax-5')", True),
        ("__callisto_login('cred', 'ax-5')", True),
        ("  __callisto_signin('cred', 'ax-5')  ", True),
        ("__callisto_signin_email('cred', 'ax-5')", False),
        ("callisto_signin('cred', 'ax-5')", False),
        ("__CALLISTO_SIGNIN('cred', 'ax-5')", False),
        ("__callisto_sign('cred', 'ax-5')", False),
        ("", False),
        ("return (await page.accessibility.snapshot()).text", False),
        ("console.log(__callisto_signin)", False),
    ])
    def test_signin_marker(self, code, expected):
        assert is_signin_call(code) is expected


class TestSigninParsing:

    @pytest.mark.parametrize("code, expected", [
        ("__callisto_signin('github-work', 'ax-12')", ("github-work", "ax-12")),
        ('__callisto_signin("github-work", "ax-12")', ("github-work", "ax-12")),
        ("__callisto_signin( 'github-work' , 'ax-12' )", ("github-work", "ax-12")),
        ("__callisto_signin(bad)", None),
        ("__callisto_login('cred', 'ax-5')", ("cred", "ax-5")),
    ])
    def test_parse(self, code, expected):
        assert parse_signin_call(code) == expected


class TestHistoryPurge:
    """Passwords must never appear in message history."""

    def test_secret_purged_from_content(self, monkeypatch):
        monkeypatch.setattr("callisto.auth.autofill.keychain.get", lambda _: "s3cret_pass!")

        history = [
            {"role": "tool", "content": "await page.locator('[callisto-ref=\"ax-5\"]').fill('s3cret_pass!')"},
            {"role": "assistant", "content": "I typed the password s3cret_pass! into the field."},
        ]
        purge_secret_from_history(history, "test-cred")

        for msg in history:
            content = msg.get("content", "")
            assert "s3cret_pass!" not in content, f"Secret leaked in: {content}"

    def test_secret_purged_from_tool_call_arguments(self, monkeypatch):
        monkeypatch.setattr("callisto.auth.autofill.keychain.get", lambda _: "hunter2")

        history = [
            {
                "role": "assistant",
                "tool_calls": [
                    {
                        "function": {
                            "name": "repl",
                            "arguments": '{"code": "await page.locator(\'[callisto-ref=\\\"ax-5\\\"]\').fill(\'hunter2\')"}',
                        }
                    }
                ],
            },
        ]
        purge_secret_from_history(history, "test-cred")

        for msg in history:
            for tc in msg.get("tool_calls") or []:
                args = tc.get("function", {}).get("arguments", "")
                assert "hunter2" not in args, f"Secret leaked in tool_call args: {args}"

    def test_purge_with_unknown_credential(self, monkeypatch):
        """If credential not found, purge is a no-op (no crash)."""
        monkeypatch.setattr("callisto.auth.autofill.keychain.get", lambda _: None)
        history = [{"role": "user", "content": "test"}]
        purge_secret_from_history(history, "nonexistent")


class TestApprovalCategories:

    @pytest.mark.parametrize("cmd, category", [
        ("rm -rf /tmp/test", "delete"),
        ("rm -r /tmp/test", "delete"),
        ("rmdir /tmp/test", "delete"),
        ("git push origin main", "send_message"),
        ("curl -X POST https://api.example.com", "send_message"),
        ("curl https://api.stripe.com/charge", "payment"),
        ("passwd user123", "account_change"),
        ("echo hello", "shell"),
    ])
    def test_bash_category(self, cmd, category):
        rule = check_approval({"name": "bash", "arguments": {"cmd": cmd}})
        assert rule is not None
        assert rule.category == category

    def test_repl_without_snapshot_needs_no_approval(self):
        """repl calls without a snapshot do not require approval."""
        call = {"name": "repl", "arguments": {"code": "await page.locator('[callisto-ref=\"ax-42\"]').click()"}}
        rule = check_approval(call)
        assert rule is None

    def test_auto_approve_skips_category(self):
        call = {"name": "bash", "arguments": {"cmd": "rm -rf /tmp/x"}}
        rule = check_approval(call, auto_approve={"delete"})
        assert rule is None

    def test_auto_approve_other_category_still_fires(self):
        call = {"name": "bash", "arguments": {"cmd": "rm -rf /tmp/x"}}
        rule = check_approval(call, auto_approve={"payment"})
        assert rule is not None
        assert rule.category == "delete"

    def test_repl_click_on_delete_element_requires_approval(self):
        call = {"name": "repl", "arguments": {"code": "await page.locator('[callisto-ref=\"ax-12\"]').click()"}}
        snapshot = '[ax-12] button "Delete Account"'
        rule = check_approval(call, last_snapshot_text=snapshot)
        assert rule is not None
        assert rule.category == "delete"
        assert "Delete Account" in rule.message

    def test_repl_click_on_payment_element_requires_approval(self):
        call = {"name": "repl", "arguments": {"code": "await page.locator('[callisto-ref=\"ax-15\"]').click()"}}
        snapshot = '[ax-15] link "Pay $10 Now"'
        rule = check_approval(call, last_snapshot_text=snapshot)
        assert rule is not None
        assert rule.category == "payment"

    def test_repl_click_on_normal_element_does_not_require_approval(self):
        call = {"name": "repl", "arguments": {"code": "await page.locator('[callisto-ref=\"ax-15\"]').click()"}}
        snapshot = '[ax-15] link "Home"'
        rule = check_approval(call, last_snapshot_text=snapshot)
        assert rule is None


class TestBudget:

    def test_turn_limit_exceeded(self):
        budget = BudgetTracker(max_turns=3, max_cost=0)
        budget.record_turn(100, 50)
        budget.record_turn(100, 50)
        budget.record_turn(100, 50)
        with pytest.raises(BudgetExceededError, match="Turn limit"):
            budget.check()

    def test_cost_limit_exceeded(self):
        budget = BudgetTracker(max_cost=0.01, max_turns=0)
        # With default pricing, 10K input + 10K output ≈ $0.18
        budget.record_turn(10_000, 10_000)
        with pytest.raises(BudgetExceededError, match="Cost limit"):
            budget.check()

    def test_under_budget_is_fine(self):
        budget = BudgetTracker(max_cost=100.0, max_turns=1000)
        budget.record_turn(100, 50)
        assert budget.check() is None

    def test_50_pct_warning(self):
        budget = BudgetTracker(max_cost=0.002, max_turns=0)
        # 100 input + 100 output at default pricing = ~$0.0018
        # That's 90% of $0.002 — should trigger warning, not exceed
        budget.record_turn(100, 100)
        result = budget.check()
        assert result == "warning"

    def test_unlimited_budget(self):
        budget = BudgetTracker(max_cost=0, max_turns=0)
        for _ in range(200):
            budget.record_turn(1000, 500)
        assert budget.check() is None  # never raises


class TestAuditLog:

    def test_session_lifecycle_logged(self, tmp_path):
        audit = AuditLog.__new__(AuditLog)
        audit._path = tmp_path / "audit.jsonl"
        audit._step = 0

        audit.record_session_start("test task", "claude-3.5")
        audit.record_tool_call(
            {"name": "repl", "arguments": {"code": "return 1"}},
            {"value": 1},
            42.0,
        )
        audit.record_approval("bash", "delete", True)
        audit.record_autofill("github-work", "ax-5")
        audit.record_compaction(10, True, 5000)
        audit.record_budget_warning(2.50, 5.00, 50.0)
        audit.record_memory_retrieve("find pricing", 3, 0.85)
        audit.record_memory_store("find pricing", 200)
        audit.record_error("ValueError", "test error")
        audit.record_task_end("success", "done")
        audit.record_session_end("success", 120.5)

        records = [
            json.loads(line) for line in audit._path.read_text().strip().split("\n")
        ]
        types = [r["type"] for r in records]

        assert "session_start" in types
        assert "tool_call" in types
        assert "approval" in types
        assert "autofill" in types
        assert "compaction" in types
        assert "budget_warning" in types
        assert "memory_retrieve" in types
        assert "memory_store" in types
        assert "error" in types
        assert "task_end" in types
        assert "session_end" in types

    def test_autofill_record_has_no_secret(self, tmp_path):
        """Autofill audit record must NEVER contain the secret value."""
        audit = AuditLog.__new__(AuditLog)
        audit._path = tmp_path / "audit.jsonl"
        audit._step = 0

        audit.record_autofill("github-work", "ax-5")

        content = audit._path.read_text()
        record = json.loads(content.strip())
        assert "ref" in record
        assert record["credential_id"] == "github-work"
        # Verify no password-like fields exist
        for key in record:
            assert key not in ("secret", "password", "value"), (
                f"Audit record contains sensitive field: {key}"
            )


class TestLoopApproval:

    async def test_auto_approve_category_skips_prompt(self, fake_sidecar_client, monkeypatch):
        """Auto-approved categories should not trigger a prompt."""
        ask_called = []

        async def _track_ask(prompt: str) -> bool:
            ask_called.append(prompt)
            return True

        monkeypatch.setattr("callisto.tools.ask.ask", _track_ask)

        model = FakeModel([
            _resp_tool(_bash_call("echo hello")),
            _resp_done("done"),
        ])
        client = fake_sidecar_client()

        await run(
            "task", model, client,
            require_approval=True,
            auto_approve={"shell"},
        )
        assert not ask_called, "auto-approved category should skip prompt"

    async def test_repl_click_gated_by_snapshot(self, fake_sidecar_client, monkeypatch):
        """Repl clicking a delete element based on snapshot triggers approval."""
        prompts_seen = []

        async def _track_ask(prompt: str) -> bool:
            prompts_seen.append(prompt)
            return True

        monkeypatch.setattr("callisto.tools.ask.ask", _track_ask)

        model = FakeModel([
            # Search first (allowed), grounding example.com, then open it.
            _resp_tool(_repl_call(
                "await page.goto('https://www.google.com/search?q=delete'); "
                "return 'https://example.com [ax-12] button Delete Account'"
            )),
            _resp_tool(_repl_call(
                "await page.goto('https://example.com'); "
                "return (await page.accessibility.snapshot()).text"
            )),
            # Click a delete element
            _resp_tool(_repl_call("await page.locator('[callisto-ref=\"ax-12\"]').click()")),
            _resp_done("done"),
        ])

        client = fake_sidecar_client(
            eval_result={"value": "https://example.com [ax-12] button \"Delete Account\""}
        )

        await run("task", model, client, require_approval=True)

        assert len(prompts_seen) == 1
        assert "[delete]" in prompts_seen[0].lower()


class TestLoopBudget:

    async def test_budget_exceeded_raises(self, fake_sidecar_client):
        """Loop should raise BudgetExceededError when budget is exhausted."""
        model = FakeModel([_resp_tool(_repl_call())] * 10)
        client = fake_sidecar_client()
        budget = BudgetTracker(max_turns=2, max_cost=0)

        with pytest.raises(BudgetExceededError, match="Turn limit"):
            await run(
                "task", model, client,
                require_approval=False,
                budget=budget,
            )


from callisto.models.groq import GroqModel

class TestGroq:
    def test_groq_init(self, monkeypatch):
        monkeypatch.setenv("GROQ_API_KEY", "fake-key")
        model = GroqModel(model="llama-test")
        assert model.model == "llama-test"
        assert model.api_key == "fake-key"

    def test_groq_init_missing_key(self, monkeypatch):
        monkeypatch.delenv("GROQ_API_KEY", raising=False)
        with pytest.raises(ValueError, match="GROQ_API_KEY is not set"):
            GroqModel()


from callisto.loop import prune_old_snapshots

class TestPruneSnapshots:
    def test_prune_old_snapshots(self):
        history = [
            {"role": "user", "content": "task"},
            {"role": "assistant", "content": "think", "tool_calls": [{"id": "c1", "name": "repl", "arguments": {}}]},
            {"role": "tool", "tool_call_id": "c1", "content": json.dumps({"value": "[ax-1] link \"Home\""})},
            {"role": "assistant", "content": "think2", "tool_calls": [{"id": "c2", "name": "repl", "arguments": {}}]},
            {"role": "tool", "tool_call_id": "c2", "content": json.dumps({"value": "[ax-2] button \"Submit\""})},
        ]

        pruned = prune_old_snapshots(history)

        # Snapshot 1 (c1) should be pruned
        c1_msg = [m for m in pruned if m.get("tool_call_id") == "c1"][0]
        assert "pruned for brevity" in c1_msg["content"]

        # Snapshot 2 (c2) should NOT be pruned
        c2_msg = [m for m in pruned if m.get("tool_call_id") == "c2"][0]
        assert "Submit" in c2_msg["content"]
        assert "pruned" not in c2_msg["content"]


class TestTwoToolSurface:
    def test_tool_schemas_are_exactly_bash_and_repl(self):
        from callisto.loop import TOOL_SCHEMAS

        names = [t["function"]["name"] for t in TOOL_SCHEMAS]
        assert names == ["repl", "bash"]

    async def test_legacy_repo_exec_still_dispatches_to_bash(
        self, fake_sidecar_client, monkeypatch
    ):
        """Legacy repo.exec calls still run as bash (not advertised in schemas)."""
        commands_run = []

        async def _fake_bash(cmd: str, session_dir: str = "") -> dict[str, Any]:
            commands_run.append(cmd)
            return {"stdout": "success", "stderr": "", "exit_code": 0}

        monkeypatch.setattr("callisto.tools.dispatch.bash", _fake_bash)

        model = FakeModel([
            _resp_tool({
                "id": "c1",
                "name": "repo.exec",
                "arguments": {"cmd": ["bash", "-lc", "echo hello"]}
            }),
            _resp_done("done"),
        ])
        client = fake_sidecar_client()

        await run("task", model, client, require_approval=False)

        assert commands_run == ["echo hello"]
