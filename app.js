/* ==========================================================================
   BYE BYE — Carga de Pedidos con base compartida
   ==========================================================================
   Los pedidos se guardan en Supabase. Las preferencias locales (precios
   manuales, matches y próximo número) siguen guardadas en el navegador.
   ========================================================================== */

// --- Utilidades de texto -------------------------------------------------
function quitarAcentos(t) {
  return (t || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}
function norm(t) {
  return quitarAcentos(String(t || "")).toLowerCase().trim();
}
function escaparHTML(t) {
  return String(t || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
// Similitud simple entre dos textos (para el asistente de matching):
// cuenta palabras en común ponderadas por longitud, 0..1.
function similitud(a, b) {
  const wa = norm(a).split(/\s+/).filter(Boolean);
  const wb = norm(b).split(/\s+/).filter(Boolean);
  if (!wa.length || !wb.length) return 0;
  let comunes = 0;
  wa.forEach(w => { if (wb.includes(w)) comunes++; });
  return (2 * comunes) / (wa.length + wb.length);
}

// --- Persistencia local ----------------------------------------------------
const LS = {
  get(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch (e) { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore */ }
  }
};

const SUPABASE_URL = "https://gkjnmzjwipvklmasprbm.supabase.co";
const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_qtUYoJtLCRi_EUxnZaKjSQ_viHYK4QU";
const supabaseClient = window.supabase
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY)
  : null;

// Administración de catálogo vive en un proyecto separado del de pedidos.
// Notas de Pedido lo consulta directamente: así un alta o una modificación de
// curva queda disponible sin regenerar este archivo ni publicar otra versión.
const CATALOGO_SUPABASE_URL = "https://fkqiqyorfbihezpjfcru.supabase.co";
const CATALOGO_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_haY52hw5RgC7nzrJmamkMA_gf4VWmQ1";
const catalogoSupabaseClient = window.supabase
  ? window.supabase.createClient(CATALOGO_SUPABASE_URL, CATALOGO_SUPABASE_PUBLISHABLE_KEY)
  : null;
const CATALOGO_SITIO_BASE = "https://byebyeindumentaria.github.io/";
const catalogoCloud = new Map();
const catalogoVersiones = new Map();
let catalogoCloudInicializado = false;
let catalogoCloudActualizando = false;
let huellaCatalogoCloud = "";
let baseCompartidaLista = false;
let inventarioProductos = new Map();
let inventarioStock = [];
let inventarioMovimientos = [];

function rutaFotoCatalogo(src) {
  if (!src || typeof src !== "string") return null;
  if (/^https:\/\//i.test(src)) return src;
  if (/^images\/[\w./-]+\.(?:jpe?g|png|webp)(?:\?[^\s]*)?$/i.test(src)) {
    return new URL(src, CATALOGO_SITIO_BASE).href;
  }
  return null;
}

function prioridadColorFotoPedido(color) {
  const normalizado = norm(color);
  const partes = normalizado.split(/[\/+,&-]+/).map(parte => parte.trim()).filter(Boolean);
  const oscuros = ["negro", "black", "marino", "navy", "chocolate", "marron", "cafe", "petroleo", "bordo", "oliva", "militar", "azul oscuro", "gris oscuro", "verde oscuro"];
  if (oscuros.some(tono => normalizado.includes(tono))) return 0;
  const blancos = new Set(["blanco", "white", "off white", "offwhite", "blanco roto", "crudo", "marfil", "tiza"]);
  if (partes.length && partes.every(parte => blancos.has(parte))) return 4;
  const claros = ["beige", "arena", "celeste", "amarillo", "champagne", "avena", "manteca", "natural", "rosa palido", "gris claro"];
  if (claros.some(tono => normalizado.includes(tono))) return 3;
  if (normalizado.includes("melange") || normalizado.includes("pastel") || normalizado.includes("claro")) return 2;
  return 1;
}

// Devuelve EXCLUSIVAMENTE las fotos asociadas a botones de color. Las fotos
// generales de la galería pueden ser de modelo y deliberadamente no se usan
// como alternativa: si un color no tiene foto de producto, se muestra vacío.
function fotosProductoVinculadasAColores(producto) {
  const galeria = producto?.gallery || {};
  const fuentes = Array.isArray(galeria.sources) ? galeria.sources : [];
  const porIndice = galeria.colorGalleryIndexByNormalizedColor || {};
  const mapaAnterior = galeria.colorMap || {};
  const numeros = Array.isArray(galeria.photoNumbers) ? galeria.photoNumbers : [];
  const colores = (Array.isArray(producto?.colors) ? producto.colors : [])
    .map((color, indice) => ({ color, indice, prioridad: prioridadColorFotoPedido(color) }))
    .sort((a, b) => a.prioridad - b.prioridad || a.indice - b.indice);
  const resultado = [];

  colores.forEach(({ color, prioridad }) => {
    const colorNormalizado = norm(color);
    let indice = porIndice[colorNormalizado];
    if (!Number.isInteger(indice)) {
      const entrada = Object.entries(mapaAnterior).find(([nombre]) => norm(nombre) === colorNormalizado);
      if (entrada) {
        const valor = entrada[1];
        if (typeof valor === "string" && !/^\d+$/.test(valor)) {
          const directa = rutaFotoCatalogo(valor);
          if (directa) resultado.push({ src: directa, prioridad });
          return;
        }
        const numero = Number(valor);
        indice = numeros.length ? numeros.indexOf(numero) : numero - 1;
      }
    }
    const foto = Number.isInteger(indice) ? rutaFotoCatalogo(fuentes[indice]) : null;
    if (foto) resultado.push({ src: foto, prioridad });
  });

  const sinBlanco = resultado.filter(foto => foto.prioridad < 4);
  return [...new Set((sinBlanco.length ? sinBlanco : resultado).map(foto => foto.src))];
}

function normalizarProductoAdministracion(fila, catalogoAnterior) {
  const payload = fila?.payload;
  if (!payload?.name || payload.isHidden === true) return null;
  const anterior = catalogoAnterior.get(Number(fila.id)) || {};
  const packaging = payload.packaging ? {
    ...payload.packaging,
    porColor: payload.packingType === "single-color" || payload.packaging.porColor === true
  } : null;
  if (packaging && !Number(packaging.totalPieces)) {
    packaging.totalPieces = (packaging.rows || []).reduce((total, row) =>
      total + Object.values(row.sizePieces || {}).reduce((suma, cantidad) => suma + Number(cantidad || 0), 0), 0);
  }
  return {
    id: Number(fila.id),
    codigo: payload.orderNumber || anterior.codigo || null,
    nombre: payload.name,
    categoria: payload.category || "",
    subcategoria: payload.subcategory || "",
    descripcion: payload.description || "",
    colores: Array.isArray(payload.colors) ? payload.colors : [],
    talles: Array.isArray(payload.sizes) ? payload.sizes : [],
    imagenesProducto: fotosProductoVinculadasAColores(payload),
    packaging,
    enStock: payload.inStock !== false,
    precioReferencia: anterior.precioReferencia || null
  };
}

function aplicarCatalogoAdministracion() {
  const anterior = new Map(CATALOGO.map(producto => [Number(producto.id), producto]));
  const productos = [...catalogoCloud.values()]
    .map(fila => normalizarProductoAdministracion(fila, anterior))
    .filter(Boolean)
    .sort((a, b) => a.id - b.id);
  if (!productos.length) return;

  // Se muta el arreglo existente porque está declarado en el HTML publicado.
  CATALOGO.splice(0, CATALOGO.length, ...productos);
  construirItems();
  pedidoItems = pedidoItems.map(normalizarItemPedido);
  if (itemSeleccionado) {
    const actualizado = ITEMS.find(item => item.productoId === itemSeleccionado.productoId);
    if (actualizado) itemSeleccionado = { ...actualizado, varianteStock: itemSeleccionado.varianteStock };
    else limpiarSeleccion();
  }
  resultadosActuales = buscarItems(elBuscador.value, 25);
  renderResultados();
  renderTablaPedido();
  actualizarBarraEstado();
}

async function cargarFilasCatalogo(ids = null) {
  let consulta = catalogoSupabaseClient.from("catalog_products").select("id,version,payload").order("id");
  if (Array.isArray(ids)) consulta = consulta.in("id", ids);
  const { data, error } = await consulta;
  if (error) throw error;
  return data || [];
}

async function actualizarCatalogoDesdeAdministracion({ forzar = false } = {}) {
  if (!catalogoSupabaseClient || catalogoCloudActualizando || document.hidden) return;
  catalogoCloudActualizando = true;
  try {
    const { data: metadata, error } = await catalogoSupabaseClient
      .from("catalog_products")
      .select("id,version")
      .order("id");
    if (error) throw error;
    const huella = JSON.stringify((metadata || []).map(fila => [Number(fila.id), fila.version]));
    if (!forzar && catalogoCloudInicializado && huella === huellaCatalogoCloud) return;

    const idsActuales = new Set((metadata || []).map(fila => Number(fila.id)));
    for (const id of catalogoCloud.keys()) if (!idsActuales.has(id)) catalogoCloud.delete(id);
    const cambiados = catalogoCloudInicializado
      ? (metadata || []).filter(fila => catalogoVersiones.get(Number(fila.id)) !== fila.version).map(fila => Number(fila.id))
      : null;
    const filas = cambiados === null
      ? await cargarFilasCatalogo()
      : cambiados.length ? await cargarFilasCatalogo(cambiados) : [];
    filas.forEach(fila => catalogoCloud.set(Number(fila.id), fila));
    (metadata || []).forEach(fila => catalogoVersiones.set(Number(fila.id), fila.version));
    huellaCatalogoCloud = huella;
    catalogoCloudInicializado = true;
    aplicarCatalogoAdministracion();
    const estado = document.getElementById("estado-base");
    if (estado && baseCompartidaLista) estado.textContent = "Pedidos y catálogo sincronizados";
  } catch (error) {
    console.warn("Se conserva la última versión disponible del catálogo.", error);
  } finally {
    catalogoCloudActualizando = false;
  }
}

function filasStockProducto(productId) {
  return inventarioStock.filter(fila => fila.product_id === productId);
}

function unidadesColorPorCaja(item) {
  const cantidades = {};
  ((item.packaging || {}).rows || []).forEach(fila => {
    cantidades[fila.color] = (cantidades[fila.color] || 0) + Object.values(fila.sizePieces || {}).reduce((suma, valor) => suma + Number(valor || 0), 0);
  });
  return cantidades;
}

function asignacionesItem(item) {
  if (!item.productoId || !inventarioProductos.has(item.productoId)) return [];
  const producto = inventarioProductos.get(item.productoId);
  const cajas = Number(item.cajas || 0);
  if (producto.tracking_mode === "total") return [{ productId: item.productoId, variant: "TOTAL", quantity: cajas * Number(item.unidadesPorCaja || 0) }];
  const porColor = unidadesColorPorCaja(item);
  if (item.varianteStock && item.varianteStock !== "SURTIDO") {
    return [{ productId: item.productoId, variant: item.varianteStock, quantity: cajas * Number(porColor[item.varianteStock] || item.unidadesPorCaja || 0) }];
  }
  return Object.entries(porColor).map(([variant, unidades]) => ({ productId: item.productoId, variant, quantity: cajas * unidades }));
}

function asignacionesPedido(items = pedidoItems) {
  const acumuladas = new Map();
  items.flatMap(asignacionesItem).forEach(asignacion => {
    const clave = `${asignacion.productId}|${asignacion.variant}`;
    acumuladas.set(clave, { ...asignacion, quantity: (acumuladas.get(clave)?.quantity || 0) + asignacion.quantity });
  });
  return [...acumuladas.values()];
}

function disponibilidadAsignaciones(asignaciones) {
  return asignaciones.map(asignacion => {
    const fila = inventarioStock.find(stock => stock.product_id === asignacion.productId && stock.variant === asignacion.variant);
    return { ...asignacion, available: Number(fila?.quantity || 0), ok: Boolean(fila) && asignacion.quantity <= Number(fila.quantity) };
  });
}

function estadoStockItem(item) {
  const asignaciones = disponibilidadAsignaciones(asignacionesItem(item));
  return { asignaciones, ok: asignaciones.length > 0 && asignaciones.every(fila => fila.ok) };
}

function normalizarItemPedido(item) {
  const catalogo = ITEMS.find(candidato =>
    (item.productoId && candidato.productoId === item.productoId) ||
    (item.codigo && candidato.codigo === item.codigo && norm(candidato.nombre) === norm(item.nombre)) ||
    (!item.codigo && norm(candidato.nombre) === norm(item.nombre))
  );
  if (!catalogo) return { ...item, imagenes: [] };
  const packaging = catalogo.packaging;
  const variante = item.varianteStock;
  const filaVariante = variante && !["TOTAL", "SURTIDO"].includes(variante)
    ? (packaging?.rows || []).find(fila => norm(fila.color) === norm(variante))
    : null;
  const unidadesCurva = filaVariante
    ? Object.values(filaVariante.sizePieces || {}).reduce((suma, cantidad) => suma + Number(cantidad || 0), 0)
    : Number(packaging?.totalPieces || 0);
  return {
    ...item,
    productoId: catalogo.productoId,
    descripcion: catalogo.descripcion || item.descripcion || "",
    categoria: catalogo.categoria || item.categoria || "",
    subcategoria: catalogo.subcategoria || item.subcategoria || "",
    colores: [...(catalogo.colores || item.colores || [])],
    packaging,
    unidadesPorCaja: unidadesCurva > 0 ? unidadesCurva : item.unidadesPorCaja,
    // También corrige pedidos viejos: nunca conserva una miniatura de modelo.
    imagenes: [...(catalogo.imagenes || [])]
  };
}

// Los precios editados al cargar un pedido nunca se conservan para pedidos
// futuros. Se limpia cualquier ajuste manual de versiones anteriores.
let preciosManuales = {};
LS.set("bb_precios_manuales", preciosManuales);
let preciosImportados = LS.get("bb_precios_importados", {});   // {codigo: {nombre,descripcion,precio,hoja,archivo}}
let matches = LS.get("bb_matches", { matches: {}, ignorados: [] }); // {matches:{prodId:codigo}, ignorados:[prodId]}

// Al publicar una lista maestra nueva se eliminan una sola vez los precios
// viejos guardados en cada navegador, para que no pisen la actualización.
const VERSION_LISTA_MAESTRA = "2026-09-29-precios-hombre";
if (LS.get("bb_version_lista_maestra", "") !== VERSION_LISTA_MAESTRA) {
  preciosManuales = {};
  preciosImportados = {};
  matches = { matches: {}, ignorados: [] };
  LS.set("bb_precios_manuales", preciosManuales);
  LS.set("bb_precios_importados", preciosImportados);
  LS.set("bb_matches", matches);
  LS.set("bb_version_lista_maestra", VERSION_LISTA_MAESTRA);
}

function guardarPreciosManuales() { LS.set("bb_precios_manuales", preciosManuales); }
function guardarPreciosImportados() { LS.set("bb_precios_importados", preciosImportados); }
function guardarMatches() { LS.set("bb_matches", matches); }

// --- Construcción de la base unificada de ítems buscables ------------------
let ITEMS = [];

function construirItems() {
  const items = [];
  const articulosUsados = new Set();
  const codigosCatalogo = new Set();

  CATALOGO.forEach(p => {
    // Esta colección viene del vínculo de cada botón de color. No se usa
    // `p.imagenes` como alternativa porque puede contener fotos con modelos.
    const imagenesProducto = Array.isArray(p.imagenesProducto)
      ? p.imagenesProducto.filter(Boolean)
      : [];
    let codigo = p.codigo || (matches.matches[String(p.id)] || null);
    if (codigo) {
      codigosCatalogo.add(codigo);
      articulosUsados.add(`${codigo}|${norm(p.nombre)}`);
    }
    const filasInventario = filasStockProducto(p.id);
    const enStock = inventarioProductos.has(p.id)
      ? filasInventario.some(fila => Number(fila.quantity || 0) > 0)
      : p.enStock !== false;

    let precio = null, origen = null;
    if (p.precioReferencia) {
      // Precio confirmado por nombre por Claude/Valentina. Tiene prioridad
      // sobre el precio "de base" por código en los casos donde el código
      // del catálogo está duplicado entre dos productos distintos (por
      // ejemplo TD1413 o Z8069, usados a la vez para la versión "largo" y
      // "corto" de un mismo modelo) — así cada uno conserva SU precio real
      // en vez de heredar por error el precio del otro.
      precio = p.precioReferencia.precio; origen = "referencia_nombre";
    } else if (codigo && preciosImportados[codigo]?.precio != null) {
      precio = preciosImportados[codigo].precio; origen = "importado";
    } else if (codigo && PRECIOS_BASE_MAP[codigo]) {
      precio = PRECIOS_BASE_MAP[codigo].precio; origen = "base";
    }

    items.push({
      idItem: "prod:" + p.id,
      productoId: p.id,
      codigo,
      nombre: p.nombre,
      descripcion: p.descripcion,
      categoria: p.categoria,
      subcategoria: p.subcategoria,
      colores: p.colores || [],
      imagenes: imagenesProducto,
      packaging: p.packaging || null,
      precio,
      precioOrigen: origen,
      enStock,
      tieneFoto: imagenesProducto.length > 0,
      busqueda: norm(`${p.nombre} ${codigo || ""} ${p.subcategoria} ${p.descripcion}`)
    });
  });

  // Artículos de precio que no corresponden a un producto del catálogo.
  // Se deduplican por código + nombre (no sólo por código), porque algunos
  // códigos se usan para dos prendas distintas, como Tonara/Tonara Hood.
  const todosLosArticulos = {};
  const nombresPorCodigo = {};
  PRECIOS_BASE.forEach(art => {
    if (!nombresPorCodigo[art.codigo]) nombresPorCodigo[art.codigo] = new Set();
    nombresPorCodigo[art.codigo].add(norm(art.nombre));
  });
  PRECIOS_BASE.forEach(art => { todosLosArticulos[`${art.codigo}|${norm(art.nombre)}`] = art; });
  Object.values(preciosImportados).forEach(art => {
    if (art && art.codigo) todosLosArticulos[`${art.codigo}|${norm(art.nombre)}`] = art;
  });
  Object.entries(todosLosArticulos).forEach(([claveArticulo, art]) => {
    if (articulosUsados.has(claveArticulo)) return;
    const codigo = art.codigo;
    // Si el código ya está en el catálogo y la lista sólo tiene un nombre
    // para ese código, se trata de la misma prenda con una redacción distinta.
    // Sólo agregamos una opción adicional cuando la lista confirma que el
    // código se comparte entre prendas diferentes.
    if (codigosCatalogo.has(codigo) && (nombresPorCodigo[codigo]?.size || 0) <= 1) return;
    const precio = art.precio;
    const origen = "importado";
    items.push({
      idItem: "codigo:" + codigo,
      productoId: null,
      codigo,
      nombre: art.nombre || codigo,
      descripcion: art.descripcion || "",
      categoria: "",
      subcategoria: art.hoja || "",
      imagenes: [],
      precio,
      precioOrigen: origen,
      enStock: true,
      tieneFoto: false,
      busqueda: norm(`${art.nombre || ""} ${codigo} ${art.descripcion || ""}`)
    });
  });

  ITEMS = items;
}

const PRECIOS_BASE_MAP = {};
PRECIOS_BASE.forEach(a => { PRECIOS_BASE_MAP[a.codigo] = a; });

function buscarItems(consulta, limite = 25) {
  const q = norm(consulta);
  if (!q) return ITEMS.slice(0, limite);
  const palabras = q.split(/\s+/).filter(Boolean);
  let resultados = ITEMS.filter(it => palabras.every(p => it.busqueda.includes(p)));
  resultados.sort((a, b) => {
    const aPref = a.codigo && norm(a.codigo).startsWith(q) ? 0 : 1;
    const bPref = b.codigo && norm(b.codigo).startsWith(q) ? 0 : 1;
    if (aPref !== bPref) return aPref - bPref;
    const aFoto = a.tieneFoto ? 0 : 1, bFoto = b.tieneFoto ? 0 : 1;
    if (aFoto !== bFoto) return aFoto - bFoto;
    return a.nombre.localeCompare(b.nombre);
  });
  return resultados.slice(0, limite);
}

/* ==========================================================================
   BUSCADOR / AUTOCOMPLETADO
   ========================================================================== */
const elBuscador = document.getElementById("buscador");
const elResultados = document.getElementById("resultados");
let resultadosActuales = [];
let itemSeleccionado = null;

function renderResultados() {
  elResultados.innerHTML = "";
  resultadosActuales.forEach((it, i) => {
    const li = document.createElement("li");
    li.dataset.index = i;
    const spanNombre = document.createElement("span");
    spanNombre.textContent = it.nombre + (it.tieneFoto ? "" : "");
    const spanCodigo = document.createElement("span");
    spanCodigo.className = it.tieneFoto ? "codigo" : "codigo sinfoto";
    spanCodigo.textContent = (it.codigo || "sin código") + (it.tieneFoto ? "" : " · sin foto");
    li.appendChild(spanNombre);
    li.appendChild(spanCodigo);
    li.addEventListener("click", () => seleccionarItem(it));
    elResultados.appendChild(li);
  });
  elResultados.classList.toggle("visible", resultadosActuales.length > 0);
}

elBuscador.addEventListener("input", () => {
  resultadosActuales = buscarItems(elBuscador.value, 25);
  renderResultados();
});

elBuscador.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown" && resultadosActuales.length) {
    e.preventDefault();
    const primero = elResultados.querySelector("li");
    if (primero) { primero.classList.add("activo"); primero.focus(); }
  } else if (e.key === "Enter" && resultadosActuales.length) {
    e.preventDefault();
    seleccionarItem(resultadosActuales[0]);
  }
});

