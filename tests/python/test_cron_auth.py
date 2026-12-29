"""cron_auth: quién entra a las funciones Python y qué queda en el registro.

Las pruebas de `api/*.py` leen el código en vez de importarlo: importar pide
boto3 y xarray, que requirements-dev.txt no trae.
"""
import ast
import http.client
import json
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

import cron_auth

ROOT = Path(__file__).resolve().parents[2]
ENDPOINTS = sorted((ROOT / "api").glob("*.py"))
CURRENT = "clave-actual-de-prueba"
UPCOMING = "clave-que-viene-de-prueba"


@pytest.fixture(autouse=True)
def _env(monkeypatch):
    monkeypatch.setenv("CRON_SECRET", CURRENT)
    monkeypatch.delenv("CRON_SECRET_NEXT", raising=False)


def bearer(value):
    return {"Authorization": f"Bearer {value}"}


def test_header_accepts_only_the_current_secret():
    assert cron_auth.is_authorized("/api/x", bearer(CURRENT))
    assert cron_auth.is_authorized("/api/x", {"Authorization": f"bearer {CURRENT}"})
    assert not cron_auth.is_authorized("/api/x", bearer("otra"))
    assert not cron_auth.is_authorized("/api/x", bearer(UPCOMING))
    assert not cron_auth.is_authorized("/api/x", {"Authorization": CURRENT})
    assert not cron_auth.is_authorized("/api/x", bearer(""))
    assert not cron_auth.is_authorized("/api/x", {})


def test_during_a_rotation_both_secrets_work_in_the_header(monkeypatch):
    monkeypatch.setenv("CRON_SECRET_NEXT", UPCOMING)
    assert cron_auth.is_authorized("/api/x", bearer(CURRENT))
    assert cron_auth.is_authorized("/api/x", bearer(UPCOMING))
    assert not cron_auth.is_authorized(f"/api/x?secret={UPCOMING}", {})


def test_closed_without_the_env_var(monkeypatch):
    monkeypatch.setenv("CRON_SECRET", " ")
    monkeypatch.setenv("CRON_SECRET_NEXT", UPCOMING)
    assert not cron_auth.is_authorized("/api/x", bearer(UPCOMING))
    assert not cron_auth.is_authorized("/api/x?secret=", bearer(""))


def test_a_pasted_newline_in_the_env_var_is_ignored(monkeypatch):
    monkeypatch.setenv("CRON_SECRET", f"{CURRENT}\n")
    assert cron_auth.is_authorized("/api/x", bearer(CURRENT))


def test_a_non_ascii_header_is_rejected_without_raising():
    assert not cron_auth.is_authorized("/api/x", bearer("ñandú"))


def test_the_old_form_works_and_warns_without_the_value(capsys):
    assert cron_auth.is_authorized(f"/api/x?secret={CURRENT}", {})
    out = capsys.readouterr().out
    assert "/api/x" in out
    assert CURRENT not in out


class VercelBase(BaseHTTPRequestHandler):
    """Como `BaseHandler` en vercel_runtime/vc_init.py (0.29.0): trae su propio
    log_message y va primero en la herencia."""

    lines: list[str] = []

    def log_message(self, format, *args):
        VercelBase.lines.append(format % args)


def test_the_access_log_drops_the_query_string_under_the_vercel_runtime():
    class handler(BaseHTTPRequestHandler):
        def log_request(self, code="-", size="-"):
            cron_auth.log_request(self, code, size)

        def do_GET(self):
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

    class Handler(VercelBase, handler):
        pass

    VercelBase.lines.clear()
    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.handle_request, daemon=True).start()
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=5)
    conn.request("GET", f"/api/x?secret={CURRENT}")
    assert conn.getresponse().status == 200
    conn.close()
    server.server_close()
    assert VercelBase.lines == ['"GET /api/x" 200 -']


@pytest.mark.parametrize("path", ENDPOINTS, ids=lambda p: p.name)
def test_every_python_endpoint_uses_cron_auth(path):
    handler = next(
        n for n in ast.parse(path.read_text()).body if isinstance(n, ast.ClassDef) and n.name == "handler"
    )
    methods = {n.name: ast.unparse(n) for n in handler.body if isinstance(n, ast.FunctionDef)}
    assert "cron_auth.log_request(self, code, size)" in methods["log_request"]
    assert "if not cron_auth.is_authorized(self.path, self.headers):" in methods["do_GET"]


def test_vercel_ships_cron_auth_with_every_python_endpoint():
    functions = json.loads((ROOT / "vercel.json").read_text())["functions"]
    assert {ROOT / name for name in functions} == set(ENDPOINTS)
    assert not any("cron_auth" in conf["excludeFiles"] for conf in functions.values())
