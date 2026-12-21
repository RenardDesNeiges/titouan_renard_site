import { thumbHashToRGBA } from './vendor/thumbhash.js';

/* ==========================================================================
   thumbhash-placeholder.js — canvas ThumbHash placeholder for .image-frame

   Lifecycle per frame:
   1. While the photo loads, draw the nearest-neighbour ThumbHash mosaic on a
      tiny canvas, with high-frequency monochrome grain repainted every
      ~45–55 ms (skipped under prefers-reduced-motion).
   2. Once the photo has loaded (after the optional ?thumbdelay preview hold),
      stop the grain and progressively upscale the real image into the same
      canvas from ~16 px wide to ~2× its rendered width, easing up in
      resolution while CSS keeps the pixels sharp.
   3. Mark the frame `.is-loaded` so the sharp <img> takes over instantly.
   ========================================================================== */

var MOSAIC_SIZE = 16;
var NOISE_AMPLITUDE = 14; // ± RGB luminance jitter per pixel
var NOISE_MIN_MS = 45;
var NOISE_MAX_MS = 55;
var UPSAMPLE_MS = 900; // duration of the low-res -> sharp pixelation ramp
var UPSAMPLE_START_WIDTH = 16;

var cache = new Map();

// Dev-only preview switch: `?thumbdelay=2000` keeps the ThumbHash mosaic on
// screen for that many milliseconds after the photo finishes loading so the
// placeholder can be inspected locally. Normal page loads omit the parameter
// and get 0 (off), i.e. the usual immediate transition. Clamped to
// 0–30000 ms; absent or invalid values mean 0.
var THUMB_DELAY = (function () {
  try {
    var raw = new URLSearchParams(window.location.search).get('thumbdelay');
    if (raw === null) return 0;
    var value = parseInt(raw, 10);
    if (!isFinite(value) || value <= 0) return 0;
    return Math.min(30000, value);
  } catch (error) {
    return 0;
  }
})();