function rutaImagen(imagenes) {
  return imagenes && imagenes.length ? imagenes[0] : null;
}

// Genera un <img> que va probando, EN ORDEN, todas las fotos candidatas de
// un producto (prod_X_1, prod_X_2, prod_X_3...) hasta encontrar una que
// realmente exista en la carpeta images/. Si ninguna existe, se reemplaza
// por el HTML de "placeholderHtml" (por ejemplo, un cartel "Sin imagen").
// Esto soluciona el caso de productos a los que les borraste/cambiaste la
// foto 1 pero sí tienen la 2, la 3, etc.
function construirImgConFallback(imagenes, atributosImg, placeholderHtml) {
  const lista = (imagenes || []).filter(Boolean);
  if (!lista.length) return placeholderHtml;
  const listaAttr = encodeURIComponent(JSON.stringify(lista));
  const placeholderAttr = encodeURIComponent(placeholderHtml);
  return `<img ${atributosImg} data-fotos="${listaAttr}" data-idx="0" data-placeholder="${placeholderAttr}" data-foto-pendiente="1" alt="" onerror="manejarErrorImagen(this)">`;
}

// Segunda barrera global: además del vínculo color→foto, se inspeccionan los
// píxeles. Esto cubre vínculos mal cargados (por ejemplo una imagen blanca
// asociada por error a "Negro") y se aplica a selector, pedido y PDF.
const PUNTAJE_FOTO_PEDIDO_CACHE = new Map();

