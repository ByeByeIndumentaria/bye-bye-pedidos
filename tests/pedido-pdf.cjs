const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const app = fs.readFileSync('app.js', 'utf8');
const html = fs.readFileSync('index.html', 'utf8');

test('el PDF vertical separa producto, colores y tipo de caja sin achicar las fotos', () => {
  assert.match(app, /orientation: "portrait"/);
  assert.match(app, /"PRODUCTO", "COLORES", "TIPO DE CAJA", "CAJAS"/);
  assert.match(app, /colorElegido \|\| \(it\.colores \|\| \[\]\)\.join/);
  assert.match(app, /"Caja por color" : "Caja surtida"/);
  assert.match(app, /const descripcion = descripcionBrevePedido\(item\)/);
  assert.match(app, /maxAncho = 41/);
});

test('los datos nuevos sobreviven al agregar, guardar y resincronizar productos', () => {
  const normalizador = app.slice(app.indexOf('function normalizarItemPedido'), app.indexOf('// Los precios editados'));
  const agregado = app.slice(app.indexOf('const nuevoItem = {'), app.indexOf('pedidoItems.push', app.indexOf('const nuevoItem = {')));
  for (const source of [normalizador, agregado]) {
    assert.match(source, /descripcion:/);
    assert.match(source, /categoria:/);
    assert.match(source, /subcategoria:/);
    assert.match(source, /colores:/);
  }
  assert.match(app, /function descripcionBrevePedido/);
  assert.match(app, /return clasificacion\.join\(" · "\) \|\| "Producto del catálogo"/);
});

test('las fotos del PDF no reciben un recuadro gris artificial', () => {
  const drawPhoto = app.slice(app.indexOf('if (data.column.index === 0)'), app.indexOf('if (data.column.index === 2)'));
  assert.doesNotMatch(drawPhoto, /roundedRect|setFillColor|setDrawColor/);
  assert.match(drawPhoto, /doc\.addImage\(foto/);
  assert.match(html, /app\.js\?v=20261204-pdf-columnas-sin-recuadro/);
});

test('la lista de precios no duplica como ficha vacía un producto real del catálogo', () => {
  assert.match(app, /function normCodigo\(t\)/);
  assert.match(app, /codigosCatalogo\.add\(codigoClave\)/);
  assert.match(app, /if \(codigosCatalogo\.has\(normCodigo\(codigo\)\)\) return/);
  assert.doesNotMatch(app, /nombresPorCodigo/);
});
