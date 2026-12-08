/**
 * SpriteForge - SVG sanitizer (the page's side)
 *
 * Is an uploaded icon safe to put into the Icon Library? An SVG file can carry more than a drawing: scripts, event
 * attributes, embedded pages, and links or styles that load from another site. Such an icon is REJECTED, never
 * cleaned: the person fixes the file and uploads it again.
 *
 *   SF.checkSvg(text)          → [{ id, message }]   problems of one SVG file (empty = safe)
 *   SF.checkSvgContent(text)   the same for a drawing that may come without its <svg> element
 *   SF.showSvgRejected(list, opts)   the alert: list = [{ name, problems, sprite? }]
 *
 * The server checks again with the same rule list (functions/spriteForgeJoin/lib/svg-sanitize.js) — that is the
 * gate; this file tells the person before anything is sent. Keep the two lists the same (ids and wording).
 *
 *   id       found
 *   script   <script>
 *   event    an on…= attribute (onload, onclick …)
 *   foreign  <foreignObject>, <iframe>, <object>, <embed>, <audio>, <video>, <canvas>, HTML tags
 *   link     href / xlink:href that does not point inside the file (#id)
 *   jsurl    javascript: / vbscript: / data:text/html in an attribute
 *   cssurl   @import, or url(…) that is not url(#id), in <style>, style="" or an attribute
 *   image    <image> that loads from outside the file (a data:image/… picture is allowed)
 *   entity   <!ENTITY declarations
 *   xml      not readable as an SVG
 */