async function puntajeFotoNoBlanca(src) {
  if (PUNTAJE_FOTO_PEDIDO_CACHE.has(src)) return PUNTAJE_FOTO_PEDIDO_CACHE.get(src);
  const promesa = (async () => {
    try {
      const respuesta = await fetch(src, { cache: "force-cache" });
      if (!respuesta.ok) return null;
      const bitmap = await createImageBitmap(await respuesta.blob());
      const lado = 64;
      const canvas = document.createElement("canvas");
      canvas.width = lado;
      canvas.height = lado;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const escala = Math.min(lado / bitmap.width, lado / bitmap.height);
      const ancho = bitmap.width * escala;
      const alto = bitmap.height * escala;
      ctx.drawImage(bitmap, (lado - ancho) / 2, (lado - alto) / 2, ancho, alto);
      if (bitmap.close) bitmap.close();
      const pixeles = ctx.getImageData(0, 0, lado, lado).data;
      let oscuros = 0;
      for (let i = 0; i < pixeles.length; i += 4) {
        if (pixeles[i + 3] < 32) continue;
        const luz = 0.2126 * pixeles[i] + 0.7152 * pixeles[i + 1] + 0.0722 * pixeles[i + 2];
        if (luz < 220) oscuros += 1;
        if (luz < 180) oscuros += 2;
        if (luz < 130) oscuros += 3;
      }
      return oscuros / (lado * lado);
    } catch (error) {
      return null;
    }
  })();
  PUNTAJE_FOTO_PEDIDO_CACHE.set(src, promesa);
  return promesa;
}

async function priorizarFotosPorContenido(imagenes) {
  const lista = [...new Set((imagenes || []).filter(Boolean))];
  if (lista.length < 2 || typeof createImageBitmap !== "function") return lista;
  const puntajes = await Promise.all(lista.map(puntajeFotoNoBlanca));
  const evaluadas = lista.map((src, indice) => ({ src, indice, puntaje: puntajes[indice] }));
  const noBlancas = evaluadas.filter(foto => foto.puntaje != null && foto.puntaje >= 0.12);
  return (noBlancas.length ? noBlancas : evaluadas)
    .sort((a, b) => {
      if (a.puntaje == null && b.puntaje == null) return a.indice - b.indice;
      if (a.puntaje == null) return 1;
      if (b.puntaje == null) return -1;
      return b.puntaje - a.puntaje || a.indice - b.indice;
    })
    .map(foto => foto.src);
}

async function hidratarFotoPedido(img) {
  if (!img?.dataset?.fotoPendiente || img.dataset.fotoCargando) return;
  img.dataset.fotoCargando = "1";
  let lista = [];
  try { lista = JSON.parse(decodeURIComponent(img.dataset.fotos || "[]")); } catch (error) { lista = []; }
  lista = await priorizarFotosPorContenido(lista);
  if (!img.isConnected) return;
  if (!lista.length) {
    manejarErrorImagen(img);
    return;
  }
  img.dataset.fotos = encodeURIComponent(JSON.stringify(lista));
  img.dataset.idx = "0";
  delete img.dataset.fotoPendiente;
  delete img.dataset.fotoCargando;
  img.src = lista[0];
}

function hidratarFotosPedidoEn(nodo) {
  if (nodo?.matches?.("img[data-foto-pendiente]")) hidratarFotoPedido(nodo);
  nodo?.querySelectorAll?.("img[data-foto-pendiente]").forEach(hidratarFotoPedido);
}

const observadorFotosPedido = new MutationObserver(cambios => {
  cambios.forEach(cambio => cambio.addedNodes.forEach(hidratarFotosPedidoEn));
});
observadorFotosPedido.observe(document.documentElement, { childList: true, subtree: true });
hidratarFotosPedidoEn(document);

// Se llama sola cuando una foto no carga: prueba la siguiente de la lista;
// si ya no quedan más, muestra el placeholder correspondiente.
function manejarErrorImagen(img) {
  let lista = [];
  try { lista = JSON.parse(decodeURIComponent(img.dataset.fotos || "[]")); } catch (e) { lista = []; }
  const idx = parseInt(img.dataset.idx || "0", 10) + 1;
  if (idx < lista.length) {
    img.dataset.idx = String(idx);
    img.onerror = () => manejarErrorImagen(img);
    img.src = lista[idx];
  } else {
    const tmp = document.createElement("div");
    tmp.innerHTML = decodeURIComponent(img.dataset.placeholder || "");
    img.replaceWith(...tmp.childNodes);
  }
}

function celdaFotoHTML(imagenes, claseImg, claseVacia) {
  return construirImgConFallback(
    imagenes,
    `class="${claseImg}"`,
    `<div class="${claseVacia}">Sin imagen</div>`
  );
}

function renderCurvaCaja(item) {
  const cont = document.getElementById("curva-caja");
  const label = document.getElementById("label-unidcaja");
  const input = document.getElementById("in-unidcaja");
  const pack = item?.packaging;
  input.readOnly = false;
  input.placeholder = "-";
  label.classList.toggle("automatico", !!pack?.totalPieces);
  if (!pack) {
    input.value = "";
    cont.textContent = "";
    cont.style.display = item ? "block" : "none";
    return;
  }
  const color = item.varianteStock;
  const selected = color && !["TOTAL", "SURTIDO"].includes(color);
  const rows = (pack.rows || []).filter(r => !selected || r.color === color);
  const talles = [...new Set(rows.flatMap(r => Object.keys(r.sizePieces || {})))];
  const rowTotal = r => Object.values(r.sizePieces || {}).reduce((sum, n) => sum + (Number(n) || 0), 0);
  const selectedTotal = selected && !pack.pendienteConfirmacion ? rows.reduce((sum, r) => sum + rowTotal(r), 0) : 0;
  const units = selectedTotal || pack.totalPieces;
  input.value = units > 0 ? units : "";
  const title = pack.pendienteConfirmacion
    ? "Curva pendiente de confirmar"
    : selected ? "Caja de " + color + ": " + units + " unidades"
    : pack.porColor ? "Caja por color: " + units + " unidades (cada fila es una alternativa)"
    : "Caja surtida: " + units + " unidades";
  const note = pack.pendienteConfirmacion || "";
  const header = "<tr><th>Color</th>" + talles.map(t => "<th>" + escaparHTML(t) + "</th>").join("") + "<th>Total</th></tr>";
  const body = rows.map(r => "<tr><td>" + escaparHTML(r.color) + "</td>" + talles.map(t => "<td>" + (r.sizePieces?.[t] == null ? "-" : r.sizePieces[t]) + "</td>").join("") + "<td>" + (Object.keys(r.sizePieces || {}).length && Object.values(r.sizePieces).every(v => v != null) ? rowTotal(r) : "-") + "</td></tr>").join("");
  cont.innerHTML = (units > 0 ? '<div class="titulo-curva">' + escaparHTML(title) + '</div>' : '') +
    (rows.length ? '<table><thead>' + header + '</thead><tbody>' + body + '</tbody></table>' : '') +
    '';
  cont.style.display = "block";
}

function seleccionarItem(it) {
  itemSeleccionado = it;
  document.getElementById("preview-nombre").textContent = it.nombre;
  let textoCodigo = it.codigo ? it.codigo : "Sin código propio";
  if (!it.codigo && it.precioOrigen === "referencia_nombre") {
    textoCodigo += " · precio de referencia (vinculado por nombre, sin código de artículo todavía)";
  }
  document.getElementById("preview-codigo").textContent = textoCodigo;
  document.getElementById("preview-precio").value = it.precio != null ? it.precio.toFixed(2) : "";

  const foto = document.getElementById("preview-foto");
  foto.innerHTML = construirImgConFallback(
    it.imagenes,
    `style="width:100%;height:100%;object-fit:contain"`,
    `<span class="sin">Sin imagen</span>`
  );

  elResultados.classList.remove("visible");
  renderCurvaCaja(it);
  renderSelectorStock(it);
  const observacionItem = document.getElementById("in-observacion-item");
  observacionItem.value = "";
  observacionItem.placeholder = it.packaging?.porColor
    ? `Obligatorio: indicá un color (${(it.colores || []).join(", ")})`
    : it.colores && it.colores.length
    ? `Colores disponibles: ${it.colores.join(", ")}`
    : "Ej.: Negro y beige; priorizar talle M";
  document.getElementById("in-cajas").focus();
  document.getElementById("in-cajas").select();
  recalcularUnidades();
}

function renderSelectorStock(item) {
  const panel = document.getElementById("selector-stock");
  const select = document.getElementById("in-stock-variante");
  const producto = inventarioProductos.get(item.productoId);
  panel.style.display = "block";
  if (!producto) {
    select.innerHTML = '<option value="">Sin variantes</option>';
    select.disabled = true;
    return;
  }
  const filas = filasStockProducto(item.productoId);
  if (producto.tracking_mode === "total") {
    select.innerHTML = '<option value="TOTAL">General</option>';
    select.value = "TOTAL";
    select.disabled = true;
    itemSeleccionado.varianteStock = "TOTAL";
  } else {
    select.innerHTML = '<option value="">Elegí una opción…</option>' + (item.packaging?.porColor ? '' : '<option value="SURTIDO">Caja surtida (según curva)</option>') +
      filas.map(fila => `<option value="${escaparHTML(fila.variant)}">${escaparHTML(fila.variant)}</option>`).join("");
    select.disabled = false;
  }
  const actualizar = () => {
    itemSeleccionado.varianteStock = select.value;
    renderCurvaCaja(itemSeleccionado);
    recalcularUnidades();
  };
  select.onchange = actualizar;
  actualizar();
}

function recalcularUnidades() {
  const cajas = parseInt(document.getElementById("in-cajas").value || "0", 10) || 0;
  const unidCaja = parseInt(document.getElementById("in-unidcaja").value || "0", 10) || 0;
  document.getElementById("total-unid").textContent = `= ${cajas * unidCaja} unidad(es)`;
}
document.getElementById("in-cajas").addEventListener("input", recalcularUnidades);
document.getElementById("in-unidcaja").addEventListener("input", recalcularUnidades);

