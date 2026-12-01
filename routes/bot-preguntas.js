const crypto = require('crypto');
const express = require('express');
const axios = require('axios');
const { multigetItems } = require('../ml-items');
const { sinDatosPersonales } = require('./atencion');
const { esc } = require('./notificaciones');
const { crearIA, topeMicro } = require('../bot/ia');
const BASE = require('../bot/base-collar-tag-gatos.json');

// ---------------------------------------------------------------------------
// Bot de preguntas de Mercado Libre. Etapa 1: NADA se publica sin que el dueño
// toque "Aprobar" en Telegram. No hay modo automático.
//
// Funciona igual que los avisos de Flex: ML llama a POST /webhooks/ml (tópico
// questions) y, por si se pierde un aviso, al arrancar y cada 5 minutos (mientras
// el servicio esté despierto) se buscan las preguntas sin responder.
//
//   1. Se lee la pregunta en ML y se tapan los datos personales que se detecten.
//   2. Otra familia, sin stock o tema delicado: solo se avisa.
//   3. La IA elige filas aprobadas de bot/base-*.json (no escribe texto).
//   4. Llega la propuesta a Telegram: Aprobar, Corregir, Descartar o Pausar.
//   5. Al aprobar, se vuelve a controlar todo y se publica UNA sola vez. Si no se
//      puede confirmar, no se reintenta: se avisa.
//
// Variables de entorno:
//   BOT_PREGUNTAS        vacío = apagado · simulacro = hace todo menos publicar ·
//                        publicar = publica lo que se aprueba
//   BOT_CHAT_ID          chat PRIVADO del dueño (un solo número, no un grupo)
//   BOT_TELEGRAM_SECRET  clave inventada, de 32 caracteres o más (letras, números, _ y -)
//   ANTHROPIC_API_KEY    clave de la IA
//   TELEGRAM_BOT_TOKEN   el mismo bot de los avisos de ventas
// Además necesita Upstash: sin almacenamiento durable no arranca.
//
// Rutas (con la API key del panel):
//   GET  /api/bot-preguntas           estado, gasto del mes y qué falta configurar
//   POST /api/bot-preguntas/probar    { pregunta }: qué elegiría la IA (gasta, no publica)
//   POST /api/bot-preguntas/conectar  conecta los botones de Telegram con el panel
// ---------------------------------------------------------------------------

const CADA_MS = 5 * 60 * 1000;
const MAX_TEXTO = 2000;
const DIA = 24 * 3600;
const TTL_VISTA = 120 * DIA;
const TTL_PUBLICADA = 365 * DIA;
const TTL_TURNO = 180;
const CLAVE_DESDE = 'jopex_bot_desde';
const CLAVE_PAUSA = 'jopex_bot_pausa';
const CLAVE_SEGUIR = 'jopex_bot_seguimiento';
const claveReg = (id) => `jopex_bot_preg_${id}`;

const TAPADO = /\[(correo|link|usuario|número)\]/;
const sinAcentos = (t) => String(t).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

// Temas que nunca llegan a la IA. Si se pasa de precavido, en el peor caso avisa de más.
const DELICADOS = [
  [/engan|estafa|mentir|mentira|truch|denunci|reclam|fraude|verguenza|defensa al consumidor|publicidad falsa/, 'Parece una queja o un reclamo.'],
  [/(por ?que|porque).{0,60}\bgps\b.{0,60}(dice|pone|habla|anunci|public|titulo|descrip)|(dice|pone|habla|anunci|public|titulo|descrip).{0,60}\bgps\b.{0,60}(no (tiene|es|trae|incluye)|sin gps)|\bgps\b.{0,40}(por ?que|porque).{0,40}(dice|pon|habla|anunci|public)/, 'Cuestiona que la publicación diga GPS.'],
  [/no (me )?(funciona|anda|carga|prende|enciende|vincula|conecta|llego)|dejo de (andar|funcionar)|vino (roto|fallad|mal)|\b(compre|me llego|mi compra|mi pedido|devolver|devolucion|reembolso)\b/, 'Parece de posventa.'],
  [/alerg|veterinari|lastim|herid|\bahorco\b|se ahogo|irrit|\bpiel\b|enferm|murio/, 'Es un tema de salud o seguridad de un animal.'],
  [/whats|wsp|\bwpp\b|telefono de|tu numero|su numero|\bcelular de contacto|instagram|facebook|\bmail\b|e-mail|correo electronico|\blinks?\b|\benlace\b|por fuera|por afuera|donde (estan|quedan) ubicad|retirar en persona/, 'Pide un contacto o comprar por fuera.'],
];
function temaDelicado(texto) {
  const t = sinAcentos(texto);
  const caso = DELICADOS.find(([re]) => re.test(t));
  return caso ? caso[1] : null;
}