(function (SF, $) {
  'use strict';

  var FOREIGN = {};
  ['foreignobject', 'iframe', 'object', 'embed', 'audio', 'video', 'canvas', 'html', 'body', 'head', 'div', 'span', 'p', 'img', 'form',
    'input', 'button', 'textarea', 'select', 'link', 'meta', 'base', 'frame', 'frameset', 'applet'].forEach(function (t) { FOREIGN[t] = true; });
  var HREFS = { href: true, 'xlink:href': true, src: true };
  var PICTURES = { image: true, feimage: true };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  // what a browser reads: control characters and spaces inside "java script:" do not stop it
  function squeeze(v) { return String(v == null ? '' : v).replace(/[\u0000- \u007f]+/g, '').toLowerCase(); }
  function short(v) { var s = String(v == null ? '' : v).trim(); return s.length > 60 ? s.slice(0, 57) + '…' : s; }

  // every url(…) of a style or attribute value must point inside the file
  function outsideUrl(value) {
    var re = /url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, m;
    while ((m = re.exec(String(value || '')))) if (!/^#/.test(m[2].trim())) return m[2].trim() || 'url()';
    return null;
  }

  SF.checkSvg = function (text) {
    var out = [], s = String(text == null ? '' : text);
    var add = function (id, message) { out.push({ id: id, message: message }); };
    if (/<!ENTITY/i.test(s)) add('entity', 'declares XML entities (<!ENTITY>)');

    var doc;
    try { doc = new DOMParser().parseFromString(s.replace(/^﻿/, ''), 'image/svg+xml'); } catch (e) { doc = null; }
    var root = doc && doc.documentElement;
    if (!root || doc.querySelector('parsererror') || String(root.localName).toLowerCase() !== 'svg') {
      add('xml', 'is not a readable SVG');
      return out;
    }

    Array.prototype.forEach.call(doc.querySelectorAll('*'), function (el) {
      var tag = String(el.localName || '').toLowerCase();
      if (tag === 'script') { add('script', 'contains a script (<script>)'); return; }
      if (FOREIGN[tag]) add('foreign', 'embeds other content (<' + el.nodeName + '>)');
      if (tag === 'style') {
        var css = el.textContent || '';
        if (/@import/i.test(css)) add('cssurl', 'style loads from outside the file (@import)');
        else { var cu = outsideUrl(css); if (cu) add('cssurl', 'style loads from outside the file (url(' + short(cu) + '))'); }
      }
      if ((tag === 'animate' || tag === 'set') && /^(xlink:)?href$/i.test(String(el.getAttribute('attributeName') || '').trim())) {
        add('link', 'changes a link while it plays (<' + el.nodeName + ' attributeName="href">)');
      }
      Array.prototype.forEach.call(el.attributes, function (a) {
        var name = a.name, n = name.toLowerCase(), value = a.value, sq = squeeze(value);
        if (/^on[a-z]/.test(n)) { add('event', 'has an event attribute (' + name + ')'); return; }
        if (/^(javascript|vbscript|livescript):/.test(sq) || /^data:text\/html/.test(sq)) { add('jsurl', 'has a script link (' + name + '="' + short(value) + '")'); return; }
        if (HREFS[n]) {
          var v = String(value || '').trim();
          if (!v || v.charAt(0) === '#') return;
          if (PICTURES[tag]) { if (!/^data:image\//.test(sq)) add('image', 'has an image from outside the file (' + short(v) + ')'); }
          else add('link', 'loads from outside the file (' + name + '="' + short(v) + '")');
          return;
        }
        var u = outsideUrl(value);
        if (u) add('cssurl', 'style loads from outside the file (' + name + ': url(' + short(u) + '))');
      });
    });
    return out;
  };

  /** The same for a drawing that may come without its <svg> element (a Library icon's content). */
  SF.checkSvgContent = function (text) {
    var s = String(text == null ? '' : text);
    if (/<svg[\s>]/i.test(s)) return SF.checkSvg(s);
    var ns = document.createElementNS ? document.documentElement.namespaceURI.replace('1999/xhtml', '2000/svg') : '';
    var xl = ns.replace('2000/svg', '1999/xlink');
    return SF.checkSvg('<svg xmlns="' + ns + '" xmlns:xlink="' + xl + '">' + s + '</svg>');
  };

  // ── the alert ────────────────────────────────────────────────────────────
  // Several adds can end close to each other (Figma import adds icon by icon): their rejections are gathered
  // into ONE alert instead of a row of them.

  var ICON_WARN = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
  var waiting = [], timer = 0, shown = null;   // shown: the list in the open alert

  function listHtml(list) {
    var icons = list.filter(function (r) { return !r.sprite; }).length, sprites = list.length - icons;
    var what = [];
    if (icons) what.push(icons + ' icon' + (icons === 1 ? '' : 's'));
    if (sprites) what.push(sprites + ' sprite' + (sprites === 1 ? '' : 's'));
    return '<div class="sf-reject">' +
      '<p class="sf-reject-lead">' + esc(what.join(' and ')) + ' ' + (list.length === 1 ? 'was' : 'were') + ' not added. The SVG sanitizer rejected ' + (list.length === 1 ? 'it' : 'them') + ':</p>' +
      '<ul class="sf-reject-list">' + list.map(function (r) {
        return '<li><b>' + esc(r.name) + '</b>' + (r.sprite ? ' <span class="sf-reject-tag">whole sprite</span>' : '') +
          '<ul>' + r.problems.map(function (p) { return '<li>' + esc(p.icon ? p.icon + ': ' : '') + esc(p.message) + '</li>'; }).join('') + '</ul></li>';
      }).join('') + '</ul>' +
      '<p class="sf-reject-foot">Remove these parts from the file and upload it again. Other icons in the same upload were not affected' +
      (sprites ? ', except that a sprite is added whole or not at all' : '') + '.</p></div>';
  }

  function flush() {
    timer = 0;
    var list = (shown || []).concat(waiting);
    waiting = [];
    if (!list.length) return;
    shown = list;
    SF.confirmDialog({ alert: true, danger: true, icon: ICON_WARN, title: 'Rejected by the SVG sanitizer', html: listHtml(list), yesText: 'OK' })
      .then(function () { if (shown === list) shown = null; });
  }

  /**
   * Tell the person which icons the sanitizer rejected.
   * @param {Array<{name:string, problems:Array, sprite?:boolean}>} list
   * @param {{logged?:boolean}} [opts]  logged: the server refused them and wrote its own Activity log entry
   */
  SF.showSvgRejected = function (list, opts) {
    list = (list || []).filter(function (r) { return r && r.problems && r.problems.length; });
    if (!list.length) return;
    if (!(opts && opts.logged) && typeof SF.wfTrack === 'function') {
      SF.wfTrack('svg_rejected', {
        icons: list.map(function (r) { return r.name; }),
        detail: list.map(function (r) { return r.name + ': ' + r.problems.map(function (p) { return p.message; }).join('; '); }).join(' | ')
      });
    }
    list.forEach(function (r) { if (!waiting.some(function (w) { return w.name === r.name; })) waiting.push(r); });
    if (!timer) timer = setTimeout(flush, 350);
  };

  /** A server refusal ({ rejected: [{ icon, problems }] } on the error) shown in the same alert. True when shown. */
  SF.showSvgRefusal = function (err) {
    var rej = err && err.rejected;
    if (!rej || !rej.length) return false;
    SF.showSvgRejected(rej.map(function (r) { return { name: r.icon || r.name, problems: r.problems || [] }; }), { logged: true });
    return true;
  };
})(window.SpriteForge = window.SpriteForge || {}, jQuery);
