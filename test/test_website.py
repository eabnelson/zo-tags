import base64
import importlib.util
import json
from pathlib import Path
import re
from types import SimpleNamespace
import unittest

spec = importlib.util.spec_from_file_location("website", Path(__file__).parents[1] / "site/main.py")
website = importlib.util.module_from_spec(spec)
spec.loader.exec_module(website)
website.MACHINE = "res_Test"
website.MACHINE_NAME = "Studio Mac"


class Website(unittest.IsolatedAsyncioTestCase):
    async def call(self, method="POST", path="/settings", *, visitor=True, headers=None, body=b'{"op":"list"}'):
        calls, sent = [], []
        def invoke(method, path, json_body):
            calls.append(json_body)
            return {"result": {"stdout": '{"revision":1}', "exit_code": 0}}
        scope = dict(method=method, path=path, state={"zo": SimpleNamespace(visitor=visitor, zo=SimpleNamespace(request=invoke))},
                     headers=headers if headers is not None else [(b"x-tags-request", b"3"), (b"content-type", b"application/json")])
        async def receive():
            return {"type": "http.request", "body": body}
        async def send(message):
            sent.append(message)
        await website.app(scope, receive, send)
        return sent[0]["status"], sent[-1]["body"], calls

    async def test_website_loads_without_waking_machine(self):
        status, body, calls = await self.call("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b'id="channels"', body)
        self.assertNotIn(b'id="chats"', body)
        self.assertEqual(calls, [])

    async def test_only_authenticated_settings_requests_reach_machine(self):
        for opts, status in [({"visitor": None}, 403), ({"headers": [(b"content-type", b"application/json")]}, 403), ({"body": b"{}"}, 400),
                             ({"body": b'{"op":"chat"}'}, 400), ({"body": b"x" * 2050}, 413), ({"path": "/elsewhere"}, 404)]:
            result = await self.call(**opts)
            self.assertEqual((result[0], result[2]), (status, []))

    async def test_page_settings_request_survives_website_gateway(self):
        _, page, _ = await self.call("GET", "/")
        header_block = re.search(rb'fetch\("/settings".*?headers: \{([^}]*)\}', page, re.S)[1]
        # The Zo Website gateway lowercases names and strips its reserved x-zo-* headers.
        headers = [(k.lower(), v) for k, v in re.findall(rb'"([^"]+)": "([^"]+)"', header_block)
                   if not k.lower().startswith(b"x-zo-")]
        status, body, _ = await self.call(headers=headers)
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["machineName"], "Studio Mac")

    async def test_fixed_command_preserves_data(self):
        body = json.dumps({"op":"save","name":"sample","route":"agent:res_A","revision":0}).encode()
        status, _, calls = await self.call(body=body)
        self.assertEqual(status, 200)
        action = calls[0]
        self.assertEqual(action["action"], "zo.machine.exec")
        self.assertEqual(action["input"]["machine_id"], "res_Test")
        cmd = action["input"]["command"]
        self.assertEqual(cmd.split()[:-1], ['"$HOME/.local/share/zo-tags/zo-tags"', "tag-admin", "res_Test"])
        self.assertEqual(base64.urlsafe_b64decode(cmd.split()[-1]), body)