// Para mostrar o registrar un error sin filtrar direcciones ni claves.
const errorCorto = (e) => String(e.response?.data?.description || e.response?.data?.message || e.response?.status || e.code || e.message || 'error').slice(0, 200);
const igual = (a, b) => String(a || '').replace(/\s+/g, ' ').trim() === String(b || '').replace(/\s+/g, ' ').trim();
const pesos = (n) => '$ ' + Number(n).toLocaleString('es-AR', { maximumFractionDigits: 2 });

module.exports = (app, opciones = {}) => {
  const store = app.locals.store;
  const ia = crearIA(store, opciones.crearClienteIA);

  // ---------- Configuración ----------
  const modo = () => (['simulacro', 'publicar'].includes(process.env.BOT_PREGUNTAS) ? process.env.BOT_PREGUNTAS : 'apagado');
  const chat = () => String(process.env.BOT_CHAT_ID || '').trim();
  function faltantes() {
    const f = [];
    if (!store.usarUpstash) f.push('almacenamiento durable (Upstash)');
    if (!process.env.ANTHROPIC_API_KEY) f.push('ANTHROPIC_API_KEY');
    if (!process.env.TELEGRAM_BOT_TOKEN) f.push('TELEGRAM_BOT_TOKEN');
    // En Telegram, los grupos tienen números negativos: solo se acepta un chat privado.
    if (!/^[1-9]\d*$/.test(chat())) f.push('BOT_CHAT_ID (un solo chat privado)');
    if (!/^[\w-]{32,256}$/.test(process.env.BOT_TELEGRAM_SECRET || '')) f.push('BOT_TELEGRAM_SECRET (32 caracteres o más)');
    return f;
  }
  const activo = () => modo() !== 'apagado' && !faltantes().length && Boolean(app.locals.leerTokens());
  // Si no se puede leer, el error corta la tarea: nunca se toma como "no está pausado".
  async function pausado() {
    const p = await store.readKey(CLAVE_PAUSA);
    return Boolean(p && p.pausado);
  }

  // Todo lo que cambia registros va en fila: nunca dos a la vez en este proceso.
  let cola = Promise.resolve();
  function enFila(f) {
    const r = cola.then(f);
    cola = r.catch(() => {});
    return r;
  }

  // ---------- Telegram ----------
  async function tg(metodo, cuerpo) {
    const r = await axios.post(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/${metodo}`, cuerpo, { timeout: 10000 });
    return r.data && r.data.result;
  }
  const decir = (texto, extra) => tg('sendMessage', { chat_id: chat(), text: texto, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
  const decirSinFallar = (texto) => decir(texto).catch((e) => console.error('[bot] Telegram:', errorCorto(e)));

  function mensajeDe(R) {
    const l = [];
    if (modo() === 'simulacro') l.push('🧪 <b>SIMULACRO: no se publica nada</b>', '');
    l.push(`❓ <b>Pregunta</b> · ${esc(R.sku || R.item)}`, esc(R.pregunta), '');
    if (R.texto) {
      l.push(`💬 <b>${R.origen === 'correccion' ? 'Tu respuesta' : 'Respuesta propuesta'}</b>${R.filas.length ? ' (fila ' + R.filas.join(', ') + ')' : ''}`, esc(R.texto));
    } else if (R.tipo === 'consulta') {
      l.push('🤔 <b>Necesito que la respondas vos</b>', esc(R.motivo || ''));
    } else {
      l.push('⚠️ <b>Solo aviso: respondela en Mercado Libre</b>', esc(R.motivo || ''));
    }
    return l.join('\n');
  }
  // Cada botón lleva la versión: uno viejo no puede aprobar un texto nuevo.
  function botonesDe(R) {
    const b = (text, accion) => ({ text, callback_data: `${accion}:${R.id}:${R.ver}` });
    if (R.tipo === 'aviso') return [[b('⏸ Pausar el bot', 'pa')]];
    const filas = [];
    if (R.texto) filas.push([b(modo() === 'simulacro' ? '✅ Aprobar (simulacro)' : '✅ Aprobar y publicar', 'ap')]);
    filas.push([b(R.texto ? '✏️ Corregir' : '✏️ Escribir respuesta', 'co'), b('🗑 Descartar', 'de')], [b('⏸ Pausar el bot', 'pa')]);
    return filas;
  }
  const enviarPropuesta = (R) => decir(mensajeDe(R), { reply_markup: { inline_keyboard: botonesDe(R) } });

  // ---------- Registros ----------
  const leerReg = (id) => store.readKey(claveReg(id));
  function guardar(R, evento) {
    if (evento) R.eventos = [...(R.eventos || []), { en: new Date().toISOString(), que: evento }].slice(-30);
    return store.saveKey(claveReg(R.id), R);
  }
  async function seguir(id) {
    const l = (await store.readKey(CLAVE_SEGUIR)) || [];
    if (!l.includes(id)) await store.saveKey(CLAVE_SEGUIR, [...l, id].slice(-200));
  }

  // ---------- Mercado Libre ----------
  async function ctx() {
    const token = await app.locals.getAccessTokenValido();
    return { API: app.locals.ML_API, uid: String(app.locals.leerTokens().user_id), auth: { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 } };
  }
  async function leerPregunta(id) {
    const c = await ctx();
    const q = (await axios.get(`${c.API}/questions/${id}`, { ...c.auth, params: { api_version: 4 } })).data;
    if (!q || String(q.id) !== String(id)) throw new Error('Respuesta inesperada de Mercado Libre al leer la pregunta.');
    return { ...q, propia: String(q.seller_id) === c.uid };
  }
  async function leerItem(id) {
    const c = await ctx();
    return (await axios.get(`${c.API}/items/${id}`, c.auth)).data;
  }
  const disponible = (it) => Boolean(it) && it.status === 'active' && Number(it.available_quantity) > 0;

  async function costosDelPanel() {
    const g = await store.readKey('jopex_estado_panel');
    let l = g && g.datos && g.datos.jopex_costos_productos;
    if (typeof l === 'string') l = JSON.parse(l);
    if (!Array.isArray(l)) throw new Error('No se pudieron leer las publicaciones del panel.');
    return l.filter((x) => x.mlItemId).map((x) => ({ item: x.mlItemId, sku: (x.sku || '').trim(), familia: (x.familia || '').trim() }));
  }

  // Precio final que paga el comprador, con las ofertas vigentes.
  async function precioFinal(c, item) {
    const d = (await axios.get(`${c.API}/items/${item}/sale_price`, { ...c.auth, params: { context: 'channel_marketplace' } })).data;
    const n = Number(d && d.amount);
    if (!(n > 0)) throw new Error('Mercado Libre no informó el precio final.');
    return n;
  }
  // Compara cada pack con la publicación individual más barata que se puede comprar ahora.
  // Si falta un solo precio, no se afirma nada. Devuelve { ok, motivo }.
  async function packsConvienen() {
    try {
      const familia = (await costosDelPanel()).filter((x) => x.familia === BASE.familia);
      const skuPacks = new Set(BASE.packs.map((p) => p.sku));
      const ids = [...new Set(familia.map((x) => x.item))];
      const c = await ctx();
      const items = new Map();
      for (let i = 0; i < ids.length; i += 20) {
        for (const r of await multigetItems(c.API, c.auth, ids.slice(i, i + 20))) {
          if (!r || r.code !== 200) return { ok: false, motivo: 'No se pudieron leer todas las publicaciones para comparar los precios.' };
          items.set(r.body.id, r.body);
        }
      }
      const minimo = async (lista) => {
        const unicos = [...new Set(lista.map((x) => x.item))].filter((id) => disponible(items.get(id)));
        const precios = [];
        for (const id of unicos) precios.push(await precioFinal(c, id));
        return precios.length ? Math.min(...precios) : null;
      };
      const suelto = await minimo(familia.filter((x) => !skuPacks.has(x.sku)));
      if (!suelto) return { ok: false, motivo: 'No hay una publicación individual disponible para comparar.' };
      for (const p of BASE.packs) {
        const precio = await minimo(familia.filter((x) => x.sku === p.sku));
        if (!precio) return { ok: false, motivo: `El pack x${p.unidades} no está disponible.` };
        if (!(precio < suelto * p.unidades)) {
          return { ok: false, motivo: `Ahora el pack x${p.unidades} no conviene: cuesta ${pesos(precio)} y ${p.unidades} sueltos, ${pesos(suelto * p.unidades)}.` };
        }
      }
      return { ok: true };
    } catch (e) {
      return { ok: false, motivo: 'No se pudieron comparar los precios de los packs: ' + errorCorto(e) };
    }
  }

  // Arma el texto con las filas aprobadas, sin cambiarlas, y un solo cierre.
  // Devuelve { texto } o { falta: motivo }.
  async function armarTexto(ids, item) {
    const partes = [];
    const filas = ids.map((id) => BASE.filas.find((f) => f.id === id));
    if (!filas.length || filas.some((f) => !f)) return { falta: 'Hay una fila que ya no está en la base.' };
    for (const f of filas) {
      // El texto aprobado habla de una garantía concreta: solo sale si la publicación todavía la dice.
      if (f.exige_garantia && !String(item.warranty || '').includes(f.exige_garantia)) {
        return { falta: 'La publicación ya no informa una garantía de ' + f.exige_garantia + '.' };
      }
      if (f.especial === 'packs') {
        const p = await packsConvienen();
        if (!p.ok) return { falta: p.motivo };
      }
      partes.push(f.texto);
    }
    partes.push(filas.length === 1 && filas[0].cierre ? filas[0].cierre : BASE.cierre);
    const texto = partes.join(' ');
    return texto.length > MAX_TEXTO ? { falta: 'La respuesta quedó demasiado larga.' } : { texto };
  }

  // ---------- Análisis de una pregunta (no publica ni escribe en Telegram) ----------
  async function analizar(q) {
    const original = String(q.text || '');
    const pregunta = sinDatosPersonales(original, false);
    const prod = (await costosDelPanel()).find((x) => x.item === q.item_id);
    const R = {
      id: String(q.id), item: q.item_id, sku: prod ? prod.sku : '', fecha: q.date_created, pregunta: pregunta.slice(0, MAX_TEXTO),
      tipo: 'aviso', estado: 'preparada', ver: 1, filas: [], texto: null, origen: null, motivo: '', costo_micro: 0,
    };
    const con = (tipo, motivo) => Object.assign(R, { tipo, motivo });

    if (!prod || prod.familia !== BASE.familia) return con('aviso', 'Es de un producto que el bot todavía no atiende.');
    if (!pregunta.trim() || pregunta.length > MAX_TEXTO) return con('aviso', 'La pregunta está vacía o es demasiado larga.');
    if (TAPADO.test(pregunta)) return con('aviso', 'La pregunta incluye un dato de contacto o un link.');
    const delicado = temaDelicado(pregunta);
    if (delicado) return con('aviso', delicado);
    const item = await leerItem(q.item_id);
    if (!disponible(item)) return con('aviso', 'La publicación no está activa o no tiene stock: el bot no publica nada.');

    const sel = await ia.elegir(pregunta, BASE);
    R.costo_micro = sel.costo_micro;
    R.sin_presupuesto = Boolean(sel.sin_presupuesto);
    // El motivo lo escribió la IA a partir de la pregunta: también se limpia.
    const motivo = sinDatosPersonales(sel.motivo, false);
    if (sel.accion === 'avisar') return con('aviso', motivo);
    if (sel.accion !== 'responder') return con('consulta', motivo);
    const armado = await armarTexto(sel.filas, item);
    if (armado.falta) return con('consulta', armado.falta);
    return Object.assign(R, { tipo: 'propuesta', motivo, filas: sel.filas, texto: armado.texto, origen: 'base' });
  }

  // ---------- Pregunta nueva: analizar y avisar una sola vez ----------
  const vistas = new Set();
  async function desdeCuando() {
    const g = await store.readKey(CLAVE_DESDE);
    if (g) {
      const t = Date.parse(g.desde);
      if (!Number.isFinite(t)) throw new Error('La fecha de inicio del bot no es válida.');
      return t;
    }
    const ahora = Date.now();
    await store.saveKey(CLAVE_DESDE, { desde: new Date(ahora).toISOString() });
    return ahora;
  }

  const procesar = (idCrudo) => enFila(async () => {
    const id = String(idCrudo);
    if (!/^\d{1,20}$/.test(id) || !activo() || vistas.has(id) || (await pausado())) return;
    const claveVista = `jopex_bot_vista_${id}`;
    if (await store.estaMarcada(claveVista)) { vistas.add(id); return; }
    const desde = await desdeCuando();
    const turno = `jopex_bot_turno_${id}`;
    if (!(await store.marcarUnaVez(turno, TTL_TURNO))) return;
    try {
      if (await store.estaMarcada(claveVista)) return;
      const q = await leerPregunta(id);
      // El webhook es público: lo que no sea una pregunta nueva de esta cuenta se ignora.
      if (!q.propia) return;
      if (q.status !== 'UNANSWERED' || !(Date.parse(q.date_created) >= desde)) { vistas.add(id); return; }

      // Si ya se analizó y solo faltó avisar, no se vuelve a pagar la IA.
      let R = await leerReg(id);
      if (!R) {
        R = await analizar(q);
        await guardar(R, 'analizada: ' + R.tipo);
      }
      if (R.estado === 'preparada') {
        await enviarPropuesta(R);
        vistas.add(id);
        R.estado = R.tipo === 'aviso' ? 'avisada' : 'esperando';
        await guardar(R, 'enviada a Telegram');
      }
      vistas.add(id);
      await store.marcarUnaVez(claveVista, TTL_VISTA);
      if (R.sin_presupuesto) await avisarTope();
    } finally {
      await store.desmarcar(turno).catch(() => {});
    }
  });

  async function avisarTope() {
    const mes = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 7);
    if (await store.marcarUnaVez(`jopex_bot_tope_${mes}`, 40 * DIA)) {
      await decirSinFallar(`💵 El bot llegó al tope de IA de este mes (USD ${topeMicro() / 1e6}). Hasta el mes que viene te va a avisar las preguntas sin usar la IA.`);
    }
  }

  // ---------- Publicación: una sola vez ----------
  // Qué pasó con la respuesta según ML: publicada, bloqueada, respondida_afuera o sin_confirmar.
  async function verificar(R) {
    try {
      const q = await leerPregunta(R.id);
      if (!q.answer || q.status === 'UNANSWERED') return 'sin_confirmar';
      if (q.answer.status && q.answer.status !== 'ACTIVE') return 'bloqueada';
      return igual(q.answer.text, R.texto) ? 'publicada' : 'respondida_afuera';
    } catch (e) {
      return 'sin_confirmar';
    }
  }
  const CIERRES = {
    publicada: '✅ Respuesta publicada.',
    bloqueada: '🚫 Mercado Libre bloqueó la respuesta. Revisala en Mercado Libre.',
    respondida_afuera: 'ℹ️ En Mercado Libre figura otra respuesta. El bot no publica nada más. Revisala.',
    sin_confirmar: '⚠️ No pude confirmar si se publicó. <b>No lo vuelvo a intentar</b>: revisá la pregunta en Mercado Libre.',
    rechazada: '❌ Mercado Libre rechazó la respuesta. No lo vuelvo a intentar: respondela en Mercado Libre.',
  };
  async function cerrar(R, estado, detalle) {
    R.estado = estado;
    R.cerrado = Date.now();
    await guardar(R, estado + (detalle ? ': ' + detalle : '')).catch((e) => console.error('[bot] no se pudo guardar el resultado:', errorCorto(e)));
    await decirSinFallar(`${CIERRES[estado]}${detalle ? '\nDetalle: ' + esc(detalle) : ''}\n\n❓ ${esc(R.pregunta.slice(0, 200))}`);
  }

  // Controles comunes a los botones. Devuelve el registro o null (y explica por qué).
  async function vigente(id, ver) {
    const R = await leerReg(id);
    if (!R || R.estado !== 'esperando') { await decirSinFallar('Esa pregunta ya no está pendiente.'); return null; }
    if (R.ver !== ver) { await decirSinFallar('Ese mensaje quedó viejo. Usá los botones del último mensaje de esa pregunta.'); return null; }
    return R;
  }

  const aprobar = (id, ver) => enFila(async () => {
    if (!activo()) return;
    if (await pausado()) return decirSinFallar('⏸ El bot está pausado: no publico nada. Para seguir, mandá /reanudar.');
    const R = await vigente(id, ver);
    if (!R || !R.texto) return;

    // Se vuelve a controlar todo con los datos de este momento.
    let q, item;
    try { q = await leerPregunta(id); item = await leerItem(R.item); } catch (e) {
      return decirSinFallar('No pude controlar la pregunta en Mercado Libre, así que <b>no publiqué nada</b>. Probá de nuevo en un rato.');
    }
    if (!q.propia || q.item_id !== R.item) return decirSinFallar('Los datos de la pregunta no coinciden: no publiqué nada.');
    if (q.status !== 'UNANSWERED') {
      R.estado = 'respondida_afuera';
      await guardar(R, 'ya no estaba pendiente en ML: ' + q.status);
      return decirSinFallar('ℹ️ Esa pregunta ya fue respondida o ya no está disponible. No publiqué nada.');
    }
    if (!disponible(item)) return decirSinFallar('La publicación no está activa o no tiene stock: no publiqué nada.');
    if (R.origen === 'base') {
      const armado = await armarTexto(R.filas, item);
      if (armado.falta) return decirSinFallar('No publiqué nada: ' + esc(armado.falta));
      if (armado.texto !== R.texto) {
        R.texto = armado.texto;
        R.ver++;
        await guardar(R, 'cambió un dato: se pide otra aprobación');
        await decirSinFallar('Cambió un dato desde la propuesta. Te mando el texto actualizado para que lo apruebes de nuevo.');
        return enviarPropuesta(R);
      }
    } else if (motivoInvalido(R.texto)) {
      return decirSinFallar('No publiqué nada: ' + motivoInvalido(R.texto));
    }

    if (modo() !== 'publicar') {
      R.estado = 'simulada';
      await guardar(R, 'aprobada en simulacro');
      return decirSinFallar('🧪 Simulacro: habría publicado esta respuesta. <b>No se publicó nada.</b>');
    }

    if (await pausado()) return decirSinFallar('⏸ El bot se pausó mientras hacía los controles: no publiqué nada.');

    // Primero queda anotado que se va a publicar; recién después se toma el permiso
    // único, que no se devuelve nunca si la publicación llegó a salir.
    R.estado = 'publicando';
    R.publicando_desde = Date.now();
    await seguir(R.id);
    await guardar(R, 'aprobada por Telegram');
    const permiso = `jopex_bot_pub_${id}`;
    if (!(await store.marcarUnaVez(permiso, TTL_PUBLICADA))) return cerrar(R, await verificar(R), 'ya se había intentado publicar');

    const c = await ctx().catch(() => null);
    if (!c) { // todavía no salió nada hacia ML
      await store.desmarcar(permiso).catch(() => {});
      R.estado = 'esperando';
      await guardar(R, 'sin conexión con ML antes de publicar');
      return decirSinFallar('No pude conectarme con Mercado Libre, así que <b>no publiqué nada</b>. Probá de nuevo en un rato.');
    }
    try {
      await axios.post(`${c.API}/answers`, { question_id: Number(id), text: R.texto }, { ...c.auth, timeout: 20000 });
    } catch (e) {
      const st = e.response?.status;
      const visto = await verificar(R);
      if (visto !== 'sin_confirmar') return cerrar(R, visto);
      // Solo un rechazo claro de ML asegura que no se publicó.
      if (st >= 400 && st < 500 && st !== 408) return cerrar(R, 'rechazada', errorCorto(e));
      return cerrar(R, 'sin_confirmar');
    }
    // ML la aceptó: está publicada, aunque la lectura tarde en actualizarse.
    return cerrar(R, (await verificar(R)) === 'bloqueada' ? 'bloqueada' : 'publicada');
  });

  // ---------- Corregir, descartar y pausar ----------
  // Motivo por el que un texto escrito a mano no se puede publicar (o null).
  function motivoInvalido(texto) {
    if (texto.length > MAX_TEXTO) return `el texto tiene ${texto.length} caracteres y el máximo es ${MAX_TEXTO}.`;
    // Se sacan los dos links permitidos (completos y exactos) y se controla el resto.
    const permitido = (x) => BASE.packs.some((p) => p.url === x.replace(/[.,;!?)]+$/, ''));
    const t = texto.split(/\s+/).filter((x) => !permitido(x)).join(' ');
    if (/\b[a-z0-9-]{2,}\.(com|net|org|shop|store|app|link)\b|\b(wa|t)\.me\b|\bbit\.ly\b/i.test(t)) return 'solo puedo publicar los dos links de los packs.';
    if (TAPADO.test(sinDatosPersonales(t, false))) return 'el texto tiene un dato de contacto o un link no permitido.';
    return null;
  }

  const pedirCorreccion = (id, ver) => enFila(async () => {
    const R = await vigente(id, ver);
    if (!R) return;
    const m = await decir(`✏️ <b>Respondé a este mensaje</b> con el texto completo. Yo agrego el cierre y te lo muestro antes de publicar.\n\n❓ ${esc(R.pregunta.slice(0, 300))}`,
      { reply_markup: { force_reply: true } });
    R.pedido_msg = m && m.message_id;
    await guardar(R, 'se pidió una corrección');
    await store.saveKey('jopex_bot_correccion', { id: R.id, ver: R.ver, msg: R.pedido_msg });
  });

  const recibirCorreccion = (msgId, texto) => enFila(async () => {
    const p = await store.readKey('jopex_bot_correccion');
    if (!p || !msgId || p.msg !== msgId) return decirSinFallar('Ese pedido de corrección quedó viejo. Tocá otra vez el botón de la pregunta.');
    const R = await vigente(p.id, p.ver);
    if (!R) return;
    let t = String(texto || '').trim();
    if (!t) return decirSinFallar('El texto está vacío.');
    if (!sinAcentos(t).includes('las unidades vuelan')) t += (/[.!?]$/.test(t) ? ' ' : '. ') + BASE.cierre;
    const malo = motivoInvalido(t);
    if (malo) return decirSinFallar('No puedo usar ese texto: ' + esc(malo));
    Object.assign(R, { texto: t, origen: 'correccion', filas: [], tipo: 'propuesta', ver: R.ver + 1 });
    await guardar(R, 'texto corregido por Telegram'); // vale solo para esta pregunta: no cambia la base
    await enviarPropuesta(R);
  });

  const descartar = (id, ver) => enFila(async () => {
    const R = await vigente(id, ver);
    if (!R) return;
    R.estado = 'descartada';
    await guardar(R, 'descartada por Telegram');
    await decirSinFallar('🗑 Descartada. La pregunta sigue sin responder en Mercado Libre.');
  });

  async function pausar(valor) {
    await store.saveKey(CLAVE_PAUSA, { pausado: valor, en: new Date().toISOString() });
    await decirSinFallar(valor
      ? '⏸ Bot en pausa: no analiza ni publica nada. Para seguir, mandá /reanudar.'
      : '▶️ Bot reanudado. En la próxima búsqueda reviso las preguntas que quedaron sin responder.');
  }

  async function resumen() {
    return {
      modo: modo(), activo: activo(), pausado: await pausado(), falta_configurar: faltantes(),
      gasto_mes_usd: (await ia.gastoMicro()) / 1e6, tope_usd: topeMicro() / 1e6,
      familia: BASE.familia, respuestas_aprobadas: BASE.filas.length, base_revisada: BASE.revisada,
    };
  }

  // ---------- Botones y mensajes de Telegram ----------
  async function alActualizar(u) {
    const cb = u.callback_query;
    const msg = cb ? cb.message : u.message;
    const de = (cb || msg || {}).from;
    // Solo el dueño, en su chat privado.
    if (!de || String(de.id) !== chat() || String(msg?.chat?.id) !== chat() || msg.chat.type !== 'private') return;

    if (cb) {
      await tg('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
      const m = String(cb.data || '').match(/^(ap|co|de|pa):(\d{1,20}):(\d{1,6})$/);
      if (!m) return;
      const [, accion, id, ver] = m;
      if (accion === 'pa') return pausar(true); // no espera la fila: tiene que frenar ya
      if (accion === 'ap') return aprobar(id, Number(ver));
      if (accion === 'co') return pedirCorreccion(id, Number(ver));
      return descartar(id, Number(ver));
    }
    const texto = String(msg.text || '').trim();
    if (texto === '/pausar') return pausar(true);
    if (texto === '/reanudar') return pausar(false);
    if (texto === '/estado') {
      const r = await resumen();
      return decirSinFallar(`Modo: <b>${r.modo}</b>${r.pausado ? ' (en pausa)' : ''}\nIA este mes: USD ${r.gasto_mes_usd.toFixed(4)} de ${r.tope_usd}`);
    }
    if (msg.reply_to_message) return recibirCorreccion(msg.reply_to_message.message_id, texto);
  }

  const hash = (t) => crypto.createHash('sha256').update(String(t)).digest();
  const webhook = express.Router();
  webhook.post('/telegram', (req, res) => {
    const secreto = process.env.BOT_TELEGRAM_SECRET;
    const recibido = req.get('x-telegram-bot-api-secret-token');
    if (!activo() || !recibido || !crypto.timingSafeEqual(hash(recibido), hash(secreto))) return res.status(401).end();
    res.status(200).end(); // respuesta inmediata, como con ML
    Promise.resolve().then(() => alActualizar(req.body || {})).catch((e) => {
      console.error('[bot] error con Telegram:', errorCorto(e));
      decirSinFallar('⚠️ Hubo un error y no sé si terminé lo que pediste. Antes de repetirlo, revisá la pregunta en Mercado Libre.');
    });
  });

  // ---------- Búsqueda periódica ----------
  async function preguntasPendientes() {
    const c = await ctx();
    const ids = new Map();
    let leidas = 0;
    for (let pag = 0; pag < 10; pag++) {
      const d = (await axios.get(`${c.API}/questions/search`, { ...c.auth, timeout: 20000,
        params: { seller_id: c.uid, status: 'UNANSWERED', api_version: 4, limit: 50, offset: leidas } })).data;
      if (!d || !Array.isArray(d.questions)) throw new Error('Respuesta inesperada de Mercado Libre al buscar preguntas.');
      d.questions.forEach((q) => ids.set(String(q.id), q));
      leidas += d.questions.length;
      if (!d.questions.length || leidas >= Number(d.total || 0)) break;
    }
    return [...ids.values()];
  }

  // Publicaciones cortadas por un reinicio y respuestas que ML bloqueó después.
  const revisarSeguimiento = () => enFila(async () => {
    const lista = (await store.readKey(CLAVE_SEGUIR)) || [];
    const quedan = [];
    for (const id of lista) {
      const R = await leerReg(id);
      if (!R) continue;
      const hace = Date.now() - (R.cerrado || R.publicando_desde || 0);
      if (R.estado === 'publicando') {
        // Se espera por si otro proceso todavía está publicando (durante una actualización).
        if (hace < 3 * 60 * 1000) quedan.push(id);
        else {
          const v = await verificar(R);
          await cerrar(R, v, 'el panel se reinició mientras publicaba');
          if (v === 'publicada') quedan.push(id);
        }
      } else if (R.estado === 'publicada' && hace < 3 * DIA * 1000) {
        if ((await verificar(R)) === 'bloqueada') await cerrar(R, 'bloqueada');
        else quedan.push(id);
      }
    }
    if (quedan.length !== lista.length) await store.saveKey(CLAVE_SEGUIR, quedan);
  });

  let buscando = false;
  let fallas = 0;
  async function correrBusqueda() {
    if (buscando || !activo()) return;
    buscando = true;
    try {
      await revisarSeguimiento(); // también en pausa: solo consulta y avisa
      if (!(await pausado())) {
        const desde = await desdeCuando();
        let errores = 0;
        for (const q of await preguntasPendientes()) {
          if (vistas.has(String(q.id)) || !(Date.parse(q.date_created) >= desde)) continue;
          await procesar(q.id).catch((e) => { errores++; console.error('[bot] pregunta', q.id, errorCorto(e)); });
        }
        fallas = errores ? fallas + 1 : 0;
      }
    } catch (e) {
      fallas++;
      console.error('[bot] búsqueda de preguntas:', errorCorto(e));
    } finally {
      buscando = false;
    }
    if (fallas >= 3 && (await store.marcarUnaVez('jopex_bot_falla', 6 * 3600).catch(() => false))) {
      await decirSinFallar('⚠️ Falló varias veces la búsqueda de preguntas. Revisalas en Mercado Libre.');
    }
    if (vistas.size > 5000) vistas.clear();
  }
  function programar() {
    setTimeout(correrBusqueda, 30 * 1000);
    setInterval(correrBusqueda, CADA_MS);
  }

  async function alNotificar(recurso) {
    const m = String(recurso || '').match(/^\/questions\/(\d{1,20})$/);
    if (m) await procesar(m[1]);
  }

  // ---------- Rutas (con API key) ----------
  const api = express.Router();
  api.get('/', async (req, res) => {
    try { res.json(await resumen()); } catch (e) { res.status(500).json({ error: errorCorto(e) }); }
  });

  // Qué haría con una pregunta inventada. Gasta IA (dentro del tope), pero no publica,
  // no avisa y no guarda nada. No mira stock ni precios.
  api.post('/probar', async (req, res) => {
    const original = String((req.body && req.body.pregunta) || '').trim();
    if (!original || original.length > MAX_TEXTO) return res.status(400).json({ error: 'Falta "pregunta" o es demasiado larga.' });
    if (!store.usarUpstash || !process.env.ANTHROPIC_API_KEY) return res.status(400).json({ error: 'Falta la clave de la IA o el almacenamiento durable.' });
    try {
      const pregunta = sinDatosPersonales(original, false);
      const previo = TAPADO.test(pregunta) ? 'La pregunta incluye un dato de contacto o un link.' : temaDelicado(pregunta);
      if (previo) return res.json({ accion: 'avisar', filas: [], motivo: previo, sin_ia: true, costo_usd: 0 });
      const r = await ia.elegir(pregunta, BASE);
      res.json({ accion: r.accion, filas: r.filas, motivo: r.motivo, sin_ia: false, costo_usd: r.costo_micro / 1e6 });
    } catch (e) {
      res.status(500).json({ error: errorCorto(e) });
    }
  });

  api.post('/conectar', async (req, res) => {
    const falta = faltantes();
    if (falta.length) return res.status(400).json({ error: 'Falta configurar: ' + falta.join(', ') });
    try {
      const url = (process.env.RENDER_EXTERNAL_URL || 'https://jopex-ml-backend.onrender.com') + '/webhooks/telegram';
      await tg('setWebhook', { url, secret_token: process.env.BOT_TELEGRAM_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
      res.json({ ok: true, url });
    } catch (e) {
      res.status(500).json({ error: errorCorto(e) });
    }
  });

  return { webhook, api, alNotificar, programar, correrBusqueda, alActualizar, motivoInvalido, temaDelicado, packsConvienen };
};
module.exports.temaDelicado = temaDelicado;
