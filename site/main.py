"""HTTP entry point for the protected Zo Tags workspace Website."""
import base64
import json
from pathlib import Path
import re

ROOT = Path(__file__).parent
MACHINE = "__MACHINE_ID__"
MACHINE_NAME = "__MACHINE_NAME__"


async def respond(send, status, data, mime=b"application/json"):
    body = data if isinstance(data, bytes) else json.dumps(data).encode()
    await send({"type": "http.response.start", "status": status, "headers": [
        (b"content-type", mime), (b"cache-control", b"private, no-store"),
        (b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer"),
        (b"content-security-policy", b"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
    ]})
    await send({"type": "http.response.body", "body": body})


async def app(scope, receive, send):
    ctx = scope["state"]["zo"]
    if not ctx.visitor:
        return await respond(send, 403, {"error": "Sign in to the Zo workspace."})
    path, method = scope["path"], scope["method"]
    if (method, path) == ("GET", "/"):
        return await respond(send, 200, (ROOT / "index.html").read_bytes(), b"text/html; charset=utf-8")
    if (method, path) != ("POST", "/settings"):
        return await respond(send, 404, {"error": "Unknown route."})
    headers = dict(scope["headers"])
    # A cross-origin form cannot supply this header. We expose no CORS grants.
    if headers.get(b"x-tags-request") in (b"1", b"2"):
        return await respond(send, 409, {"error": "A new version of zo-tags is live. Reload this browser tab."})
    if headers.get(b"x-tags-request") != b"3" or headers.get(b"content-type") != b"application/json":
        return await respond(send, 403, {"error": "Open the Zo Tags website to change settings."})
    body = bytearray()
    while True:
        part = await receive()
        if part["type"] != "http.request":
            return
        body.extend(part.get("body", b""))
        if len(body) > 2048:
            return await respond(send, 413, {"error": "Settings request is too large."})
        if not part.get("more_body"):
            break
    try:
        payload = json.loads(body)
        if not isinstance(payload, dict) or payload.get("op") not in ("list", "save", "remove"):
            raise ValueError()
    except (ValueError, UnicodeError):
        return await respond(send, 400, {"error": "Invalid settings request."})
    # The command name, executable path and machine are fixed by setup. The
    # only visitor data crossing the shell is a single base64url argument.
    if not re.fullmatch(r"res_[a-zA-Z0-9]+", MACHINE):
        return await respond(send, 500, {"error": "Invalid machine binding."})
    encoded = base64.urlsafe_b64encode(body).decode("ascii")
    cmd = f'"$HOME/.local/share/zo-tags/zo-tags" tag-admin {MACHINE} {encoded}'
    try:
        result = ctx.zo.request("POST", "/zo-system-api/v1/invoke", json_body={
            "action": "zo.machine.exec", "options": {"version": 1},
            "input": {"machine_id": MACHINE, "command": cmd, "timeout_sec": 15}
        })["result"]
        if result["exit_code"] != 0:
            raise ValueError("unavailable")
        data = json.loads(result["stdout"])
        if "error" not in data:
            data["machineName"] = MACHINE_NAME
    except Exception:
        return await respond(send, 503, {"error": "Machine unavailable. Check its Zo connection and the Website Function’s machine grant."})
    return await respond(send, 409 if "error" in data else 200, data)
