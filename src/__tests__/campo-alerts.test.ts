/**
 * Capa "campo y pastizal" (Seba, 28/9): fuera de las zonas de bosque, toda
 * Argentina, sin industrias, a ≤ 20 km y sólo fuegos intensos (a ≤ 12 km,
 * desde el 28/12, también más débiles), un aviso por incendio. La capa de
 * bosque no cambia.
 */
import { describe, it, expect } from "vitest";
import {
  esFocoDeCampo,
  selectCampoPairs,
  campoFireKey,
  posicionDeClave,
  yaAvisadoMismoIncendio,
  CAMPO_RADIUS_KM,
  CAMPO_MIN_FRP_MW,
  CAMPO_NEAR_RADIUS_KM,
  CAMPO_NEAR_MIN_FRP_MW,
} from "@/lib/campo-alerts";
import { isStaticHeatSource } from "@/lib/static-heat-sources";
import { FUENTES_FIJAS_ARCHIVO } from "@/lib/static-heat-sources-archivo";
import { PROVINCES } from "@/lib/argentina-cities";

// Un campo cerca de Bahía Blanca, lejos de sus dos sitios industriales.
const CAMPO = { latitude: -38.62, longitude: -62.1, frp: 25, acqDate: "2026-01-10" };
const VECINO = { chat_id: 1, lat: -38.7196, lng: -62.2724 };

describe("qué foco entra en la capa de campo", () => {
  it("🔴 un foco intenso fuera de bosque, lejos de industrias: sí", () => {
    expect(esFocoDeCampo(CAMPO)).toBe(true);
  });
  it("🔴 un foco en zona de bosque: NO — lo sigue avisando la capa de bosque, como siempre", () => {
    expect(esFocoDeCampo({ ...CAMPO, forestZone: "yungas" })).toBe(false);
  });
  it("🔴 un foco débil (FRP ≤ piso más bajo): no, esté donde esté", () => {
    expect(esFocoDeCampo({ ...CAMPO, frp: CAMPO_NEAR_MIN_FRP_MW })).toBe(false);
    expect(esFocoDeCampo({ ...CAMPO, frp: 3 })).toBe(false);
  });
  it("🔴 una industria (acería de San Nicolás, la fuente fija más activa del país): no", () => {
    const [lat, lng] = FUENTES_FIJAS_ARCHIVO[0];
    expect(esFocoDeCampo({ ...CAMPO, latitude: lat, longitude: lng, frp: 80 })).toBe(false);
  });
  it("el polo de Ingeniero White sigue fuera (lista de Bahía, WHI-907)", () => {
    expect(isStaticHeatSource(-38.7752, -62.289)).toBe(true);
  });
});

describe("las ciudades quedan incluidas", () => {
  it("🔴 ningún centro de las 79 ciudades cae dentro de una fuente fija", () => {
    const tapadas = PROVINCES.flatMap((p) => p.cities).filter((c) => isStaticHeatSource(c.lat, c.lng));
    expect(tapadas.map((c) => c.name)).toEqual([]);
  });
  it("la lista nacional existe y cubre todo el país (no sólo Bahía)", () => {
    expect(FUENTES_FIJAS_ARCHIVO.length).toBeGreaterThan(300);
    const lats = FUENTES_FIJAS_ARCHIVO.map(([lat]) => lat);
    expect(Math.min(...lats)).toBeLessThan(-45); // Patagonia sur
    expect(Math.max(...lats)).toBeGreaterThan(-28); // Norte
  });
});

describe("a quién se le avisa", () => {
  it("🔴 a ≤ 20 km sí; a más, no", () => {
    const cerca = selectCampoPairs([CAMPO], [VECINO]);
    expect(cerca).toHaveLength(1);
    expect(cerca[0].distKm).toBeLessThanOrEqual(CAMPO_RADIUS_KM);
    const lejos = { ...VECINO, lat: -39.2 }; // ~50 km al sur
    expect(selectCampoPairs([CAMPO], [lejos])).toEqual([]);
  });
  it("🔴 viene prendida para todos: sin valor cargado también avisa", () => {
    expect(selectCampoPairs([CAMPO], [{ ...VECINO, campo_enabled: null }])).toHaveLength(1);
    expect(selectCampoPairs([CAMPO], [{ ...VECINO, campo_enabled: undefined }])).toHaveLength(1);
  });
  it("🔴 quien la apagó con /campo no recibe nada", () => {
    expect(selectCampoPairs([CAMPO], [{ ...VECINO, campo_enabled: false }])).toEqual([]);
  });
});

