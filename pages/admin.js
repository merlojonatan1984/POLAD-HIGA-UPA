import React, { useState, useEffect, useRef } from 'react'
import { useRouter } from 'next/router'
// Paso 6b (seguridad): antes esto importaba lib/supabase (cliente que
// habla DIRECTO con la base usando la clave pública/anon, visible en el
// navegador). Ahora importa lib/supabaseAdminProxy, que imita la misma
// forma de escribir (.from().select().eq()...) pero manda cada pedido a
// /api/admin-db, que es quien de verdad habla con la base, con la clave
// de servicio (nunca pública) y exigiendo una sesión de administrador
// válida. No hizo falta tocar ninguno de los lugares de este archivo que
// usan "supabase.from(...)" — solo esta línea.
import { supabase } from '../lib/supabaseAdminProxy'
import FirmaEditorModal from '../components/FirmaEditorModal'
import { infoDiaEspecial } from '../lib/feriadosArgentina'

function _detectLugar() {
  try { if (process.env.NEXT_PUBLIC_LUGAR && ['HIGA','UPA','MODULAR'].includes(process.env.NEXT_PUBLIC_LUGAR)) return process.env.NEXT_PUBLIC_LUGAR } catch(e) {}
  if (typeof window === 'undefined') return 'HIGA'
  const h = window.location.hostname
  if (h === 'polad-modular.vercel.app' || h.includes('polad-modular')) return 'MODULAR'
  if (h === 'polad-higa-upa.vercel.app') return 'UPA'
  return 'HIGA'
}
// APP_LUGAR se recalcula en cliente via useEffect — ver hook useLugar en AdminApp
const APP_LUGAR = _detectLugar()
// Recordatorio de disponibilidad (botón "Recordar por WhatsApp" en Disponibilidad).
// Para cambiar el día/horario límite, se edita SOLO esta línea.
const RECORDATORIO_LIMITE = 'hoy martes 15 de diciembre, de 08:00 a 11:00 hs'
const SECTORES_POR_LUGAR = {
  'HIGA': ['Salud Mental', 'Giratoria', 'Llaves', 'Guardia', 'Estacionamiento', 'Rondin Externo'],
  'UPA': ['UPA'],
  'MODULAR': ['Modular']
}

// ── Chequeo de cruce de horario entre lugares, reutilizable tanto por
// Asignación rápida como por la edición manual de un turno individual ──
function lugarDeSectorGlobal(sector) {
  if (SECTORES_POR_LUGAR['MODULAR'].includes(sector)) return 'MODULAR'
  if (SECTORES_POR_LUGAR['UPA'].includes(sector)) return 'UPA'
  return 'HIGA'
}
const MIN_DIA_G = 24 * 60
function rangoTurnoGlobal(dia, turno, lugar) {
  const base = (dia - 1) * MIN_DIA_G
  if (lugar === 'MODULAR') {
    if (turno === 'm') return [base + 8 * 60, base + 16 * 60]
    if (turno === 't') return [base + 16 * 60, base + 24 * 60]
    return [base + MIN_DIA_G, base + MIN_DIA_G + 8 * 60] // noche real: 23:59 día X -> 08:00 día X+1
  }
  return turno === 'd' ? [base + 8 * 60, base + 20 * 60] : [base + 20 * 60, base + MIN_DIA_G + 8 * 60]
}
function seSuperponenGlobal(a, b) { return a[0] < b[1] && b[0] < a[1] }
// Normaliza un legajo para comparar entre tablas sin que un espacio de más o una
// diferencia de mayúsculas/minúsculas rompa la comparación (p.ej. "340741 " vs "340741").
// Normalización ÚNICA de legajos (idéntica a polad_norm_legajo() de la base): quita TODO espacio, tabulación, salto de línea y carácter
// invisible (espacio sin separación, ancho cero, marca de orden de bytes, etc.) y pasa a mayúsculas.
function normLegajo(x) { return x === null || x === undefined ? '' : String(x).replace(/[\s\u0000-\u001F\u007F\u00A0\u1680\u180E\u2000-\u200F\u2028\u2029\u202F\u205F\u2060\uFEFF]/g, '').toUpperCase() }
// ── Cantidad fija ORDINARIA (solo HIGA) ──
// Dos modalidades dentro de «Cantidad fija» (columna `modalidad` de efectivo_objetivo_fijo):
//  · 'especial'  : la de siempre (prioridad, excepción de descanso). Es el valor de todo lo ya guardado.
//  · 'ordinaria' : objetivo mensual permanente, SIN prioridad, SIN excepciones de descanso, sin obligación de completar.
// La ordinaria solo se aplica en HIGA y desde FIJA_ORD_DESDE (antes de esa fecha se ignora: el objetivo sigue siendo el del mes anterior).
const FIJA_ORD_DESDE = { anio: 2027, mes: 1 }
function esFijaOrdinaria(r) { return !!r && r.modalidad === 'ordinaria' }
// Máximo de guardias de un efectivo en el destino en el mes: tope de 180 hs / horas por guardia (HIGA y UPA 12 hs → 15; MODULAR 8 hs → 22).
const MAX_OBJETIVO = APP_LUGAR === 'MODULAR' ? Math.floor(180 / 8) : Math.floor(180 / 12)   // HIGA 15, UPA 15, MODULAR 22
function fijaOrdinariaVigente(mes, anio) {
  return (Number(anio) > FIJA_ORD_DESDE.anio || (Number(anio) === FIJA_ORD_DESDE.anio && Number(mes) >= FIJA_ORD_DESDE.mes))
}
// ══════════════════════════════════════════════════════════════════════════════════════════════
// REGLAS DEFINITIVAS DE DESCANSO Y CADENAS DE SERVICIO (desde enero 2027 inclusive)
//  · Entre destinos DIFERENTES se puede pasar de una guardia a otra sin descanso (salvo el máximo de servicio consecutivo).
//  · Dentro del MISMO destino se mantienen las 12 hs de descanso (salvo excepciones especiales autorizadas).
//  · Nunca dos guardias superpuestas en horario real (si una termina justo cuando empieza la otra, no hay superposición).
//  · Máximo ABSOLUTO de 24 hs consecutivas sumando HIGA + UPA + MODULAR (vale para TODOS, incluso especiales/24hs/dobles).
//  · Después de 24 hs consecutivas, 12 hs de descanso obligatorio antes de cualquier guardia en cualquier destino.
//  · Se calculan las cadenas COMPLETAS (guardias anteriores, posteriores, de esta misma operación, mes anterior/siguiente y
//    cambio de año), no pares de guardias.
// Horario de MODULAR unificado en una sola función (rangoTurnoGlobal): mañana 08-16, tarde 16-24, noche 24-08 (el fin de la
// tarde y el comienzo de la noche coinciden exactamente en el minuto 24:00: sin minuto ficticio de descanso ni de superposición).
// Antes de enero 2027 todo esto se ignora y el sistema se comporta como siempre.
// ══════════════════════════════════════════════════════════════════════════════════════════════
const REGLAS_DEF_DESDE = { anio: 2027, mes: 1 }
function reglasDefinitivasVigentes(mes, anio) {
  return Number(anio) > REGLAS_DEF_DESDE.anio || (Number(anio) === REGLAS_DEF_DESDE.anio && Number(mes) >= REGLAS_DEF_DESDE.mes)
}
const MAX_CADENA_MIN = 24 * 60
const DESCANSO_POST_CADENA_MIN = 12 * 60
const DESCANSO_MISMO_DESTINO_MIN = 12 * 60
// intervalos: [{ s, e, lugar }] en minutos absolutos. Devuelve un Map clave -> cantidad con las violaciones que existen en esa lista
// (se cuentan repeticiones: dos violaciones idénticas son dos). Mismo criterio que polad_violaciones() de la base.
function violacionesDeReglas(intervalos) {
  const v = new Map()
  const add = k => v.set(k, (v.get(k) || 0) + 1)
  const L = [...intervalos].sort((a, b) => a.s - b.s || a.e - b.e)
  for (let i = 0; i < L.length; i++) {
    for (let j = i + 1; j < L.length && L[j].s < L[i].e; j++) add(`sup:${L[i].s}-${L[i].e}:${L[j].s}-${L[j].e}`)
  }
  let i = 0
  while (i < L.length) {
    let fin = L[i].e, j = i + 1
    while (j < L.length && L[j].s <= fin) { fin = Math.max(fin, L[j].e); j++ }   // contiguas (o superpuestas): una misma cadena
    const largo = fin - L[i].s
    if (largo > MAX_CADENA_MIN) add(`cad:${L[i].s}:${largo}`)
    if (largo >= MAX_CADENA_MIN && j < L.length && L[j].s - fin < DESCANSO_POST_CADENA_MIN) add(`post:${fin}:${L[j].s}`)
    i = j
  }
  return v
}
function describirViolacion(k) {
  const [tipo, a, b] = k.split(':')
  if (tipo === 'sup') return 'se superpondría en horario real con otra guardia suya'
  if (tipo === 'cad') return `formaría una cadena de ${Math.round(Number(b) / 60)} hs seguidas (el máximo es 24 hs sumando los tres destinos)`
  return 'no respetaría las 12 hs de descanso obligatorio después de 24 hs seguidas'
}
function tipoViolacion(k) { const t = k.split(':')[0]; return t === 'sup' ? 'superposicion' : t === 'cad' ? 'cadena' : 'descanso_post' }
// ¿Se puede agregar `candidatos` a `existentes` sin crear NINGUNA violación nueva? (lo ya existente no se juzga)
function reglaAbsolutaOk(existentes, candidatos, opts) {
  const antes = violacionesDeReglas(existentes)
  const despues = violacionesDeReglas([...existentes, ...candidatos])
  const excepcionCadena = !!(opts && opts.excepcionCadena)   // solo la confirma el administrador a mano, guardia por guardia
  for (const [k, n] of despues) if (n > (antes.get(k) || 0)) {
    if (excepcionCadena && (k.startsWith('cad:') || k.startsWith('post:'))) continue   // la superposición ('sup:') NUNCA se saltea
    return { ok: false, motivo: describirViolacion(k), tipo: tipoViolacion(k) }
  }
  return { ok: true }
}
// Tope ABSOLUTO de 180 hs por mes sumando los tres destinos (HIGA y UPA 12 hs por guardia, MODULAR 8 hs). Vale para todas las modalidades.
const HORAS_TOPE_MES = 180
function horasDeLugarG(lugar) { return lugar === 'MODULAR' ? 8 : 12 }
function horasMesDePersona(ventana, legajo, idExcluir) {
  const k = normLegajo(legajo); let h = 0
  ;(ventana.act || []).forEach(o => {
    if (normLegajo(o.legajo) !== k) return
    if (idExcluir != null && o.id === idExcluir) return
    h += horasDeLugarG(lugarDeSectorGlobal(o.sector))
  })
  return h
}
function motivoTope(horasActuales, horasCandidata) {
  return `superaría el tope de ${HORAS_TOPE_MES} hs mensuales sumando los tres destinos (tiene ${horasActuales} hs y esta guardia suma ${horasCandidata} hs)`
}

// Mismo destino (solo HIGA/UPA, turnos de 12 hs): 12 hs entre el fin de una guardia y el inicio de la siguiente. margen=0 en las excepciones.
function descansoMismoDestinoOk(existentes, candidatos, lugar, margen) {
  if (lugar === 'MODULAR') return { ok: true }
  const viol = lista => {
    const mismo = lista.filter(x => x.lugar === lugar).sort((a, b) => a.s - b.s)
    const out = new Map()
    for (let i = 1; i < mismo.length; i++) { const gap = mismo[i].s - mismo[i - 1].e; if (gap >= 0 && gap < margen) { const k = `mis:${mismo[i - 1].e}:${mismo[i].s}`; out.set(k, (out.get(k) || 0) + 1) } }
    return out
  }
  const antes = viol(existentes), despues = viol([...existentes, ...candidatos])
  for (const [k, n] of despues) if (n > (antes.get(k) || 0)) return { ok: false, motivo: `quedaría a menos de ${Math.round(margen / 60)} hs de descanso respecto de otra guardia suya en ${lugar}`, tipo: 'descanso_mismo' }
  return { ok: true }
}
// Lee (con control de error) las guardias de los TRES destinos del mes anterior, del mes y del siguiente. Una lectura fallida NUNCA
// se interpreta como "no hay guardias": devuelve { error } y quien la llama debe detenerse sin guardar nada.
async function leerTurnosVentana(mes, anio) {
  const m = Number(mes), a = Number(anio)
  const ant = m === 1 ? { mes: 12, anio: a - 1 } : { mes: m - 1, anio: a }
  const sig = m === 12 ? { mes: 1, anio: a + 1 } : { mes: m + 1, anio: a }
  const q = (mm, aa) => supabase.from('turnos').select('id, legajo, dia, turno, sector').eq('mes', mm).eq('anio', aa).limit(10000)
  const [rAnt, rAct, rSig] = await Promise.all([q(ant.mes, ant.anio), q(m, a), q(sig.mes, sig.anio)])
  const e = [rAnt, rAct, rSig].find(r => r && r.error)
  if (e) return { error: e.error.message || String(e.error) }
  const diasAnt = new Date(ant.anio, ant.mes, 0).getDate(), diasAct = new Date(a, m, 0).getDate()
  return { ant: rAnt.data || [], act: rAct.data || [], sig: rSig.data || [], desfaseAnt: -diasAnt, desfaseSig: diasAct }
}
// Intervalos de UNA persona (por legajo normalizado) en la ventana de tres meses, con id para poder excluir una guardia que se está editando.
function intervalosDePersona(ventana, legajo, idExcluir) {
  const k = normLegajo(legajo), out = []
  const meter = (rows, desfase) => (rows || []).forEach(o => {
    if (normLegajo(o.legajo) !== k) return
    if (idExcluir != null && o.id === idExcluir) return
    const lug = lugarDeSectorGlobal(o.sector)
    const r = rangoTurnoGlobal(parseInt(o.dia) + desfase, o.turno, lug)
    out.push({ s: r[0], e: r[1], lugar: lug, id: o.id, dia: parseInt(o.dia) + desfase })   // dia = fecha de PLANILLA (la noche de MODULAR 24:00–08:00 pertenece a la fecha en que empieza)
  })
  meter(ventana.ant, ventana.desfaseAnt); meter(ventana.act, 0); meter(ventana.sig, ventana.desfaseSig)
  return out
}
function textoCruce(c) {
  if (c.errorLectura) return `no se pudo leer la base para validar la guardia (${c.errorLectura}). No se guardó nada`
  if (c.motivo) return `esta guardia ${c.motivo}`
  return `ya tiene un turno "${c.turno}" en ${c.lugar} el día ${c.dia} (${c.sector}), que se superpone en horario real con este turno`
}
// FORZADO MANUAL, SOLO POR EXCEPCIÓN Y SOLO SI EL ADMINISTRADOR LO CONFIRMA, guardia por guardia, en operaciones MANUALES:
//   · descanso de 12 hs del MISMO destino (HIGA / UPA);
//   · límite de 24 hs seguidas y 12 hs de descanso posteriores a 24 hs (sumando los tres destinos), salvo en el intercambio.
// NUNCA se saltean: la superposición en horario real, el tope de 180 hs ni la disponibilidad. Las herramientas automáticas
// (Asignar todos, Completar día, asignación rápida) NO usan jamás estas excepciones.
// `evaluar(ex)` vuelve a evaluar TODAS las demás reglas con las excepciones ya otorgadas y devuelve otro bloqueo o null.
// Devuelve { cruce, ex }: `cruce` es el bloqueo que queda (null = se puede guardar) y `ex.cadena` indica si hay que guardar por la vía de excepción.
async function resolverForzados(cruce, nombre, accion, evaluar, permitirCadena) {
  const ex = { descanso: false, cadena: false }
  let actual = cruce
  for (let vuelta = 0; vuelta < 3; vuelta++) {
    if (!actual || actual.errorLectura) break
    let texto = null
    if (actual.tipo === 'descanso_mismo' && !ex.descanso) {
      texto = `⚠ DESCANSO DE 12 HS — ${nombre} ${textoCruce(actual)}.\n\nEs la regla de 12 hs entre guardias del mismo destino.\n\n¿${accion} IGUAL, POR EXCEPCIÓN?\n\nSolo se saltea esa regla para ESTA guardia. Siguen bloqueadas las superposiciones, las 24 hs seguidas, el descanso de 12 hs tras 24 hs y el tope de 180 hs.\n\nAceptar = ${accion} igual · Cancelar = no se guarda nada.`
    } else if ((actual.tipo === 'cadena' || actual.tipo === 'descanso_post') && permitirCadena && !ex.cadena) {
      texto = `⚠ EXCEPCIÓN A LAS 24 HS — ${nombre} ${textoCruce(actual)}.\n\nEs el límite de 24 hs seguidas y el descanso de 12 hs que sigue a 24 hs (sumando los tres destinos).\n\n¿${accion} IGUAL, POR EXCEPCIÓN?\n\nSolo se saltea esa regla para ESTA guardia. Siguen bloqueadas las superposiciones y el tope de 180 hs.\n\nAceptar = ${accion} igual · Cancelar = no se guarda nada.`
    } else break
    if (!confirm(texto)) return { cruce: actual, ex: null }
    if (actual.tipo === 'descanso_mismo') ex.descanso = true; else ex.cadena = true
    actual = await evaluar(ex)
  }
  return { cruce: actual, ex }
}
// ═════ VIGÍA ENTRE DESTINOS ═════
// Mira SIEMPRE los tres destinos (por legajo normalizado, mes anterior / actual / siguiente) y distingue:
//  · coincidencias COMPATIBLES (mismo día en otro destino, sin superposición ni exceso): solo se AVISA, nunca bloquea;
//  · INCOMPATIBLES: superposición, más de 24 hs seguidas, falta de las 12 hs de descanso posteriores a 24 hs, tope de 180 hs: se BLOQUEA.
function hhmmG(min, esFin) {
  const m = ((min % MIN_DIA_G) + MIN_DIA_G) % MIN_DIA_G
  if (esFin && m === 0) return '24:00'
  return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0')
}
function textoHorarioG(iv) { return `${iv.lugar} ${(iv.lugar === 'MODULAR' && iv.s % MIN_DIA_G === 0) ? '24:00' : hhmmG(iv.s, false)} a ${hhmmG(iv.e, true)}` }
// Cadena (guardias pegadas o superpuestas) que contiene a `cand` dentro de `lista` (que ya debe incluir a cand). Devuelve { ini, fin, horas }.
function cadenaQueContiene(lista, cand) {
  const L = [...lista].sort((a, b) => a.s - b.s || a.e - b.e)
  let i = 0
  while (i < L.length) {
    let ini = L[i].s, fin = L[i].e, j = i + 1, contiene = (L[i] === cand)
    while (j < L.length && L[j].s <= fin) { fin = Math.max(fin, L[j].e); if (L[j] === cand) contiene = true; j++ }
    if (contiene) return { ini, fin, horas: (fin - ini) / 60 }
    i = j
  }
  return { ini: cand.s, fin: cand.e, horas: (cand.e - cand.s) / 60 }
}
// Aviso informativo para una guardia candidata VÁLIDA que coincide en fecha (o queda pegada) con guardias de la misma persona en OTROS destinos.
// propios: intervalos de la persona (sin la guardia que se está evaluando). Devuelve null si no hay coincidencia.
// CRITERIO ÚNICO de coincidencia del vigía (lo usan el aviso automático y el informe «Revisar cruces», así que no pueden discrepar ni depender del orden):
// cada guardia se asocia con las FECHAS que le corresponden = su fecha de planilla (la noche de MODULAR 24:00–08:00 es de la fecha en que empieza) y cada día
// calendario que toca en horario real (una noche de 20:00 a 08:00 toca la fecha en que empieza y la siguiente). Dos guardias de DISTINTO destino coinciden
// si comparten alguna fecha. La numeración es absoluta dentro de la ventana de tres meses (mes anterior, actual y siguiente; también en cambios de año).
function fechasVigiaG(iv) {
  const out = new Set()
  if (iv.dia != null) out.add(iv.dia)
  for (let k = Math.floor(iv.s / MIN_DIA_G) + 1; k <= Math.floor((iv.e - 1) / MIN_DIA_G) + 1; k++) out.add(k)
  return out
}
function coincidenVigiaG(a, b) {
  if (a.lugar === b.lugar) return false
  const fb = fechasVigiaG(b)
  for (const f of fechasVigiaG(a)) if (fb.has(f)) return true
  return false
}
function vigiaAvisoPara(propios, cand, dia) {
  const candV = { s: cand.s, e: cand.e, lugar: cand.lugar, dia }
  const otros = propios.filter(o => !(o.s < cand.e && cand.s < o.e) && coincidenVigiaG(o, candV))
  if (!otros.length) return null
  const c = { s: cand.s, e: cand.e, lugar: cand.lugar }
  const cadena = cadenaQueContiene([...propios, c], c)
  const lugares = [...new Set(otros.map(o => o.lugar))]
  const contiguo = otros.some(o => o.e === c.s || o.s === c.e || (cadena.fin - cadena.ini) / 60 > (c.e - c.s) / 60)
  let texto = `AVISO: Este efectivo también presta servicio en ${lugares.join(' y ')} durante esta fecha (${otros.map(textoHorarioG).join('; ')}). ${otros.length > 1 ? 'Todas las guardias son compatibles.' : 'Ambas guardias son compatibles.'}`
  if (contiguo) texto += ` Total de servicio consecutivo: ${cadena.horas} horas.`
  else {
    const gaps = otros.map(o => (o.e <= c.s ? c.s - o.e : o.s - c.e) / 60).filter(g => g > 0)
    if (gaps.length) texto += ` Entre ambas hay ${Math.min(...gaps)} horas de descanso.`
  }
  return { texto, lugares, otros: otros.map(o => ({ lugar: o.lugar, s: o.s, e: o.e })), horasSeguidas: cadena.horas, contiguo }
}
// Busca si el legajo ya tiene, en OTRO lugar, un turno que se superponga en horario real con el turno candidato y, desde enero 2027, si la
// guardia viola las reglas definitivas (cadena máxima de 24 hs, 12 hs posteriores a 24 hs, 180 hs mensuales). idExcluir sirve para no
// comparar un turno contra sí mismo. Si opts.avisos es un arreglo, se agregan ahí los avisos informativos (coincidencias compatibles).
async function buscarCruceOtroLugar(legajo, dia, turno, lugarPropio, mes, anio, idExcluir, opts = {}) {
  if (!legajo) return null
  const vent = await leerTurnosVentana(mes, anio)
  if (vent.error) return { errorLectura: vent.error }
  const propios = intervalosDePersona(vent, legajo, idExcluir)
  const rangoCand = rangoTurnoGlobal(dia, turno, lugarPropio)
  for (const o of propios) {
    if (o.lugar === lugarPropio) continue
    if (seSuperponenGlobal(rangoCand, [o.s, o.e])) {
      const fila = (vent.act || []).find(x => x.id === o.id) || (vent.ant || []).find(x => x.id === o.id) || (vent.sig || []).find(x => x.id === o.id) || {}
      return { dia: fila.dia, turno: fila.turno, sector: fila.sector, lugar: o.lugar, tipo: 'superposicion' }
    }
  }
  if (reglasDefinitivasVigentes(mes, anio)) {
    const cand = [{ s: rangoCand[0], e: rangoCand[1], lugar: lugarPropio }]
    const r = reglaAbsolutaOk(propios, cand, { excepcionCadena: !!opts.excepcionCadena })
    if (!r.ok) return { motivo: r.motivo, tipo: r.tipo }
    // Tope absoluto de 180 hs mensuales sumando los tres destinos (sin excepciones)
    const hs = horasMesDePersona(vent, legajo, idExcluir), hc = horasDeLugarG(lugarPropio)
    if (hs + hc > HORAS_TOPE_MES) return { motivo: motivoTope(hs, hc), tipo: 'tope', horasMes: hs }
    // Mismo destino: 12 hs de descanso, salvo que el efectivo tenga una excepción autorizada (24 hs, doble turno o cantidad fija especial).
    if (!opts.excepcionMismoDestino) {
      const r2 = descansoMismoDestinoOk(propios, cand, lugarPropio, DESCANSO_MISMO_DESTINO_MIN)
      if (!r2.ok) return { motivo: r2.motivo, tipo: r2.tipo }
    }
    if (Array.isArray(opts.avisos)) {
      const av = vigiaAvisoPara(propios, cand[0], dia)
      if (av) opts.avisos.push({ legajo, dia, turno, lugar: lugarPropio, ...av })
    }
  }
  return null
}
// Última barrera antes de GUARDAR (todas las vías automáticas): quita de `nuevos` (en el mismo arreglo) toda guardia que se superponga en
// horario real con otra del mismo efectivo en OTRO lugar y, desde enero 2027, toda la que viole las reglas definitivas
// (cadenas de más de 24 hs, 12 hs posteriores a 24 hs, tope de 180 hs mensuales), calculando las cadenas COMPLETAS con lo ya guardado en
// los tres destinos, el mes anterior y el siguiente y lo nuevo de esta misma operación. Devuelve la lista de bloqueadas (con motivo y tipo)
// y, en la propiedad `vigia.avisos`, las coincidencias COMPATIBLES con otros destinos (para un resumen único al final).
// Si la lectura falla LANZA un error (hay que detener todo sin guardar): nunca se toma como "no hay guardias".
async function quitarCrucesAntesDeGuardar(nuevos, mes, anio) {
  const sinNada = Object.assign([], { vigia: { avisos: [] } })
  if (!nuevos || nuevos.length === 0) return sinNada
  const vent = await leerTurnosVentana(mes, anio)
  if (vent.error) throw new Error('No se pudieron leer las guardias para validar (' + vent.error + ')')
  const porPersona = {}
  ;(vent.act || []).forEach(o => { const k = normLegajo(o.legajo); (porPersona[k] = porPersona[k] || []).push(o) })
  const bloqueadas = []
  const avisos = []
  for (let i = nuevos.length - 1; i >= 0; i--) {
    const n = nuevos[i]
    const ln = lugarDeSectorGlobal(n.sector)
    const rn = rangoTurnoGlobal(parseInt(n.dia), n.turno, ln)
    for (const o of (porPersona[normLegajo(n.legajo)] || [])) {
      const lo = lugarDeSectorGlobal(o.sector)
      if (lo === ln) continue
      if (seSuperponenGlobal(rn, rangoTurnoGlobal(parseInt(o.dia), o.turno, lo))) {
        bloqueadas.push({ legajo: n.legajo, dia: parseInt(n.dia), turno: n.turno, lugar: ln, diaO: o.dia, turnoO: o.turno, lugarO: lo, tipo: 'superposicion', motivo: 'se superpone en horario real con una guardia suya en otro lugar' })
        nuevos.splice(i, 1)
        break
      }
    }
  }
  if (reglasDefinitivasVigentes(mes, anio)) {
    const lineaDe = {}   // legajo normalizado -> intervalos aceptados (lo existente + lo nuevo ya aceptado)
    const horasDe = {}   // legajo normalizado -> horas del mes (existentes + nuevas ya aceptadas)
    const orden = nuevos.map((g, idx) => ({ g, idx })).sort((x, y) => parseInt(x.g.dia) - parseInt(y.g.dia) || String(x.g.turno).localeCompare(String(y.g.turno)))
    const rechazar = new Set()
    for (const { g, idx } of orden) {
      const k = normLegajo(g.legajo)
      if (!lineaDe[k]) { lineaDe[k] = intervalosDePersona(vent, g.legajo); horasDe[k] = horasMesDePersona(vent, g.legajo) }
      const ln = lugarDeSectorGlobal(g.sector), r = rangoTurnoGlobal(parseInt(g.dia), g.turno, ln)
      const cand = { s: r[0], e: r[1], lugar: ln, dia: parseInt(g.dia) }
      const res = reglaAbsolutaOk(lineaDe[k], [cand])
      const hc = horasDeLugarG(ln)
      if (!res.ok) { rechazar.add(idx); bloqueadas.push({ legajo: g.legajo, dia: parseInt(g.dia), turno: g.turno, lugar: ln, diaO: null, turnoO: null, lugarO: null, tipo: res.tipo, motivo: res.motivo }) }
      else if (horasDe[k] + hc > HORAS_TOPE_MES) { rechazar.add(idx); bloqueadas.push({ legajo: g.legajo, dia: parseInt(g.dia), turno: g.turno, lugar: ln, diaO: null, turnoO: null, lugarO: null, tipo: 'tope', horasMes: horasDe[k], motivo: motivoTope(horasDe[k], hc) }) }
      else {
        const av = vigiaAvisoPara(lineaDe[k], cand, parseInt(g.dia))
        if (av) avisos.push({ legajo: g.legajo, dia: parseInt(g.dia), turno: g.turno, lugar: ln, ...av })
        lineaDe[k].push(cand); horasDe[k] += hc
      }
    }
    for (let i = nuevos.length - 1; i >= 0; i--) if (rechazar.has(i)) nuevos.splice(i, 1)
  }
  bloqueadas.reverse()
  bloqueadas.vigia = { avisos }
  return bloqueadas
}
// Texto único para el final de una operación masiva: coincidencias compatibles y bloqueos, sin repetir avisos idénticos.
function resumenVigia(bloqueadas, nombreDe, opts = {}) {
  const partes = []
  const nom = leg => (nombreDe ? nombreDe(leg) : leg)
  const bl = bloqueadas || []
  const avisos = ((bl.vigia && bl.vigia.avisos) || [])
  if (avisos.length) {
    const vistos = new Set(), uniq = []
    avisos.forEach(a => { const k = a.legajo + '|' + a.dia + '|' + a.lugares.join(','); if (!vistos.has(k)) { vistos.add(k); uniq.push(a) } })
    partes.push(`👁 Vigía entre destinos — ${uniq.length} coincidencia(s) COMPATIBLE(S) con guardias en otros destinos (no bloquean; detalle en «Informe del vigía»):\n` +
      uniq.slice(0, 8).map(a => `   • ${nom(a.legajo)} (${normLegajo(a.legajo)}) — día ${a.dia}: ${a.lugar} + ${a.lugares.join(' y ')}${a.contiguo ? `, ${a.horasSeguidas} hs seguidas` : ' con descanso entre ambas'}`).join('\n') +
      (uniq.length > 8 ? `\n   … y ${uniq.length - 8} más.` : ''))
  }
  if (bl.length && !opts.soloAvisos) {
    const por = {}; bl.forEach(b => { const t = b.tipo || 'otro'; por[t] = (por[t] || 0) + 1 })
    const et = { superposicion: 'superposición', cadena: 'más de 24 hs seguidas', descanso_post: 'falta de 12 hs de descanso tras 24 hs', tope: 'tope de 180 hs mensuales', otro: 'otro motivo' }
    partes.push(`⛔ Vigía entre destinos — ${bl.length} guardia(s) BLOQUEADA(S) (${Object.entries(por).map(([t, n]) => `${n} por ${et[t] || t}`).join(', ')}):\n` +
      bl.slice(0, 10).map(b => `   • ${nom(b.legajo)} (${normLegajo(b.legajo)}) día ${b.dia}: ${b.motivo}${b.horasMes != null ? ` — tiene ${b.horasMes} hs` : ''}`).join('\n') +
      (bl.length > 10 ? `\n   … y ${bl.length - 10} más.` : ''))
  }
  return partes.join('\n\n')
}
// Informe completo del vigía (herramienta «Revisar cruces»): por persona y fecha, las guardias que coinciden en distintos destinos.
// Incluye las noches que empiezan el día anterior y terminan en la fecha. Estado COMPATIBLE o INCOMPATIBLE, con motivo.
function armarInformeVigia(ventana, nombres, mes, anio) {
  const porPersona = {}
  const meter = (rows, desfase) => (rows || []).forEach(o => {
    const k = normLegajo(o.legajo); const lug = lugarDeSectorGlobal(o.sector)
    const r = rangoTurnoGlobal(parseInt(o.dia) + desfase, o.turno, lug)
    ;(porPersona[k] = porPersona[k] || []).push({ s: r[0], e: r[1], lugar: lug, id: o.id, dia: parseInt(o.dia) + desfase })
  })
  meter(ventana.ant, ventana.desfaseAnt); meter(ventana.act, 0); meter(ventana.sig, ventana.desfaseSig)
  const diasMes = new Date(Number(anio), Number(mes), 0).getDate()
  const filas = []
  Object.keys(porPersona).forEach(k => {
    const L = porPersona[k].sort((a, b) => a.s - b.s || a.e - b.e)
    const viol = violacionesDeReglas(L)
    const horasMes = horasMesDePersona(ventana, k)
    for (let d = 0; d < diasMes; d++) {
      // Cada fila es una FECHA DE PLANILLA: entran las guardias que empiezan esa fecha (aunque terminen de madrugada) y las que tocan ese día calendario.
      const tocan = L.filter(x => fechasVigiaG(x).has(d + 1))
      if (new Set(tocan.map(x => x.lugar)).size < 2) continue
      const motivos = []
      for (const [key] of viol) {
        const [tipo, a, b] = key.split(':')
        if (tipo === 'sup') { const [as, ae] = a.split('-').map(Number), [bs, be] = b.split('-').map(Number); if (tocan.some(x => (x.s === as && x.e === ae) || (x.s === bs && x.e === be))) motivos.push('se superponen en horario real') }
        else if (tipo === 'cad') { const cs = Number(a), ce = cs + Number(b); if (tocan.some(x => x.s >= cs && x.e <= ce)) motivos.push(`cadena de ${Math.round(Number(b) / 60)} hs seguidas (máximo 24)`) }
        else if (tipo === 'post') { const f = Number(a), s2 = Number(b); if (tocan.some(x => x.e === f || x.s === s2)) motivos.push('menos de 12 hs de descanso tras 24 hs seguidas') }
      }
      if (horasMes > HORAS_TOPE_MES) motivos.push(`${horasMes} hs en el mes (máximo ${HORAS_TOPE_MES})`)
      const merged = cadenaQueContiene(L, tocan[0])
      const horasSeg = Math.max(...tocan.map(x => cadenaQueContiene(L, x).horas))
      filas.push({
        legajo: k, nombre: nombres[k] || '', fecha: `${String(d + 1).padStart(2, '0')}/${String(mes).padStart(2, '0')}/${anio}`, dia: d + 1,
        destinos: [...new Set(tocan.map(x => x.lugar))].join(' + '), horarios: tocan.map(textoHorarioG).join(' · '),
        horasSeguidas: horasSeg, horasMes, estado: motivos.length ? 'INCOMPATIBLE' : 'COMPATIBLE', motivo: [...new Set(motivos)].join('; ')
      })
    }
  })
  return filas.sort((a, b) => (a.estado === b.estado ? 0 : a.estado === 'INCOMPATIBLE' ? -1 : 1) || a.nombre.localeCompare(b.nombre) || a.dia - b.dia)
}
// Objetivo individual VIGENTE de cada efectivo en el destino (mismo criterio que la lista de Asignación rápida): la cantidad fija ESPECIAL o ORDINARIA activa
// REEMPLAZA a la del mes anterior; sin regla, rige la cantidad de guardias del mes anterior en el destino. Quien no tiene ni regla ni guardias el mes anterior
// no tiene objetivo (0). Devuelve { porLegajo: {legajoNormalizado: objetivo}, especiales: Set(legajosNormalizados con cantidad fija ESPECIAL) }.
function construirObjetivosDestino(reglas, turnosPrev, mes, anio) {
  const fijo = {}, ord = {}, ordId = {}, esp = new Set(), prev = {}
  ;(turnosPrev || []).forEach(t => { const k = normLegajo(t.legajo); prev[k] = (prev[k] || 0) + 1 })
  ;(reglas || []).forEach(r => {
    if (r.activo === false) return
    const k = normLegajo(r.legajo)
    if (esFijaOrdinaria(r)) { if (fijaOrdinariaVigente(mes, anio) && (ordId[k] == null || r.id > ordId[k])) { ordId[k] = r.id; ord[k] = r.cantidad } }
    else { fijo[k] = r.cantidad; esp.add(k) }
  })
  const porLegajo = {}
  new Set([...Object.keys(prev), ...Object.keys(fijo), ...Object.keys(ord)]).forEach(k => { porLegajo[k] = fijo[k] != null ? fijo[k] : (ord[k] != null ? ord[k] : prev[k]) })
  return { porLegajo, especiales: esp }
}
// «Firma» de las cantidades fijas vigentes (para detectar que otra sesión las cambió).
function firmaObjetivos(reglas) {
  return (reglas || []).map(r => [r.id, normLegajo(r.legajo), r.cantidad, r.modalidad || 'especial', r.activo === false ? 0 : 1].join('|')).sort().join(';')
}
// Estado acumulado de las guardias de las personas durante UNA operación: lo ya guardado (tres destinos, mes anterior/actual/siguiente)
// más lo que se va otorgando en la misma operación. Centraliza las reglas para que ninguna herramienta use criterios distintos.
function crearEstadoGuardias(vent, mes, anio) {
  const porK = {}
  const vigentes = reglasDefinitivasVigentes(mes, anio)
  const de = leg => { const k = normLegajo(leg); return porK[k] || (porK[k] = { iv: intervalosDePersona(vent, leg), horas: horasMesDePersona(vent, leg), nuevas: 0 }) }
  return {
    horas: leg => de(leg).horas,
    // ¿Puede recibir esta guardia? Tope ABSOLUTO de 180 hs mensuales (siempre) y, desde enero 2027, superposición / 24 hs seguidas / 12 hs
    // posteriores a 24 hs y 12 hs de descanso dentro del mismo destino (salvo excepción autorizada).
    puede(leg, dia, turno, lugar, opts = {}) {
      const e = de(leg), hc = horasDeLugarG(lugar)
      if (e.horas + hc > HORAS_TOPE_MES) return { ok: false, tipo: 'tope', motivo: motivoTope(e.horas, hc) }
      if (!vigentes) return { ok: true }
      const r = rangoTurnoGlobal(dia, turno, lugar), cand = [{ s: r[0], e: r[1], lugar }]
      const a = reglaAbsolutaOk(e.iv, cand)
      if (!a.ok) return a
      if (!opts.excepcionMismoDestino) { const b = descansoMismoDestinoOk(e.iv, cand, lugar, DESCANSO_MISMO_DESTINO_MIN); if (!b.ok) return b }
      return { ok: true }
    },
    agregar(leg, dia, turno, lugar) {
      const e = de(leg), r = rangoTurnoGlobal(dia, turno, lugar)
      e.iv.push({ s: r[0], e: r[1], lugar, dia }); e.horas += horasDeLugarG(lugar); e.nuevas++
    },
  }
}
const SECTORES_APP = SECTORES_POR_LUGAR[APP_LUGAR] || SECTORES_POR_LUGAR['HIGA']
const ES_MODULAR = APP_LUGAR === 'MODULAR'
const TURNOS_LUGAR = ES_MODULAR ? ['m', 't', 'n'] : ['d', 'n']
const HORAS_TURNO = ES_MODULAR ? 8 : 12
const MAX_POR_SLOT = ES_MODULAR ? 2 : 2
// Cupo real por sector y turno en HIGA: Salud Mental y Llaves bajan a 1 de
// noche porque los otros 2 efectivos forman el Rondín Externo, que es 0 de
// día (no corresponde cubrirlo de día) y 2 de noche. Donde no hay
// excepción, el cupo es el de siempre (MAX_POR_SLOT). Mismo criterio que
// ya usan pages/api/generar-planilla.js y el resumen del dashboard — acá
// se aplica también a la asignación real, para que el sistema no pueda
// asignar de más en esos casos.
const CUPO_POR_SECTOR_TURNO = APP_LUGAR === 'HIGA' ? {
  'Salud Mental':   { d: 2, n: 1 },
  'Llaves':         { d: 2, n: 1 },
  'Rondin Externo': { d: 0, n: 2 },
} : {}
function cupoSlot(sector, turno) {
  const porTurno = CUPO_POR_SECTOR_TURNO[sector]
  if (porTurno && turno in porTurno) return porTurno[turno]
  return MAX_POR_SLOT
}
const TURNOS_INFO = ES_MODULAR
  ? [
      { key: 'm', label: 'Mañana 08-16', color: '#EF9F27', bg: 'rgba(239,159,39,0.15)', horario: '08:00 a 16:00' },
      // Antes Tarde usaba #AFA9EC (un violeta claro) — contra el fondo
      // oscuro se veía muy parecido al celeste de Noche (#85B7EB) y
      // costaba distinguirlos de un vistazo, en especial en el Cronograma
      // con letra chica. Se cambia a un verde (#5DCAA5, el mismo que ya se
      // usa en otras partes para "Serv. General") para que los 3 turnos de
      // MODULAR queden bien separados: naranja / verde / celeste.
      { key: 't', label: 'Tarde 16-24',  color: '#5DCAA5', bg: 'rgba(93,202,165,0.15)', horario: '16:00 a 24:00' },
      { key: 'n', label: 'Noche 23:59-08',  color: '#85B7EB', bg: 'rgba(55,138,221,0.15)', horario: '23:59 a 08:00' },
    ]
  : [
      { key: 'd', label: 'Día 08-20',    color: '#EF9F27', bg: 'rgba(239,159,39,0.15)', horario: '08:00 a 20:00' },
      { key: 'n', label: 'Noche 20-08',  color: '#85B7EB', bg: 'rgba(55,138,221,0.15)', horario: '20:00 a 08:00' },
    ]

const SEC_COLORS = { 'Salud Mental': '#378ADD', 'Giratoria': '#1D9E75', 'Llaves': '#EF9F27', 'Guardia': '#D4537E', 'Estacionamiento': '#7F77DD', 'UPA': '#D85A30', 'Modular': '#20A0B0' }
const MES_ACTUAL = new Date().getMonth() + 1
const ANIO_ACTUAL = new Date().getFullYear()
const MESES_NOMBRES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre']
const VISTAS = ['resumen', 'personal', 'disponibilidad', 'turnos', 'edicion', 'rapida', 'buscarLegajo', 'config', 'planillas', 'descarga']
const LABELS = { resumen: 'Resumen', personal: 'Personal', disponibilidad: 'Disponibilidad', turnos: 'Guardias', edicion: 'Edición manual', rapida: '⚡ Asignación rápida', buscarLegajo: '🔍 Buscar legajo', config: 'Configuración', planillas: 'Planillas', descarga: '⬇ Planilla Guardia' }

const COLOR_APP = APP_LUGAR === 'HIGA' ? '#AFA9EC' : APP_LUGAR === 'UPA' ? '#D85A30' : '#20A0B0'
const BG_APP   = APP_LUGAR === 'HIGA' ? 'rgba(42,37,96,0.5)' : APP_LUGAR === 'UPA' ? 'rgba(80,30,10,0.5)' : 'rgba(10,50,60,0.5)'
// Usado para armar los nombres de archivo de las fotos del rediseño
// (/higa-hero.jpg, /upa-hero.jpg, /modular-hero.jpg, etc.) — un solo lugar
// para esa convención de nombres, en vez de repetir el ternario 3 veces.
const PHG_SLUG = APP_LUGAR.toLowerCase()

// ===== Rediseño visual (HIGA, UPA y MODULAR) =====
// Íconos SVG en línea — no se agregó ninguna librería de íconos nueva
// (no había ninguna ya disponible en el proyecto), así que se dibujaron a
// mano, livianos, del mismo estilo que la vista previa aprobada. Se usan
// tanto en el menú lateral como en las tarjetas y accesos rápidos.
const PHG_ICONOS = {
  resumen: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="12" width="4" height="8"/><rect x="10" y="8" width="4" height="12"/><rect x="17" y="4" width="4" height="16"/></svg>,
  personal: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="9" cy="7" r="3.2"/><path d="M2.5 20c0-3.6 2.9-6.2 6.5-6.2s6.5 2.6 6.5 6.2"/><circle cx="17.5" cy="8" r="2.6"/><path d="M15 13.5c2.7.3 4.7 2.3 5.5 5"/></svg>,
  disponibilidad: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="4.5" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M8 3v3M16 3v3"/></svg>,
  turnos: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 2.5l7.5 3.2v5.1c0 5-3.2 8.6-7.5 10.2-4.3-1.6-7.5-5.2-7.5-10.2V5.7z"/></svg>,
  edicion: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 20l1-4.3L15.6 5.1a1.8 1.8 0 012.6 0l.7.7a1.8 1.8 0 010 2.6L8.3 19 4 20z"/></svg>,
  rapida: <svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M13 2L3 14h7l-1 8 11-14h-7l0-6z"/></svg>,
  buscarLegajo: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M20 20l-4.8-4.8"/></svg>,
  config: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 13.5a1.7 1.7 0 00.3-1.9l1.1-1.9-1.7-1.7-1.9 1.1a1.7 1.7 0 00-1.9-.8l-.5-2.1h-2.4l-.5 2.1a1.7 1.7 0 00-1.9.8l-1.9-1.1-1.7 1.7 1.1 1.9a1.7 1.7 0 00-.3 1.9l-2.1.5v2.4l2.1.5a1.7 1.7 0 00.3 1.9l-1.1 1.9 1.7 1.7 1.9-1.1a1.7 1.7 0 001.9.8l.5 2.1h2.4l.5-2.1a1.7 1.7 0 001.9-.8l1.9 1.1 1.7-1.7-1.1-1.9a1.7 1.7 0 00.3-1.9l2.1-.5v-2.4z"/></svg>,
  planillas: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="4" y="3.5" width="16" height="17" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>,
  descarga: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 3v12m0 0l-4-4m4 4l4-4"/><path d="M4 17v2.5A1.5 1.5 0 005.5 21h13a1.5 1.5 0 001.5-1.5V17"/></svg>,
  control: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M12 2a5 5 0 015 5v2a5 5 0 01-10 0V7a5 5 0 015-5z"/><path d="M8 11v1a4 4 0 008 0v-1M12 16v5M9 21h6"/></svg>,
  calendario: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="4.5" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M8 3v3M16 3v3"/></svg>,
  reloj: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>,
  femenino: <svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M12 21s-7-4.6-9.5-8.8C.8 8.7 2.3 5 6 5c2.1 0 3.6 1.2 4.3 2.6C11 6.2 12.5 5 14.6 5c3.7 0 5.2 3.7 3.5 7.2C19 16.4 12 21 12 21z"/></svg>,
  masculino: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="10" cy="14" r="6"/><path d="M14.5 9.5L21 3m0 0h-5m5 0v5"/></svg>,
  noUniforme: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="4" y="7" width="16" height="13" rx="2"/><path d="M9 7V5a3 3 0 016 0v2"/></svg>,
  alerta: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>,
  mapa: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 20l-6-2V4l6 2 6-2 6 2v14l-6-2-6 2z"/><path d="M9 4v16M15 6v16"/></svg>,
  estado: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="4.5" width="18" height="16" rx="2.5"/><path d="M3 9.5h18M8 3v3M16 3v3"/></svg>,
}
// Orden y etiquetas del menú lateral — mismos 11 accesos, mismas claves de
// vista y la misma función setVista()/router.push('/control') que ya usaba
// el menú de pestañas: solo cambia la presentación (lateral en vez de
// tiras horizontales), no la navegación.
const PHG_NAV_PRINCIPAL = [
  { v:'personal', label:'Personal' },
  { v:'disponibilidad', label:'Disponibilidad' },
  { v:'calendario', label:'Calendario' },
  // Se saca "Guardias" (vista 'turnos') del menú: mostraba el cronograma
  // día por día, que ya se ve en Resumen y en la planilla para imprimir,
  // así que quedaba redundante y confundía. El botón "Generar turnos
  // automáticamente" que vivía ahí tampoco se usa (los turnos se arman
  // a mano desde Asignación rápida), así que se va junto con la pantalla.
  // La vista 'turnos' sigue en el código, solo que ya no hay forma de
  // llegar a ella desde el menú — así se puede volver atrás fácil si
  // hiciera falta.
  { v:'edicion', label:'Edición manual' },
  { v:'rapida', label:'Asignación rápida' },
]
// Texto del motivo de un día marcado: deja claro si es feriado nacional, día no laborable o feriado local.
function motivoDia(esp) {
  if (!esp || !esp.marcar) return undefined
  if (!esp.nombre) return 'Fin de semana'
  if (/^Día no laborable/i.test(esp.nombre)) return esp.nombre
  if (/Mar del Plata/i.test(esp.nombre)) return 'Feriado local: ' + esp.nombre
  return 'Feriado nacional: ' + esp.nombre
}
const DIAS_SEMANA_NOMBRES = ['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado']
const PHG_NAV_SECUNDARIO = [
  { v:'buscarLegajo', label:'Buscar legajo' },
  { v:'config', label:'Configuración' },
  { v:'planillas', label:'Planillas' },
  { v:'descarga', label:'Planilla Guardia' },
]

// ===== Calendario de disponibilidad (pestaña "Calendario") =====
// SOLO MUESTRA. No pide nada nuevo a la base: usa exactamente los mismos datos que ya carga la pestaña
// "Disponibilidad" (la lista de efectivos de este lugar y su disponibilidad del mes), y cuenta igual que ella
// (un turno cuenta si el texto del turno cargado lo incluye). Por eso los números coinciden con esa pestaña.
function CalendarioDisponibilidad({ efectivos, disponibilidad, turnosLugar, mes, anio, nombreMes, lugar, diasMes }) {
  const [filtro, setFiltro] = useState('todos')
  const [diaSel, setDiaSel] = useState(null)
  const NOMBRE_TURNO = { d: 'Día', n: 'Noche', m: 'Mañana', t: 'Tarde' }
  const COLOR_TURNO = { d: '#f0a43a', n: '#4a8df0', m: '#3fc79a', t: '#e8734a' }
  const DIAS_SEM = ['Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá', 'Do']
  const primerDia = (new Date(anio, mes - 1, 1).getDay() + 6) % 7

  const pasa = e => {
    const sx = String(e.sexo || '').toLowerCase()
    if (filtro === 'fem') return sx === 'femenino'
    if (filtro === 'masc') return sx === 'masculino'
    if (filtro === 'unif') return e.tipo === 'Uniformado'
    if (filtro === 'nounif') return e.tipo !== 'Uniformado'
    return true
  }
  const efs = efectivos.filter(pasa)
  const porDia = {}
  for (let d = 1; d <= diasMes; d++) { porDia[d] = {}; turnosLugar.forEach(t => { porDia[d][t] = [] }) }
  let cargaron = 0, filas = 0, sumaDias = 0
  efs.forEach(e => {
    const dias = disponibilidad[normLegajo(e.legajo)] || {}
    const claves = Object.keys(dias)
    if (claves.length) { cargaron++; sumaDias += claves.length }
    claves.forEach(d => {
      const tu = (dias[d] && dias[d].turno) || ''
      turnosLugar.forEach(t => { if (porDia[d] && tu.includes(t)) { porDia[d][t].push(e); filas++ } })
    })
  })
  let max = 1
  const totDia = {}
  for (let d = 1; d <= diasMes; d++) {
    let s = 0
    turnosLugar.forEach(t => { const n = porDia[d][t].length; s += n; if (n > max) max = n })
    totDia[d] = s
  }
  let dMax = 1, dMin = 1
  for (let d = 1; d <= diasMes; d++) { if (totDia[d] > totDia[dMax]) dMax = d; if (totDia[d] < totDia[dMin]) dMin = d }
  const pct = efs.length ? Math.round(cargaron / efs.length * 100) : 0
  const prom = cargaron ? (Math.round(sumaDias / cargaron * 10) / 10).toString().replace('.', ',') : '0'
  const sinCargar = efs.filter(e => Object.keys(disponibilidad[normLegajo(e.legajo)] || {}).length === 0)
  // Legajos que tienen disponibilidad cargada pero no figuran en la lista de Personal de este lugar (no se cuentan arriba).
  const legajosFicha = new Set(efectivos.map(e => normLegajo(e.legajo)))
  const sueltos = Object.keys(disponibilidad).filter(k => !legajosFicha.has(k) && Object.keys(disponibilidad[k] || {}).length > 0)

  const fechaSel = diaSel ? DIAS_SEM[(primerDia + diaSel - 1) % 7] + ' ' + diaSel + ' de ' + nombreMes.split(' ')[0].toLowerCase() : ''
  const espSel = diaSel ? infoDiaEspecial(diaSel, mes, anio) : null

  return (
    <div className="panel">
      <style>{`
        .cdp-kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:14px}
        .cdp-kpi{background:rgba(255,255,255,0.04);border:0.5px solid rgba(255,255,255,0.08);border-radius:12px;padding:10px 12px;animation:cdpSubir .45s both}
        .cdp-kv{font-size:24px;font-weight:700;line-height:1.1}.cdp-kv.s{font-size:18px}.cdp-bajo{color:#ff8a6b}
        .cdp-kl{color:#8b91a5;font-size:11.5px;margin-top:3px}
        .cdp-fil{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px}
        .cdp-chip{background:rgba(255,255,255,0.04);color:#9aa1b6;border:0.5px solid rgba(255,255,255,0.1);border-radius:999px;padding:5px 13px;font-size:12.5px;cursor:pointer;transition:.2s}
        .cdp-chip:hover{color:#e8eaf0;transform:translateY(-1px)}.cdp-chip.on{background:#2a3350;color:#e8eaf0;border-color:#4a8df0}
        .cdp-ley{display:flex;flex-wrap:wrap;gap:14px;color:#8b91a5;font-size:11.5px;margin-bottom:8px}
        .cdp-ley i{display:inline-block;width:10px;height:10px;border-radius:3px;margin-right:4px;vertical-align:-1px}
        .cdp-cal{display:grid;grid-template-columns:repeat(7,1fr);gap:6px}
        .cdp-sem{text-align:center;color:#8b91a5;font-size:11px;padding:3px 0}
        .cdp-dia{font:inherit;color:inherit;text-align:left;background:linear-gradient(rgba(74,141,240,calc(var(--h)*.28)),rgba(74,141,240,calc(var(--h)*.28))),rgba(255,255,255,0.04);border:0.5px solid rgba(255,255,255,0.09);border-radius:10px;padding:6px;cursor:pointer;min-height:84px;animation:cdpSubir .45s both;animation-delay:calc(var(--i)*18ms);transition:transform .15s,border-color .15s,box-shadow .15s}
        .cdp-dia:hover{transform:translateY(-3px) scale(1.02);border-color:#c8a84b;box-shadow:0 6px 18px rgba(0,0,0,.4)}
        .cdp-dia.sel{border-color:#c8a84b;box-shadow:0 0 0 2px rgba(200,168,75,.35)}
        .cdp-dia.cero{opacity:.55}
        .cdp-num{font-weight:700;font-size:13px;display:block;margin-bottom:3px}.cdp-num.esp{color:#ff9d7a}
        .cdp-tr{display:flex;align-items:center;gap:4px;font-size:10.5px;margin-top:3px}
        .cdp-tl{width:9px;color:#8b91a5;font-weight:700}
        .cdp-bar{flex:1;height:7px;border-radius:5px;background:rgba(255,255,255,.07);overflow:hidden}
        .cdp-bar i{display:block;height:100%;border-radius:5px;animation:cdpCrece .9s cubic-bezier(.2,.8,.2,1) both;animation-delay:.25s}
        .cdp-tr b{width:20px;text-align:right;font-size:11.5px}
        .cdp-det{margin-top:14px;background:rgba(255,255,255,0.04);border:0.5px solid rgba(255,255,255,0.09);border-radius:12px;padding:12px;animation:cdpSubir .4s both}
        .cdp-dt{font-weight:700;font-size:15px;color:#c8a84b;margin-bottom:8px}.cdp-dt small{color:#ffd77a;font-weight:600;font-size:12px}
        .cdp-g{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:12px}
        .cdp-col{background:rgba(255,255,255,0.04);border-radius:10px;padding:10px;border-top:3px solid var(--c)}
        .cdp-ch{display:flex;justify-content:space-between;font-weight:700;margin-bottom:6px}.cdp-ch b{color:var(--c)}
        .cdp-per{display:flex;justify-content:space-between;gap:8px;padding:4px 0;border-bottom:0.5px solid rgba(255,255,255,0.08);font-size:12.5px}
        .cdp-per em{color:#8b91a5;font-style:normal;font-size:11px;white-space:nowrap}
        .cdp-det details{margin-top:14px}
        .cdp-sin{margin-top:8px;display:flex;flex-wrap:wrap;gap:6px}
        .cdp-n{background:rgba(255,255,255,0.06);border-radius:999px;padding:4px 10px;font-size:12px}.cdp-n small{color:#8b91a5}
        @keyframes cdpSubir{from{opacity:0;transform:translateY(10px)}to{opacity:1;transform:none}}
        @keyframes cdpCrece{from{width:0}to{width:var(--w)}}
        @media(max-width:640px){.cdp-dia{min-height:96px;padding:4px}.cdp-tr{flex-wrap:wrap;gap:0 3px;margin-top:4px;font-size:9.5px}.cdp-tr b{margin-left:auto;width:auto;font-size:12px}.cdp-bar{order:3;flex-basis:100%;height:4px}}
        @media(prefers-reduced-motion:reduce){.cdp-kpi,.cdp-dia,.cdp-det,.cdp-bar i{animation:none!important}.cdp-bar i{width:var(--w)!important}}
      `}</style>
      <div className="panel-header">
        <h3>Calendario de disponibilidad — {lugar} · {nombreMes}</h3>
        <span style={{ fontSize:11, color:'var(--text-muted)' }}>{cargaron} de {efs.length} cargaron</span>
      </div>
      <div style={{ padding:14 }}>
        <div className="cdp-fil">
          {[['todos', 'Todos'], ['fem', 'Femeninos'], ['masc', 'Masculinos'], ['unif', 'Uniformados'], ['nounif', 'No uniformados']].map(([k, n]) => (
            <button key={k} className={'cdp-chip' + (filtro === k ? ' on' : '')} onClick={() => setFiltro(k)}>{n}</button>
          ))}
        </div>
        <div className="cdp-kpis">
          <div className="cdp-kpi"><div className="cdp-kv">{cargaron}<span style={{ fontSize:13, color:'#8b91a5' }}> / {efs.length}</span></div><div className="cdp-kl">cargaron ({pct}%)</div></div>
          <div className="cdp-kpi"><div className="cdp-kv">{filas}</div><div className="cdp-kl">disponibilidades cargadas (día/turno)</div></div>
          <div className="cdp-kpi"><div className="cdp-kv">{prom}</div><div className="cdp-kl">días promedio por persona que cargó</div></div>
          <div className="cdp-kpi"><div className="cdp-kv s">Día {dMax}</div><div className="cdp-kl">con más gente ({totDia[dMax]})</div></div>
          <div className="cdp-kpi"><div className="cdp-kv s cdp-bajo">Día {dMin}</div><div className="cdp-kl">con menos gente ({totDia[dMin]})</div></div>
        </div>
        <div className="cdp-ley">
          {turnosLugar.map(t => <span key={t}><i style={{ background: COLOR_TURNO[t] }} />{t.toUpperCase()} = {NOMBRE_TURNO[t]}</span>)}
          <span>Cuanto más celeste el día, más gente disponible · número naranja = fin de semana o feriado</span>
        </div>
        <div className="cdp-cal">
          {DIAS_SEM.map(x => <div key={x} className="cdp-sem">{x}</div>)}
          {Array.from({ length: primerDia }).map((_, i) => <div key={'v' + i} style={{ visibility:'hidden' }} />)}
          {Array.from({ length: diasMes }).map((_, i) => {
            const d = i + 1
            const intens = Math.min(1, totDia[d] / (max * turnosLugar.length))
            const esp = infoDiaEspecial(d, mes, anio)
            return (
              <button key={d} className={'cdp-dia' + (d === diaSel ? ' sel' : '') + (totDia[d] === 0 ? ' cero' : '')}
                style={{ '--i': d, '--h': intens.toFixed(2) }} onClick={() => setDiaSel(d === diaSel ? null : d)}>
                <span className={'cdp-num' + (esp && esp.marcar ? ' esp' : '')}>{d}</span>
                {turnosLugar.map(t => {
                  const n = porDia[d][t].length
                  return (
                    <div key={t} className="cdp-tr">
                      <span className="cdp-tl">{t.toUpperCase()}</span>
                      <span className="cdp-bar"><i style={{ '--w': Math.round(n / max * 100) + '%', width: Math.round(n / max * 100) + '%', background: COLOR_TURNO[t] }} /></span>
                      <b>{n}</b>
                    </div>
                  )
                })}
              </button>
            )
          })}
        </div>
        <div className="cdp-det">
          {!diaSel ? (
            <div style={{ color:'#8b91a5', textAlign:'center', padding:10 }}>Tocá un día del calendario para ver quiénes cargaron disponibilidad.</div>
          ) : (
            <>
              <div className="cdp-dt">{fechaSel} {espSel && espSel.marcar && <small>· {motivoDia(espSel)}</small>}</div>
              <div className="cdp-g">
                {turnosLugar.map(t => {
                  const lista = porDia[diaSel][t].slice().sort((a, b) => String(a.nombre).localeCompare(String(b.nombre)))
                  return (
                    <div key={t} className="cdp-col" style={{ '--c': COLOR_TURNO[t] }}>
                      <div className="cdp-ch"><span>{NOMBRE_TURNO[t]}</span><b>{lista.length}</b></div>
                      {lista.length === 0 ? <div style={{ color:'#8b91a5', fontSize:12, padding:'6px 0' }}>Nadie cargó este turno</div> : lista.map(e => {
                        const sx = String(e.sexo || '').toLowerCase()
                        return (
                          <div key={e.legajo} className="cdp-per">
                            <span>{e.nombre} <small style={{ color:'#8b91a5' }}>Leg. {e.legajo}</small></span>
                            <em>{sx === 'femenino' ? 'F' : sx === 'masculino' ? 'M' : '·'} · {e.tipo === 'Uniformado' ? 'Unif.' : 'No unif.'}</em>
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>
        <details style={{ marginTop:14 }}>
          <summary style={{ cursor:'pointer', fontWeight:600 }}>Efectivos que todavía no cargaron ({sinCargar.length})</summary>
          <div className="cdp-sin">
            {sinCargar.length === 0
              ? <span style={{ color:'#5fd39b' }}>Todos los efectivos de esta vista cargaron.</span>
              : sinCargar.map(e => <span key={e.legajo} className="cdp-n">{e.nombre} <small>{e.legajo}</small></span>)}
          </div>
        </details>
        {sueltos.length > 0 && (
          <div style={{ marginTop:10, fontSize:11.5, color:'#ffb86b' }}>
            Aviso: hay {sueltos.length} legajo(s) con disponibilidad cargada que no figuran en Personal de {lugar} y no se cuentan acá (ni en Disponibilidad): {sueltos.join(', ')}.
          </div>
        )}
      </div>
    </div>
  )
}

function ModalTurno({ turno, efectivos, horasAsig, onClose, onGuardar, onEliminar, onAgregar, diasMes, mes, anio, turnosDelDia }) {
  const esNuevo = !turno.id
  const [legajoSel, setLegajoSel] = useState(turno.legajo || '')
  const [turnoSel, setTurnoSel] = useState(turno.turno || TURNOS_LUGAR[0])
  const [sectorSel, setSectorSel] = useState(turno.sector || SECTORES_APP[0])
  const [diaSel, setDiaSel] = useState(turno.dia || 1)
  const [guardando, setGuardando] = useState(false)
  const [confirmElim, setConfirmElim] = useState(false)

  const efSel = efectivos.find(e => e.legajo === legajoSel)
  const hs = horasAsig[legajoSel] || 0
  const colorHs = hs >= 180 ? '#E24B4A' : hs >= 150 ? '#EF9F27' : '#1D9E75'

  async function handleGuardar() {
    if (!legajoSel) return
    setGuardando(true)
    if (esNuevo) await onAgregar({ legajo: legajoSel, mes, anio, dia: diaSel, turno: turnoSel, sector: sectorSel })
    else await onGuardar({ ...turno, legajo: legajoSel, turno: turnoSel, sector: sectorSel })
    setGuardando(false)
  }

  return (
    <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.6)',zIndex:50,display:'flex',alignItems:'center',justifyContent:'center',padding:20 }}>
      <div style={{ background:'#13151f',borderRadius:12,border:'0.5px solid rgba(255,255,255,0.1)',width:'100%',maxWidth:440,overflow:'hidden' }}>
        <div style={{ padding:'14px 16px',borderBottom:'0.5px solid rgba(255,255,255,0.08)',display:'flex',justifyContent:'space-between',alignItems:'center',background:'#1a1d27' }}>
          <h3 style={{ fontSize:14,fontWeight:500,color:'#e8eaf0' }}>{esNuevo ? 'Agregar turno manual' : 'Editar turno'}</h3>
          <button className="btn btn-sm" onClick={onClose}>Cerrar</button>
        </div>
        <div style={{ padding:16 }}>
          {esNuevo && (
            <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:12,marginBottom:14 }}>
              <div>
                <label>Día del mes</label>
                <select value={diaSel} onChange={e => setDiaSel(parseInt(e.target.value))}>
                  {Array.from({length:diasMes},(_,i) => <option key={i+1} value={i+1}>Día {i+1}</option>)}
                </select>
              </div>
              <div>
                <label>Sector</label>
                <select value={sectorSel} onChange={e => setSectorSel(e.target.value)}>
                  {SECTORES_APP.map(s => <option key={s}>{s}</option>)}
                </select>
              </div>
            </div>
          )}
          {!esNuevo && (
            <div style={{ background:'#1a1d27',borderRadius:8,padding:'8px 12px',marginBottom:14,fontSize:12,color:'#8b90a0' }}>
              Día {turno.dia} · {turno.sector}
            </div>
          )}
          <div style={{ marginBottom:14 }}>
            <label>Turno</label>
            <div style={{ display:'flex',gap:8,flexWrap:'wrap' }}>
              {TURNOS_INFO.map(ti => (
                <button key={ti.key} className="btn" style={{ flex:1,justifyContent:'center',background:turnoSel===ti.key?ti.bg:'transparent',color:turnoSel===ti.key?ti.color:'#8b90a0',borderColor:turnoSel===ti.key?ti.color:'rgba(255,255,255,0.1)' }} onClick={() => setTurnoSel(ti.key)}>{ti.label}</button>
              ))}
            </div>
          </div>
          <div style={{ marginBottom:14 }}>
            <label>Efectivo</label>
            <select value={legajoSel} onChange={e => setLegajoSel(e.target.value)}>
              <option value="">— Seleccionar efectivo —</option>
              {efectivos.map(e => {
                const h = horasAsig[e.legajo] || 0
                const tope = h >= 180
                const yaAsignado = esNuevo && turnosDelDia ? turnosDelDia.some(t => t.legajo === e.legajo && t.turno === turnoSel) : false
                const disabled = tope || yaAsignado
                return <option key={e.legajo} value={e.legajo} disabled={disabled}>
                  {tope ? '⛔ TOPE — ' : yaAsignado ? '✓ Ya asignado — ' : ''}{e.legajo ? `[${e.legajo}] ` : ''}{e.nombre} — {h} hs
                </option>
              })}
            </select>
          </div>
          {efSel && (
            <div style={{ background:'#1a1d27',borderRadius:8,padding:'10px 12px',fontSize:12 }}>
              <div style={{ display:'flex',justifyContent:'space-between' }}>
                <span style={{ color:'#e8eaf0',fontWeight:500 }}>{efSel.nombre}</span>
                <span style={{ color:colorHs,fontWeight:500 }}>{hs} hs / 180</span>
              </div>
              {hs >= 180 && <div style={{ color:'#F09595',fontSize:11,marginTop:4 }}>Este efectivo alcanzó el tope de horas.</div>}
            </div>
          )}
        </div>
        <div style={{ padding:'12px 16px',borderTop:'0.5px solid rgba(255,255,255,0.06)',display:'flex',justifyContent:'space-between' }}>
          <div>
            {!esNuevo && !confirmElim && <button className="btn btn-sm" style={{ color:'#F09595',borderColor:'rgba(240,149,149,0.3)' }} onClick={() => setConfirmElim(true)}>Eliminar</button>}
            {!esNuevo && confirmElim && (
              <div style={{ display:'flex',gap:6,alignItems:'center' }}>
                <span style={{ fontSize:12,color:'#F09595' }}>¿Confirmar?</span>
                <button className="btn btn-sm" style={{ background:'#E24B4A',color:'#fff',border:'none' }} onClick={() => onEliminar(turno)}>Sí</button>
                <button className="btn btn-sm" onClick={() => setConfirmElim(false)}>No</button>
              </div>
            )}
          </div>
          <div style={{ display:'flex',gap:8 }}>
            <button className="btn btn-sm" onClick={onClose}>Cancelar</button>
            <button className="btn btn-sm" disabled={!legajoSel||guardando} style={{ background:'rgba(200,168,75,0.15)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.4)' }} onClick={handleGuardar}>
              {guardando ? 'Guardando...' : esNuevo ? 'Agregar' : 'Guardar'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// ── Estadística de un efectivo (botón 📊 en la ficha de Personal) ──
// Solo lee. Se vuelve a leer de la base cada vez que se abre y cada 30 segundos mientras está abierta,
// así los números siempre son los que hay en ese momento (guardias asignadas y disponibilidad cargada).
function EstadisticaEfectivo({ ef, onClose }) {
  const [filas, setFilas] = useState(null)
  const [error, setError] = useState('')
  const [hora, setHora] = useState('')
  const cargar = async () => {
    try {
      const sectores = SECTORES_POR_LUGAR[APP_LUGAR] || []
      const [tRes, dRes] = await Promise.all([
        supabase.from('turnos').select('mes, anio, dia, turno, sector').eq('legajo', ef.legajo).in('sector', sectores).limit(10000),
        supabase.from('disponibilidad').select('mes, anio, dia').eq('legajo', ef.legajo).eq('lugar', APP_LUGAR).limit(10000),
      ])
      if (tRes.error || dRes.error) throw new Error((tRes.error || dRes.error).message || 'No se pudo leer')
      const por = {}
      const get = (a, m) => { const k = a * 100 + m; if (!por[k]) por[k] = { anio: a, mes: m, guardias: 0, dias: new Set() }; return por[k] }
      for (const t of (tRes.data || [])) get(parseInt(t.anio, 10), parseInt(t.mes, 10)).guardias++
      for (const r of (dRes.data || [])) get(parseInt(r.anio, 10), parseInt(r.mes, 10)).dias.add(parseInt(r.dia, 10))
      const lista = Object.values(por).sort((a, b) => (b.anio * 100 + b.mes) - (a.anio * 100 + a.mes))
      setFilas(lista)
      setError('')
      setHora(new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }))
    } catch (e) {
      setError('No se pudo leer la estadística: ' + (e.message || e))
    }
  }
  useEffect(() => {
    cargar()
    const id = setInterval(cargar, 30000)
    return () => clearInterval(id)
  }, [ef.legajo])
  const fmt = x => Number(x).toLocaleString('es-AR', { maximumFractionDigits: 1 })
  const conGuardias = (filas || []).filter(f => f.guardias > 0)
  const conDisp = (filas || []).filter(f => f.dias.size > 0)
  const totalG = conGuardias.reduce((a, f) => a + f.guardias, 0)
  const promG = conGuardias.length ? totalG / conGuardias.length : 0
  const caja = (titulo, valor, sub, color) => (
    <div style={{ background: `${color}14`, border: `0.5px solid ${color}40`, borderRadius: 8, padding: '10px 12px' }}>
      <div style={{ fontSize: 10, color: 'var(--text-muted)', marginBottom: 3 }}>{titulo}</div>
      <div style={{ fontSize: 20, fontWeight: 500, color, lineHeight: 1.1 }}>{valor}</div>
      {sub && <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 3 }}>{sub}</div>}
    </div>
  )
  return (
    <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.6)',zIndex:50,display:'flex',alignItems:'center',justifyContent:'center',padding:20 }} onClick={onClose}>
      <div style={{ background:'#13151f',borderRadius:12,border:'0.5px solid rgba(200,168,75,0.2)',width:'100%',maxWidth:560,maxHeight:'90vh',display:'flex',flexDirection:'column',overflow:'hidden' }} onClick={e => e.stopPropagation()}>
        <div style={{ padding:'14px 16px',borderBottom:'0.5px solid rgba(200,168,75,0.15)',display:'flex',justifyContent:'space-between',alignItems:'center',background:'rgba(200,168,75,0.06)',gap:10 }}>
          <div style={{ minWidth:0 }}>
            <h3 style={{ fontSize:14,fontWeight:500,color:'#c8a84b',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap' }}>📊 {ef.nombre}</h3>
            <div style={{ fontSize:10,color:'var(--text-muted)',marginTop:2 }}>Leg. {ef.legajo} · {APP_LUGAR}</div>
          </div>
          <div style={{ display:'flex',gap:6,flexShrink:0 }}>
            <button className="btn btn-sm" onClick={cargar}>Actualizar</button>
            <button className="btn btn-sm" onClick={onClose}>Cerrar</button>
          </div>
        </div>
        <div style={{ padding:16,overflowY:'auto',flex:1 }}>
          {error && <div className="alert alert-err" style={{ marginBottom:12 }}>{error}</div>}
          {!filas && !error && <div style={{ fontSize:12,color:'var(--text-muted)' }}>Cargando…</div>}
          {filas && (
            <>
              <div style={{ display:'grid',gridTemplateColumns:'repeat(2,1fr)',gap:8,marginBottom:14 }}>
                {caja('Meses que cargó disponibilidad', conDisp.length, conDisp.length ? conDisp.map(f => MESES_NOMBRES[f.mes - 1].slice(0, 3)).reverse().join(' · ') : 'Todavía no cargó', '#378ADD')}
                {caja('Meses con guardias', conGuardias.length, `${totalG} guardias · ${fmt(totalG * HORAS_TURNO)} hs en total`, '#c8a84b')}
                {caja('Promedio mensual de guardias', fmt(promG), 'por mes con guardias', '#1D9E75')}
                {caja('Promedio mensual de horas', fmt(promG * HORAS_TURNO) + ' hs', `${HORAS_TURNO} hs por guardia`, '#D85A30')}
              </div>
              {filas.length === 0 ? (
                <div style={{ fontSize:12,color:'var(--text-hint)',fontStyle:'italic' }}>Todavía no hay guardias ni disponibilidad cargadas para este efectivo.</div>
              ) : (
                <table style={{ width:'100%',borderCollapse:'collapse',fontSize:12 }}>
                  <thead>
                    <tr style={{ color:'var(--text-muted)',fontSize:10,textAlign:'center' }}>
                      <th style={{ textAlign:'left',padding:'6px 4px',fontWeight:500,background:'transparent' }}>Mes</th>
                      <th style={{ padding:'6px 4px',fontWeight:500,textAlign:'center',background:'transparent' }}>Disponibilidad (días)</th>
                      <th style={{ padding:'6px 4px',fontWeight:500,textAlign:'center',background:'transparent' }}>Guardias</th>
                      <th style={{ padding:'6px 4px',fontWeight:500,textAlign:'center',background:'transparent' }}>Horas</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filas.map(f => (
                      <tr key={f.anio * 100 + f.mes} style={{ borderTop:'0.5px solid rgba(255,255,255,0.06)',textAlign:'center' }}>
                        <td style={{ textAlign:'left',padding:'7px 4px' }}>{MESES_NOMBRES[f.mes - 1]} {f.anio}</td>
                        <td style={{ padding:'7px 4px',color: f.dias.size ? '#378ADD' : 'var(--text-hint)' }}>{f.dias.size || '—'}</td>
                        <td style={{ padding:'7px 4px',color: f.guardias ? '#c8a84b' : 'var(--text-hint)' }}>{f.guardias || '—'}</td>
                        <td style={{ padding:'7px 4px',color: f.guardias ? '#c8a84b' : 'var(--text-hint)' }}>{f.guardias ? fmt(f.guardias * HORAS_TURNO) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <div style={{ fontSize:10,color:'var(--text-hint)',marginTop:12,lineHeight:1.5 }}>
                Las horas son guardias × {HORAS_TURNO} hs. El promedio se calcula sobre los meses en que tiene guardias asignadas. Se actualiza solo cada 30 segundos{hora ? ` (última lectura: ${hora})` : ''}.
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

function ModalPersonal({ datos, onClose, onGuardar, onEliminar, guardando, msg }) {
  const [form, setForm] = useState({ ...datos, lugar: datos.lugar || APP_LUGAR })
  const esNuevo = !datos.id
  return (
    <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.6)',zIndex:50,display:'flex',alignItems:'center',justifyContent:'center',padding:20 }}>
      <div style={{ background:'#13151f',borderRadius:12,border:'0.5px solid rgba(200,168,75,0.2)',width:'100%',maxWidth:560,maxHeight:'90vh',display:'flex',flexDirection:'column',overflow:'hidden' }}>
        <div style={{ padding:'14px 16px',borderBottom:'0.5px solid rgba(200,168,75,0.15)',display:'flex',justifyContent:'space-between',alignItems:'center',background:'rgba(200,168,75,0.06)' }}>
          <h3 style={{ fontSize:14,fontWeight:500,color:'#c8a84b' }}>{esNuevo ? 'Dar de alta efectivo' : 'Editar efectivo'}</h3>
          <button className="btn btn-sm" onClick={onClose}>Cerrar</button>
        </div>
        <div style={{ padding:16,overflowY:'auto',flex:1 }}>
          {msg && <div className={`alert ${msg.startsWith('Error') ? 'alert-err' : 'alert-ok'}`} style={{ marginBottom:12 }}>{msg}</div>}
          <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:10,marginBottom:4 }}>
            <div>
              <label>Legajo</label>
              <input type="text" placeholder="Ej: 71234" value={form.legajo||''} onChange={e => setForm({...form,legajo:e.target.value})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
              {!esNuevo && <p style={{ fontSize:10,color:'#EF9F27',marginTop:3 }}>⚠ Cambia la clave de acceso</p>}
            </div>
            <div>
              <label>DNI</label>
              <input type="text" placeholder="Ej: 39282445" value={form.dni||''} onChange={e => setForm({...form,dni:e.target.value})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
            </div>
          </div>
          <div style={{ marginBottom:8 }}>
            <label>Apellido y nombre</label>
            <input type="text" placeholder="Ej: GARCÍA, MARCOS" value={form.nombre||''} onChange={e => setForm({...form,nombre:e.target.value.toUpperCase()})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
          </div>
          <div style={{ marginBottom:8 }}>
            <label>Jerarquía</label>
            <input type="text" placeholder="Ej: SARGENTO (E.G.)" value={form.jerarquia||''} onChange={e => setForm({...form,jerarquia:e.target.value.toUpperCase()})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
          </div>
          <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:10,marginBottom:8 }}>
            <div>
              <label>Email</label>
              <input type="email" placeholder="ejemplo@gmail.com" value={form.email||''} onChange={e => setForm({...form,email:e.target.value})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
            </div>
            <div>
              <label>Teléfono (WhatsApp)</label>
              <input type="tel" placeholder="Ej: 2235123456" value={form.telefono||''} onChange={e => setForm({...form,telefono:e.target.value})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
            </div>
          </div>
          <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:10,marginBottom:8 }}>
            <div>
              <label>Lugar / Destino</label>
              <input value={APP_LUGAR} disabled style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.08)',borderRadius:8,fontSize:13,background:'#161820',color:COLOR_APP,outline:'none' }} />
            </div>
            <div>
              <label>Escalafón</label>
              <select value={form.tipo||'Uniformado'} onChange={e => setForm({...form,tipo:e.target.value})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }}>
                <option>Uniformado</option><option>Serv. General</option><option>Destacamento</option>
              </select>
            </div>
          </div>
          <div style={{ marginBottom:8 }}>
            <label>Sexo</label>
            <select value={form.sexo||''} onChange={e => setForm({...form,sexo:e.target.value})} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }}>
              <option value="">Sin especificar</option><option value="femenino">Femenino</option><option value="masculino">Masculino</option>
            </select>
          </div>
          <div style={{ marginBottom:4 }}>
            <label>📝 Nota / Recordatorio</label>
            <textarea value={form.notas||''} onChange={e => setForm({...form,notas:e.target.value})} rows={2} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:12,background:'#1e2130',color:'#e8eaf0',outline:'none',resize:'none' }} />
          </div>
          {!esNuevo && (
            <div style={{ marginTop:10,padding:'10px 12px',background:'rgba(239,159,39,0.06)',borderRadius:8,border:'0.5px solid rgba(239,159,39,0.2)' }}>
              <div style={{ fontSize:11,color:'#EF9F27',fontWeight:500,marginBottom:6 }}>🔑 Contraseña del efectivo</div>
              <div style={{ display:'flex',gap:8,alignItems:'center' }}>
                <span style={{ fontSize:11,color:'var(--text-muted)',flex:1 }}>
                  {form.password ? 'Tiene clave personalizada' : 'Usa su legajo como clave'}
                </span>
                <button className="btn btn-sm" style={{ fontSize:11,color:'#EF9F27',borderColor:'rgba(239,159,39,0.3)' }}
                  onClick={() => { if(confirm('¿Resetear la clave de ' + form.nombre + '? Volverá a usar su legajo.')) setForm({...form, password: null}) }}>
                  Resetear clave
                </button>
              </div>
            </div>
          )}
        </div>
        <div style={{ padding:'12px 16px',borderTop:'0.5px solid rgba(255,255,255,0.06)',display:'flex',justifyContent:'space-between' }}>
          <div>
            {!esNuevo && <button className="btn btn-sm" style={{ color:'#F09595',borderColor:'rgba(240,149,149,0.3)' }} onClick={() => { if(confirm('¿Eliminar este efectivo?')) onEliminar(form) }}>Eliminar</button>}
          </div>
          <div style={{ display:'flex',gap:8 }}>
            <button className="btn btn-sm" onClick={onClose}>Cancelar</button>
            <button className="btn btn-sm" disabled={guardando||!form.legajo||!form.nombre} style={{ background:'rgba(200,168,75,0.15)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.4)' }} onClick={() => onGuardar({...form, lugar: APP_LUGAR})}>
              {guardando ? 'Guardando...' : esNuevo ? 'Dar de alta' : 'Guardar'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

export default function AdminApp() {
  const router = useRouter()
  const [mesSeleccionado, setMesSeleccionado] = useState(MES_ACTUAL)
  const [anioSeleccionado, setAnioSeleccionado] = useState(ANIO_ACTUAL)
  // Candadito de mes (pedido: "que me deje en un mes de trabajo, para no ir
  // cambiando y permitirme a cometer errores"): mesSeleccionado/anioSeleccionado
  // nunca se guardaban en ningún lado, así que al recargar la página siempre
  // arrancaban en el mes/año REAL de hoy. Con el candado activo: 1) el mes/año
  // con el que se entró la última vez se restaura solo al volver a entrar (ver
  // el useEffect de montaje, junto a polad_ventanas_), en vez de resetear al
  // mes de hoy; 2) los selectores de mes/año quedan deshabilitados mientras
  // esté puesto, para que no se toquen por error.
  const [mesBloqueado, setMesBloqueado] = useState(false)
  const MES = mesSeleccionado
  const ANIO = anioSeleccionado
  const DIAS_MES = new Date(ANIO, MES, 0).getDate()
  const NOMBRE_MES = MESES_NOMBRES[MES-1] + ' ' + ANIO
  const NOMBRE_MES_SOLO = MESES_NOMBRES[MES-1]
  const [vista, setVista] = useState('personal')
  const [efectivos, setEfectivos] = useState([])
  const [disponibilidad, setDisponibilidad] = useState({})
  const [turnos, setTurnos] = useState({})
  const [quitarSel, setQuitarSel] = useState({}) // legajo -> ids de guardias marcadas para sacar (tarjeta del efectivo)
  const [quitando, setQuitando] = useState(false)
  const [horasAsig, setHorasAsig] = useState({})
  const [loading, setLoading] = useState(true)
  const [notificados, setNotificados] = useState(new Map()) // legajo → timestamp ISO
  const [recordados, setRecordados] = useState(new Map()) // legajo → timestamp ISO (recordatorio de disponibilidad)
  const [generando, setGenerando] = useState(false)
  const [msgGen, setMsgGen] = useState(null)
  const [modalTurno, setModalTurno] = useState(null)
  const [modalPersonal, setModalPersonal] = useState(null)
  const [estadEf, setEstadEf] = useState(null)
  const [guardandoPersonal, setGuardandoPersonal] = useState(false)
  const [msgPersonal, setMsgPersonal] = useState(null)
  const [efDetalle, setEfectivoDetalle] = useState(null)
  const [filtroDia, setFiltroDia] = useState(1)
  // Arrastrar y soltar en Edición manual (ver handleDropTurno): solo guarda
  // sobre qué puesto o efectivo está pasando el arrastre ahora mismo, para
  // resaltarlo — nada de esto se persiste, es puramente visual.
  const [dragOverKey, setDragOverKey] = useState(null)
  const [config, setConfig] = useState({ totalHoras: 2400, pctUniformados: 60, pctGeneral: 40 })
  const [ventanas, setVentanas] = useState({ dia: '', horaInicio: '08:00', horaFin: '20:00', mesVentana: MES_ACTUAL, anioVentana: ANIO_ACTUAL, mesApertura: MES_ACTUAL, anioApertura: ANIO_ACTUAL })
  const [ventanasGuardadas, setVentanasGuardadas] = useState(false)
  const [configGuardada, setConfigGuardada] = useState(false)
  const [planillaEf, setPlanillaEf] = useState(null)
  const [planillaManual, setPlanillaManual] = useState({})
  const [firmas, setFirmas] = useState({})
  const [firmaEditando, setFirmaEditando] = useState(null) // { legajo, file } o null
  const [cargandoPlanilla, setCargandoPlanilla] = useState(false)
  const [filasCache, setFilasCache] = useState([])
  const [manualDia, setManualDia] = useState(1)
  const [manualHorario, setManualHorario] = useState('')
  const [manualHoras, setManualHoras] = useState('')
  const [descargando, setDescargando] = useState(null)
  const [dispDelDia, setDispDelDia] = useState({ dia: null, data: [] })
  const [modalAsignar, setModalAsignar] = useState(null)
  const [efDisponibles, setEfDisponibles] = useState([])
  const [asignando, setAsignando] = useState(false)
  const [rellenandoDia, setRellenandoDia] = useState(null)
  const [rapidaLista, setRapidaLista] = useState([])
  const [rapidaCargando, setRapidaCargando] = useState(false)
  const [rapidaProcesando, setRapidaProcesando] = useState(false)
  const [revisandoCruces, setRevisandoCruces] = useState(false)
  const [informeVigia, setInformeVigia] = useState(null)   // { filas, mes, filtro } — informe del vigía entre destinos
  const [rapidaMsg, setRapidaMsg] = useState(null)
  const [rapidaNuevos, setRapidaNuevos] = useState([])
  // Tarjetas de "Sin guardias el mes anterior": cantidad + tipo de turno que
  // se está tipeando para cada legajo, antes de apretar "Asignar" (pedido:
  // "había colocado una opción de ponerle cantidad de días desde ahí, así en
  // cada uno que haya"). Se guarda por legajo porque puede haber varias
  // tarjetas abiertas a la vez, cada una con su propio valor.
  const [camposRapidaNuevos, setCamposRapidaNuevos] = useState({})
  // Referencia temporal para los que no tuvieron guardias el mes anterior: vive solo en esta pantalla (no se guarda en la base
  // ni crea ninguna regla). Si se recarga la página, vuelven a quedar como antes.
  const [nuevosReferencia, setNuevosReferencia] = useState(null)
  const [refNuevosInput, setRefNuevosInput] = useState('5')
  const [rapida24hs, setRapida24hs] = useState(new Set())
  const [rapidaDoble, setRapidaDoble] = useState(new Set())
  const [especiales, setEspeciales] = useState([])
  const [especialesModal, setEspecialesModal] = useState(true)
  const [nuevoEspecialTipo, setNuevoEspecialTipo] = useState('24hs')
  const [nuevoEspecialLeg1, setNuevoEspecialLeg1] = useState('')
  const [nuevoEspecialLeg2, setNuevoEspecialLeg2] = useState('')
  // Puesto fijo (Paso 3B): configuración editable por efectivo de un sector (y,
  // opcionalmente, un turno) exclusivo — nunca se lo asigna en otro sector por
  // ningún mecanismo automático (Asignación rápida, Asignar guardias rápido,
  // Completar día, Generar turnos). Ver efectivo_puesto_fijo (tabla nueva).
  const [puestoFijoReglas, setPuestoFijoReglas] = useState([])
  const [puestoFijoModal, setPuestoFijoModal] = useState(true)
  const [nuevoPuestoLeg, setNuevoPuestoLeg] = useState('')
  const [nuevoPuestoSector, setNuevoPuestoSector] = useState('')
  const [nuevoPuestoTurno, setNuevoPuestoTurno] = useState('')
  // Cantidad fija de guardias (objetivo individual): en vez de que "Asignación
  // rápida" derive el objetivo de un efectivo de la cantidad del mes anterior,
  // una regla activa acá lo REEMPLAZA directamente (nunca se suma ni se resta).
  // Ver efectivo_objetivo_fijo (tabla nueva).
  const [objetivoReglas, setObjetivoReglas] = useState([])
  const [objetivoModal, setObjetivoModal] = useState(true)
  const [nuevoObjetivoLeg, setNuevoObjetivoLeg] = useState('')
  const [nuevoObjetivoCantidad, setNuevoObjetivoCantidad] = useState('')
  // Modalidad de la nueva cantidad fija (solo HIGA): 'ordinaria' por defecto. En UPA/MODULAR todo sigue como siempre.
  const [nuevoObjetivoModalidad, setNuevoObjetivoModalidad] = useState('ordinaria')
  // Resumen previo a guardar (nombre, legajo, cantidad anterior/nueva, diferencia, modalidad). Nada se guarda hasta confirmar.
  const [objetivoConfirm, setObjetivoConfirm] = useState(null)
  // Ajustes de objetivo hechos con los botones [−] [+] del panel de efectivos (solo HIGA, desde enero 2027).
  // Viven SOLO en pantalla hasta que el administrador confirma: mientras tanto no se escribe nada en la base.
  const [ajustesObj, setAjustesObj] = useState({})            // legajo -> nuevo objetivo (pendiente)
  const [ajustesConfirm, setAjustesConfirm] = useState(null)  // resumen final antes del guardado conjunto
  const [ajustesGuardando, setAjustesGuardando] = useState(false)
  const [objetivoDuplicados, setObjetivoDuplicados] = useState([])   // reglas activas duplicadas heredadas: solo se informan
  const objetivosFirma = useRef(null)   // «firma» de las cantidades fijas vigentes con las que se armó la lista (para detectar cambios hechos desde otra sesión)
  const lecturasOk = useRef({ todo: true, objetivo: true, especiales: true, puesto: true, rapida: true })   // si una lectura necesaria falla, no se asigna ni se guarda nada
  // Un solo panel colapsable "Reglas especiales" con pestañas para Casos
  // especiales / Puestos fijos / Cantidad fija, en vez de 3 paneles separados
  // uno debajo del otro — mismo contenido, menos altura en pantalla.
  const [reglasModal, setReglasModal] = useState(true)
  const [reglasTab, setReglasTab] = useState('especiales')
  const [buscarLegajoInput, setBuscarLegajoInput] = useState('')
  const [buscarLegajoResultado, setBuscarLegajoResultado] = useState(null)
  const [buscarLegajoCargando, setBuscarLegajoCargando] = useState(false)
  const [buscarLegajoError, setBuscarLegajoError] = useState(null)
  const [mounted, setMounted] = useState(false)
  const [lugarDetectado, setLugarDetectado] = useState(APP_LUGAR)
  const [loginAdmin, setLoginAdmin] = useState(null) // null=verificando, false=logueado, {legajo,pass,error,loading}=mostrando form
  const adminLoggedIn = useRef(false)
  // ── Disponibilidad fuera de término (solo HIGA por ahora): carga/edición
  // manual de la disponibilidad de UN efectivo, hecha por un administrador,
  // sin reabrir la ventana de inscripción general — ver abrirDispAdmin()
  // más abajo. Esta función ya se probó antes y quedó fuera del panel real
  // porque depende de una sesión de servidor que el login de abajo no
  // establecía; handleLoginAdmin ahora intenta establecerla como un
  // agregado de solo lectura, sin tocar en nada el login de siempre.
  const [modalDispAdmin, setModalDispAdmin] = useState(null) // { legajo, nombre } | null
  const [dispAdminCargando, setDispAdminCargando] = useState(false)
  const [dispAdminDiasOriginal, setDispAdminDiasOriginal] = useState({})
  const [dispAdminDias, setDispAdminDias] = useState({})
  const [dispAdminTurnosAsignados, setDispAdminTurnosAsignados] = useState([])
  const [dispAdminMotivo, setDispAdminMotivo] = useState('')
  const [dispAdminGuardando, setDispAdminGuardando] = useState(false)
  const [dispAdminResultado, setDispAdminResultado] = useState(null)
  const [dispAdminPaso, setDispAdminPaso] = useState('editar') // 'editar' | 'confirmar'

  useEffect(() => {
    const lugar = _detectLugar()
    setLugarDetectado(lugar)
    setMounted(true)
    const u = localStorage.getItem('polad_user')
    if (!u) { setLoginAdmin({ legajo: '', pass: '', error: '', loading: false }); return }
    const parsed = JSON.parse(u)
    if (!parsed.es_admin) { setLoginAdmin({ legajo: '', pass: '', error: '', loading: false }); return }
    adminLoggedIn.current = true
    setLoginAdmin(false)
    // Cargar notificados del mes actual
    try {
      const nKey = `polad_notif_${MES}_${ANIO}_${lugar}`
      const saved = localStorage.getItem(nKey)
      if (saved) setNotificados(new Map(JSON.parse(saved)))
    } catch(e) {}
    const v = localStorage.getItem(`polad_ventanas_${lugar}`)
    if (v) try { setVentanas(JSON.parse(v)) } catch(e) {}
    // Candadito de mes (ver comentario junto a mesBloqueado más arriba): si
    // había un mes/año guardado con el candado puesto, se restaura ACÁ, antes
    // de cargar nada, en vez de dejar el mes/año de hoy por default.
    const mb = localStorage.getItem(`polad_mes_bloqueado_${lugar}`)
    if (mb) {
      try {
        const { mes, anio } = JSON.parse(mb)
        if (mes >= 1 && mes <= 12 && anio >= 2000) {
          setMesSeleccionado(mes); setAnioSeleccionado(anio); setMesBloqueado(true)
        }
      } catch(e) {}
    }
    const now = new Date()
    supabase.from('configuracion').select('*').eq('lugar', lugar).maybeSingle().then(({ data: cfg }) => {
      if (cfg) {
        const v2 = { dia: cfg.dia?.toString()||'', horaInicio: cfg.hora_inicio||'08:00', horaFin: cfg.hora_fin||'20:00', mesVentana: cfg.mes||now.getMonth()+1, anioVentana: cfg.anio||now.getFullYear(), mesApertura: cfg.mes_apertura||now.getMonth()+1, anioApertura: cfg.anio_apertura||now.getFullYear() }
        setVentanas(v2)
        localStorage.setItem(`polad_ventanas_${lugar}`, JSON.stringify(v2))
      }
    })
    setTimeout(() => cargarTodo(lugar), 0)
  }, [])

  // Candadito de mes: al activarlo guarda el mes/año actual (el que se estaba
  // viendo en ese momento) en localStorage y deshabilita los selectores; al
  // desactivarlo solo borra lo guardado (el mes/año con el que se estaba se
  // mantiene hasta que se cambie a mano).
  function toggleBloqueoMes() {
    if (mesBloqueado) {
      localStorage.removeItem(`polad_mes_bloqueado_${lugarDetectado}`)
      setMesBloqueado(false)
    } else {
      localStorage.setItem(`polad_mes_bloqueado_${lugarDetectado}`, JSON.stringify({ mes: mesSeleccionado, anio: anioSeleccionado }))
      setMesBloqueado(true)
    }
  }

  function marcarNotificado(legajo) {
    setNotificados(prev => {
      const next = new Map(prev)
      next.set(legajo, new Date().toISOString())
      try {
        const nKey = `polad_notif_${MES}_${ANIO}_${APP_LUGAR}`
        localStorage.setItem(nKey, JSON.stringify([...next]))
      } catch(e) {}
      return next
    })
  }

  function marcarRecordado(legajo) {
    setRecordados(prev => {
      const next = new Map(prev)
      next.set(legajo, new Date().toISOString())
      try { localStorage.setItem(`polad_recordo_${MES}_${ANIO}_${APP_LUGAR}`, JSON.stringify([...next])) } catch(e) {}
      return next
    })
  }
  function desmarcarRecordado(legajo) {
    setRecordados(prev => {
      const next = new Map(prev)
      next.delete(legajo)
      try { localStorage.setItem(`polad_recordo_${MES}_${ANIO}_${APP_LUGAR}`, JSON.stringify([...next])) } catch(e) {}
      return next
    })
  }
  useEffect(() => { setAjustesObj({}); setAjustesConfirm(null) }, [MES, ANIO])
  useEffect(() => {
    try {
      const saved = localStorage.getItem(`polad_recordo_${MES}_${ANIO}_${APP_LUGAR}`)
      setRecordados(new Map(saved ? JSON.parse(saved) : []))
    } catch(e) { setRecordados(new Map()) }
  }, [MES, ANIO])

  function desmarcarNotificado(legajo) {
    setNotificados(prev => {
      const next = new Map(prev)
      next.delete(legajo)
      try {
        const nKey = `polad_notif_${MES}_${ANIO}_${APP_LUGAR}`
        localStorage.setItem(nKey, JSON.stringify([...next]))
      } catch(e) {}
      return next
    })
  }

  useEffect(() => { if (mounted && adminLoggedIn.current) cargarTodo(lugarDetectado) }, [mesSeleccionado, anioSeleccionado, mounted, lugarDetectado])
  useEffect(() => {
    if (mounted && vista === 'rapida') { cargarTodo(lugarDetectado).then(() => { cargarRapida(); cargarEspeciales(); cargarObjetivoFijo() }) }
  }, [vista, mesSeleccionado, anioSeleccionado, mounted])
  // Refresca la grilla de Disponibilidad cada vez que se entra a esa pestaña, para que no
  // quede desactualizada si alguien cargó disponibilidad después de la carga inicial de la página.
  useEffect(() => { if (mounted && adminLoggedIn.current && (vista === 'disponibilidad' || vista === 'calendario')) cargarTodo(lugarDetectado) }, [vista])

  useEffect(() => {
    if (!mounted) return
    async function cargarDispDia() {
      // Si la lectura falla NO se interpreta como "nadie cargó disponibilidad": se marca el error.
      let j = null
      try { j = await fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&dia=${filtroDia}&lugar=${lugarDetectado}`).then(r => r.json()) } catch (e) { j = { error: String((e && e.message) || e) } }
      if (!j || j.error || !Array.isArray(j.data)) setDispDelDia({ dia: filtroDia, data: [], error: true })
      else setDispDelDia({ dia: filtroDia, data: j.data })
    }
    cargarDispDia()
  }, [filtroDia, mesSeleccionado, anioSeleccionado, mounted])

  async function cargarTodo(lugar) {
    const L = lugar || lugarDetectado || APP_LUGAR
    const sectores = SECTORES_POR_LUGAR[L] || SECTORES_POR_LUGAR['HIGA']
    setLoading(true)
    try {
      const [efsRes, dispRes, turnsRes, puestoFijoRes] = await Promise.all([
        supabase.from('efectivos').select('*').eq('es_admin', false).eq('lugar', L).order('nombre'),
        fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&lugar=${L}`).then(r => r.json()),
        supabase.from('turnos').select('*').eq('mes', MES).eq('anio', ANIO).in('sector', sectores).limit(10000),
        supabase.from('efectivo_puesto_fijo').select('*').eq('lugar', L).eq('activo', true),
      ])
      // Si una lectura necesaria falla NO se interpreta como "no hay registros": se marca y las asignaciones quedan bloqueadas.
      const pfFaltaTabla = !!(puestoFijoRes?.error && /does not exist|no existe|could not find the table|PGRST205|42P01/i.test((puestoFijoRes.error.message || '') + ' ' + (puestoFijoRes.error.code || '')))
      const errorLectura = efsRes.error || turnsRes.error || (!dispRes || dispRes.error || !Array.isArray(dispRes.data) ? { message: 'disponibilidad' } : null) || (puestoFijoRes?.error && !pfFaltaTabla ? puestoFijoRes.error : null)
      lecturasOk.current.todo = !errorLectura
      if (errorLectura) {
        setRapidaMsg('⛔ No se pudo leer toda la información (' + (errorLectura.message || 'error de lectura') + '). Hasta que se pueda leer, no se asigna ni se guarda nada. Tocá "Actualizar".')
        console.error('[POLAD] Lectura incompleta:', errorLectura)
        return
      }
      const efs = efsRes.data, turns = turnsRes.data
      const disp = dispRes.data
      setEfectivos(efs || [])
      // Si la tabla todavía no existe en esta base (migración no aplicada), puestoFijoRes.error
      // va a venir seteado — se ignora en silencio (equivale a "sin reglas configuradas"), nunca
      // rompe la carga del resto de la pantalla por una tabla opcional que falte.
      setPuestoFijoReglas(puestoFijoRes?.data || [])
      const dispMap = {}
      ;(disp || []).forEach(d => {
        const k = normLegajo(d.legajo)
        if (!dispMap[k]) dispMap[k] = {}
        dispMap[k][d.dia] = { turno: d.turno }
      })
      setDisponibilidad(dispMap)
      const turnosMap = {}; const hsMap = {}
      ;(turns || []).forEach(t => {
        if (!turnosMap[t.legajo]) turnosMap[t.legajo] = []
        turnosMap[t.legajo].push(t)
        hsMap[t.legajo] = (hsMap[t.legajo] || 0) + HORAS_TURNO
      })
      setTurnos(turnosMap)
      setHorasAsig(hsMap)
    } catch(e) {
      lecturasOk.current.todo = false
      console.error('[POLAD] Error al cargar datos:', e)
    } finally {
      setLoading(false)
    }
  }

  async function generarTurnos() {
    const L0 = lugarDetectado
    if (hayTurnos) {
      alert(`ℹ Ya hay ${todosLosTurnos.length} guardia(s) cargadas en ${L0} para ${NOMBRE_MES}.\n\nEsta herramienta ya NO borra ni regenera guardias existentes (las guardias designadas nunca se eliminan por iniciativa del sistema). Para completar lo que falta usá «Asignación rápida»; si realmente querés empezar de cero, borrá el mes a propósito con «Borrar» y generá después.`)
      return
    }
    setGenerando(true); setMsgGen(null)
    const L = lugarDetectado
    const sectores = SECTORES_POR_LUGAR[L] || SECTORES_POR_LUGAR['HIGA']
    const esMod = L === 'MODULAR'
    const turnosLugar = esMod ? ['m','t','n'] : ['d','n']
    const horasTurno = esMod ? 8 : 12


    // Leer disponibilidad FRESCA desde Supabase (vía endpoint con clave de servicio,
    // para no depender de posibles políticas RLS de la clave pública)
    const dispFreshRes = await fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&lugar=${L}`).then(r => r.json())
    if (!dispFreshRes || dispFreshRes.error || !Array.isArray(dispFreshRes.data)) { setGenerando(false); alert('⛔ No se pudo leer la disponibilidad (' + ((dispFreshRes && dispFreshRes.error) || 'sin datos') + '). No se generó nada.'); return }
    const dispFresh = dispFreshRes.data

    // Construir mapa de disponibilidad
    const dispMap = {}
    ;(dispFresh || []).forEach(d => {
      const k = normLegajo(d.legajo)
      if (!dispMap[k]) dispMap[k] = {}
      // disponibilidades duplicadas del mismo día: se UNEN
      dispMap[k][d.dia] = turnosLugar.filter(tk => ((dispMap[k][d.dia] || '') + (d.turno || '')).includes(tk)).join('')
    })

    // Lectura fresca de las guardias de los TRES destinos (mes anterior, actual y siguiente) para aplicar las reglas globales.
    const vent = await leerTurnosVentana(MES, ANIO)
    if (vent.error) { setGenerando(false); alert('⛔ No se pudieron leer las guardias existentes (' + vent.error + '). No se generó nada.'); return }
    if ((vent.act || []).some(o => sectores.includes(o.sector))) { setGenerando(false); alert('ℹ Ya hay guardias cargadas en ' + L + ' para este mes: no se generó nada ni se borró nada. Actualizá la pantalla.'); return }
    const estadoGen = crearEstadoGuardias(vent, MES, ANIO)

    const pool = efectivos.map(e => ({ ...e, hs: 0 }))
    const nuevos = []

    // Puesto fijo (Paso 3B): un efectivo con regla activa nunca entra en el pool de
    // ningún otro sector — ver filtro de candidatos más abajo.
    const fijoPorLegajo = {}
    ;(puestoFijoReglas || []).forEach(r => { fijoPorLegajo[normLegajo(r.legajo)] = { sector: r.sector, turno: r.turno || null } })

    // Ordenar días por cantidad de candidatos disponibles (días difíciles primero)
    const diasOrdenados = Array.from({ length: DIAS_MES }, (_, i) => i + 1).sort((a, b) => {
      const candA = pool.filter(e => {
        const avail = (dispMap[normLegajo(e.legajo)] || {})[a] || ''
        return turnosLugar.some(t => avail.includes(t))
      }).length
      const candB = pool.filter(e => {
        const avail = (dispMap[normLegajo(e.legajo)] || {})[b] || ''
        return turnosLugar.some(t => avail.includes(t))
      }).length
      return candA - candB
    })

    for (const dia of diasOrdenados) {
      for (const turno of turnosLugar) {
        for (const sector of sectores) {
          const candidatos = pool.filter(e => {
            const avail = (dispMap[normLegajo(e.legajo)] || {})[dia] || ''
            const yaAsignado = nuevos.some(n => n.legajo === e.legajo && n.turno === turno && n.dia === dia)
            if (!avail.includes(turno) || yaAsignado) return false
            if (!estadoGen.puede(e.legajo, dia, turno, L).ok) return false   // 180 hs, superposición, 24 hs seguidas, descansos (tres destinos)
            // Puesto fijo: nunca elegir otro sector que el configurado (ni otro turno
            // si la regla especifica uno) — queda pendiente antes que asignarlo afuera.
            const fijo = fijoPorLegajo[normLegajo(e.legajo)]
            if (fijo) {
              if (fijo.sector !== sector) return false
              if (fijo.turno && fijo.turno !== turno) return false
            }
            return true
          }).sort((a, b) => a.hs - b.hs)
          candidatos.slice(0, cupoSlot(sector, turno)).forEach(e => {
            if (!estadoGen.puede(e.legajo, dia, turno, L).ok) return
            e.hs += horasTurno
            estadoGen.agregar(e.legajo, dia, turno, L)
            nuevos.push({ legajo: e.legajo, mes: MES, anio: ANIO, dia, turno, sector })
          })
        }
      }
    }

    let bloqueadasGen
    try { bloqueadasGen = await quitarCrucesAntesDeGuardar(nuevos, MES, ANIO) } catch (errG) { setGenerando(false); alert('⛔ ' + (errG?.message || 'No se pudo validar') + '. No se generó ni se guardó nada.'); return }
    const textoVigiaGen = resumenVigia(bloqueadasGen, leg => nombreCompleto(leg))
    // Un solo pedido: o se guardan todas o no se guarda ninguna (nunca queda un mes a medias).
    if (nuevos.length > 0) {
      const { error } = await supabase.from('turnos').insert(nuevos)
      if (error) { setGenerando(false); setMsgGen(null); alert('❌ Error guardando guardias: ' + describirErrorTurnos(error) + '\n\nNo se guardó ninguna guardia de esta operación.'); return }
    }
    setMsgGen(`Se generaron ${nuevos.length} asignaciones.`)
    if (textoVigiaGen) alert(textoVigiaGen)
    await cargarTodo(L); setGenerando(false)
  }

  async function asignarGuardiasAuto(legajo, cantidad, tipoTurno) {
    setAsignando(true)
    cantidad = parseInt(cantidad) || 0
    if (cantidad <= 0) { alert('Ingresá una cantidad válida.'); setAsignando(false); return }

    // Desde diciembre 2026 (noviembre 2026 y anteriores: igual que siempre):
    //  - la cantidad es el TOTAL deseado en el mes en este lugar (se descuentan las que ya tiene),
    //  - si el turno pedido no alcanza se completa con los otros turnos que cargó, informándolo,
    //  - un solo turno por fecha, descanso de 12 hs por horario real entre los tres lugares (y entre meses),
    //  - tope de 180 hs sumando los tres lugares, cupos, puesto fijo y cruces.
    const COMPLETAR_EXACTO = Number(ANIO) > 2026 || (Number(ANIO) === 2026 && Number(MES) >= 12)
    let avisoDoble = ''
    if (COMPLETAR_EXACTO && tipoTurno === 'doble') {
      // En esta asignación individual no se cargan varios turnos el mismo día. Los casos especiales (24 hs, doble turno)
      // siguen en la asignación masiva, que no se tocó.
      tipoTurno = 'mixto'
      avisoDoble = '\nℹ "Todos los turnos del día" no carga varios turnos en una misma fecha en la asignación individual: se tomó un turno por día (como "Mixto"). Los casos especiales de 24 hs y doble turno se asignan desde la asignación masiva.'
    }

    const ES_MOD = lugarDetectado === 'MODULAR'
    const horasTurno = ES_MOD ? 8 : 12
    const MAX_HS = 180
    const hsActuales = horasAsig[legajo] || 0
    const hsDisponibles = MAX_HS - hsActuales
    const maxGuardiasPorTope = Math.floor(hsDisponibles / horasTurno)

    if (maxGuardiasPorTope <= 0) {
      alert(`⛔ ${efectivos.find(e=>e.legajo===legajo)?.nombre?.split(',')[0]||legajo} ya alcanzó el tope de ${MAX_HS}hs.`)
      setAsignando(false)
      return
    }
    if (!COMPLETAR_EXACTO && cantidad > maxGuardiasPorTope) {
      cantidad = maxGuardiasPorTope
      alert(`⚠ Se ajustó la cantidad a ${cantidad} guardias para no superar el tope de ${MAX_HS}hs.\n(Tiene ${hsActuales}hs asignadas, le quedan ${hsDisponibles}hs disponibles)`)
    }

    // Puesto fijo (Paso 3B): si este efectivo tiene una regla activa, toda guardia
    // que se le asigne acá tiene que caer en su sector configurado (y en su turno,
    // si la regla especifica uno) — nunca en otro, por más libre que esté.
    const fijo = (() => {
      const r = (puestoFijoReglas || []).find(x => normLegajo(x.legajo) === normLegajo(legajo))
      return r ? { sector: r.sector, turno: r.turno || null } : null
    })()
    const nombreFijo = efectivos.find(e => e.legajo === legajo)?.nombre?.split(',')[0] || legajo
    if (fijo && fijo.turno && tipoTurno === 'doble') {
      alert(`⛔ ${nombreFijo} tiene puesto fijo en "${fijo.sector}" solo para el turno "${fijo.turno}". No se puede asignar "Todos" (24hs) porque cubre ambos turnos del día.\n\nElegí el turno "${fijo.turno}" en el selector.`)
      setAsignando(false)
      return
    }
    if (fijo && fijo.turno && tipoTurno !== fijo.turno && tipoTurno !== 'mixto') {
      alert(`⛔ ${nombreFijo} tiene puesto fijo en "${fijo.sector}" solo para el turno "${fijo.turno}". No se puede asignar el turno "${tipoTurno}".`)
      setAsignando(false)
      return
    }

    // Desde diciembre 2026 también se leen las guardias del mes anterior y del siguiente (descanso entre meses) y la
    // cantidad fija del efectivo (única excepción autorizada al descanso). Solo lectura.
    const mesAntD = Number(MES) === 1 ? 12 : Number(MES) - 1, anioAntD = Number(MES) === 1 ? Number(ANIO) - 1 : Number(ANIO)
    const mesSigD = Number(MES) === 12 ? 1 : Number(MES) + 1, anioSigD = Number(MES) === 12 ? Number(ANIO) + 1 : Number(ANIO)
    const [dispDataRes, rTEfEx, rTTodos, rTMesTodos, rTMesAnt, rTMesSig, rObjFijoR] = await Promise.all([
      COMPLETAR_EXACTO
        // Se lee toda la disponibilidad del lugar y se filtra por legajo normalizado (un espacio o una minúscula no hace perder días).
        ? fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&lugar=${lugarDetectado}`).then(r => r.json())
            .then(j => ({ ...j, data: (j.data || []).filter(d => normLegajo(d.legajo) === normLegajo(legajo)) }))
        : fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&lugar=${lugarDetectado}&legajo=${encodeURIComponent(legajo)}`).then(r => r.json()),
      supabase.from('turnos').select('dia, turno, sector').eq('legajo', legajo).eq('mes', MES).eq('anio', ANIO).in('sector', SECTORES_APP).limit(1000),
      supabase.from('turnos').select('dia, turno, sector').eq('mes', MES).eq('anio', ANIO).in('sector', SECTORES_APP).limit(10000),
      supabase.from('turnos').select('legajo, dia, turno, sector').eq('mes', MES).eq('anio', ANIO).limit(10000),
      COMPLETAR_EXACTO ? supabase.from('turnos').select('legajo, dia, turno, sector').eq('mes', mesAntD).eq('anio', anioAntD).limit(10000) : Promise.resolve({ data: [] }),
      COMPLETAR_EXACTO ? supabase.from('turnos').select('legajo, dia, turno, sector').eq('mes', mesSigD).eq('anio', anioSigD).limit(10000) : Promise.resolve({ data: [] }),
      COMPLETAR_EXACTO ? supabase.from('efectivo_objetivo_fijo').select('*').eq('lugar', lugarDetectado).eq('activo', true) : Promise.resolve({ data: [] }),   // select('*') trae también «modalidad» (ordinaria/especial); con la columna ausente sigue funcionando
    ])
    // Si una lectura necesaria falla NO se interpreta como "no hay registros": se detiene todo sin guardar nada.
    const errLecturaInd = [rTEfEx, rTTodos, rTMesTodos, rTMesAnt, rTMesSig, rObjFijoR].find(r => r && r.error)
    if (errLecturaInd || !dispDataRes || dispDataRes.error || !Array.isArray(dispDataRes.data)) {
      alert('⛔ No se pudo leer la información necesaria (' + ((errLecturaInd && errLecturaInd.error.message) || (dispDataRes && dispDataRes.error) || 'disponibilidad') + '). No se asignó ni se guardó nada.')
      setAsignando(false)
      return
    }
    const turnosEfDataExacto = rTEfEx.data, turnosTodos = rTTodos.data, turnosMesTodos = rTMesTodos.data, turnosMesAnt = rTMesAnt.data, turnosMesSig = rTMesSig.data, objetivoFijoRows = rObjFijoR.data
    const NUEVO_IND = reglasDefinitivasVigentes(MES, ANIO)
    // Guardias que ya tiene en ESTE lugar. Desde diciembre 2026 se toman por legajo normalizado (antes, por legajo exacto).
    const turnosEfData = COMPLETAR_EXACTO
      ? (turnosMesTodos || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo) && SECTORES_APP.includes(o.sector))
      : turnosEfDataExacto
    // Guardias de ESTA persona en OTROS lugares (mismo legajo aunque cambien espacios o mayúsculas): no se puede asignar nada que se superponga.
    const turnosOtrosLugares = (turnosMesTodos || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo) && !SECTORES_APP.includes(o.sector))

    // Desde diciembre 2026: la cantidad es el TOTAL deseado en este lugar y mes. Se descuentan las que ya tiene;
    // si ya tiene esa cantidad o más, no se agrega ni se quita nada.
    const totalPedido = cantidad
    const yaTenia = COMPLETAR_EXACTO ? (turnosEfData || []).length : 0
    if (COMPLETAR_EXACTO) {
      if (yaTenia >= totalPedido) {
        alert(`ℹ ${efectivos.find(e => normLegajo(e.legajo) === normLegajo(legajo))?.nombre?.split(',')[0] || legajo} ya tiene ${yaTenia} guardia${yaTenia === 1 ? '' : 's'} en ${lugarDetectado} este mes y pediste un total de ${totalPedido}. No se agregó ni se quitó nada.`)
        setAsignando(false)
        return
      }
      cantidad = totalPedido - yaTenia
    }

    // Desde diciembre 2026: tope de 180 hs sumando las guardias de los TRES lugares (antes solo contaba este lugar).
    // Nunca se baja de lo ya asignado: solo se recorta cuántas guardias NUEVAS se intentan.
    let avisoTope = ''
    let maxNuevasPorTope = Infinity
    if (COMPLETAR_EXACTO) {
      const hsTotales = (turnosMesTodos || [])
        .filter(o => normLegajo(o.legajo) === normLegajo(legajo))
        .reduce((acc, o) => acc + (lugarDeSectorGlobal(o.sector) === 'MODULAR' ? 8 : 12), 0)
      const maxPorTopeTotal = Math.floor((MAX_HS - hsTotales) / horasTurno)
      maxNuevasPorTope = maxPorTopeTotal
      if (maxPorTopeTotal <= 0) {
        alert(`⛔ ${efectivos.find(e => normLegajo(e.legajo) === normLegajo(legajo))?.nombre?.split(',')[0] || legajo} ya tiene ${hsTotales} hs sumando los tres lugares: alcanzó el tope de ${MAX_HS} hs. No se asignó nada.`)
        setAsignando(false)
        return
      }
      if (cantidad > maxPorTopeTotal) {
        avisoTope = `\n⚠ Para llegar al total faltaban ${cantidad}, pero tiene ${hsTotales} hs sumando los tres lugares: para no pasar ${MAX_HS} hs se pueden agregar como máximo ${maxPorTopeTotal}.`
        cantidad = maxPorTopeTotal
      }
    }
    const crucesVistos = new Map()
    function cruceConOtroLugar(dia, turno) {
      const rc = rangoTurnoGlobal(dia, turno, lugarDetectado)
      for (const o of turnosOtrosLugares) {
        const lo = lugarDeSectorGlobal(o.sector)
        if (seSuperponenGlobal(rc, rangoTurnoGlobal(parseInt(o.dia), o.turno, lo))) { crucesVistos.set(dia + '-' + turno, { dia, lugar: lo, diaO: o.dia, turnoO: o.turno }); return true }
      }
      return false
    }
    const dispData = dispDataRes.data

    const ocupacion = {}
    ;(turnosTodos || []).forEach(t => {
      const k = t.dia + '-' + t.turno + '-' + t.sector
      ocupacion[k] = (ocupacion[k] || 0) + 1
    })

    const yaAsignadosPorTurno = {}
    TURNOS_LUGAR.forEach(tk => {
      yaAsignadosPorTurno[tk] = new Set((turnosEfData || []).filter(t => t.turno === tk).map(t => parseInt(t.dia)))
    })

    const dispMap = {}
    ;(dispData || []).forEach(d => {
      const k = parseInt(d.dia)
      // Desde diciembre 2026: si un día tiene más de una fila (p. ej. una "d" y otra "n"), se juntan; antes quedaba solo la última.
      if (COMPLETAR_EXACTO && dispMap[k]) {
        dispMap[k] = TURNOS_LUGAR.filter(tk => (dispMap[k] + (d.turno || '')).includes(tk)).join('')
      } else {
        dispMap[k] = d.turno
      }
    })

    // Desde diciembre 2026: descanso de 12 hs por horario REAL entre todas sus guardias de los tres lugares, incluyendo
    // el mes anterior y el siguiente. Horarios: los mismos de siempre (rangoTurnoGlobal).
    // Única excepción autorizada: efectivo con "cantidad fija" en este lugar (no se le exige el descanso; nunca superposición).
    const excepcionDescanso = COMPLETAR_EXACTO && (objetivoFijoRows || []).some(r => normLegajo(r.legajo) === normLegajo(legajo) && !esFijaOrdinaria(r))
    const diasMesActD = new Date(Number(ANIO), Number(MES), 0).getDate()
    const diasMesAntD = new Date(anioAntD, mesAntD, 0).getDate()
    const rangosPropiosD = !COMPLETAR_EXACTO ? [] : [
      ...(turnosMesTodos || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo)).map(o => rangoTurnoGlobal(parseInt(o.dia), o.turno, lugarDeSectorGlobal(o.sector))),
      ...(turnosMesAnt || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo)).map(o => rangoTurnoGlobal(parseInt(o.dia) - diasMesAntD, o.turno, lugarDeSectorGlobal(o.sector))),
      ...(turnosMesSig || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo)).map(o => rangoTurnoGlobal(parseInt(o.dia) + diasMesActD, o.turno, lugarDeSectorGlobal(o.sector))),
    ]
    // Reglas definitivas (desde enero 2027): intervalos propios CON lugar, para calcular cadenas de servicio de los tres destinos.
    const intervalosPropiosD = !NUEVO_IND ? [] : [
      ...(turnosMesTodos || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo)).map(o => { const lg = lugarDeSectorGlobal(o.sector); const r = rangoTurnoGlobal(parseInt(o.dia), o.turno, lg); return { s: r[0], e: r[1], lugar: lg } }),
      ...(turnosMesAnt || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo)).map(o => { const lg = lugarDeSectorGlobal(o.sector); const r = rangoTurnoGlobal(parseInt(o.dia) - diasMesAntD, o.turno, lg); return { s: r[0], e: r[1], lugar: lg } }),
      ...(turnosMesSig || []).filter(o => normLegajo(o.legajo) === normLegajo(legajo)).map(o => { const lg = lugarDeSectorGlobal(o.sector); const r = rangoTurnoGlobal(parseInt(o.dia) + diasMesActD, o.turno, lg); return { s: r[0], e: r[1], lugar: lg } }),
    ]
    function descansoRealOk(dia, turno, asignadosHastaAhora) {
      if (NUEVO_IND) {
        const rcN = rangoTurnoGlobal(dia, turno, lugarDetectado)
        const nuevosIv = (asignadosHastaAhora || []).map(a => { const r = rangoTurnoGlobal(parseInt(a.dia), a.turno, lugarDetectado); return { s: r[0], e: r[1], lugar: lugarDetectado } })
        const ex = [...intervalosPropiosD, ...nuevosIv]
        const cand = [{ s: rcN[0], e: rcN[1], lugar: lugarDetectado }]
        if (!reglaAbsolutaOk(ex, cand).ok) return false                                   // máximo absoluto de 24 hs seguidas y 12 hs posteriores
        // Mismo destino: 12 hs de descanso (la cantidad fija ESPECIAL es la única excepción; nunca por encima del máximo absoluto)
        return excepcionDescanso ? true : descansoMismoDestinoOk(ex, cand, lugarDetectado, DESCANSO_MISMO_DESTINO_MIN).ok
      }
      const rc = rangoTurnoGlobal(dia, turno, lugarDetectado)
      const margen = excepcionDescanso ? 0 : 12 * 60
      const nuevosR = (asignadosHastaAhora || []).map(a => rangoTurnoGlobal(parseInt(a.dia), a.turno, lugarDetectado))
      return [...rangosPropiosD, ...nuevosR].every(r => rc[0] >= r[1] + margen || r[0] >= rc[1] + margen)
    }

    // Verifica descanso 12hs — solo HIGA/UPA con turnos de 12hs
    function cumpleDescanso(dia, turno, asignadosHastaAhora) {
      if (cruceConOtroLugar(dia, turno)) return false // se superpone con una guardia suya en otro lugar
      // Lo que ya tiene asignado en este lugar también cuenta (no solo lo que se asigna ahora)
      const conjunto = [...(turnosEfData || []).map(t => ({ dia: parseInt(t.dia), turno: t.turno })), ...asignadosHastaAhora]
      if (conjunto.some(a => a.dia === dia && a.turno === turno)) return false // ese mismo turno ya lo tiene (día + noche del mismo día sí se pueden cargar en pasadas distintas)
      // Desde diciembre 2026 (salvo el pedido "Todos"/doble, que es día+noche a propósito): nunca dos guardias en la misma
      // fecha, ni en este lugar ni en otro. Así no se arma día + noche en una misma fecha.
      if (COMPLETAR_EXACTO && tipoTurno !== 'doble') {
        if (conjunto.some(a => a.dia === dia)) return false
        // Desde enero 2027 entre destinos DISTINTOS se puede seguir sin descanso (rigen la superposición y el máximo de 24 hs seguidas).
        if (!NUEVO_IND && turnosOtrosLugares.some(o => parseInt(o.dia) === dia)) return false
        return descansoRealOk(dia, turno, asignadosHastaAhora)
      }
      if (ES_MOD) return true
      if (turno === 'd' && conjunto.some(a => a.dia === dia - 1 && a.turno === 'n')) return false // sale 08hs, entra 08hs → 0hs descanso
      if (turno === 'n' && conjunto.some(a => a.dia === dia + 1 && a.turno === 'd')) return false
      return true
    }

    // Rotación estricta: 1 guardia por sector antes de repetir
    // Cuenta cuántas veces fue asignado cada sector para este efectivo
    const conteoSector = {}
    SECTORES_APP.forEach(s => { conteoSector[s] = 0 })
    function getSector(dia, turno) {
      // Puesto fijo: el único sector posible es el configurado — nunca se elige
      // otro por más libre que esté. Si no hay cupo ahí, este día/turno queda sin
      // asignar (pendiente), nunca "cambia de sector en silencio".
      if (fijo) {
        if (fijo.turno && fijo.turno !== turno) return null
        return (ocupacion[dia+'-'+turno+'-'+fijo.sector] || 0) < cupoSlot(fijo.sector, turno) ? fijo.sector : null
      }
      // Ordenar sectores por los menos usados primero para distribuir parejo
      const sectoresOrdenados = [...SECTORES_APP].sort((a, b) => conteoSector[a] - conteoSector[b])
      for (const s of sectoresOrdenados) {
        if ((ocupacion[dia+'-'+turno+'-'+s] || 0) < cupoSlot(s, turno)) {
          conteoSector[s]++
          return s
        }
      }
      return null
    }

    // Distribuye N guardias espaciadas en el mes a partir de la lista de días disponibles
    // Si un día preferido no cumple descanso o no tiene sector, busca el siguiente disponible
    function asignarEspaciado(diasDisponibles, cantidadPedida, turnoKey) {
      if (diasDisponibles.length === 0) return []
      const resultado = []
      const asignados = [] // para control de descanso

      // Calcular intervalo ideal
      const intervalo = diasDisponibles.length > cantidadPedida
        ? Math.floor(diasDisponibles.length / cantidadPedida)
        : 1

      let idxBase = 0
      let intentos = 0

      while (resultado.length < cantidadPedida && intentos < diasDisponibles.length * 2) {
        intentos++
        // Día preferido según espaciado
        const idxPref = Math.min(idxBase, diasDisponibles.length - 1)
        
        // Buscar desde idxPref hacia adelante un día que cumpla todas las condiciones
        let encontrado = false
        for (let i = idxPref; i < diasDisponibles.length; i++) {
          const { dia, turno: dispTurno } = diasDisponibles[i]
          // Ya asignado este turno este día
          if ((yaAsignadosPorTurno[turnoKey]||new Set()).has(dia)) continue
          // Ya en resultado
          if (resultado.find(r => r.dia === dia && r.turno === turnoKey)) continue
          // Verificar disponibilidad del efectivo para este turno
          if (!dispTurno.includes(turnoKey)) continue
          // Verificar descanso
          if (!cumpleDescanso(dia, turnoKey, asignados)) continue
          // Buscar sector
          const s = getSector(dia, turnoKey)
          if (!s) continue
          // Todo OK — asignar
          resultado.push({ legajo, mes: MES, anio: ANIO, dia, turno: turnoKey, sector: s })
          asignados.push({ dia, turno: turnoKey })
          ocupacion[dia+'-'+turnoKey+'-'+s] = (ocupacion[dia+'-'+turnoKey+'-'+s] || 0) + 1
          ;(yaAsignadosPorTurno[turnoKey] || new Set()).add(dia)
          idxBase = i + 1 + (intervalo - 1) // saltar intervalo para espaciar
          encontrado = true
          break
        }
        if (!encontrado) break // no hay más días disponibles
      }
      // BARRIDO: el espaciado solo mira hacia adelante y puede dejar días libres atrás. Si todavía falta, se recorren TODOS los
      // días que cargó el efectivo (del 1 al fin de mes) y se completa con cualquiera que cumpla todo (turno, descanso, lugar libre).
      if (resultado.length < cantidadPedida) {
        for (const { dia, turno: dispTurno } of diasDisponibles) {
          if (resultado.length >= cantidadPedida) break
          if ((yaAsignadosPorTurno[turnoKey]||new Set()).has(dia)) continue
          if (resultado.find(r => r.dia === dia && r.turno === turnoKey)) continue
          if (!dispTurno.includes(turnoKey)) continue
          if (!cumpleDescanso(dia, turnoKey, asignados)) continue
          const s = getSector(dia, turnoKey)
          if (!s) continue
          resultado.push({ legajo, mes: MES, anio: ANIO, dia, turno: turnoKey, sector: s })
          asignados.push({ dia, turno: turnoKey })
          ocupacion[dia+'-'+turnoKey+'-'+s] = (ocupacion[dia+'-'+turnoKey+'-'+s] || 0) + 1
          ;(yaAsignadosPorTurno[turnoKey] || new Set()).add(dia)
        }
      }
      return resultado
    }

    const nuevos = []

    if (tipoTurno === 'doble') {
      // Desde diciembre 2026: cada día pedido suma todos los turnos del día; se recorta para no pasar las 180 hs (tres lugares).
      const cantDias = COMPLETAR_EXACTO ? Math.min(cantidad, Math.floor(maxNuevasPorTope / TURNOS_LUGAR.length)) : cantidad
      // Todos los turnos del día — buscar días donde el efectivo tiene TODOS los turnos
      const diasCandidatos = Object.entries(dispMap)
        .filter(([dia, turno]) => TURNOS_LUGAR.every(tk => turno.includes(tk)))
        .map(([dia, turno]) => ({ dia: parseInt(dia), turno }))
        .sort((a, b) => a.dia - b.dia)

      const diasElegidos = []
      const asignadosDoble = [] // lo ya elegido (todos los turnos de cada día) para controlar el descanso entre días
      const okDia = (dia, dispTurno) => TURNOS_LUGAR.every(tk => dispTurno.includes(tk) && cumpleDescanso(dia, tk, asignadosDoble))
      const elegir = (dia, dispTurno) => { diasElegidos.push({ dia, turno: dispTurno }); TURNOS_LUGAR.forEach(tk => asignadosDoble.push({ dia, turno: tk })) }
      const intervaloD = diasCandidatos.length > cantDias ? Math.floor(diasCandidatos.length / cantDias) : 1
      // Pasada espaciada
      for (let i = 0; i < diasCandidatos.length && diasElegidos.length < cantDias; i += intervaloD) {
        const { dia, turno: dispTurno } = diasCandidatos[i]
        if (okDia(dia, dispTurno)) { elegir(dia, dispTurno); continue }
        for (let j = i + 1; j < diasCandidatos.length; j++) {
          const { dia: d2, turno: t2 } = diasCandidatos[j]
          if (diasElegidos.some(x => x.dia === d2)) continue
          if (okDia(d2, t2)) { elegir(d2, t2); break }
        }
      }
      // BARRIDO: si faltan, se recorren todos los días con día+noche cargados
      for (const { dia, turno: dispTurno } of diasCandidatos) {
        if (diasElegidos.length >= cantDias) break
        if (diasElegidos.some(x => x.dia === dia)) continue
        if (okDia(dia, dispTurno)) elegir(dia, dispTurno)
      }

      for (const { dia, turno: dispTurno } of diasElegidos) {
        for (const tk of TURNOS_LUGAR) {
          if (!dispTurno.includes(tk)) continue
          const s = getSector(dia, tk)
          if (s) {
            nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: tk, sector: s })
            ocupacion[dia+'-'+tk+'-'+s] = (ocupacion[dia+'-'+tk+'-'+s] || 0) + 1
          }
        }
      }

    } else if (tipoTurno === 'mixto') {
      // Un turno por día, rotando entre los disponibles del efectivo
      const diasCandidatos = Object.entries(dispMap)
        .map(([dia, turno]) => ({ dia: parseInt(dia), turno }))
        .filter(({ dia, turno }) => TURNOS_LUGAR.some(tk => turno.includes(tk) && !(yaAsignadosPorTurno[tk]||new Set()).has(dia)))
        .sort((a, b) => a.dia - b.dia)

      const conteoTurnos = {}
      TURNOS_LUGAR.forEach(tk => { conteoTurnos[tk] = 0 })
      const asignadosMixto = []
      const intervaloM = diasCandidatos.length > cantidad ? Math.floor(diasCandidatos.length / cantidad) : 1
      let idxM = 0

      while (nuevos.length < cantidad && idxM < diasCandidatos.length) {
        const { dia, turno: dispTurno } = diasCandidatos[idxM]
        const turnosOk = TURNOS_LUGAR.filter(tk =>
          dispTurno.includes(tk) &&
          !(yaAsignadosPorTurno[tk]||new Set()).has(dia) &&
          cumpleDescanso(dia, tk, asignadosMixto)
        )
        if (turnosOk.length > 0) {
          const tk = turnosOk.sort((a, b) => conteoTurnos[a] - conteoTurnos[b])[0]
          const s = getSector(dia, tk)
          if (s) {
            nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: tk, sector: s })
            asignadosMixto.push({ dia, turno: tk })
            ocupacion[dia+'-'+tk+'-'+s] = (ocupacion[dia+'-'+tk+'-'+s] || 0) + 1
            conteoTurnos[tk]++
            ;(yaAsignadosPorTurno[tk]||new Set()).add(dia)
            idxM += intervaloM
          } else { idxM++ }
        } else { idxM++ }
      }
      // BARRIDO: si faltan, se recorren todos los días cargados desde el 1 (el salto de espaciado puede haber dejado días libres atrás).
      if (nuevos.length < cantidad) {
        for (const { dia, turno: dispTurno } of diasCandidatos) {
          if (nuevos.length >= cantidad) break
          if (asignadosMixto.some(a => a.dia === dia)) continue
          const turnosOk = TURNOS_LUGAR.filter(tk =>
            dispTurno.includes(tk) &&
            !(yaAsignadosPorTurno[tk]||new Set()).has(dia) &&
            cumpleDescanso(dia, tk, asignadosMixto)
          )
          if (turnosOk.length === 0) continue
          const tk = turnosOk.sort((a, b) => conteoTurnos[a] - conteoTurnos[b])[0]
          const s = getSector(dia, tk)
          if (!s) continue
          nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: tk, sector: s })
          asignadosMixto.push({ dia, turno: tk })
          ocupacion[dia+'-'+tk+'-'+s] = (ocupacion[dia+'-'+tk+'-'+s] || 0) + 1
          conteoTurnos[tk]++
          ;(yaAsignadosPorTurno[tk]||new Set()).add(dia)
        }
      }

    } else {
      // Turno específico — espaciado con búsqueda de alternativas
      const diasCandidatos = Object.entries(dispMap)
        .map(([dia, turno]) => ({ dia: parseInt(dia), turno }))
        .filter(({ dia, turno }) => turno.includes(tipoTurno) && !(yaAsignadosPorTurno[tipoTurno]||new Set()).has(dia))
        .sort((a, b) => a.dia - b.dia)

      const resultado = asignarEspaciado(diasCandidatos, cantidad, tipoTurno)
      nuevos.push(...resultado)

      // Desde diciembre 2026: si el turno pedido no alcanzó, se completa con los otros turnos que cargó, recorriendo
      // TODOS sus días del mes. Un solo turno por día (nunca día y noche juntos), y con las mismas reglas de siempre:
      // descanso de 12 hs, cupo del sector, cruce con otro lugar y puesto fijo. No toca nada ya asignado.
      if (COMPLETAR_EXACTO && nuevos.length < cantidad) {
        const otrosTurnos = TURNOS_LUGAR.filter(tk => tk !== tipoTurno)
        const ocupadoEseDia = dia => (turnosEfData || []).some(t => parseInt(t.dia) === dia) || nuevos.some(n => n.dia === dia)
        const diasOrden = Object.keys(dispMap).map(d => parseInt(d)).sort((a, b) => a - b)
        for (const tk of otrosTurnos) {
          for (const dia of diasOrden) {
            if (nuevos.length >= cantidad) break
            if (!(dispMap[dia] || '').includes(tk)) continue
            if (ocupadoEseDia(dia)) continue
            if (!cumpleDescanso(dia, tk, nuevos.map(n => ({ dia: n.dia, turno: n.turno })))) continue
            const s = getSector(dia, tk)
            if (!s) continue
            nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: tk, sector: s })
            ocupacion[dia + '-' + tk + '-' + s] = (ocupacion[dia + '-' + tk + '-' + s] || 0) + 1
            ;(yaAsignadosPorTurno[tk] || new Set()).add(dia)
          }
        }
      }
    }

    let bloqIndiv
    try { bloqIndiv = await quitarCrucesAntesDeGuardar(nuevos, MES, ANIO) } catch (errBI) { alert('⛔ ' + (errBI?.message || 'No se pudo validar') + '. No se asignó ni se guardó nada.'); setAsignando(false); return }
    bloqIndiv.forEach(b => crucesVistos.set('b' + b.dia + b.turno, { dia: b.dia, lugar: b.lugarO || 'otro destino', diaO: b.diaO, turnoO: b.turnoO, motivo: b.motivo }))
    const textoVigiaInd = resumenVigia(bloqIndiv, leg => nombreCompleto(leg))
    if (nuevos.length === 0) {
      alert('✗ No se pudo asignar ninguna guardia. Verificá disponibilidad, slots disponibles y que no se crucen con otro lugar.' + (textoVigiaInd ? `\n\n${textoVigiaInd}` : ''))
      setAsignando(false)
      return
    }

    // Un solo pedido: o se guardan todas o no se guarda ninguna.
    const { error: errInsInd } = await supabase.from('turnos').insert(nuevos)
    if (errInsInd) { setAsignando(false); alert('❌ Error guardando: ' + errInsInd.message + '\n\nNo se guardó ninguna guardia de este pedido. Actualizá la pantalla para ver el estado real.'); return }
    setModalAsignar(null)
    setAsignando(false)
    await cargarTodo(lugarDetectado)

    const nombre = efectivos.find(e => e.legajo === legajo)?.nombre?.split(',')[0] || legajo
    let msg = COMPLETAR_EXACTO
      ? `✓ Se agregaron ${nuevos.length} guardia${nuevos.length === 1 ? '' : 's'} a ${nombre}. Tenía ${yaTenia}, pediste un total de ${totalPedido}: queda con ${yaTenia + nuevos.length}.` + avisoTope + avisoDoble
      : `✓ Se asignaron ${nuevos.length} guardias a ${nombre}.`
    if (COMPLETAR_EXACTO && tipoTurno !== 'doble' && tipoTurno !== 'mixto') {
      const otros = nuevos.filter(t => t.turno !== tipoTurno)
      if (otros.length > 0) {
        const nomT = tk => (TURNOS_INFO.find(x => x.key === tk)?.label || tk)
        msg += `\nℹ El turno pedido (${nomT(tipoTurno)}) no alcanzaba: se completó con ${otros.length} en otro turno según su disponibilidad: ` +
          otros.sort((a, b) => a.dia - b.dia).map(t => `día ${t.dia} ${nomT(t.turno)}`).join(', ') + '.'
      }
    }
    if (crucesVistos.size > 0) {
      const lista = [...crucesVistos.values()].sort((a, b) => a.dia - b.dia).slice(0, 8)
      msg += `\n\n⚠ Se evitaron días por cruce de horario con otro lugar: ` + lista.map(c => c.motivo ? `día ${c.dia} (${c.motivo})` : `día ${c.dia} (ya tiene turno "${c.turnoO}" en ${c.lugar}, día ${c.diaO})`).join('; ')
    }
    if (textoVigiaInd) msg += `\n\n${textoVigiaInd}`
    if (nuevos.length < cantidad) {
      msg += COMPLETAR_EXACTO
        ? `\n⚠ Para llegar a ${totalPedido} faltaban ${cantidad}, pero se pudieron agregar ${nuevos.length}.`
        : `\n⚠ Se pedían ${cantidad} pero se pudieron asignar ${nuevos.length}.`
      // Motivo de cada día cargado que quedó sin usar (se revisaron TODOS los días del mes que cargó el efectivo)
      const turnosRev = (tipoTurno === 'doble' || tipoTurno === 'mixto' || COMPLETAR_EXACTO) ? TURNOS_LUGAR : [tipoTurno]
      const usados = [...(turnosEfData || []).map(t => ({ dia: parseInt(t.dia), turno: t.turno })), ...nuevos.map(t => ({ dia: parseInt(t.dia), turno: t.turno }))]
      const porMotivo = {}
      Object.keys(dispMap).map(d => parseInt(d)).sort((x, y) => x - y).forEach(dia => {
        if (nuevos.some(t => parseInt(t.dia) === dia)) return // los días usados en esta corrida no se informan
        const dt = dispMap[dia] || ''
        const cargados = turnosRev.filter(tk => dt.includes(tk))
        const rel = cargados.filter(tk => !usados.some(u => u.dia === dia && u.turno === tk))
        let m1 = null
        if (cargados.length === 0) m1 = 'no cargó ese turno'
        else if (rel.length === 0) m1 = 'ya la tiene cargada'
        else if (COMPLETAR_EXACTO && tipoTurno !== 'doble' && usados.some(u => u.dia === dia)) m1 = 'ya tiene otra guardia ese día'
        else if (rel.every(tk => cruceConOtroLugar(dia, tk))) m1 = 'cruce con otro lugar'
        else if (COMPLETAR_EXACTO && !NUEVO_IND && tipoTurno !== 'doble' && turnosOtrosLugares.some(o => parseInt(o.dia) === dia)) m1 = 'ya tiene guardia ese día en otro lugar'
        else if (COMPLETAR_EXACTO && rel.every(tk => !descansoRealOk(dia, tk, nuevos))) m1 = NUEVO_IND ? 'sin descanso o máximo de 24 hs seguidas' : 'sin descanso de 12 hs'
        else if (!COMPLETAR_EXACTO && rel.every(tk => (tk === 'd' && usados.some(u => u.dia === dia - 1 && u.turno === 'n')) || (tk === 'n' && usados.some(u => u.dia === dia + 1 && u.turno === 'd')))) m1 = 'sin descanso de 12 hs'
        else if (!rel.some(tk => (fijo ? [fijo.sector] : SECTORES_APP).some(sx => (ocupacion[dia+'-'+tk+'-'+sx] || 0) < cupoSlot(sx, tk) && (!fijo || !fijo.turno || fijo.turno === tk)))) m1 = 'sin lugar libre en el cronograma'
        else m1 = 'libre'
        ;(porMotivo[m1] = porMotivo[m1] || []).push(dia)
      })
      const partesM = Object.entries(porMotivo).filter(([k]) => k !== 'no cargó ese turno').map(([k, v]) => `${v.length} día${v.length === 1 ? '' : 's'} ${k === 'libre' ? 'libre(s) sin usar' : k} (${v.slice(0, 10).join(', ')}${v.length > 10 ? '…' : ''})`)
      if (partesM.length) msg += `\nDías cargados que no se usaron: ` + partesM.join('; ') + '.'
      if (fijo) msg += ` Tiene puesto fijo en "${fijo.sector}"${fijo.turno ? ` (turno "${fijo.turno}")` : ''} y no se la asigna en otro sector — el resto queda pendiente.`
    }
    alert(msg)
  }

  // Completar UN día: rellena los lugares libres con los efectivos disponibles
  // priorizando a los que tienen MENOS guardias en el mes. No carga de más.
  async function rellenarDiaAuto(dia) {
    if (rellenandoDia) return
    setRellenandoDia(dia)
    try {
      const L = lugarDetectado
      const sectores = SECTORES_POR_LUGAR[L] || SECTORES_POR_LUGAR['HIGA']
      const turnosLugar = L === 'MODULAR' ? ['m','t','n'] : ['d','n']
      const horasTurno = L === 'MODULAR' ? 8 : 12

      // Datos frescos desde Supabase: disponibilidad del día + turnos del mes
      const [dispDiaRes, turnosMesRes] = await Promise.all([
        fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&dia=${dia}&lugar=${L}`).then(r => r.json()),
        supabase.from('turnos').select('legajo, dia, turno, sector').eq('mes', MES).eq('anio', ANIO).in('sector', sectores).limit(10000)
      ])
      if (turnosMesRes.error || !dispDiaRes || dispDiaRes.error || !Array.isArray(dispDiaRes.data)) {
        setRellenandoDia(null)
        alert('❌ No se pudo leer la base para completar el día (' + ((turnosMesRes.error && turnosMesRes.error.message) || (dispDiaRes && dispDiaRes.error) || 'sin datos de disponibilidad') + ').\n\nNo se guardó nada.')
        return
      }
      const turnosMes = turnosMesRes.data
      const dispDia = dispDiaRes.data
      // Las reglas globales (180 hs, superposición, cadenas de 24 hs) se calculan con los TRES destinos, el mes anterior y el siguiente.
      const vent = await leerTurnosVentana(MES, ANIO)
      if (vent.error) { setRellenandoDia(null); alert('❌ No se pudo leer la base para completar el día (' + vent.error + ').\n\nNo se guardó nada.'); return }
      const NUEVO_DIA = reglasDefinitivasVigentes(MES, ANIO)
      // Desde enero 2027: respeta el objetivo individual vigente (cantidad fija o mes anterior), lo ya asignado y los casos especiales autorizados.
      // Si no se puede leer alguno de estos datos, se detiene la operación (nunca se asume "sin objetivo" ni "sin excepciones").
      let objetivosDia = null, excepcion24Dia = new Set(), yaEnMes = {}
      if (NUEVO_DIA) {
        const prevM = mesAnteriorDe(MES, ANIO)
        const [rPrevO, rObjO, rEspO] = await Promise.all([
          supabase.from('turnos').select('legajo').eq('mes', prevM.mes).eq('anio', prevM.anio).in('sector', sectores).limit(10000),
          supabase.from('efectivo_objetivo_fijo').select('*').eq('lugar', L).eq('activo', true),
          supabase.from('efectivos_especiales').select('*').eq('lugar', L).eq('activo', true),
        ])
        const errObj = rPrevO.error || rObjO.error || rEspO.error
        if (errObj) { setRellenandoDia(null); alert('❌ No se pudieron leer los objetivos o los casos especiales para completar el día (' + errObj.message + ').\n\nNo se guardó nada.'); return }
        const ob = construirObjetivosDestino(rObjO.data, rPrevO.data, MES, ANIO)
        objetivosDia = ob.porLegajo
        ;(rEspO.data || []).forEach(e => { if (e.tipo === '24hs' || e.tipo === 'doble') excepcion24Dia.add(normLegajo(e.legajo1)) })
        ob.especiales.forEach(k => excepcion24Dia.add(k))
        ;(turnosMes || []).forEach(t => { const k = normLegajo(t.legajo); yaEnMes[k] = (yaEnMes[k] || 0) + 1 })
      }

      const ocupacion = {}
      const hsMap = {}
      const turnosPorLegajo = {}
      ;(turnosMes || []).forEach(t => {
        const k = t.dia + '-' + t.turno + '-' + t.sector
        ocupacion[k] = (ocupacion[k] || 0) + 1
        hsMap[t.legajo] = (hsMap[t.legajo] || 0) + horasTurno
        if (!turnosPorLegajo[t.legajo]) turnosPorLegajo[t.legajo] = []
        turnosPorLegajo[t.legajo].push({ dia: parseInt(t.dia), turno: t.turno })
      })

      const dispMap = {}
      // Disponibilidades duplicadas del mismo efectivo, fecha y destino: se UNEN (nunca queda solo la última fila).
      ;(dispDia || []).forEach(d => { const k = normLegajo(d.legajo); dispMap[k] = TURNOS_LUGAR.filter(tk => ((dispMap[k] || '') + (d.turno || '')).includes(tk)).join('') })

      const nuevos = []
      const nuevosPorLegajo = {}
      const faltantesPorTurno = {}

      // Puesto fijo (Paso 3B): mientras se completa el día, un efectivo con regla
      // activa solo puede entrar en SU sector (y turno, si lo especifica) — nunca en
      // otro, aunque esté libre. No les reserva el lugar: si otro efectivo sin regla
      // lo necesita, igual puede ocuparlo.
      const fijoPorLegajo = {}
      ;(puestoFijoReglas || []).forEach(r => { fijoPorLegajo[normLegajo(r.legajo)] = { sector: r.sector, turno: r.turno || null } })

      // Descanso 12hs (HIGA/UPA): no D+N el mismo día, no N→D en días seguidos
      function cumpleDescanso(legajo, diaX, turnoX) {
        if (L === 'MODULAR') return true
        const previos = [...(turnosPorLegajo[legajo] || []), ...(nuevosPorLegajo[legajo] || [])]
        if (previos.some(a => a.dia === diaX && a.turno !== turnoX)) return false
        if (turnoX === 'd' && previos.some(a => a.dia === diaX - 1 && a.turno === 'n')) return false
        if (turnoX === 'n' && previos.some(a => a.dia === diaX + 1 && a.turno === 'd')) return false
        return true
      }

      // Horas del mes SUMANDO los tres destinos (por legajo normalizado) + lo nuevo de esta operación.
      function horasDe(legajo) {
        return horasMesDePersona(vent, legajo) + ((nuevosPorLegajo[legajo] || []).length * horasTurno)
      }
      const estadoDia = crearEstadoGuardias(vent, MES, ANIO)
      function reglasGlobalesOk(legajo, diaX, turnoX) {
        return estadoDia.puede(legajo, diaX, turnoX, L, { excepcionMismoDestino: true }).ok   // (el descanso del mismo destino ya lo controla cumpleDescanso)
      }

      // Disponibles para un turno en un sector dado: con disponibilidad cargada, sin
      // duplicar, < 180hs, que cumplan descanso, y que no tengan puesto fijo en OTRO
      // sector (o en otro turno, si su regla especifica uno). Ordenados por MENOS
      // guardias primero (equilibra la carga).
      function candidatosTurno(turno, sector) {
        return efectivos.filter(e => {
          const avail = dispMap[normLegajo(e.legajo)] || ''
          if (!avail.includes(turno)) return false
          if (nuevos.some(n => n.legajo === e.legajo && n.dia === dia && n.turno === turno)) return false
          if ((turnosPorLegajo[e.legajo] || []).some(a => a.dia === dia && a.turno === turno)) return false
          if (horasDe(e.legajo) + horasTurno > 180) return false                    // tope ABSOLUTO de 180 hs sumando los tres destinos
          if (NUEVO_DIA) {
            // Objetivo individual vigente: nunca a quien tiene objetivo 0 o ya lo completó (guardias del mes en este destino + las de esta operación).
            const kn = normLegajo(e.legajo)
            if ((yaEnMes[kn] || 0) + (nuevosPorLegajo[e.legajo] || []).length >= (objetivosDia[kn] || 0)) return false
            // Descanso del mismo destino (incluye mes anterior, siguiente y cambio de año; salvo excepción autorizada), superposición, 24 hs y 12 hs posteriores.
            if (!estadoDia.puede(e.legajo, dia, turno, L, { excepcionMismoDestino: excepcion24Dia.has(kn) }).ok) return false
          } else {
            if (!cumpleDescanso(e.legajo, dia, turno)) return false
            if (!reglasGlobalesOk(e.legajo, dia, turno)) return false                // 180 hs (antes de enero 2027 solo ese control global)
          }
          const fijo = fijoPorLegajo[normLegajo(e.legajo)]
          if (fijo) {
            if (fijo.sector !== sector) return false
            if (fijo.turno && fijo.turno !== turno) return false
          }
          return true
        }).sort((a, b) => horasDe(a.legajo) - horasDe(b.legajo))
      }

      for (const turno of turnosLugar) {
        // Armar la lista de lugares libres de este turno (cada sector hasta su cupo real)
        const slots = []
        for (const sector of sectores) {
          const ocup = ocupacion[dia + '-' + turno + '-' + sector] || 0
          for (let k = ocup; k < cupoSlot(sector, turno); k++) slots.push(sector)
        }
        for (const sector of slots) {
          const cands = candidatosTurno(turno, sector)
          if (cands.length === 0) { faltantesPorTurno[turno] = (faltantesPorTurno[turno] || 0) + 1; continue }
          const e = cands[0]
          nuevos.push({ legajo: e.legajo, mes: MES, anio: ANIO, dia, turno, sector })
          if (!nuevosPorLegajo[e.legajo]) nuevosPorLegajo[e.legajo] = []
          nuevosPorLegajo[e.legajo].push({ dia, turno })
          estadoDia.agregar(e.legajo, dia, turno, L)
          ocupacion[dia + '-' + turno + '-' + sector] = (ocupacion[dia + '-' + turno + '-' + sector] || 0) + 1
        }
      }

      const avisos = Object.entries(faltantesPorTurno).map(([tk, n]) => {
        const ti = TURNOS_INFO.find(x => x.key === tk)
        return `   • ${ti ? ti.label : tk.toUpperCase()}: faltó cubrir ${n} lugar${n > 1 ? 'es' : ''} (no hay más efectivos disponibles)`
      })

      const bloqueadasDia = await quitarCrucesAntesDeGuardar(nuevos, MES, ANIO)
      const textoVigiaDia = resumenVigia(bloqueadasDia, leg => nombreCompleto(leg))
      if (nuevos.length === 0) {
        let m = `Día ${dia}: no se asignó ninguna guardia nueva.`
        m += avisos.length ? `\n\n${avisos.join('\n')}` : ` Ya estaba completo o no hay disponibilidad cargada.`
        if (textoVigiaDia) m += `\n\n${textoVigiaDia}`
        alert(m)
        setRellenandoDia(null)
        return
      }

      // Un solo pedido: o se guardan todas o no se guarda ninguna
      const { error: errIns } = await supabase.from('turnos').insert(nuevos)
      if (errIns) { setRellenandoDia(null); alert('❌ Error guardando: ' + errIns.message + '\n\nNo se guardó ninguna guardia de este pedido. Actualizá la pantalla para ver el estado real.'); return }
      await cargarTodo(L)

      let m = `✓ Día ${dia}: se asignaron ${nuevos.length} guardias.`
      if (avisos.length) m += `\n\n⚠ Quedaron lugares sin cubrir:\n${avisos.join('\n')}`
      if (textoVigiaDia) m += `\n\n${textoVigiaDia}`
      alert(m)
    } catch (err) {
      alert('Error al completar el día: ' + (err?.message || err))
    } finally {
      setRellenandoDia(null)
    }
  }

  // ===== Solapa "Asignación rápida": iguala la cantidad de guardias del mes anterior =====
  function mesAnteriorDe(m, a) { return m === 1 ? { mes: 12, anio: a - 1 } : { mes: m - 1, anio: a } }

  async function buscarPorLegajo() {
    const legajo = buscarLegajoInput.trim()
    if (!legajo) return
    setBuscarLegajoCargando(true); setBuscarLegajoError(null); setBuscarLegajoResultado(null)
    try {
      const res = await fetch(`/api/buscar-legajo?legajo=${encodeURIComponent(legajo)}&mes=${MES}&anio=${ANIO}`)
      const data = await res.json()
      if (!res.ok) { setBuscarLegajoError(data.error || 'Error al buscar'); return }
      if (!data.encontrado) { setBuscarLegajoError(`No se encontró ningún efectivo ni guardia con el legajo "${legajo}" en ${MES}/${ANIO}.`); return }
      setBuscarLegajoResultado(data)
    } catch (err) {
      setBuscarLegajoError('Error de conexión: ' + err.message)
    } finally {
      setBuscarLegajoCargando(false)
    }
  }

  async function cargarEspeciales() {
    const { data, error: errEsp } = await supabase.from('efectivos_especiales').select('*').eq('lugar', APP_LUGAR).eq('activo',true)
    if (errEsp) {
      // Una lectura fallida NO es "no hay casos especiales": se bloquea la asignación y se deja todo como estaba.
      lecturasOk.current.especiales = false
      setRapidaMsg('⛔ No se pudieron leer los casos especiales (' + errEsp.message + '). No se asigna ni se guarda nada hasta poder leerlos. Tocá "Actualizar".')
      return
    }
    lecturasOk.current.especiales = true
    const lista = data || []
    setEspeciales(lista)
    // Precargar 24hs y doble turno en sus respectivos estados
    const set24 = new Set(lista.filter(e => e.tipo === '24hs').map(e => e.legajo1))
    setRapida24hs(set24)
    const setDoble = new Set(lista.filter(e => e.tipo === 'doble').map(e => e.legajo1))
    setRapidaDoble(setDoble)
  }

  async function agregarEspecial() {
    if (!nuevoEspecialLeg1.trim()) return alert('Ingresá el legajo')
    if (nuevoEspecialTipo === 'pareja' && !nuevoEspecialLeg2.trim()) return alert('Ingresá el legajo del segundo efectivo')
    const { error } = await supabase.from('efectivos_especiales').insert({
      lugar: APP_LUGAR,
      tipo: nuevoEspecialTipo,
      legajo1: nuevoEspecialLeg1.trim(),
      legajo2: nuevoEspecialTipo === 'pareja' ? nuevoEspecialLeg2.trim() : null,
      activo: true
    })
    if (error) return alert('Error al guardar: ' + error.message + '\n\nVerificá los permisos de la tabla efectivos_especiales en Supabase.')
    setNuevoEspecialLeg1(''); setNuevoEspecialLeg2('')
    await cargarEspeciales()
  }

  async function quitarEspecial(id) {
    await supabase.from('efectivos_especiales').update({ activo: false }).eq('id', id)
    await cargarEspeciales()
  }

  async function cargarPuestoFijo() {
    const { data, error: errPf } = await supabase.from('efectivo_puesto_fijo').select('*').eq('lugar', APP_LUGAR).eq('activo', true)
    const faltaTabla = !!(errPf && /does not exist|no existe|could not find the table|PGRST205|42P01/i.test((errPf.message || '') + ' ' + (errPf.code || '')))
    if (errPf && !faltaTabla) {
      lecturasOk.current.puesto = false
      setRapidaMsg('⛔ No se pudieron leer los puestos fijos (' + errPf.message + '). No se asigna ni se guarda nada hasta poder leerlos. Tocá "Actualizar".')
      return
    }
    lecturasOk.current.puesto = true
    setPuestoFijoReglas(data || [])
  }

  async function agregarPuestoFijo() {
    if (!nuevoPuestoLeg.trim()) return alert('Seleccioná el efectivo.')
    if (!nuevoPuestoSector) return alert('Elegí el sector.')
    // A lo sumo una regla activa por legajo+lugar: si ya tenía un puesto fijo
    // configurado, se desactiva primero (nunca quedan dos activas en conflicto).
    await supabase.from('efectivo_puesto_fijo').update({ activo: false })
      .eq('lugar', APP_LUGAR).eq('legajo', nuevoPuestoLeg.trim()).eq('activo', true)
    const { error } = await supabase.from('efectivo_puesto_fijo').insert({
      lugar: APP_LUGAR,
      legajo: nuevoPuestoLeg.trim(),
      sector: nuevoPuestoSector,
      turno: nuevoPuestoTurno || null,
      activo: true,
    })
    if (error) return alert('Error al guardar: ' + error.message + '\n\nVerificá que la tabla efectivo_puesto_fijo exista en Supabase (ejecutá migracion_puesto_fijo.sql).')
    setNuevoPuestoLeg(''); setNuevoPuestoSector(''); setNuevoPuestoTurno('')
    await cargarPuestoFijo()
  }

  async function quitarPuestoFijo(id) {
    await supabase.from('efectivo_puesto_fijo').update({ activo: false }).eq('id', id)
    await cargarPuestoFijo()
  }

  // ── Cantidad fija: guardado TRANSACCIONAL (herramienta manual y botones [−] [+]) ───────────────────────────────
  // Todo se guarda con UNA sola llamada a la función SQL polad_aplicar_ajustes_objetivo (SQL/cantidad_fija_instalacion.sql):
  // todo o nada, serializada por destino (dos administradores no se pisan), con verificación de cambios simultáneos, una
  // única regla activa por legajo normalizado y destino, historial (se desactiva, nunca se borra) y protección de las reglas
  // ESPECIALES. Si la función no está instalada el guardado se BLOQUEA: no hay actualizaciones sueltas como alternativa.
  const nombreCortoDe = leg => ((efectivos.find(e => normLegajo(e.legajo) === normLegajo(leg))?.nombre) || String(leg)).split(',')[0]

  function describirErrorObjetivo(error) {
    const msg = String((error && error.message) || '')
    const code = String((error && error.code) || '')
    const m = /POLAD:([A-Z_]+)(?::(.*))?/.exec(msg)
    if (m) {
      const nom = m[2] ? nombreCortoDe(m[2]) : ''
      switch (m[1]) {
        case 'CAMBIO_SIMULTANEO': return { mensaje: `${nom}: su cantidad fija cambió desde otro lugar mientras trabajabas (o ya existe una regla que no estaba a la vista).` }
        case 'ESPECIAL_PROTEGIDA': return { mensaje: `${nom} tiene una cantidad fija ESPECIAL: no se sobrescribe.` }
        case 'MODALIDAD_DISTINTA': return { mensaje: `${nom} tiene activa una cantidad fija de otra modalidad: no se sobrescribe.` }
        case 'DUPLICADOS': return { mensaje: `${nom} tiene MÁS DE UNA cantidad fija activa en ${APP_LUGAR} (duplicado anterior). No se corrigió ni se borró nada: revisalo en «Cantidad fija».` }
        case 'CANTIDAD_FUERA_DE_RANGO': return { mensaje: `${nom}: cantidad fuera del rango permitido (0 a ${MAX_OBJETIVO}).` }
        default: return { mensaje: `El servidor rechazó el guardado (${m[1]}${nom ? ': ' + nom : ''}).` }
      }
    }
    if (code === 'PGRST202' || code === '42883' || /could not find the function|schema cache/i.test(msg) && /polad_aplicar_ajustes_objetivo/i.test(msg)) {
      return { bloqueado: true, mensaje: 'Falta instalar en Supabase la función SQL de guardado seguro (archivo cantidad_fija_instalacion.sql). El guardado quedó BLOQUEADO: no se guardó nada.' }
    }
    if (/modalidad/i.test(msg) && /column/i.test(msg)) {
      return { bloqueado: true, mensaje: 'Falta ejecutar en Supabase el archivo cantidad_fija_instalacion.sql (columna «modalidad»). No se guardó nada.' }
    }
    if (error && error.red) return { incierto: true, mensaje: 'No se pudo confirmar el guardado (se cortó la conexión). Presioná ↻ Actualizar y mirá qué quedó vigente antes de repetir.' }
    return { mensaje: 'No se guardó nada: ' + (msg || 'error desconocido') }
  }

  // Llama a la función SQL y, recién si el servidor confirma, VERIFICA leyendo de nuevo. Nunca devuelve ok sin esa verificación.
  async function guardarObjetivosTransaccional(items) {
    const { data, error } = await supabase.rpc('polad_aplicar_ajustes_objetivo', { p_lugar: APP_LUGAR, p_ajustes: items })
    if (error) return { ok: false, ...describirErrorObjetivo(error) }
    if (!data || data.ok !== true) return { ok: false, mensaje: 'El servidor no confirmó el guardado.' }
    const { data: vig, error: eV } = await supabase.from('efectivo_objetivo_fijo').select('*').eq('lugar', APP_LUGAR).eq('activo', true)
    if (eV) return { ok: false, incierto: true, mensaje: 'El servidor respondió, pero no se pudo verificar lo guardado (' + eV.message + '). Presioná ↻ Actualizar antes de seguir.' }
    const mal = items.filter(it => {
      const a = (vig || []).filter(r => normLegajo(r.legajo) === normLegajo(it.legajo))
      return !(a.length === 1 && a[0].cantidad === it.cantidad && (a[0].modalidad || 'especial') === it.modalidad)
    })
    if (mal.length) return { ok: false, incierto: true, mensaje: 'El servidor respondió, pero lo guardado no coincide con lo pedido para: ' + mal.map(x => nombreCortoDe(x.legajo)).join(', ') + '. Presioná ↻ Actualizar y revisá.' }
    return { ok: true, data }
  }

  // Duplicados anteriores (dos reglas activas del mismo legajo normalizado y destino): solo se INFORMAN.
  function detectarDuplicadosObjetivo(reglas) {
    const por = {}
    ;(reglas || []).forEach(r => { const k = normLegajo(r.legajo); (por[k] = por[k] || []).push(r) })
    return Object.keys(por).filter(k => por[k].length > 1).map(k => ({ legajo: k, ids: por[k].map(r => r.id) }))
  }

  // Aviso de 180 hs: suma lo que cada efectivo tendría como objetivo en los TRES destinos. Solo lee; no cambia nada.
  async function avisosTopeHoras(legajos, nuevosEnEsteDestino) {
    const prev = mesAnteriorDe(MES, ANIO)
    const [rReglas, rPrev] = await Promise.all([
      supabase.from('efectivo_objetivo_fijo').select('*').eq('activo', true),
      supabase.from('turnos').select('legajo, sector').eq('mes', prev.mes).eq('anio', prev.anio).limit(10000),
    ])
    if (rReglas.error || rPrev.error) return { error: (rReglas.error || rPrev.error).message }
    const out = {}
    const horasDe = lug => lug === 'MODULAR' ? 8 : 12
    legajos.forEach(leg => {
      const k = normLegajo(leg)
      let total = (nuevosEnEsteDestino[leg] || 0) * HORAS_TURNO
      const partes = [`${APP_LUGAR}: ${nuevosEnEsteDestino[leg] || 0} × ${HORAS_TURNO} hs`]
      ;['HIGA', 'UPA', 'MODULAR'].filter(x => x !== APP_LUGAR).forEach(lug => {
        const regla = (rReglas.data || []).find(r => r.lugar === lug && normLegajo(r.legajo) === k)
        const hechas = (rPrev.data || []).filter(t => normLegajo(t.legajo) === k && lugarDeSectorGlobal(t.sector) === lug).length
        const objetivo = regla ? regla.cantidad : hechas
        if (objetivo > 0) { total += objetivo * horasDe(lug); partes.push(`${lug}: ${objetivo} × ${horasDe(lug)} hs`) }
      })
      if (total > 180) out[leg] = `Sus objetivos en los tres destinos suman ${total} hs (${partes.join(' + ')}), más de 180 hs: el sistema nunca asigna por encima de 180 hs. No se modificó ningún otro destino.`
    })
    return { avisos: out }
  }

  async function cargarObjetivoFijo() {
    const { data, error } = await supabase.from('efectivo_objetivo_fijo').select('*').eq('lugar', APP_LUGAR).eq('activo', true)
    if (error) { lecturasOk.current.objetivo = false; setObjetivoReglas([]); setRapidaMsg('⛔ No se pudieron leer las cantidades fijas (' + error.message + '). No se asigna ni se guarda nada hasta que se pueda leer.'); return false }
    lecturasOk.current.objetivo = true
    setObjetivoReglas(data || [])
    setObjetivoDuplicados(detectarDuplicadosObjetivo(data))
    return true
  }

  function agregarObjetivoFijo() { return prepararObjetivoFijo() }

  // Paso 1 (herramienta manual): valida, calcula el resumen (cantidad anterior, diferencia, avisos) y lo muestra. No guarda nada.
  async function prepararObjetivoFijo() {
    const leg = nuevoObjetivoLeg.trim()
    if (!leg) return alert('Seleccioná el efectivo.')
    const cant = parseInt(nuevoObjetivoCantidad, 10)
    const modalidad = nuevoObjetivoModalidad === 'especial' ? 'especial' : 'ordinaria'
    if (modalidad === 'ordinaria') {
      if (isNaN(cant) || cant < 0 || cant > MAX_OBJETIVO) return alert(`Ingresá una cantidad válida (de 0 a ${MAX_OBJETIVO} guardias).`)
    } else if (!cant || cant <= 0 || cant > MAX_OBJETIVO) return alert(`Ingresá una cantidad válida (de 1 a ${MAX_OBJETIVO} guardias).`)
    const ef = efectivos.find(e => normLegajo(e.legajo) === normLegajo(leg))
    const nombre = ef ? ef.nombre : leg
    // Se vuelve a leer la base (no solo lo que había en pantalla) para tomar la cantidad anterior real.
    const { data: vig, error: eVig } = await supabase.from('efectivo_objetivo_fijo').select('*').eq('lugar', APP_LUGAR).eq('activo', true)
    if (eVig) return alert('No se pudieron leer las cantidades fijas vigentes (' + eVig.message + '). No se continuó.')
    const activas = (vig || []).filter(r => normLegajo(r.legajo) === normLegajo(leg))
    if (activas.length > 1) return alert(`⛔ ${nombre} tiene MÁS DE UNA cantidad fija activa en ${APP_LUGAR} (duplicado anterior). No se corrige ni se borra nada automáticamente: revisalo con quien administra la base.`)
    const reglaActual = activas[0] || null
    const modActual = reglaActual ? (esFijaOrdinaria(reglaActual) ? 'ordinaria' : 'especial') : null
    // Nunca se pisa una cantidad fija de la OTRA modalidad: primero hay que quitarla a propósito con la ✕.
    if (reglaActual && modActual !== modalidad) {
      return alert(`⛔ ${nombre} ya tiene una cantidad fija ${modActual} activa (${reglaActual.cantidad} guardias).\n\nNo se sobrescribe. Si querés cambiarle la modalidad, primero quitala con la ✕ de la lista y después configurala de nuevo.`)
    }
    // Cantidad anterior: la regla vigente (misma modalidad) o, si no hay, las guardias que tuvo el mes anterior en este destino.
    const prev = mesAnteriorDe(MES, ANIO)
    let anterior = 0, origen = ''
    if (reglaActual) { anterior = reglaActual.cantidad; origen = `cantidad fija ${modActual} vigente` }
    else {
      const { data: tp, error: eTp } = await supabase.from('turnos').select('legajo').eq('mes', prev.mes).eq('anio', prev.anio).in('sector', SECTORES_POR_LUGAR[APP_LUGAR]).limit(10000)
      if (eTp) return alert('No se pudieron leer las guardias del mes anterior (' + eTp.message + '). No se continuó: no se interpreta como "cero guardias".')
      anterior = (tp || []).filter(t => normLegajo(t.legajo) === normLegajo(leg)).length
      origen = `guardias en ${MESES_NOMBRES[prev.mes - 1]} ${prev.anio}`
    }
    const avisos = []
    const pf = (puestoFijoReglas || []).find(r => normLegajo(r.legajo) === normLegajo(leg))
    if (pf) avisos.push(`Tiene PUESTO FIJO en «${pf.sector}»${pf.turno ? ' (solo ' + pf.turno + ')' : ''}: sus guardias solo se asignan en ese sector. Si ahí no hay lugar, quedan pendientes (no se reparten en otro).`)
    ;(especiales || []).forEach(e => {
      if (e.tipo === '24hs' && String(e.legajo1) === String(leg)) avisos.push('Está marcado para guardias de 24 hs: ese caso especial se asigna aparte y no cambia por tener cantidad fija.')
      if (e.tipo === 'pareja' && (String(e.legajo1) === String(leg) || String(e.legajo2) === String(leg))) avisos.push('Tiene una PAREJA configurada: la parte en pareja se asigna junta y se limita al menor de los dos objetivos.')
    })
    if (modalidad === 'ordinaria' && !fijaOrdinariaVigente(MES, ANIO)) avisos.push(`La modalidad ordinaria solo se aplica desde ${MESES_NOMBRES[FIJA_ORD_DESDE.mes - 1]} ${FIJA_ORD_DESDE.anio}. En los meses anteriores se sigue usando la cantidad del mes anterior.`)
    const rH = await avisosTopeHoras([leg], { [leg]: cant })
    if (rH.error) return alert('No se pudieron leer los objetivos de los otros destinos (' + rH.error + '). No se continuó.')
    if (rH.avisos[leg]) avisos.push(rH.avisos[leg])
    setObjetivoConfirm({ leg, nombre, modalidad, cant, anterior, origen, dif: cant - anterior, difHoras: (cant - anterior) * HORAS_TURNO, avisos, esCambio: !!reglaActual, reglaId: reglaActual ? reglaActual.id : null, reglaCant: reglaActual ? reglaActual.cantidad : null })
  }

  // Paso 2 (herramienta manual): recién acá se guarda (el administrador tocó «Confirmar»). Transaccional.
  async function confirmarObjetivoFijo() {
    const c = objetivoConfirm
    if (!c || ajustesGuardando) return
    setAjustesGuardando(true)
    try {
      const r = await guardarObjetivosTransaccional([{ legajo: c.leg, cantidad: c.cant, modalidad: c.modalidad, esperado_id: c.reglaId, esperado_cantidad: c.reglaId != null ? c.reglaCant : null }])
      if (!r.ok) {
        alert('⛔ ' + r.mensaje + (r.bloqueado || r.incierto ? '' : '\n\nLa cantidad anterior sigue vigente. Actualizá la pantalla y volvé a intentar.'))
        if (r.incierto) { setObjetivoConfirm(null); await cargarObjetivoFijo(); await cargarRapida() }
        return
      }
      setObjetivoConfirm(null)
      setAjustesObj(prev => { const n = { ...prev }; delete n[c.leg]; return n })
      setNuevoObjetivoLeg(''); setNuevoObjetivoCantidad('')
      await cargarObjetivoFijo()
      await cargarRapida()
      setRapidaMsg(`✓ Guardado y verificado: ${c.nombre.split(',')[0]} — ${c.cant} guardias (${c.modalidad}) en ${APP_LUGAR}. No se asignó ni se quitó ninguna guardia.`)
    } finally { setAjustesGuardando(false) }
  }

  // ── Ajustes de objetivo con [−] [+] (HIGA, UPA y MODULAR, desde enero 2027) ───────────────────────────────────────
  // Usan EXACTAMENTE la modalidad «Cantidad fija ordinaria» (misma tabla, mismas reglas). Cada destino tiene sus objetivos
  // independientes. Solo cambian objetivos mensuales: no asignan, no quitan guardias, no tocan disponibilidad.
  // Hasta confirmar viven solo en pantalla.
  function ajustarObjetivo(i, delta) {
    if (!fijaOrdinariaVigente(MES, ANIO)) return
    const nombre = (i.nombre || i.legajo).split(',')[0]
    if (i.objetivoFijo) {
      return alert(`⛔ ${nombre} tiene una cantidad fija ESPECIAL (${i.objetivo} guardias) en ${APP_LUGAR}.\n\nLos botones [−] [+] solo modifican cantidades fijas ordinarias y nunca pisan una especial. Para cambiarla: Reglas especiales → Cantidad fija, quitá la especial con la ✕ y configurá una ordinaria.`)
    }
    if (i.referenciaTemporal) {
      return alert(`⛔ ${nombre} figura con una referencia temporal («Incluir a todos»), no con un objetivo propio. Primero quitá esa referencia de la lista.`)
    }
    setAjustesObj(prev => {
      const actual = prev[i.legajo] != null ? prev[i.legajo] : i.objetivo
      const nuevo = Math.max(0, Math.min(MAX_OBJETIVO, actual + delta))
      const next = { ...prev }
      if (nuevo === i.objetivo) delete next[i.legajo]; else next[i.legajo] = nuevo
      return next
    })
  }
  function deshacerAjuste(leg) { setAjustesObj(prev => { const n = { ...prev }; delete n[leg]; return n }) }
  function cancelarAjustes() { setAjustesObj({}); setAjustesConfirm(null) }

  // Totales calculados sobre el listado COMPLETO (no dependen de ningún filtro de pantalla).
  // La capacidad es TEÓRICA (puestos por día × días reales del mes): no es la disponibilidad efectiva del personal.
  function calcularResumenAjustes() {
    const filas = rapidaLista
      .filter(i => ajustesObj[i.legajo] != null && ajustesObj[i.legajo] !== i.objetivo)
      .map(i => ({ ...i, nuevo: ajustesObj[i.legajo], dif: ajustesObj[i.legajo] - i.objetivo }))
    const orig = rapidaLista.reduce((u, i) => u + i.objetivo, 0)
    const agregadas = filas.filter(f => f.dif > 0).reduce((u, f) => u + f.dif, 0)
    const descontadas = filas.filter(f => f.dif < 0).reduce((u, f) => u - f.dif, 0)
    const diasMes = new Date(ANIO, MES, 0).getDate()
    const lugaresPorDia = SECTORES_APP.reduce((u, sec) => u + TURNOS_LUGAR.reduce((a, t) => a + cupoSlot(sec, t), 0), 0)
    const capacidad = diasMes * lugaresPorDia
    const nuevo = orig + agregadas - descontadas
    return { filas, orig, nuevo, modificados: filas.length, agregadas, descontadas, balance: agregadas - descontadas, balanceHoras: (agregadas - descontadas) * HORAS_TURNO, capacidad, lugaresPorDia, diasMes, margen: capacidad - nuevo }
  }

  async function abrirConfirmarAjustes() {
    const r = calcularResumenAjustes()
    if (r.filas.length === 0) return
    const nuevosPorLeg = {}; r.filas.forEach(f => { nuevosPorLeg[f.legajo] = f.nuevo })
    const rH = await avisosTopeHoras(r.filas.map(f => f.legajo), nuevosPorLeg)
    if (rH.error) return alert('No se pudieron leer los objetivos de los otros destinos para controlar las 180 hs (' + rH.error + '). No se continuó.')
    const filas = r.filas.map(f => {
      const obs = []
      if (f.yaAsignadas > f.nuevo) obs.push(`Tiene ${f.yaAsignadas} asignadas: queda ${f.yaAsignadas - f.nuevo} guardia${f.yaAsignadas - f.nuevo === 1 ? '' : 's'} excedente${f.yaAsignadas - f.nuevo === 1 ? '' : 's'} (no se elimina ninguna).`)
      const pf = (puestoFijoReglas || []).find(x => normLegajo(x.legajo) === normLegajo(f.legajo))
      if (pf) obs.push(`Puesto fijo en «${pf.sector}»: si ahí no hay lugar quedan pendientes.`)
      ;(especiales || []).forEach(e => {
        if (e.tipo === '24hs' && String(e.legajo1) === String(f.legajo)) obs.push('Marcado para 24 hs: ese caso especial no cambia.')
        if (e.tipo === 'pareja' && (String(e.legajo1) === String(f.legajo) || String(e.legajo2) === String(f.legajo))) obs.push('Tiene pareja: la parte en pareja se limita al menor objetivo.')
      })
      if (rH.avisos[f.legajo]) obs.push(rH.avisos[f.legajo])
      return { ...f, obs, difHoras: f.dif * HORAS_TURNO }
    })
    setAjustesConfirm({ ...r, filas })
  }

  // Guardado conjunto: UNA sola llamada transaccional. O se guardan TODOS los ajustes o NINGUNO. Nunca hay mensaje de éxito
  // si el servidor no lo confirmó y la verificación posterior no coincide con lo pedido.
  async function guardarAjustes() {
    const c = ajustesConfirm
    if (!c || ajustesGuardando) return
    setAjustesGuardando(true)
    try {
      const items = c.filas.map(f => ({ legajo: f.legajo, cantidad: f.nuevo, modalidad: 'ordinaria', esperado_id: f.reglaId != null ? f.reglaId : null, esperado_cantidad: f.reglaId != null ? f.objetivo : null }))
      const r = await guardarObjetivosTransaccional(items)
      if (!r.ok) {
        alert('⛔ No se guardó ningún ajuste.\n\n' + r.mensaje + (r.bloqueado ? '' : r.incierto ? '' : '\n\nLas cantidades anteriores siguen vigentes. Tus cambios siguen en pantalla: podés actualizar y reintentar.'))
        if (r.incierto) { setAjustesConfirm(null); await cargarObjetivoFijo(); await cargarRapida() }
        return
      }
      setAjustesObj({}); setAjustesConfirm(null)
      await cargarObjetivoFijo()
      await cargarRapida()
      setRapidaMsg(`✓ Guardado y verificado: ${c.filas.length} ajuste${c.filas.length === 1 ? '' : 's'} de objetivo en ${APP_LUGAR} (${c.agregadas} agregada${c.agregadas === 1 ? '' : 's'}, ${c.descontadas} descontada${c.descontadas === 1 ? '' : 's'}; balance ${c.balance >= 0 ? '+' : '−'}${Math.abs(c.balance)}). No se asignó ni se quitó ninguna guardia.`)
    } finally {
      setAjustesGuardando(false)
    }
  }

  async function quitarObjetivoFijo(id) {
    const { error: errQuitar } = await supabase.from('efectivo_objetivo_fijo').update({ activo: false }).eq('id', id)
    if (errQuitar) {
      alert('No se pudo desactivar la cantidad fija: ' + (errQuitar.message || 'error desconocido') + '. No se cambió nada.')
      return
    }
    await cargarObjetivoFijo()
    await cargarRapida()
  }

  async function cargarRapida(refOverride) {
    setRapidaCargando(true); setRapidaMsg(null)
    const L = lugarDetectado
    const sectores = SECTORES_POR_LUGAR[L] || SECTORES_POR_LUGAR['HIGA']
    const prev = mesAnteriorDe(MES, ANIO)
    const [rPrevR, rActR, rObjR] = await Promise.all([
      supabase.from('turnos').select('legajo').eq('mes', prev.mes).eq('anio', prev.anio).in('sector', sectores).limit(10000),
      supabase.from('turnos').select('legajo').eq('mes', MES).eq('anio', ANIO).in('sector', sectores).limit(10000),
      supabase.from('efectivo_objetivo_fijo').select('*').eq('lugar', L).eq('activo', true),
    ])
    const errRapida = rPrevR.error || rActR.error || rObjR.error
    if (errRapida) {
      // Una lectura fallida NO es "no hay registros": no se arma ninguna lista y se bloquea la asignación.
      lecturasOk.current.rapida = false
      setRapidaLista([]); setRapidaNuevos([]); setRapidaCargando(false)
      setRapidaMsg('⛔ No se pudieron leer las guardias o las cantidades fijas (' + errRapida.message + '). No se asigna ni se guarda nada. Tocá "Actualizar".')
      return
    }
    lecturasOk.current.rapida = true
    objetivosFirma.current = firmaObjetivos(rObjR.data)
    const turnosPrev = rPrevR.data, turnosAct = rActR.data, objetivoFijoData = rObjR.data
    const countPrev = {}; (turnosPrev || []).forEach(t => { const k = normLegajo(t.legajo); countPrev[k] = (countPrev[k] || 0) + 1 })
    // "Cargó disponibilidad" se define acá EXACTAMENTE igual que en la grilla de Disponibilidad:
    // mismo estado 'disponibilidad', mismo criterio (al menos 1 día cargado). Antes esta pantalla
    // hacía su propia consulta aparte a la base, y aunque el filtro fuera el mismo en el papel,
    // podían llegar a mostrar cosas distintas para un mismo efectivo. Ahora usan la misma fuente,
    // así que no pueden divergir.
    const cargaron = new Set(
      Object.keys(disponibilidad).filter(legajo => Object.keys(disponibilidad[legajo] || {}).length > 0)
    )
    const countAct = {}; (turnosAct || []).forEach(t => { const k = normLegajo(t.legajo); countAct[k] = (countAct[k] || 0) + 1 })
    // Cantidad fija (objetivo individual): si hay una regla activa para este
    // legajo+lugar, su cantidad REEMPLAZA la del mes anterior — nunca se suman
    // ni se restan entre sí. También hace que un efectivo que cargó
    // disponibilidad pero no tuvo guardias el mes pasado (antes aparecía solo
    // en "nuevos", sin objetivo) pase a la lista principal con su cantidad fija.
    const objetivoFijoPorLegajo = {}   // modalidad ESPECIAL (la de siempre)
    const ordIdPorLegajo = {}
    const objetivoOrdPorLegajo = {}    // modalidad ORDINARIA (solo HIGA y desde enero 2027): reemplaza el número del mes anterior, sin prioridad ni excepciones
    ;(objetivoFijoData || []).forEach(r => {
      const k = normLegajo(r.legajo)
      if (esFijaOrdinaria(r)) {
        // Si por algún motivo hubiera dos activas para el mismo legajo, rige la más nueva (id mayor).
        if (fijaOrdinariaVigente(MES, ANIO) && (ordIdPorLegajo[k] == null || r.id > ordIdPorLegajo[k])) { ordIdPorLegajo[k] = r.id; objetivoOrdPorLegajo[k] = r.cantidad }
      }
      else objetivoFijoPorLegajo[k] = r.cantidad
    })
    const objetivoDe = k => objetivoFijoPorLegajo[k] != null ? objetivoFijoPorLegajo[k] : objetivoOrdPorLegajo[k]
    const lista = efectivos
      .filter(e => cargaron.has(normLegajo(e.legajo)) && ((countPrev[normLegajo(e.legajo)] || 0) > 0 || objetivoDe(normLegajo(e.legajo)) != null))
      .map(e => {
        const k = normLegajo(e.legajo)
        const fijo = objetivoFijoPorLegajo[k]
        const ord = fijo == null ? objetivoOrdPorLegajo[k] : undefined
        return { legajo: e.legajo, nombre: e.nombre, objetivo: fijo != null ? fijo : (ord != null ? ord : countPrev[k]), objetivoFijo: fijo != null, objetivoOrdinario: ord != null, reglaId: ord != null ? ordIdPorLegajo[k] : null, hechasPrev: countPrev[k] || 0, yaAsignadas: countAct[k] || 0 }
      })
      .sort((a, b) => a.nombre.localeCompare(b.nombre))
    const nuevos = efectivos
      .filter(e => cargaron.has(normLegajo(e.legajo)) && (countPrev[e.legajo] || 0) === 0 && objetivoDe(normLegajo(e.legajo)) == null)
      .map(e => ({ legajo: e.legajo, nombre: e.nombre }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre))
    // Referencia temporal (pedido del administrador): si se eligió "Incluir a todos", los que no tuvieron guardias el mes
    // anterior pasan a la lista principal con esa cantidad (total del mes) para que "Asignar todos" los tome con el mismo
    // motor y las mismas reglas que al resto. No se guarda ninguna regla en la base.
    const refN = refOverride !== undefined ? refOverride : nuevosReferencia
    if (refN) {
      const extra = nuevos.map(n => ({ legajo: n.legajo, nombre: n.nombre, objetivo: refN, objetivoFijo: false, referenciaTemporal: true, hechasPrev: 0, yaAsignadas: countAct[normLegajo(n.legajo)] || 0 }))
      setRapidaNuevos([])
      setRapidaLista([...lista, ...extra].sort((a, b) => a.nombre.localeCompare(b.nombre)))
    } else {
      setRapidaNuevos(nuevos)
      setRapidaLista(lista)
    }
    if (!lecturasOk.current.todo) setRapidaMsg('⛔ No se pudo leer toda la información de las guardias o la disponibilidad. No se asigna ni se guarda nada hasta que se pueda leer. Tocá "Actualizar".')
    setRapidaCargando(false)
  }

  // ── Equilibrio entre varones y mujeres (pedido) ──
  // Solo se usa en "Asignar todos". Toma la lista de objetivos (cuántas guardias le toca a cada
  // uno) y, SIN cambiar el total de guardias, le sube la cantidad al sexo que tiene menos guardias
  // y se la baja al que tiene más, hasta que ambos sumen lo mismo. Reglas:
  //  - Nunca se toca a quien tiene "cantidad fija" ni a quien no tiene el sexo cargado en la ficha.
  //  - Nadie baja de lo que ya tiene asignado este mes, ni de 1 guardia (si tenía objetivo).
  //  - Nadie sube más allá de los días que cargó como disponibles ni del tope de 180 hs.
  //  - Si no alcanza la disponibilidad para llegar a la paridad, se llega lo más cerca posible.
  // No borra ni cambia nada ya asignado: solo cambia cuántas guardias NUEVAS se intentan asignar.
  function equilibrarObjetivos(lista) {
    const maxGuardias = Math.floor(180 / (lugarDetectado === 'MODULAR' ? 8 : 12))
    const sexoDe = {}
    efectivos.forEach(e => { sexoDe[normLegajo(e.legajo)] = String(e.sexo || '').trim().toLowerCase() })
    const grupos = { femenino: [], masculino: [] }
    let fijoF = 0, fijoM = 0
    lista.forEach((it, idx) => {
      const sx = sexoDe[normLegajo(it.legajo)]
      if (sx !== 'femenino' && sx !== 'masculino') return
      if (it.objetivoFijo) { if (sx === 'femenino') fijoF += it.objetivo; else fijoM += it.objetivo; return }
      const yaTiene = it.yaAsignadas || 0
      const dias = Object.keys(disponibilidad[normLegajo(it.legajo)] || {}).length
      const hi = Math.max(yaTiene, Math.min(maxGuardias, dias), 0)
      const lo = Math.min(hi, Math.max(yaTiene, it.objetivo > 0 ? 1 : 0))
      grupos[sx].push({ idx, w: Math.max(it.objetivo, 0), lo, hi })
    })
    const F = grupos.femenino, M = grupos.masculino
    const suma = (g, f) => g.reduce((a, x) => a + f(x), 0)
    const sinCambio = { lista, cambio: false }
    if (!F.length || !M.length) return sinCambio
    const objF = suma(F, x => x.w), objM = suma(M, x => x.w)
    const T = objF + objM
    const totF = objF + fijoF, totM = objM + fijoM
    if (totF === totM) return sinCambio

    // Reparte S guardias entre un grupo, proporcional al objetivo de cada uno y respetando mínimos y máximos.
    function repartir(g, S) {
      const sumLo = suma(g, x => x.lo), sumHi = suma(g, x => x.hi)
      S = Math.max(sumLo, Math.min(S, sumHi))
      const val = k => g.map(x => Math.min(x.hi, Math.max(x.lo, x.w * k)))
      let a = 0, b = 1000
      for (let i = 0; i < 60; i++) { const m = (a + b) / 2; if (val(m).reduce((u, v) => u + v, 0) < S) a = m; else b = m }
      const v = val(b)
      const base = v.map(Math.floor)
      let resto = S - base.reduce((u, w) => u + w, 0)
      v.map((x, i) => ({ i, f: x - Math.floor(x) })).sort((p, q) => q.f - p.f).forEach(({ i }) => {
        if (resto > 0 && base[i] < g[i].hi) { base[i]++; resto-- }
      })
      for (let pasada = 0; resto > 0 && pasada < 30; pasada++) {
        for (let i = 0; i < base.length && resto > 0; i++) if (base[i] < g[i].hi) { base[i]++; resto-- }
      }
      return base
    }

    const menor = totM < totF ? 'masculino' : 'femenino'
    const gMenor = menor === 'masculino' ? M : F
    const gMayor = menor === 'masculino' ? F : M
    const fijoMenor = menor === 'masculino' ? fijoM : fijoF
    const fijoMayor = menor === 'masculino' ? fijoF : fijoM
    const origMenor = suma(gMenor, x => x.w)
    const deseado = Math.round((T + fijoMenor + fijoMayor) / 2 - fijoMenor)
    const asigMenor = repartir(gMenor, Math.max(deseado, Math.min(origMenor, suma(gMenor, x => x.hi))))
    const asigMayor = repartir(gMayor, T - suma(asigMenor, x => x))

    const nueva = lista.map(it => ({ ...it }))
    gMenor.forEach((x, i) => { nueva[x.idx].objetivo = asigMenor[i] })
    gMayor.forEach((x, i) => { nueva[x.idx].objetivo = asigMayor[i] })
    const nuevoF = (menor === 'femenino' ? asigMenor : asigMayor).reduce((u, v) => u + v, 0) + fijoF
    const nuevoM = (menor === 'masculino' ? asigMenor : asigMayor).reduce((u, v) => u + v, 0) + fijoM
    const cambio = nueva.some((it, i) => it.objetivo !== lista[i].objetivo)
    return {
      lista: nueva, cambio,
      resumen: { antesF: totF, antesM: totM, despuesF: nuevoF, despuesM: nuevoM, personasF: F.length, personasM: M.length },
    }
  }

  // Asigna a una lista de objetivos {legajo, objetivo} respetando descanso 12hs,
  // reparto espaciado, tope 180hs y máx 2 por slot. Mantiene la ocupación compartida.
  async function procesarRapida(targets, legajos24hs = new Set(), legajosDoble = new Set(), legajosCantidadFija = null, soloBase = false, esExtra = false, legajosOrdinaria = new Set()) {
    const L = lugarDetectado
    const sectores = SECTORES_POR_LUGAR[L] || SECTORES_POR_LUGAR['HIGA']
    const turnosLugar = L === 'MODULAR' ? ['m', 't', 'n'] : ['d', 'n']
    const horasTurno = L === 'MODULAR' ? 8 : 12
    const MAX_HS = 180

    // Toda lectura necesaria se controla: si alguna falla NO se asigna ni se guarda nada (nunca se toma una lectura fallida como "no hay registros").
    const falloLectura = msg => ({ error: true, mensajeError: 'No se pudo leer la información necesaria (' + msg + '). No se asignó ni se guardó nada.', total: 0, reporte: [], conflictos: [], nuevos: [] })
    let dispAllRes, turnosMesRes
    try {
      ;[dispAllRes, turnosMesRes] = await Promise.all([
        fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&lugar=${L}`).then(r => r.json()),
        supabase.from('turnos').select('legajo, dia, turno, sector').eq('mes', MES).eq('anio', ANIO).in('sector', sectores).limit(10000),
      ])
    } catch (errLect) { return falloLectura(errLect?.message || 'sin conexión') }
    if (!dispAllRes || dispAllRes.error || !Array.isArray(dispAllRes.data)) return falloLectura('disponibilidad: ' + ((dispAllRes && dispAllRes.error) || 'sin datos'))
    if (turnosMesRes.error) return falloLectura('guardias del mes: ' + turnosMesRes.error.message)
    const turnosMes = turnosMesRes.data
    const dispAll = dispAllRes.data
    // Un mismo legajo puede estar escrito distinto en cada lugar ("340741 " / "340741" / minúsculas). Para que el control de
    // cruces y de las 180 hs lo reconozca como la misma persona, todo se junta bajo el legajo tal como viene en esta tanda.
    const canonLeg = {}
    ;(targets || []).forEach(t => { canonLeg[normLegajo(t.legajo)] = t.legajo })
    const kLeg = x => canonLeg[normLegajo(x)] ?? x

    const ocupacion = {}
    const hsMap = {}
    const turnosPorLegajo = {}
    ;(turnosMes || []).forEach(t => {
      ocupacion[t.dia + '-' + t.turno + '-' + t.sector] = (ocupacion[t.dia + '-' + t.turno + '-' + t.sector] || 0) + 1
      hsMap[kLeg(t.legajo)] = (hsMap[kLeg(t.legajo)] || 0) + horasTurno
      if (!turnosPorLegajo[kLeg(t.legajo)]) turnosPorLegajo[kLeg(t.legajo)] = []
      turnosPorLegajo[kLeg(t.legajo)].push({ dia: parseInt(t.dia), turno: t.turno })
    })
    const previasPorLegajo = {}   // guardias que ya tenía cada uno ANTES de esta asignación (para informar bien)
    Object.keys(turnosPorLegajo).forEach(k => { previasPorLegajo[k] = turnosPorLegajo[k].length })

    // Cargar horas de los OTROS lugares para respetar el tope global de 180hs
    const sectoresModular = ['Modular']
    const sectoresUPA     = ['UPA']
    const sectoresHIGA    = ['Salud Mental','Giratoria','Llaves','Guardia','Estacionamiento','Rondin Externo']
    const sectoresOtros   = L === 'MODULAR' ? [...sectoresUPA, ...sectoresHIGA]
                          : L === 'UPA'     ? [...sectoresModular, ...sectoresHIGA]
                          : [...sectoresModular, ...sectoresUPA]

    const { data: turnosOtrosLugares, error: errOtros1 } = await supabase
      .from('turnos').select('legajo, sector')
      .eq('mes', MES).eq('anio', ANIO).in('sector', sectoresOtros).limit(10000)
    if (errOtros1) return falloLectura('guardias de los otros destinos: ' + errOtros1.message)

    ;(turnosOtrosLugares || []).forEach(t => {
      const hsT = sectoresModular.includes(t.sector) ? 8 : 12
      hsMap[kLeg(t.legajo)] = (hsMap[kLeg(t.legajo)] || 0) + hsT
    })

    // Cargar turnos de los DOS otros lugares (no solo del "hermano") para detectar
    // cruces de horario reales, no solo coincidencia de día.
    const { data: turnosOtrosDetalle, error: errOtros2 } = await supabase
      .from('turnos').select('legajo, dia, turno, sector')
      .eq('mes', MES).eq('anio', ANIO).in('sector', sectoresOtros).limit(10000)
    if (errOtros2) return falloLectura('detalle de los otros destinos: ' + errOtros2.message)

    function lugarDeSector(sector) {
      if (sectoresModular.includes(sector)) return 'MODULAR'
      if (sectoresUPA.includes(sector)) return 'UPA'
      return 'HIGA'
    }

    // REGLAS DE DESCANSO.
    //  · Meses anteriores a enero 2027: queda exactamente el comportamiento que ya tenía el sistema (solo HIGA: 12 hs reales respecto de
    //    UPA/MODULAR y del mes anterior/siguiente).
    //  · Desde enero 2027 (reglas definitivas): entre destinos distintos se puede seguir sin descanso; en el MISMO destino se mantienen las 12 hs;
    //    nunca superposición; máximo ABSOLUTO de 24 hs seguidas sumando los tres destinos; y 12 hs de descanso después de 24 hs seguidas.
    //    Se calculan las cadenas completas con lo ya guardado en los tres destinos, el mes anterior y el siguiente, y lo que esta misma
    //    operación ya fue armando.
    const NUEVO = reglasDefinitivasVigentes(MES, ANIO)
    const DESCANSO_MIN = 12 * 60
    const rangosVecinos = {}   // (legado) legajo -> [rangos [s,e] de guardias del mes anterior/siguiente, ya en minutos del mes actual]
    const vecinosIv = {}       // (definitivo) legajo -> [{s,e,lugar}] del mes anterior/siguiente
    function intervalosDe(legajo) {
      const out = []
      ;(turnosPorLegajo[legajo] || []).forEach(a => { const r = rangoTurno(a.dia, a.turno, L); out.push({ s: r[0], e: r[1], lugar: L }) })
      ;(turnosOtrosPorLegajo[legajo] || []).forEach(o => { const r = rangoTurno(o.dia, o.turno, o.lugarOrigen); out.push({ s: r[0], e: r[1], lugar: o.lugarOrigen }) })
      ;(vecinosIv[legajo] || []).forEach(x => out.push(x))
      return out
    }
    // ¿Se pueden agregar TODAS estas guardias juntas (una lista de {dia, turno} de este destino) sin romper el máximo de 24 hs seguidas,
    // la superposición ni las 12 hs posteriores a 24 hs seguidas? (Vale para todos, también para especiales, 24 hs y dobles.)
    function absolutaOkConjunto(legajo, lista) {
      if (!NUEVO) return true
      const cands = lista.map(x => { const r = rangoTurno(x.dia, x.turno, L); return { s: r[0], e: r[1], lugar: L } })
      return reglaAbsolutaOk(intervalosDe(legajo), cands).ok
    }
    function descansoVecinosOk(legajo, dia, turno) {   // 12 hs en el MISMO destino respecto del mes anterior/siguiente
      if (!NUEVO) return true
      const r = rangoTurno(dia, turno, L)
      return descansoMismoDestinoOk(vecinosIv[legajo] || [], [{ s: r[0], e: r[1], lugar: L }], L, DESCANSO_MISMO_DESTINO_MIN).ok
    }
    function descansoRealOk(legajo, dia, turno) {
      if (NUEVO) {
        const ex = intervalosDe(legajo)
        const r = rangoTurno(dia, turno, L), c = [{ s: r[0], e: r[1], lugar: L }]
        return reglaAbsolutaOk(ex, c).ok && descansoMismoDestinoOk(ex, c, L, DESCANSO_MISMO_DESTINO_MIN).ok
      }
      if (L !== 'HIGA') return true
      const rc = rangoTurno(dia, turno, L)
      const cerca = r => rc[0] < r[1] + DESCANSO_MIN && r[0] < rc[1] + DESCANSO_MIN
      for (const o of (turnosOtrosPorLegajo[legajo] || [])) { if (cerca(rangoTurno(o.dia, o.turno, o.lugarOrigen))) return false }
      for (const r of (rangosVecinos[legajo] || [])) { if (cerca(r)) return false }
      return true
    }

    const turnosOtrosPorLegajo = {}
    ;(turnosOtrosDetalle || []).forEach(t => {
      if (!turnosOtrosPorLegajo[kLeg(t.legajo)]) turnosOtrosPorLegajo[kLeg(t.legajo)] = []
      turnosOtrosPorLegajo[kLeg(t.legajo)].push({ dia: parseInt(t.dia), turno: t.turno, lugarOrigen: lugarDeSector(t.sector) })
    })

    // Rango horario real de un turno, en minutos absolutos (día 1 00:00 = minuto 0),
    // para poder comparar franjas que cruzan la medianoche.
    const MIN_DIA = 24 * 60
    function rangoTurno(dia, turno, lugarTurno) {
      const base = (dia - 1) * MIN_DIA
      if (lugarTurno === 'MODULAR') {
        if (turno === 'm') return [base + 8 * 60, base + 16 * 60]
        if (turno === 't') return [base + 16 * 60, base + 24 * 60]
        // noche real: 23:59 del día X a 08:00 del día X+1 (igual que en EfectivoApp.js
        // y en la planilla impresa). Antes se calculaba como 00:00-08:00 del mismo día X,
        // 24hs antes de lo real, y por eso no detectaba cruces reales con turnos noche
        // de HIGA/UPA el mismo día.
        return [base + MIN_DIA, base + MIN_DIA + 8 * 60]
      }
      return turno === 'd' ? [base + 8 * 60, base + 20 * 60] : [base + 20 * 60, base + MIN_DIA + 8 * 60]
    }
    function seSuperponen(a, b) { return a[0] < b[1] && b[0] < a[1] }

    if (L === 'HIGA' || NUEVO) {
      const pm = mesAnteriorDe(MES, ANIO)
      const sm = Number(MES) === 12 ? { mes: 1, anio: Number(ANIO) + 1 } : { mes: Number(MES) + 1, anio: Number(ANIO) }
      const diasAnt = new Date(pm.anio, pm.mes, 0).getDate(), diasAct = new Date(ANIO, MES, 0).getDate()
      const [rAntV, rSigV] = await Promise.all([
        supabase.from('turnos').select('legajo, dia, turno, sector').eq('mes', pm.mes).eq('anio', pm.anio).limit(10000),
        supabase.from('turnos').select('legajo, dia, turno, sector').eq('mes', sm.mes).eq('anio', sm.anio).limit(10000),
      ])
      if (rAntV.error || rSigV.error) return falloLectura('mes anterior/siguiente: ' + ((rAntV.error || rSigV.error).message))
      const meter = (t, corr) => {
        const d = parseInt(t.dia) + corr
        if (d < -2 || d > diasAct + 3) return   // solo importan los días pegados al límite del mes
        const k = kLeg(t.legajo)
        const lg = lugarDeSector(t.sector)
        const rg = rangoTurno(d, t.turno, lg)
        if (!(d < -1 || d > diasAct + 2)) { if (!rangosVecinos[k]) rangosVecinos[k] = []; rangosVecinos[k].push(rg) }
        if (NUEVO) { if (!vecinosIv[k]) vecinosIv[k] = []; vecinosIv[k].push({ s: rg[0], e: rg[1], lugar: lg }) }
      }
      ;(rAntV.data || []).forEach(t => meter(t, -diasAnt))
      ;(rSigV.data || []).forEach(t => meter(t, diasAct))
    }

    function conflictoOtroLugar(legajo, dia, turno) {
      const rangoCandidato = rangoTurno(dia, turno, L)
      for (const o of (turnosOtrosPorLegajo[legajo] || [])) {
        if (seSuperponen(rangoCandidato, rangoTurno(o.dia, o.turno, o.lugarOrigen))) return o
      }
      return null
    }

    const dispMap = {}
    ;(dispAll || []).forEach(d => {
      const k = normLegajo(d.legajo)
      if (!dispMap[k]) dispMap[k] = {}
      dispMap[k][parseInt(d.dia)] = d.turno
    })

    const nuevos = []
    const reporte = []
    const conflictos = []

    // Días que cada legajo debe tener libres por descanso obligatorio post-24hs o post-doble
    // turno. Se declaran acá (antes de cumpleDescanso) para que el descanso se respete tanto
    // en la Fase 1/1.25 que los genera como en la Fase 2, que antes no los consultaba.
    const diasBloqueados24hs = {} // legajo -> Set de días bloqueados por descanso post-24hs
    const diasBloqueadosDoble = {} // legajo -> Set de días bloqueados por descanso post-doble turno

    function cumpleDescanso(legajo, dia, turno) {
      const prev = turnosPorLegajo[legajo] || []
      if (prev.some(a => a.dia === dia)) return false // ya tiene algo ese día en este mismo lugar
      if ((diasBloqueados24hs[legajo] || new Set()).has(dia)) return false // descanso post-24hs
      if ((diasBloqueadosDoble[legajo] || new Set()).has(dia)) return false // descanso post-doble turno
      const conflicto = conflictoOtroLugar(legajo, dia, turno)
      if (conflicto) {
        conflictos.push({ legajo, dia, turno, lugarOrigen: conflicto.lugarOrigen, turnoOrigen: conflicto.turno, diaOrigen: conflicto.dia })
        return false
      }
      if (L !== 'MODULAR') {
        const ayer = prev.find(a => a.dia === dia - 1)
        if (ayer && ayer.turno === 'n' && turno === 'd') return false
        const manana = prev.find(a => a.dia === dia + 1)
        if (manana && turno === 'n' && manana.turno === 'd') return false
      }
      if (!descansoRealOk(legajo, dia, turno)) return false // HIGA: 12 hs reales respecto de UPA/MODULAR y del mes anterior/siguiente
      return true
    }

    // ===== Fase 0: puestos fijos configurados por administración =====
    // Un efectivo con regla activa en efectivo_puesto_fijo tiene esta fase como ÚNICA
    // fuente de guardias sueltas (salvo que esté marcado para 24hs o doble turno,
    // que se resuelven en las fases siguientes respetando igual su sector/turno). Si
    // no alcanza a cubrir todo el objetivo acá, el resto queda PENDIENTE — la Fase 2
    // ya no lo completa en otro sector (ver guardia de exclusividad más abajo).
    const asignadasFase1 = {} // legajo -> cantidad de turnos nuevos ya cubiertos en las fases 0 / 1 / 1.25 / 1.5
    const fijoPorLegajo = {}
    ;(puestoFijoReglas || []).forEach(r => { fijoPorLegajo[normLegajo(r.legajo)] = { sector: r.sector, turno: r.turno || null } })
    for (const { legajo, objetivo } of targets) {
      const fijo = fijoPorLegajo[normLegajo(legajo)]
      if (!fijo || legajos24hs.has(legajo) || legajosDoble.has(legajo)) continue

      const turnosDelFijo = fijo.turno ? [fijo.turno] : turnosLugar
      const dmap = dispMap[normLegajo(legajo)] || {}
      const diasCandidatos = Object.keys(dmap).map(d => parseInt(d)).sort((a, b) => a - b)
      const existentes = (turnosPorLegajo[legajo] || []).length
      const metaFijo = Math.max(0, objetivo - existentes)

      let asignadasFijo = 0
      for (const dia of diasCandidatos) {
        if (asignadasFijo >= metaFijo) break
        if ((turnosPorLegajo[legajo] || []).some(a => a.dia === dia)) continue
        if ((hsMap[legajo] || 0) + horasTurno > MAX_HS) break
        // Si la regla no especifica turno, probar cada turno permitido (no solo el
        // primero que tenga disponibilidad): un sector con cupo 0 de día (p.ej.
        // Rondín Externo) no debe hacer que el día entero se salte sin probar la
        // noche, que es donde realmente tiene cupo.
        const tk = turnosDelFijo.find(t =>
          (dmap[dia] || '').includes(t) && cumpleDescanso(legajo, dia, t) &&
          (ocupacion[dia + '-' + t + '-' + fijo.sector] || 0) < cupoSlot(fijo.sector, t)
        )
        if (!tk) continue

        nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: tk, sector: fijo.sector })
        if (!turnosPorLegajo[legajo]) turnosPorLegajo[legajo] = []
        turnosPorLegajo[legajo].push({ dia, turno: tk })
        ocupacion[dia + '-' + tk + '-' + fijo.sector] = (ocupacion[dia + '-' + tk + '-' + fijo.sector] || 0) + 1
        hsMap[legajo] = (hsMap[legajo] || 0) + horasTurno
        asignadasFijo++
      }
      asignadasFase1[legajo] = (asignadasFase1[legajo] || 0) + asignadasFijo
    }

    // ===== Fase 1: efectivos marcados para guardias de 24hs (día completo, con día de descanso después) =====
    for (const { legajo, objetivo } of targets) {
      if (!legajos24hs.has(legajo)) continue

      // Puesto fijo con turno específico (solo día o solo noche) es incompatible con
      // una 24hs, que por definición cubre AMBOS turnos del día — no se asigna
      // ninguna 24hs para este efectivo, queda pendiente e informado (la Fase 2 ya
      // no lo completa en otro sector por la exclusividad del puesto fijo).
      const fijo = fijoPorLegajo[normLegajo(legajo)]
      if (fijo && fijo.turno) continue

      const dmap = dispMap[normLegajo(legajo)] || {}
      const diasCandidatos = Object.keys(dmap).map(d => parseInt(d)).sort((a, b) => a - b)
        .filter(dia => turnosLugar.every(tk => (dmap[dia] || '').includes(tk))) // debe estar disponible para TODOS los turnos ese día

      const conteoSector = {}; sectores.forEach(s => { conteoSector[s] = 0 })
      let sectorRotIdx = 0
      function getSector24(dia, turno) {
        // Puesto fijo (sin turno específico, ya descartado arriba): la 24hs debe
        // cubrirse ENTERA en ese sector — nunca repartida en otro por más libre que
        // esté. Si no hay cupo para AMBOS turnos ese día, el día queda sin asignar.
        if (fijo) {
          return (ocupacion[dia + '-' + turno + '-' + fijo.sector] || 0) < cupoSlot(fijo.sector, turno) ? fijo.sector : null
        }
        const orden = [...sectores].sort((a, b) => conteoSector[a] - conteoSector[b])
        for (const s of orden) {
          if ((ocupacion[dia + '-' + turno + '-' + s] || 0) < cupoSlot(s, turno)) { conteoSector[s]++; return s }
        }
        return null
      }

      if (!diasBloqueados24hs[legajo]) diasBloqueados24hs[legajo] = new Set()
      const costoDia = horasTurno * turnosLugar.length // 24hs siempre (2×12 o 3×8)
      let diasAsignados = 0
      // Se descuenta lo que ya tenía asignado (antes de esta operación): repetir "Asignar todos" nunca pasa del objetivo.
      const existentes24 = (turnosPorLegajo[legajo] || []).length
      const metaDias = Math.floor(Math.max(0, objetivo - existentes24) / turnosLugar.length)

      for (const dia of diasCandidatos) {
        if (diasAsignados >= metaDias) break
        if ((hsMap[legajo] || 0) + costoDia > MAX_HS) continue
        if ((turnosPorLegajo[legajo] || []).some(a => a.dia === dia)) continue
        if (diasBloqueados24hs[legajo].has(dia)) continue // día reservado como descanso de una 24hs anterior

        const conflicto = turnosLugar.map(tk => conflictoOtroLugar(legajo, dia, tk)).find(Boolean)
        if (conflicto) {
          conflictos.push({ legajo, dia, turno: '24hs', lugarOrigen: conflicto.lugarOrigen, turnoOrigen: conflicto.turno, diaOrigen: conflicto.dia })
          continue
        }

        // Reglas definitivas: la 24hs completa junto con lo que ya tiene (los tres destinos, mes anterior/siguiente) no puede pasar de 24 hs seguidas
        if (!absolutaOkConjunto(legajo, turnosLugar.map(tk => ({ dia, turno: tk })))) continue
        if (!descansoVecinosOk(legajo, dia, turnosLugar[0])) continue

        const sectoresDelDia = turnosLugar.map(tk => getSector24(dia, tk))
        if (sectoresDelDia.some(s => !s)) continue // no hay cupo de sector para completar el día entero

        turnosLugar.forEach((tk, i) => {
          nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: tk, sector: sectoresDelDia[i] })
          if (!turnosPorLegajo[legajo]) turnosPorLegajo[legajo] = []
          turnosPorLegajo[legajo].push({ dia, turno: tk })
          ocupacion[dia + '-' + tk + '-' + sectoresDelDia[i]] = (ocupacion[dia + '-' + tk + '-' + sectoresDelDia[i]] || 0) + 1
        })
        hsMap[legajo] = (hsMap[legajo] || 0) + costoDia
        diasBloqueados24hs[legajo].add(dia + 1) // el día siguiente queda de descanso obligatorio
        diasAsignados++
      }
      asignadasFase1[legajo] = (asignadasFase1[legajo] || 0) + diasAsignados * turnosLugar.length
    }

    // ===== Fase 1.25: doble turno (solo MODULAR) — Mañana+Tarde o Tarde+Noche seguidas
    // (16hs), con el día siguiente de descanso obligatorio, igual que el de 24hs. Un
    // legajo marcado para 24hs no se procesa acá para no duplicar/pisar esa asignación.
    const PARES_DOBLE = [['m', 't'], ['t', 'n']]
    if (L === 'MODULAR') {
      for (const { legajo, objetivo } of targets) {
        if (!legajosDoble.has(legajo) || legajos24hs.has(legajo)) continue

        // Puesto fijo con turno específico es incompatible con doble turno (que cubre
        // 2 de los 3 turnos del día) — no se asigna ningún doble turno para este
        // efectivo, queda pendiente e informado.
        const fijo = fijoPorLegajo[normLegajo(legajo)]
        if (fijo && fijo.turno) continue

        const dmap = dispMap[normLegajo(legajo)] || {}
        const diasCandidatos = Object.keys(dmap).map(d => parseInt(d)).sort((a, b) => a - b)

        if (!diasBloqueadosDoble[legajo]) diasBloqueadosDoble[legajo] = new Set()
        const costoDia = horasTurno * 2 // 16hs
        let diasAsignados = 0
        const existentesDoble = (turnosPorLegajo[legajo] || []).length
        const metaDias = Math.floor(Math.max(0, objetivo - existentesDoble) / 2)

        for (const dia of diasCandidatos) {
          if (diasAsignados >= metaDias) break
          if ((hsMap[legajo] || 0) + costoDia > MAX_HS) continue
          if ((turnosPorLegajo[legajo] || []).some(a => a.dia === dia)) continue
          if (diasBloqueadosDoble[legajo].has(dia)) continue // día reservado como descanso de un doble turno anterior

          const dispDia = dmap[dia] || ''
          const par = PARES_DOBLE.find(([t1, t2]) =>
            dispDia.includes(t1) && dispDia.includes(t2) &&
            cumpleDescanso(legajo, dia, t1) && cumpleDescanso(legajo, dia, t2) &&
            absolutaOkConjunto(legajo, [{ dia, turno: t1 }, { dia, turno: t2 }])   // el doble turno junto no puede pasar de 24 hs seguidas con lo que ya tiene
          )
          if (!par) continue

          // Puesto fijo (sin turno específico, ya descartado arriba): el doble turno
          // completo tiene que caer en ese único sector — nunca se reparte en otro.
          const sector = fijo
            ? (((ocupacion[dia + '-' + par[0] + '-' + fijo.sector] || 0) < cupoSlot(fijo.sector, par[0]) &&
                (ocupacion[dia + '-' + par[1] + '-' + fijo.sector] || 0) < cupoSlot(fijo.sector, par[1]))
                ? fijo.sector : null)
            : sectores.find(s =>
                (ocupacion[dia + '-' + par[0] + '-' + s] || 0) < cupoSlot(s, par[0]) &&
                (ocupacion[dia + '-' + par[1] + '-' + s] || 0) < cupoSlot(s, par[1])
              )
          if (!sector) continue

          par.forEach(tk => {
            nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: tk, sector })
            if (!turnosPorLegajo[legajo]) turnosPorLegajo[legajo] = []
            turnosPorLegajo[legajo].push({ dia, turno: tk })
            ocupacion[dia + '-' + tk + '-' + sector] = (ocupacion[dia + '-' + tk + '-' + sector] || 0) + 1
          })
          hsMap[legajo] = (hsMap[legajo] || 0) + costoDia
          diasBloqueadosDoble[legajo].add(dia + 1) // el día siguiente queda de descanso obligatorio
          diasAsignados++
        }
        asignadasFase1[legajo] = (asignadasFase1[legajo] || 0) + diasAsignados * 2
      }
    }

    // ===== Fase 1.5: parejas — a los marcados como "pareja" en Casos especiales se les
    // asigna siempre el mismo día + mismo turno + mismo sector, ocupando entre los dos
    // el puesto completo (MAX_POR_SLOT = 2). Solo se emparejan si AMBOS integrantes están
    // en esta misma tanda (targets); si falta alguno, cada uno sigue el circuito normal
    // de la Fase 2 sin coordinación con su pareja.
    const objetivoPorLegajo = {}
    targets.forEach(t => { objetivoPorLegajo[t.legajo] = t.objetivo })
    const parejasActivas = (especiales || []).filter(e => e.tipo === 'pareja')
    const yaEmparejado = new Set()
    for (const pareja of parejasActivas) {
      const a = String(pareja.legajo1), b = String(pareja.legajo2)
      if (yaEmparejado.has(a) || yaEmparejado.has(b)) continue
      if (!(a in objetivoPorLegajo) || !(b in objetivoPorLegajo)) continue // ambos deben estar en esta tanda
      // Puesto fijo (Paso 3B): si cualquiera de los dos tiene una regla activa, no se
      // los empareja automáticamente (cada uno ya tuvo su chance en la Fase 0, en su
      // propio sector) — evita tener que elegir en silencio el sector de uno de los dos.
      if (fijoPorLegajo[normLegajo(a)] || fijoPorLegajo[normLegajo(b)]) continue
      yaEmparejado.add(a); yaEmparejado.add(b)

      // Lo que cada uno ya tiene (de antes y de las fases anteriores de esta operación) se descuenta: repetir "Asignar todos" no se pasa del objetivo.
      const metaPareja = Math.min(
        Math.max(0, objetivoPorLegajo[a] - (turnosPorLegajo[a] || []).length),
        Math.max(0, objetivoPorLegajo[b] - (turnosPorLegajo[b] || []).length)
      )
      const dmapA = dispMap[normLegajo(a)] || {}
      const dmapB = dispMap[normLegajo(b)] || {}
      const diasComunes = Object.keys(dmapA).map(d => parseInt(d)).filter(d => dmapB[d]).sort((x, y) => x - y)

      let asignadasPareja = 0
      for (const dia of diasComunes) {
        if (asignadasPareja >= metaPareja) break
        if ((hsMap[a] || 0) + horasTurno > MAX_HS || (hsMap[b] || 0) + horasTurno > MAX_HS) continue
        const turnoOk = turnosLugar.find(tk =>
          (dmapA[dia] || '').includes(tk) && (dmapB[dia] || '').includes(tk) &&
          cumpleDescanso(a, dia, tk) && cumpleDescanso(b, dia, tk)
        )
        if (!turnoOk) continue
        // Necesitan un puesto completamente libre para entrar juntos los dos
        const sectorLibre = sectores.find(s => (ocupacion[dia + '-' + turnoOk + '-' + s] || 0) === 0 && cupoSlot(s, turnoOk) >= 2)
        if (!sectorLibre) continue

        ;[a, b].forEach(legajo => {
          nuevos.push({ legajo, mes: MES, anio: ANIO, dia, turno: turnoOk, sector: sectorLibre })
          if (!turnosPorLegajo[legajo]) turnosPorLegajo[legajo] = []
          turnosPorLegajo[legajo].push({ dia, turno: turnoOk })
          hsMap[legajo] = (hsMap[legajo] || 0) + horasTurno
        })
        ocupacion[dia + '-' + turnoOk + '-' + sectorLibre] = 2
        asignadasFase1[a] = (asignadasFase1[a] || 0) + 1
        asignadasFase1[b] = (asignadasFase1[b] || 0) + 1
        asignadasPareja++
      }
    }

    // ===== Fase 2: asignación normal (turno por turno) para completar lo que falte =====
    // Incluye también a los marcados para 24hs: si la Fase 1 no les cubrió todo su objetivo
    // (o no les armó ningún bloque, p.ej. por falta de disponibilidad de día completo),
    // acá se completa con turnos sueltos en vez de dejarlos sin nada.
    //
    // EQUILIBRIO (pedido): se aplican dos preferencias, en este orden de importancia:
    //   1) En cada turno tiene que haber al menos un Uniformado (el personal de Serv. General
    //      y Destacamento no porta arma y no puede cubrir un turno solo).
    //   2) Reparto parejo de sexos dentro de cada turno, contando a TODO el personal.
    // Son preferencias de ORDEN: nunca cambian cuántas guardias tiene cada persona ni los días
    // que cargó como disponibles, y nunca dejan un turno sin cubrir por perseguir el equilibrio
    // (si ese día solo hay un sexo o ningún uniformado disponible, se asigna igual).
    const infoPorLegajo = {}
    ;(efectivos || []).forEach(e => {
      infoPorLegajo[normLegajo(e.legajo)] = { tipo: e.tipo, sexo: String(e.sexo || '').trim().toLowerCase() }
    })
    const tipoDe = l => infoPorLegajo[normLegajo(l)]?.tipo || null
    const sexoDe = l => { const x = infoPorLegajo[normLegajo(l)]?.sexo; return (x === 'femenino' || x === 'masculino') ? x : null }
    // Cuenta, por día+turno, cuántas mujeres, varones y uniformados hay ya asignados
    // (lo que había antes + lo que ya se asignó en esta corrida).
    function calcularBalance() {
      const b = {}
      Object.keys(turnosPorLegajo).forEach(leg => {
        const esUnif = tipoDe(leg) === 'Uniformado'
        const sx = sexoDe(leg)
        ;(turnosPorLegajo[leg] || []).forEach(a => {
          const k = a.dia + '-' + a.turno
          if (!b[k]) b[k] = { femenino: 0, masculino: 0, uniformados: 0 }
          if (sx) b[k][sx]++
          if (esUnif) b[k].uniformados++
        })
      })
      return b
    }
    // Orden de procesamiento: primero los Uniformados (así tienen primera elección de días y
    // se asegura uno por turno), intercalando mujeres y varones; después el resto, también
    // intercalado. Antes se recorría `targets` en el orden en que vinieron.
    function intercalarPorSexo(lista) {
      const f = lista.filter(t => sexoDe(t.legajo) === 'femenino')
      const m = lista.filter(t => sexoDe(t.legajo) === 'masculino')
      const x = lista.filter(t => !sexoDe(t.legajo))
      const out = []
      const max = Math.max(f.length, m.length)
      for (let i = 0; i < max; i++) { if (f[i]) out.push(f[i]); if (m[i]) out.push(m[i]) }
      return [...out, ...x]
    }
    // Los efectivos con CANTIDAD FIJA (la que pone el administrador en Reglas especiales) van
    // primero de todos, sean o no uniformados, para que consigan exactamente esa cantidad antes
    // de que se ocupen los lugares; después el resto, de los que más guardias tienen a los que menos.
    const esCantidadFija = t => !!(legajosCantidadFija && legajosCantidadFija.has(t.legajo))
    const targetsFase2 = [
      ...targets.filter(esCantidadFija).sort((a, b) => b.objetivo - a.objetivo),
      // El resto, estrictamente de los que MÁS guardias tienen a los que MENOS. Entre los que tienen la misma
      // cantidad, primero los uniformados (que cada turno tenga uno) y alternando mujeres y varones.
      ...[...new Set(targets.filter(t => !esCantidadFija(t)).map(t => t.objetivo))].sort((x, y) => y - x).flatMap(obj => [
        ...intercalarPorSexo(targets.filter(t => !esCantidadFija(t) && t.objetivo === obj && tipoDe(t.legajo) === 'Uniformado')),
        ...intercalarPorSexo(targets.filter(t => !esCantidadFija(t) && t.objetivo === obj && tipoDe(t.legajo) !== 'Uniformado')),
      ]),
    ]
    // Fines de semana y feriados se cubren primero, y después el resto de los días.
    // Cada efectivo aporta a los fines de semana/feriados la misma proporción que ellos
    // tienen en el mes (por ejemplo 11 de 31 días ≈ 35 % de sus guardias).
    const diasDelMes = new Date(ANIO, MES, 0).getDate()
    const esDiaPrimero = dia => infoDiaEspecial(dia, MES, ANIO).marcar
    let diasPrimero = 0
    for (let d = 1; d <= diasDelMes; d++) if (esDiaPrimero(d)) diasPrimero++
    const fraccionPrimero = diasPrimero / diasDelMes
    const extraPrimero = {}   // legajo -> guardias que ya se le dieron en la primera pasada
    const conteosPersona = {} // legajo -> reparto por sector/turno, se conserva entre las dos pasadas

    const excepciones = [] // días-doble que se dieron sin descanso a pedido del administrador (solo cantidad fija)
    const movibles = new Set() // guardias creadas en esta corrida por la Fase 2 (las únicas que se pueden reacomodar)
    // Aprovechar los días que cargaron "Ambos" (día y noche): si alguien no llega a su número y cargó Ambos en
    // un día donde ya tiene UNA guardia, se le suma la otra (día + noche seguidas, 24 hs), de a una por vez y
    // solo hasta su número. Con relajado=false se respeta el descanso de 12 hs (el día siguiente no puede entrar
    // de día, el anterior no puede haber terminado con noche). Con relajado=true (EXCEPCIÓN, solo cantidad fija)
    // se admite igual y queda anotado en `excepciones` para el aviso final. Siempre: lugar libre en el turno,
    // tope de 180 hs y nada en otro lugar. Solo HIGA/UPA (MODULAR usa "doble turno"). No toca nada ya asignado.
    const especialesAmb = new Set()
    ;(especiales || []).forEach(e => { if (e.legajo1) especialesAmb.add(String(e.legajo1)); if (e.legajo2) especialesAmb.add(String(e.legajo2)) })
    function completarConAmbos(P, relajado) {
      if (L === 'MODULAR') return
      if (fijoPorLegajo[normLegajo(P)]) return
      // Cantidad fija ORDINARIA: «Ambos» no autoriza a darle día y noche seguidas (24 hs) para llegar al número.
      if (legajosOrdinaria && legajosOrdinaria.has(P)) return
      // A los de cantidad fija se les cumple aunque estén en Casos especiales; al resto no se les toca lo especial.
      const esFijoCant = !!(legajosCantidadFija && legajosCantidadFija.has(P))
      if (!esFijoCant && (legajos24hs.has(P) || legajosDoble.has(P) || especialesAmb.has(String(P)))) return
      // Reglas definitivas: «Ambos» es disponibilidad para cualquiera de los dos turnos, NO autoriza por sí solo 24 hs seguidas.
      // Solo la cantidad fija ESPECIAL conserva esta excepción (y siempre dentro del máximo absoluto de 24 hs).
      if (NUEVO && !esFijoCant) return
      const unifP = tipoDe(P) === 'Uniformado'
      const libre = (dia, t) => sectores.find(x => (ocupacion[dia + '-' + t + '-' + x] || 0) < cupoSlot(x, t)) || null
      while ((turnosPorLegajo[P] || []).length < (objetivoPorLegajo[P] ?? 0) && (hsMap[P] || 0) + horasTurno <= MAX_HS) {
        const dmapP = dispMap[normLegajo(P)] || {}
        const prevP = turnosPorLegajo[P] || []
        const bal3b = calcularBalance()
        let mejor = null
        // (1) Días "Ambos" donde ya tiene una guardia: se le suma la otra.
        for (const dia of Object.keys(dmapP).map(d => parseInt(d))) {
          if (!(turnosLugar.every(tk => (dmapP[dia] || '').includes(tk)))) continue          // cargó Ambos ese día
          const hoy = prevP.filter(a => a.dia === dia)
          if (hoy.length !== 1) continue                                                    // tiene una sola; falta la otra
          if ((diasBloqueados24hs[P] || new Set()).has(dia) || (diasBloqueadosDoble[P] || new Set()).has(dia)) continue
          const t1 = turnosLugar.find(tk => tk !== hoy[0].turno)
          if (!t1) continue
          const mananaP = prevP.find(a => a.dia === dia + 1)
          const ayer = prevP.find(a => a.dia === dia - 1)
          const sinDescanso = !!((mananaP && mananaP.turno === 'd') || (ayer && ayer.turno === 'n'))
          if (!relajado && sinDescanso) continue
          if (conflictoOtroLugar(P, dia, t1)) continue
          if (!absolutaOkConjunto(P, [{ dia, turno: t1 }])) continue
          if (!relajado && !(NUEVO ? descansoVecinosOk(P, dia, t1) : descansoRealOk(P, dia, t1))) continue
          const sec = libre(dia, t1)
          if (!sec) continue
          const c = bal3b[dia + '-' + t1]
          const sinUnif = !c || c.uniformados === 0
          let p = 0
          if (esDiaPrimero(dia)) p += 5000
          if (unifP && sinUnif) p += 1000
          if (!unifP && sinUnif) p -= 500
          if (sinDescanso) p -= 3000
          if (!mejor || p > mejor.p) mejor = { dia, t1, sec, p, exc: sinDescanso }
        }
        // (2) Solo en la excepción (cantidad fija): si no hay día Ambos posible, se usa cualquier día cargado
        //     que le quede sin guardia aunque no tenga el descanso completo (queda anotado).
        if (!mejor && relajado) {
          for (const dia of Object.keys(dmapP).map(d => parseInt(d))) {
            if (prevP.some(a => a.dia === dia)) continue
            if ((diasBloqueados24hs[P] || new Set()).has(dia) || (diasBloqueadosDoble[P] || new Set()).has(dia)) continue
            for (const tk of turnosLugar) {
              if (!(dmapP[dia] || '').includes(tk)) continue
              if (conflictoOtroLugar(P, dia, tk)) continue
              if (!absolutaOkConjunto(P, [{ dia, turno: tk }])) continue
              const sec = libre(dia, tk)
              if (!sec) continue
              const normal = cumpleDescanso(P, dia, tk)
              const c = bal3b[dia + '-' + tk]
              const sinUnif = !c || c.uniformados === 0
              let p = normal ? 2000 : 0
              if (esDiaPrimero(dia)) p += 5000
              if (unifP && sinUnif) p += 1000
              if (!unifP && sinUnif) p -= 500
              if (!mejor || p > mejor.p) mejor = { dia, t1: tk, sec, p, exc: !normal }
            }
          }
        }
        if (!mejor) break
        const g = { legajo: P, mes: MES, anio: ANIO, dia: mejor.dia, turno: mejor.t1, sector: mejor.sec }
        nuevos.push(g); movibles.add(g)
        turnosPorLegajo[P].push({ dia: mejor.dia, turno: mejor.t1 })
        ocupacion[mejor.dia + '-' + mejor.t1 + '-' + mejor.sec] = (ocupacion[mejor.dia + '-' + mejor.t1 + '-' + mejor.sec] || 0) + 1
        hsMap[P] = (hsMap[P] || 0) + horasTurno
        const rr = reporte.find(r => r.legajo === P)
        if (rr) rr.asignadas++
        if (relajado && mejor.exc) excepciones.push({ legajo: P, dia: mejor.dia })
      }
    }
    // Primero se les cumple TODO a los de cantidad fija (fines de semana y feriados, y después el resto
    // de sus días) y recién después empiezan los demás: así nadie les ocupa los lugares antes.
    for (const [pasada, soloFijos] of [['primero', true], ['resto', true], ['primero', false], ['resto', false]]) {
    for (const { legajo, objetivo } of targetsFase2) {
      if (esCantidadFija({ legajo }) !== soloFijos) continue
      // Puesto fijo (Paso 3B, "Bug 5"): un efectivo con regla activa ya agotó su única
      // fuente de guardias en las fases anteriores (solo, en 24hs o en doble turno,
      // siempre en SU sector). Si no llegó al objetivo, queda PENDIENTE e informado —
      // esta fase ya NO lo completa en el resto de los sectores.
      if (fijoPorLegajo[normLegajo(legajo)]) {
        if (pasada === 'resto') reporte.push({ legajo, objetivo, asignadas: asignadasFase1[legajo] || 0, previas: previasPorLegajo[legajo] || 0, dias: Object.keys(dispMap[normLegajo(legajo)] || {}).length })
        continue
      }

      const hsActuales = hsMap[legajo] || 0
      const cupoPorTope = Math.floor((MAX_HS - hsActuales) / horasTurno)
      const metaTotal = Math.max(0, Math.min(objetivo - (turnosPorLegajo[legajo] || []).length, cupoPorTope))
      const meta = pasada === 'primero' ? Math.min(metaTotal, Math.ceil(metaTotal * fraccionPrimero)) : metaTotal

      const dmap = dispMap[normLegajo(legajo)] || {}
      const diasCandidatos = Object.keys(dmap).map(d => parseInt(d)).sort((a, b) => a - b)
        .map(dia => ({ dia, turno: dmap[dia] }))
        .filter(({ dia, turno }) => turnosLugar.some(tk => turno.includes(tk)))
        .filter(({ dia }) => pasada !== 'primero' || esDiaPrimero(dia))

      if (!conteosPersona[legajo]) {
        conteosPersona[legajo] = { s: {}, t: {} }
        sectores.forEach(x => { conteosPersona[legajo].s[x] = 0 })
        turnosLugar.forEach(tk => { conteosPersona[legajo].t[tk] = 0 })
      }
      const conteoSector = conteosPersona[legajo].s
      const conteoTurnos = conteosPersona[legajo].t
      function getSector(dia, turno) {
        const orden = [...sectores].sort((a, b) => conteoSector[a] - conteoSector[b])
        for (const s of orden) {
          if ((ocupacion[dia + '-' + turno + '-' + s] || 0) < cupoSlot(s, turno)) { conteoSector[s]++; return s }
        }
        return null
      }

      const balance = calcularBalance()
      const sexoEf = sexoDe(legajo)
      const esUnif = tipoDe(legajo) === 'Uniformado'
      const opuesto = sexoEf === 'femenino' ? 'masculino' : 'femenino'
      // Puntaje de un día+turno para esta persona (mayor = mejor lugar para ponerla).
      function puntosTurno(dia, tk) {
        const c = balance[dia + '-' + tk]
        const sinUnif = !c || c.uniformados === 0
        let p = 0
        if (esUnif && sinUnif) p += 1000   // un Uniformado va primero a los turnos que todavía no tienen ninguno
        if (!esUnif && sinUnif) p -= 500   // alguien sin arma, a los turnos donde ya hay un Uniformado
        if (sexoEf && c) p += c[opuesto] - c[sexoEf] // se completa el sexo que falta
        return p
      }
      function prioridadDia({ dia, turno: dispTurno }) {
        let mejor = -Infinity
        turnosLugar.forEach(tk => { if (dispTurno.includes(tk)) mejor = Math.max(mejor, puntosTurno(dia, tk)) })
        return mejor
      }

      const asignadasPrevias = (asignadasFase1[legajo] || 0) + (extraPrimero[legajo] || 0)
      let asignadas = asignadasPrevias
      const probados = new Set()
      // Intenta asignar un día; devuelve true si lo logró.
      function intentarDia({ dia, turno: dispTurno }) {
        const turnosOk = turnosLugar.filter(tk =>
          dispTurno.includes(tk) &&
          !(turnosPorLegajo[legajo] || []).some(a => a.dia === dia && a.turno === tk) &&
          cumpleDescanso(legajo, dia, tk)
        )
        if (turnosOk.length === 0) return false
        // Entre los turnos posibles ese día, el que más ayuda al equilibrio; si empatan, el menos usado.
        // Se prueba primero el turno que más ayuda; si ese turno ya no tiene lugar, se prueba el otro.
        const ordenados = turnosOk.sort((a, b) => (puntosTurno(dia, b) - puntosTurno(dia, a)) || (conteoTurnos[a] - conteoTurnos[b]))
        let tk = null, s = null
        for (const t of ordenados) {
          const ss = getSector(dia, t)
          if (ss) { tk = t; s = ss; break }
        }
        if (!s) return false
        const guardiaNueva = { legajo, mes: MES, anio: ANIO, dia, turno: tk, sector: s }
        nuevos.push(guardiaNueva)
        movibles.add(guardiaNueva)
        if (!turnosPorLegajo[legajo]) turnosPorLegajo[legajo] = []
        turnosPorLegajo[legajo].push({ dia, turno: tk })
        ocupacion[dia + '-' + tk + '-' + s] = (ocupacion[dia + '-' + tk + '-' + s] || 0) + 1
        conteoTurnos[tk]++
        hsMap[legajo] = (hsMap[legajo] || 0) + horasTurno
        const k = dia + '-' + tk
        if (!balance[k]) balance[k] = { femenino: 0, masculino: 0, uniformados: 0 }
        if (sexoEf) balance[k][sexoEf]++
        if (esUnif) balance[k].uniformados++
        asignadas++
        return true
      }
      // Se reparte a lo largo del mes como antes: el mes se divide en tantos tramos como
      // guardias faltan, y en cada tramo se prueba primero el día que mejor equilibra.
      const faltan = () => meta - (asignadas - asignadasPrevias)
      if (meta > 0 && diasCandidatos.length > 0) {
        const tramos = Math.min(meta, diasCandidatos.length)
        for (let t = 0; t < tramos && faltan() > 0; t++) {
          const desde = Math.floor(t * diasCandidatos.length / tramos)
          const hasta = Math.floor((t + 1) * diasCandidatos.length / tramos)
          const tramo = diasCandidatos.slice(desde, hasta).sort((x, y) => prioridadDia(y) - prioridadDia(x))
          for (const d of tramo) {
            if (probados.has(d.dia)) continue
            probados.add(d.dia)
            if (intentarDia(d)) break
          }
        }
        // Si algún tramo no pudo asignar, se completa con los días que quedaron sin probar.
        if (faltan() > 0) {
          const resto = diasCandidatos.filter(d => !probados.has(d.dia)).sort((x, y) => prioridadDia(y) - prioridadDia(x))
          for (const d of resto) {
            if (faltan() <= 0) break
            probados.add(d.dia)
            intentarDia(d)
          }
        }
      }
      if (pasada === 'primero') extraPrimero[legajo] = asignadas - (asignadasFase1[legajo] || 0)
      else reporte.push({ legajo, objetivo, asignadas, previas: previasPorLegajo[legajo] || 0, dias: Object.keys(dispMap[normLegajo(legajo)] || {}).length })
    }
    // Los de cantidad fija se cierran por completo ANTES de que empiece el resto: primero con descanso y,
    // si todavía no llegan, con la excepción (día y noche seguidas) usando los días que cargaron "Ambos".
    if (pasada === 'resto' && soloFijos) {
      for (const relajado of [false, true]) for (const { legajo: P } of targetsFase2) if (esCantidadFija({ legajo: P })) completarConAmbos(P, relajado)
    }
    }

    // ===== Fase 3: completar a los que quedaron cortos =====
    // Si a alguien le faltan guardias porque los lugares de sus días ya se llenaron, se busca
    // a otro efectivo de ESTA MISMA corrida que ocupe uno de esos lugares y pueda pasar a otro
    // día/turno con lugar libre (y que esté disponible ese día): él mantiene su cantidad y el
    // que estaba corto se completa. Solo se mueven guardias recién creadas por esta asignación;
    // nada de lo que ya estaba asignado se modifica. Se respeta descanso, tope de horas y que
    // haya un Uniformado en cada turno (el que entra es del mismo tipo que el que sale).
    {
      const libreSector = (dia, t) => sectores.find(x => (ocupacion[dia + '-' + t + '-' + x] || 0) < cupoSlot(x, t)) || null
      const sinChoque = (leg, dia, t) => {
        const prev = turnosPorLegajo[leg] || []
        if (prev.some(a => a.dia === dia)) return false
        if ((diasBloqueados24hs[leg] || new Set()).has(dia)) return false
        if ((diasBloqueadosDoble[leg] || new Set()).has(dia)) return false
        if (conflictoOtroLugar(leg, dia, t)) return false
        if (L !== 'MODULAR') {
          const ayer = prev.find(a => a.dia === dia - 1)
          if (ayer && ayer.turno === 'n' && t === 'd') return false
          const manana = prev.find(a => a.dia === dia + 1)
          if (manana && t === 'n' && manana.turno === 'd') return false
        }
        if (!descansoRealOk(leg, dia, t)) return false // HIGA: 12 hs reales respecto de UPA/MODULAR y del mes anterior/siguiente
        return true
      }
      const quitarDe = (leg, dia, t) => { turnosPorLegajo[leg] = (turnosPorLegajo[leg] || []).filter(a => !(a.dia === dia && a.turno === t)) }
      const faltaLeg = leg => (turnosPorLegajo[leg] || []).length < (objetivoPorLegajo[leg] ?? 0) && (hsMap[leg] || 0) + horasTurno <= MAX_HS
      const cortos = targetsFase2.filter(t => !fijoPorLegajo[normLegajo(t.legajo)] && !legajos24hs.has(t.legajo) && !legajosDoble.has(t.legajo))
      for (const { legajo: P } of cortos) {
        let seguir = true
        while (seguir && faltaLeg(P)) {
          seguir = false
          const dmapP = dispMap[normLegajo(P)] || {}
          const dias = Object.keys(dmapP).map(d => parseInt(d)).sort((a, b) => (esDiaPrimero(b) - esDiaPrimero(a)) || (a - b))
          const unifP = tipoDe(P) === 'Uniformado', sexoP = sexoDe(P)
          buscar:
          for (const dia of dias) {
            for (const t of turnosLugar) {
              if (!(dmapP[dia] || '').includes(t) || !sinChoque(P, dia, t)) continue
              let sectorP = libreSector(dia, t)
              let movida = null
              if (!sectorP) {
                // Lugar lleno: ver si alguno de los que lo ocupan puede pasar a otro lado.
                const ocupantes = nuevos
                  .filter(g => movibles.has(g) && g.dia === dia && g.turno === t && g.legajo !== P &&
                    !legajos24hs.has(g.legajo) && !legajosDoble.has(g.legajo) && !fijoPorLegajo[normLegajo(g.legajo)] &&
                    (tipoDe(g.legajo) === 'Uniformado') === unifP)
                  .sort((a, b) => (sexoDe(b.legajo) === sexoP) - (sexoDe(a.legajo) === sexoP))
                for (const g of ocupantes) {
                  const Q = g.legajo
                  const dmapQ = dispMap[normLegajo(Q)] || {}
                  quitarDe(Q, g.dia, g.turno)
                  let destino = null
                  for (const d2 of Object.keys(dmapQ).map(x => parseInt(x)).sort((a, b) => a - b)) {
                    for (const t2 of turnosLugar) {
                      if ((d2 === dia && t2 === t) || !(dmapQ[d2] || '').includes(t2) || !sinChoque(Q, d2, t2)) continue
                      const s2 = libreSector(d2, t2)
                      if (s2) { destino = { d2, t2, s2 }; break }
                    }
                    if (destino) break
                  }
                  if (!destino) { turnosPorLegajo[Q].push({ dia: g.dia, turno: g.turno }); continue }
                  // Mover a Q a su nuevo lugar y dejar libre el suyo para P.
                  sectorP = g.sector
                  ocupacion[dia + '-' + t + '-' + g.sector]--
                  g.dia = destino.d2; g.turno = destino.t2; g.sector = destino.s2
                  ocupacion[destino.d2 + '-' + destino.t2 + '-' + destino.s2] = (ocupacion[destino.d2 + '-' + destino.t2 + '-' + destino.s2] || 0) + 1
                  turnosPorLegajo[Q].push({ dia: destino.d2, turno: destino.t2 })
                  movida = g
                  break
                }
              }
              if (!sectorP) continue
              const guardiaP = { legajo: P, mes: MES, anio: ANIO, dia, turno: t, sector: sectorP }
              nuevos.push(guardiaP); movibles.add(guardiaP)
              if (!turnosPorLegajo[P]) turnosPorLegajo[P] = []
              turnosPorLegajo[P].push({ dia, turno: t })
              ocupacion[dia + '-' + t + '-' + sectorP] = (ocupacion[dia + '-' + t + '-' + sectorP] || 0) + 1
              hsMap[P] = (hsMap[P] || 0) + horasTurno
              const rr = reporte.find(r => r.legajo === P)
              if (rr) rr.asignadas++
              seguir = true
              break buscar
            }
          }
        }
      }


      // ===== Fase 3b: aprovechar los días "Ambos" (ver completarConAmbos, más arriba) =====
      // Para el resto del personal (y para los de cantidad fija que todavía falten) después de las fases anteriores.
      // (En la etapa de guardias de más no se usa: ahí nunca se dan días dobles.)
      if (!esExtra) for (const relajado of [false, true]) for (const { legajo: P } of targetsFase2) {
        if (relajado && !esCantidadFija({ legajo: P })) continue
        completarConAmbos(P, relajado)
      }

      // ===== Fase 5: cubrir todo lo posible =====
      // Con todos ya asignados a su cantidad, los lugares que sigan vacíos se llenan con efectivos
      // que tengan disponibilidad ese día. Se recorre de los que MÁS guardias tienen a los que
      // menos, dándole una guardia más a cada uno por vuelta (así ninguno se lleva todo) hasta
      // que no quede lugar posible. En cada caso se elige el mejor día automáticamente: primero
      // fines de semana y feriados, después el que más ayuda a tener un uniformado y a igualar
      // mujeres y varones, y evitando días pegados a otra guardia suya. Respeta descanso y tope de
      // 180 hs. NO se les suma a quien tiene cantidad fija, ni a los de puesto fijo, 24hs, doble
      // turno o pareja: esos quedan exactamente como se configuraron.
      if (legajosCantidadFija && !soloBase) {
        const enEspeciales = new Set()
        ;(especiales || []).forEach(e => { if (e.legajo1) enEspeciales.add(String(e.legajo1)); if (e.legajo2) enEspeciales.add(String(e.legajo2)) })
        const aptos = targetsFase2.map(t => t.legajo).filter(leg =>
          !fijoPorLegajo[normLegajo(leg)] && !legajos24hs.has(leg) && !legajosDoble.has(leg) &&
          !legajosCantidadFija.has(leg) && !enEspeciales.has(String(leg)))
        const bal5 = calcularBalance()
        const vecinas5 = (leg, dia) => (turnosPorLegajo[leg] || []).filter(a => a.dia === dia - 1 || a.dia === dia + 1).length
        for (let vuelta = 0; vuelta < 20; vuelta++) {
          let diouna = false
          const orden = [...aptos].sort((a, b) => ((turnosPorLegajo[b] || []).length - (turnosPorLegajo[a] || []).length))
          for (const leg of orden) {
            if ((hsMap[leg] || 0) + horasTurno > MAX_HS) continue
            const dm = dispMap[normLegajo(leg)] || {}
            const esUnif = tipoDe(leg) === 'Uniformado', sx = sexoDe(leg)
            const op = sx === 'femenino' ? 'masculino' : 'femenino'
            let mejor = null
            for (const dia of Object.keys(dm).map(d => parseInt(d))) {
              for (const t of turnosLugar) {
                if (!(dm[dia] || '').includes(t) || !sinChoque(leg, dia, t)) continue
                const libres = sectores.filter(x => (ocupacion[dia + '-' + t + '-' + x] || 0) < cupoSlot(x, t))
                if (libres.length === 0) continue
                const c = bal5[dia + '-' + t]
                const sinUnif = !c || c.uniformados === 0
                let p = 0
                if (esDiaPrimero(dia)) p += 5000
                if (esUnif && sinUnif) p += 1000
                if (!esUnif && sinUnif) p -= 500
                if (sx && c) p += 10 * (c[op] - c[sx])
                p -= 30 * vecinas5(leg, dia)
                if (!mejor || p > mejor.p) mejor = { dia, t, p, libres }
              }
            }
            if (!mejor) continue
            const cp = conteosPersona[leg] ? conteosPersona[leg].s : {}
            const sectorX = mejor.libres.sort((a, b) => (cp[a] || 0) - (cp[b] || 0))[0]
            const g = { legajo: leg, mes: MES, anio: ANIO, dia: mejor.dia, turno: mejor.t, sector: sectorX }
            nuevos.push(g); movibles.add(g)
            if (!turnosPorLegajo[leg]) turnosPorLegajo[leg] = []
            turnosPorLegajo[leg].push({ dia: mejor.dia, turno: mejor.t })
            ocupacion[mejor.dia + '-' + mejor.t + '-' + sectorX] = (ocupacion[mejor.dia + '-' + mejor.t + '-' + sectorX] || 0) + 1
            hsMap[leg] = (hsMap[leg] || 0) + horasTurno
            if (conteosPersona[leg]) conteosPersona[leg].s[sectorX] = (conteosPersona[leg].s[sectorX] || 0) + 1
            const k5 = mejor.dia + '-' + mejor.t
            if (!bal5[k5]) bal5[k5] = { femenino: 0, masculino: 0, uniformados: 0 }
            if (sx) bal5[k5][sx]++
            if (esUnif) bal5[k5].uniformados++
            const rr = reporte.find(r => r.legajo === leg)
            if (rr) rr.asignadas++
            diouna = true
          }
          if (!diouna) break
        }
      }

      // ===== Fase 4: pulido del equilibrio entre mujeres y varones =====
      // Se intercambian de lugar dos efectivos de ESTA MISMA corrida (una mujer y un varón)
      // cuando eso deja más parejos los dos turnos. El lugar y el sector no cambian: solo
      // cambia quién lo ocupa, así que los cupos, las cantidades de cada uno y las horas
      // quedan igual. Se exige que ambos estén disponibles, que cumplan el descanso, que no
      // queden pegados a otra guardia suya y que cada turno conserve su Uniformado.
      {
        const bal = calcularBalance()
        const clave = (d, t) => d + '-' + t
        const cuenta = (d, t) => bal[clave(d, t)] || { femenino: 0, masculino: 0, uniformados: 0 }
        const desb = c => Math.abs(c.femenino - c.masculino)
        const vecinas = (leg, dia, ignorar) => (turnosPorLegajo[leg] || []).filter(a => (a.dia === dia - 1 || a.dia === dia + 1) && !(ignorar && a.dia === ignorar.dia && a.turno === ignorar.turno)).length
        const puedeIr = (leg, desde, hacia) => {
          const dm = dispMap[normLegajo(leg)] || {}
          if (!(dm[hacia.dia] || '').includes(hacia.turno)) return false
          const guardado = turnosPorLegajo[leg]
          turnosPorLegajo[leg] = guardado.filter(a => !(a.dia === desde.dia && a.turno === desde.turno))
          const ok = sinChoque(leg, hacia.dia, hacia.turno)
          const pegada = vecinas(leg, hacia.dia) > vecinas(leg, desde.dia, desde) + 0 && vecinas(leg, hacia.dia) > 0
          turnosPorLegajo[leg] = guardado
          return ok && !pegada
        }
        const pool = () => nuevos.filter(g => movibles.has(g) && !legajos24hs.has(g.legajo) && !legajosDoble.has(g.legajo) && !fijoPorLegajo[normLegajo(g.legajo)] && sexoDe(g.legajo))
        for (let vuelta = 0; vuelta < 6; vuelta++) {
          let cambios = 0
          const lista = pool()
          for (const g1 of lista) {
            const X = g1.legajo, a = sexoDe(X), b = a === 'femenino' ? 'masculino' : 'femenino'
            const c1 = cuenta(g1.dia, g1.turno)
            if (c1[a] - c1[b] < 1) continue                   // en este turno, X no sobra
            for (const g2 of lista) {
              const Y = g2.legajo
              if (sexoDe(Y) !== b || X === Y) continue
              if (g2.dia === g1.dia && g2.turno === g1.turno) continue
              const c2 = cuenta(g2.dia, g2.turno)
              if (c2[b] - c2[a] < 1) continue                 // en el otro, Y no sobra
              const antes = desb(c1) + desb(c2)
              const despues = Math.abs((c1[a] - 1) - (c1[b] + 1)) + Math.abs((c2[a] + 1) - (c2[b] - 1))
              if (despues >= antes) continue
              const uX = tipoDe(X) === 'Uniformado', uY = tipoDe(Y) === 'Uniformado'
              if (uX !== uY) {
                if (uX && c1.uniformados - 1 < 1) continue
                if (uY && c2.uniformados - 1 < 1) continue
              }
              const p1 = { dia: g1.dia, turno: g1.turno }, p2 = { dia: g2.dia, turno: g2.turno }
              if (!puedeIr(X, p1, p2) || !puedeIr(Y, p2, p1)) continue
              // Intercambio: cada uno pasa al lugar del otro.
              g1.legajo = Y; g2.legajo = X
              turnosPorLegajo[X] = turnosPorLegajo[X].filter(a2 => !(a2.dia === p1.dia && a2.turno === p1.turno)).concat([p2])
              turnosPorLegajo[Y] = turnosPorLegajo[Y].filter(a2 => !(a2.dia === p2.dia && a2.turno === p2.turno)).concat([p1])
              c1[a]--; c1[b]++; c2[a]++; c2[b]--
              if (uX !== uY) { if (uX) { c1.uniformados--; c2.uniformados++ } else { c1.uniformados++; c2.uniformados-- } }
              bal[clave(p1.dia, p1.turno)] = c1; bal[clave(p2.dia, p2.turno)] = c2
              cambios++
              break
            }
          }
          if (cambios === 0) break
        }
      }
    }

    // Aviso: turnos que quedaron con personal pero SIN ningún Uniformado.
    const sinUniformado = []
    {
      const b = calcularBalance()
      Object.keys(b).forEach(k => {
        if (b[k].uniformados === 0) { const [d, t] = k.split('-'); sinUniformado.push({ dia: parseInt(d), turno: t }) }
      })
      sinUniformado.sort((x, y) => x.dia - y.dia)
    }

    // Última barrera: si en este instante alguna quedó cruzada con otro lugar, NO se guarda y se informa.
    let bloqueadasFinal
    try { bloqueadasFinal = await quitarCrucesAntesDeGuardar(nuevos, MES, ANIO) } catch (errBarrera) { return falloLectura(errBarrera?.message || 'barrera de validación') }
    bloqueadasFinal.forEach(b => {
      conflictos.push({ legajo: b.legajo, dia: b.dia, turnoOrigen: b.turnoO, lugarOrigen: b.lugarO, diaOrigen: b.diaO, motivo: b.motivo })
      const r = reporte.find(x => normLegajo(x.legajo) === normLegajo(b.legajo)); if (r && r.asignadas > 0) r.asignadas--
    })
    // Un solo pedido con TODAS las guardias: o se guardan todas o no se guarda ninguna (no quedan asignaciones a medias).
    if (nuevos.length > 0) {
      const { error } = await supabase.from('turnos').insert(nuevos)
      if (error) return { total: 0, reporte: [], conflictos, nuevos: [], error: true, mensajeError: 'Error guardando guardias: ' + error.message + '. No se guardó ninguna guardia de esta operación. Actualizá la pantalla para ver el estado real.' }
    }
    // Motivo por el que cada efectivo que no llegó a su número se quedó corto (para el aviso final).
    reporte.forEach(r => {
      if ((r.previas || 0) + r.asignadas >= r.objetivo) return
      const leg = r.legajo
      const partes = []
      const hs = hsMap[leg] || 0
      if (hs + horasTurno > MAX_HS) partes.push(`llegó al tope de ${MAX_HS} hs (${hs} hs, contando otros lugares)`)
      if (fijoPorLegajo[normLegajo(leg)]) partes.push('tiene puesto fijo (solo se cubre en su sector)')
      if (legajos24hs.has(leg)) partes.push('está marcado para guardias de 24hs')
      if (legajosDoble.has(leg)) partes.push('está marcado para doble turno')
      const dmap = dispMap[normLegajo(leg)] || {}
      const usados = new Set((turnosPorLegajo[leg] || []).map(a => a.dia))
      let nDesc = 0, nLleno = 0, nCruce = 0, nLibre = 0
      Object.keys(dmap).map(d => parseInt(d)).forEach(dia => {
        if (usados.has(dia)) return
        let motivo = null
        turnosLugar.forEach(tk => {
          if (!(dmap[dia] || '').includes(tk) || motivo === 'libre') return
          if (conflictoOtroLugar(leg, dia, tk)) { motivo = motivo || 'cruce'; return }
          if (!cumpleDescanso(leg, dia, tk)) { motivo = motivo || 'desc'; return }
          if (!sectores.some(x => (ocupacion[dia + '-' + tk + '-' + x] || 0) < cupoSlot(x, tk))) { motivo = motivo || 'lleno'; return }
          motivo = 'libre'
        })
        if (motivo === 'desc') nDesc++; else if (motivo === 'lleno') nLleno++; else if (motivo === 'cruce') nCruce++; else if (motivo === 'libre') nLibre++
      })
      const dd = []
      if (nDesc) dd.push(`${nDesc} por descanso`)
      if (nLleno) dd.push(`${nLleno} sin lugar libre`)
      if (nCruce) dd.push(`${nCruce} por cruce con otro lugar`)
      if (nLibre) dd.push(`${nLibre} libre${nLibre === 1 ? '' : 's'} sin usar`)
      if (dd.length) partes.push('días cargados sin usar: ' + dd.join(', '))
      else if (!partes.length) partes.push('ya usó todos sus días cargados (una guardia por día)')
      r.motivo = partes.join('; ')
    })
    return { total: nuevos.length, reporte, conflictos, sinUniformado, excepciones, vigiaTexto: resumenVigia(bloqueadasFinal, leg => nombreCompleto(leg), { soloAvisos: true }), nuevos: nuevos.map(g => ({ legajo: g.legajo, dia: g.dia, turno: g.turno, sector: g.sector })) }
  }

  // Antes de asignar se vuelven a leer las cantidades fijas vigentes: si otra sesión administrativa las modificó, NO se asigna con números
  // desactualizados (se recarga la pantalla y se avisa).
  async function objetivosVigentesOk() {
    const { data, error } = await supabase.from('efectivo_objetivo_fijo').select('*').eq('lugar', lugarDetectado).eq('activo', true)
    if (error) { alert('⛔ No se pudieron verificar las cantidades fijas vigentes (' + error.message + '). No se asignó nada.'); return false }
    if (objetivosFirma.current === null || firmaObjetivos(data) !== objetivosFirma.current) {
      alert('⛔ Las cantidades fijas cambiaron desde otra sesión (o desde otra pantalla) después de que cargaste esta lista. Para no asignar con números desactualizados, se recargó la lista: revisá las cantidades y volvé a intentar. No se asignó nada.')
      await cargarRapida()
      return false
    }
    return true
  }
  async function asignarUnoRapida(item) {
    if (!Object.values(lecturasOk.current).every(Boolean)) { alert('⛔ No se pudo leer toda la información necesaria (cantidades fijas, casos especiales o guardias). No se asignó nada. Tocá "Actualizar" y volvé a intentar.'); return }
    setRapidaProcesando(true); setRapidaMsg(null)
    if (!(await objetivosVigentesOk())) { setRapidaProcesando(false); return }
    const resUno = await procesarRapida([{ legajo: item.legajo, objetivo: item.objetivo }], rapida24hs, rapidaDoble, item.objetivoFijo ? new Set([item.legajo]) : null, false, false, item.objetivoOrdinario ? new Set([item.legajo]) : new Set())
    if (resUno.error) { setRapidaProcesando(false); alert('⛔ ' + (resUno.mensajeError || 'No se pudo completar la operación.')); await cargarTodo(lugarDetectado); await cargarRapida(); return }
    const { reporte, conflictos, excepciones = [] } = resUno
    await cargarTodo(lugarDetectado); await cargarRapida()
    const r = reporte[0]
    const nombre = (efectivos.find(e => e.legajo === item.legajo)?.nombre || item.legajo).split(',')[0]
    const totalU = (r.previas || 0) + r.asignadas
    let m = `✓ ${nombre}: se asignaron ${r.asignadas} nuevas${r.previas ? ` (ya tenía ${r.previas})` : ''}, queda con ${totalU} de ${r.objetivo}.`
    if (totalU < r.objetivo) m += ` Faltan ${r.objetivo - totalU}: cargó ${r.dias} día(s) de disponibilidad${r.dias < r.objetivo - (r.previas || 0) ? ', no alcanzan para llegar al número' : ' y en esos días no hubo lugar o no se cumplía el descanso'}.`
        if (excepciones.length) m += `\n\nℹ EXCEPCIÓN (cantidad fija): ${excepciones.map(x => `día ${x.dia}`).join(', ')} — día y noche seguidas / sin el descanso de 12 hs, para llegar al número.`
    if (totalU < r.objetivo && r.motivo) m += `\nMotivo: ${r.motivo}.`
    if (conflictos.length) {
      m += `\n\n⚠ ${conflictos.length} día(s) no se asignaron por cruce de horario con otro lugar:\n` +
        conflictos.map(c => `   • Día ${c.dia}: ${c.motivo ? c.motivo : `ya tiene turno "${c.turnoOrigen}" en ${c.lugarOrigen} (día ${c.diaOrigen})`}`).join('\n')
    }
    if (resUno.vigiaTexto) m += `\n\n${resUno.vigiaTexto}`
    setRapidaProcesando(false); alert(m)
  }

  async function asignarTodosRapida() {
    if (rapidaLista.length === 0) return
    if (!Object.values(lecturasOk.current).every(Boolean)) { alert('⛔ No se pudo leer toda la información necesaria (cantidades fijas, casos especiales o guardias). No se asignó nada. Tocá "Actualizar" y volvé a intentar.'); return }
    const aviso24hs = rapida24hs.size > 0 ? `\n\n${rapida24hs.size} marcado(s) para guardias de 24hs.` : ''
    const avisoDoble = rapidaDoble.size > 0 ? `\n${rapidaDoble.size} marcado(s) para doble turno.` : ''
    // Se asigna EXACTAMENTE lo del mes anterior (o la cantidad fija / casos especiales). No se suman guardias de más.
    const listaAsignar = rapidaLista
    if (!confirm(`¿Asignar a ${listaAsignar.length} efectivos?${aviso24hs}${avisoDoble}`)) return
    setRapidaProcesando(true); setRapidaMsg(null)
    if (!(await objetivosVigentesOk())) { setRapidaProcesando(false); return }
    const baseDe = {}
    rapidaLista.forEach(i => { baseDe[i.legajo] = i.objetivo })
    const setFijos = new Set(listaAsignar.filter(i => i.objetivoFijo).map(i => i.legajo))
    const setOrdinarias = new Set(listaAsignar.filter(i => i.objetivoOrdinario).map(i => i.legajo))
    const etapa1 = await procesarRapida(listaAsignar.map(i => ({ legajo: i.legajo, objetivo: baseDe[i.legajo] ?? i.objetivo })), rapida24hs, rapidaDoble, setFijos, true, false, setOrdinarias)
    if (etapa1.error) { setRapidaProcesando(false); alert('⛔ ' + (etapa1.mensajeError || 'No se pudo completar la operación.')); await cargarTodo(lugarDetectado); await cargarRapida(); return }
    const etapa2 = { total: 0, conflictos: [], nuevos: [], sinUniformado: [] } // ya no hay etapa de guardias de más
    const total = etapa1.total + etapa2.total
    const reporte = etapa1.reporte
    const conflictos = [...etapa1.conflictos, ...etapa2.conflictos]
    const sinUniformado = etapa1.sinUniformado || []
    const excepciones = etapa1.excepciones || []
    const deMas = etapa2.total
    await cargarTodo(lugarDetectado); await cargarRapida()

    // Verificación: ¿cuántos días del mes quedaron con turnos asignados?
    const sectoresV = SECTORES_POR_LUGAR[lugarDetectado] || SECTORES_POR_LUGAR['HIGA']
    const diasMes = new Date(ANIO, MES, 0).getDate()
    const { data: verificacion, error: errVerif } = await supabase
      .from('turnos').select('dia, legajo, turno')
      .eq('mes', MES).eq('anio', ANIO)
      .in('sector', sectoresV).limit(10000)
    if (errVerif) { setRapidaProcesando(false); alert('✓ Se asignaron ' + total + ' guardias, pero no se pudo leer la verificación final (' + errVerif.message + '). Tocá "Actualizar" para ver el estado real.'); return }
    // Quiénes quedaron con MÁS guardias de las que les tocaban (mes anterior o cantidad fija), sin importar de qué etapa vengan.
    const finalPorLeg = {}
    ;(verificacion || []).forEach(t => { const k = normLegajo(t.legajo); (finalPorLeg[k] = finalPorLeg[k] || []).push(t) })
    const nuevasPorLeg = {}
    ;[...(etapa1.nuevos || []), ...(etapa2.nuevos || [])].forEach(g => { const k = normLegajo(g.legajo); (nuevasPorLeg[k] = nuevasPorLeg[k] || []).push(g) })
    const listaExtras = rapidaLista.map(it => {
      const k = normLegajo(it.legajo)
      const base = baseDe[it.legajo] ?? it.objetivo
      const total = (finalPorLeg[k] || []).length
      return { legajo: it.legajo, base, total, extra: total - base, nuevas: (nuevasPorLeg[k] || []).sort((a, b) => a.dia - b.dia) }
    }).filter(x => x.extra > 0).sort((a, b) => b.extra - a.extra)
    const totalExtra = listaExtras.reduce((u, x) => u + x.extra, 0)
    const diasCubiertos = new Set((verificacion || []).map(t => parseInt(t.dia)))
    const diasFaltantes = []
    for (let d = 1; d <= diasMes; d++) { if (!diasCubiertos.has(d)) diasFaltantes.push(d) }

    const incompletos = reporte.filter(r => (r.previas || 0) + r.asignadas < r.objetivo)
    let m = `✓ Se asignaron ${total} guardias, igualando a cada efectivo con lo del mes anterior (o su cantidad fija).\n\n`
    if (diasFaltantes.length === 0) {
      m += `✅ ${diasMes}/${diasMes} días del mes tienen turnos asignados.`
    } else {
      m += `⚠ ATENCIÓN: Solo ${diasCubiertos.size}/${diasMes} días tienen turnos.\nDías SIN turnos: ${diasFaltantes.join(', ')}`
    }
    if (incompletos.length) {
      m += `\n\n⚠ ${incompletos.length} efectivo(s) no llegaron al número:\n` +
        incompletos.slice(0, 12).map(r => {
          const n = (efectivos.find(e => e.legajo === r.legajo)?.nombre || r.legajo).split(',')[0]
          return `   • ${n}: ${(r.previas || 0) + r.asignadas} de ${r.objetivo} (cargó ${r.dias} día${r.dias === 1 ? '' : 's'}) — ${r.motivo || ''}`
        }).join('\n')
      if (incompletos.length > 12) m += `\n   …y ${incompletos.length - 12} más.`
    }
    if (listaExtras.length) {
      const nt = t => ({ d: 'día', n: 'noche', m: 'mañana', t: 'tarde' }[t] || t)
      m += `\n\n➕ ${listaExtras.length} efectivo(s) quedaron con MÁS guardias de las que les tocaban (${totalExtra} en total):\n` +
        listaExtras.slice(0, 40).map(x => {
          const ef = efectivos.find(e => e.legajo === x.legajo)
          const n = (ef?.nombre || x.legajo).split(',')[0]
          const sx = String(ef?.sexo || '').toLowerCase()
          const det = x.nuevas.length ? ` — sumadas ahora: ${x.nuevas.map(g => `${g.dia} ${nt(g.turno)}`).join(', ')}` : ''
          return `   • ${n}${sx === 'femenino' ? ' (F)' : sx === 'masculino' ? ' (M)' : ''}: le tocaban ${x.base}, tiene ${x.total} (+${x.extra})${det}`
        }).join('\n')
      if (listaExtras.length > 40) m += `\n   …y ${listaExtras.length - 40} más.`
    }
    if (excepciones.length) {
      m += `\n\nℹ ${excepciones.length} guardia(s) se dieron como EXCEPCIÓN (día y noche seguidas, sin el descanso de 12 hs) para cumplir la cantidad fija:\n` +
        excepciones.slice(0, 12).map(x => {
          const n = (efectivos.find(e => e.legajo === x.legajo)?.nombre || x.legajo).split(',')[0]
          return `   • ${n} — día ${x.dia}`
        }).join('\n')
    }
    if (sinUniformado.length) {
      const nombreTurno = t => ({ d: 'día', n: 'noche', m: 'mañana', t: 'tarde' }[t] || t)
      m += `\n\n⚠ ${sinUniformado.length} turno(s) quedaron SIN ningún uniformado (no había uniformados disponibles):\n` +
        sinUniformado.slice(0, 15).map(x => `   • Día ${x.dia} — ${nombreTurno(x.turno)}`).join('\n')
      if (sinUniformado.length > 15) m += `\n   …y ${sinUniformado.length - 15} más.`
    }
    if (conflictos.length) {
      m += `\n\n⚠ ${conflictos.length} guardia(s) NO se asignaron por cruce de horario o por las reglas de descanso / máximo de 24 hs seguidas:\n` +
        conflictos.slice(0, 15).map(c => {
          const n = (efectivos.find(e => e.legajo === c.legajo)?.nombre || c.legajo).split(',')[0]
          return `   • ${n} - Día ${c.dia}: ${c.motivo ? c.motivo : `ya tiene turno "${c.turnoOrigen}" en ${c.lugarOrigen} (día ${c.diaOrigen})`}`
        }).join('\n')
      if (conflictos.length > 15) m += `\n   …y ${conflictos.length - 15} más.`
    }
    if (etapa1.vigiaTexto) m += `\n\n${etapa1.vigiaTexto}`
    setRapidaProcesando(false); alert(m)
  }

  async function borrarRapida() {
    const L = lugarDetectado
    const sectores = SECTORES_POR_LUGAR[L] || SECTORES_POR_LUGAR['HIGA']
    if (!confirm(`¿Borrar TODAS las guardias de ${L} de ${NOMBRE_MES}? (No afecta a los otros lugares)`)) return
    setRapidaProcesando(true)
    const { error } = await supabase.from('turnos').delete().eq('mes', MES).eq('anio', ANIO).in('sector', sectores)
    if (error) { setRapidaProcesando(false); alert('❌ Error borrando: ' + error.message); return }
    await cargarTodo(L); await cargarRapida()
    setRapidaProcesando(false)
    setRapidaMsg(`Se borraron las guardias de ${L} de ${NOMBRE_MES}.`)
  }

  async function descargarPlanilla(turno) {
    try {
      const url = `/api/generar-planilla?lugar=${lugarDetectado}&turno=${turno}&mes=${MES}&anio=${ANIO}`
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + (localStorage.getItem('polad_session') || '') } })
      if (res.status === 401) throw new Error('Tu sesión venció. Salí y volvé a entrar.')
      if (!res.ok) throw new Error('Error al generar')
      const blob = await res.blob(); const a = document.createElement('a')
      a.href = URL.createObjectURL(blob); a.download = `${APP_LUGAR}_${turno}_${NOMBRE_MES}.xlsx`; a.click(); URL.revokeObjectURL(a.href)
    } catch(e) { alert('Error: ' + e.message) }
  }

  // Texto de «error de base» claro para el administrador (las reglas de la base tienen códigos POLAD:...).
  function describirErrorTurnos(error) {
    const m = String((error && error.message) || error || '')
    const mm = m.match(/POLAD:([A-Z0-9_]+):?([^\n]*)/)
    if (!mm) return m
    const det = (mm[2] || '').trim()
    const txt = { SUPERPOSICION: 'la base rechazó la guardia: se superpone en horario real con otra guardia de la misma persona', CADENA_24H: 'la base rechazó la guardia: superaría las 24 hs consecutivas sumando los tres destinos', DESCANSO_POST_24H: 'la base rechazó la guardia: no respeta las 12 hs de descanso obligatorio posteriores a 24 hs seguidas', TOPE_180H: 'la base rechazó la guardia: superaría el tope de 180 hs mensuales sumando los tres destinos', CAMBIO_SIMULTANEO: 'otra persona modificó estas guardias mientras trabajabas', INTERCAMBIO_INVALIDO: 'el intercambio no es válido' }[mm[1]]
    return (txt || m) + (det ? ` (${det})` : '')
  }
  // Guardado por EXCEPCIÓN de las 24 hs (solo tras la confirmación del administrador): una función SQL transaccional que saltea ÚNICAMENTE
  // el control de cadena de 24 hs / descanso posterior; la superposición y el tope de 180 hs los sigue controlando la base.
  // Si falta instalar el SQL, no se guarda nada.
  async function guardarTurnoConExcepcion(accion, id, d) {
    const { error } = await supabase.rpc('polad_guardar_turno_excepcion', {
      p_accion: accion, p_id: id == null ? null : String(id), p_legajo: String(d.legajo), p_mes: d.mes, p_anio: d.anio, p_dia: d.dia, p_turno: d.turno, p_sector: d.sector,
    })
    if (error && /does not exist|no existe|not found|Could not find|PGRST202|42883/i.test(String(error.message || '') + ' ' + String(error.code || ''))) {
      return { error: { message: 'Falta instalar el SQL de excepciones (polad_guardar_turno_excepcion). No se guardó nada.' } }
    }
    return { error }
  }
  // DISPONIBILIDAD OBLIGATORIA (desde enero 2027): nadie puede recibir una guardia en un día y turno que NO ofreció en ESTE destino. No hay «igual».
  // Se lee SIEMPRE de nuevo desde la base; si la lectura falla, se detiene la operación. Antes de enero 2027 se conserva el aviso con confirmación.
  async function disponibilidadObligatoria(legajo, dia, turno, mes, anio) {
    if (!reglasDefinitivasVigentes(mes, anio)) return null
    let j = null
    try { j = await fetch(`/api/admin-disponibilidad?mes=${mes}&anio=${anio}&dia=${parseInt(dia)}&lugar=${lugarDetectado}`).then(r => r.json()) } catch (e) { j = { error: String((e && e.message) || e) } }
    if (!j || j.error || !Array.isArray(j.data)) return { lectura: true, texto: 'no se pudo leer su disponibilidad (' + ((j && j.error) || 'sin respuesta') + ')' }
    const ofrecidos = j.data.filter(d => normLegajo(d.legajo) === normLegajo(legajo)).map(d => d.turno || '').join('')
    const turnoLabel = TURNOS_INFO.find(x => x.key === turno)?.label || turno
    if (!ofrecidos) return { texto: `no cargó disponibilidad para el día ${parseInt(dia)} en ${lugarDetectado}` }
    if (!ofrecidos.includes(turno)) return { texto: `cargó disponibilidad para el día ${parseInt(dia)} en ${lugarDetectado}, pero no para "${turnoLabel}"` }
    return null
  }
  function textoBloqueoDisponibilidad(nombre, b, accion) {
    return b.lectura
      ? `⛔ No se pudo leer la disponibilidad — no se ${accion}\n\n${nombre}: ${b.texto}.\n\nNo se guardó nada.`
      : `⛔ SIN DISPONIBILIDAD — no se ${accion}\n\n${nombre} ${b.texto}.\n\nSolo se puede asignar a quien ofreció ese día y turno en este destino.`
  }
  async function handleGuardarEdicion(t) {
    const avs = []
    {
      // Si cambia la persona o el turno, la nueva combinación (persona + día + turno) debe estar ofrecida en este destino.
      const orig = todosLosTurnos.find(x => x.id === t.id)
      if (!orig || normLegajo(orig.legajo) !== normLegajo(t.legajo) || orig.turno !== t.turno) {
        const b = await disponibilidadObligatoria(t.legajo, t.dia, t.turno, MES, ANIO)
        if (b) { alert(textoBloqueoDisponibilidad(efectivos.find(e => e.legajo === t.legajo)?.nombre || t.legajo, b, 'guardó')); return }
      }
    }
    const evalEd = ex => buscarCruceOtroLugar(t.legajo, parseInt(t.dia), t.turno, lugarDeSectorGlobal(t.sector), MES, ANIO, t.id, { excepcionMismoDestino: excepcionDescansoDe(t.legajo) || !!(ex && ex.descanso), excepcionCadena: !!(ex && ex.cadena), avisos: avs })
    const { cruce, ex: exEd } = await resolverForzados(await evalEd(null), efectivos.find(e => e.legajo === t.legajo)?.nombre || t.legajo, 'Guardar', evalEd, true)
    if (cruce) {
      const nombre = efectivos.find(e => e.legajo === t.legajo)?.nombre || t.legajo
      alert(`⛔ CRUCE DE HORARIO — no se guardó\n\n${nombre} ${textoCruce(cruce)}.\n\nNo se guardó nada.`)
      return
    }
    const { error: errEd } = exEd && exEd.cadena
      ? await guardarTurnoConExcepcion('update', t.id, { legajo: t.legajo, mes: MES, anio: ANIO, dia: parseInt(t.dia), turno: t.turno, sector: t.sector })
      : await supabase.from('turnos').update({ legajo: t.legajo, turno: t.turno, sector: t.sector }).eq('id', t.id)
    if (errEd) { alert('❌ No se guardó: ' + describirErrorTurnos(errEd)); return }
    setModalTurno(null); await cargarTodo()
    if (avs.length) alert(avs.map(a => a.texto).join('\n\n'))
  }
  // Sacar guardias de UN efectivo desde su tarjeta (vista Disponibilidad). Borra solo esas filas de `turnos`;
  // como el cronograma, las planillas a imprimir y la pantalla del efectivo leen de esa misma tabla,
  // el cambio se ve en todos lados. No toca la disponibilidad ni las guardias de otras personas.
  // Detecta guardias YA cargadas que se superponen entre lugares (HIGA / UPA / MODULAR) para el mes seleccionado.
  async function revisarCruces() {
    setRevisandoCruces(true)
    try {
      // Lee los TRES destinos (mes anterior, actual y siguiente). Si una lectura falla se informa: nunca se muestra "sin coincidencias" por error.
      const vent = await leerTurnosVentana(MES, ANIO)
      if (vent.error) { alert('❌ No se pudo revisar: ' + vent.error); return }
      const { data: efs, error: errEf } = await supabase.from('efectivos').select('legajo, nombre').limit(5000)
      if (errEf) { alert('❌ No se pudo leer el personal: ' + errEf.message); return }
      const nombres = {}
      ;(efs || []).forEach(e => { const k = normLegajo(e.legajo); if (!nombres[k]) nombres[k] = e.nombre })
      setInformeVigia({ filas: armarInformeVigia(vent, nombres, MES, ANIO), mes: NOMBRE_MES, filtro: '' })
    } finally { setRevisandoCruces(false) }
  }
  async function quitarGuardiasSeleccionadas(legajo) {
    const ids = quitarSel[legajo] || []
    if (ids.length === 0) return
    const nombre = efectivos.find(e => e.legajo === legajo)?.nombre || legajo
    const filas = (turnos[legajo] || []).filter(t => ids.includes(t.id)).sort((a, b) => a.dia - b.dia)
    const nt = t => ({ d: 'día', n: 'noche', m: 'mañana', t: 'tarde' }[t] || t)
    const detalle = filas.map(t => `   • Día ${t.dia} — ${nt(t.turno)} — ${t.sector}`).join('\n')
    if (!confirm(`¿Sacar ${filas.length} guardia(s) a ${nombre}?\n\n${detalle}\n\nSe borran del cronograma y de las planillas. Su disponibilidad no se modifica.`)) return
    setQuitando(true)
    const { error } = await supabase.from('turnos').delete().in('id', ids)
    if (error) { setQuitando(false); alert('❌ Error al sacar las guardias: ' + error.message); return }
    setQuitarSel(prev => { const n = { ...prev }; delete n[legajo]; return n })
    await cargarTodo(lugarDetectado); await cargarRapida()
    setQuitando(false)
  }
  function alternarQuitar(legajo, ids) {
    setQuitarSel(prev => {
      const act = prev[legajo] || []
      const todas = ids.every(i => act.includes(i))
      const nuevo = todas ? act.filter(i => !ids.includes(i)) : [...new Set([...act, ...ids])]
      const n = { ...prev }
      if (nuevo.length) n[legajo] = nuevo; else delete n[legajo]
      return n
    })
  }
  async function handleEliminarTurno(t) {
    const { error } = await supabase.from('turnos').delete().eq('id', t.id)
    if (error) { alert('❌ Error eliminando: ' + error.message); return }
    setModalTurno(null); await cargarTodo()
  }
  // Excepciones AUTORIZADAS al descanso de 12 hs del mismo destino: 24 hs, doble turno o cantidad fija ESPECIAL (nunca superan el máximo absoluto de 24 hs seguidas).
  function excepcionDescansoDe(legajo) {
    const k = normLegajo(legajo)
    return (especiales || []).some(e => (e.tipo === '24hs' || e.tipo === 'doble') && normLegajo(e.legajo1) === k) ||
      (objetivoReglas || []).some(r => normLegajo(r.legajo) === k && r.activo !== false && !esFijaOrdinaria(r))
  }

  async function handleAgregarTurno(n) {
    const avs = []
    {
      const b = await disponibilidadObligatoria(n.legajo, n.dia, n.turno, n.mes, n.anio)
      if (b) { alert(textoBloqueoDisponibilidad(efectivos.find(e => e.legajo === n.legajo)?.nombre || n.legajo, b, 'guardó')); return }
    }
    const evalAg = ex => buscarCruceOtroLugar(n.legajo, parseInt(n.dia), n.turno, lugarDeSectorGlobal(n.sector), n.mes, n.anio, null, { excepcionMismoDestino: excepcionDescansoDe(n.legajo) || !!(ex && ex.descanso), excepcionCadena: !!(ex && ex.cadena), avisos: avs })
    const { cruce, ex: exAg } = await resolverForzados(await evalAg(null), efectivos.find(e => e.legajo === n.legajo)?.nombre || n.legajo, 'Guardar', evalAg, true)
    if (cruce) {
      const nombre = efectivos.find(e => e.legajo === n.legajo)?.nombre || n.legajo
      alert(`⛔ CRUCE DE HORARIO — no se guardó\n\n${nombre} ${textoCruce(cruce)}.\n\nNo se guardó nada.`)
      return
    }
    const { error } = exAg && exAg.cadena
      ? await guardarTurnoConExcepcion('insert', null, { legajo: n.legajo, mes: parseInt(n.mes), anio: parseInt(n.anio), dia: parseInt(n.dia), turno: n.turno, sector: n.sector })
      : await supabase.from('turnos').insert([n])
    if (error) { alert('❌ Error guardando: ' + describirErrorTurnos(error)); return }
    setModalTurno(null); await cargarTodo()
    if (avs.length) alert(avs.map(a => a.texto).join('\n\n'))
  }

  // Arrastrar y soltar en Edición manual: mover (o intercambiar) un
  // efectivo de un puesto (sector+turno) a otro del MISMO día, sin tener
  // que abrir el modal "Cambiar" para cada caso. Pedido: "arrastraba el
  // efectivo hasta el puesto y automáticamente quedaba en la planilla
  // mensual y demás, y si había otro efectivo, el efectivo suplantaba el
  // lugar que dejaba este" — es decir, si el puesto destino ya tiene a
  // alguien, SE INTERCAMBIAN los dos (cada uno pasa al puesto del otro),
  // no que uno quede sin asignar.
  //
  // origenItem: la fila de turnos que se está arrastrando ({id, legajo,
  //   sector, turno, dia}).
  // destino: { sector, turno } — el puesto donde se soltó. ocupanteItem,
  //   si no es null, es la fila de turnos de quien ya estaba en ESE puesto
  //   específico (se soltó encima de esa persona = intercambio). Si es
  //   null, se soltó en un espacio vacío del puesto = mover (respetando
  //   el cupo del puesto destino).
  //
  // En los dos casos se reutiliza el mismo chequeo de "cruce de horario"
  // que ya usa handleGuardarEdicion/handleAgregarTurno — moverlo de
  // puesto puede cambiar su horario real (p.ej. de Día a Noche), y eso
  // puede ahora superponerse con un turno suyo en otro lugar.
  // Pedido nuevo (ronda del arrastre): antes de mover/intercambiar a
  // alguien a un turno, avisar si esa persona NO cargó disponibilidad
  // para ESE turno puntual ese día — antes el arrastre solo revisaba
  // cupo y cruce de horario con otro lugar, no esto. Usa los mismos
  // datos que ya carga el panel "Disponibles — Día X" de al lado
  // (dispDelDia, vía /api/admin-disponibilidad), no pide nada nuevo al
  // servidor. Si todavía no terminó de cargar la disponibilidad de este
  // día (dispDelDia.dia !== filtroDia, apenas se cambió de día), no se
  // puede saber todavía — se deja pasar sin avisar en vez de bloquear
  // por una carga que está en curso.
  function chequearDisponibilidadTurno(legajo, turnoDestino) {
    if (dispDelDia.dia !== filtroDia) return null
    if (dispDelDia.error) return 'no se pudo leer su disponibilidad (error de lectura): no se puede verificar'
    const entrada = (dispDelDia.data || []).find(d => normLegajo(d.legajo) === normLegajo(legajo))
    const turnoLabel = TURNOS_INFO.find(t => t.key === turnoDestino)?.label || turnoDestino
    if (!entrada) return `no cargó disponibilidad para el día ${filtroDia}`
    if (!entrada.turno || !entrada.turno.includes(turnoDestino)) return `cargó disponibilidad para el día ${filtroDia}, pero no para "${turnoLabel}"`
    return null
  }

  async function handleDropTurno(origenItem, destino) {
    if (!origenItem || origenItem.dia !== filtroDia) return
    if (origenItem.sector === destino.sector && origenItem.turno === destino.turno) return // soltó en el mismo puesto, no hay nada que hacer

    if (destino.ocupanteItem) {
      // Intercambio: cada uno pasa al puesto del otro.
      const ocupante = destino.ocupanteItem
      if (ocupante.id === origenItem.id) return
      const nombreOrigen = nombreCompleto(origenItem.legajo)
      const nombreOcupante = nombreCompleto(ocupante.legajo)
      const avsDrop = []
      let [cruceOrigen, cruceOcupante] = await Promise.all([
        buscarCruceOtroLugar(origenItem.legajo, filtroDia, destino.turno, lugarDeSectorGlobal(destino.sector), MES, ANIO, origenItem.id, { excepcionMismoDestino: excepcionDescansoDe(origenItem.legajo), avisos: avsDrop }),
        buscarCruceOtroLugar(ocupante.legajo, filtroDia, origenItem.turno, lugarDeSectorGlobal(origenItem.sector), MES, ANIO, ocupante.id, { excepcionMismoDestino: excepcionDescansoDe(ocupante.legajo), avisos: avsDrop }),
      ])
      cruceOrigen = (await resolverForzados(cruceOrigen, nombreOrigen, 'Intercambiar', ex => buscarCruceOtroLugar(origenItem.legajo, filtroDia, destino.turno, lugarDeSectorGlobal(destino.sector), MES, ANIO, origenItem.id, { excepcionMismoDestino: true, avisos: avsDrop }), false)).cruce
      cruceOcupante = (await resolverForzados(cruceOcupante, nombreOcupante, 'Intercambiar', ex => buscarCruceOtroLugar(ocupante.legajo, filtroDia, origenItem.turno, lugarDeSectorGlobal(origenItem.sector), MES, ANIO, ocupante.id, { excepcionMismoDestino: true, avisos: avsDrop }), false)).cruce
      const estricto = reglasDefinitivasVigentes(MES, ANIO)
      const dispOrigen = estricto ? null : chequearDisponibilidadTurno(origenItem.legajo, destino.turno)
      const dispOcupante = estricto ? null : chequearDisponibilidadTurno(ocupante.legajo, origenItem.turno)
      if (estricto) {
        // Cada uno pasa al turno del otro: si el turno cambia, debe haberlo ofrecido ese día en este destino (sin «intercambiar igual»).
        const [bO, bC] = await Promise.all([
          origenItem.turno !== destino.turno ? disponibilidadObligatoria(origenItem.legajo, filtroDia, destino.turno, MES, ANIO) : null,
          ocupante.turno !== origenItem.turno ? disponibilidadObligatoria(ocupante.legajo, filtroDia, origenItem.turno, MES, ANIO) : null,
        ])
        if (bO || bC) {
          const pb = []
          if (bO) pb.push(`${nombreOrigen}: ${bO.texto}.`)
          if (bC) pb.push(`${nombreOcupante}: ${bC.texto}.`)
          alert(`⛔ ${(bO && bO.lectura) || (bC && bC.lectura) ? 'No se pudo leer la disponibilidad' : 'SIN DISPONIBILIDAD'} — no se intercambió\n\n${pb.join('\n')}\n\nNo se guardó nada.`)
          return
        }
      }
      if (cruceOrigen || cruceOcupante) {
        const pc = []
        if (cruceOrigen) pc.push(`${nombreOrigen}: ${textoCruce(cruceOrigen)}.`)
        if (cruceOcupante) pc.push(`${nombreOcupante}: ${textoCruce(cruceOcupante)}.`)
        alert(`⛔ CRUCE DE HORARIO — no se intercambió\n\n${pc.join('\n')}`)
        return
      }
      if (dispOrigen || dispOcupante) {
        const partes = []
        if (cruceOrigen) partes.push(`${nombreOrigen}: ${textoCruce(cruceOrigen)}.`)
        if (cruceOcupante) partes.push(`${nombreOcupante}: ${textoCruce(cruceOcupante)}.`)
        if (dispOrigen) partes.push(`${nombreOrigen}: ${dispOrigen}.`)
        if (dispOcupante) partes.push(`${nombreOcupante}: ${dispOcupante}.`)
        const ok = confirm(`⚠ ATENCIÓN\n\n${partes.join('\n')}\n\n¿Intercambiar igual?`)
        if (!ok) return
      }
      // Intercambio ATÓMICO en la base: las dos modificaciones o ninguna (y verifica que nadie las haya cambiado mientras tanto).
      // Si falta instalar la función SQL, NO se hace el intercambio con dos actualizaciones sueltas.
      const { error: errSwap } = await supabase.rpc('polad_intercambiar_turnos', {
        p_id_a: String(origenItem.id), p_sector_a: origenItem.sector, p_turno_a: origenItem.turno,
        p_id_b: String(ocupante.id), p_sector_b: ocupante.sector, p_turno_b: ocupante.turno,
      })
      if (errSwap) {
        const m = String(errSwap.message || '')
        if (/does not exist|no existe|not found|Could not find|PGRST202|42883/i.test(m + ' ' + (errSwap.code || ''))) alert('⛔ Falta instalar el SQL de reglas de guardias (polad_intercambiar_turnos). No se intercambió nada.')
        else alert('❌ No se intercambió nada: ' + describirErrorTurnos(errSwap))
        await cargarTodo(); return
      }
      if (avsDrop.length) { await cargarTodo(); alert(avsDrop.map(a => a.texto).join('\n\n')); return }
    } else {
      // Mover a un puesto vacío (o con lugar todavía, si el cupo es >1) — respeta el cupo del destino.
      const ocupadosDestino = todosLosTurnos.filter(t => t.dia === filtroDia && t.turno === destino.turno && t.sector === destino.sector).length
      if (ocupadosDestino >= cupoSlot(destino.sector, destino.turno)) {
        alert(`⛔ No hay cupo disponible en ${destino.sector} / ${TURNOS_INFO.find(t => t.key === destino.turno)?.label || destino.turno}.`)
        return
      }
      const avsMov = []
      const evalMv = ex => buscarCruceOtroLugar(origenItem.legajo, filtroDia, destino.turno, lugarDeSectorGlobal(destino.sector), MES, ANIO, origenItem.id, { excepcionMismoDestino: excepcionDescansoDe(origenItem.legajo) || !!(ex && ex.descanso), excepcionCadena: !!(ex && ex.cadena), avisos: avsMov })
      const { cruce, ex: exMv } = await resolverForzados(await evalMv(null), nombreCompleto(origenItem.legajo), 'Mover', evalMv, true)
      const estrictoMov = reglasDefinitivasVigentes(MES, ANIO)
      const dispAviso = estrictoMov ? null : chequearDisponibilidadTurno(origenItem.legajo, destino.turno)
      if (estrictoMov && origenItem.turno !== destino.turno) {
        const bM = await disponibilidadObligatoria(origenItem.legajo, filtroDia, destino.turno, MES, ANIO)
        if (bM) { alert(textoBloqueoDisponibilidad(nombreCompleto(origenItem.legajo), bM, 'movió')); return }
      }
      if (cruce) {
        alert(`⛔ CRUCE DE HORARIO — no se movió\n\n${nombreCompleto(origenItem.legajo)} ${textoCruce(cruce)}.`)
        return
      }
      if (dispAviso) {
        const nombre = nombreCompleto(origenItem.legajo)
        const partes = []
        if (cruce) partes.push(`${textoCruce(cruce)}.`)
        if (dispAviso) partes.push(dispAviso + '.')
        const ok = confirm(`⚠ ATENCIÓN\n\n${nombre}: ${partes.join(' ')}\n\n¿Mover igual?`)
        if (!ok) return
      }
      const { error } = exMv && exMv.cadena
        ? await guardarTurnoConExcepcion('update', origenItem.id, { legajo: origenItem.legajo, mes: MES, anio: ANIO, dia: filtroDia, turno: destino.turno, sector: destino.sector })
        : await supabase.from('turnos').update({ sector: destino.sector, turno: destino.turno }).eq('id', origenItem.id)
      if (error) { alert('❌ Error al mover: ' + describirErrorTurnos(error)); return }
      if (avsMov.length) { await cargarTodo(); alert(avsMov.map(a => a.texto).join('\n\n')); return }
    }
    await cargarTodo()
  }

  async function handleGuardarPersonal(datos) {
    setGuardandoPersonal(true)
    if (datos.id) {
      const efOriginal = efectivos.find(e => e.id === datos.id); const legajoViejo = efOriginal?.legajo
      // Cambiar el legajo de un efectivo YA NO reescribe guardias, disponibilidades ni registros históricos (de ningún destino ni mes).
      // Si el legajo realmente cambia (más allá de espacios o mayúsculas) y la persona ya tiene registros, no se cambia nada:
      // un cambio masivo en el historial podría alterar designaciones anteriores y las de otros destinos.
      if (legajoViejo && normLegajo(legajoViejo) !== normLegajo(datos.legajo)) {
        const tablasHist = ['turnos', 'disponibilidad', 'asistencia', 'planilla_manual', 'firmas']
        const lecturas = await Promise.all(tablasHist.map(tb => supabase.from(tb).select('*').eq('legajo', legajoViejo).limit(1)))
        const errLeg = lecturas.find(r => r.error)
        if (errLeg) { setMsgPersonal('Error: no se pudo verificar si el efectivo tiene registros (' + errLeg.error.message + '). No se cambió nada.'); setGuardandoPersonal(false); return }
        const conRegistros = tablasHist.filter((tb, i) => (lecturas[i].data || []).length > 0)
        if (conRegistros.length) {
          setMsgPersonal(`No se cambió el legajo: ${efOriginal?.nombre || legajoViejo} ya tiene registros (${conRegistros.join(', ')}) y cambiarlo modificaría guardias, disponibilidades y registros históricos. No se modificó nada.`)
          setGuardandoPersonal(false); return
        }
      }
      const { error: errUpEf } = await supabase.from('efectivos').update({ legajo: datos.legajo, nombre: datos.nombre, tipo: datos.tipo, sexo: datos.sexo || null, email: datos.email || '', sector: datos.sector || 'Sin asignar', telefono: datos.telefono || '', notas: datos.notas || null, dni: datos.dni || null, jerarquia: datos.jerarquia || null, lugar: APP_LUGAR, password: datos.password || null }).eq('id', datos.id)
      if (errUpEf) { setMsgPersonal('Error: ' + errUpEf.message + '. No se guardó.'); setGuardandoPersonal(false); return }
      setMsgPersonal('Efectivo actualizado.')
    } else {
      const { error } = await supabase.from('efectivos').insert([{ legajo: datos.legajo, nombre: datos.nombre, tipo: datos.tipo, sexo: datos.sexo || null, email: datos.email || '', sector: 'Sin asignar', es_admin: false, telefono: datos.telefono || '', lugar: APP_LUGAR }])
      if (error) { setMsgPersonal('Error: ' + (error.message.includes('duplicate') ? 'ese legajo ya existe.' : error.message)); setGuardandoPersonal(false); return }
      setMsgPersonal('Efectivo dado de alta. Clave inicial: ' + datos.legajo)
    }
    setGuardandoPersonal(false); await cargarTodo()
  }
  async function handleEliminarPersonal(ef) { await supabase.from('efectivos').delete().eq('id', ef.id); setModalPersonal(null); await cargarTodo() }

  async function cargarPlanillaEf(ef) {
    setCargandoPlanilla(true)
    const [{ data: manual }, { data: firmasData }, { data: asist }] = await Promise.all([
      supabase.from('planilla_manual').select('*').eq('legajo', ef.legajo).eq('mes', MES).eq('anio', ANIO).eq('lugar', lugarDetectado),
      supabase.from('firmas').select('*').eq('legajo', ef.legajo).eq('mes', MES).eq('anio', ANIO),
      supabase.from('asistencia').select('*').eq('legajo', ef.legajo).eq('mes', MES).eq('anio', ANIO).eq('lugar', lugarDetectado)
    ])
    const manualMap = {}
    ;(manual || []).forEach(m => { manualMap[`${m.dia}-${m.horario}`] = m })
    setPlanillaManual(manualMap)
    let firmaObj = firmasData && firmasData[0] ? firmasData[0] : null
    if (!firmaObj?.firma_url && ef.firma_url) {
      const { data: newFirma } = await supabase.from('firmas').insert([{ legajo: ef.legajo, mes: MES, anio: ANIO, firma_url: ef.firma_url }]).select().single()
      firmaObj = newFirma || { firma_url: ef.firma_url }
    }
    setFirmas(prev => ({ ...prev, [ef.legajo]: firmaObj }))
    setPlanillaEf({ ...ef, asistencia: asist || [] })
    setCargandoPlanilla(false)
  }

  useEffect(() => {
    if (planillaEf) {
      const turnosEf = (turnos[planillaEf.legajo] || []).filter(t => SECTORES_APP.includes(t.sector)).sort((a,b) => a.dia - b.dia)
      const asist = planillaEf.asistencia || []
      const asistMap = {}
      asist.filter(a => turnosEf.some(t => t.dia === a.dia && t.turno === a.turno))
           .forEach(a => { asistMap[`${a.dia}-${a.turno}`] = a })
      const filas = Array.from({ length: DIAS_MES }, (_, i) => i + 1).map(dia => {
        const entradas = []
        TURNOS_INFO.forEach(ti => {
          const tEf = turnosEf.find(t => t.dia === dia && t.turno === ti.key)
          const pres = asistMap[`${dia}-${ti.key}`]
          const manualEntry = Object.values(planillaManual).find(m => parseInt(m.dia) === dia && m.horario === ti.horario)
          if (pres) entradas.push({ horario: ti.horario, horas: manualEntry ? parseInt(manualEntry.horas) : HORAS_TURNO, confirmado: true, manual: false, sector: tEf?.sector })
          else if (tEf) entradas.push({ horario: ti.horario, horas: HORAS_TURNO, confirmado: false, manual: false, sector: tEf?.sector })
        })
        Object.values(planillaManual).forEach(m => {
          if (parseInt(m.dia) === dia) {
            const yaExiste = entradas.find(e => e.horario === m.horario)
            if (!yaExiste) entradas.push({ horario: m.horario, horas: parseInt(m.horas) || 0, confirmado: false, manual: true, id: m.id })
            else { const entry = entradas.find(e => e.horario === m.horario); if (entry && !entry.confirmado && parseInt(m.horas) > 0) { entry.horas = parseInt(m.horas); entry.manual = true } }
          }
        })
        entradas.sort((a,b) => a.horario.localeCompare(b.horario))
        return { dia, entradas }
      })
      setFilasCache(filas)
    }
  }, [planillaEf, planillaManual, turnos])

  async function guardarHoraManual(legajo, dia, horario, horas, sector) {
    const key = `${dia}-${horario}`; const existe = planillaManual[key]
    if (horas === '' || horas === 0) {
      if (existe) { await supabase.from('planilla_manual').delete().eq('id', existe.id); const nuevo = { ...planillaManual }; delete nuevo[key]; setPlanillaManual(nuevo) }
      return
    }
    if (existe) await supabase.from('planilla_manual').update({ horas: parseInt(horas), sector }).eq('id', existe.id)
    else await supabase.from('planilla_manual').insert([{ legajo, mes: MES, anio: ANIO, dia: parseInt(dia), horario, horas: parseInt(horas), sector: sector || '', lugar: lugarDetectado }])
    const { data: fresh } = await supabase.from('planilla_manual').select('*').eq('legajo', legajo).eq('mes', MES).eq('anio', ANIO).eq('lugar', lugarDetectado)
    const newMap = {}; ;(fresh || []).forEach(m => { newMap[`${m.dia}-${m.horario}`] = m }); setPlanillaManual(newMap)
  }

  async function subirFirmaAdmin(id, legajo, base64) {
    await supabase.from('efectivos').update({ firma_url: base64 }).eq('id', id)
    const existeFirma = firmas[legajo]
    if (existeFirma) await supabase.from('firmas').update({ firma_url: base64 }).eq('id', existeFirma.id)
    else await supabase.from('firmas').insert([{ legajo, mes: MES, anio: ANIO, firma_url: base64 }])
    setFirmas(prev => ({ ...prev, [legajo]: { ...prev[legajo], firma_url: base64 } }))
    setEfectivos(prev => prev.map(e => e.id === id ? { ...e, firma_url: base64 } : e))
  }

  async function eliminarFirmaAdmin(id, legajo) {
    await supabase.from('efectivos').update({ firma_url: null }).eq('id', id)
    const existeFirma = firmas[legajo]
    if (existeFirma) await supabase.from('firmas').update({ firma_url: null }).eq('id', existeFirma.id)
    setFirmas(prev => ({ ...prev, [legajo]: { ...prev[legajo], firma_url: null } }))
    setEfectivos(prev => prev.map(e => e.id === id ? { ...e, firma_url: null } : e))
  }

  async function fixPrintAreaXlsxClient(buffer) {
    const JSZip = (await import('jszip')).default
    const zip = await JSZip.loadAsync(buffer)
    const workbookFile = zip.file('xl/workbook.xml')
    if (!workbookFile) throw new Error('estructura xlsx inválida')
    let wbXml = await workbookFile.async('string')
    const sheetMatch = wbXml.match(/<sheet[^>]+name="([^"]+)"/)
    const sheetName = sheetMatch ? sheetMatch[1] : 'PLANILLA INDIVIDUAL'
    const printAreaDef = '<definedName name="Print_Area" localSheetId="0">' + "'" + sheetName + "'!$A$1:$G$39</definedName>"
    if (wbXml.includes('<definedNames>')) {
      if (!wbXml.includes('Print_Area')) wbXml = wbXml.replace('<definedNames>', '<definedNames>' + printAreaDef)
    } else {
      wbXml = wbXml.replace('</workbook>', '<definedNames>' + printAreaDef + '</definedNames></workbook>')
    }
    zip.file('xl/workbook.xml', wbXml)
    const sheetFile = zip.file('xl/worksheets/sheet1.xml')
    if (sheetFile) {
      let sheetXml = await sheetFile.async('string')
      while (sheetXml.includes('<rowBreaks')) {
        const start = sheetXml.indexOf('<rowBreaks')
        const end = sheetXml.indexOf('>', start)
        if (sheetXml[end - 1] === '/') sheetXml = sheetXml.slice(0, start) + sheetXml.slice(end + 1)
        else {
          const closeTag = sheetXml.indexOf('</rowBreaks>', end)
          if (closeTag === -1) break
          sheetXml = sheetXml.slice(0, start) + sheetXml.slice(closeTag + 12)
        }
      }
      const pageSetup = '<pageSetup paperSize="9" orientation="portrait" fitToHeight="1" fitToWidth="1"/>'
      if (sheetXml.includes('<pageSetup')) {
        const ps = sheetXml.indexOf('<pageSetup')
        const pe = sheetXml.indexOf('/>', ps) + 2
        sheetXml = sheetXml.slice(0, ps) + pageSetup + sheetXml.slice(pe)
      } else {
        sheetXml = sheetXml.replace('</worksheet>', pageSetup + '</worksheet>')
      }
      zip.file('xl/worksheets/sheet1.xml', sheetXml)
    }
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
  }

  async function fixPrintAreaOdsClient(buffer) {
    const JSZip = (await import('jszip')).default
    const zip = await JSZip.loadAsync(buffer)
    const contentFile = zip.file('content.xml')
    if (!contentFile) throw new Error('estructura ods inválida')
    let contentXml = await contentFile.async('string')
    if (!contentXml.includes('table:print-ranges')) {
      contentXml = contentXml.replace(/(<table:table\b)([^>]*)(>)/, function (match, p1, p2, p3) {
        const sheetMatch = p2.match(/table:name="([^"]+)"/)
        const sheetName = sheetMatch ? sheetMatch[1] : 'PLANILLA INDIVIDUAL'
        return p1 + p2 + ' table:print-ranges="' + sheetName + '.$A$1:$G$39"' + p3
      })
      zip.file('content.xml', contentXml)
    }
    return zip.generateAsync({ type: 'blob', compression: 'DEFLATE' })
  }

  async function subirPlanillaAdmin(id, legajo, file) {
    if (!file) return
    const nombreLower = file.name.toLowerCase()
    const esXlsx = nombreLower.endsWith('.xlsx')
    const esOds = nombreLower.endsWith('.ods')
    if (!esXlsx && !esOds) { alert('Solo se aceptan archivos .xlsx o .ods'); return }
    const ext = esXlsx ? 'xlsx' : 'ods'

    try {
      const buffer = await file.arrayBuffer()
      let finalBlob
      try {
        finalBlob = esXlsx ? await fixPrintAreaXlsxClient(buffer) : await fixPrintAreaOdsClient(buffer)
      } catch (e) {
        finalBlob = file
      }

      const urlRes = await fetch('/api/crear-url-planilla', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legajo, ext, lugar: APP_LUGAR })
      })
      const urlData = await urlRes.json()
      if (!urlRes.ok || !urlData.ok) { alert('Error al preparar la subida: ' + (urlData.error || 'desconocido')); return }

      const { error: uploadError } = await supabase.storage
        .from('planillas')
        .uploadToSignedUrl(urlData.path, urlData.token, finalBlob, {
          contentType: esXlsx
            ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
            : 'application/vnd.oasis.opendocument.spreadsheet'
        })
      if (uploadError) { alert('Error al subir: ' + uploadError.message); return }

      const { data: pub } = supabase.storage.from('planillas').getPublicUrl(urlData.path)
      const publicUrl = pub.publicUrl

      const { error: updateError } = await supabase.from('efectivos').update({ planilla_url: publicUrl }).eq('id', id)
      if (updateError) { alert('Error actualizando: ' + updateError.message); return }

      setEfectivos(prev => prev.map(e => e.id === id ? { ...e, planilla_url: publicUrl } : e))
      setPlanillaEf(prev => (prev && prev.id === id) ? { ...prev, planilla_url: publicUrl } : prev)
      alert('✅ Planilla subida correctamente')
    } catch (err) {
      alert('Error al subir: ' + err.message)
    }
  }

  async function eliminarPlanillaAdmin(id, legajo) {
    const actual = efectivos.find(e => e.id === id)
    const extActual = actual?.planilla_url?.toLowerCase().endsWith('.ods') ? 'ods' : 'xlsx'
    await supabase.storage.from('planillas').remove([`${legajo}-${APP_LUGAR}.${extActual}`])
    await supabase.from('efectivos').update({ planilla_url: null }).eq('id', id)
    setEfectivos(prev => prev.map(e => e.id === id ? { ...e, planilla_url: null } : e))
    setPlanillaEf(prev => (prev && prev.id === id) ? { ...prev, planilla_url: null } : prev)
  }

  async function handleLoginAdmin(e) {
    e.preventDefault()
    setLoginAdmin(prev => ({ ...prev, error: '', loading: true }))
    try {
      // Paso 6 (seguridad): antes esta función traía la fila del
      // administrador directo de Supabase (con la clave anon, visible en
      // el navegador) y comparaba acá mismo, en el navegador, contra
      // 'admin2025' escrito tal cual en el código fuente — cualquiera que
      // abriera las herramientas de desarrollador, o leyera este archivo,
      // la veía. Ahora se manda legajo+contraseña a /api/auth-login (el
      // mismo endpoint que ya usa pages/index.js) y es el servidor el que
      // busca al administrador y compara la contraseña contra el hash
      // guardado en ADMIN_PASSWORD_HASH — la contraseña real nunca viaja
      // al código fuente ni a lo que ve quien inspecciona el navegador.
      const resp = await fetch('/api/auth-login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ legajo: loginAdmin.legajo.trim(), password: loginAdmin.pass }),
      })
      const body = await resp.json().catch(() => ({}))
      if (!resp.ok) {
        setLoginAdmin(prev => ({ ...prev, error: body.error || 'Error de conexión.', loading: false }))
        return
      }
      const data = body.usuario
      localStorage.setItem('polad_user', JSON.stringify(data))
      // Paso 6b: este token es lo que ahora exige /api/admin-db (y
      // /api/admin-storage-remove) en cada pedido para aceptar leer o
      // escribir en la base — sin esto, ningún llamado de los que hace
      // esta pantalla funcionaría. Vence solo a las 12hs (ver
      // pages/api/auth-login.js); si venció, lib/supabaseAdminProxy.js lo
      // detecta solo y manda de vuelta al login.
      if (body.sessionToken) localStorage.setItem('polad_session', body.sessionToken)
      adminLoggedIn.current = true
      setLoginAdmin(false)
      // (Antes había acá un segundo fetch a /api/auth-login "best effort",
      // pensado para dejar activada una sesión de cookie que usaría
      // /api/admin-disponibilidad-override — pero ese archivo y
      // lib/authServer.js, que esa sesión necesitaría, nunca llegaron a
      // subirse al repo real. Se saca el fetch duplicado: ya se llamó una
      // vez arriba para validar la contraseña, y un segundo llamado
      // idéntico no sumaba nada. "Disponibilidad fuera de término" queda
      // pendiente como una funcionalidad aparte, no resuelta todavía.)
      const lugar = _detectLugar()
      const now = new Date()
      supabase.from('configuracion').select('*').eq('lugar', lugar).maybeSingle().then(({ data: cfg }) => {
        if (cfg) {
          const v2 = { dia: cfg.dia?.toString()||'', horaInicio: cfg.hora_inicio||'08:00', horaFin: cfg.hora_fin||'20:00', mesVentana: cfg.mes||now.getMonth()+1, anioVentana: cfg.anio||now.getFullYear(), mesApertura: cfg.mes_apertura||now.getMonth()+1, anioApertura: cfg.anio_apertura||now.getFullYear() }
          setVentanas(v2)
          localStorage.setItem(`polad_ventanas_${lugar}`, JSON.stringify(v2))
        }
      })
      setTimeout(() => cargarTodo(lugar), 0)
    } catch (err) {
      setLoginAdmin(prev => ({ ...prev, error: 'Error de conexión.', loading: false }))
    }
  }

  // ── Disponibilidad fuera de término: carga/edición manual de la
  // disponibilidad de UN efectivo, hecha por un administrador, SIN reabrir
  // la ventana de inscripción general (eso seguiría afectando a todos los
  // demás efectivos — ver pedido original). Usa
  // /api/admin-disponibilidad-override, que ya respeta todo lo que
  // respetaba cuando se probó: se agrega a la lista de asignación rápida,
  // nunca toca la tabla de turnos (las guardias ya asignadas que queden en
  // contradicción se avisan, no se borran), y deja auditoría. Requiere la
  // sesión de servidor que handleLoginAdmin intenta establecer al
  // loguearse — si todavía no está disponible en este entorno, se avisa
  // con un mensaje claro en vez de fallar en silencio o romper algo.
  async function abrirDispAdmin(e) {
    setDispAdminResultado(null)
    setDispAdminMotivo('')
    setDispAdminPaso('editar')
    setModalDispAdmin({ legajo: e.legajo, nombre: e.nombre })
    setDispAdminCargando(true)
    try {
      const resp = await fetch(`/api/admin-disponibilidad-override?legajo=${encodeURIComponent(e.legajo)}&lugar=${lugarDetectado}&mes=${MES}&anio=${ANIO}`, { headers: { Authorization: 'Bearer ' + (localStorage.getItem('polad_session') || '') } })
      const body = await resp.json().catch(() => ({}))
      if (!resp.ok) {
        if (resp.status === 401) {
          setDispAdminResultado({ ok: false, error: 'Tu sesión de administrador venció. Salí y volvé a entrar. No se modificó nada.' })
        } else {
          setDispAdminResultado({ ok: false, error: body.error || 'No se pudo cargar.' })
        }
        setDispAdminCargando(false)
        return
      }
      setDispAdminDiasOriginal(body.dias_actuales || {})
      setDispAdminDias(body.dias_actuales || {})
      setDispAdminTurnosAsignados(body.turnos_asignados || [])
    } catch (err) {
      setDispAdminResultado({ ok: false, error: 'Error de conexión.' })
    }
    setDispAdminCargando(false)
  }

  function toggleDispAdminDia(dia, key) {
    setDispAdminDias(prev => {
      const actual = prev[dia] || ''
      const keys = actual.split('').filter(Boolean)
      const idx = keys.indexOf(key)
      const nuevasKeys = idx >= 0 ? keys.filter(k => k !== key) : [...keys, key].sort((a, b) => TURNOS_LUGAR.indexOf(a) - TURNOS_LUGAR.indexOf(b))
      const nuevo = nuevasKeys.join('')
      const next = { ...prev }
      if (!nuevo) delete next[dia]; else next[dia] = nuevo
      return next
    })
  }

  // Advertencias calculadas en pantalla (antes de guardar), comparando lo
  // que se está por guardar contra las guardias YA asignadas. El servidor
  // vuelve a calcularlas igual al guardar — esto es solo para que el
  // encargado las vea antes de confirmar.
  function advertenciasDispAdminPreview() {
    return dispAdminTurnosAsignados.filter(t => {
      const disp = dispAdminDias[t.dia] || ''
      return !disp.includes(t.turno)
    })
  }

  async function confirmarDispAdmin() {
    if (!modalDispAdmin) return
    setDispAdminGuardando(true)
    setDispAdminResultado(null)
    try {
      const resp = await fetch('/api/admin-disponibilidad-override', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (localStorage.getItem('polad_session') || '') },
        body: JSON.stringify({
          legajo: modalDispAdmin.legajo, lugar: lugarDetectado, mes: MES, anio: ANIO,
          dias: dispAdminDias, motivo: dispAdminMotivo || null, confirmar: true,
          // Lo que este formulario tenía al abrirse — si ya no coincide con
          // lo guardado en este momento (otro admin lo cambió mientras
          // tanto), el servidor rechaza el guardado en vez de pisarlo.
          dias_antes_esperado: dispAdminDiasOriginal,
        }),
      })
      const body = await resp.json().catch(() => ({}))
      if (resp.status === 409 && body.conflicto) {
        setDispAdminDiasOriginal(body.dias_actuales || {})
        setDispAdminResultado({ ok: false, error: body.error, conflicto: true })
        setDispAdminPaso('editar')
      } else if (resp.status === 401) {
        setDispAdminResultado({ ok: false, error: 'Tu sesión de administrador venció. Salí y volvé a entrar. No se modificó nada.' })
      } else if (!resp.ok) {
        setDispAdminResultado({ ok: false, error: body.error || 'No se pudo guardar.' })
      } else {
        setDispAdminResultado({ ok: true, ...body })
        // Refleja el cambio en la vista de Disponibilidad sin esperar a
        // recargar todo.
        setDisponibilidad(prev => ({
          ...prev,
          [normLegajo(modalDispAdmin.legajo)]: Object.fromEntries(Object.entries(dispAdminDias).map(([dia, turno]) => [dia, { turno }]))
        }))
      }
    } catch (err) {
      setDispAdminResultado({ ok: false, error: 'Error de conexión. No se guardó — revisá e intentá de nuevo.' })
    }
    setDispAdminGuardando(false)
  }

  const IMAGEN_FONDO = APP_LUGAR === 'UPA' ? '/upa2.webp' : APP_LUGAR === 'MODULAR' ? '/modular.jpeg' : '/higa foto.webp'

  if (loginAdmin !== false) return (
    <div style={{ minHeight:'100vh', display:'flex', alignItems:'center', justifyContent:'center', padding:20, position:'relative', overflow:'hidden' }}>
      <div style={{ position:'fixed', top:0, left:0, right:0, bottom:0, backgroundImage:`url('${IMAGEN_FONDO}')`, backgroundSize:'cover', backgroundPosition:'center', filter:'grayscale(100%) brightness(0.3) contrast(1.1)', zIndex:0 }} />
      <div style={{ position:'fixed', top:0, left:0, right:0, bottom:0, background:'rgba(0,0,0,0.45)', zIndex:1 }} />
      <div style={{ position:'relative', zIndex:2, width:'100%', maxWidth:360 }}>
        <h1 style={{ fontFamily:"'Cinzel', serif", fontSize:22, fontWeight:700, color:'#e8eaf0', marginBottom:4, textAlign:'center', letterSpacing:'0.06em' }}>
          POLAD · {APP_LUGAR}
        </h1>
        <p style={{ fontSize:11, color:'#c8a84b', textAlign:'center', letterSpacing:'0.12em', marginBottom:28, textTransform:'uppercase' }}>
          Panel Administrador
        </p>
        <div style={{ background:'rgba(10,10,10,0.75)', border:'0.5px solid rgba(200,168,75,0.2)', borderRadius:12, padding:'28px 24px', backdropFilter:'blur(6px)' }}>
          {loginAdmin === null ? (
            <p style={{ color:'#8b90a0', textAlign:'center', fontSize:13 }}>Verificando...</p>
          ) : (
            <form onSubmit={handleLoginAdmin}>
              <div style={{ marginBottom:14 }}>
                <label style={{ display:'block', fontSize:12, color:'#8b90a0', marginBottom:5 }}>Legajo</label>
                <input type="text" placeholder="Número de legajo" value={loginAdmin.legajo} onChange={e => setLoginAdmin(prev => ({ ...prev, legajo: e.target.value }))} required autoFocus
                  style={{ width:'100%', padding:'10px 12px', border:'0.5px solid rgba(200,168,75,0.2)', borderRadius:8, fontSize:14, background:'rgba(26,26,26,0.9)', color:'#e8eaf0', boxSizing:'border-box', outline:'none' }} />
              </div>
              <div style={{ marginBottom:20 }}>
                <label style={{ display:'block', fontSize:12, color:'#8b90a0', marginBottom:5 }}>Contraseña</label>
                <input type="password" placeholder="••••••••" value={loginAdmin.pass} onChange={e => setLoginAdmin(prev => ({ ...prev, pass: e.target.value }))} required
                  style={{ width:'100%', padding:'10px 12px', border:'0.5px solid rgba(200,168,75,0.2)', borderRadius:8, fontSize:14, background:'rgba(26,26,26,0.9)', color:'#e8eaf0', boxSizing:'border-box', outline:'none' }} />
              </div>
              {loginAdmin.error && (
                <div style={{ padding:'10px 14px', borderRadius:8, fontSize:13, marginBottom:14, background:'#2b0d0d', color:'#f87171' }}>
                  {loginAdmin.error}
                </div>
              )}
              <button type="submit" disabled={loginAdmin.loading}
                style={{ fontFamily:"'Cinzel', serif", width:'100%', padding:'11px 16px', borderRadius:8, border:'1px solid rgba(200,168,75,0.4)', background:loginAdmin.loading?'rgba(26,26,26,0.85)':'rgba(200,168,75,0.15)', color:'#c8a84b', fontSize:13, fontWeight:600, letterSpacing:'0.1em', cursor:loginAdmin.loading?'not-allowed':'pointer' }}>
                {loginAdmin.loading ? 'Ingresando...' : 'INGRESAR'}
              </button>
            </form>
          )}
        </div>
        <p style={{ fontFamily:"'Cinzel', serif", textAlign:'center', fontSize:9, color:'#444', marginTop:20, letterSpacing:'0.1em' }}>
          SISTEMA DE GESTIÓN DE TURNOS POLAD
        </p>
      </div>
    </div>
  )

  if (!mounted || loading) return <div className="loading">Cargando...</div>

  const todosLosTurnos = Object.values(turnos).flat()
  const hayTurnos = todosLosTurnos.length > 0
  const cargaron = efectivos.filter(e => disponibilidad[normLegajo(e.legajo)] && Object.keys(disponibilidad[normLegajo(e.legajo)]).length > 0).length
  // Dentro de los que YA cargaron disponibilidad, cuántos son femeninos y
  // cuántos masculinos (para el resumen de arriba).
  const cargaronFemenino = efectivos.filter(e => e.sexo === 'femenino' && disponibilidad[normLegajo(e.legajo)] && Object.keys(disponibilidad[normLegajo(e.legajo)]).length > 0).length
  const cargaronMasculino = efectivos.filter(e => e.sexo === 'masculino' && disponibilidad[normLegajo(e.legajo)] && Object.keys(disponibilidad[normLegajo(e.legajo)]).length > 0).length
  const pctDisp = n => cargaron ? `${Math.round(n / cargaron * 100)}%` : '—'
  const pctDispNum = n => cargaron ? Math.round(n / cargaron * 100) : 0
  // Mismo desglose, por tipo de personal (no hay "sin informar": el tipo
  // lo carga siempre el administrador al dar de alta al efectivo).
  const cargaronUniformado = efectivos.filter(e => e.tipo === 'Uniformado' && disponibilidad[normLegajo(e.legajo)] && Object.keys(disponibilidad[normLegajo(e.legajo)]).length > 0).length
  const cargaronServGeneral = efectivos.filter(e => e.tipo === 'Serv. General' && disponibilidad[normLegajo(e.legajo)] && Object.keys(disponibilidad[normLegajo(e.legajo)]).length > 0).length
  const cargaronDestacamento = efectivos.filter(e => e.tipo === 'Destacamento' && disponibilidad[normLegajo(e.legajo)] && Object.keys(disponibilidad[normLegajo(e.legajo)]).length > 0).length

  // Mismos totales de horas/sexo que ya tiene la planilla para imprimir
  // (pages/api/generar-planilla.js), pero a la vista acá arriba.
  const horasAsignadas = todosLosTurnos.length * HORAS_TURNO
  const masculinosAsignados = todosLosTurnos.filter(t => efectivos.find(e => e.legajo === t.legajo)?.sexo === 'masculino').length
  const femeninosAsignados = todosLosTurnos.filter(t => efectivos.find(e => e.legajo === t.legajo)?.sexo === 'femenino').length
  const uniformadosAsignados = todosLosTurnos.filter(t => efectivos.find(e => e.legajo === t.legajo)?.tipo === 'Uniformado').length
  const servGeneralAsignados = todosLosTurnos.filter(t => efectivos.find(e => e.legajo === t.legajo)?.tipo === 'Serv. General').length
  const destacamentoAsignados = todosLosTurnos.filter(t => efectivos.find(e => e.legajo === t.legajo)?.tipo === 'Destacamento').length
  const noUniformadosAsignados = servGeneralAsignados + destacamentoAsignados
  const pctSexo = n => todosLosTurnos.length ? `${Math.round(n / todosLosTurnos.length * 100)}%` : '—'
  const pctSexoNum = n => todosLosTurnos.length ? Math.round(n / todosLosTurnos.length * 100) : 0

  // Cuántas guardias hacen falta cubrir este mes en TOTAL (la suma de los
  // cupos reales de cada sector/turno, multiplicada por los días del
  // mes), cuántas ya están cubiertas y cuántas faltan — en guardias y en
  // horas. Usa cupoSlot (definido arriba de todo el archivo), el mismo
  // cupo real por sector/turno que ya usan pages/api/generar-planilla.js
  // y ahora también la asignación real.
  const slotsPorDia = SECTORES_APP.reduce((acc, sector) => acc + TURNOS_LUGAR.reduce((acc2, turno) => acc2 + cupoSlot(sector, turno), 0), 0)
  const guardiasNecesarias = slotsPorDia * DIAS_MES
  const guardiasSinCubrir = Math.max(0, guardiasNecesarias - todosLosTurnos.length)
  const horasNecesarias = guardiasNecesarias * HORAS_TURNO
  const horasSinCubrir = Math.max(0, horasNecesarias - horasAsignadas)
  const nombreCompleto = leg => { const e = efectivos.find(x => normLegajo(x.legajo) === normLegajo(leg)); return e ? e.nombre : leg }
  const nombreCorto = leg => nombreCompleto(leg).split(',')[0]
  // Marcas en cada nombre de las tarjetas: círculo rosa ♀ / azul ♂ y etiqueta UNIF / S/U (no uniformado)
  const marcaSexo = leg => {
    const e = efectivos.find(x => x.legajo === leg)
    const sx = String(e?.sexo || '').trim().toLowerCase()
    if (sx !== 'femenino' && sx !== 'masculino') return null
    const f = sx === 'femenino'
    return <span title={f ? 'Femenino' : 'Masculino'} style={{ display:'inline-flex',alignItems:'center',justifyContent:'center',width:16,height:16,borderRadius:'50%',fontSize:11,fontWeight:700,color:'#10131c',background:f ? '#E8829E' : '#5B9BD5',flexShrink:0 }}>{f ? '♀' : '♂'}</span>
  }
  const marcaTipo = leg => {
    const e = efectivos.find(x => x.legajo === leg)
    if (!e || !e.tipo) return null
    const unif = e.tipo === 'Uniformado'
    return <span title={e.tipo} style={{ fontSize:9,fontWeight:700,padding:'1px 5px',borderRadius:4,flexShrink:0,
      background: unif ? 'rgba(245,197,24,0.18)' : 'rgba(232,147,90,0.15)', color: unif ? '#F5C518' : '#E8935A',
      border: '1px solid ' + (unif ? 'rgba(245,197,24,0.45)' : 'rgba(232,147,90,0.4)') }}>{unif ? 'UNIF' : 'S/U'}</span>
  }

  return (
    <div>
      {firmaEditando && (
        <FirmaEditorModal
          file={firmaEditando.file}
          onCancel={() => setFirmaEditando(null)}
          onConfirm={async (base64) => {
            await subirFirmaAdmin(firmaEditando.id, firmaEditando.legajo, base64)
            setFirmaEditando(null)
          }}
        />
      )}
      {modalTurno && <ModalTurno turno={modalTurno} efectivos={efectivos} horasAsig={horasAsig} onClose={() => setModalTurno(null)} onGuardar={handleGuardarEdicion} onEliminar={handleEliminarTurno} onAgregar={handleAgregarTurno} diasMes={DIAS_MES} mes={MES} anio={ANIO} turnosDelDia={todosLosTurnos.filter(t => t.dia === (modalTurno.dia || filtroDia))} />}

      {modalAsignar && (
        <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.6)',zIndex:50,display:'flex',alignItems:'center',justifyContent:'center',padding:20 }}>
          <div style={{ background:'#13151f',borderRadius:12,border:`0.5px solid ${COLOR_APP}44`,width:'100%',maxWidth:440,overflow:'hidden' }}>
            <div style={{ padding:'14px 16px',borderBottom:`0.5px solid ${COLOR_APP}33`,display:'flex',justifyContent:'space-between',alignItems:'center',background:BG_APP }}>
              <h3 style={{ fontSize:14,fontWeight:500,color:COLOR_APP }}>⚡ Asignar guardias — {APP_LUGAR}</h3>
              <button className="btn btn-sm" onClick={() => setModalAsignar(null)}>Cerrar</button>
            </div>
            <div style={{ padding:16 }}>
              <div style={{ marginBottom:14 }}>
                <label style={{ fontSize:12,color:'var(--text-muted)',marginBottom:6,display:'block' }}>Efectivo</label>
                <select value={modalAsignar.legajo||''} onChange={e => setModalAsignar(prev => ({...prev,legajo:e.target.value}))} style={{ width:'100%',padding:'9px 11px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }}>
                  <option value="">— Seleccionar efectivo —</option>
                  {efDisponibles.map(e => <option key={e.legajo} value={e.legajo}>{e.nombre} (Leg. {e.legajo})</option>)}
                </select>
              </div>
              <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:12,marginBottom:14 }}>
                <div>
                  <label style={{ fontSize:12,color:'var(--text-muted)',marginBottom:6,display:'block' }}>{(Number(ANIO) > 2026 || (Number(ANIO) === 2026 && Number(MES) >= 12)) ? 'Total de guardias en el mes (incluye las que ya tiene)' : 'Cantidad de guardias'}</label>
                  <input type="number" min="1" max="31" value={modalAsignar.cantidad||''} onChange={e => setModalAsignar(prev => ({...prev,cantidad:parseInt(e.target.value)||''}))} placeholder="Ej: 9" style={{ width:'100%',padding:'9px 11px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:14,background:'#1e2130',color:'#e8eaf0',outline:'none',textAlign:'center' }} />
                </div>
                <div>
                  <label style={{ fontSize:12,color:'var(--text-muted)',marginBottom:6,display:'block' }}>Tipo de turno</label>
                  <select value={modalAsignar.tipoTurno||TURNOS_LUGAR[0]} onChange={e => setModalAsignar(prev => ({...prev,tipoTurno:e.target.value}))} style={{ width:'100%',padding:'9px 11px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:8,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }}>
                    {TURNOS_INFO.map(ti => <option key={ti.key} value={ti.key}>{ti.label}</option>)}
                    <option value="mixto">Mixto alternado</option>
                    <option value="doble">Todos los turnos del día</option>
                  </select>
                </div>
              </div>
            </div>
            <div style={{ padding:'12px 16px',borderTop:'0.5px solid rgba(255,255,255,0.06)',display:'flex',justifyContent:'flex-end',gap:8 }}>
              <button className="btn btn-sm" onClick={() => setModalAsignar(null)}>Cancelar</button>
              <button className="btn btn-sm" disabled={!modalAsignar.legajo || !modalAsignar.cantidad || asignando} style={{ background:'rgba(200,168,75,0.15)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.4)' }} onClick={() => asignarGuardiasAuto(modalAsignar.legajo, modalAsignar.cantidad, modalAsignar.tipoTurno || TURNOS_LUGAR[0])}>
                {asignando ? 'Asignando...' : `⚡ Asignar ${modalAsignar.cantidad||0} guardias`}
              </button>
            </div>
          </div>
        </div>
      )}

      {estadEf && <EstadisticaEfectivo ef={estadEf} onClose={() => setEstadEf(null)} />}
      {modalPersonal && <ModalPersonal datos={modalPersonal} onClose={() => { setModalPersonal(null); setMsgPersonal(null) }} onGuardar={handleGuardarPersonal} onEliminar={handleEliminarPersonal} guardando={guardandoPersonal} msg={msgPersonal} />}

      {/* Disponibilidad fuera de término (HIGA, UPA y MODULAR — ver botón
          en la vista "disponibilidad"). No reemplaza ni toca la ventana de
          inscripción general. */}
      {modalDispAdmin && (
        <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.6)',zIndex:50,display:'flex',alignItems:'center',justifyContent:'center',padding:20 }}>
          <div style={{ background:'#13151f',borderRadius:12,border:'0.5px solid rgba(200,168,75,0.4)',width:'100%',maxWidth:560,maxHeight:'90vh',overflow:'auto' }}>
            <div style={{ padding:'14px 16px',borderBottom:'0.5px solid rgba(200,168,75,0.3)',display:'flex',justifyContent:'space-between',alignItems:'center',background:'rgba(200,168,75,0.06)',position:'sticky',top:0,zIndex:1 }}>
              <h3 style={{ fontSize:14,fontWeight:500,color:'#c8a84b' }}>✎ Disponibilidad fuera de término — {modalDispAdmin.nombre}</h3>
              <button className="btn btn-sm" onClick={() => { setModalDispAdmin(null); setDispAdminResultado(null) }}>Cerrar</button>
            </div>
            <div style={{ padding:16 }}>
              <div style={{ fontSize:11, color:'var(--text-muted)', marginBottom:12 }}>
                Leg. {modalDispAdmin.legajo} · {APP_LUGAR} · {NOMBRE_MES}. Esto NO reabre la inscripción general: solo guarda la disponibilidad de esta persona para este período. No borra ni modifica guardias ya asignadas.
              </div>

              {dispAdminCargando ? (
                <div style={{ textAlign:'center', padding:20, color:'var(--text-muted)' }}>Cargando...</div>
              ) : dispAdminResultado?.ok ? (
                <div>
                  <div className="alert alert-ok" style={{ marginBottom:12 }}>
                    Disponibilidad guardada.
                    {dispAdminResultado.auditoria_id != null && ` Auditoría #${dispAdminResultado.auditoria_id}.`}
                  </div>
                  {(dispAdminResultado.advertencias || []).length > 0 && (
                    <div className="alert alert-warn" style={{ marginBottom:12 }}>
                      <div style={{ fontWeight:600, marginBottom:6 }}>⚠ Guardias ya asignadas que quedan en contradicción (NO se tocaron):</div>
                      {dispAdminResultado.advertencias.map((a, i) => <div key={i} style={{ fontSize:11, marginBottom:4 }}>{a.detalle}</div>)}
                    </div>
                  )}
                  <button className="btn" style={{ width:'100%', justifyContent:'center' }} onClick={() => { setModalDispAdmin(null); setDispAdminResultado(null) }}>Cerrar</button>
                </div>
              ) : (
                <>
                  {dispAdminResultado?.error && <div className="alert alert-err" style={{ marginBottom:12 }}>{dispAdminResultado.error}</div>}

                  {dispAdminPaso === 'editar' && (
                    <>
                      <div style={{ display:'flex', flexWrap:'wrap', gap:6, marginBottom:14 }}>
                        {Array.from({ length: DIAS_MES }, (_, i) => i + 1).map(dia => {
                          const esp = infoDiaEspecial(dia, MES, ANIO)
                          return (
                          <div key={dia} style={{ border: esp.marcar ? '0.5px solid #FFD700' : '0.5px solid rgba(255,255,255,0.1)', borderRadius:6, padding:'4px 6px', minWidth:46, textAlign:'center' }}>
                            <div style={{ fontSize:10, color: esp.marcar ? '#FFD700' : 'var(--text-muted)', fontWeight: esp.marcar ? 700 : 400, marginBottom:3 }}>{dia}</div>
                            <div style={{ display:'flex', gap:2, justifyContent:'center' }}>
                              {TURNOS_LUGAR.map(k => {
                                const activo = (dispAdminDias[dia] || '').includes(k)
                                return (
                                  <button key={k} type="button" onClick={() => toggleDispAdminDia(dia, k)}
                                    style={{ width:20, height:20, fontSize:9, fontWeight:700, borderRadius:4, cursor:'pointer',
                                      border: activo ? '1px solid #c8a84b' : '1px solid rgba(255,255,255,0.15)',
                                      background: activo ? 'rgba(200,168,75,0.3)' : 'rgba(255,255,255,0.04)',
                                      color: activo ? '#c8a84b' : 'var(--text-muted)' }}>
                                    {k.toUpperCase()}
                                  </button>
                                )
                              })}
                            </div>
                          </div>
                          )
                        })}
                      </div>

                      <div style={{ marginBottom:14 }}>
                        <label style={{ fontSize:12, color:'var(--text-muted)', display:'block', marginBottom:5 }}>Motivo (opcional, queda en la auditoría)</label>
                        <input type="text" value={dispAdminMotivo} onChange={e => setDispAdminMotivo(e.target.value)} placeholder="Ej: no llegó a cargar por licencia"
                          style={{ width:'100%', padding:'8px 10px', border:'0.5px solid rgba(255,255,255,0.12)', borderRadius:6, fontSize:13, background:'#1e2130', color:'#e8eaf0', outline:'none' }} />
                      </div>

                      <button className="btn" style={{ width:'100%', justifyContent:'center', background:'rgba(200,168,75,0.15)', color:'#c8a84b', border:'0.5px solid rgba(200,168,75,0.4)' }}
                        onClick={() => setDispAdminPaso('confirmar')}>
                        Ver cambios antes de confirmar →
                      </button>
                    </>
                  )}

                  {dispAdminPaso === 'confirmar' && (() => {
                    const diasAntes = Object.keys(dispAdminDiasOriginal).map(Number).sort((a,b)=>a-b)
                    const diasDespues = Object.keys(dispAdminDias).map(Number).sort((a,b)=>a-b)
                    const advertencias = advertenciasDispAdminPreview()
                    return (
                      <div>
                        <div style={{ display:'grid', gridTemplateColumns:'1fr 1fr', gap:12, marginBottom:14 }}>
                          <div>
                            <div style={{ fontSize:11, color:'var(--text-muted)', marginBottom:6 }}>Antes ({diasAntes.length} días)</div>
                            <div style={{ fontSize:12 }}>{diasAntes.length ? diasAntes.map(d => `${d}(${dispAdminDiasOriginal[d]})`).join(', ') : '— sin disponibilidad cargada —'}</div>
                          </div>
                          <div>
                            <div style={{ fontSize:11, color:'#c8a84b', marginBottom:6 }}>Después ({diasDespues.length} días)</div>
                            <div style={{ fontSize:12 }}>{diasDespues.length ? diasDespues.map(d => `${d}(${dispAdminDias[d]})`).join(', ') : '— sin disponibilidad —'}</div>
                          </div>
                        </div>
                        {advertencias.length > 0 && (
                          <div className="alert alert-warn" style={{ marginBottom:14 }}>
                            <div style={{ fontWeight:600, marginBottom:6 }}>⚠ Esto contradice {advertencias.length} guardia(s) ya asignada(s). NO se van a borrar ni reasignar solas — quedan así hasta que decidas qué hacer manualmente.</div>
                            {advertencias.map((a, i) => (
                              <div key={i} style={{ fontSize:11, marginBottom:3 }}>Día {a.dia} — turno {a.turno} — {a.sector}</div>
                            ))}
                          </div>
                        )}
                        <div style={{ display:'flex', gap:8 }}>
                          <button className="btn btn-sm" style={{ flex:1, justifyContent:'center' }} onClick={() => setDispAdminPaso('editar')} disabled={dispAdminGuardando}>← Volver a editar</button>
                          <button className="btn btn-success" style={{ flex:1, justifyContent:'center' }} onClick={confirmarDispAdmin} disabled={dispAdminGuardando}>
                            {dispAdminGuardando ? 'Guardando...' : 'Confirmar y guardar'}
                          </button>
                        </div>
                      </div>
                    )
                  })()}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Encabezado: diseño que ya habías aprobado antes (marca POLAD /
          DESTINO + lugar, mes/año/candado y Salir arriba; pestañas
          principales con ícono y línea de color debajo; pestañas
          secundarias más chicas, en texto dorado, abajo de todo). Se
          restaura tal cual estaba — el rediseño anterior (una sola tira
          con las 10 pestañas) queda descartado.
          Para HIGA (y solo HIGA — UPA/MODULAR siguen con este mismo
          encabezado de siempre, sin tocar) se reemplaza por el encabezado
          con fotos reales + menú lateral que aprobaste en la vista previa.
          Es solo presentación: usa exactamente los mismos
          mesSeleccionado/anioSeleccionado/mesBloqueado/toggleBloqueoMes/
          setVista/router que ya existían — no hay lógica nueva. */}
      {/* Topbar viejo: reemplazado para los 3 lugares por el encabezado con
          foto + menú lateral de más abajo. Se deja el código acá, inerte
          (nunca se renderiza), en vez de borrarlo, por si alguna vez hace
          falta volver atrás para alguno de los tres. */}
      {false && (
      <div className="topbar" style={{ display:'block', padding:0 }}>
        <div style={{ display:'flex',justifyContent:'space-between',alignItems:'center',padding:'12px 20px',flexWrap:'wrap',gap:10 }}>
          <div style={{ display:'flex',alignItems:'center',gap:14 }}>
            <span style={{ fontSize:23,fontWeight:700,letterSpacing:'0.04em' }}>POLAD</span>
            <div style={{ display:'flex',flexDirection:'column',lineHeight:1.2 }}>
              <span style={{ fontSize:11,color:COLOR_APP,letterSpacing:'0.1em',fontWeight:600 }}>DESTINO</span>
              <span style={{ fontSize:18,fontWeight:700 }}>{APP_LUGAR}</span>
            </div>
            <span style={{ display:'flex',alignItems:'center',gap:6,fontSize:15,color:'#b7bcc9',borderLeft:'0.5px solid rgba(255,255,255,0.15)',paddingLeft:14,marginLeft:2 }}>📊 Panel de administración</span>
          </div>
          <div style={{ display:'flex',alignItems:'center',gap:8 }}>
            <div style={{ display:'flex',alignItems:'center',gap:4,background:'rgba(255,255,255,0.05)',borderRadius:6,padding:'4px 8px',border:'0.5px solid rgba(255,255,255,0.1)' }}>
              <select value={mesSeleccionado} disabled={mesBloqueado} onChange={e => { setMesSeleccionado(parseInt(e.target.value)); setPlanillaEf(null) }} style={{ background:'transparent',border:'none',color:'#c8a84b',fontSize:14,fontWeight:600,outline:'none',cursor: mesBloqueado ? 'not-allowed' : 'pointer' }}>
                {MESES_NOMBRES.map((m,i) => <option key={i+1} value={i+1} style={{ background:'#1a1d27' }}>{m}</option>)}
              </select>
              <select value={anioSeleccionado} disabled={mesBloqueado} onChange={e => { setAnioSeleccionado(parseInt(e.target.value)); setPlanillaEf(null) }} style={{ background:'transparent',border:'none',color:'#c8a84b',fontSize:14,fontWeight:600,outline:'none',cursor: mesBloqueado ? 'not-allowed' : 'pointer' }}>
                {[ANIO_ACTUAL, ANIO_ACTUAL+1].map(a => <option key={a} value={a} style={{ background:'#1a1d27' }}>{a}</option>)}
              </select>
              <button onClick={toggleBloqueoMes}
                title={mesBloqueado ? `Mes bloqueado en ${NOMBRE_MES} — click para desbloquear` : 'Bloquear este mes (no se va a cambiar solo al entrar y salir)'}
                style={{ background:'transparent', border:'none', cursor:'pointer', fontSize:15, padding:'0 2px', opacity: mesBloqueado ? 1 : 0.55 }}>
                {mesBloqueado ? '🔒' : '🔓'}
              </button>
            </div>
            <button className="btn btn-sm" style={{ color:'#b7bcc9',fontSize:14 }} onClick={() => { localStorage.removeItem('polad_user'); localStorage.removeItem('polad_session'); router.push('/') }}>↪ Salir</button>
          </div>
        </div>
        <div style={{ display:'flex',gap:2,padding:'0 16px',borderBottom:'0.5px solid rgba(255,255,255,0.08)',flexWrap:'nowrap',overflowX:'auto' }}>
          {[
            { v:'personal', icon:'👥', label:'Personal' },
            { v:'disponibilidad', icon:'📅', label:'Disponibilidad' },
            { v:'turnos', icon:'🛡️', label:'Guardias' },
            { v:'edicion', icon:'✏️', label:'Edición manual' },
            { v:'rapida', icon:'⚡', label:'Asignación rápida' },
          ].map(item => (
            <button key={item.v} onClick={() => setVista(item.v)} style={{ display:'flex',alignItems:'center',gap:7,padding:'11px 14px',background:'transparent',border:'none',borderBottom:vista===item.v?'2px solid #2DD4BF':'2px solid transparent',color:vista===item.v?'#2DD4BF':'#b7bcc9',fontSize:15,fontWeight:vista===item.v?700:500,cursor:'pointer',whiteSpace:'nowrap',flexShrink:0 }}>
              <span>{item.icon}</span>{item.label}
            </button>
          ))}
        </div>
        <div style={{ display:'flex',gap:22,padding:'10px 16px',flexWrap:'nowrap',overflowX:'auto' }}>
          {[
            { v:'buscarLegajo', icon:'🔍', label:'Buscar legajo' },
            { v:'config', icon:'⚙️', label:'Configuración' },
            { v:'planillas', icon:'🗓️', label:'Planillas' },
            { v:'descarga', icon:'📋', label:'Planilla Guardia' },
          ].map(item => (
            <button key={item.v} onClick={() => setVista(item.v)} style={{ display:'flex',alignItems:'center',gap:6,background:'transparent',border:'none',color:vista===item.v?'#c8a84b':'#b7bcc9',fontSize:14,fontWeight:vista===item.v?600:500,cursor:'pointer',padding:0,whiteSpace:'nowrap',flexShrink:0 }}>
              <span>{item.icon}</span>{item.label}
            </button>
          ))}
          <button onClick={() => router.push('/control')} style={{ display:'flex',alignItems:'center',gap:6,background:'transparent',border:'none',color:'#b7bcc9',fontSize:14,fontWeight:500,cursor:'pointer',padding:0,whiteSpace:'nowrap',flexShrink:0 }}>
            <span>👤</span>Control asistencia
          </button>
        </div>
      </div>
      )}

      {true && (<>
      <style>{`
        @keyframes phgPulse{0%,100%{opacity:1;transform:scale(1);}50%{opacity:.5;transform:scale(1.3);}}
        @keyframes phgShimmer{0%{transform:translateX(-120%);}100%{transform:translateX(320%);}}
        .phg-navbtn{display:flex;align-items:center;gap:11px;padding:10px 12px;border-radius:9px;color:#93a0c4;font-size:13.5px;font-weight:500;cursor:pointer;border:none;background:transparent;text-align:left;width:100%;transition:background .15s,color .15s;}
        .phg-navbtn svg{width:17px;height:17px;flex-shrink:0;opacity:.85;}
        .phg-navbtn:hover{background:rgba(255,255,255,0.05);color:#fff;}
        .phg-navbtn.phg-activa{background:linear-gradient(90deg,rgba(45,212,191,0.22),rgba(45,212,191,0.06));color:#6EE7DA;font-weight:700;box-shadow:inset 3px 0 0 #2DD4BF;}
        .phg-salir:hover{background:rgba(224,91,91,0.24) !important;}
        .phg-acceso:hover{transform:translateY(-2px);}
        .phg-maingrid{display:flex;align-items:flex-start;gap:18px;margin-bottom:18px;}
        .phg-col-izq{width:43%;min-width:0;display:flex;flex-direction:column;gap:14px;}
        .phg-col-der{flex:1;min-width:0;display:flex;flex-direction:column;gap:14px;}
        .phg-grid-stats{display:grid;grid-template-columns:1fr 1fr;gap:8px;}
        .phg-grid-stats .phg-full{grid-column:1 / -1;}
        .phg-accesos-grid{display:flex;gap:10px;}
        .phg-acceso{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;flex:1;min-width:0;padding:22px 8px;border-radius:12px;cursor:pointer;font-size:12px;font-weight:700;color:#fff;text-align:center;transition:transform .12s;line-height:1.3;}
        .phg-acceso svg{width:24px;height:24px;flex-shrink:0;}
        .phg-stat-icon{width:17px;height:17px;flex-shrink:0;display:inline-flex;}
        .phg-stat-icon svg{width:100%;height:100%;}
        @media (max-width:920px){
          .phg-sidebar{width:64px !important;}
          .phg-lbl{display:none !important;}
          .phg-navbtn{justify-content:center;}
          .phg-sidebar-foot-txt{display:none !important;}
          .phg-maingrid{flex-direction:column;align-items:stretch;}
          .phg-col-izq,.phg-col-der{display:contents;}
          .phg-col-resumen{order:1;}
          .phg-col-mapa{order:2;}
          .phg-col-accesos{order:3;}
          .phg-col-estado{order:4;}
          .phg-accesos-grid{flex-wrap:wrap;}
          .phg-acceso{flex:1 1 calc(50% - 8px);}
          .phg-hero-left,.phg-hero-right{width:100%;justify-content:space-between;}
        }
        @media (max-width:480px){
          .phg-grid-stats{grid-template-columns:1fr;}
        }
      `}</style>
      <div style={{ position:'relative', minHeight:150, overflow:'hidden', display:'flex', alignItems:'center', justifyContent:'space-between', gap:20, padding:'18px 28px', flexWrap:'wrap', borderBottom:'1px solid rgba(45,212,191,0.35)', boxShadow:'0 4px 24px rgba(0,0,0,0.5)' }}>
        <div style={{ position:'absolute', inset:0, backgroundImage:`url('/${PHG_SLUG}-hero.jpg')`, backgroundSize:'cover', backgroundPosition:'center 38%', filter:'saturate(0.85) brightness(0.55)', zIndex:0 }} />
        <div style={{ position:'absolute', inset:0, zIndex:1, background:'linear-gradient(100deg, rgba(8,12,28,0.94) 0%, rgba(12,22,48,0.88) 30%, rgba(13,35,66,0.55) 60%, rgba(10,16,34,0.9) 100%)' }} />
        <div className="phg-hero-left" style={{ position:'relative', zIndex:2, display:'flex', alignItems:'center', gap:18, flexWrap:'wrap' }}>
          <div style={{ display:'flex', alignItems:'center', gap:16 }}>
            <span style={{ fontSize:30, fontWeight:800, letterSpacing:'0.06em', color:'#fff', textShadow:'0 0 18px rgba(45,212,191,0.5)' }}>POLAD</span>
            <div style={{ width:1, height:34, background:'linear-gradient(180deg, transparent, #2DD4BF, transparent)', boxShadow:'0 0 10px rgba(45,212,191,0.55)' }} />
            <div style={{ display:'flex', flexDirection:'column', lineHeight:1.15 }}>
              <span style={{ fontSize:11, letterSpacing:'0.18em', color:'#8fe8dd', fontWeight:700 }}>DESTINO</span>
              <span style={{ fontSize:21, fontWeight:800, color:'#fff', position:'relative', display:'inline-block' }}>
                {APP_LUGAR}
                <span style={{ position:'absolute', left:0, right:0, bottom:-4, height:2, background:'#2DD4BF', boxShadow:'0 0 8px rgba(45,212,191,0.55)', borderRadius:2 }} />
              </span>
            </div>
            <span style={{ width:8, height:8, borderRadius:'50%', background:'#2DD4BF', boxShadow:'0 0 10px 2px rgba(45,212,191,0.55)', animation:'phgPulse 1.8s ease-in-out infinite', marginLeft:4 }} />
          </div>
        </div>
        <div className="phg-hero-right" style={{ position:'relative', zIndex:2, display:'flex', alignItems:'center', gap:10, flexWrap:'wrap' }}>
          <div style={{ display:'flex', alignItems:'center', gap:8, background:'rgba(255,255,255,0.07)', border:'0.5px solid rgba(255,255,255,0.15)', borderRadius:10, padding:'8px 14px', backdropFilter:'blur(2px)' }}>
            <select value={mesSeleccionado} disabled={mesBloqueado} onChange={e => { setMesSeleccionado(parseInt(e.target.value)); setPlanillaEf(null) }} style={{ width:'auto', padding:0, background:'transparent', border:'none', color:'#ffd77a', fontSize:13.5, fontWeight:600, outline:'none', cursor: mesBloqueado ? 'not-allowed' : 'pointer', whiteSpace:'nowrap' }}>
              {MESES_NOMBRES.map((m,i) => <option key={i+1} value={i+1} style={{ background:'#111a33', color:'#fff' }}>{m}</option>)}
            </select>
            <select value={anioSeleccionado} disabled={mesBloqueado} onChange={e => { setAnioSeleccionado(parseInt(e.target.value)); setPlanillaEf(null) }} style={{ width:'auto', padding:0, background:'transparent', border:'none', color:'#ffd77a', fontSize:13.5, fontWeight:600, outline:'none', cursor: mesBloqueado ? 'not-allowed' : 'pointer', whiteSpace:'nowrap' }}>
              {[ANIO_ACTUAL, ANIO_ACTUAL+1].map(a => <option key={a} value={a} style={{ background:'#111a33', color:'#fff' }}>{a}</option>)}
            </select>
            <button onClick={toggleBloqueoMes}
              title={mesBloqueado ? `Mes bloqueado en ${NOMBRE_MES} — click para desbloquear` : 'Bloquear este mes (no se va a cambiar solo al entrar y salir)'}
              style={{ background:'transparent', border:'none', cursor:'pointer', fontSize:15, padding:'0 2px', opacity: mesBloqueado ? 1 : 0.55 }}>
              {mesBloqueado ? '🔒' : '🔓'}
            </button>
          </div>
          <div style={{ display:'flex', alignItems:'center', gap:8, background:'rgba(55,138,221,0.18)', border:'0.5px solid rgba(55,138,221,0.5)', borderRadius:10, padding:'8px 14px', fontWeight:600, color:'#bcd9f7', fontSize:13.5 }}>👤 Admin</div>
          <button className="phg-salir" onClick={() => { localStorage.removeItem('polad_user'); localStorage.removeItem('polad_session'); router.push('/') }}
            style={{ display:'flex', alignItems:'center', gap:6, background:'rgba(224,91,91,0.14)', border:'0.5px solid rgba(224,91,91,0.4)', color:'#f3b3b3', borderRadius:10, padding:'8px 14px', fontWeight:600, cursor:'pointer', fontSize:13.5 }}>↪ Salir</button>
        </div>
      </div>
      </>)}

      <div style={true ? { display:'flex', alignItems:'flex-start' } : undefined}>
      {true && (
        <div className="phg-sidebar" style={{ width:220, flexShrink:0, background:'#0f1830', borderRight:'0.5px solid rgba(255,255,255,0.08)', display:'flex', flexDirection:'column', padding:'14px 10px', gap:2, minHeight:'calc(100vh - 150px)' }}>
          {PHG_NAV_PRINCIPAL.map(it => (
            <button key={it.v} className={'phg-navbtn' + (vista===it.v ? ' phg-activa' : '')} onClick={() => setVista(it.v)}>
              {PHG_ICONOS[it.v]}<span className="phg-lbl">{it.label}</span>
            </button>
          ))}
          <div style={{ height:1, background:'rgba(255,255,255,0.08)', margin:'10px 6px' }} />
          {PHG_NAV_SECUNDARIO.map(it => (
            <button key={it.v} className={'phg-navbtn' + (vista===it.v ? ' phg-activa' : '')} onClick={() => setVista(it.v)}>
              {PHG_ICONOS[it.v]}<span className="phg-lbl">{it.label}</span>
            </button>
          ))}
          <button className="phg-navbtn" onClick={() => router.push('/control')}>
            {PHG_ICONOS.control}<span className="phg-lbl">Control asistencia</span>
          </button>
          <div style={{ marginTop:'auto', display:'flex', alignItems:'center', gap:10, padding:'12px 10px 4px', borderTop:'1px solid rgba(255,255,255,0.08)' }}>
            <img src={`/${PHG_SLUG}-facade.jpg`} alt={APP_LUGAR} style={{ width:34, height:34, borderRadius:8, objectFit:'cover', border:'1px solid rgba(45,212,191,0.4)' }} />
            <div className="phg-sidebar-foot-txt" style={{ fontSize:13, fontWeight:700, color:'#fff' }}>
              {APP_LUGAR}
              <span style={{ display:'block', width:26, height:2, background:'#2DD4BF', marginTop:3, boxShadow:'0 0 6px rgba(45,212,191,0.55)' }} />
            </div>
          </div>
        </div>
      )}

      <div className="content" style={true ? { flex:1, minWidth:0 } : undefined}>
        <div style={{ display:'flex',justifyContent:'space-between',alignItems:'flex-start',marginBottom:16 }}>
          <div>
            <h2 style={{ fontSize:28,fontWeight:700,color:'#fff',margin:0 }}>Resumen del mes</h2>
            <p style={{ fontSize:15,color:'#c8a84b',margin:'4px 0 0' }}>{APP_LUGAR} · {NOMBRE_MES}</p>
          </div>
          <div style={{ display:'flex',alignItems:'center',gap:6,background:hayTurnos?'rgba(29,158,117,0.15)':'rgba(200,168,75,0.15)',border:hayTurnos?'0.5px solid rgba(29,158,117,0.4)':'0.5px solid rgba(200,168,75,0.4)',color:hayTurnos?'#1D9E75':'#c8a84b',borderRadius:8,padding:'7px 14px',fontSize:14,fontWeight:600 }}>
            <span>{hayTurnos?'✅':'⏱'}</span>{hayTurnos?'Generado':'Sin generar'}
          </div>
        </div>
        {(() => {
          // Texto oscuro o claro según qué tan clara sea la placa de color
          // de fondo — así funciona con cualquier color (incluido
          // COLOR_APP, que cambia según HIGA/UPA/MODULAR).
          const contraste = hex => {
            const h = hex.replace('#', '')
            const r = parseInt(h.substring(0,2),16), g = parseInt(h.substring(2,4),16), b = parseInt(h.substring(4,6),16)
            const lum = (0.299*r + 0.587*g + 0.114*b) / 255
            return lum > 0.6 ? '#0f1117' : '#ffffff'
          }
          const segBar = { display:'flex', height:20, borderRadius:10, overflow:'hidden', background:'rgba(255,255,255,0.05)', gap:2 }
          const seg = (pct, color, label, lightText) => (
            <div style={{ width:`${pct}%`, display:'flex', alignItems:'center', justifyContent:'center', fontSize:11.5, fontWeight:600, color: lightText?'#fff':'#0f1117', background:color, whiteSpace:'nowrap', overflow:'hidden' }}>{label}</div>
          )
          const legendItem = (color, label) => (
            <div style={{ display:'flex', alignItems:'center', gap:6, fontSize:12.5, color:'#a3a8ba' }}><span style={{ width:8, height:8, borderRadius:2, background:color, flexShrink:0 }} />{label}</div>
          )
          const AZUL_M = '#5B9BD5', ROSA_F = '#E8829E', SERVGRAL = '#5DCAA5', DESTACAMENTO = '#F5C518', NO_UNIFORME = '#E8935A', DORADO = '#c8a84b', ROJO_ALERTA = '#E35B5B'
          const noUniformado = cargaronServGeneral + cargaronDestacamento
          const pairWrap = { display:'flex', borderRadius:12, overflow:'hidden', marginBottom:8, background:'rgba(255,255,255,0.025)' }
          const item = (icono, label, sub, bg, val, chipSize = 20, conBorde = false) => (
            <div style={{ flex:1, display:'flex', alignItems:'center', gap:12, padding:'11px 16px', borderLeft: conBorde ? '1px solid rgba(255,255,255,0.11)' : 'none' }}>
              <div style={{ display:'flex', flexDirection:'column', gap:2, flex:1, minWidth:0 }}>
                <div style={{ fontSize:12, color:'#9aa0b5', display:'flex', alignItems:'center', gap:6, whiteSpace:'nowrap' }}><span>{icono}</span>{label}</div>
                <div style={{ fontSize:11, color:'#a3a8ba' }}>{sub}</div>
              </div>
              <div style={{ display:'inline-flex', alignItems:'center', borderRadius:8, padding:'3px 12px', flexShrink:0, background:bg }}>
                <span style={{ fontWeight:800, lineHeight:1.3, fontSize:chipSize, color:contraste(bg) }}>{val}</span>
              </div>
            </div>
          )

          // Cobertura de guardias — mismos 2 paneles con barras segmentadas
          // de siempre (pedido anterior: título + un título por barra),
          // sin tocar ningún cálculo. Se muestran para HIGA y para
          // UPA/MODULAR por igual.
          const coberturaPanels = (
            <>
              <div style={{ fontSize:16, fontWeight:700, color:'#fff', borderLeft:`3px solid ${COLOR_APP}`, paddingLeft:10, marginBottom:14 }}>Cobertura de guardias — {NOMBRE_MES}</div>

              <div style={{ background:'#262a38', border:'0.5px solid rgba(255,255,255,0.11)', borderRadius:14, padding:'18px 20px', marginBottom:14 }}>
                <div style={{ fontSize:14, fontWeight:600, color:'#e8eaf0', display:'flex', alignItems:'center', gap:8, marginBottom:14 }}>Guardias asignadas <span style={{ color:'#7a8099', fontWeight:400, fontSize:12.5 }}>— {todosLosTurnos.length} turnos · {horasAsignadas} horas ({HORAS_TURNO} hs/guardia)</span></div>
                <div style={{ marginBottom:16 }}>
                  <div style={{ fontSize:11, color:'#7a8099', textTransform:'uppercase', letterSpacing:'.05em', marginBottom:7 }}>Guardias asignadas por sexo</div>
                  <div style={segBar}>
                    {seg(pctSexoNum(masculinosAsignados), AZUL_M, `${masculinosAsignados} · ${pctSexo(masculinosAsignados)}`, true)}
                    {seg(pctSexoNum(femeninosAsignados), ROSA_F, `${femeninosAsignados} · ${pctSexo(femeninosAsignados)}`, false)}
                  </div>
                  <div style={{ display:'flex', gap:18, marginTop:9, flexWrap:'wrap' }}>
                    {legendItem(AZUL_M, '♂ Masculinos')}
                    {legendItem(ROSA_F, '♀ Femeninos')}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize:11, color:'#7a8099', textTransform:'uppercase', letterSpacing:'.05em', marginBottom:7 }}>Guardias asignadas por tipo de efectivo</div>
                  <div style={segBar}>
                    {seg(pctSexoNum(uniformadosAsignados), COLOR_APP, `${uniformadosAsignados} · ${pctSexo(uniformadosAsignados)}`, false)}
                    {seg(pctSexoNum(servGeneralAsignados), SERVGRAL, `${servGeneralAsignados} · ${pctSexo(servGeneralAsignados)}`, true)}
                    {seg(pctSexoNum(destacamentoAsignados), DESTACAMENTO, `${destacamentoAsignados} · ${pctSexo(destacamentoAsignados)}`, false)}
                  </div>
                  <div style={{ display:'flex', gap:18, marginTop:9, flexWrap:'wrap' }}>
                    {legendItem(COLOR_APP, '🎖️ Uniformados')}
                    {legendItem(SERVGRAL, '🧰 Serv. General')}
                    {legendItem(DESTACAMENTO, '📍 Destacamento')}
                  </div>
                </div>
              </div>

              <div style={{ background:'#262a38', border:'0.5px solid rgba(255,255,255,0.11)', borderRadius:14, padding:'18px 20px', marginBottom:16 }}>
                <div style={{ fontSize:14, fontWeight:600, color:'#e8eaf0', display:'flex', alignItems:'center', gap:8, marginBottom:14 }}>Disponibilidad cargada <span style={{ color:'#7a8099', fontWeight:400, fontSize:12.5 }}>— {cargaron} efectivos</span></div>
                {/* Pedido: la barra "por sexo" de este cuadro se sacó porque es
                    la misma medición que ya muestran las cajitas "Femeninos" /
                    "Masculinos" de arriba, solo que repetida en otro formato.
                    La de "por tipo" queda, porque acá desglosa en 3 categorías
                    (Uniformados/Serv. General/Destacamento) algo que arriba
                    solo aparece como 2 (Uniformados/No uniformados). */}
                <div>
                  <div style={{ fontSize:11, color:'#7a8099', textTransform:'uppercase', letterSpacing:'.05em', marginBottom:7 }}>Disponibilidad cargada por tipo de efectivo</div>
                  <div style={segBar}>
                    {seg(pctDispNum(cargaronUniformado), COLOR_APP, `${cargaronUniformado} · ${pctDisp(cargaronUniformado)}`, false)}
                    {seg(pctDispNum(cargaronServGeneral), SERVGRAL, `${cargaronServGeneral} · ${pctDisp(cargaronServGeneral)}`, true)}
                    {seg(pctDispNum(cargaronDestacamento), DESTACAMENTO, `${cargaronDestacamento} · ${pctDisp(cargaronDestacamento)}`, false)}
                  </div>
                  <div style={{ display:'flex', gap:18, marginTop:9, flexWrap:'wrap' }}>
                    {legendItem(COLOR_APP, '🎖️ Uniformados')}
                    {legendItem(SERVGRAL, '🧰 Serv. General')}
                    {legendItem(DESTACAMENTO, '📍 Destacamento')}
                  </div>
                </div>
              </div>
            </>
          )

          if (true) {
            // Rediseño aprobado: tarjetas de colores + accesos rápidos +
            // mapa de recorridos (imagen de referencia, pendiente de
            // validar) + estado general con % real. Todos los valores son
            // los mismos de siempre (guardiasNecesarias, cargaron,
            // cargaronFemenino, etc. — ya calculados arriba, sin tocar). Los
            // 2 paneles de "Cobertura de guardias" con barras segmentadas
            // que ya tenías (con su título y el de cada barra) se
            // mantienen debajo, sin sacarles nada: tienen el desglose de
            // Servicio General / Destacamento que las tarjetas nuevas (que
            // solo separan Uniformados / No uniformados) no muestran.
            const statCard = (icon, color, label, sub, val, full = false) => (
              <div key={label} className={full ? 'phg-full' : undefined} style={{ display:'flex', alignItems:'center', justifyContent:'space-between', gap:8, background:'#15203f', border:'0.5px solid rgba(255,255,255,0.09)', borderLeft:`4px solid ${color}`, borderRadius:11, padding:'10px 12px', minWidth:0 }}>
                <div style={{ display:'flex', alignItems:'center', gap:8, minWidth:0 }}>
                  <span className="phg-stat-icon" style={{ color }}>{icon}</span>
                  <div style={{ minWidth:0 }}>
                    <div style={{ fontSize:12, fontWeight:600, color:'#e9ecf7', lineHeight:1.25 }}>{label}</div>
                    <div style={{ fontSize:10, color:'#5f6c93', lineHeight:1.3 }}>{sub}</div>
                  </div>
                </div>
                <div style={{ fontSize:17, fontWeight:800, color, flexShrink:0 }}>{val}</div>
              </div>
            )
            // % real de guardias cubiertas este mes (no es un número fijo:
            // guardiasNecesarias y guardiasSinCubrir ya están calculados
            // arriba con el mismo cupo real que usa la planilla).
            const pctCobertura = guardiasNecesarias ? Math.max(0, Math.min(100, Math.round((guardiasNecesarias - guardiasSinCubrir) / guardiasNecesarias * 100))) : 0
            return (<>
              <div className="phg-maingrid">
                <div className="phg-col-izq">
                  <div className="phg-col-resumen">
                    <div className="phg-grid-stats">
                      {statCard(PHG_ICONOS.calendario, DORADO, 'Guardias a cubrir', NOMBRE_MES, guardiasNecesarias)}
                      {statCard(PHG_ICONOS.reloj, DORADO, 'Horas a cubrir', NOMBRE_MES, horasNecesarias)}
                      {statCard(PHG_ICONOS.personal, '#2DD4BF', 'Cargaron disponibilidad', `de ${efectivos.length} efectivos`, cargaron, true)}
                      {statCard(PHG_ICONOS.femenino, ROSA_F, 'Femeninos', `${pctDisp(cargaronFemenino)} de los que cargaron`, cargaronFemenino)}
                      {statCard(PHG_ICONOS.masculino, AZUL_M, 'Masculinos', `${pctDisp(cargaronMasculino)} de los que cargaron`, cargaronMasculino)}
                      {statCard(PHG_ICONOS.turnos, COLOR_APP, 'Uniformados', `${pctDisp(cargaronUniformado)} de los que cargaron`, cargaronUniformado)}
                      {statCard(PHG_ICONOS.noUniforme, NO_UNIFORME, 'No uniformados', `${pctDisp(noUniformado)} de los que cargaron`, noUniformado)}
                      {statCard(PHG_ICONOS.alerta, ROJO_ALERTA, 'Guardias sin cubrir', `de ${guardiasNecesarias} necesarias`, guardiasSinCubrir)}
                      {statCard(PHG_ICONOS.alerta, ROJO_ALERTA, 'Horas sin cubrir', `de ${horasNecesarias} hs necesarias`, horasSinCubrir)}
                    </div>
                  </div>
                  <div className="phg-col-accesos">
                    <div>
                      <h3 style={{ fontSize:15, fontWeight:800, color:'#fff', display:'flex', alignItems:'center', gap:8, marginBottom:12 }}>⚡ Accesos rápidos</h3>
                      <div className="phg-accesos-grid">
                        <button className="phg-acceso" style={{ background:'rgba(216,165,49,0.14)', border:'0.5px solid rgba(216,165,49,0.4)', color:'#ffd77a' }} onClick={() => setVista('rapida')}>{PHG_ICONOS.rapida}Asignación rápida</button>
                        <button className="phg-acceso" style={{ background:'rgba(55,138,221,0.14)', border:'0.5px solid rgba(55,138,221,0.4)', color:'#9cc8f2' }} onClick={() => setVista('disponibilidad')}>{PHG_ICONOS.disponibilidad}Cargar disponibilidad</button>
                        <button className="phg-acceso" style={{ background:'rgba(175,169,236,0.14)', border:'0.5px solid rgba(175,169,236,0.4)', color:'#cfc9f7' }} onClick={() => setVista('planillas')}>{PHG_ICONOS.planillas}Planilla del mes</button>
                        <button className="phg-acceso" style={{ background:'rgba(29,158,117,0.16)', border:'0.5px solid rgba(29,158,117,0.45)', color:'#7ee0bd' }} onClick={() => setVista('descarga')}>{PHG_ICONOS.descarga}Planilla Guardia</button>
                        <button className="phg-acceso" style={{ background:'rgba(99,102,241,0.16)', border:'0.5px solid rgba(99,102,241,0.45)', color:'#b4b8f7' }} onClick={() => router.push('/control')}>{PHG_ICONOS.control}Control asistencia</button>
                      </div>
                    </div>
                  </div>
                </div>
                <div className="phg-col-der">
                  <div className="phg-col-mapa">
                    <div style={{ background:'#15203f', border:'0.5px solid rgba(255,255,255,0.09)', borderRadius:14, overflow:'hidden' }}>
                      <img src={`/${PHG_SLUG}-mapa-referencia.jpg`} alt="Recorridos y puestos — referencia" style={{ width:'100%', display:'block' }} />
                      <div style={{ padding:'10px 16px', fontSize:11, color:'#5f6c93', background:'rgba(255,255,255,0.03)', borderTop:'0.5px solid rgba(255,255,255,0.07)', lineHeight:1.5 }}>
                        <b style={{ color:'#c9bdf5' }}>Pendiente de validar con vos:</b> esta imagen es la que vos aprobaste como referencia visual. Antes de animarla con los recorridos reales (quién camina por dónde, perímetro exacto) necesito que me confirmes sector por sector si el trazado coincide con el predio real — no quiero inventar un recorrido que no sea el verdadero.
                      </div>
                    </div>
                  </div>
                  <div className="phg-col-estado">
                    <div style={{ background:'#15203f', border:'0.5px solid rgba(255,255,255,0.09)', borderRadius:14, padding:'18px 20px' }}>
                      <h3 style={{ fontSize:14.5, fontWeight:700, color:'#fff', display:'flex', alignItems:'center', gap:8 }}>📅 Estado general</h3>
                      <div style={{ display:'flex', alignItems:'baseline', justifyContent:'space-between', margin:'10px 0 10px' }}>
                        <span style={{ fontSize:14, color:'#eef1fb' }}>Guardias cubiertas</span>
                        <span style={{ fontSize:26, fontWeight:800, color:'#6EE7DA' }}>{pctCobertura}%</span>
                      </div>
                      <div style={{ height:14, borderRadius:7, background:'rgba(255,255,255,0.07)', overflow:'hidden' }}>
                        <div style={{ height:'100%', borderRadius:7, background:'linear-gradient(90deg,#1D9E75,#2DD4BF)', width:`${pctCobertura}%`, boxShadow:'0 0 14px rgba(45,212,191,0.5)', position:'relative', overflow:'hidden', transition:'width 1.2s cubic-bezier(.22,.9,.3,1)' }}>
                          <div style={{ position:'absolute', inset:0, background:'linear-gradient(90deg, transparent, rgba(255,255,255,0.35), transparent)', width:'40%', animation:'phgShimmer 2.4s linear infinite' }} />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
              {coberturaPanels}
            </>)
          }

          return (<>
            <div style={pairWrap}>
              {item('📋', 'Guardias a cubrir', NOMBRE_MES, DORADO, guardiasNecesarias)}
              {item('⌛', 'Horas a cubrir', NOMBRE_MES, DORADO, horasNecesarias, 20, true)}
            </div>

            <div style={pairWrap}>
              {item('📅', 'Cargaron disponibilidad', `de ${efectivos.length} efectivos`, '#2DD4BF', cargaron, 22)}
            </div>

            <div style={{ borderTop:'0.5px solid rgba(255,255,255,0.11)', margin:'12px 0 10px' }} />

            <div style={pairWrap}>
              {item('♀', 'Femeninos', `${pctDisp(cargaronFemenino)} de los que cargaron`, ROSA_F, cargaronFemenino)}
              {item('♂', 'Masculinos', `${pctDisp(cargaronMasculino)} de los que cargaron`, AZUL_M, cargaronMasculino, 20, true)}
            </div>

            <div style={pairWrap}>
              {item('🎖️', 'Uniformados', `${pctDisp(cargaronUniformado)} de los que cargaron`, COLOR_APP, cargaronUniformado)}
              {item('🧰', 'No uniformados', `${pctDisp(noUniformado)} de los que cargaron`, NO_UNIFORME, noUniformado, 20, true)}
            </div>

            <div style={{ ...pairWrap, marginBottom:20 }}>
              {item('⏳', 'Guardias sin cubrir', `de ${guardiasNecesarias} necesarias`, ROJO_ALERTA, guardiasSinCubrir)}
              {item('⌛', 'Horas sin cubrir', `de ${horasNecesarias} hs necesarias`, ROJO_ALERTA, horasSinCubrir, 20, true)}
            </div>

            {/* Pedido: "arriba esté Guardias asignadas y abajo Disponibilidad
                cargada", con un título para la sección y para cada
                porcentaje — antes los dos cuadros usaban las mismas
                etiquetas genéricas "Por sexo"/"Por tipo" sin aclarar a cuál
                de los dos cuadros correspondía cada barra. */}
            {coberturaPanels}
          </>)
        })()}

        <div style={{ display:'flex',justifyContent:'flex-end',marginBottom:12 }}>
          <button className="btn btn-sm" style={{ background:'rgba(200,168,75,0.15)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.4)',display:'flex',alignItems:'center',gap:6 }}
            onClick={async () => {
              const url = `/api/resumen-guardias?mes=${MES}&anio=${ANIO}&lugar=${lugarDetectado}`
              const res = await fetch(url); if (!res.ok) { alert('Error'); return }
              const blob = await res.blob(); const a = document.createElement('a')
              a.href = URL.createObjectURL(blob); a.download = `Resumen_${APP_LUGAR}_${NOMBRE_MES.replace(' ','_')}.xlsx`; a.click(); URL.revokeObjectURL(a.href)
            }}>📄 Descargar resumen</button>
        </div>

        {vista === 'resumen' && (() => {
          const uniformados = efectivos.filter(e => e.tipo === 'Uniformado')
          const servGeneral = efectivos.filter(e => e.tipo === 'Serv. General')
          const destacamento = efectivos.filter(e => e.tipo === 'Destacamento')
          const renderGrupo = lista => lista.map(e => {
            const dias = Object.keys(disponibilidad[normLegajo(e.legajo)] || {}).length
            const hs = horasAsig[e.legajo] || 0
            const pct = Math.round(hs / 180 * 100)
            const color = pct >= 100 ? '#E24B4A' : pct >= 80 ? '#EF9F27' : '#1D9E75'
            return (
              <div key={e.legajo} style={{ border:'0.5px solid var(--border)',borderRadius:8,padding:'10px 12px',background:'var(--surface2)' }}>
                <div style={{ display:'flex',justifyContent:'space-between' }}>
                  <div>
                    <div style={{ fontSize:12,fontWeight:500 }}>{e.nombre}</div>
                    <div style={{ fontSize:10,color:'var(--text-muted)',marginTop:2 }}>Leg. {e.legajo}</div>
                  </div>
                  <div style={{ textAlign:'right' }}>
                    <div style={{ fontSize:16,fontWeight:500,color }}>{hs}</div>
                    <div style={{ fontSize:9,color:COLOR_APP }}>{APP_LUGAR}</div>
                  </div>
                </div>
                {hs > 0 && <div style={{ display:'flex',gap:4,marginTop:3 }}><span style={{ fontSize:9,padding:'1px 5px',borderRadius:3,background:`${COLOR_APP}22`,color:COLOR_APP,border:`0.5px solid ${COLOR_APP}44` }}>{APP_LUGAR} {hs}hs</span></div>}
                <div style={{ marginTop:6,fontSize:11,color:dias>0?'#1D9E75':'#EF9F27' }}>{dias>0?`${dias} días cargados`:'Sin disponibilidad'}</div>
                <div className="hbar" style={{ width:'100%',marginTop:4 }}><div className="hfill" style={{ width:`${Math.min(pct,100)}%`,background:color }}></div></div>
              </div>
            )
          })
          return (
            <div>
              <div className="panel" style={{ marginBottom:16 }}>
                <div className="panel-header" style={{ background:BG_APP }}><h3 style={{ color:COLOR_APP }}>Uniformados — {uniformados.length} efectivos</h3></div>
                <div style={{ padding:14,display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(210px,1fr))',gap:8 }}>{renderGrupo(uniformados)}</div>
              </div>
              <div className="panel">
                <div className="panel-header" style={{ background:'rgba(13,51,40,0.5)' }}><h3 style={{ color:'#5DCAA5' }}>Servicio General — {servGeneral.length} efectivos</h3></div>
                <div style={{ padding:14,display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(210px,1fr))',gap:8 }}>{renderGrupo(servGeneral)}</div>
              </div>
              {destacamento.length > 0 && (
                <div className="panel" style={{ marginTop:16 }}>
                  <div className="panel-header" style={{ background:'rgba(80,70,0,0.4)' }}><h3 style={{ color:'#F5C518' }}>Destacamento — {destacamento.length} efectivos</h3></div>
                  <div style={{ padding:14,display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(210px,1fr))',gap:8 }}>{renderGrupo(destacamento)}</div>
                </div>
              )}
            </div>
          )
        })()}

        {vista === 'personal' && (() => {
          const uniformados = efectivos.filter(e => e.tipo === 'Uniformado')
          const servGeneral = efectivos.filter(e => e.tipo === 'Serv. General')
          const destacamento = efectivos.filter(e => e.tipo === 'Destacamento')
          // Cuántos masculinos y femeninos hay en cada grupo (los que no tienen
          // el sexo cargado en la ficha se cuentan aparte, como "sin dato")
          const textoSexo = lista => {
            let m = 0, f = 0, sd = 0
            lista.forEach(e => {
              const x = String(e.sexo || '').trim().toLowerCase()
              if (x === 'masculino') m++
              else if (x === 'femenino') f++
              else sd++
            })
            return `${m} ${m === 1 ? 'masculino' : 'masculinos'} · ${f} ${f === 1 ? 'femenino' : 'femeninos'}` + (sd > 0 ? ` · ${sd} sin dato` : '')
          }
          const detalleSexo = lista => <span style={{ fontSize:12,fontWeight:400,opacity:0.9,marginLeft:12 }}>({textoSexo(lista)})</span>
          const renderFichas = lista => lista.map(e => {
            const hs = horasAsig[e.legajo] || 0
            const pct = Math.round(hs / 180 * 100)
            const color = pct >= 100 ? '#E24B4A' : pct >= 80 ? '#EF9F27' : '#1D9E75'
            const turnosEf = turnos[e.legajo] || []
            const iniciales = e.nombre.split(',').map(p => p.trim()[0]).join('').toUpperCase().slice(0, 2)
            return (
              <div key={e.legajo} className="card" style={{ padding:0, overflow:'hidden', cursor:'pointer', border: notificados.has(e.legajo) ? '0.5px solid rgba(29,158,117,0.4)' : undefined }} onClick={() => { setMsgPersonal(null); setModalPersonal({ ...e }) }}>
                {notificados.has(e.legajo) && (() => {
                  const ts = notificados.get(e.legajo)
                  const d = new Date(ts)
                  const hora = d.toLocaleTimeString('es-AR', { hour:'2-digit', minute:'2-digit' })
                  const dia = d.toLocaleDateString('es-AR', { day:'numeric', month:'long' })
                  return (
                    <div style={{ background:'rgba(29,158,117,0.1)', borderBottom:'0.5px solid rgba(29,158,117,0.2)', padding:'5px 12px', display:'flex', alignItems:'center', gap:6 }} onClick={ev=>ev.stopPropagation()}>
                      <span style={{ fontSize:13, color:'#1D9E75' }}>✓</span>
                      <span style={{ fontSize:10, fontWeight:500, color:'#1D9E75', flex:1 }}>Avisado el {dia} a las {hora}</span>
                      <button onClick={ev=>{ev.stopPropagation();desmarcarNotificado(e.legajo)}} style={{ fontSize:9, color:'var(--text-muted)', background:'none', border:'none', cursor:'pointer', textDecoration:'underline', padding:0 }}>desmarcar</button>
                    </div>
                  )
                })()}
                <div style={{ padding:'12px 14px',borderBottom:'0.5px solid rgba(255,255,255,0.06)',display:'flex',alignItems:'center',gap:12 }}>
                  <div style={{ width:40,height:40,borderRadius:'50%',background:'rgba(200,168,75,0.15)',display:'flex',alignItems:'center',justifyContent:'center',fontSize:13,fontWeight:500,color:'#c8a84b',flexShrink:0 }}>{iniciales}</div>
                  <div style={{ flex:1,minWidth:0 }}>
                    <div style={{ fontWeight:500,fontSize:12,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap',display:'flex',alignItems:'center',gap:5 }}>
                      {e.nombre}{e.notas && <span title={e.notas} style={{ fontSize:13,cursor:'help' }}>📝</span>}
                    </div>
                    <div style={{ fontSize:10,color:'var(--text-muted)',marginTop:2 }}>Leg. {e.legajo} · {e.jerarquia || e.tipo}</div>
                  </div>
                  <button title="Ver estadística: meses que cargó, guardias y horas por mes, promedio" onClick={ev => { ev.stopPropagation(); setEstadEf({ ...e }) }} style={{ width:30,height:30,borderRadius:'50%',border:'0.5px solid rgba(200,168,75,0.35)',background:'rgba(200,168,75,0.1)',cursor:'pointer',fontSize:14,flexShrink:0,padding:0,lineHeight:1 }}>📊</button>
                  <div style={{ textAlign:'right',flexShrink:0 }}>
                    <div style={{ fontSize:18,fontWeight:500,color,lineHeight:1 }}>{hs}</div>
                    <div style={{ fontSize:9,color:COLOR_APP }}>{APP_LUGAR}</div>
                  </div>
                </div>
                <div style={{ height:4,background:'rgba(255,255,255,0.05)',overflow:'hidden' }}>
                  <div style={{ height:'100%',width:`${Math.min(pct,100)}%`,background:color }}></div>
                </div>
                <div style={{ padding:'10px 14px' }}>
                  <div style={{ display:'grid',gridTemplateColumns:`repeat(${TURNOS_INFO.length},1fr)`,gap:6,marginBottom:10 }}>
                    {TURNOS_INFO.map(ti => {
                      const count = turnosEf.filter(t => t.turno === ti.key).length
                      return (
                        <div key={ti.key} style={{ background:`${ti.color}18`,borderRadius:6,padding:'6px 8px',border:`0.5px solid ${ti.color}33` }}>
                          <div style={{ fontSize:8,color:ti.color,marginBottom:1 }}>{ti.label.split(' ')[0]}</div>
                          <div style={{ fontSize:16,fontWeight:500,color:ti.color }}>{count}</div>
                          <div style={{ fontSize:9,color:'var(--text-muted)' }}>{count * HORAS_TURNO} hs</div>
                        </div>
                      )
                    })}
                    {turnosEf.length === 0 && <div style={{ gridColumn:'1/-1',fontSize:11,color:'var(--text-hint)',fontStyle:'italic' }}>Sin guardias asignadas</div>}
                  </div>
                  {e.telefono && turnosEf.length > 0 && (
                    notificados.has(e.legajo)
                    ? <div style={{ display:'flex', alignItems:'center', gap:8, padding:'7px 12px', borderRadius:6, border:'0.5px solid rgba(29,158,117,0.3)', background:'rgba(29,158,117,0.07)', opacity:0.8 }}>
                        <span style={{ fontSize:14, color:'#1D9E75' }}>✓</span>
                        <span style={{ fontSize:11, fontWeight:500, color:'#1D9E75', flex:1 }}>Mensaje enviado</span>
                        <span style={{ fontSize:14, color:'#1D9E75', opacity:0.5 }}>📱</span>
                      </div>
                    : <a href={(() => {
                        const tel = '549' + e.telefono.replace(/\D/g,'')
                        const jerarquia = e.jerarquia ? e.jerarquia + ' ' : ''
                        const nombreFormateado = e.nombre.split(',').map(p => p.trim()).reverse().join(' ')
                        const ts = [...turnosEf].sort((a,b) => a.dia - b.dia)
                        const subtotal = ts.length * HORAS_TURNO
                        const lineas = ts.map(t => { const ti = TURNOS_INFO.find(x=>x.key===t.turno); return `   %E2%80%A2 D%C3%ADa ${t.dia} %E2%80%94 ${encodeURIComponent(ti?.horario||t.turno)} hs %E2%80%94 ${encodeURIComponent(t.sector)}` }).join('%0A')
                        const msg = `Estimado%2Fa ${encodeURIComponent(jerarquia + nombreFormateado)}%3A%0A%0ASe le comunica el cronograma POLAD *${APP_LUGAR}* para *${encodeURIComponent(NOMBRE_MES.toUpperCase())}*%3A%0A%0A${lineas}%0A%0A%E2%9C%85 *Total: ${subtotal} hs*%0A%0A_Referente: Cap. Zara Gonzalo Martin_%0A_POLAD %C2%B7 ${APP_LUGAR} %C2%B7 Mar del Plata_`
                        return `https://wa.me/${tel}?text=${msg}`
                      })()} target="_blank" rel="noopener noreferrer"
                      onClick={ev=>{ev.stopPropagation();marcarNotificado(e.legajo)}}
                      style={{ display:'flex', alignItems:'center', gap:8, padding:'7px 12px', borderRadius:6, border:'0.5px solid rgba(37,211,102,0.35)', background:'rgba(37,211,102,0.07)', color:'#25D366', fontSize:11, fontWeight:500, textDecoration:'none' }}>
                        <span style={{ fontSize:14 }}>📱</span>
                        <span style={{ flex:1 }}>Enviar guardias por WhatsApp</span>
                        <span style={{ fontSize:12, opacity:0.6 }}>›</span>
                      </a>
                  )}
                </div>
              </div>
            )
          })
          return (
            <div>
              <div style={{ display:'flex',justifyContent:'flex-end',marginBottom:12 }}>
                <button className="btn btn-sm" style={{ background:'rgba(200,168,75,0.15)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.4)' }} onClick={() => { setMsgPersonal(null); setModalPersonal({ legajo:'',nombre:'',tipo:'Uniformado',email:'',sector:'Sin asignar',lugar:APP_LUGAR }) }}>+ Dar de alta efectivo</button>
              </div>
              <div className="panel" style={{ marginBottom:16 }}>
                <div className="panel-header" style={{ background:BG_APP }}><h3 style={{ color:COLOR_APP }}>Uniformados — {uniformados.length} efectivos{detalleSexo(uniformados)}</h3></div>
                <div style={{ padding:14,display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(280px,1fr))',gap:10 }}>{renderFichas(uniformados)}</div>
              </div>
              <div className="panel">
                <div className="panel-header" style={{ background:'rgba(13,51,40,0.5)' }}><h3 style={{ color:'#5DCAA5' }}>Servicio General — {servGeneral.length} efectivos{detalleSexo(servGeneral)}</h3></div>
                <div style={{ padding:14,display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(280px,1fr))',gap:10 }}>{renderFichas(servGeneral)}</div>
              </div>
              {destacamento.length > 0 && (
                <div className="panel" style={{ marginTop:16 }}>
                  <div className="panel-header" style={{ background:'rgba(80,70,0,0.4)' }}><h3 style={{ color:'#F5C518' }}>Destacamento — {destacamento.length} efectivos{detalleSexo(destacamento)}</h3></div>
                  <div style={{ padding:14,display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(280px,1fr))',gap:10 }}>{renderFichas(destacamento)}</div>
                </div>
              )}
            </div>
          )
        })()}

        {vista === 'disponibilidad' && (
          <div>
            <div className="panel">
              <div className="panel-header">
                <h3>Disponibilidad cargada — {APP_LUGAR} · {NOMBRE_MES}</h3>
                <span style={{ fontSize:11, color:'var(--text-muted)' }}>
                  {efectivos.filter(e => Object.keys(disponibilidad[normLegajo(e.legajo)]||{}).length > 0).length} de {efectivos.length} cargaron
                </span>
              </div>
              <div style={{ padding:14 }}>
                <div style={{ display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(220px,1fr))', gap:8 }}>
                  {efectivos.map(e => {
                    const dias = disponibilidad[normLegajo(e.legajo)] || {}
                    const cantDias = Object.keys(dias).length
                    const cargo = cantDias > 0
                    const seleccionado = efDetalle === e.legajo
                    // Contar por turno
                    const conteosTurno = {}
                    TURNOS_LUGAR.forEach(tk => { conteosTurno[tk] = Object.values(dias).filter(d => d.turno && d.turno.includes(tk)).length })
                    return (
                      <div key={e.legajo}>
                        <div
                          onClick={() => setEfectivoDetalle(seleccionado ? null : e.legajo)}
                          style={{
                            padding:'10px 12px',
                            borderRadius: seleccionado ? '8px 8px 0 0' : 8,
                            border: seleccionado ? '0.5px solid #c8a84b' : `0.5px solid ${cargo ? 'rgba(29,158,117,0.4)' : 'rgba(255,255,255,0.08)'}`,
                            background: seleccionado ? 'rgba(200,168,75,0.1)' : cargo ? 'rgba(29,158,117,0.06)' : 'var(--surface2)',
                            cursor:'pointer',
                            display:'flex', justifyContent:'space-between', alignItems:'center',
                          }}
                        >
                          <div>
                            <div style={{ fontSize:12, fontWeight:500, color: cargo ? 'var(--text)' : 'var(--text-muted)' }}>{e.nombre}</div>
                            <div style={{ fontSize:10, color:'var(--text-muted)', marginTop:2 }}>Leg. {e.legajo}</div>
                          </div>
                          <div style={{ textAlign:'right', flexShrink:0, marginLeft:8 }}>
                            {cargo ? (
                              <div style={{ display:'flex', gap:4, alignItems:'center', flexWrap:'wrap' }}>
                                {TURNOS_INFO.map(ti => conteosTurno[ti.key] > 0 && (
                                  <span key={ti.key} style={{ fontSize:10, padding:'1px 6px', borderRadius:3, background:`${ti.bg}`, color:ti.color, border:`0.5px solid ${ti.color}44` }}>{ti.key.toUpperCase()}:{conteosTurno[ti.key]}</span>
                                ))}
                              </div>
                            ) : (
                              <span style={{ fontSize:10, color:'#E24B4A' }}>Sin cargar</span>
                            )}
                          </div>
                        </div>
                        {!cargo && !seleccionado && (() => {
                          const digitos = String(e.telefono || '').replace(/\D/g, '')
                          if (digitos.length < 8) return (
                            <div style={{ marginTop:4, padding:'5px 10px', borderRadius:6, border:'0.5px dashed rgba(255,255,255,0.15)', fontSize:10, color:'var(--text-hint)', textAlign:'center' }}>Sin teléfono cargado — no se puede recordar por WhatsApp</div>
                          )
                          const jerarquia = e.jerarquia ? e.jerarquia + ' ' : ''
                          const nombreFormateado = String(e.nombre || '').split(',').map(x => x.trim()).reverse().join(' ')
                          const mensaje = `Estimado/a ${jerarquia}${nombreFormateado}:\n\nTe recordamos que *${RECORDATORIO_LIMITE}* es el *ÚLTIMO DÍA* para cargar tus días de disponibilidad para realizar POLAD *${lugarDetectado || APP_LUGAR}* respecto al mes de *${NOMBRE_MES_SOLO.toLowerCase()}*.\n\nMuchas gracias.`
                          const href = `https://wa.me/549${digitos}?text=${encodeURIComponent(mensaje)}`
                          if (recordados.has(e.legajo)) {
                            const d = new Date(recordados.get(e.legajo))
                            const hora = d.toLocaleTimeString('es-AR', { hour:'2-digit', minute:'2-digit' })
                            const dia = d.toLocaleDateString('es-AR', { day:'numeric', month:'numeric' })
                            return (
                              <div style={{ marginTop:4, padding:'5px 10px', borderRadius:6, border:'0.5px solid rgba(29,158,117,0.4)', background:'rgba(29,158,117,0.08)', display:'flex', alignItems:'center', gap:8, fontSize:10 }}>
                                <span style={{ color:'#1D9E75', fontWeight:600, flex:1 }}>✓ Recordado el {dia} a las {hora}</span>
                                <a href={href} target="_blank" rel="noopener noreferrer" onClick={() => marcarRecordado(e.legajo)} style={{ color:'#25D366', textDecoration:'underline' }}>reenviar</a>
                                <button onClick={() => desmarcarRecordado(e.legajo)} style={{ fontSize:10, color:'var(--text-muted)', background:'none', border:'none', cursor:'pointer', textDecoration:'underline', padding:0 }}>desmarcar</button>
                              </div>
                            )
                          }
                          return (
                            <a href={href} target="_blank" rel="noopener noreferrer" onClick={() => marcarRecordado(e.legajo)}
                              style={{ marginTop:4, display:'flex', alignItems:'center', justifyContent:'center', gap:8, padding:'9px 12px', borderRadius:8, background:'linear-gradient(135deg,#ff7a00,#e8350e)', color:'#fff', fontSize:12, fontWeight:700, textDecoration:'none', boxShadow:'0 0 0 1px rgba(255,122,0,0.6), 0 2px 10px rgba(232,53,14,0.35)' }}>
                              <span style={{ fontSize:15 }}>📲</span>
                              <span>Recordar por WhatsApp</span>
                            </a>
                          )
                        })()}
                        {seleccionado && (
                          <div style={{ border:'0.5px solid rgba(200,168,75,0.3)', borderTop:'none', borderRadius: cargo ? 0 : '0 0 8px 8px', padding:'8px 12px', background:'rgba(200,168,75,0.04)' }}>
                            <button className="btn btn-sm" style={{ width:'100%', justifyContent:'center', background:'rgba(200,168,75,0.12)', color:'#c8a84b', border:'0.5px solid rgba(200,168,75,0.35)' }} onClick={() => abrirDispAdmin(e)}>
                              ✎ Cargar/editar disponibilidad (fuera de término)
                            </button>
                          </div>
                        )}
                        {seleccionado && cargo && (
                          <div style={{ border:'0.5px solid #c8a84b', borderTop:'none', borderRadius:'0 0 8px 8px', padding:'10px 12px', background:'rgba(200,168,75,0.05)' }}>
                            <div style={{ fontSize:10, color:'#c8a84b', marginBottom:8, fontWeight:500 }}>{cantDias} días cargados</div>
                            <div style={{ display:'flex', flexWrap:'wrap', gap:4 }}>
                              {Array.from({ length: DIAS_MES }, (_, i) => i + 1).map(dia => {
                                const entry = dias[dia]
                                if (!entry) return (
                                  <span key={dia} style={{ display:'inline-flex', alignItems:'center', justifyContent:'center', width:28, height:28, borderRadius:4, background:'var(--surface2)', fontSize:10, color:'var(--text-hint)', border:'0.5px solid rgba(255,255,255,0.05)' }}>{dia}</span>
                                )
                                const v = entry.turno
                                const allTurnos = v && v.length >= TURNOS_LUGAR.length
                                const bg = allTurnos ? 'rgba(29,158,117,0.2)' : (() => { const ti = TURNOS_INFO.find(x => v && v.includes(x.key)); return ti ? ti.bg : 'rgba(133,183,235,0.2)' })()
                                const color = allTurnos ? '#5DCAA5' : (() => { const ti = TURNOS_INFO.find(x => v && v.includes(x.key)); return ti ? ti.color : '#85B7EB' })()
                                const label = allTurnos ? 'A' : v ? v.toUpperCase() : '?'
                                return (
                                  <span key={dia} style={{ display:'inline-flex', flexDirection:'column', alignItems:'center', justifyContent:'center', width:28, height:32, borderRadius:4, background:bg, fontSize:9, color, border:`0.5px solid ${color}55`, fontWeight:600 }}>
                                    <span style={{ fontSize:8, fontWeight:400, opacity:0.8 }}>{dia}</span>
                                    <span>{label}</span>
                                  </span>
                                )
                              })}
                            </div>
                            <div style={{ marginTop:8, fontSize:10, color:'var(--text-muted)', display:'flex', gap:12, flexWrap:'wrap' }}>
                              {TURNOS_INFO.map(ti => <span key={ti.key} style={{ color:ti.color }}>{ti.key.toUpperCase()} = {ti.label.split(' ')[0]}</span>)}
                            </div>

                            {/* Guardias asignadas */}
                            {(() => {
                              const turnosEf = (turnos[e.legajo] || []).filter(t => t && t.dia != null)
                              if (turnosEf.length === 0) return (
                                <div style={{ marginTop:10, paddingTop:10, borderTop:'0.5px solid rgba(255,255,255,0.08)', fontSize:10, color:'var(--text-muted)', fontStyle:'italic' }}>Sin guardias asignadas este mes</div>
                              )
                              const turnosPorDia = {}
                              turnosEf.forEach(t => {
                                const d = parseInt(t.dia)
                                if (!turnosPorDia[d]) turnosPorDia[d] = []
                                turnosPorDia[d].push(t)
                              })
                              return (
                                <div style={{ marginTop:10, paddingTop:10, borderTop:'0.5px solid rgba(255,255,255,0.08)' }}>
                                  <div style={{ fontSize:10, color:'#5DCAA5', marginBottom:8, fontWeight:500 }}>
                                    Guardias asignadas — {turnosEf.length} turno{turnosEf.length !== 1 ? 's' : ''}
                                  </div>
                                  <div style={{ display:'flex', flexWrap:'wrap', gap:4 }}>
                                    {Array.from({ length: DIAS_MES }, (_, i) => i + 1).map(dia => {
                                      const ts = turnosPorDia[dia]
                                      if (!ts || ts.length === 0) return (
                                        <span key={dia} style={{ display:'inline-flex', alignItems:'center', justifyContent:'center', width:28, height:28, borderRadius:4, background:'var(--surface2)', fontSize:10, color:'var(--text-hint)', border:'0.5px solid rgba(255,255,255,0.05)' }}>{dia}</span>
                                      )
                                      const esMultiple = ts.length > 1
                                      const ti = TURNOS_INFO.find(x => x.key === ts[0]?.turno) || TURNOS_INFO[0]
                                      const color = esMultiple ? '#c8a84b' : (ti?.color || '#5DCAA5')
                                      const bg = esMultiple ? 'rgba(200,168,75,0.18)' : (ti?.bg || 'rgba(29,158,117,0.2)')
                                      const label = esMultiple
                                        ? ts.map(t => (t.turno || '?').toUpperCase()).join('+')
                                        : (ts[0]?.turno || '?').toUpperCase()
                                      const tooltip = ts.map(t => `${t.sector || ''} (${t.turno || ''})`).join(', ')
                                      const idsDia = ts.map(t => t.id).filter(i => i != null)
                                      const marcado = idsDia.length > 0 && idsDia.every(i => (quitarSel[e.legajo] || []).includes(i))
                                      return (
                                        <span key={dia} title={`${tooltip} — tocá para marcar y sacar`} onClick={() => idsDia.length && alternarQuitar(e.legajo, idsDia)}
                                          style={{ display:'inline-flex', flexDirection:'column', alignItems:'center', justifyContent:'center', width:28, height:32, borderRadius:4, background: marcado ? 'rgba(226,75,74,0.28)' : bg, fontSize:esMultiple?7:9, color: marcado ? '#F09595' : color, border: marcado ? '1px solid #E24B4A' : `0.5px solid ${color}88`, fontWeight:700, cursor: idsDia.length ? 'pointer' : 'default' }}>
                                          <span style={{ fontSize:8, fontWeight:400, opacity:0.8 }}>{dia}</span>
                                          <span>{marcado ? '✕' : label}</span>
                                        </span>
                                      )
                                    })}
                                  </div>
                                  <div style={{ marginTop:8, fontSize:10, color:'var(--text-hint)' }}>Tocá una guardia para marcarla y poder sacarla.</div>
                                  {(quitarSel[e.legajo] || []).length > 0 && (
                                    <div style={{ marginTop:8, display:'flex', gap:6, alignItems:'center', flexWrap:'wrap' }}>
                                      <button className="btn btn-sm" disabled={quitando} onClick={() => quitarGuardiasSeleccionadas(e.legajo)}
                                        style={{ background:'rgba(226,75,74,0.15)', color:'#F09595', border:'0.5px solid rgba(226,75,74,0.5)' }}>
                                        {quitando ? 'Sacando…' : `Sacar ${(quitarSel[e.legajo] || []).length} guardia${(quitarSel[e.legajo] || []).length === 1 ? '' : 's'} marcada${(quitarSel[e.legajo] || []).length === 1 ? '' : 's'}`}
                                      </button>
                                      <button className="btn btn-sm" disabled={quitando} onClick={() => setQuitarSel(prev => { const n = { ...prev }; delete n[e.legajo]; return n })}
                                        style={{ color:'var(--text-muted)' }}>Cancelar</button>
                                    </div>
                                  )}
                                </div>
                              )
                            })()}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              </div>
            </div>
          </div>
        )}

        {vista === 'calendario' && (
          <CalendarioDisponibilidad efectivos={efectivos} disponibilidad={disponibilidad} turnosLugar={TURNOS_LUGAR} mes={MES} anio={ANIO} nombreMes={NOMBRE_MES} lugar={APP_LUGAR} diasMes={DIAS_MES} />
        )}

        {vista === 'turnos' && (
          <div>
            {msgGen && <div className="alert alert-ok">{msgGen}</div>}
            {!hayTurnos && !msgGen && <div className="alert alert-warn">{cargaron} de {efectivos.length} efectivos cargaron disponibilidad.</div>}
            <div style={{ textAlign:'center',padding:'20px 0 16px' }}>
              <button className="btn btn-success" onClick={generarTurnos} disabled={generando}>{generando?'Generando...':hayTurnos?'Regenerar turnos':'Generar turnos automáticamente'}</button>
              <p style={{ fontSize:11,color:'var(--text-muted)',marginTop:6 }}>Solo genera turnos para {APP_LUGAR}</p>
            </div>
            {hayTurnos && (
              <div className="panel">
                <div className="panel-header"><h3>Cronograma {APP_LUGAR} — {NOMBRE_MES}</h3></div>
                <div style={{ overflowX:'auto' }}>
                  <table style={{ tableLayout:'fixed',width:'max-content',minWidth:'100%' }}>
                    <thead>
                      <tr>
                        <th style={{ width:130 }}>Sector</th>
                        {Array.from({ length:DIAS_MES },(_,i) => {
                          const esp = infoDiaEspecial(i+1, MES, ANIO)
                          return <th key={i} title={motivoDia(esp)} style={{ width:94,textAlign:'center',padding:'8px 3px', background: esp.marcar ? 'rgba(255,215,0,0.18)' : undefined, color: esp.marcar ? '#FFD700' : undefined }}>{i+1}</th>
                        })}
                      </tr>
                    </thead>
                    <tbody>
                      {SECTORES_APP.map(sector => (
                        <tr key={sector}>
                          <td><span style={{ display:'inline-flex',alignItems:'center',gap:4,fontSize:11 }}><span className="dot" style={{ background:SEC_COLORS[sector] }}></span>{sector}</span></td>
                          {Array.from({ length:DIAS_MES },(_,i) => {
                            const dia = i+1
                            const esp = infoDiaEspecial(dia, MES, ANIO)
                            return <td key={i} style={{ padding:'3px',fontSize:10,verticalAlign:'top', background: esp.marcar ? 'rgba(255,215,0,0.08)' : undefined }}>
                              {TURNOS_INFO.map((ti, tidx) => {
                                const list = todosLosTurnos.filter(t=>t.dia===dia&&t.turno===ti.key&&t.sector===sector)
                                // Un encabezado chico con la letra del turno,
                                // una sola vez por grupo (antes se repetía
                                // "(M)"/"(T)"/"(N)" al lado de cada nombre, lo
                                // que alargaba cada línea y hacía más fácil que
                                // se corten en 2-3 renglones). Una línea
                                // separadora entre grupos para que se note de
                                // un vistazo dónde termina un turno y empieza
                                // el siguiente, sin depender solo del color.
                                return (
                                  <div key={ti.key} style={{ marginBottom:6, paddingBottom:5, borderBottom: tidx < TURNOS_INFO.length-1 ? '0.5px solid rgba(255,255,255,0.09)' : 'none' }}>
                                    <div style={{ color:ti.color, fontWeight:800, fontSize:9, letterSpacing:'0.04em', marginBottom:2, opacity:0.9 }}>{ti.key.toUpperCase()}</div>
                                    {list.length ? list.map((t, idx) => (
                                      // Un efectivo por línea (antes iban todos
                                      // separados solo por comas, en una columna
                                      // angosta — con varios nombres se pegaban
                                      // uno con otro y costaba distinguirlos).
                                      <div key={t.id ?? `${t.legajo}-${idx}`} style={{ color:ti.color, lineHeight:1.5 }}>{nombreCorto(t.legajo)}</div>
                                    )) : <div style={{ color:'var(--text-hint)' }}>—</div>}
                                  </div>
                                )
                              })}
                            </td>
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {vista === 'edicion' && (
          <div>
            <div style={{ display:'flex',alignItems:'center',gap:8,marginBottom:16,flexWrap:'wrap' }}>
              <span style={{ fontSize:12,color:'var(--text-muted)' }}>Día:</span>
              <div style={{ display:'flex',gap:3,flexWrap:'wrap' }}>
                {Array.from({ length:DIAS_MES },(_,i) => i+1).map(d => {
                  const esp = infoDiaEspecial(d, MES, ANIO)
                  const activo = d === filtroDia
                  return (
                    <button key={d} className="btn btn-sm" title={motivoDia(esp)} style={{ minWidth:32,padding:'4px 6px',fontSize:11,
                      background: activo ? 'rgba(200,168,75,0.15)' : (esp.marcar ? 'rgba(255,215,0,0.12)' : 'transparent'),
                      color: activo ? '#c8a84b' : (esp.marcar ? '#FFD700' : 'var(--text-muted)'),
                      border: activo ? '0.5px solid rgba(200,168,75,0.6)' : (esp.marcar ? '0.5px solid rgba(255,215,0,0.5)' : '0.5px solid rgba(255,255,255,0.1)'),
                      fontWeight: esp.marcar ? 700 : 400 }} onClick={() => setFiltroDia(d)}>{d}</button>
                  )
                })}
              </div>
            </div>
            <div style={{ marginBottom:12,display:'flex',justifyContent:'space-between',alignItems:'center' }}>
              <h3 style={{ fontSize:14,fontWeight:500 }}>{DIAS_SEMANA_NOMBRES[new Date(ANIO, MES-1, filtroDia).getDay()]} {filtroDia} — {NOMBRE_MES} — {APP_LUGAR}
                {infoDiaEspecial(filtroDia, MES, ANIO).nombre && <span style={{ color:'#FFD700', fontWeight:600 }}> · {motivoDia(infoDiaEspecial(filtroDia, MES, ANIO))}</span>}
              </h3>
              <div style={{ display:'flex',gap:8 }}>
                {lugarDetectado === 'HIGA' && (
                  <button className="btn btn-sm" disabled={rellenandoDia === filtroDia}
                    style={{ background:'rgba(29,158,117,0.15)', color:'#1D9E75', border:'0.5px solid rgba(29,158,117,0.4)' }}
                    onClick={() => rellenarDiaAuto(filtroDia)}>
                    {rellenandoDia === filtroDia ? 'Completando…' : `⚡ Completar día ${filtroDia}`}
                  </button>
                )}
                <button className="btn btn-primary btn-sm" onClick={() => setModalTurno({ dia:filtroDia,sector:SECTORES_APP[0],turno:TURNOS_LUGAR[0],legajo:'' })}>+ Agregar turno</button>
              </div>
            </div>
            <div style={{ display:'grid',gridTemplateColumns:'1fr 240px',gap:12 }}>
              <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:12,alignContent:'start' }}>
                {SECTORES_APP.map(sector => {
                  return (
                    <div key={sector} style={{ background:'var(--surface)',border:'0.5px solid var(--border)',borderRadius:10,overflow:'hidden' }}>
                      <div style={{ padding:'8px 12px',background:'var(--surface2)',borderBottom:'0.5px solid var(--border)',display:'flex',alignItems:'center',gap:6 }}>
                        <span className="dot" style={{ background:SEC_COLORS[sector] }}></span>
                        <span style={{ fontSize:12,fontWeight:500 }}>{sector}</span>
                      </div>
                      <div style={{ padding:10 }}>
                        {TURNOS_INFO.map((ti, idx) => {
                          const list = todosLosTurnos.filter(t=>t.dia===filtroDia&&t.turno===ti.key&&t.sector===sector)
                          const celdaKey = `${sector}|${ti.key}`
                          return (
                            <div key={ti.key} data-celda={celdaKey} style={{ marginBottom:idx<TURNOS_INFO.length-1?8:0,paddingBottom:idx<TURNOS_INFO.length-1?8:0,borderBottom:idx<TURNOS_INFO.length-1?'0.5px solid var(--border)':'', borderRadius:6, outline: dragOverKey===celdaKey ? `1.5px dashed ${ti.color}` : 'none', outlineOffset:2 }}
                              // Soltar sobre el espacio del puesto (no sobre una persona puntual) = mover ahí, sin intercambiar a nadie.
                              onDragOver={e => { e.preventDefault(); setDragOverKey(celdaKey) }}
                              onDragLeave={() => setDragOverKey(prev => prev===celdaKey ? null : prev)}
                              onDrop={e => {
                                e.preventDefault()
                                setDragOverKey(null)
                                let origen = null
                                try { origen = JSON.parse(e.dataTransfer.getData('application/json')) } catch (err) { return }
                                handleDropTurno(origen, { sector, turno: ti.key, ocupanteItem: null })
                              }}>
                              <div style={{ fontSize:10,color:ti.color,fontWeight:500,marginBottom:5 }}>{ti.label.toUpperCase()}</div>
                              {list.length===0 && cupoSlot(sector, ti.key)===0 && <div style={{ fontSize:11,color:'var(--text-hint)',fontStyle:'italic' }}>No corresponde</div>}
                              {list.length===0 && cupoSlot(sector, ti.key)>0 && <div style={{ display:'flex',alignItems:'center',gap:6 }}><span style={{ fontSize:11,color:'var(--text-hint)',fontStyle:'italic' }}>Sin cubrir</span><button className="btn btn-sm" style={{ fontSize:10,padding:'2px 8px',color:ti.color,borderColor:`${ti.color}66` }} onClick={() => setModalTurno({ dia:filtroDia,sector,turno:ti.key,legajo:'' })}>+ Asignar</button></div>}
                              {list.map(item => (
                                <div key={item.id}
                                  data-turno-id={item.id}
                                  draggable
                                  title="Arrastrá para mover o intercambiar de puesto"
                                  onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('application/json', JSON.stringify({ id:item.id, legajo:item.legajo, sector:item.sector, turno:item.turno, dia:item.dia })) }}
                                  onDragOver={e => { e.preventDefault(); e.stopPropagation(); setDragOverKey(`item|${item.id}`) }}
                                  onDragLeave={() => setDragOverKey(prev => prev===`item|${item.id}` ? null : prev)}
                                  onDrop={e => {
                                    e.preventDefault(); e.stopPropagation()
                                    setDragOverKey(null)
                                    let origen = null
                                    try { origen = JSON.parse(e.dataTransfer.getData('application/json')) } catch (err) { return }
                                    handleDropTurno(origen, { sector, turno: ti.key, ocupanteItem: item })
                                  }}
                                  style={{ display:'flex',alignItems:'center',justifyContent:'space-between',padding:'4px 8px',background:ti.bg,borderRadius:6,marginBottom:3, cursor:'grab', outline: dragOverKey===`item|${item.id}` ? '1.5px dashed #c8a84b' : 'none', outlineOffset:1 }}>
                                  <span style={{ display:'flex',alignItems:'center',gap:6,minWidth:0 }}>
                                    {marcaSexo(item.legajo)}
                                    <span style={{ fontSize:12,fontWeight:500 }}>{nombreCompleto(item.legajo)}</span>
                                    {marcaTipo(item.legajo)}
                                  </span>
                                  <div style={{ display:'flex',gap:4 }}>
                                    <button className="btn btn-sm" style={{ fontSize:10,padding:'2px 6px' }} onClick={() => setModalTurno(item)}>Cambiar</button>
                                    <button className="btn btn-sm" style={{ fontSize:10,padding:'2px 6px',color:'#F09595',borderColor:'rgba(240,149,149,0.3)' }} onClick={() => handleEliminarTurno(item)}>✕</button>
                                  </div>
                                </div>
                              ))}
                              {list.length>0&&list.length<cupoSlot(sector, ti.key) && <button className="btn btn-sm" style={{ fontSize:10,padding:'2px 8px',marginTop:3,color:ti.color,borderColor:`${ti.color}55` }} onClick={() => setModalTurno({ dia:filtroDia,sector,turno:ti.key,legajo:'' })}>+ Agregar</button>}
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </div>
              <div style={{ background:'var(--surface)',border:'0.5px solid var(--border)',borderRadius:10,overflow:'hidden',height:'fit-content',position:'sticky',top:16 }}>
                <div style={{ padding:'10px 14px',background:'var(--surface2)',borderBottom:'0.5px solid var(--border)' }}>
                  <div style={{ fontSize:13,fontWeight:500,marginBottom:2 }}>Disponibles — Día {filtroDia}</div>
                </div>
                {(() => {
                  const dispDatos = dispDelDia.dia === filtroDia ? dispDelDia.data : []
                  const dispDia = dispDatos.map(d => { const ef = efectivos.find(e => e.legajo===d.legajo); if (!ef) return null; return { ...ef, disp:d.turno, hs:horasAsig[ef.legajo]||0 } }).filter(Boolean)

                  return (
                    <div>
                      {TURNOS_INFO.map(ti => {
                        const yaAsignados = new Set(todosLosTurnos.filter(t => t.dia===filtroDia&&t.turno===ti.key).map(t => t.legajo))
                        const ocupSlots = {}
                        todosLosTurnos.filter(t => t.dia===filtroDia&&t.turno===ti.key).forEach(t => { ocupSlots[t.sector]=(ocupSlots[t.sector]||0)+1 })
                        const hayLugar = SECTORES_APP.some(s => (ocupSlots[s]||0) < cupoSlot(s, ti.key))
                        const dispTurno = dispDia.filter(e => e.disp && e.disp.includes(ti.key) && !yaAsignados.has(e.legajo) && e.hs<180 && hayLugar)
                        return (
                          <div key={ti.key} style={{ padding:'8px 12px 4px' }}>
                            <div style={{ fontSize:10,fontWeight:500,color:ti.color,marginBottom:6,paddingBottom:4,borderBottom:'0.5px solid var(--border)' }}>{ti.label} — {dispTurno.length}</div>
                            {dispTurno.length===0?<div style={{ fontSize:11,color:'var(--text-hint)',fontStyle:'italic',paddingBottom:6 }}>Sin disponibilidad</div>:dispTurno.map(e => {
                              const pct = Math.round(e.hs/180*100)
                              const colorHs = pct>=100?'#E24B4A':pct>=80?'#EF9F27':'#1D9E75'
                              return (
                                <div key={e.legajo} style={{ display:'flex',alignItems:'center',justifyContent:'space-between',padding:'6px 0',borderBottom:'0.5px solid var(--border)',cursor:'pointer' }} onClick={() => setModalTurno({ dia:filtroDia,sector:SECTORES_APP[0],turno:ti.key,legajo:e.legajo })}>
                                  <div style={{ flex:1,minWidth:0 }}>
                                    <div style={{ fontSize:11,fontWeight:500,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap' }}>{e.nombre.split(',')[0]}</div>
                                    <div style={{ fontSize:9,color:colorHs,marginTop:2 }}>{e.hs} hs</div>
                                  </div>
                                  <span style={{ fontSize:10,padding:'1px 6px',borderRadius:3,background:ti.bg,color:ti.color,flexShrink:0,marginLeft:6 }}>{ti.key.toUpperCase()}</span>
                                </div>
                              )
                            })}
                          </div>
                        )
                      })}
                      <div style={{ padding:'8px 12px',borderTop:'0.5px solid var(--border)' }}>
                        <button className="btn btn-sm" style={{ width:'100%',justifyContent:'center',fontSize:11,background:'rgba(200,168,75,0.1)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.3)' }}
                          onClick={async () => {
                            const { data } = await fetch(`/api/admin-disponibilidad?mes=${MES}&anio=${ANIO}&lugar=${lugarDetectado}`).then(r => r.json())
                            const legajos = new Set((data||[]).map(d=>normLegajo(d.legajo)))
                            setEfDisponibles(efectivos.filter(e=>legajos.has(normLegajo(e.legajo))))
                            setModalAsignar({ legajo:'', cantidad:'', tipoTurno:TURNOS_LUGAR[0] })
                          }}>⚡ Asignar guardias rápido</button>
                      </div>
                    </div>
                  )
                })()}
              </div>
            </div>
          </div>
        )}

        {vista === 'rapida' && (() => {
          const prev = mesAnteriorDe(MES, ANIO)
          const nombrePrev = MESES_NOMBRES[prev.mes - 1] + ' ' + prev.anio
          const totalObjetivo = rapidaLista.reduce((s, i) => s + i.objetivo, 0)
          // Botones [−] [+] y resumen de ajustes: solo HIGA y desde enero 2027 (en el resto, la pantalla es la de siempre).
          const ajustable = fijaOrdinariaVigente(MES, ANIO)
          const resA = ajustable ? calcularResumenAjustes() : null
          const hayAjustes = !!resA && resA.modificados > 0
          const objDe = i => (ajustable && ajustesObj[i.legajo] != null) ? ajustesObj[i.legajo] : i.objetivo
          const COLOR_OBJ_ORIGINAL = '#EF9F27', COLOR_OBJ_MAS = '#1D9E75', COLOR_OBJ_MENOS = '#E24B4A'
          const mesPrevCorto = MESES_NOMBRES[prev.mes - 1].slice(0, 3).toLowerCase()
          const btnAjuste = { width:18, height:18, lineHeight:'16px', padding:0, borderRadius:4, border:'0.5px solid var(--border2)', background:'var(--surface2)', color:'var(--text)', fontSize:13, cursor:'pointer' }
          return (
            <div>
              <div className="panel" style={{ marginBottom:14 }}>
                <div className="panel-header" style={{ background:BG_APP }}>
                  <h3 style={{ color:COLOR_APP }}>⚡ Asignación rápida — {APP_LUGAR} · {NOMBRE_MES}</h3>
                  <span style={{ fontSize:11, color:'var(--text-muted)' }}>Iguala la cantidad de guardias de {nombrePrev}</span>
                </div>
                <div style={{ padding:14 }}>
                  {(
                    <div style={{ marginBottom:14, border:'1px solid var(--border)', borderRadius:8, overflow:'hidden', background:'rgba(255,255,255,0.02)' }}>
                      <div style={{ display:'flex', alignItems:'center', justifyContent:'space-between', padding:'8px 12px', background:'rgba(255,255,255,0.03)', cursor:'pointer' }}
                        onClick={() => setReglasModal(!reglasModal)}>
                        <span style={{ fontSize:12, fontWeight:500 }}>⚙ Reglas especiales {APP_LUGAR}</span>
                        <span style={{ fontSize:11, color:'var(--text-muted)' }}>{reglasModal ? '▲' : '▼'}</span>
                      </div>
                      {reglasModal && (
                        <div style={{ padding:12 }}>
                          <div style={{ display:'flex', gap:6, flexWrap:'wrap', marginBottom:12 }}>
                            {[
                              { key:'especiales', label:'⚙ Casos especiales', count: especiales.length, color:'#1D9E75', bg:'rgba(29,158,117,0.15)' },
                              { key:'puestoFijo', label:'📍 Puestos fijos', count: puestoFijoReglas.length, color:'#EF9F27', bg:'rgba(239,159,39,0.15)' },
                              { key:'cantidadFija', label:'🎯 Cantidad fija', count: objetivoReglas.length, color:'#AFA9EC', bg:'rgba(123,111,216,0.15)' },
                            ].map(t => (
                              <button key={t.key} className="btn btn-sm"
                                style={{ fontSize:11, background: reglasTab === t.key ? t.bg : 'transparent', color: reglasTab === t.key ? t.color : 'var(--text-muted)', border: reglasTab === t.key ? `0.5px solid ${t.color}` : '0.5px solid var(--border)' }}
                                onClick={() => setReglasTab(t.key)}>
                                {t.label} ({t.count})
                              </button>
                            ))}
                          </div>

                          {reglasTab === 'especiales' && (
                            <div>
                              <div style={{ display:'flex', flexWrap:'wrap', gap:10, marginBottom:10 }}>
                                <div style={{ flex:'1 1 240px' }}>
                                  <div style={{ fontSize:11, fontWeight:600, color:'var(--text-muted)', marginBottom:6 }}>GUARDIAS DE 24HS</div>
                                  <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                                    {especiales.filter(e => e.tipo === '24hs').length === 0 && <span style={{ fontSize:11, color:'var(--text-hint)' }}>Ninguno configurado.</span>}
                                    {especiales.filter(e => e.tipo === '24hs').map(e => {
                                      const ef = efectivos.find(x => String(x.legajo) === String(e.legajo1))
                                      return (
                                        <div key={e.id} style={{ display:'inline-flex', alignItems:'center', gap:6, padding:'4px 8px', background:'rgba(29,158,117,0.1)', border:'0.5px solid rgba(29,158,117,0.3)', borderRadius:14 }}>
                                          <span style={{ fontSize:11 }}>{(ef?.nombre || e.legajo1).split(',')[0]}</span>
                                          <button style={{ fontSize:10, color:'#F09595', background:'none', border:'none', cursor:'pointer', padding:0 }} onClick={() => quitarEspecial(e.id)}>✕</button>
                                        </div>
                                      )
                                    })}
                                  </div>
                                </div>
                                <div style={{ flex:'1 1 240px' }}>
                                  <div style={{ fontSize:11, fontWeight:600, color:'var(--text-muted)', marginBottom:6 }}>PAREJAS</div>
                                  <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                                    {especiales.filter(e => e.tipo === 'pareja').length === 0 && <span style={{ fontSize:11, color:'var(--text-hint)' }}>Ninguna configurada.</span>}
                                    {especiales.filter(e => e.tipo === 'pareja').map(e => {
                                      const ef1 = efectivos.find(x => String(x.legajo) === String(e.legajo1))
                                      const ef2 = efectivos.find(x => String(x.legajo) === String(e.legajo2))
                                      return (
                                        <div key={e.id} style={{ display:'inline-flex', alignItems:'center', gap:6, padding:'4px 8px', background:'rgba(239,159,39,0.1)', border:'0.5px solid rgba(239,159,39,0.3)', borderRadius:14 }}>
                                          <span style={{ fontSize:11 }}>{(ef1?.nombre || e.legajo1).split(',')[0]} + {(ef2?.nombre || e.legajo2).split(',')[0]}</span>
                                          <button style={{ fontSize:10, color:'#F09595', background:'none', border:'none', cursor:'pointer', padding:0 }} onClick={() => quitarEspecial(e.id)}>✕</button>
                                        </div>
                                      )
                                    })}
                                  </div>
                                </div>
                                {APP_LUGAR === 'MODULAR' && (
                                  <div style={{ flex:'1 1 240px' }}>
                                    <div style={{ fontSize:11, fontWeight:600, color:'var(--text-muted)', marginBottom:6 }}>DOBLE TURNO</div>
                                    <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                                      {especiales.filter(e => e.tipo === 'doble').length === 0 && <span style={{ fontSize:11, color:'var(--text-hint)' }}>Ninguno configurado.</span>}
                                      {especiales.filter(e => e.tipo === 'doble').map(e => {
                                        const ef = efectivos.find(x => String(x.legajo) === String(e.legajo1))
                                        return (
                                          <div key={e.id} style={{ display:'inline-flex', alignItems:'center', gap:6, padding:'4px 8px', background:'rgba(123,111,216,0.1)', border:'0.5px solid rgba(123,111,216,0.3)', borderRadius:14 }}>
                                            <span style={{ fontSize:11 }}>{(ef?.nombre || e.legajo1).split(',')[0]}</span>
                                            <button style={{ fontSize:10, color:'#F09595', background:'none', border:'none', cursor:'pointer', padding:0 }} onClick={() => quitarEspecial(e.id)}>✕</button>
                                          </div>
                                        )
                                      })}
                                    </div>
                                  </div>
                                )}
                                {especiales.filter(e => !(e.tipo === '24hs' || e.tipo === 'pareja' || (e.tipo === 'doble' && APP_LUGAR === 'MODULAR'))).length > 0 && (
                                  <div style={{ flex:'1 1 240px' }}>
                                    <div style={{ fontSize:11, fontWeight:600, color:'var(--text-muted)', marginBottom:6 }}>OTROS GUARDADOS</div>
                                    <div style={{ display:'flex', flexWrap:'wrap', gap:6 }}>
                                      {especiales.filter(e => !(e.tipo === '24hs' || e.tipo === 'pareja' || (e.tipo === 'doble' && APP_LUGAR === 'MODULAR'))).map(e => {
                                        const ef1 = efectivos.find(x => String(x.legajo) === String(e.legajo1))
                                        const ef2 = e.legajo2 ? efectivos.find(x => String(x.legajo) === String(e.legajo2)) : null
                                        return (
                                          <div key={e.id} style={{ display:'inline-flex', alignItems:'center', gap:6, padding:'4px 8px', background:'rgba(138,143,152,0.12)', border:'0.5px solid rgba(138,143,152,0.35)', borderRadius:14 }}>
                                            <span style={{ fontSize:11 }}>{(ef1?.nombre || e.legajo1 || '').split(',')[0]}{e.legajo2 ? ' + ' + (ef2?.nombre || e.legajo2).split(',')[0] : ''} · {e.tipo || 'sin tipo'}</span>
                                            <button style={{ fontSize:10, color:'#F09595', background:'none', border:'none', cursor:'pointer', padding:0 }} onClick={() => quitarEspecial(e.id)}>✕</button>
                                          </div>
                                        )
                                      })}
                                    </div>
                                  </div>
                                )}
                              </div>
                              <div style={{ paddingTop:8, borderTop:'0.5px solid var(--border)', display:'flex', flexWrap:'wrap', gap:6, alignItems:'center' }}>
                                <select value={nuevoEspecialTipo} onChange={e => { setNuevoEspecialTipo(e.target.value); setNuevoEspecialLeg1(''); setNuevoEspecialLeg2('') }}
                                  style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'var(--bg-input)', color:'var(--text)', border:'0.5px solid var(--border)', flex:'0 0 120px' }}>
                                  <option value="24hs">24hs</option>
                                  <option value="pareja">Pareja</option>
                                  {APP_LUGAR === 'MODULAR' && <option value="doble">Doble turno</option>}
                                </select>
                                <select value={nuevoEspecialLeg1} onChange={e => setNuevoEspecialLeg1(e.target.value)}
                                  style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'#ffffff', color:'#111111', border:'1px solid #aaa', flex:'1 1 200px' }}>
                                  <option value="" style={{ color:'#111', background:'#fff' }}>— Efectivo{nuevoEspecialTipo === 'pareja' ? ' 1' : ''} —</option>
                                  {[...efectivos].sort((a,b) => a.nombre.localeCompare(b.nombre)).map(e => (
                                    <option key={e.legajo} value={e.legajo} style={{ color:'#111', background:'#fff' }}>{e.nombre} · Leg. {e.legajo}</option>
                                  ))}
                                </select>
                                {nuevoEspecialTipo === 'pareja' && (
                                  <select value={nuevoEspecialLeg2} onChange={e => setNuevoEspecialLeg2(e.target.value)}
                                    style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'#ffffff', color:'#111111', border:'1px solid #aaa', flex:'1 1 200px' }}>
                                    <option value="" style={{ color:'#111', background:'#fff' }}>— Efectivo 2 —</option>
                                    {[...efectivos].sort((a,b) => a.nombre.localeCompare(b.nombre)).map(e => (
                                      <option key={e.legajo} value={e.legajo} style={{ color:'#111', background:'#fff' }}>{e.nombre} · Leg. {e.legajo}</option>
                                    ))}
                                  </select>
                                )}
                                <button className="btn btn-sm" style={{ fontSize:11, background:'rgba(29,158,117,0.15)', color:'#1D9E75', flex:'0 0 auto' }} onClick={agregarEspecial}>+ Agregar</button>
                              </div>
                            </div>
                          )}

                          {reglasTab === 'puestoFijo' && (
                            <div>
                              <p style={{ fontSize:11, color:'var(--text-muted)', marginBottom:10, lineHeight:1.5 }}>
                                Un efectivo con puesto fijo configurado nunca se asigna automáticamente en otro sector (ni en otro turno, si se especifica uno) — ni en Asignación rápida, ni en Asignar guardias rápido, ni en Completar día, ni en Generar turnos. Si no alcanza a cubrir todo el objetivo desde su puesto, el resto queda pendiente e informado, nunca se completa en otro lado.
                              </p>
                              <div style={{ display:'flex', flexWrap:'wrap', gap:6, marginBottom:10 }}>
                                {puestoFijoReglas.length === 0 && <span style={{ fontSize:11, color:'var(--text-hint)' }}>Ningún efectivo tiene puesto fijo configurado en {APP_LUGAR}.</span>}
                                {puestoFijoReglas.map(r => {
                                  const ef = efectivos.find(x => String(x.legajo) === String(r.legajo))
                                  const ti = TURNOS_INFO.find(x => x.key === r.turno)
                                  return (
                                    <div key={r.id} style={{ display:'inline-flex', alignItems:'center', gap:6, padding:'4px 8px', background:'rgba(239,159,39,0.1)', border:'0.5px solid rgba(239,159,39,0.3)', borderRadius:14 }}>
                                      <span style={{ fontSize:11 }}>{(ef?.nombre || r.legajo).split(',')[0]} — {r.sector}{ti ? ` · ${ti.label}` : ' · ambos turnos'}</span>
                                      <button style={{ fontSize:10, color:'#F09595', background:'none', border:'none', cursor:'pointer', padding:0 }} onClick={() => quitarPuestoFijo(r.id)}>✕</button>
                                    </div>
                                  )
                                })}
                              </div>
                              <div style={{ paddingTop:8, borderTop:'0.5px solid var(--border)', display:'flex', flexWrap:'wrap', gap:6, alignItems:'center' }}>
                                <select value={nuevoPuestoLeg} onChange={e => setNuevoPuestoLeg(e.target.value)}
                                  style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'#ffffff', color:'#111111', border:'1px solid #aaa', flex:'1 1 200px' }}>
                                  <option value="" style={{ color:'#111', background:'#fff' }}>— Seleccioná efectivo —</option>
                                  {[...efectivos].sort((a,b) => a.nombre.localeCompare(b.nombre)).map(e => (
                                    <option key={e.legajo} value={e.legajo} style={{ color:'#111', background:'#fff' }}>{e.nombre} · Leg. {e.legajo}</option>
                                  ))}
                                </select>
                                <select value={nuevoPuestoSector} onChange={e => setNuevoPuestoSector(e.target.value)}
                                  style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'#ffffff', color:'#111111', border:'1px solid #aaa', flex:'0 0 150px' }}>
                                  <option value="" style={{ color:'#111', background:'#fff' }}>— Sector —</option>
                                  {SECTORES_APP.map(s => (
                                    <option key={s} value={s} style={{ color:'#111', background:'#fff' }}>{s}</option>
                                  ))}
                                </select>
                                <select value={nuevoPuestoTurno} onChange={e => setNuevoPuestoTurno(e.target.value)}
                                  style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'#ffffff', color:'#111111', border:'1px solid #aaa', flex:'0 0 140px' }}>
                                  <option value="" style={{ color:'#111', background:'#fff' }}>Ambos turnos</option>
                                  {TURNOS_INFO.map(t => (
                                    <option key={t.key} value={t.key} style={{ color:'#111', background:'#fff' }}>Solo {t.label}</option>
                                  ))}
                                </select>
                                <button className="btn btn-sm" style={{ fontSize:11, background:'rgba(239,159,39,0.15)', color:'#EF9F27', flex:'0 0 auto' }} onClick={agregarPuestoFijo}>+ Configurar</button>
                              </div>
                            </div>
                          )}

                          {reglasTab === 'cantidadFija' && (
                            <div>
                              {(
                                <div style={{ marginBottom:10 }}>
<p style={{ fontSize:11, color:'var(--text-muted)', marginBottom:8, lineHeight:1.5 }}>
                                    Fija el total de guardias del mes para un efectivo. Reemplaza la cantidad de {nombrePrev}: nunca se suma ni se resta, y queda guardada para todos los meses siguientes hasta que la quites.
                                  </p>
                                  <div style={{ display:'flex', flexDirection:'column', gap:6, marginBottom:4 }}>
                                    {[
                                      { key:'ordinaria', titulo:'Cantidad fija ordinaria', txt:'Desde enero 2027. Solo cambia el número objetivo de este destino. No tiene prioridad, no habilita excepciones de descanso y no obliga a completar: si un mes no alcanza, quedan pendientes y el mes siguiente conserva el mismo objetivo.' },
                                      { key:'especial', titulo:'Cantidad fija especial', txt:'La de siempre: va primero en el reparto y, si no llega al número, puede recibir guardias sin el descanso de 12 hs (queda avisado al final).' },
                                    ].map(o => (
                                      <label key={o.key} style={{ display:'flex', gap:8, alignItems:'flex-start', padding:'6px 8px', borderRadius:6, cursor:'pointer', border: nuevoObjetivoModalidad === o.key ? '0.5px solid #AFA9EC' : '0.5px solid var(--border)', background: nuevoObjetivoModalidad === o.key ? 'rgba(123,111,216,0.10)' : 'transparent' }}>
                                        <input type="radio" name="modalidadFija" checked={nuevoObjetivoModalidad === o.key} onChange={() => setNuevoObjetivoModalidad(o.key)} style={{ marginTop:2 }} />
                                        <span style={{ fontSize:11, lineHeight:1.45 }}><b>{o.titulo}</b>{o.key === 'ordinaria' ? ' (predeterminada)' : ''}<br /><span style={{ color:'var(--text-muted)' }}>{o.txt}</span></span>
                                      </label>
                                    ))}
                                  </div>
                                </div>
                              )}
                              <div style={{ display:'flex', flexWrap:'wrap', gap:6, marginBottom:10 }}>
                                {objetivoReglas.length === 0 && <span style={{ fontSize:11, color:'var(--text-hint)' }}>Ningún efectivo tiene cantidad fija configurada en {APP_LUGAR}.</span>}
                                {objetivoReglas.map(r => {
                                  const ef = efectivos.find(x => String(x.legajo) === String(r.legajo))
                                  return (
                                    <div key={r.id} style={{ display:'inline-flex', alignItems:'center', gap:6, padding:'4px 8px', background:'rgba(123,111,216,0.1)', border:'0.5px solid rgba(123,111,216,0.3)', borderRadius:14 }}>
                                      <span style={{ fontSize:11 }}>{(ef?.nombre || r.legajo).split(',')[0]} — {r.cantidad} guardias{esFijaOrdinaria(r) ? ' · ordinaria' : ' · especial'}</span>
                                      <button style={{ fontSize:10, color:'#F09595', background:'none', border:'none', cursor:'pointer', padding:0 }} onClick={() => quitarObjetivoFijo(r.id)}>✕</button>
                                    </div>
                                  )
                                })}
                              </div>
                              <div style={{ paddingTop:8, borderTop:'0.5px solid var(--border)', display:'flex', flexWrap:'wrap', gap:6, alignItems:'center' }}>
                                <select value={nuevoObjetivoLeg} onChange={e => setNuevoObjetivoLeg(e.target.value)}
                                  style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'#ffffff', color:'#111111', border:'1px solid #aaa', flex:'1 1 200px' }}>
                                  <option value="" style={{ color:'#111', background:'#fff' }}>— Seleccioná efectivo —</option>
                                  {[...efectivos].sort((a,b) => a.nombre.localeCompare(b.nombre)).map(e => (
                                    <option key={e.legajo} value={e.legajo} style={{ color:'#111', background:'#fff' }}>{e.nombre} · Leg. {e.legajo}</option>
                                  ))}
                                </select>
                                <input type="number" min={nuevoObjetivoModalidad === 'ordinaria' ? 0 : 1} max={nuevoObjetivoModalidad === 'ordinaria' ? MAX_OBJETIVO : undefined} placeholder="Cantidad" value={nuevoObjetivoCantidad} onChange={e => setNuevoObjetivoCantidad(e.target.value)}
                                  style={{ fontSize:11, padding:'4px 6px', borderRadius:6, background:'#ffffff', color:'#111111', border:'1px solid #aaa', flex:'0 0 90px' }} />
                                <button className="btn btn-sm" style={{ fontSize:11, background:'rgba(123,111,216,0.15)', color:'#AFA9EC', flex:'0 0 auto' }} onClick={agregarObjetivoFijo}>+ Configurar</button>
                              </div>
                              {objetivoConfirm && (
                                <div style={{ position:'fixed',inset:0,background:'rgba(0,0,0,0.6)',zIndex:60,display:'flex',alignItems:'center',justifyContent:'center',padding:20 }}>
                                  <div style={{ background:'#1a1f2e', border:'1px solid var(--border)', borderRadius:10, padding:18, width:'100%', maxWidth:440, maxHeight:'90vh', overflowY:'auto' }}>
                                    <div style={{ fontSize:14, fontWeight:600, marginBottom:4 }}>Confirmar cantidad fija — {APP_LUGAR}</div>
                                    <div style={{ fontSize:11, color:'var(--text-muted)', marginBottom:12 }}>Todavía no se guardó nada.</div>
                                    <table style={{ width:'100%', fontSize:12 }}>
                                      <tbody>
                                        <tr><td style={{ color:'var(--text-muted)', padding:'3px 0' }}>Efectivo</td><td style={{ fontWeight:500 }}>{objetivoConfirm.nombre}</td></tr>
                                        <tr><td style={{ color:'var(--text-muted)', padding:'3px 0' }}>Legajo</td><td>{objetivoConfirm.leg}</td></tr>
                                        <tr><td style={{ color:'var(--text-muted)', padding:'3px 0' }}>Destino</td><td style={{ fontWeight:500 }}>{APP_LUGAR}</td></tr>
                                        <tr><td style={{ color:'var(--text-muted)', padding:'3px 0' }}>Modalidad</td><td style={{ fontWeight:500, color:'#AFA9EC' }}>{objetivoConfirm.modalidad === 'ordinaria' ? 'Cantidad fija ordinaria' : 'Cantidad fija especial'}</td></tr>
                                        <tr><td style={{ color:'var(--text-muted)', padding:'3px 0' }}>Cantidad anterior</td><td>{objetivoConfirm.anterior} guardias <span style={{ fontSize:10, color:'var(--text-hint)' }}>({objetivoConfirm.origen})</span></td></tr>
                                        <tr><td style={{ color:'var(--text-muted)', padding:'3px 0' }}>Nueva cantidad</td><td style={{ fontWeight:600 }}>{objetivoConfirm.cant} guardias</td></tr>
                                        <tr><td style={{ color:'var(--text-muted)', padding:'3px 0' }}>Diferencia</td><td style={{ fontWeight:600, color: objetivoConfirm.dif > 0 ? '#1D9E75' : objetivoConfirm.dif < 0 ? '#EF9F27' : 'var(--text)' }}>{objetivoConfirm.dif > 0 ? '+' : ''}{objetivoConfirm.dif} guardia{Math.abs(objetivoConfirm.dif) === 1 ? '' : 's'} · {objetivoConfirm.difHoras > 0 ? '+' : ''}{objetivoConfirm.difHoras} hs</td></tr>
                                      </tbody>
                                    </table>
                                    {objetivoConfirm.avisos.length > 0 && (
                                      <div style={{ marginTop:10, padding:'8px 10px', borderRadius:6, background:'rgba(239,159,39,0.12)', border:'0.5px solid rgba(239,159,39,0.4)', fontSize:11, lineHeight:1.5 }}>
                                        <b style={{ color:'#EF9F27' }}>Para tener en cuenta antes de guardar:</b>
                                        {objetivoConfirm.avisos.map((a, i) => <div key={i} style={{ marginTop:4 }}>• {a}</div>)}
                                      </div>
                                    )}
                                    <div style={{ display:'flex', gap:8, justifyContent:'flex-end', marginTop:14 }}>
                                      <button className="btn btn-sm" onClick={() => setObjetivoConfirm(null)}>Cancelar</button>
                                      <button className="btn btn-sm btn-primary" onClick={confirmarObjetivoFijo}>Confirmar</button>
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  )}
                  {objetivoDuplicados.length > 0 && (
                    <div className="alert alert-warn" style={{ marginBottom:10, fontSize:12 }}>
                      ⚠ Hay {objetivoDuplicados.length} efectivo(s) con MÁS DE UNA cantidad fija activa en {APP_LUGAR} (duplicado anterior): {objetivoDuplicados.map(d => nombreCortoDe(d.legajo) + ' (' + d.legajo + ')').join(', ')}. No se corrigió ni se borró nada; el guardado de ajustes para ellos queda bloqueado hasta que se revise.
                    </div>
                  )}
                  <p style={{ fontSize:12, color:'var(--text-muted)', marginBottom:12, lineHeight:1.5 }}>
                    Toma a cada efectivo que <b>cargó disponibilidad este mes</b> y que <b>tuvo guardias en {nombrePrev}</b> (o tiene una <b>cantidad fija</b> configurada), y le asigna esa cantidad usando su disponibilidad actual. Respeta descanso 12hs, reparto espaciado y tope 180hs. Nunca asigna fuera de la disponibilidad cargada.
                  </p>
                  <div style={{ display:'flex', gap:8, flexWrap:'wrap', marginBottom:12 }}>
                    <button className="btn btn-sm" disabled={rapidaProcesando || rapidaLista.length === 0 || hayAjustes}
                      title={hayAjustes ? 'Confirmá o cancelá los ajustes pendientes antes de asignar' : undefined}
                      style={{ background:'rgba(29,158,117,0.15)', color:'#1D9E75', border:'0.5px solid rgba(29,158,117,0.4)' }}
                      onClick={asignarTodosRapida}>
                      {rapidaProcesando ? 'Procesando…' : `⚡ Asignar todos (${rapidaLista.length})`}
                    </button>
                    <button className="btn btn-sm" disabled={rapidaProcesando}
                      style={{ color:'#F09595', borderColor:'rgba(240,149,149,0.3)' }}
                      onClick={borrarRapida}>
                      🗑 Borrar guardias de {APP_LUGAR} · {NOMBRE_MES_SOLO}
                    </button>
                    <button className="btn btn-sm" disabled={rapidaProcesando} onClick={cargarRapida}>↻ Actualizar</button>
                    <button className="btn btn-sm" disabled={rapidaProcesando || revisandoCruces} onClick={revisarCruces}>{revisandoCruces ? 'Revisando…' : '⚠ Revisar cruces'}</button>
                    {informeVigia && (() => {
                      const q = String(informeVigia.filtro || '').trim().toLowerCase()
                      const filas = informeVigia.filas.filter(f => !q || f.nombre.toLowerCase().includes(q) || f.legajo.toLowerCase().includes(q))
                      const nInc = informeVigia.filas.filter(f => f.estado === 'INCOMPATIBLE').length
                      return (
                        <div style={{ position:'fixed', inset:0, zIndex:70, background:'rgba(0,0,0,0.65)', display:'flex', alignItems:'center', justifyContent:'center', padding:16 }}>
                          <div data-testid="informe-vigia" style={{ background:'var(--surface)', border:'0.5px solid var(--border2)', borderRadius:10, padding:18, width:'min(1100px,100%)', maxHeight:'90vh', overflowY:'auto' }}>
                            <h3 style={{ fontSize:15, marginBottom:4 }}>👁 Informe del vigía entre destinos — {informeVigia.mes}</h3>
                            <p style={{ fontSize:11, color:'var(--text-muted)', marginBottom:8 }}>Muestra, por efectivo y fecha, las guardias que coinciden en distintos destinos (HIGA, UPA, MODULAR), incluidas las noches que empiezan el día anterior. Una coincidencia COMPATIBLE es solo informativa; INCOMPATIBLE indica superposición, más de 24 hs seguidas, falta de descanso o más de 180 hs en el mes. No modifica ninguna guardia.</p>
                            <div style={{ display:'flex', gap:12, alignItems:'center', marginBottom:8, flexWrap:'wrap' }}>
                              <span style={{ fontSize:12 }}><b>{informeVigia.filas.length}</b> coincidencia(s) · <b style={{ color:'#1D9E75' }}>{informeVigia.filas.length - nInc} compatibles</b> · <b style={{ color: nInc ? '#E24B4A' : 'var(--text-muted)' }}>{nInc} incompatibles</b></span>
                              <input type="text" placeholder="Buscar por nombre o legajo" value={informeVigia.filtro} onChange={e => setInformeVigia({ ...informeVigia, filtro: e.target.value })} style={{ fontSize:12, padding:'4px 8px', minWidth:220 }} />
                              <button className="btn btn-sm" style={{ marginLeft:'auto' }} onClick={() => setInformeVigia(null)}>Cerrar</button>
                            </div>
                            {filas.length === 0
                              ? <p style={{ fontSize:12, color:'var(--text-muted)' }}>{informeVigia.filas.length === 0 ? `✓ Sin coincidencias entre destinos en ${informeVigia.mes}.` : 'Ninguna coincidencia con esa búsqueda.'}</p>
                              : (
                                <table style={{ width:'100%', fontSize:11 }}>
                                  <thead><tr><th style={{ textAlign:'left' }}>Efectivo</th><th>Legajo</th><th>Fecha</th><th>Destinos</th><th style={{ textAlign:'left' }}>Horarios</th><th>Hs seguidas</th><th>Hs del mes</th><th>Estado</th><th style={{ textAlign:'left' }}>Motivo</th></tr></thead>
                                  <tbody>
                                    {filas.map((f, ix) => (
                                      <tr key={f.legajo + '-' + f.dia + '-' + ix}>
                                        <td>{f.nombre || '—'}</td><td style={{ textAlign:'center' }}>{f.legajo}</td><td style={{ textAlign:'center' }}>{f.fecha}</td>
                                        <td style={{ textAlign:'center' }}>{f.destinos}</td><td>{f.horarios}</td>
                                        <td style={{ textAlign:'center' }}>{f.horasSeguidas}</td><td style={{ textAlign:'center' }}>{f.horasMes}</td>
                                        <td style={{ textAlign:'center', fontWeight:600, color: f.estado === 'COMPATIBLE' ? '#1D9E75' : '#E24B4A' }}>{f.estado}</td>
                                        <td style={{ color:'#F09595' }}>{f.motivo}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                          </div>
                        </div>
                      )
                    })()}
                  </div>
                  {rapidaMsg && <div className="alert alert-ok" style={{ marginBottom:10 }}>{rapidaMsg}</div>}
                  {rapidaCargando ? (
                    <div style={{ padding:'20px 0', textAlign:'center', color:'var(--text-muted)', fontSize:12 }}>Cargando…</div>
                  ) : rapidaLista.length === 0 ? (
                    <div className="alert alert-warn">No hay efectivos que cumplan: deben haber cargado disponibilidad en {NOMBRE_MES} y tener guardias en {nombrePrev}.</div>
                  ) : (
                    <div style={{ overflowX:'auto' }}>
                      <table>
                        <thead>
                          <tr>
                            <th style={{ width:36, textAlign:'center' }}>N°</th>
                            <th style={{ width:50, textAlign:'center' }}>24hs</th>
                            {APP_LUGAR === 'MODULAR' && <th style={{ width:60, textAlign:'center' }}>Doble</th>}
                            <th>Efectivo</th>
                            <th style={{ width:ajustable ? 150 : 110, textAlign:'center' }}>{ajustable ? `Objetivo ${NOMBRE_MES_SOLO}` : nombrePrev}</th>
                            <th style={{ width:110, textAlign:'center' }}>Este mes</th>
                            <th style={{ width:90, textAlign:'center' }}>Estado</th>
                            <th style={{ width:90 }}></th>
                          </tr>
                        </thead>
                        <tbody>
                          {rapidaLista.map((i, idx) => {
                            const obj = objDe(i)
                            const completo = i.yaAsignadas >= obj
                            const deMasN = i.yaAsignadas - obj
                            const difObj = obj - i.objetivo
                            const colorObj = difObj > 0 ? COLOR_OBJ_MAS : difObj < 0 ? COLOR_OBJ_MENOS : COLOR_OBJ_ORIGINAL
                            const bloqueado = i.objetivoFijo || i.referenciaTemporal
                            return (
                              <tr key={i.legajo}>
                                <td style={{ textAlign:'center', fontSize:11, color:'var(--text-muted)' }}>{idx + 1}</td>
                                <td style={{ textAlign:'center' }}>
                                  <input type="checkbox" checked={rapida24hs.has(i.legajo)} disabled={rapidaProcesando}
                                    onChange={() => setRapida24hs(prev => {
                                      const next = new Set(prev)
                                      next.has(i.legajo) ? next.delete(i.legajo) : next.add(i.legajo)
                                      return next
                                    })}
                                    title="Cargar guardias de 24hs (día completo) a este efectivo" />
                                </td>
                                {APP_LUGAR === 'MODULAR' && (
                                  <td style={{ textAlign:'center' }}>
                                    <input type="checkbox" checked={rapidaDoble.has(i.legajo)} disabled={rapidaProcesando}
                                      onChange={() => setRapidaDoble(prev => {
                                        const next = new Set(prev)
                                        next.has(i.legajo) ? next.delete(i.legajo) : next.add(i.legajo)
                                        return next
                                      })}
                                      title="Cargar doble turno (Mañana+Tarde o Tarde+Noche, 16hs) a este efectivo" />
                                  </td>
                                )}
                                <td>
                                  <div style={{ fontSize:12, fontWeight:500 }}>{i.nombre}</div>
                                  <div style={{ fontSize:10, color:'var(--text-muted)' }}>Leg. {i.legajo}</div>
                                </td>
                                <td style={{ textAlign:'center', fontWeight:500, color: ajustable ? colorObj : COLOR_APP }}>
                                  {ajustable ? (
                                    <div style={{ display:'inline-flex', alignItems:'center', gap:5 }}>
                                      <button type="button" style={{ ...btnAjuste, opacity: (bloqueado || obj <= 0) ? 0.35 : 1 }} disabled={!bloqueado && (obj <= 0 || ajustesGuardando)}
                                        title={i.objetivoFijo ? 'Tiene cantidad fija ESPECIAL: no se modifica con estos botones' : 'Descontar una guardia del objetivo'}
                                        onClick={() => ajustarObjetivo(i, -1)}>−</button>
                                      <span style={{ minWidth:20, display:'inline-block' }}>{obj}</span>
                                      <button type="button" style={{ ...btnAjuste, opacity: (bloqueado || obj >= MAX_OBJETIVO) ? 0.35 : 1 }} disabled={!bloqueado && (obj >= MAX_OBJETIVO || ajustesGuardando)}
                                        title={i.objetivoFijo ? 'Tiene cantidad fija ESPECIAL: no se modifica con estos botones' : obj >= MAX_OBJETIVO ? `Máximo ${MAX_OBJETIVO} guardias (180 hs)` : 'Agregar una guardia al objetivo'}
                                        onClick={() => ajustarObjetivo(i, 1)}>+</button>
                                    </div>
                                  ) : i.objetivo}
                                  {ajustable && difObj !== 0 && (
                                    <div style={{ fontSize:10, fontWeight:600, color:colorObj }}>
                                      {i.objetivo} → {obj} ({difObj > 0 ? '+' : '−'}{Math.abs(difObj)})
                                      <button type="button" onClick={() => deshacerAjuste(i.legajo)} title="Deshacer este cambio pendiente" style={{ marginLeft:4, background:'none', border:'none', color:'var(--text-muted)', cursor:'pointer', fontSize:11, padding:0 }}>↺</button>
                                    </div>
                                  )}
                                  {ajustable && <div style={{ fontSize:9, color:'var(--text-hint)', fontWeight:400 }} title={`Guardias que realizó en ${nombrePrev} (dato histórico, no se modifica)`}>hizo {i.hechasPrev} en {mesPrevCorto}</div>}
                                  {i.objetivoFijo && <div style={{ fontSize:9, color:'#AFA9EC', fontWeight:400 }}>🎯 fijo</div>}
                                  {i.objetivoOrdinario && <div style={{ fontSize:9, color:'#7fd1c1', fontWeight:400 }}>📌 fija ordinaria</div>}
                                  {i.referenciaTemporal && <div style={{ fontSize:9, color:'#ffd77a', fontWeight:400 }}>⭐ referencia {i.objetivo}</div>}
                                </td>
                                <td style={{ textAlign:'center', fontWeight:500, color: deMasN > 0 ? '#5B9BF0' : completo ? '#1D9E75' : i.yaAsignadas > 0 ? '#EF9F27' : 'var(--text-muted)' }}>{i.yaAsignadas}</td>
                                <td style={{ textAlign:'center' }}>
                                  {deMasN > 0
                                    ? <span style={{ fontSize:10, color:'#5B9BF0', fontWeight:600 }}>➕ {deMasN} de más</span>
                                    : completo
                                    ? <span style={{ fontSize:10, color:'#1D9E75', fontWeight:500 }}>✓ Completo</span>
                                    : <span style={{ fontSize:10, color:'#EF9F27' }}>Faltan {obj - i.yaAsignadas}</span>}
                                </td>
                                <td>
                                  <button className="btn btn-sm" disabled={rapidaProcesando || hayAjustes}
                                    title={hayAjustes ? 'Confirmá o cancelá los ajustes pendientes antes de asignar' : undefined}
                                    style={{ fontSize:10, padding:'2px 8px', background:'rgba(200,168,75,0.12)', color:'#c8a84b', border:'0.5px solid rgba(200,168,75,0.4)' }}
                                    onClick={() => asignarUnoRapida(i)}>Asignar</button>
                                </td>
                              </tr>
                            )
                          })}
                          <tr style={{ background:'rgba(255,255,255,0.02)' }}>
                            <td></td>
                            <td></td>
                            {APP_LUGAR === 'MODULAR' && <td></td>}
                            <td style={{ fontWeight:500 }}>Total ({rapidaLista.length})</td>
                            <td style={{ textAlign:'center', fontWeight:600, color: hayAjustes ? (resA.balance > 0 ? COLOR_OBJ_MAS : resA.balance < 0 ? COLOR_OBJ_MENOS : COLOR_OBJ_ORIGINAL) : COLOR_APP }}>{hayAjustes ? resA.nuevo : totalObjetivo}</td>
                            <td style={{ textAlign:'center', fontWeight:600 }}>{rapidaLista.reduce((u, x) => u + x.yaAsignadas, 0)}</td>
                            <td colSpan={2} style={{ fontSize:10, color:'#5B9BF0' }}>{(() => { const n = rapidaLista.filter(x => x.yaAsignadas > objDe(x)); return n.length ? `➕ ${n.length} con guardias de más (${n.reduce((u, x) => u + x.yaAsignadas - objDe(x), 0)})` : '' })()}</td>
                          </tr>
                        </tbody>
                      </table>
                      {ajustable && (
                        <div data-testid="resumen-ajustes" style={{ margin:'10px 12px 4px', padding:'10px 12px', borderRadius:8, background:'var(--surface2)', border:'0.5px solid var(--border2)' }}>
                          <div style={{ display:'flex', flexWrap:'wrap', gap:'6px 22px', fontSize:12 }}>
                            <span>Objetivo original: <b style={{ color:COLOR_OBJ_ORIGINAL }}>{resA.orig}</b></span>
                            <span>Objetivo nuevo: <b style={{ color: resA.balance > 0 ? COLOR_OBJ_MAS : resA.balance < 0 ? COLOR_OBJ_MENOS : COLOR_OBJ_ORIGINAL }}>{resA.nuevo}</b></span>
                            <span>Efectivos modificados: <b>{resA.modificados}</b></span>
                            <span>Guardias agregadas: <b style={{ color:COLOR_OBJ_MAS }}>+{resA.agregadas}</b></span>
                            <span>Guardias descontadas: <b style={{ color:COLOR_OBJ_MENOS }}>−{resA.descontadas}</b></span>
                            <span>Balance final: <b>{resA.balance > 0 ? '+' : resA.balance < 0 ? '−' : ''}{Math.abs(resA.balance)} guardias · {resA.balanceHoras > 0 ? '+' : resA.balanceHoras < 0 ? '−' : ''}{Math.abs(resA.balanceHoras)} hs</b></span>
                            <span>Capacidad teórica del mes: <b>{resA.capacidad}</b> guardias <span style={{ color:'var(--text-muted)' }}>({resA.lugaresPorDia} puestos por día × {resA.diasMes} días)</span></span>
                            <span>Diferencia capacidad − objetivos: <b style={{ color: resA.margen >= 0 ? 'inherit' : COLOR_OBJ_MENOS }}>{resA.margen >= 0 ? '+' : '−'}{Math.abs(resA.margen)}</b> <span style={{ color:'var(--text-muted)' }}>({resA.margen >= 0 ? 'lugares teóricos sin objetivo' : 'el objetivo supera la capacidad'}; no es la disponibilidad real del personal)</span></span>
                          </div>
                          {resA.margen < 0 && <div style={{ marginTop:6, fontSize:11, color:'#EF9F27' }}>⚠ La suma de objetivos supera los lugares disponibles: aunque todos tuvieran disponibilidad, no podrían completarse todas las guardias.</div>}
                          <div style={{ display:'flex', gap:8, marginTop:10, alignItems:'center', flexWrap:'wrap' }}>
                            <button className="btn btn-sm btn-primary" disabled={!hayAjustes || ajustesGuardando || rapidaProcesando || objetivoDuplicados.length > 0} onClick={abrirConfirmarAjustes}>Confirmar ajustes</button>
                            <button className="btn btn-sm" disabled={!hayAjustes || ajustesGuardando} onClick={cancelarAjustes}>Cancelar ajustes</button>
                            <span style={{ fontSize:10, color:'var(--text-muted)' }}>{hayAjustes ? 'Cambios pendientes: todavía no se guardó nada. Estos botones solo cambian el objetivo del mes: no asignan ni quitan guardias.' : 'Usá [−] [+] para ajustar el objetivo de cada efectivo. Máximo ' + MAX_OBJETIVO + ' guardias (180 hs).'}</span>
                          </div>
                        </div>
                      )}
                      {ajustable && ajustesConfirm && (
                        <div style={{ position:'fixed', inset:0, zIndex:60, background:'rgba(0,0,0,0.6)', display:'flex', alignItems:'center', justifyContent:'center', padding:16 }}>
                          <div data-testid="modal-ajustes" style={{ background:'var(--surface)', border:'0.5px solid var(--border2)', borderRadius:10, padding:18, width:'min(720px,100%)', maxHeight:'88vh', overflowY:'auto' }}>
                            <h3 style={{ fontSize:15, marginBottom:6 }}>Confirmar ajustes de objetivo — {NOMBRE_MES_SOLO} {ANIO}</h3>
                            <p style={{ fontSize:11, color:'var(--text-muted)', marginBottom:10 }}>Destino: <b>{APP_LUGAR}</b>. Se guardan como cantidad fija <b>ordinaria</b> permanente de este destino (los otros destinos no cambian). Se guardan todos juntos o ninguno. No se asigna ni se quita ninguna guardia.</p>
                            <table style={{ width:'100%', fontSize:12 }}>
                              <thead><tr><th style={{ textAlign:'left' }}>Efectivo</th><th>Legajo</th><th>Destino</th><th>Antes</th><th>Nueva</th><th>Diferencia</th><th>Horas</th></tr></thead>
                              <tbody>
                                {ajustesConfirm.filas.map(f => (
                                  <React.Fragment key={f.legajo}>
                                    <tr>
                                      <td>{f.nombre}</td><td style={{ textAlign:'center' }}>{f.legajo}</td><td style={{ textAlign:'center' }}>{APP_LUGAR}</td>
                                      <td style={{ textAlign:'center' }}>{f.objetivo}</td>
                                      <td style={{ textAlign:'center', fontWeight:600 }}>{f.nuevo}</td>
                                      <td style={{ textAlign:'center', fontWeight:600, color: f.dif > 0 ? COLOR_OBJ_MAS : COLOR_OBJ_MENOS }}>{f.dif > 0 ? '+' : '−'}{Math.abs(f.dif)}</td>
                                      <td style={{ textAlign:'center', color: f.dif > 0 ? COLOR_OBJ_MAS : COLOR_OBJ_MENOS }}>{f.dif > 0 ? '+' : '−'}{Math.abs(f.difHoras)} hs</td>
                                    </tr>
                                    {f.obs.length > 0 && <tr><td colSpan={7} style={{ fontSize:10, color:'#EF9F27', paddingBottom:4 }}>{f.obs.map((o, k) => <div key={k}>⚠ {o}</div>)}</td></tr>}
                                  </React.Fragment>
                                ))}
                              </tbody>
                            </table>
                            <div style={{ marginTop:10, fontSize:12 }}>
                              Total: {ajustesConfirm.orig} → <b>{ajustesConfirm.nuevo}</b> · {ajustesConfirm.modificados} modificado{ajustesConfirm.modificados === 1 ? '' : 's'} · +{ajustesConfirm.agregadas} / −{ajustesConfirm.descontadas} · balance <b>{ajustesConfirm.balance > 0 ? '+' : ajustesConfirm.balance < 0 ? '−' : ''}{Math.abs(ajustesConfirm.balance)} guardias ({ajustesConfirm.balanceHoras > 0 ? '+' : ajustesConfirm.balanceHoras < 0 ? '−' : ''}{Math.abs(ajustesConfirm.balanceHoras)} hs)</b>
                            </div>
                            <div style={{ display:'flex', gap:8, justifyContent:'flex-end', marginTop:14 }}>
                              <button className="btn btn-sm" disabled={ajustesGuardando} onClick={() => setAjustesConfirm(null)}>Volver</button>
                              <button className="btn btn-sm btn-primary" disabled={ajustesGuardando} onClick={guardarAjustes}>{ajustesGuardando ? 'Guardando…' : 'Guardar definitivamente'}</button>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
              {nuevosReferencia != null && (
                <div className="panel">
                  <div style={{ padding:'10px 14px', display:'flex', flexWrap:'wrap', alignItems:'center', gap:10, fontSize:12 }}>
                    <span style={{ color:'#ffd77a' }}>⭐ {rapidaLista.filter(x => x.referenciaTemporal).length} efectivo(s) sin guardias el mes anterior están incluidos en la lista con {nuevosReferencia} guardias de referencia (total del mes). Es solo en esta pantalla: no se guardó ninguna regla, y si recargás la página vuelven a quedar afuera.</span>
                    <button className="btn btn-sm" disabled={rapidaProcesando}
                      style={{ fontSize:11, padding:'3px 10px' }}
                      onClick={async () => { setNuevosReferencia(null); await cargarRapida(null) }}>Quitar de la lista</button>
                  </div>
                </div>
              )}
              {rapidaNuevos.length > 0 && (
                <div className="panel">
                  <div className="panel-header">
                    <h3>Sin guardias el mes anterior — {rapidaNuevos.length}</h3>
                    <span style={{ fontSize:11, color:'var(--text-muted)' }}>Cargaron disponibilidad este mes pero no tienen número de referencia — poné cantidad y turno y asigná directo, o configurá una "Cantidad fija" en Reglas especiales</span>
                  </div>
                  <div style={{ padding:'10px 14px', display:'flex', flexWrap:'wrap', alignItems:'center', gap:8, borderBottom:'0.5px solid var(--border)' }}>
                    <span style={{ fontSize:12 }}>Incluir a los {rapidaNuevos.length} en la lista de <b>Asignar todos</b> con</span>
                    <input type="number" min="1" max="31" value={refNuevosInput}
                      onChange={e => setRefNuevosInput(e.target.value)}
                      style={{ width:52, padding:'4px 6px', fontSize:12, border:'0.5px solid var(--border)', borderRadius:6, background:'var(--surface)', color:'var(--text)', outline:'none' }} />
                    <span style={{ fontSize:12 }}>guardias de referencia (total del mes)</span>
                    <button className="btn btn-sm" disabled={rapidaProcesando || !(parseInt(refNuevosInput, 10) > 0)}
                      style={{ fontSize:11, padding:'4px 12px', background:'rgba(200,168,75,0.12)', color:'#c8a84b', border:'0.5px solid rgba(200,168,75,0.4)', whiteSpace:'nowrap' }}
                      onClick={async () => {
                        const n = parseInt(refNuevosInput, 10)
                        if (!(n > 0)) return
                        if (!confirm(`¿Incluir a ${rapidaNuevos.length} efectivo(s) en la lista con ${n} guardias de referencia?\n\nSolo los suma a la lista: todavía no se asigna nada. Después usás "Asignar todos" como siempre.`)) return
                        setNuevosReferencia(n)
                        await cargarRapida(n)
                      }}>Incluir a todos</button>
                  </div>
                  <div style={{ padding:14, display:'grid', gridTemplateColumns:'repeat(auto-fill,minmax(220px,1fr))', gap:8 }}>
                    {rapidaNuevos.map(n => {
                      const campo = camposRapidaNuevos[n.legajo] || { cantidad: '', tipoTurno: TURNOS_LUGAR[0] }
                      return (
                        <div key={n.legajo} style={{ padding:'8px 10px', border:'0.5px solid var(--border)', borderRadius:8, background:'var(--surface2)' }}>
                          <div style={{ fontSize:12, fontWeight:500 }}>{n.nombre}</div>
                          <div style={{ fontSize:10, color:'var(--text-muted)', marginBottom:6 }}>Leg. {n.legajo}</div>
                          <div style={{ display:'flex', gap:4 }}>
                            <input type="number" min="1" max="31" value={campo.cantidad}
                              onChange={e => setCamposRapidaNuevos(prev => ({ ...prev, [n.legajo]: { ...campo, cantidad: parseInt(e.target.value) || '' } }))}
                              placeholder={(Number(ANIO) > 2026 || (Number(ANIO) === 2026 && Number(MES) >= 12)) ? 'Total' : 'Cant.'} title={(Number(ANIO) > 2026 || (Number(ANIO) === 2026 && Number(MES) >= 12)) ? 'Total de guardias en el mes (incluye las que ya tiene)' : 'Cantidad de guardias'}
                              style={{ width:48, padding:'4px 6px', fontSize:11, border:'0.5px solid var(--border)', borderRadius:6, background:'var(--surface)', color:'var(--text)', outline:'none' }} />
                            <select value={campo.tipoTurno} title="Tipo de turno"
                              onChange={e => setCamposRapidaNuevos(prev => ({ ...prev, [n.legajo]: { ...campo, tipoTurno: e.target.value } }))}
                              style={{ flex:'1 1 0%', minWidth:0, padding:'4px 4px', fontSize:11, border:'0.5px solid var(--border)', borderRadius:6, background:'var(--surface)', color:'var(--text)', outline:'none' }}>
                              {TURNOS_INFO.map(ti => <option key={ti.key} value={ti.key}>{ti.label}</option>)}
                              <option value="mixto">Mixto</option>
                              <option value="doble">Todos</option>
                            </select>
                            <button className="btn btn-sm" disabled={!campo.cantidad || asignando}
                              style={{ fontSize:10, padding:'4px 8px', background:'rgba(200,168,75,0.12)', color:'#c8a84b', border:'0.5px solid rgba(200,168,75,0.4)', whiteSpace:'nowrap' }}
                              onClick={async () => {
                                await asignarGuardiasAuto(n.legajo, campo.cantidad, campo.tipoTurno)
                                // asignarGuardiasAuto ya refresca turnos/horas (cargarTodo), pero no
                                // esta lista propia — se refresca acá para que, si quedó cubierto,
                                // la tarjeta deje de aparecer (mismo patrón que el resto de "rápida").
                                await cargarRapida()
                                setCamposRapidaNuevos(prev => ({ ...prev, [n.legajo]: { cantidad: '', tipoTurno: campo.tipoTurno } }))
                              }}>
                              Asignar
                            </button>
                          </div>
                          {/* Detalle compacto de lo asignado a este efectivo en el mes: se actualiza solo al asignar */}
                          {(() => {
                            const mias = (turnos[n.legajo] || []).slice().sort((x, y) => parseInt(x.dia) - parseInt(y.dia))
                            if (mias.length === 0) return null
                            const porTurno = {}
                            mias.forEach(t => { (porTurno[t.turno] = porTurno[t.turno] || []).push(t) })
                            return (
                              <div style={{ marginTop:4, fontSize:10, color:'var(--text-hint)', lineHeight:1.4 }}>
                                <span style={{ color:'#1D9E75', fontWeight:600 }}>✓ {mias.length}</span>
                                {Object.keys(porTurno).map(k => {
                                  const ti = TURNOS_INFO.find(x => x.key === k)
                                  return (
                                    <span key={k} style={{ marginLeft:6 }}>
                                      <span style={{ color: ti?.color || 'inherit' }}>{ti?.label ? ti.label.split(' ')[0] : k}</span>
                                      {': '}
                                      {porTurno[k].map((t, i) => (
                                        <span key={i} title={t.sector}>{i > 0 ? ', ' : ''}{t.dia}</span>
                                      ))}
                                    </span>
                                  )
                                })}
                              </div>
                            )
                          })()}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )
        })()}

        {vista === 'buscarLegajo' && (
          <div style={{ padding: 16, maxWidth: 700 }}>
            <div style={{ fontSize: 13, color: '#8b90a0', marginBottom: 12 }}>
              Buscá un legajo y vas a ver su nombre y TODAS las guardias que tiene asignadas este mes ({NOMBRE_MES}), sumando HIGA, UPA y MODULAR — sin importar en qué sitio estés parado ahora.
            </div>
            <div style={{ display: 'flex', gap: 8, marginBottom: 20 }}>
              <input
                type="text"
                placeholder="Número de legajo"
                value={buscarLegajoInput}
                onChange={e => setBuscarLegajoInput(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') buscarPorLegajo() }}
                style={{ flex: 1, padding: '8px 12px', borderRadius: 6, border: '0.5px solid rgba(255,255,255,0.15)', background: '#1a1a2e', color: '#fff', fontSize: 14 }}
              />
              <button className="btn" disabled={buscarLegajoCargando} onClick={buscarPorLegajo}>
                {buscarLegajoCargando ? 'Buscando...' : '🔍 Buscar'}
              </button>
            </div>

            {buscarLegajoError && (
              <div style={{ padding: 12, borderRadius: 6, background: 'rgba(226,75,74,0.12)', color: '#E24B4A', fontSize: 13, marginBottom: 16 }}>
                {buscarLegajoError}
              </div>
            )}

            {buscarLegajoResultado && (
              <div>
                <div style={{ marginBottom: 16 }}>
                  <div style={{ fontSize: 18, fontWeight: 700, color: '#fff' }}>{buscarLegajoResultado.nombre || '(sin nombre registrado)'}</div>
                  <div style={{ fontSize: 12, color: '#8b90a0' }}>Leg. {buscarLegajoResultado.legajo}</div>
                  {buscarLegajoResultado.lugares_donde_figura_como_efectivo.length > 0 && (
                    <div style={{ fontSize: 11, color: '#5DCAA5', marginTop: 4 }}>
                      Registrado como efectivo en: {buscarLegajoResultado.lugares_donde_figura_como_efectivo.join(', ')}
                    </div>
                  )}
                  <div style={{ fontSize: 13, color: '#c8a84b', marginTop: 8, fontWeight: 600 }}>
                    Total: {buscarLegajoResultado.total_guardias} guardia{buscarLegajoResultado.total_guardias !== 1 ? 's' : ''} asignada{buscarLegajoResultado.total_guardias !== 1 ? 's' : ''} este mes
                  </div>
                </div>

                {['HIGA', 'UPA', 'MODULAR'].map(lugar => {
                  const lista = buscarLegajoResultado.turnos_por_lugar[lugar] || []
                  const lugarTurnosInfo = lugar === 'MODULAR'
                    ? { m: 'Mañana 08-16', t: 'Tarde 16-24', n: 'Noche 23:59-08' }
                    : { d: 'Día 08-20', n: 'Noche 20-08' }
                  return (
                    <div key={lugar} style={{ marginBottom: 16, border: '0.5px solid rgba(255,255,255,0.1)', borderRadius: 8, overflow: 'hidden' }}>
                      <div style={{ padding: '8px 12px', background: 'rgba(255,255,255,0.04)', fontWeight: 700, fontSize: 13, display: 'flex', justifyContent: 'space-between' }}>
                        <span>{lugar}</span>
                        <span style={{ color: '#8b90a0', fontWeight: 400 }}>{lista.length} guardia{lista.length !== 1 ? 's' : ''}</span>
                      </div>
                      {lista.length === 0 ? (
                        <div style={{ padding: 12, fontSize: 12, color: '#5a5f70' }}>Sin guardias asignadas en {lugar} este mes.</div>
                      ) : (
                        <div style={{ padding: 8, display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                          {lista.map((t, i) => (
                            <div key={i} title={`${t.sector} — ${lugarTurnosInfo[t.turno] || t.turno}`} style={{ padding: '4px 8px', borderRadius: 4, background: 'rgba(200,168,75,0.12)', fontSize: 11, color: '#c8a84b', border: '0.5px solid rgba(200,168,75,0.3)' }}>
                              Día {t.dia} · {(t.turno || '?').toUpperCase()} · {t.sector}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {vista === 'config' && (() => {
          const uniformados = efectivos.filter(e => e.tipo === 'Uniformado')
          const servGeneral = efectivos.filter(e => e.tipo === 'Serv. General')
          const hsU = Math.round(config.totalHoras * config.pctUniformados / 100)
          const hsG = Math.round(config.totalHoras * config.pctGeneral / 100)
          const maxU = uniformados.length ? Math.min(180, Math.round(hsU / uniformados.length)) : 0
          const maxG = servGeneral.length ? Math.min(180, Math.round(hsG / servGeneral.length)) : 0
          return (
            <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:16 }}>
              <div className="panel">
                <div className="panel-header"><h3>Horas otorgadas — {APP_LUGAR}</h3></div>
                <div style={{ padding:16 }}>
                  <div style={{ marginBottom:16 }}>
                    <label style={{ fontSize:12,color:'var(--text-muted)',marginBottom:6,display:'block' }}>Total de horas del mes</label>
                    <input type="number" value={config.totalHoras} min="0" onChange={e => setConfig({...config,totalHoras:parseInt(e.target.value)||0})} style={{ width:'100%',padding:'10px 12px',border:`0.5px solid ${COLOR_APP}66`,borderRadius:8,fontSize:18,fontWeight:500,background:'#1e2130',color:COLOR_APP,outline:'none',textAlign:'center' }} />
                  </div>
                  <div style={{ marginBottom:12 }}>
                    <label style={{ fontSize:12,color:'#AFA9EC',marginBottom:6,display:'block' }}>% Uniformados — {config.pctUniformados}%</label>
                    <input type="range" min="0" max="100" value={config.pctUniformados} onChange={e => { const v=parseInt(e.target.value); setConfig({...config,pctUniformados:v,pctGeneral:100-v}) }} style={{ width:'100%',accentColor:'#AFA9EC' }} />
                  </div>
                  <div style={{ marginBottom:16 }}>
                    <label style={{ fontSize:12,color:'#5DCAA5',marginBottom:6,display:'block' }}>% Serv. General — {config.pctGeneral}%</label>
                    <input type="range" min="0" max="100" value={config.pctGeneral} onChange={e => { const v=parseInt(e.target.value); setConfig({...config,pctGeneral:v,pctUniformados:100-v}) }} style={{ width:'100%',accentColor:'#5DCAA5' }} />
                  </div>
                  <div style={{ marginBottom:16,background:'rgba(255,255,255,0.03)',borderRadius:8,padding:12,border:'0.5px solid rgba(255,255,255,0.08)' }}>
                    <div style={{ fontSize:12,fontWeight:500,marginBottom:8,color:COLOR_APP }}>Ventana de inscripción — {APP_LUGAR}</div>
                    {/* Sección: Para qué mes cargan */}
                    <div style={{ fontSize:11,color:COLOR_APP,fontWeight:600,marginBottom:6 }}>📅 Mes de disponibilidad a cargar</div>
                    <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:8,marginBottom:14 }}>
                      <div>
                        <label style={{ fontSize:11,color:'var(--text-muted)',display:'block',marginBottom:4 }}>Mes</label>
                        <select value={ventanas.mesVentana||MES_ACTUAL} onChange={e => setVentanas(prev => ({...prev,mesVentana:parseInt(e.target.value)}))} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(200,168,75,0.4)',borderRadius:6,fontSize:13,background:'#1e2130',color:'#c8a84b',outline:'none',fontWeight:500 }}>
                          {MESES_NOMBRES.map((m,i) => <option key={i+1} value={i+1} style={{ background:'#1a1d27' }}>{m}</option>)}
                        </select>
                      </div>
                      <div>
                        <label style={{ fontSize:11,color:'var(--text-muted)',display:'block',marginBottom:4 }}>Año</label>
                        <select value={ventanas.anioVentana||ANIO_ACTUAL} onChange={e => setVentanas(prev => ({...prev,anioVentana:parseInt(e.target.value)}))} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(200,168,75,0.4)',borderRadius:6,fontSize:13,background:'#1e2130',color:'#c8a84b',outline:'none',fontWeight:500 }}>
                          {[ANIO_ACTUAL, ANIO_ACTUAL+1].map(a => <option key={a} value={a} style={{ background:'#1a1d27' }}>{a}</option>)}
                        </select>
                      </div>
                    </div>
                    {/* Sección: Cuándo se abre */}
                    <div style={{ fontSize:11,color:COLOR_APP,fontWeight:600,marginBottom:6 }}>🕐 Fecha y horario de apertura</div>
                    <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:8,marginBottom:8 }}>
                      <div>
                        <label style={{ fontSize:11,color:'var(--text-muted)',display:'block',marginBottom:4 }}>Mes de apertura</label>
                        <select value={ventanas.mesApertura||MES_ACTUAL} onChange={e => setVentanas(prev => ({...prev,mesApertura:parseInt(e.target.value)}))} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:6,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }}>
                          {MESES_NOMBRES.map((m,i) => <option key={i+1} value={i+1} style={{ background:'#1a1d27' }}>{m}</option>)}
                        </select>
                      </div>
                      <div>
                        <label style={{ fontSize:11,color:'var(--text-muted)',display:'block',marginBottom:4 }}>Año de apertura</label>
                        <select value={ventanas.anioApertura||ANIO_ACTUAL} onChange={e => setVentanas(prev => ({...prev,anioApertura:parseInt(e.target.value)}))} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:6,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }}>
                          {[ANIO_ACTUAL, ANIO_ACTUAL+1].map(a => <option key={a} value={a} style={{ background:'#1a1d27' }}>{a}</option>)}
                        </select>
                      </div>
                    </div>
                    <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr 1fr',gap:8 }}>
                      <div>
                        <label style={{ fontSize:11,color:'var(--text-muted)',display:'block',marginBottom:4 }}>Día</label>
                        <input type="number" min="1" max="31" placeholder="Ej: 25" value={ventanas.dia} onChange={e => setVentanas(prev => ({...prev,dia:e.target.value}))} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:6,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
                      </div>
                      <div>
                        <label style={{ fontSize:11,color:'var(--text-muted)',display:'block',marginBottom:4 }}>Hora inicio</label>
                        <input type="time" value={ventanas.horaInicio} onChange={e => setVentanas(prev => ({...prev,horaInicio:e.target.value}))} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:6,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
                      </div>
                      <div>
                        <label style={{ fontSize:11,color:'var(--text-muted)',display:'block',marginBottom:4 }}>Hora fin</label>
                        <input type="time" value={ventanas.horaFin} onChange={e => setVentanas(prev => ({...prev,horaFin:e.target.value}))} style={{ width:'100%',padding:'7px 10px',border:'0.5px solid rgba(255,255,255,0.12)',borderRadius:6,fontSize:13,background:'#1e2130',color:'#e8eaf0',outline:'none' }} />
                      </div>
                    </div>
                    <div style={{ marginTop:8,fontSize:10,color:'var(--text-muted)',background:'rgba(255,255,255,0.03)',padding:'8px 10px',borderRadius:6 }}>
                      {ventanas.dia
                        ? `✓ Efectivos cargarán: ${MESES_NOMBRES[(ventanas.mesVentana||MES_ACTUAL)-1]} ${ventanas.anioVentana||ANIO_ACTUAL} — Apertura: ${ventanas.dia}/${ventanas.mesApertura||MES_ACTUAL}/${ventanas.anioApertura||ANIO_ACTUAL} de ${ventanas.horaInicio} a ${ventanas.horaFin}`
                        : 'Sin ventana configurada — inscripción bloqueada'}
                    </div>
                  </div>
                  <button className="btn" style={{ width:'100%',justifyContent:'center',background:'rgba(200,168,75,0.15)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.4)' }} onClick={async () => {
                    const L = lugarDetectado
                    // Buscar por lugar únicamente — un registro por lugar
                    const { data: existing } = await supabase.from('configuracion').select('id').eq('lugar', L).maybeSingle()
                    const mesV = ventanas.mesVentana || MES
                    const anioV = ventanas.anioVentana || ANIO
                    const mesAp = ventanas.mesApertura || MES
                    const anioAp = ventanas.anioApertura || ANIO
                    if (existing) {
                      await supabase.from('configuracion').update({ dia: parseInt(ventanas.dia)||null, hora_inicio: ventanas.horaInicio, hora_fin: ventanas.horaFin, mes: mesV, anio: anioV, mes_apertura: mesAp, anio_apertura: anioAp }).eq('id', existing.id)
                    } else {
                      await supabase.from('configuracion').insert([{ lugar: L, mes: mesV, anio: anioV, dia: parseInt(ventanas.dia)||null, hora_inicio: ventanas.horaInicio, hora_fin: ventanas.horaFin, mes_apertura: mesAp, anio_apertura: anioAp }])
                    }
                    localStorage.setItem(`polad_ventanas_${L}`, JSON.stringify(ventanas))
                    setVentanasGuardadas(true); setTimeout(()=>setVentanasGuardadas(false),2500)
                  }}>Guardar configuración</button>
                  {ventanasGuardadas && <div className="alert alert-ok" style={{ marginTop:10,textAlign:'center' }}>Configuración guardada.</div>}
                </div>
              </div>
              <div className="panel">
                <div className="panel-header"><h3>Distribución estimada</h3></div>
                <div style={{ padding:16 }}>
                  <div style={{ display:'grid',gridTemplateColumns:'1fr 1fr',gap:10 }}>
                    <div style={{ background:'rgba(42,37,96,0.4)',borderRadius:8,padding:'12px',border:'0.5px solid rgba(175,169,236,0.2)' }}>
                      <div style={{ fontSize:10,color:'#AFA9EC',marginBottom:4 }}>UNIFORMADOS</div>
                      <div style={{ fontSize:20,fontWeight:500,color:'#AFA9EC' }}>{hsU} hs</div>
                      <div style={{ fontSize:11,color:'var(--text-muted)',marginTop:2 }}>{uniformados.length} efectivos</div>
                      <div style={{ fontSize:11,color:'#AFA9EC',marginTop:4,fontWeight:500 }}>Hasta {maxU} hs c/u</div>
                    </div>
                    <div style={{ background:'rgba(13,51,40,0.4)',borderRadius:8,padding:'12px',border:'0.5px solid rgba(93,202,165,0.2)' }}>
                      <div style={{ fontSize:10,color:'#5DCAA5',marginBottom:4 }}>SERV. GENERAL</div>
                      <div style={{ fontSize:20,fontWeight:500,color:'#5DCAA5' }}>{hsG} hs</div>
                      <div style={{ fontSize:11,color:'var(--text-muted)',marginTop:2 }}>{servGeneral.length} efectivos</div>
                      <div style={{ fontSize:11,color:'#5DCAA5',marginTop:4,fontWeight:500 }}>Hasta {maxG} hs c/u</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )
        })()}

        {vista === 'planillas' && (() => {
          const NOMBRE_MES_P = MESES_NOMBRES[MES-1] + ' ' + ANIO
          return (
            <div>
              {!planillaEf ? (
                <div>
                  <div style={{ display:'flex',justifyContent:'flex-end',marginBottom:10 }}>
                    <button className="btn btn-sm" style={{ background:'rgba(29,158,117,0.15)',color:'#1D9E75',border:'0.5px solid rgba(29,158,117,0.4)',display:'flex',alignItems:'center',gap:6 }}
                      onClick={async () => {
                        try {
                          if (!window.JSZip) { await new Promise((res,rej) => { const s=document.createElement('script'); s.src='https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'; s.onload=res; s.onerror=rej; document.head.appendChild(s) }) }
                          const { data: asist } = await supabase.from('asistencia').select('legajo').eq('mes',MES).eq('anio',ANIO).eq('lugar',lugarDetectado)
                          if (!asist||asist.length===0) { alert('No hay asistencias confirmadas para ' + lugarDetectado); return }
                          const legajosConAsist = [...new Set(asist.map(a=>a.legajo))]
                          const efConAsist = efectivos.filter(e=>legajosConAsist.includes(e.legajo))
                          if (efConAsist.length===0) { alert('No hay efectivos con asistencia confirmada'); return }
                          const zip = new window.JSZip(); const carpeta = zip.folder('Planillas_'+NOMBRE_MES.replace(' ','_')); let generadas = 0
                          for (const ef of efConAsist) {
                            try {
                              const url = '/api/planilla-efectivo?legajo='+ef.legajo+'&mes='+MES+'&anio='+ANIO+'&lugar='+lugarDetectado
                              const resp = await fetch(url); if (!resp.ok) continue
                              const blob = await resp.blob(); const arrBuf = await blob.arrayBuffer()
                              carpeta.file(ef.nombre.replace(/,/g,'').replace(/\s+/g,'_').substring(0,25)+'_'+ef.legajo+'.xlsx', arrBuf); generadas++
                            } catch(e) { console.error('Error', ef.legajo, e) }
                          }
                          if (generadas===0) { alert('No se pudieron generar las planillas'); return }
                          const zipBlob = await zip.generateAsync({ type:'blob',compression:'DEFLATE' })
                          const a = document.createElement('a'); a.href=URL.createObjectURL(zipBlob); a.download='Planillas_'+APP_LUGAR+'_'+NOMBRE_MES.replace(' ','_')+'.zip'; a.click(); URL.revokeObjectURL(a.href)
                          alert('✓ ZIP generado con ' + generadas + ' planillas')
                        } catch(e) { alert('Error: ' + e.message) }
                      }}>📦 Descargar todas (ZIP)</button>
                  </div>
                  <p style={{ fontSize:12,color:'var(--text-muted)',marginBottom:14 }}>Planillas de {APP_LUGAR} — {NOMBRE_MES}</p>
                  <div style={{ display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(250px,1fr))',gap:10 }}>
                    {efectivos.map(ef => {
                      const hs = horasAsig[ef.legajo] || 0
                      return (
                        <div key={ef.legajo} style={{ background:'var(--surface)',border:'0.5px solid var(--border)',borderRadius:10,padding:'12px 14px',cursor:'pointer' }} onClick={() => cargarPlanillaEf(ef)}>
                          <div style={{ fontSize:12,fontWeight:500,marginBottom:2 }}>{ef.nombre}</div>
                          <div style={{ fontSize:10,color:'var(--text-muted)',marginBottom:6 }}>Leg. {ef.legajo} · {ef.jerarquia||ef.tipo}</div>
                          <div style={{ display:'flex',justifyContent:'space-between',alignItems:'center' }}>
                            <span style={{ fontSize:11,color:COLOR_APP,fontWeight:500 }}>{APP_LUGAR}: {hs} hs</span>
                            <span style={{ display:'inline-flex',alignItems:'center',gap:4,fontSize:10 }}>
                              <span style={{ width:8,height:8,borderRadius:'50%',background:ef.planilla_url?'#1D9E75':'#E24B4A',display:'inline-block' }}></span>
                              <span style={{ color:ef.planilla_url?'#1D9E75':'#E24B4A' }}>{ef.planilla_url?'Planilla ✓':'Sin planilla'}</span>
                            </span>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              ) : cargandoPlanilla ? (
                <div className="loading">Cargando planilla...</div>
              ) : (() => {
                const ef = planillaEf
                const firma = firmas[ef.legajo]?.firma_url || ''
                const filas = filasCache
                const totalHoras = filas.reduce((sum,f) => sum + f.entradas.reduce((s,e) => s+(e.horas||0),0),0)
                return (
                  <div>
                    <div style={{ display:'flex',justifyContent:'space-between',alignItems:'center',marginBottom:14 }}>
                      <div style={{ display:'flex',alignItems:'center',gap:10 }}>
                        <button className="btn btn-sm" onClick={() => setPlanillaEf(null)}>← Volver</button>
                        <span style={{ fontSize:14,fontWeight:500 }}>{ef.nombre}</span>
                        <span style={{ fontSize:11,color:'var(--text-muted)' }}>Leg. {ef.legajo} · {NOMBRE_MES_P} · {APP_LUGAR}</span>
                      </div>
                      <button className="btn btn-sm" style={{ background:'rgba(29,158,117,0.15)',color:'#1D9E75',border:'0.5px solid rgba(29,158,117,0.4)' }}
                        onClick={async () => {
                          const url = `/api/planilla-efectivo?legajo=${ef.legajo}&mes=${MES}&anio=${ANIO}&lugar=${lugarDetectado}`
                          const res = await fetch(url)
                          if (!res.ok) { const d = await res.json().catch(()=>({})); alert('Error al generar: ' + (d.error || res.status)); return }
                          const cd = res.headers.get('Content-Disposition') || ''
                          const m = /filename="([^"]+)"/.exec(cd)
                          const nombreArchivo = m ? m[1] : `Planilla_${ef.nombre.replace(/,/g,'').replace(/\s+/g,'_')}_${APP_LUGAR}_${NOMBRE_MES}.xlsx`
                          const blob = await res.blob(); const a = document.createElement('a')
                          a.href = URL.createObjectURL(blob); a.download = nombreArchivo; a.click(); URL.revokeObjectURL(a.href)
                        }}>⬇ Planilla Excel</button>
                    </div>
                    <div style={{ display:'grid',gridTemplateColumns:'1fr 320px',gap:16 }}>
                      <div className="panel">
                        <div className="panel-header">
                          <h3>Guardias — {APP_LUGAR} · {NOMBRE_MES_P}</h3>
                          <span style={{ fontSize:11,color:'#1D9E75',fontWeight:500 }}>Total: {totalHoras} hs</span>
                        </div>
                        <div style={{ overflowX:'auto' }}>
                          <table>
                            <thead><tr><th style={{ width:50 }}>Día</th><th>Horario</th><th style={{ width:80 }}>Horas</th><th style={{ width:120 }}>Sector</th><th style={{ width:80 }}>Estado</th></tr></thead>
                            <tbody>
                              {filas.map(f => {
                                const esp = infoDiaEspecial(f.dia, MES, ANIO)
                                if (f.entradas.length===0) return (
                                  <tr key={f.dia} style={{ opacity:0.4 }}>
                                    <td style={{ textAlign:'center',fontWeight:500,background: esp.marcar ? 'rgba(255,215,0,0.15)' : 'var(--surface2)',color: esp.marcar ? '#FFD700' : undefined }}>{f.dia}</td>
                                    <td colSpan={4} style={{ fontSize:10,color:'var(--text-hint)' }}>Sin guardia</td>
                                  </tr>
                                )
                                return f.entradas.map((e,i) => (
                                  <tr key={`${f.dia}-${i}`} style={{ background:e.confirmado?'rgba(29,158,117,0.08)':e.manual?'rgba(200,168,75,0.06)':'' }}>
                                    <td style={{ textAlign:'center',fontWeight:500,background: esp.marcar ? 'rgba(255,215,0,0.15)' : 'var(--surface2)',color: esp.marcar && i===0 ? '#FFD700' : undefined,borderTop:i===0?'2px solid var(--border2)':'' }}>{i===0?f.dia:''}</td>
                                    <td style={{ color:e.horario.startsWith('08')?'#EF9F27':e.horario.startsWith('16')?'#AFA9EC':'#85B7EB',fontWeight:500 }}>{e.horario}</td>
                                    <td><input type="number" min="0" max="12" defaultValue={e.horas||''} style={{ width:'100%',padding:'3px 6px',border:'0.5px solid var(--border)',borderRadius:4,background:'var(--surface2)',color:'var(--text)',fontSize:12,textAlign:'center' }} onBlur={ev => guardarHoraManual(ef.legajo,f.dia,e.horario,ev.target.value,e.sector)} /></td>
                                    <td style={{ fontSize:11,color:'var(--text-muted)' }}>{e.sector||'—'}</td>
                                    <td style={{ textAlign:'center' }}>
                                      <div style={{ display:'flex',gap:4,alignItems:'center',justifyContent:'center' }}>
                                        {e.confirmado?<span style={{ fontSize:10,color:'#1D9E75',fontWeight:500 }}>✓ Presente</span>:e.manual?<span style={{ fontSize:10,color:'#c8a84b' }}>Manual</span>:<span style={{ fontSize:10,color:'var(--text-hint)' }}>Asignado</span>}
                                        {e.manual && <button style={{ background:'none',border:'none',cursor:'pointer',color:'#F09595',fontSize:12,padding:'0 2px' }} onClick={() => guardarHoraManual(ef.legajo,f.dia,e.horario,'','')}>✕</button>}
                                      </div>
                                    </td>
                                  </tr>
                                ))
                              })}
                              <tr style={{ background:'rgba(200,168,75,0.04)' }}>
                                <td colSpan={5} style={{ padding:'8px 12px' }}>
                                  <div style={{ display:'flex',gap:8,alignItems:'center',flexWrap:'wrap' }}>
                                    <span style={{ fontSize:11,color:'var(--text-muted)' }}>Agregar horas manual:</span>
                                    <select value={manualDia} onChange={e => setManualDia(parseInt(e.target.value))} style={{ padding:'4px 8px',fontSize:11,background:'var(--surface2)',color:'var(--text)',border:'0.5px solid var(--border)',borderRadius:4 }}>
                                      {Array.from({length:DIAS_MES},(_,i)=><option key={i+1} value={i+1}>Día {i+1}</option>)}
                                    </select>
                                    <div style={{ display:'flex',alignItems:'center',gap:4 }}>
                                      <input type="time" value={manualHorario} onChange={e => setManualHorario(e.target.value)} style={{ padding:'4px 6px',fontSize:11,background:'var(--surface2)',color:'var(--text)',border:'0.5px solid var(--border)',borderRadius:4 }} />
                                      <span style={{ fontSize:11,color:'var(--text-muted)' }}>a</span>
                                      <input type="time" value={manualHoras} onChange={e => setManualHoras(e.target.value)} style={{ padding:'4px 6px',fontSize:11,background:'var(--surface2)',color:'var(--text)',border:'0.5px solid var(--border)',borderRadius:4 }} />
                                    </div>
                                    <button className="btn btn-sm" style={{ fontSize:11,background:'rgba(200,168,75,0.15)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.4)' }}
                                      onClick={async () => {
                                        if (!manualHorario||!manualHoras) return
                                        const [h1,m1]=manualHorario.split(':').map(Number); const [h2,m2]=manualHoras.split(':').map(Number)
                                        let diff=(h2*60+m2)-(h1*60+m1); if(diff<=0) diff+=24*60
                                        await guardarHoraManual(ef.legajo,manualDia,`${manualHorario} a ${manualHoras}`,Math.round(diff/60),'')
                                        setManualHorario(''); setManualHoras(''); await cargarPlanillaEf(ef)
                                      }}>+ Agregar</button>
                                  </div>
                                </td>
                              </tr>
                            </tbody>
                          </table>
                        </div>
                      </div>
                      <div>
                        <div className="panel" style={{ marginBottom:12 }}>
                          <div className="panel-header"><h3>Datos del efectivo</h3></div>
                          <div style={{ padding:12 }}>
                            {[['Nombre',ef.nombre],['Legajo',ef.legajo],['DNI',ef.dni||'—'],['Jerarquía',ef.jerarquia||'—'],['Tipo',ef.tipo]].map(([k,v])=>(
                              <div key={k} style={{ display:'flex',justifyContent:'space-between',padding:'5px 0',borderBottom:'0.5px solid var(--border)',fontSize:12 }}>
                                <span style={{ color:'var(--text-muted)' }}>{k}</span><span style={{ fontWeight:500 }}>{v}</span>
                              </div>
                            ))}
                          </div>
                          {ef.notas && <div style={{ margin:'8px 12px',padding:'8px 10px',background:'rgba(200,168,75,0.08)',borderRadius:6,border:'0.5px solid rgba(200,168,75,0.3)' }}><div style={{ fontSize:10,color:'#c8a84b',fontWeight:500,marginBottom:3 }}>📝 Nota</div><div style={{ fontSize:11,color:'var(--text)',lineHeight:1.4 }}>{ef.notas}</div></div>}
                        </div>
                        <div className="panel">
                          <div className="panel-header"><h3>Planilla del efectivo</h3></div>
                          <div style={{ padding:12 }}>
                            {ef.planilla_url ? (
                              <div>
                                <div style={{ fontSize:11,color:'#1D9E75',marginBottom:8 }}>✅ Planilla cargada</div>
                                <div style={{ display:'flex',gap:6 }}>
                                  <a href={ef.planilla_url} download style={{ flex:1 }}>
                                    <button className="btn btn-sm" style={{ width:'100%',justifyContent:'center',fontSize:11,background:'rgba(29,158,117,0.1)',color:'#1D9E75',border:'0.5px solid rgba(29,158,117,0.3)' }}>⬇ Descargar</button>
                                  </a>
                                  <button className="btn btn-sm" style={{ flex:1,justifyContent:'center',fontSize:11 }} onClick={() => { const inp=document.createElement('input'); inp.type='file'; inp.accept='.xlsx,.ods'; inp.onchange=e=>{ if(e.target.files[0]) subirPlanillaAdmin(ef.id,ef.legajo,e.target.files[0]) }; inp.click() }}>Reemplazar</button>
                                  <button className="btn btn-sm" style={{ flex:1,justifyContent:'center',fontSize:11,color:'#F09595',borderColor:'rgba(240,149,149,0.3)' }} onClick={() => { if(confirm('¿Eliminar la planilla?')) eliminarPlanillaAdmin(ef.id,ef.legajo) }}>Eliminar</button>
                                </div>
                              </div>
                            ) : (
                              <div>
                                <div style={{ height:40,display:'flex',alignItems:'center',justifyContent:'center',marginBottom:8,border:'0.5px dashed var(--border)',borderRadius:6 }}><span style={{ fontSize:11,color:'var(--text-hint)' }}>Sin planilla cargada</span></div>
                                <button className="btn btn-sm" style={{ width:'100%',justifyContent:'center',fontSize:11,background:'rgba(29,158,117,0.1)',color:'#1D9E75',border:'0.5px solid rgba(29,158,117,0.3)' }} onClick={() => { const inp=document.createElement('input'); inp.type='file'; inp.accept='.xlsx,.ods'; inp.onchange=e=>{ if(e.target.files[0]) subirPlanillaAdmin(ef.id,ef.legajo,e.target.files[0]) }; inp.click() }}>+ Subir planilla (.xlsx / .ods)</button>
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="panel">
                          <div className="panel-header"><h3>Firma del efectivo</h3></div>
                          <div style={{ padding:12 }}>
                            {firma ? (
                              <div>
                                <img src={firma} style={{ width:'100%',maxHeight:100,objectFit:'contain',marginBottom:8,background:'white',borderRadius:4,padding:4 }} alt="firma" />
                                <div style={{ display:'flex',gap:6,marginTop:4 }}>
                                  <button className="btn btn-sm" style={{ flex:1,justifyContent:'center',fontSize:11 }} onClick={() => { const inp=document.createElement('input'); inp.type='file'; inp.accept='image/*'; inp.onchange=e=>{ if(e.target.files[0]) setFirmaEditando({ id: ef.id, legajo: ef.legajo, file: e.target.files[0] }) }; inp.click() }}>Cambiar</button>
                                  <button className="btn btn-sm" style={{ flex:1,justifyContent:'center',fontSize:11,color:'#F09595',borderColor:'rgba(240,149,149,0.3)' }} onClick={() => { if(confirm('¿Eliminar la firma?')) eliminarFirmaAdmin(ef.id,ef.legajo) }}>Eliminar</button>
                                </div>
                              </div>
                            ) : (
                              <div>
                                <div style={{ height:60,display:'flex',alignItems:'center',justifyContent:'center',marginBottom:8,border:'0.5px dashed var(--border)',borderRadius:6 }}><span style={{ fontSize:11,color:'var(--text-hint)' }}>Sin firma</span></div>
                                <button className="btn btn-sm" style={{ width:'100%',justifyContent:'center',fontSize:11,background:'rgba(200,168,75,0.1)',color:'#c8a84b',border:'0.5px solid rgba(200,168,75,0.3)' }} onClick={() => { const inp=document.createElement('input'); inp.type='file'; inp.accept='image/*'; inp.onchange=e=>{ if(e.target.files[0]) setFirmaEditando({ id: ef.id, legajo: ef.legajo, file: e.target.files[0] }) }; inp.click() }}>+ Subir firma</button>
                              </div>
                            )}
                          </div>
                        </div>
                        <div style={{ marginTop:10,padding:'10px 12px',background:'var(--surface2)',borderRadius:8 }}>
                          <div style={{ fontSize:11,color:'var(--text-muted)',marginBottom:4 }}>Total horas — {APP_LUGAR}</div>
                          <div style={{ fontSize:28,fontWeight:600,color:'#1D9E75' }}>{totalHoras} hs</div>
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })()}
            </div>
          )
        })()}

        {vista === 'descarga' && (() => {
          const handleDescargar = async () => {
            setDescargando('planilla')
            try {
              const url = `/api/generar-planilla?lugar=${lugarDetectado}&mes=${MES}&anio=${ANIO}`
              const r = await fetch(url, { headers: { Authorization: 'Bearer ' + (localStorage.getItem('polad_session') || '') } })
              if (r.status === 401) throw new Error('Tu sesión venció. Salí y volvé a entrar.')
              if (!r.ok) throw new Error('Error al generar')
              const blob = await r.blob()
              const a = document.createElement('a')
              a.href = URL.createObjectURL(blob)
              a.download = `POLAD_${lugarDetectado}_${NOMBRE_MES.replace(' ','_')}.xlsx`
              a.click()
            } catch(e) { alert(e.message && e.message.startsWith('Tu sesión') ? e.message : 'Error al generar la planilla') }
            setDescargando(null)
          }
          return (
            <div>
              <div style={{ marginBottom:20 }}>
                <h3 style={{ fontSize:15,fontWeight:500,marginBottom:6 }}>Planilla de guardia — {APP_LUGAR}</h3>
                <p style={{ fontSize:12,color:'var(--text-muted)' }}>Planilla completa de {NOMBRE_MES}, organizada por día con todos los turnos</p>
              </div>
              <button disabled={!!descargando} onClick={handleDescargar}
                style={{ display:'flex',alignItems:'center',gap:12,padding:'18px 28px',borderRadius:10,border:`0.5px solid ${COLOR_APP}55`,background:descargando?`${COLOR_APP}22`:`${COLOR_APP}11`,color:COLOR_APP,cursor:descargando?'wait':'pointer',fontSize:14,fontWeight:500 }}>
                <span style={{ fontSize:22 }}>{descargando?'⏳':'⬇'}</span>
                <div style={{ textAlign:'left' }}>
                  <div>{descargando?'Generando planilla...':'Descargar planilla mensual'}</div>
                  <div style={{ fontSize:11,opacity:0.7,marginTop:3 }}>
                    {descargando?'Aguardá un momento...':`POLAD_${lugarDetectado}_${NOMBRE_MES.replace(' ','_')}.xlsx`}
                  </div>
                </div>
              </button>
            </div>
          )
        })()}

      </div>
      </div>
    </div>
  )
}
