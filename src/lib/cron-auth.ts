import { timingSafeEqual } from "node:crypto";

/**
 * Verificación de autorización para endpoints de cron. Gemelo en Python para
 * `api/*.py`: `cron_auth/__init__.py`. Si cambia la regla en uno, cambia en
 * el otro.
 *
 *  - `Authorization: Bearer <secret>`: la forma normal. Acepta `CRON_SECRET`
 *    y, durante una rotación, también `CRON_SECRET_NEXT`. Así el secret se
 *    cambia sin que ningún job reciba un 401 en el medio.
 *  - `?secret=...`: forma vieja, sólo con `CRON_SECRET` y sólo mientras queden
 *    jobs por pasar al encabezado. Las direcciones terminan en registros; un
 *    encabezado, no. Cada uso deja un aviso (sin el valor) para saber cuándo
 *    se puede sacar.
 *
 * Usa `timingSafeEqual` para evitar timing attacks. El `===` directo
 * permite a un atacante, con suficientes muestras, inferir el secret
 * carácter por carácter midiendo latencia diferencial — V8 hace short-circuit
 * en el primer byte distinto. La diferencia real es sub-millisegundo y queda
 * mayormente amortizada por la CDN de Vercel, pero es trivial cerrarlo.
 *
 * Si `CRON_SECRET` no está seteado el helper devuelve `false`, lo que asegura
 * que un mal deploy no abre los endpoints (fail-closed).
 */
export function isCronAuthorized(request: Request): boolean {
  // trim: un encabezado no puede llevar espacios ni saltos de línea al final,
  // y una variable pegada en Vercel sí.
  const current = process.env.CRON_SECRET?.trim();
  if (!current) return false;
  const upcoming = process.env.CRON_SECRET_NEXT?.trim();

  const fromHeader = request.headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (safeEquals(fromHeader, current) || (upcoming && safeEquals(fromHeader, upcoming))) {
    return true;
  }

  const url = new URL(request.url);
  if (safeEquals(url.searchParams.get("secret"), current)) {
    console.warn(`[cron-auth] ${url.pathname} usó la forma vieja, falta pasarlo al encabezado`);
    return true;
  }
  return false;
}

function safeEquals(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate) return false;
  const candidateBuf = Buffer.from(candidate, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  // timingSafeEqual exige misma length — si difieren devolvemos false sin
  // exponer el largo del secret por short-circuit.
  if (candidateBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(candidateBuf, expectedBuf);
}
