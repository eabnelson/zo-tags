import base64
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location("website", Path(__file__).parents[1] / "site/main.py")
website = importlib.util.module_from_spec(spec)
spec.loader.exec_module(website)
website.MACHINE = "res_Test"


class Website(unittest.IsolatedAsyncioTestCase):
    async def call(self, method="POST", path="/settings", *, visitor=True, headers=True, body=b'{"op":"list"}'):
        calls, sent = [], []
        def invoke(method, path, json_body):
            calls.append(json_body)
            return {"result": {"stdout": '{"revision":1}', "exit_code": 0}}
        scope = dict(method=method, path=path, state={"zo": SimpleNamespace(visitor=visitor, zo=SimpleNamespace(request=invoke))},
                     headers=[(b"x-zo-tags-request", b"1"), (b"content-type", b"application/json")] if headers else [])
        async def receive():
            return {"type": "http.request", "body": body}
        async def send(message):
            sent.append(message)
        await website.app(scope, receive, send)
        return sent[0]["status"], sent[-1]["body"], calls

    async def test_website_loads_without_waking_machine(self):
        status, body, calls = await self.call("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"Everyone in an enabled chat", body)
        self.assertEqual(calls, [])

    async def test_only_authenticated_settings_requests_reach_machine(self):
        for opts, status in [({"visitor": None}, 403), ({"headers": False}, 403), ({"body": b"{}"}, 400),
                             ({"body": b"x" * 2050}, 413), ({"path": "/elsewhere"}, 404)]:
            result = await self.call(**opts)
            self.assertEqual((result[0], result[2]), (status, []))

    async def test_fixed_command_preserves_data(self):
        body = json.dumps({"op":"save","name":"sample","route":"agent:res_A","revision":0}).encode()
        status, _, calls = await self.call(body=body)
        self.assertEqual(status, 200)
        action = calls[0]
        self.assertEqual(action["action"], "zo.machine.exec")
        self.assertEqual(action["input"]["machine_id"], "res_Test")
        cmd = action["input"]["command"]
        self.assertEqual(cmd.split()[:-1], ['"$HOME/.local/share/zo-tags/zo-tags"', "admin", "res_Test"])
        self.assertEqual(base64.urlsafe_b64decode(cmd.split()[-1]), body)
