from callisto_eval.agents import CallistoAgent, goto_eval_code


def test_callisto_agent_records_provider_and_model():
    agent = CallistoAgent(provider="siliconflow", model="tencent/Hy3")

    assert agent.provider == "siliconflow"
    assert agent.name == "siliconflow/tencent/Hy3"


def test_goto_eval_code_json_escapes_quotes_and_control_chars():
    code = goto_eval_code("https://example.com/path?q=it's")
    assert code == 'await page.goto("https://example.com/path?q=it\'s")'

    nasty = goto_eval_code('https://x.test/"); alert(1)//')
    assert nasty == 'await page.goto("https://x.test/\\"); alert(1)//")'