["in-cajas", "in-unidcaja", "preview-precio"].forEach(id => {
  document.getElementById(id).addEventListener("keydown", e => {
    if (e.key === "Enter") { e.preventDefault(); agregarItemAlPedido(); }
  });
});
document.getElementById("btn-agregar").addEventListener("click", agregarItemAlPedido);

/* ==========================================================================
   PEDIDO ACTUAL
   ========================================================================== */
let pedidoItems = [];
let pedidoActualId = null;
let pedidoConCambios = false;
let cargandoPedido = false;
let pedidosGuardados = LS.get("bb_pedidos_guardados", []);
if (!Array.isArray(pedidosGuardados)) pedidosGuardados = [];

function marcarPedidoConCambios() {
  if (cargandoPedido) return;
  pedidoConCambios = true;
  document.getElementById("indicador-cambios").classList.remove("oculto");
}

function marcarPedidoGuardado() {
  pedidoConCambios = false;
  document.getElementById("indicador-cambios").classList.add("oculto");
}

function claseEstado(estado) {
  return "estado-" + norm(estado).replace(/\s+/g, "-");
}

function actualizarEstiloEstado() {
  const select = document.getElementById("f-estado");
  select.className = `estado-pedido ${claseEstado(select.value)}`;
}

function datosPedidoActual() {
  const resumen = obtenerResumen();
  return {
    id: pedidoActualId || (crypto.randomUUID ? crypto.randomUUID() : `pedido-${Date.now()}`),
    numero: document.getElementById("f-numero").value.trim(),
    fecha: document.getElementById("f-fecha").value.trim(),
    cliente: document.getElementById("f-cliente").value.trim(),
    telefono: document.getElementById("f-telefono").value.trim(),
    transporte: document.getElementById("f-transporte").value.trim(),
    observaciones: document.getElementById("f-observaciones").value,
    estado: document.getElementById("f-estado").value,
    descuento: document.getElementById("in-descuento").value,
    envio: document.getElementById("in-envio").value,
    items: pedidoItems.map(item => ({ ...item, imagenes: [...(item.imagenes || [])] })),
    stockAllocations: asignacionesPedido(),
    total: resumen.total,
    actualizadoEn: new Date().toISOString()
  };
}

function filaPedido(pedido) {
  return {
    id: pedido.id,
    number: pedido.numero || `SIN-NUMERO-${pedido.id}`,
    customer: pedido.cliente || "",
    status: pedido.estado || "Borrador",
    order_date: null,
    payload: pedido,
    updated_at: pedido.actualizadoEn || new Date().toISOString()
  };
}

async function guardarPedidoActual() {
  if (!baseCompartidaLista) {
    alert("La base compartida todavía no está conectada. Volvé a ingresar e intentá nuevamente.");
    return;
  }
  const pedido = datosPedidoActual();
  const { error } = await supabaseClient.rpc("save_order_with_inventory", { p_order: pedido });
  if (error) {
    console.error(error);
    alert(error.code === "23505"
      ? "Ya existe otro pedido con ese número. Cambiá el número e intentá nuevamente."
      : `No se pudo guardar el pedido: ${error.message || "revisá la conexión e intentá nuevamente."}`);
    return;
  }
  pedidoActualId = pedido.id;
  pedidosGuardados = [pedido, ...pedidosGuardados.filter(item => item.id !== pedido.id)];
  LS.set("bb_pedidos_guardados", pedidosGuardados);
  await cargarInventario();
  marcarPedidoGuardado();
  renderHistorialPedidos();
  alert(`Pedido ${pedido.numero || "sin número"} guardado como ${pedido.estado}.`);
}

function cargarPedidoGuardado(id) {
  const pedido = pedidosGuardados.find(item => item.id === id);
  if (!pedido) return;
  if (pedidoConCambios && !confirm("Hay cambios sin guardar. ¿Descartarlos y abrir otro pedido?")) return;
  cargandoPedido = true;
  pedidoActualId = pedido.id;
  document.getElementById("f-numero").value = pedido.numero || "";
  document.getElementById("f-fecha").value = pedido.fecha || "";
  document.getElementById("f-cliente").value = pedido.cliente || "";
  document.getElementById("f-telefono").value = pedido.telefono || "";
  document.getElementById("f-transporte").value = pedido.transporte || "";
  document.getElementById("f-observaciones").value = pedido.observaciones || "";
  document.getElementById("f-estado").value = pedido.estado || "Borrador";
  document.getElementById("in-descuento").value = pedido.descuento || 0;
  document.getElementById("in-envio").value = pedido.envio || 0;
  pedidoItems = (pedido.items || []).map(item => normalizarItemPedido({ ...item, imagenes: [...(item.imagenes || [])] }));
  actualizarEstiloEstado();
  renderTablaPedido();
  cargandoPedido = false;
  marcarPedidoGuardado();
  cerrarModal("modal-historial");
}

function nuevoPedido() {
  if (pedidoConCambios && !confirm("Hay cambios sin guardar. ¿Crear un pedido nuevo igualmente?")) return;
  cargandoPedido = true;
  pedidoActualId = null;
  pedidoItems = [];
  document.getElementById("f-numero").value = siguienteNumeroPedido();
  document.getElementById("f-fecha").value = new Date().toLocaleDateString("es-AR");
  ["f-cliente", "f-telefono", "f-transporte", "f-observaciones"].forEach(id => document.getElementById(id).value = "");
  document.getElementById("f-estado").value = "Borrador";
  document.getElementById("in-descuento").value = 0;
  document.getElementById("in-envio").value = 0;
  actualizarEstiloEstado();
  renderTablaPedido();
  cargandoPedido = false;
  marcarPedidoGuardado();
}

function renderHistorialPedidos() {
  const lista = document.getElementById("lista-pedidos");
  if (!lista) return;
  const busqueda = norm(document.getElementById("buscar-pedidos").value);
  const estado = document.getElementById("filtrar-estado").value;
  const visibles = pedidosGuardados.filter(pedido =>
    (!busqueda || norm(`${pedido.numero} ${pedido.cliente}`).includes(busqueda)) &&
    (!estado || pedido.estado === estado)
  );
  lista.innerHTML = visibles.length ? visibles.map(pedido => `
    <div class="pedido-guardado">
      <div><strong>${escaparHTML(pedido.numero || "Sin número")} · ${escaparHTML(pedido.cliente || "Cliente sin completar")}</strong><div class="meta">${escaparHTML(pedido.fecha || "Sin fecha")} · <span class="${claseEstado(pedido.estado || "Borrador")}">${escaparHTML(pedido.estado || "Borrador")}</span> · ${(pedido.items || []).length} prendas · $${Number(pedido.total || 0).toFixed(2)}</div></div>
      <div class="acciones-registro"><button class="btn btn-acento" data-abrir-pedido="${pedido.id}">Abrir y editar</button><button class="btn" data-borrar-pedido="${pedido.id}">Eliminar</button></div>
    </div>`).join("") : '<div id="estado-vacio">No hay pedidos que coincidan con la búsqueda.</div>';
  lista.querySelectorAll("[data-abrir-pedido]").forEach(btn => btn.addEventListener("click", () => cargarPedidoGuardado(btn.dataset.abrirPedido)));
  lista.querySelectorAll("[data-borrar-pedido]").forEach(btn => btn.addEventListener("click", async () => {
    const pedido = pedidosGuardados.find(item => item.id === btn.dataset.borrarPedido);
    if (!pedido || !confirm(`¿Eliminar el pedido ${pedido.numero || "sin número"}?`)) return;
    const { error } = await supabaseClient.rpc("delete_order_with_inventory", { p_order_id: pedido.id });
    if (error) {
      console.error(error);
      alert(`No se pudo eliminar el pedido: ${error.message || "error desconocido"}`);
      return;
    }
    pedidosGuardados = pedidosGuardados.filter(item => item.id !== pedido.id);
    LS.set("bb_pedidos_guardados", pedidosGuardados);
    await cargarInventario();
    renderHistorialPedidos();
  }));
}

function agregarItemAlPedido() {
  if (!itemSeleccionado) return;
  const cajas = parseInt(document.getElementById("in-cajas").value || "0", 10) || 0;
  const unidCaja = parseInt(document.getElementById("in-unidcaja").value || "0", 10) || 0;
  const precio = parseFloat((document.getElementById("preview-precio").value || "0").replace(",", ".")) || 0;
  const observacion = document.getElementById("in-observacion-item").value.trim();
  if (cajas <= 0 || unidCaja <= 0) return;
  const productoInventario = inventarioProductos.get(itemSeleccionado.productoId);
  if (productoInventario?.tracking_mode === "color" && !itemSeleccionado.varianteStock) {
    alert("Elegí el color o la opción de caja surtida antes de agregar el producto.");
    document.getElementById("in-stock-variante").focus();
    return;
  }
  const nuevoItem = {
    productoId: itemSeleccionado.productoId,
    codigo: itemSeleccionado.codigo,
    nombre: itemSeleccionado.nombre,
    descripcion: itemSeleccionado.descripcion || "",
    categoria: itemSeleccionado.categoria || "",
    subcategoria: itemSeleccionado.subcategoria || "",
    colores: [...(itemSeleccionado.colores || [])],
    imagenes: itemSeleccionado.imagenes,
    enStock: itemSeleccionado.enStock,
    packaging: itemSeleccionado.packaging,
    varianteStock: itemSeleccionado.varianteStock || null,
    cajas, unidadesPorCaja: unidCaja, precioUnitario: precio, observacion
  };
  pedidoItems.push(nuevoItem);
  marcarPedidoConCambios();
  renderTablaPedido();
  limpiarSeleccion();
}

function limpiarSeleccion() {
  itemSeleccionado = null;
  document.getElementById("preview-nombre").textContent = "Ningún producto seleccionado";
  document.getElementById("preview-codigo").textContent = "";
  document.getElementById("preview-precio").value = "";
  document.getElementById("in-observacion-item").value = "";
  document.getElementById("in-observacion-item").placeholder = "Ej.: Negro y beige; priorizar talle M";
  document.getElementById("preview-foto").innerHTML = `<span class="sin">Sin<br>selección</span>`;
  document.getElementById("in-cajas").value = "1";
  document.getElementById("in-unidcaja").value = "1";
  document.getElementById("in-unidcaja").readOnly = false;
  document.getElementById("label-unidcaja").classList.remove("automatico");
  document.getElementById("curva-caja").style.display = "none";
  document.getElementById("curva-caja").innerHTML = "";
  document.getElementById("selector-stock").style.display = "none";
  document.getElementById("in-stock-variante").innerHTML = "";
  recalcularUnidades();
  elBuscador.value = "";
  resultadosActuales = [];
  renderResultados();
  elBuscador.focus();
}

