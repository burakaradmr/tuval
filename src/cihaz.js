'use strict';
// Onizleme cihaz boyutlari: hazir ayarlar + ozel boyut dogrulayici (saf, bagimlilik yok).
const PRESETS = Object.freeze([
  Object.freeze({ id: 'masaustu', label: 'Masaüstü', width: 1440, height: 900 }),
  Object.freeze({ id: 'dizustu', label: 'Dizüstü', width: 1280, height: 800 }),
  Object.freeze({ id: 'tablet', label: 'Tablet', width: 768, height: 1024 }),
  Object.freeze({ id: 'mobil', label: 'Mobil', width: 390, height: 844 }),
]);
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const LIMITS = Object.freeze({ minW: 320, maxW: 2560, minH: 320, maxH: 4000 });
const viewportKey = (v) => `${v.width}x${v.height}`;

// Gecerliyse { width, height, key }, degilse null. Yalniz tam sayi ve sinirlar icinde.
function validateViewport(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const { width, height } = v;
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  if (width < LIMITS.minW || width > LIMITS.maxW || height < LIMITS.minH || height > LIMITS.maxH) return null;
  return { width, height, key: `${width}x${height}` };
}
function parseKey(s) {
  const m = /^(\d{1,5})x(\d{1,5})$/.exec(String(s || ''));
  return m ? validateViewport({ width: Number(m[1]), height: Number(m[2]) }) : null;
}
module.exports = { PRESETS, DEFAULT_VIEWPORT, LIMITS, viewportKey, validateViewport, parseKey };