describe("cuánta potencia se pide según la distancia (28/12)", () => {
  // Un foco justo al norte de VECINO, a `km` de distancia, lejos de industrias.
  const KM_POR_GRADO = (6371 * Math.PI) / 180;
  const avisa = (km: number, frp: number) =>
    selectCampoPairs([{ ...CAMPO, latitude: VECINO.lat + km / KM_POR_GRADO, longitude: VECINO.lng, frp }], [VECINO])
      .length === 1;

  it("🔴 los valores elegidos: 15 MW a 20 km y 7 MW a 12 km", () => {
    expect([CAMPO_MIN_FRP_MW, CAMPO_RADIUS_KM]).toEqual([15, 20]);
    expect([CAMPO_NEAR_MIN_FRP_MW, CAMPO_NEAR_RADIUS_KM]).toEqual([7, 12]);
  });
  it("🔴 a ≤ 12 km avisa por encima de 7 MW; con 7 justos, no", () => {
    expect(avisa(11.9, 7.1)).toBe(true);
    expect(avisa(11.9, 7)).toBe(false);
  });
  it("🔴 pasando los 12 km el piso sigue en 15 MW", () => {
    expect(avisa(12.1, 7.1)).toBe(false);
    expect(avisa(12.1, 15)).toBe(false);
    expect(avisa(12.1, 15.1)).toBe(true);
  });
  it("🔴 el radio máximo sigue en 20 km, por más intenso que sea", () => {
    expect(avisa(19.9, 15.1)).toBe(true);
    expect(avisa(20.1, 80)).toBe(false);
  });
  it("🔴 el incendio del autódromo de Bahía (27/12, 7,751 MW a 9,4 km) avisa", () => {
    const autodromo = { latitude: -38.682, longitude: -62.175, frp: 7.751, acqDate: "2026-12-27" };
    const pares = selectCampoPairs([autodromo], [VECINO]);
    expect(pares).toHaveLength(1);
    expect(pares[0].distKm).toBeCloseTo(9.4, 1);
  });
  it("🔴 una industria cercana (polo de Ingeniero White, a ~6 km) no avisa, con 8 ni con 80 MW", () => {
    const polo = { ...CAMPO, latitude: -38.7752, longitude: -62.289 };
    expect(selectCampoPairs([{ ...polo, frp: 8 }, { ...polo, frp: 80 }], [VECINO])).toEqual([]);
  });
  it("🔴 un foco de bosque cercano no pasa a la capa de campo", () => {
    expect(selectCampoPairs([{ ...CAMPO, frp: 8, forestZone: "yungas" }], [VECINO])).toEqual([]);
  });
});

describe("un aviso por incendio", () => {
  it("la clave lleva prefijo propio y se puede leer de vuelta", () => {
    const key = campoFireKey(CAMPO);
    expect(key.startsWith("c:")).toBe(true);
    expect(posicionDeClave(key)).toEqual({ lat: -38.62, lng: -62.1 });
    expect(posicionDeClave("-38.620_-62.100_2026-01-10")).toBeNull(); // una clave de bosque
  });
  it("🔴 otra detección a ≤ 2 km del mismo incendio no se vuelve a avisar", () => {
    const recientes = [campoFireKey(CAMPO)];
    expect(yaAvisadoMismoIncendio({ ...CAMPO, latitude: -38.63 }, recientes)).toBe(true); // ~1,1 km
  });
  it("un foco a más de 2 km es otro incendio: se avisa", () => {
    const recientes = [campoFireKey(CAMPO)];
    expect(yaAvisadoMismoIncendio({ ...CAMPO, latitude: -38.68 }, recientes)).toBe(false); // ~6,7 km
  });
  it("las claves de bosque no cuentan como avisos de campo", () => {
    expect(yaAvisadoMismoIncendio(CAMPO, ["-38.620_-62.100_2026-01-10"])).toBe(false);
  });
});