function renderTablaPedido() {
  const tbody = document.getElementById("tbody-pedido");
  tbody.innerHTML = "";
  document.getElementById("estado-vacio").style.display = pedidoItems.length ? "none" : "block";

  pedidoItems.forEach((it, i) => {
    const unidTot = it.cajas * it.unidadesPorCaja;
    const subtotal = unidTot * it.precioUnitario;
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${celdaFotoHTML(it.imagenes, "miniatura", "miniatura-vacia")}</td>
      <td>${it.codigo || "-"}</td>
      <td>${it.nombre}</td>
      <td>${it.varianteStock ? `<strong>${escaparHTML(it.varianteStock === "SURTIDO" ? "Caja surtida" : it.varianteStock)}</strong><br>` : ""}<textarea class="observacion-item" data-idx="${i}" data-campo="observacion" placeholder="Observación">${escaparHTML(it.observacion || "")}</textarea></td>
      <td><input type="number" min="1" value="${it.cajas}" data-idx="${i}" data-campo="cajas" style="width:56px"></td>
      <td><input type="number" min="1" value="${it.unidadesPorCaja}" data-idx="${i}" data-campo="unidades" style="width:68px" ${inventarioProductos.has(it.productoId) ? "readonly" : ""}></td>
      <td><input type="number" step="0.01" value="${it.precioUnitario}" data-idx="${i}" data-campo="precio" style="width:74px"></td>
      <td>$${subtotal.toFixed(2)}</td>
      <td><button class="btn-borrar" data-idx="${i}">✕</button></td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll("input[data-campo='cajas']").forEach(inp => {
    inp.addEventListener("change", e => {
      const idx = +e.target.dataset.idx;
      pedidoItems[idx].cajas = parseInt(e.target.value || "0", 10) || 0;
      marcarPedidoConCambios();
      renderTablaPedido();
    });
  });
  tbody.querySelectorAll("input[data-campo='unidades']").forEach(inp => {
    inp.addEventListener("input", e => {
      const idx = +e.target.dataset.idx;
      pedidoItems[idx].unidadesPorCaja = parseInt(e.target.value || "0", 10) || 0;
      marcarPedidoConCambios();
      recalcularResumen();
      const tds = e.target.closest("tr").querySelectorAll("td");
      const unidTot = pedidoItems[idx].cajas * pedidoItems[idx].unidadesPorCaja;
      tds[7].textContent = "$" + (unidTot * pedidoItems[idx].precioUnitario).toFixed(2);
    });
  });
  tbody.querySelectorAll("input[data-campo='precio']").forEach(inp => {
    inp.addEventListener("input", e => {
      const idx = +e.target.dataset.idx;
      pedidoItems[idx].precioUnitario = parseFloat((e.target.value || "0").replace(",", ".")) || 0;
      marcarPedidoConCambios();
      recalcularResumen();
      const tds = e.target.closest("tr").querySelectorAll("td");
      const unidTot = pedidoItems[idx].cajas * pedidoItems[idx].unidadesPorCaja;
      tds[7].textContent = "$" + (unidTot * pedidoItems[idx].precioUnitario).toFixed(2);
    });
  });
  tbody.querySelectorAll("textarea[data-campo='observacion']").forEach(inp => {
    inp.addEventListener("input", e => {
      pedidoItems[+e.target.dataset.idx].observacion = e.target.value;
      marcarPedidoConCambios();
    });
  });
  tbody.querySelectorAll(".btn-borrar").forEach(btn => {
    btn.addEventListener("click", e => {
      pedidoItems.splice(+e.target.dataset.idx, 1);
      marcarPedidoConCambios();
      renderTablaPedido();
    });
  });

  recalcularResumen();
}

function obtenerResumen() {
  const subtotal = pedidoItems.reduce((acc, it) => acc + it.cajas * it.unidadesPorCaja * it.precioUnitario, 0);
  const totalUnidades = pedidoItems.reduce((acc, it) => acc + it.cajas * it.unidadesPorCaja, 0);
  const descuentoPct = parseFloat(document.getElementById("in-descuento").value || "0") || 0;
  const envio = parseFloat(document.getElementById("in-envio").value || "0") || 0;
  const montoDescuento = subtotal * (descuentoPct / 100);
  const total = subtotal - montoDescuento + envio;
  return { subtotal, totalUnidades, descuentoPct, envio, montoDescuento, total };
}

function recalcularResumen() {
  const r = obtenerResumen();
  document.getElementById("txt-subtotal").textContent = `Subtotal: $${r.subtotal.toFixed(2)}`;
  document.getElementById("txt-total-unidades").textContent = `TOTAL UNIDADES: ${r.totalUnidades}`;
  document.getElementById("txt-total").textContent = `TOTAL: $${r.total.toFixed(2)}`;
}
document.getElementById("in-descuento").addEventListener("input", recalcularResumen);
document.getElementById("in-envio").addEventListener("input", recalcularResumen);

document.getElementById("btn-vaciar").addEventListener("click", () => {
  if (pedidoItems.length && !confirm("¿Vaciar la selección actual?")) return;
  pedidoItems = [];
  marcarPedidoConCambios();
  renderTablaPedido();
});

/* ==========================================================================
   NÚMERO DE PEDIDO / DATOS DE CABECERA
   ========================================================================== */
function siguienteNumeroPedido() {
  let n = LS.get("bb_siguiente_numero", 1);
  return String(n).padStart(4, "0");
}
document.getElementById("f-numero").value = siguienteNumeroPedido();
document.getElementById("f-fecha").value = new Date().toLocaleDateString("es-AR");

/* ==========================================================================
   GENERAR Y DESCARGAR PDF DIRECTAMENTE
   ========================================================================== */
let libreriasPdfCargadas = false;

function cargarScriptExterno(src) {
  return new Promise((resolve, reject) => {
    const existente = document.querySelector(`script[src="${src}"]`);
    if (existente) {
      if (existente.dataset.cargado === "si") resolve();
      else {
        existente.addEventListener("load", resolve, { once: true });
        existente.addEventListener("error", reject, { once: true });
      }
      return;
    }
    const script = document.createElement("script");
    script.src = src;
    script.onload = () => { script.dataset.cargado = "si"; resolve(); };
    script.onerror = () => reject(new Error(`No se pudo cargar ${src}`));
    document.head.appendChild(script);
  });
}

async function cargarLibreriasPDF() {
  if (libreriasPdfCargadas && window.jspdf && window.jspdf.jsPDF) return;
  try {
    await cargarScriptExterno("vendor/jspdf.umd.min.js");
    await cargarScriptExterno("vendor/jspdf.plugin.autotable.min.js");
  } catch (error) {
    await cargarScriptExterno("https://unpkg.com/jspdf@2.5.2/dist/jspdf.umd.min.js");
    await cargarScriptExterno("https://unpkg.com/jspdf-autotable@3.8.4/dist/jspdf.plugin.autotable.min.js");
  }
  if (!window.jspdf || !window.jspdf.jsPDF) throw new Error("La librería de PDF no quedó disponible.");
  libreriasPdfCargadas = true;
}

function blobADataURL(blob) {
  return new Promise((resolve, reject) => {
    const lector = new FileReader();
    lector.onload = () => resolve(lector.result);
    lector.onerror = reject;
    lector.readAsDataURL(blob);
  });
}

function convertirFotoAPngTransparente(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const imagen = new Image();
    imagen.onload = () => {
      try {
        // Resolución suficiente para la nueva columna de foto grande del PDF.
        const maxDimension = 1200;
        const escala = Math.min(1, maxDimension / Math.max(imagen.naturalWidth, imagen.naturalHeight));
        const ancho = Math.max(1, Math.round(imagen.naturalWidth * escala));
        const alto = Math.max(1, Math.round(imagen.naturalHeight * escala));
        const canvas = document.createElement("canvas");
        canvas.width = ancho;
        canvas.height = alto;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(imagen, 0, 0, ancho, alto);

        // Quita sólo el fondo claro conectado con los bordes. De esta forma
        // una prenda blanca conserva sus zonas interiores y su silueta.
        const datos = ctx.getImageData(0, 0, ancho, alto);
        const pixeles = datos.data;
        const visitados = new Uint8Array(ancho * alto);
        const cola = new Int32Array(ancho * alto);
        let inicio = 0;
        let fin = 0;
        const agregar = indice => {
          if (visitados[indice]) return;
          const offset = indice * 4;
          const r = pixeles[offset];
          const g = pixeles[offset + 1];
          const b = pixeles[offset + 2];
          const maximo = Math.max(r, g, b);
          const minimo = Math.min(r, g, b);
          if (pixeles[offset + 3] === 0 || (minimo >= 225 && maximo - minimo <= 12)) {
            visitados[indice] = 1;
            cola[fin++] = indice;
          }
        };

        for (let x = 0; x < ancho; x++) {
          agregar(x);
          agregar((alto - 1) * ancho + x);
        }
        for (let y = 1; y < alto - 1; y++) {
          agregar(y * ancho);
          agregar(y * ancho + ancho - 1);
        }

        while (inicio < fin) {
          const indice = cola[inicio++];
          const x = indice % ancho;
          const y = Math.floor(indice / ancho);
          const offset = indice * 4;
          pixeles[offset + 3] = 0;
          if (x > 0) agregar(indice - 1);
          if (x + 1 < ancho) agregar(indice + 1);
          if (y > 0) agregar(indice - ancho);
          if (y + 1 < alto) agregar(indice + ancho);
        }

        ctx.putImageData(datos, 0, 0);
        resolve(canvas.toDataURL("image/png"));
      } catch (error) {
        reject(error);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    imagen.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("No se pudo procesar la foto del producto."));
    };
    imagen.src = url;
  });
}

async function primeraFotoDisponible(imagenes) {
  const fotosPriorizadas = await priorizarFotosPorContenido(imagenes);
  for (const src of fotosPriorizadas) {
    try {
      const respuesta = await fetch(src);
      if (!respuesta.ok) continue;
      const blob = await respuesta.blob();
      try {
        return await convertirFotoAPngTransparente(blob);
      } catch (error) {
        // Si el navegador no permite usar canvas, conserva la foto original.
        return await blobADataURL(blob);
      }
    } catch (e) { /* prueba la siguiente foto */ }
  }
  return null;
}

function nombreArchivoSeguro(texto) {
  return quitarAcentos(texto || "pedido")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "pedido";
}

function descripcionBrevePedido(item) {
  const descripcion = String(item?.descripcion || "").trim();
  if (descripcion) return descripcion;
  const clasificacion = [item?.subcategoria, item?.categoria]
    .map(valor => String(valor || "").trim())
    .filter((valor, indice, lista) => valor && lista.findIndex(otro => norm(otro) === norm(valor)) === indice);
  return clasificacion.join(" · ") || "Producto del catálogo";
}

