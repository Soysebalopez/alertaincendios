"""Autorización de los crons para las funciones Python (`api/*.py`).

Gemelo de `src/lib/cron-auth.ts`: si cambia la regla en uno, cambia en el otro.

- `Authorization: Bearer <secret>`: la forma normal. Acepta `CRON_SECRET` y,
  durante una rotación, también `CRON_SECRET_NEXT`.
- `?secret=`: forma vieja, sólo con `CRON_SECRET` y sólo mientras queden jobs
  por pasar al encabezado. Cada uso deja un aviso (sin el valor) para saber
  cuándo se puede sacar.
"""
from __future__ import annotations

import hmac
import os
import urllib.parse
from http import HTTPStatus


def _env(name: str) -> str:
    return (os.environ.get(name) or "").strip()


def _matches(candidate: str, expected: list[str]) -> bool:
    got = candidate.encode("utf-8", "surrogateescape")
    # Lista y no generador: compara contra todos, sin cortar en el primero.
    return any([hmac.compare_digest(got, e.encode("utf-8")) for e in expected])


def is_authorized(target: str, headers) -> bool:
    """`target` es el `self.path` del handler; `headers`, su `self.headers`."""
    current, upcoming = _env("CRON_SECRET"), _env("CRON_SECRET_NEXT")
    if not current:
        return False

    scheme, _, token = (headers.get("Authorization") or "").partition(" ")
    if scheme.lower() == "bearer" and _matches(token.strip(), [s for s in (current, upcoming) if s]):
        return True

    url = urllib.parse.urlsplit(target)
    from_query = urllib.parse.parse_qs(url.query).get("secret", [""])[0]
    if from_query and _matches(from_query, [current]):
        print(f"[cron-auth] {url.path} usó la forma vieja, falta pasarlo al encabezado")
        return True
    return False


def log_request(handler, code="-", size="-") -> None:
    """Registro de acceso sin la query string.

    Se engancha en `log_request` y no en `log_message` a propósito: el runtime
    de Vercel pone su propio `log_message` por delante del de nuestra clase.
    """
    if isinstance(code, HTTPStatus):
        code = code.value
    path = (getattr(handler, "path", "") or "").split("?", 1)[0]
    handler.log_message('"%s %s" %s %s', handler.command or "-", path, str(code), str(size))