function prefersReducedMotion() {
  return !!(
    window.matchMedia &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

// Detect a browser-cache hit for the image via Resource Timing. Normal page
// loads skip the placeholder animation entirely for cached images (no mosaic
// flash), but the dev-only ?thumbdelay preview switch bypasses this skip so
// the animation can still be tested on reload.
function isCachedImage(img) {
  if (THUMB_DELAY > 0) return false;
  try {
    if (
      typeof performance === 'undefined' ||
      typeof performance.getEntriesByName !== 'function'
    ) {
      return false;
    }
    var url = img.currentSrc || img.src;
    if (!url) return false;

    var entries = performance.getEntriesByName(url);
    var i;
    if ((!entries || !entries.length) &&
        typeof performance.getEntriesByType === 'function') {
      var resources = performance.getEntriesByType('resource') || [];
      entries = [];
      for (i = 0; i < resources.length; i += 1) {
        if (resources[i].name === url) entries.push(resources[i]);
      }
    }
    if (!entries) return false;

    // Cross-origin entries without Timing-Allow-Origin report every size as 0,
    // which would otherwise look like a revalidation; only trust body sizes
    // when the image is same-origin.
    var sameOrigin = false;
    try {
      sameOrigin =
        new URL(url, window.location.href).origin === window.location.origin;
    } catch (error) {
      sameOrigin = false;
    }

    for (i = 0; i < entries.length; i += 1) {
      var entry = entries[i];
      if (entry.entryType && entry.entryType !== 'resource') continue;
      if (entry.deliveryType === 'cache') return true;

      var transferSize = entry.transferSize;
      var encodedBodySize = entry.encodedBodySize;
      var decodedBodySize = entry.decodedBodySize;
      if (
        typeof transferSize !== 'number' ||
        typeof encodedBodySize !== 'number'
      ) {
        continue;
      }
      if (transferSize === 0 && encodedBodySize > 0) return true;

      // Revalidated cached response (HTTP 304): headers are re-fetched, so
      // transferSize is nonzero (e.g. ~300 bytes) while the body sizes are
      // zero because no image bytes were transferred.
      if (
        sameOrigin &&
        encodedBodySize === 0 &&
        (transferSize > 0 || decodedBodySize === 0)
      ) {
        return true;
      }
    }
  } catch (error) {
    return false;
  }
  return false;
}

function decodeHash(base64) {
  var binary = atob(base64);
  var bytes = new Uint8Array(binary.length);
  for (var i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// ThumbHash -> nearest-neighbour mosaic (longest side MOSAIC_SIZE, alpha kept),
// cached per base64 hash. Returns { w, h, rgba } or null.
function decodeMosaic(base64) {
  if (cache.has(base64)) return cache.get(base64);

  var mosaic = null;
  try {
    var image = thumbHashToRGBA(decodeHash(base64));
    var sw = image.w;
    var sh = image.h;
    var src = image.rgba;

    var mw;
    var mh;
    if (sw >= sh) {
      mw = MOSAIC_SIZE;
      mh = Math.max(1, Math.round((sh * MOSAIC_SIZE) / sw));
    } else {
      mh = MOSAIC_SIZE;
      mw = Math.max(1, Math.round((sw * MOSAIC_SIZE) / sh));
    }

    var out = new Uint8ClampedArray(mw * mh * 4);
    for (var y = 0; y < mh; y += 1) {
      var sy = Math.min(sh - 1, Math.floor(((y + 0.5) * sh) / mh));
      for (var x = 0; x < mw; x += 1) {
        var sx = Math.min(sw - 1, Math.floor(((x + 0.5) * sw) / mw));
        var si = (sy * sw + sx) * 4;
        var di = (y * mw + x) * 4;
        out[di] = src[si];
        out[di + 1] = src[si + 1];
        out[di + 2] = src[si + 2];
        out[di + 3] = src[si + 3];
      }
    }

    mosaic = { w: mw, h: mh, rgba: out };
  } catch (error) {
    mosaic = null;
  }

  cache.set(base64, mosaic);
  return mosaic;
}

function clampByte(value) {
  if (value < 0) return 0;
  if (value > 255) return 255;
  return value;
}

function initFrame(frame) {
  if (frame.getAttribute('data-thumbhash-init') === 'true') return;
  frame.setAttribute('data-thumbhash-init', 'true');

  var img = frame.querySelector('img');
  if (!img) return;

  // Cached/revalidated image detected at init: show the sharp image
  // immediately, even if decoding is still finishing. Do not decode/draw the
  // mosaic, add is-thumbhash-ready, or start any timers. ?thumbdelay=N
  // (handled by isCachedImage) forces the preview.
  if (isCachedImage(img)) {
    frame.classList.add('is-loaded');
    return;
  }

  var canvas = frame.querySelector('canvas.image-placeholder');
  var reduceMotion = prefersReducedMotion();

  var settled = false;
  var finished = false;
  var mosaic = null;
  var ctx = null;
  var imageData = null;
  var hasPlaceholder = false;
  var noiseTimer = null;
  var delayTimer = null;
  var rafId = null;

  function stopNoise() {
    if (noiseTimer !== null) {
      window.clearTimeout(noiseTimer);
      noiseTimer = null;
    }
  }

  function stopRaf() {
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function stopDelay() {
    if (delayTimer !== null) {
      window.clearTimeout(delayTimer);
      delayTimer = null;
    }
  }

  // Paint the mosaic with optional luminance grain; alpha is left untouched.
  function drawNoisyMosaic(withNoise) {
    if (!ctx || !imageData || !mosaic) return;
    var src = mosaic.rgba;
    var data = imageData.data;
    for (var i = 0; i < src.length; i += 4) {
      var n = withNoise ? (Math.random() * 2 - 1) * NOISE_AMPLITUDE : 0;
      data[i] = clampByte(src[i] + n);
      data[i + 1] = clampByte(src[i + 1] + n);
      data[i + 2] = clampByte(src[i + 2] + n);
      data[i + 3] = src[i + 3];
    }
    ctx.putImageData(imageData, 0, 0);
  }

  function tickNoise() {
    noiseTimer = null;
    if (finished || reduceMotion) return;
    drawNoisyMosaic(true);
    noiseTimer = window.setTimeout(
      tickNoise,
      NOISE_MIN_MS + Math.random() * (NOISE_MAX_MS - NOISE_MIN_MS)
    );
  }

  function startNoise() {
    if (reduceMotion || finished) return;
    stopNoise();
    noiseTimer = window.setTimeout(tickNoise, NOISE_MIN_MS);
  }

  function finish() {
    if (finished) return;
    finished = true;
    stopNoise();
    stopDelay();
    stopRaf();
    if (canvas && hasPlaceholder) {
      // Release the backing buffer; the canvas is display:none once loaded.
      canvas.width = 0;
      canvas.height = 0;
    }
    frame.classList.add('is-loaded');
  }

  // Draw the real photo into the canvas at a given pixel-grid width, keeping
  // the natural aspect ratio. Backing store is tiny; CSS scales it pixelated.
  function startUpsample() {
    if (finished) return;
    stopNoise();

    if (reduceMotion || !canvas || !ctx || img.naturalWidth === 0) {
      finish();
      return;
    }

    var renderedWidth = frame.clientWidth || img.clientWidth || img.width || 512;
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var targetWidth = Math.min(
      img.naturalWidth,
      Math.max(UPSAMPLE_START_WIDTH, Math.round(renderedWidth * dpr))
    );
    var startWidth = Math.min(UPSAMPLE_START_WIDTH, img.naturalWidth);
    if (targetWidth < startWidth) targetWidth = startWidth;

    var aspect = img.naturalHeight / img.naturalWidth;
    var lastW = -1;
    var lastH = -1;

    function drawResolution(width, force) {
      var vw = Math.max(1, Math.round(width));
      var vh = Math.max(1, Math.round(vw * aspect));
      if (!force && vw === lastW && vh === lastH) return;
      lastW = vw;
      lastH = vh;
      if (canvas.width !== vw) canvas.width = vw;
      if (canvas.height !== vh) canvas.height = vh;
      ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.clearRect(0, 0, vw, vh);
      ctx.drawImage(img, 0, 0, vw, vh);
    }

    drawResolution(startWidth, true);
    if (targetWidth === startWidth) {
      finish();
      return;
    }

    var startTime = null;

    function step(now) {
      rafId = null;
      if (finished) return;
      if (startTime === null) startTime = now;
      var t = (now - startTime) / UPSAMPLE_MS;
      if (t >= 1) {
        drawResolution(targetWidth, true);
        finish();
        return;
      }
      if (t < 0) t = 0;
      // Smoothstep: gentle start and settle into the sharp image.
      var eased = t * t * (3 - 2 * t);
      var width = startWidth + (targetWidth - startWidth) * eased;
      drawResolution(width, false);
      rafId = window.requestAnimationFrame(step);
    }

    rafId = window.requestAnimationFrame(step);
  }

  // Called once when the image is known to be loaded (or broken).
  function onImageReady() {
    if (settled) return;
    settled = true;

    // Images that turn out to be cache hits after init (or whose Resource
    // Timing entry arrived late) also skip noise/delay/upsample and finish
    // immediately, unless ?thumbdelay forces the dev preview.
    if (isCachedImage(img)) {
      finish();
      return;
    }

    // No placeholder was shown: nothing to animate or wait for.
    if (!hasPlaceholder) {
      finish();
      return;
    }

    // Broken image or reduced motion: hold the static mosaic for thumbdelay
    // (preview only), then switch straight to the image.
    if (img.naturalWidth === 0 || reduceMotion) {
      if (THUMB_DELAY > 0) {
        delayTimer = window.setTimeout(function () {
          delayTimer = null;
          finish();
        }, THUMB_DELAY);
      } else {
        finish();
      }
      return;
    }

    // Keep the noisy mosaic running during the preview delay, then upsample.
    if (THUMB_DELAY > 0) {
      delayTimer = window.setTimeout(function () {
        delayTimer = null;
        startUpsample();
      }, THUMB_DELAY);
    } else {
      startUpsample();
    }
  }

  // Always bind before checking .complete so no late event is missed.
  img.addEventListener('load', onImageReady);
  img.addEventListener('error', onImageReady);

  var hash = (frame.getAttribute('data-thumbhash') || '').trim();
  mosaic = hash ? decodeMosaic(hash) : null;

  if (mosaic && canvas) {
    ctx = canvas.getContext('2d');
    if (ctx) {
      imageData = ctx.createImageData(mosaic.w, mosaic.h);
      hasPlaceholder = true;
      canvas.width = mosaic.w;
      canvas.height = mosaic.h;
      drawNoisyMosaic(false);
    }
  }

  if (hasPlaceholder) {
    frame.classList.add('is-thumbhash-ready');
    startNoise();
  } else {
    // Missing/invalid hash or canvas: keep the image visible, no delay.
    finish();
  }

  // Cached images may already be complete before this deferred script runs;
  // a completed broken image (naturalWidth === 0) must not leave the mosaic up.
  if (img.complete) {
    onImageReady();
  }
}

function init(root) {
  var scope = root || document;
  if (!scope.querySelectorAll) return;

  var frames = scope.querySelectorAll('.image-frame.has-thumbhash[data-thumbhash]');
  for (var i = 0; i < frames.length; i += 1) {
    initFrame(frames[i]);
  }
}

window.LyapunovThumbhash = { init: init };

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', function () {
    init(document);
  });
} else {
  init(document);
}