document.getElementById("btn-pdf").addEventListener("click", async () => {
  if (!pedidoItems.length) { alert("Agregá al menos un producto antes de generar el PDF."); return; }
  const cliente = document.getElementById("f-cliente").value.trim();
  if (!cliente) { alert("Ingresá el nombre del cliente / razón social."); return; }

  const numero = document.getElementById("f-numero").value.trim();
  const fecha = document.getElementById("f-fecha").value.trim();
  const estadoPedido = document.getElementById("f-estado").value;
  const telefono = document.getElementById("f-telefono").value.trim();
  const transporte = document.getElementById("f-transporte").value.trim();
  const observaciones = document.getElementById("f-observaciones").value.trim();
  const r = obtenerResumen();

  const btnPdf = document.getElementById("btn-pdf");
  const textoOriginal = btnPdf.textContent;
  btnPdf.textContent = "Generando PDF…";
  btnPdf.disabled = true;

  try {
    await cargarLibreriasPDF();
    const fotos = [];
    for (const item of pedidoItems) fotos.push(await primeraFotoDisponible(item.imagenes));
    const { jsPDF } = window.jspdf;
    // A4 horizontal permite conservar fotos grandes y separar los datos en
    // columnas legibles, aun cuando el pedido tenga descripciones y colores largos.
    const doc = new jsPDF({ orientation: "landscape", unit: "mm", format: "a4" });
    const anchoPagina = doc.internal.pageSize.getWidth();
    const altoPagina = doc.internal.pageSize.getHeight();
    const margen = 12;
    const anchoContenido = anchoPagina - margen * 2;
    const bordeDerecho = anchoPagina - margen;
    doc.setProperties({
      title: `Pedido ${numero || "-"} - ${cliente}`,
      author: "BYE BYE Indumentaria",
      subject: "Nota de pedido mayorista"
    });

    doc.setFillColor(17, 17, 17);
    doc.roundedRect(margen, 10, anchoContenido, 27, 3, 3, "F");
    doc.setTextColor(255, 255, 255);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(18);
    doc.text("BYE BYE", 19, 22);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.text("INDUMENTARIA · NOTA DE PEDIDO", 19, 29);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.text("PEDIDO", anchoPagina - 20, 18, { align: "right" });
    doc.setFontSize(15);
    doc.text(numero || "-", anchoPagina - 20, 27, { align: "right" });
    doc.setFont("helvetica", "normal");
    doc.setFontSize(7.5);
    doc.text(fecha || "-", anchoPagina - 20, 32, { align: "right" });

    doc.setTextColor(25, 25, 25);
    doc.setFillColor(246, 246, 244);
    doc.roundedRect(margen, 42, anchoContenido, 20, 2, 2, "F");
    doc.setFont("helvetica", "bold");
    doc.setFontSize(7.5);
    doc.setTextColor(105, 105, 105);
    doc.text("CLIENTE", 17, 48);
    doc.text("TELÉFONO", 145, 48);
    doc.text("ESTADO", 238, 48);
    doc.setFontSize(9.5);
    doc.setTextColor(25, 25, 25);
    doc.text(cliente, 17, 55);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.text(telefono || "-", 145, 55);
    doc.text(estadoPedido, 238, 55);
    doc.setFontSize(7.5);
    doc.setTextColor(95, 95, 95);
    doc.text(`Entrega / transporte: ${transporte || "-"}`, 17, 60);

    const cuerpo = pedidoItems.map(it => {
      const unidTot = it.cajas * it.unidadesPorCaja;
      const colorElegido = it.varianteStock && !["TOTAL", "SURTIDO"].includes(it.varianteStock) ? it.varianteStock : "";
      const colores = colorElegido || (it.colores || []).join(", ") || "-";
      const coloresYObservacion = [colores, it.observacion && `Obs.: ${it.observacion}`].filter(Boolean).join("\n");
      const tipoCaja = !it.packaging ? "-" : (colorElegido || it.packaging.porColor ? "Caja por color" : "Caja surtida");
      return ["", it.codigo || "-", "", coloresYObservacion, tipoCaja, String(it.cajas), String(unidTot), `$${it.precioUnitario.toFixed(2)}`, `$${(unidTot * it.precioUnitario).toFixed(2)}`];
    });

    doc.autoTable({
      startY: 68,
      head: [["PRENDA", "CÓDIGO", "PRODUCTO", "COLORES", "TIPO DE CAJA", "CAJAS", "UNID.", "PRECIO", "SUBTOTAL"]],
      body: cuerpo,
      margin: { top: 20, left: 12, right: 12, bottom: 18 },
      tableWidth: anchoContenido,
      theme: "grid",
      showHead: "everyPage",
      rowPageBreak: "avoid",
      styles: { font: "helvetica", fontSize: 8, cellPadding: 2, valign: "middle", overflow: "linebreak", textColor: [55, 55, 55], lineColor: [222, 222, 218], lineWidth: 0.12, minCellHeight: 50 },
      headStyles: { fillColor: [22, 22, 22], textColor: [255, 255, 255], fontStyle: "bold", fontSize: 7, minCellHeight: 9, lineWidth: 0 },
      alternateRowStyles: { fillColor: [249, 249, 247] },
      columnStyles: {
        0: { cellWidth: 52 },
        1: { cellWidth: 20, fontStyle: "bold" },
        2: { cellWidth: 52 },
        3: { cellWidth: 40 },
        4: { cellWidth: 28, halign: "center" },
        5: { cellWidth: 14, halign: "center", fontStyle: "bold" },
        6: { cellWidth: 14, halign: "center" },
        7: { cellWidth: 23, halign: "right" },
        8: { cellWidth: 30, halign: "right", fontStyle: "bold" }
      },
      didParseCell(data) {
        if (data.section === "body" && data.column.index === 2) data.cell.text = [""];
      },
      didDrawCell(data) {
        if (data.section !== "body") return;
        if (data.column.index === 0) {
          const foto = fotos[data.row.index];
          if (!foto) {
            doc.setTextColor(145, 145, 140);
            doc.setFont("helvetica", "normal");
            doc.setFontSize(7);
            doc.text("SIN FOTO DE PRODUCTO", data.cell.x + data.cell.width / 2, data.cell.y + data.cell.height / 2, { align: "center" });
            return;
          }
          try {
            const props = doc.getImageProperties(foto);
            const maxAncho = 48;
            const maxAlto = 46;
            const escala = Math.min(maxAncho / props.width, maxAlto / props.height);
            const ancho = props.width * escala;
            const alto = props.height * escala;
            doc.addImage(foto, data.cell.x + (data.cell.width - ancho) / 2, data.cell.y + (data.cell.height - alto) / 2, ancho, alto);
          } catch (e) { /* el PDF continúa aunque una foto no sea compatible */ }
        }
        if (data.column.index === 2) {
          const item = pedidoItems[data.row.index];
          if (!item) return;
          const anchoTexto = data.cell.width - 5;
          let cursorY = data.cell.y + 7;
          doc.setTextColor(20, 20, 20);
          doc.setFont("helvetica", "bold");
          doc.setFontSize(9.5);
          const lineasNombre = doc.splitTextToSize(item.nombre || "Prenda sin nombre", anchoTexto).slice(0, 3);
          doc.text(lineasNombre, data.cell.x + 2.5, cursorY);
          cursorY += lineasNombre.length * 4.2 + 1.5;
          const descripcion = descripcionBrevePedido(item);
          if (descripcion) {
            doc.setTextColor(95, 95, 95);
            doc.setFont("helvetica", "normal");
            doc.setFontSize(7.5);
            const lineasDetalle = doc.splitTextToSize(descripcion, anchoTexto);
            const lineasDisponibles = Math.max(1, Math.floor((data.cell.y + data.cell.height - cursorY - 2) / 3.2));
            const detalleVisible = lineasDetalle.slice(0, lineasDisponibles);
            if (lineasDetalle.length > lineasDisponibles) {
              detalleVisible[detalleVisible.length - 1] = `${detalleVisible[detalleVisible.length - 1].replace(/\.*$/, "")}...`;
            }
            doc.text(detalleVisible, data.cell.x + 2.5, cursorY);
          }
        }
      },
      didDrawPage(data) {
        if (data.pageNumber <= 1) return;
        doc.setFont("helvetica", "bold");
        doc.setFontSize(8);
        doc.setTextColor(25, 25, 25);
        doc.text("BYE BYE · NOTA DE PEDIDO", 12, 11);
        doc.setFont("helvetica", "normal");
        doc.setTextColor(105, 105, 105);
        doc.text(`Pedido ${numero || "-"} · ${cliente}`, bordeDerecho, 11, { align: "right" });
        doc.setDrawColor(215, 215, 210);
        doc.line(margen, 14, bordeDerecho, 14);
      }
    });

    let y = doc.lastAutoTable.finalY + 7;
    const altoResumen = 25 + (r.descuentoPct ? 4 : 0) + (r.envio ? 4 : 0);
    const lineasObs = doc.splitTextToSize(observaciones || "Sin observaciones.", anchoContenido - 10);
    if (y + altoResumen + 11 + lineasObs.length * 4 > altoPagina - 19) { doc.addPage(); y = 20; }

    doc.setFillColor(246, 246, 244);
    doc.roundedRect(margen, y, anchoContenido, altoResumen, 2, 2, "F");
    doc.setTextColor(90, 90, 90);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(7.5);
    doc.text("RESUMEN DEL PEDIDO", 18, y + 7);
    doc.setFontSize(9);
    doc.setTextColor(35, 35, 35);
    doc.text(`${r.totalUnidades} UNIDADES`, 18, y + 15);
    let resumenY = y + 7;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8);
    doc.text(`Subtotal  $${r.subtotal.toFixed(2)}`, anchoPagina - 20, resumenY, { align: "right" });
    resumenY += 4.5;
    if (r.descuentoPct) { doc.text(`Descuento (${r.descuentoPct}%)  -$${r.montoDescuento.toFixed(2)}`, anchoPagina - 20, resumenY, { align: "right" }); resumenY += 4.5; }
    if (r.envio) { doc.text(`Envío  $${r.envio.toFixed(2)}`, anchoPagina - 20, resumenY, { align: "right" }); resumenY += 4.5; }
    doc.setFont("helvetica", "bold");
    doc.setFontSize(13);
    doc.text(`TOTAL  $${r.total.toFixed(2)}`, anchoPagina - 20, y + altoResumen - 6, { align: "right" });

    y += altoResumen + 7;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(8);
    doc.setTextColor(45, 45, 45);
    doc.text("OBSERVACIONES PARA DEPÓSITO", 12, y);
    y += 5;
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.5);
    doc.setTextColor(75, 75, 75);
    doc.text(lineasObs, 12, y);

    const totalPaginas = doc.getNumberOfPages();
    for (let pagina = 1; pagina <= totalPaginas; pagina++) {
      doc.setPage(pagina);
      doc.setFontSize(8);
      doc.setFont("helvetica", "normal");
      doc.setTextColor(125, 125, 125);
      doc.text("BYE BYE Indumentaria", margen, altoPagina - 7);
      doc.text(`Página ${pagina} de ${totalPaginas}`, bordeDerecho, altoPagina - 7, { align: "right" });
    }
    doc.setTextColor(0);

    const archivo = `Pedido-${nombreArchivoSeguro(numero)}-${nombreArchivoSeguro(cliente)}.pdf`;
    doc.save(archivo);

    let n = LS.get("bb_siguiente_numero", 1);
    LS.set("bb_siguiente_numero", n + 1);
    document.getElementById("f-numero").value = siguienteNumeroPedido();
  } catch (error) {
    console.error(error);
    alert("No se pudo generar el PDF. Revisá tu conexión a internet e intentá nuevamente.");
  } finally {
    btnPdf.textContent = textoOriginal;
    btnPdf.disabled = false;
  }
});

