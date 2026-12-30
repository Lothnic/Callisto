import pytest

from callisto.models import Response, ToolCall


def _repl_call(code: str = "return 1", call_id: str = "c1") -> ToolCall:
    return ToolCall(id=call_id, name="repl", arguments={"code": code})


def _resp_tool(call: ToolCall) -> Response:
    return Response(text=None, tool_calls=[call])


def _resp_done(text: str = "Task complete.") -> Response:
    return Response(text=text, tool_calls=[])


@pytest.fixture
def fake_sidecar_client():
    class FakeSidecarClient:
        """In-process fake — no subprocess, no Node, no Chrome."""

        def __init__(self, eval_result: dict | None = None, raise_on_call: Exception | None = None):
            self._eval_result = eval_result or {"value": "fake-result"}
            self._raise = raise_on_call
            self.calls: list[tuple[str, dict]] = []

        async def call(self, method: str, params: dict) -> dict:
            self.calls.append((method, params))
            if self._raise:
                raise self._raise
            return self._eval_result

    return FakeSidecarClient