/* ==========================================================================
   IMPORTAR PRECIOS DESDE EXCEL (SheetJS, cargado sólo al usarlo)
   ========================================================================== */
const modalExcel = document.getElementById("modal-excel");
document.getElementById("btn-importar-excel").addEventListener("click", () => abrirModal("modal-excel"));

let sheetJsCargado = false;
function cargarSheetJS() {
  return new Promise((resolve, reject) => {
    if (sheetJsCargado || window.XLSX) { resolve(); return; }
    const script = document.createElement("script");
    script.src = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
    script.onload = () => { sheetJsCargado = true; resolve(); };
    script.onerror = () => reject(new Error("No se pudo cargar la librería de Excel. Verificá tu conexión a internet."));
    document.head.appendChild(script);
  });
}

const CLAVES_CODIGO = ["art", "codigo", "cod.", "sku"];
const CLAVES_NOMBRE = ["nombre"];
const CLAVES_DESCRIPCION = ["descrip"];
const CLAVES_PRECIO = ["precio"];
const CLAVES_PRECIO_EXCLUIR = ["fob"];

function detectarFilaEncabezado(filas) {
  for (let i = 0; i < Math.min(15, filas.length); i++) {
    const celdas = (filas[i] || []).map(c => norm(c));
    const tieneCodigo = celdas.some(c => c && CLAVES_CODIGO.some(k => c.includes(k)));
    const tienePrecio = celdas.some(c => c && CLAVES_PRECIO.some(k => c.includes(k)) && !CLAVES_PRECIO_EXCLUIR.some(k => c.includes(k)));
    if (tieneCodigo && tienePrecio) return i;
  }
  return -1;
}

function mapearColumnas(filaEncabezado) {
  const mapa = {};
  filaEncabezado.forEach((celda, idx) => {
    const c = norm(celda);
    if (!c) return;
    if (mapa.codigo === undefined && CLAVES_CODIGO.some(k => c.includes(k))) mapa.codigo = idx;
    else if (mapa.nombre === undefined && CLAVES_NOMBRE.some(k => c.includes(k))) mapa.nombre = idx;
    else if (mapa.descripcion === undefined && CLAVES_DESCRIPCION.some(k => c.includes(k))) mapa.descripcion = idx;
    else if (mapa.precio === undefined && CLAVES_PRECIO.some(k => c.includes(k)) && !CLAVES_PRECIO_EXCLUIR.some(k => c.includes(k))) mapa.precio = idx;
  });
  return mapa;
}

function valorPrecio(v) {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return v;
  const t = String(v).trim().replace("$", "").replace(/\s/g, "").replace(",", ".");
  const n = parseFloat(t);
  return isNaN(n) ? null : n;
}

async function procesarArchivoExcel(file) {
  const buffer = await file.arrayBuffer();
  const wb = XLSX.read(buffer, { type: "array" });
  let importados = 0, sinPrecio = 0;
  const avisos = [];

  wb.SheetNames.forEach(nombreHoja => {
    const hoja = wb.Sheets[nombreHoja];
    const filas = XLSX.utils.sheet_to_json(hoja, { header: 1, defval: null });
    const idxEnc = detectarFilaEncabezado(filas);
    if (idxEnc === -1) {
      avisos.push(`Hoja "${nombreHoja}": no se detectó encabezado con código y precio. Se omite.`);
      return;
    }
    const mapa = mapearColumnas(filas[idxEnc]);
    if (mapa.codigo === undefined || mapa.precio === undefined) {
      avisos.push(`Hoja "${nombreHoja}": faltan columnas de código o precio. Se omite.`);
      return;
    }
    for (let i = idxEnc + 1; i < filas.length; i++) {
      const fila = filas[i];
      if (!fila || fila.every(c => c === null || c === "")) continue;
      let codigo = fila[mapa.codigo];
      if (codigo === null || codigo === undefined || String(codigo).trim() === "") continue;
      codigo = String(codigo).trim();
      const nombre = mapa.nombre !== undefined ? (fila[mapa.nombre] || "") : "";
      const descripcion = mapa.descripcion !== undefined ? (fila[mapa.descripcion] || "") : "";
      const precio = valorPrecio(fila[mapa.precio]);
      if (precio === null) sinPrecio++;
      preciosImportados[codigo] = {
        codigo, nombre: String(nombre), descripcion: String(descripcion),
        precio, hoja: nombreHoja, archivo: file.name,
        fecha: new Date().toISOString()
      };
      importados++;
    }
  });

  guardarPreciosImportados();
  return { importados, sinPrecio, avisos };
}

document.getElementById("input-excel").addEventListener("change", async (e) => {
  const files = Array.from(e.target.files || []);
  if (!files.length) return;
  const resultadoDiv = document.getElementById("resultado-excel");
  resultadoDiv.textContent = "Cargando librería de Excel…";
  try {
    await cargarSheetJS();
  } catch (err) {
    resultadoDiv.textContent = err.message;
    return;
  }
  resultadoDiv.textContent = "Procesando…";
  let resumen = [];
  for (const file of files) {
    try {
      const r = await procesarArchivoExcel(file);
      resumen.push(`• ${file.name}: ${r.importados} artículos importados (${r.sinPrecio} sin precio numérico)` +
        (r.avisos.length ? "<br>&nbsp;&nbsp;⚠ " + r.avisos.join("<br>&nbsp;&nbsp;⚠ ") : ""));
    } catch (err) {
      resumen.push(`• ${file.name}: error al procesar (${err.message})`);
    }
  }
  resultadoDiv.innerHTML = resumen.join("<br><br>");
  construirItems();
  actualizarBarraEstado();
});

/* ==========================================================================
   ASISTENTE DE MATCHING
   ========================================================================== */
let matchPendientes = [];
let matchIndice = 0;

function productosPendientesDeMatch() {
  const asociados = new Set(Object.keys(matches.matches));
  const ignorados = new Set(matches.ignorados);
  return CATALOGO.filter(p => !p.codigo && !asociados.has(String(p.id)) && !ignorados.has(p.id));
}

function sugerirArticulos(producto, topN = 5) {
  const texto = `${producto.nombre} ${producto.subcategoria}`;
  const todos = { ...PRECIOS_BASE_MAP, ...preciosImportados };
  const candidatos = Object.values(todos)
    .filter(a => a.nombre || a.descripcion)
    .map(a => ({ ...a, score: similitud(texto, `${a.nombre} ${a.descripcion}`) }));
  candidatos.sort((a, b) => b.score - a.score);
  return candidatos.slice(0, topN);
}

document.getElementById("btn-matching").addEventListener("click", () => {
  matchPendientes = productosPendientesDeMatch();
  matchIndice = 0;
  abrirModal("modal-matching");
  mostrarMatchActual();
});

function mostrarMatchActual() {
  const progreso = document.getElementById("match-progreso");
  const sugerenciasDiv = document.getElementById("match-sugerencias");
  if (matchIndice >= matchPendientes.length) {
    progreso.textContent = "¡Listo! No quedan productos pendientes de asociar.";
    document.getElementById("match-nombre").textContent = "";
    document.getElementById("match-detalle").textContent = "";
    document.getElementById("match-foto").innerHTML = "";
    sugerenciasDiv.innerHTML = "";
    return;
  }
  const p = matchPendientes[matchIndice];
  progreso.textContent = `Producto ${matchIndice + 1} de ${matchPendientes.length} sin código`;
  document.getElementById("match-nombre").textContent = p.nombre;
  document.getElementById("match-detalle").textContent = `${p.categoria} · ${p.subcategoria}`;
  document.getElementById("match-foto").innerHTML = construirImgConFallback(
    p.imagenes,
    `style="width:100%;height:100%;object-fit:cover"`,
    `<span class="sin">Sin imagen</span>`
  );

  const sugerencias = sugerirArticulos(p);
  sugerenciasDiv.innerHTML = "";
  if (!sugerencias.length) {
    sugerenciasDiv.innerHTML = `<p style="font-size:13px;color:var(--tinta-suave)">No hay artículos parecidos importados todavía.</p>`;
  }
  sugerencias.forEach(s => {
    const div = document.createElement("div");
    div.className = "sugerencia";
    const precioTxt = s.precio != null ? `$${s.precio.toFixed(2)}` : "sin precio";
    div.innerHTML = `<span class="texto">${s.codigo} — ${s.nombre} (${precioTxt}) <span class="score">similitud ${Math.round(s.score * 100)}%</span></span>`;
    const btn = document.createElement("button");
    btn.className = "btn btn-acento";
    btn.textContent = "Usar este código";
    btn.addEventListener("click", () => confirmarMatch(s.codigo));
    div.appendChild(btn);
    sugerenciasDiv.appendChild(div);
  });
  document.getElementById("match-manual").value = "";
}

function confirmarMatch(codigo) {
  const p = matchPendientes[matchIndice];
  matches.matches[String(p.id)] = { codigo, fecha: new Date().toISOString() };
  matches.ignorados = matches.ignorados.filter(id => id !== p.id);
  guardarMatches();
  construirItems();
  matchIndice++;
  mostrarMatchActual();
}
document.getElementById("match-confirmar-manual").addEventListener("click", () => {
  const codigo = document.getElementById("match-manual").value.trim();
  if (codigo) confirmarMatch(codigo);
});
document.getElementById("match-omitir").addEventListener("click", () => {
  matchIndice++; mostrarMatchActual();
});
document.getElementById("match-ignorar").addEventListener("click", () => {
  const p = matchPendientes[matchIndice];
  if (!matches.ignorados.includes(p.id)) matches.ignorados.push(p.id);
  guardarMatches();
  construirItems();
  matchIndice++;
  mostrarMatchActual();
});

/* ==========================================================================
   MODALES / BARRA DE ESTADO
   ========================================================================== */
function abrirModal(id) { document.getElementById(id).classList.add("abierto"); }
function cerrarModal(id) { document.getElementById(id).classList.remove("abierto"); }
document.querySelectorAll("[data-cerrar]").forEach(btn => {
  btn.addEventListener("click", () => cerrarModal(btn.dataset.cerrar));
});
document.querySelectorAll(".modal-overlay").forEach(overlay => {
  overlay.addEventListener("click", e => { if (e.target === overlay) overlay.classList.remove("abierto"); });
});

/* ==========================================================================
   RESTABLECER PRECIOS/MATCHES GUARDADOS EN ESTE NAVEGADOR
   ==========================================================================
   Si en algún momento se importó un Excel viejo, se corrigió un precio a
   mano, o se confirmó un match incorrecto (por ejemplo con la lista de
   Invierno para un producto de Verano), esos datos quedan guardados en el
   navegador y pisan los precios nuevos que vienen cargados en el archivo.
   Este botón los borra para que vuelvan a valer los precios "de fábrica"
   que trae el archivo (los que Claude cargó más recientemente).
   ========================================================================== */
document.getElementById("btn-reset").addEventListener("click", () => {
  const detalle = [];
  if (Object.keys(preciosImportados).length) detalle.push(`${Object.keys(preciosImportados).length} artículo(s) de Excel importados en este navegador`);
  const nMatches = Object.keys(matches.matches || {}).length;
  const nIgnorados = (matches.ignorados || []).length;
  if (nMatches || nIgnorados) detalle.push(`${nMatches} match(es) y ${nIgnorados} producto(s) marcado(s) como "sin match"`);

  if (!detalle.length) {
    alert("No hay datos guardados en este navegador para restablecer. Ya estás usando los precios que trae el archivo.");
    return;
  }

  const mensaje =
    "Esto va a borrar, sólo en este navegador:\n\n- " + detalle.join("\n- ") +
    "\n\nDespués de esto se usarán únicamente los precios que ya vienen cargados " +
    "en el archivo. ¿Confirmás?";
  if (!confirm(mensaje)) return;

  preciosManuales = {};
  preciosImportados = {};
  matches = { matches: {}, ignorados: [] };
  guardarPreciosManuales();
  guardarPreciosImportados();
  guardarMatches();
  construirItems();
  actualizarBarraEstado();
  limpiarSeleccion();
  alert("Listo. Se restablecieron los precios y matches de este navegador.");
});

function actualizarBarraEstado() {
  const conFoto = CATALOGO.filter(p => (p.imagenesProducto || []).length > 0).length;
  const conCodigo = CATALOGO.filter(p => p.codigo).length;
  const totalArticulosPrecio = Object.keys({ ...PRECIOS_BASE_MAP, ...preciosImportados }).length;
  document.getElementById("barra-estado").textContent =
    `Catálogo automático: ${CATALOGO.length} productos (${conFoto} con foto de producto, ${conCodigo} con código) · ` +
    `Precios cargados: ${totalArticulosPrecio} códigos`;
}

function aplicarEstilosFotosProducto() {
  const style = document.createElement("style");
  style.id = "fotos-producto-pedidos";
  style.textContent = `
    .preview .foto{width:124px!important;height:124px!important;background:#f1f2f0!important;padding:4px}
    .preview .foto img{object-fit:contain!important}
    table#tabla-pedido img.miniatura{width:78px!important;height:78px!important;object-fit:contain!important;background:#f1f2f0!important;padding:3px;box-sizing:border-box}
    table#tabla-pedido .miniatura-vacia{width:78px!important;height:78px!important}
  `;
  document.head.appendChild(style);
}

/* ==========================================================================
   BASE COMPARTIDA
   ========================================================================== */

async function cargarInventario() {
  const [{ data: productos, error: errorProductos }, { data: stock, error: errorStock }, { data: movimientos, error: errorMovimientos }] = await Promise.all([
    supabaseClient.from("inventory_products").select("*").order("name"),
    supabaseClient.from("inventory_stock").select("*"),
    supabaseClient.from("inventory_movements").select("*").order("created_at", { ascending: false }).limit(100)
  ]);
  if (errorProductos) throw errorProductos;
  if (errorStock) throw errorStock;
  if (errorMovimientos) throw errorMovimientos;
  inventarioProductos = new Map((productos || []).map(producto => [producto.product_id, producto]));
  inventarioStock = stock || [];
  inventarioMovimientos = movimientos || [];
  construirItems();
  renderStock();
}

function estadoFilaStock(fila) {
  const cantidad = Number(fila.quantity || 0);
  const inicial = Number(fila.initial_quantity || 0);
  if (cantidad <= 0) return { clave: "agotado", texto: "Sin stock", clase: "stock-agotado" };
  if (inicial > 0 && cantidad / inicial < 0.10) return { clave: "bajo", texto: "Stock bajo", clase: "stock-bajo" };
  return { clave: "ok", texto: "Disponible", clase: "stock-ok" };
}

function renderStock() {
  const tbody = document.getElementById("tabla-stock");
  if (!tbody) return;
  const busqueda = norm(document.getElementById("buscar-stock").value);
  const filtro = document.getElementById("filtrar-stock").value;
  const filas = inventarioStock.map(fila => ({ ...fila, producto: inventarioProductos.get(fila.product_id) })).filter(fila => {
    const estado = estadoFilaStock(fila);
    return fila.producto && (!busqueda || norm(`${fila.producto.code} ${fila.producto.name} ${fila.variant}`).includes(busqueda)) && (!filtro || estado.clave === filtro);
  }).sort((a, b) => `${a.producto.season} ${a.producto.name} ${a.variant}`.localeCompare(`${b.producto.season} ${b.producto.name} ${b.variant}`, "es"));
  tbody.innerHTML = filas.map(fila => {
    const estado = estadoFilaStock(fila);
    return `<tr><td>${escaparHTML(fila.producto.season)}</td><td>${escaparHTML(fila.producto.code || "-")}</td><td>${escaparHTML(fila.producto.name)}</td><td>${escaparHTML(fila.variant === "TOTAL" ? "Stock general" : fila.variant)}</td><td class="numero">${fila.initial_quantity}</td><td class="numero"><strong>${fila.quantity}</strong></td><td class="${estado.clase}">${estado.texto}</td><td><button class="btn" data-ajustar-stock="${fila.product_id}" data-variante="${escaparHTML(fila.variant)}">Ajustar</button></td></tr>`;
  }).join("") || '<tr><td colspan="8">No hay resultados.</td></tr>';
  const agotados = inventarioStock.filter(fila => estadoFilaStock(fila).clave === "agotado").length;
  const bajos = inventarioStock.filter(fila => estadoFilaStock(fila).clave === "bajo").length;
  document.getElementById("resumen-stock").textContent = `${inventarioProductos.size} productos · ${inventarioStock.length} posiciones · ${bajos} con stock bajo · ${agotados} sin stock`;
  document.getElementById("tabla-movimientos").innerHTML = inventarioMovimientos.map(movimiento => {
    const producto = inventarioProductos.get(movimiento.product_id);
    return `<tr><td>${new Date(movimiento.created_at).toLocaleString("es-AR")}</td><td>${escaparHTML(movimiento.order_number || "-")}</td><td>${escaparHTML(producto?.name || String(movimiento.product_id))}</td><td>${escaparHTML(movimiento.variant)}</td><td class="numero ${movimiento.quantity_delta < 0 ? "stock-agotado" : "stock-ok"}">${movimiento.quantity_delta > 0 ? "+" : ""}${movimiento.quantity_delta}</td><td>${escaparHTML(movimiento.reason)}</td></tr>`;
  }).join("") || '<tr><td colspan="6">Todavía no hay movimientos.</td></tr>';
  tbody.querySelectorAll("[data-ajustar-stock]").forEach(btn => btn.addEventListener("click", async () => {
    const fila = inventarioStock.find(item => item.product_id === btn.dataset.ajustarStock && item.variant === btn.dataset.variante);
    const nueva = prompt("Nueva cantidad disponible:", String(fila?.quantity ?? 0));
    if (nueva === null || !/^\d+$/.test(nueva.trim())) return;
    const motivo = prompt("Motivo del ajuste (obligatorio):", "Conteo manual");
    if (!motivo?.trim()) return;
    const { error } = await supabaseClient.rpc("adjust_inventory", { p_product_id: btn.dataset.ajustarStock, p_variant: btn.dataset.variante, p_new_quantity: Number(nueva), p_reason: motivo.trim() });
    if (error) return alert(`No se pudo ajustar el stock: ${error.message}`);
    await cargarInventario();
  }));
}

async function cargarPedidosDesdeBase() {
  const { data, error } = await supabaseClient
    .from("orders")
    .select("payload")
    .order("updated_at", { ascending: false });
  if (error) throw error;
  pedidosGuardados = (data || []).map(fila => fila.payload).filter(Boolean);
  LS.set("bb_pedidos_guardados", pedidosGuardados);
  renderHistorialPedidos();
}

async function migrarPedidosLocales() {
  if (LS.get("bb_pedidos_migrados_supabase", false) || !pedidosGuardados.length) return;
  const { error } = await supabaseClient
    .from("orders")
    .upsert(pedidosGuardados.map(filaPedido), { onConflict: "id" });
  if (error) throw error;
  LS.set("bb_pedidos_migrados_supabase", true);
}

async function activarBaseCompartida() {
  document.getElementById("estado-base").textContent = "Sincronizando pedidos…";
  try {
    await cargarInventario();
    await migrarPedidosLocales();
    await cargarPedidosDesdeBase();
    baseCompartidaLista = true;
    document.getElementById("estado-base").textContent = "Base compartida conectada";
    document.getElementById("estado-base").classList.remove("error");
  } catch (error) {
    console.error(error);
    document.getElementById("estado-base").classList.add("error");
    document.getElementById("estado-base").textContent = "Error de conexión";
    alert("No se pudo sincronizar la base compartida. Revisá la conexión y recargá la página.");
  }
}

async function iniciarBaseCompartida() {
  if (!supabaseClient) {
    document.getElementById("estado-base").textContent = "Error de conexión";
    alert("No se pudo cargar Supabase. Revisá tu conexión a internet.");
    return;
  }
  await activarBaseCompartida();
}

/* ==========================================================================
   INICIO
   ========================================================================== */
["f-numero", "f-fecha", "f-cliente", "f-telefono", "f-transporte", "f-observaciones", "f-estado", "in-descuento", "in-envio"].forEach(id => {
  document.getElementById(id).addEventListener("input", marcarPedidoConCambios);
});
document.getElementById("f-estado").addEventListener("change", () => {
  actualizarEstiloEstado();
  marcarPedidoConCambios();
});
document.getElementById("btn-guardar-borrador").addEventListener("click", guardarPedidoActual);
document.getElementById("btn-nuevo-pedido").addEventListener("click", nuevoPedido);
document.getElementById("btn-historial").addEventListener("click", async () => {
  try {
    await cargarPedidosDesdeBase();
  } catch (error) {
    console.error(error);
    alert("No se pudo actualizar la lista desde la base compartida.");
  }
  abrirModal("modal-historial");
});
document.getElementById("buscar-pedidos").addEventListener("input", renderHistorialPedidos);
document.getElementById("filtrar-estado").addEventListener("change", renderHistorialPedidos);
document.getElementById("btn-stock").addEventListener("click", async () => {
  try { await cargarInventario(); } catch (error) { console.error(error); alert("No se pudo actualizar el stock."); }
  abrirModal("modal-stock");
});
document.getElementById("buscar-stock").addEventListener("input", renderStock);
document.getElementById("filtrar-stock").addEventListener("change", renderStock);
window.addEventListener("beforeunload", event => {
  if (!pedidoConCambios) return;
  event.preventDefault();
  event.returnValue = "";
});

aplicarEstilosFotosProducto();
construirItems();
renderTablaPedido();
actualizarBarraEstado();
actualizarEstiloEstado();
renderHistorialPedidos();
iniciarBaseCompartida();
actualizarCatalogoDesdeAdministracion({ forzar: true });
setInterval(() => actualizarCatalogoDesdeAdministracion(), 15000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) actualizarCatalogoDesdeAdministracion();
});
window.addEventListener("online", () => actualizarCatalogoDesdeAdministracion({ forzar: true }));
