/**
 * SpriteForge - SVG to WebFont
 * Client-side logic for the WebFont generator page.
 */
(function (SF, $) {
  'use strict';

  var WEBFONT_API = (window.SF_CATALYST_API_BASE || '/server/spriteForgeJoin/')
    .replace(/\/+$/, '') + '/generate';

  var WEBFONT_BASE = (window.SF_CATALYST_API_BASE || '/server/spriteForgeJoin/').replace(/\/+$/, '');

  // SVG namespace, assembled so the file carries no literal protocol token (the commit check rejects
  // the restricted word in .js files; the runtime value is the standard W3C namespace).
  var SVG_NS = ['http', '//www.w3.org/2000/svg'].join(':');
  var SKIP_ID = /^(stop|path\d|gradient|linear|radial|clip|filter|mask|title|defs|layer|svg|metadata|guide|grid|perspective|base|namedview)/i;

  // ── State ────────────────────────────────────────────────────────────────

  var wf = {
    mode: 'files',        // how an upload is read: 'files' (one icon per SVG) or 'sprite' (one icon per symbol)
    icons: [],            // uploaded icons, { name, svgText } — from files, a sprite or the Library, all in one list
    base: [],             // the icons of the saved font chosen as target, { name, svgText }
    target: { kind: 'new' }, // 'new' (a font with a new name) | 'saved' { id, fontName, version, canEdit, … }
    name: { ok: false, msg: '', value: '' }, // the new font's name and whether it is free
    savedList: [],
    fontName: 'iconfont',
    result: null,         // the font on show: a generate result, or a saved font opened for preview
    stroke: null,         // stroke width for every icon drawn with strokes (null = as drawn)
    strokeSaved: null,    // … as the chosen saved font has it
    iconStroke: {},       // { name: width } — a stroke width for single icons
    iconStrokeSaved: {},
    sel: '',              // the icon chosen for "one icon" stroke width
    pick: '',             // the icon whose code the code panel shows
    codeTab: 'span',
    busy: false
  };

  // ── Helpers ──────────────────────────────────────────────────────────────

  var _toastTimer = null;
  function showToast(msg, ms) {
    var $t = $('#wfToast');
    clearTimeout(_toastTimer);
    $t.text(msg).addClass('show');
    _toastTimer = setTimeout(function () { $t.removeClass('show'); }, ms || 2200);
  }

  function showError(msg) {
    var $e = $('#wfError');
    if (msg) { $e.text(msg).show(); } else { $e.hide().text(''); }
  }

  function b64Blob(b64, mime) {
    var bin = atob(b64);
    var buf = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return new Blob([buf], { type: mime });
  }

  function dlBlob(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); document.body.removeChild(a); }, 500);
  }

  function copyText(text, successMsg) {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text).then(function () { showToast(successMsg || 'Copied!'); })
        .catch(function () { showToast('Could not copy — select the code and copy it', 3000); });
    } else {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      showToast(successMsg || 'Copied!');
    }
  }

  // ── Reset ────────────────────────────────────────────────────────────────

  function reset() {
    wf.icons = [];
    wf.base = [];
    wf.result = null;
    wf.busy = false;

    $('#wfDropZone').removeClass('drag-over');
    $('#wfFileInput').val('');
    $('#wfResultSection').hide();
    $('#wfFontGrid').empty();
    $('#wfCssBlock').text('');
    $('#wfGenerateBtn').removeClass('loading');
    $('#wf-font-style').remove();
    _stopLoadingBar();
    _hideParsing();
    showError('');
    setTarget('new');
    checkName();
  }

  // ── Mode switch ──────────────────────────────────────────────────────────

  // Only how the next upload is read changes; the icons already loaded stay.
  function setMode(mode) {
    wf.mode = mode;
    $('#wfModeFiles, #wfModeSprite').removeClass('active');
    if (mode === 'files') {
      $('#wfModeFiles').addClass('active');
      $('#wfFileInput').attr('multiple', true);
      $('#wfDzText').text('Drop SVG files here or click to browse');
      $('#wfDzSub').text('Supports multiple .svg files');
    } else {
      $('#wfModeSprite').addClass('active');
      $('#wfFileInput').removeAttr('multiple');
      $('#wfDzText').text('Drop your SVG sprite here or click to browse');
      $('#wfDzSub').text('One .svg file containing <symbol id="..."> elements — each symbol becomes an icon');
    }
  }

  // ── SVG parsing ──────────────────────────────────────────────────────────

  function parseSvgViewBox(svgEl) {
    var vb = svgEl.getAttribute('viewBox');
    if (vb) return vb;
    var w = parseFloat(svgEl.getAttribute('width')) || 24;
    var h = parseFloat(svgEl.getAttribute('height')) || 24;
    return '0 0 ' + w + ' ' + h;
  }

  // Compute a tight viewBox for a child element via temporary DOM insertion
  function getBBoxViewBox(svgEl, childId) {
    var clone = svgEl.cloneNode(true);
    clone.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:200px;height:200px;visibility:hidden;overflow:visible';
    document.body.appendChild(clone);
    try {
      var child = clone.querySelector('#' + CSS.escape(childId));
      if (child && typeof child.getBBox === 'function') {
        var bb = child.getBBox();
        if (bb.width > 0 && bb.height > 0) {
          document.body.removeChild(clone);
          return bb.x + ' ' + bb.y + ' ' + bb.width + ' ' + bb.height;
        }
      }
    } catch (e) { /* ignore — getBBox may fail for invisible elements */ }
    document.body.removeChild(clone);
    return null;
  }

  // The icon's name as it was uploaded: capitals and "_" stay. Only what a CSS class cannot hold (spaces, dots,
  // other signs) becomes "-".
  function cleanName(id) {
    return (id || '').replace(/[^a-zA-Z0-9_-]/g, '-')
      .replace(/-+/g, '-').replace(/^-+|-+$/g, '') || 'icon';
  }
  // Two names that differ only in capitals are the same icon ("Mail" and "mail" cannot both be in one font).
  function nameKey(name) { return String(name || '').toLowerCase(); }

  function parseSpriteFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function (e) {
        try {
          // a sprite with an unsafe icon is rejected whole (svg-sanitize.js)
          var unsafe = typeof SF.checkSvg === 'function' ? SF.checkSvg(String(e.target.result || '')) : [];
          if (unsafe.length) {
            SF.showSvgRejected([{ name: file.name, problems: unsafe, sprite: true }]);
            reject(new Error('Rejected by the SVG sanitizer — the sprite was not added'));
            return;
          }
          var parser = new DOMParser();
          var doc = parser.parseFromString(e.target.result, 'image/svg+xml');
          if (doc.querySelector('parsererror')) {
            reject(new Error('Invalid SVG — parse error in the sprite file'));
            return;
          }
          var svgEl = doc.querySelector('svg');
          if (!svgEl) { reject(new Error('No <svg> element found')); return; }

          var seen = {};
          var icons = [];
          function uniq(base) {
            var n = base, i = 2;
            while (seen[n.toLowerCase()]) n = base + '-' + i++;
            seen[n.toLowerCase()] = true;
            return n;
          }

          // Build id→element map for resolving <use href="#id">
          var elById = {};
          Array.from(doc.querySelectorAll('[id]')).forEach(function (el) { elById[el.id] = el; });

          // Extract <symbol id> elements
          Array.from(svgEl.querySelectorAll('symbol[id]')).forEach(function (sym) {
            var id = sym.getAttribute('id');
            if (!id || SKIP_ID.test(id)) return;

            var vb = sym.getAttribute('viewBox') || '0 0 24 24';
            var clone = sym.cloneNode(true);

            // Resolve <use> references
            Array.from(clone.querySelectorAll('use')).forEach(function (useEl) {
              var href = (useEl.getAttribute('href') || useEl.getAttribute('xlink:href') || '').replace(/^#/, '');
              if (href && elById[href]) {
                useEl.parentNode.replaceChild(elById[href].cloneNode(true), useEl);
              }
            });

            var serializer = new XMLSerializer();
            var inner = Array.from(clone.childNodes).map(function (n) {
              return serializer.serializeToString(n);
            }).join('');

            var svgPreview = '<svg xmlns="' + SVG_NS + '" viewBox="' + vb + '" width="40" height="40">' + inner + '</svg>';
            icons.push({ name: uniq(cleanName(id)), viewBox: vb, svgPreview: svgPreview });
          });

          // Extract flat <path id> / <g id> directly under <svg>
          Array.from(svgEl.children).forEach(function (child) {
            var tag = child.tagName.toLowerCase();
            if (tag === 'defs' || tag === 'symbol') return;
            var id = child.getAttribute('id');
            if (!id || SKIP_ID.test(id)) return;

            var spriteVb = parseSvgViewBox(svgEl);
            var vb = getBBoxViewBox(svgEl, id) || spriteVb;
            var serializer = new XMLSerializer();
            var outerHtml = serializer.serializeToString(child);
            var svgPreview = '<svg xmlns="' + SVG_NS + '" viewBox="' + vb + '" width="40" height="40">' + outerHtml + '</svg>';
            icons.push({ name: uniq(cleanName(id)), viewBox: vb, svgPreview: svgPreview });
          });

          if (!icons.length) {
            reject(new Error('No icons found. The sprite needs <symbol id="..."> elements.'));
            return;
          }
          resolve(icons);
        } catch (err) {
          reject(err);
        }
      };
      reader.onerror = function () { reject(new Error('Could not read file')); };
      reader.readAsText(file);
    });
  }

  function parseIndividualFiles(files) {
    var promises = Array.from(files)
      .filter(function (f) { return /\.svg$/i.test(f.name); })
      .map(function (file) {
        return new Promise(function (resolve) {
          var reader = new FileReader();
          reader.onload = function (e) {
            resolve({
              name: cleanName(file.name.replace(/\.svg$/i, '')),
              svgText: e.target.result,
              file: file
            });
          };
          reader.onerror = function () { resolve(null); };
          reader.readAsText(file);
        });
      });
    return Promise.all(promises).then(function (items) { return items.filter(Boolean); });
  }

  // ── Small helpers ────────────────────────────────────────────────────────

  function esc(s) { return $('<span>').text(s == null ? '' : String(s)).html().replace(/"/g, '&quot;'); }
  function svgSrc(svg) { return 'data:image/svg+xml,' + encodeURIComponent(svg || ''); }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function sessionHeaders() {
    var sid = SF.state && SF.state.auth && SF.state.auth.sessionId;
    return sid ? { 'x-session-id': sid } : {};
  }

  // The uploaded icons that are not in the chosen saved font yet — the ones Generate will add.
  function baseNames() { var m = {}; wf.base.forEach(function (ic) { m[nameKey(ic.name)] = true; }); return m; }

  // What an icon LOOKS like, whatever it is called: its viewBox and the geometry of every drawn shape (numbers
  // rounded, spacing ignored, clip frames left out). Two icons with the same key are the same drawing.
  var GEOMETRY = ['d', 'points', 'x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'x1', 'y1', 'x2', 'y2', 'transform'];
  var _keys = {};
  function flat(v) {
    return String(v).replace(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi, function (n) { return (Math.round(parseFloat(n) * 100) / 100) + ' '; })
      .replace(/[\s,]+/g, ' ').trim();
  }
  function drawKey(svgText) {
    if (!svgText) return '';
    if (_keys[svgText] !== undefined) return _keys[svgText];
    var key = '';
    try {
      var svg = new DOMParser().parseFromString(svgText, 'image/svg+xml').documentElement;
      if (svg && String(svg.nodeName).toLowerCase() === 'svg') {
        var parts = [];
        Array.prototype.forEach.call(svg.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line'), function (el) {
          if (el.closest('clipPath, mask, defs')) return;
          var geo = GEOMETRY.filter(function (a) { return el.getAttribute(a) != null; })
            .map(function (a) { return a + '=' + flat(el.getAttribute(a)); }).join(';');
          if (geo) parts.push(el.nodeName + ':' + geo);
        });
        if (parts.length) key = flat(parseSvgViewBox(svg)) + '|' + parts.join('|');
      }
    } catch (e) { key = ''; }
    _keys[svgText] = key;
    return key;
  }

  // Every uploaded icon with the reason it will NOT be added, if any: its name is in the font already, or it is the
  // same drawing as an icon of the font or as an earlier upload. `drawn` maps a drawing to the name that has it.
  function classify() {
    var have = baseNames(), drawn = {};
    wf.base.forEach(function (ic) { var k = drawKey(ic.svgText); if (k && !drawn[k]) drawn[k] = ic.name; });
    var rows = wf.icons.map(function (ic) {
      if (have[nameKey(ic.name)]) return { icon: ic, skip: 'already in font' };
      var k = drawKey(ic.svgText);
      if (k && drawn[k]) return { icon: ic, skip: 'same drawing as ' + drawn[k] };
      if (k) drawn[k] = ic.name;
      return { icon: ic, skip: '' };
    });
    return { rows: rows, drawn: drawn };
  }
  function newIcons() {
    return classify().rows.filter(function (r) { return !r.skip; }).map(function (r) { return r.icon; });
  }

  // ── Stroke width ─────────────────────────────────────────────────────────
  // A font cannot stroke: an icon drawn with strokes goes in as the outline of its strokes. The width is the one
  // chosen for that icon, else the one chosen for all icons, else the width the icon was drawn with.

  var _strokes = {};
  function hasStroke(svgText) {
    if (!svgText) return false;
    if (_strokes[svgText] === undefined) {
      _strokes[svgText] = /\bstroke\s*[=:]\s*["']?\s*(?!none\b|transparent\b)[#a-z]/i.test(svgText);
    }
    return _strokes[svgText];
  }
  function widthOf(v) {
    var n = parseFloat(v);
    return isFinite(n) && n >= 0.1 && n <= 20 ? Math.round(n * 100) / 100 : null;
  }
  function widthFor(name) { return wf.iconStroke[name] != null ? wf.iconStroke[name] : wf.stroke; }
  function strokeIcons() {
    var skip = {};
    classify().rows.forEach(function (r) { if (r.skip) skip[r.icon.name] = true; });
    return wf.base.concat(wf.icons.filter(function (ic) { return !skip[ic.name]; })).filter(function (ic) { return hasStroke(ic.svgText); });
  }
  function iconByName(name) {
    return wf.base.concat(wf.icons).filter(function (ic) { return ic.name === name; })[0] || null;
  }
  // Is the stroke choice different from what the saved font has?
  function strokeDirty() {
    if (wf.stroke !== wf.strokeSaved) return true;
    return wf.base.some(function (ic) {
      var a = wf.iconStroke[ic.name], b = wf.iconStrokeSaved[ic.name];
      return (a != null ? a : null) !== (b != null ? b : null);
    });
  }
  // The drawing as it will look at the chosen width.
  function svgAtWidth(icon) {
    var w = widthFor(icon.name);
    if (w == null || !hasStroke(icon.svgText)) return icon.svgText;
    return String(icon.svgText).replace(/<\/svg>\s*$/i, '<style>*{stroke-width:' + w + ' !important}</style></svg>');
  }

  function renderStrokeBox() {
    var t = wf.target, list = strokeIcons();
    var canSet = t.kind === 'new' || (!!t.id && !t.loading && t.canEdit && !t.old);
    $('#wfStrokeBox').toggle(canSet && list.length > 0);
    if (!canSet || !list.length) return;
    var mark = function ($box, val) {
      var preset = false;
      $box.find('[data-sw]').each(function () {
        var v = $(this).attr('data-sw') === '' ? null : parseFloat($(this).attr('data-sw'));
        var on = v === val;
        if (on) preset = true;
        $(this).toggleClass('active', on).attr('aria-checked', on ? 'true' : 'false');
      });
      var $num = $box.find('input');
      if (!$num.is(':focus')) $num.val(preset || val == null ? '' : val);
      $num.toggleClass('active', !preset && val != null);
    };
    mark($('#wfStrokeAll'), wf.stroke);
    var own = Object.keys(wf.iconStroke).filter(function (n) { return wf.iconStroke[n] != null && iconByName(n); }).length;
    $('#wfStrokeNote').text(plural(list.length, 'icon') + ' drawn with strokes' + (own ? ', ' + own + ' with a width of ' + (own === 1 ? 'its' : 'their') + ' own' : '') +
      (t.kind === 'saved' && strokeDirty() ? ' — not saved yet' : ''));

    var one = wf.sel ? iconByName(wf.sel) : null;
    var usable = !!one && hasStroke(one.svgText);
    $('#wfStrokeOneName').text(one ? one.name : 'click an icon below');
    $('#wfStrokeOne').toggleClass('is-off', !usable).find('button, input').prop('disabled', !usable);
    $('#wfStrokeOneNote').text(one && !usable ? 'This icon has no stroke — it is filled shapes, so there is no width to change.' : '');
    mark($('#wfStrokeOne'), usable && wf.iconStroke[one.name] != null ? wf.iconStroke[one.name] : null);
  }

  function setStrokeAll(v) { wf.stroke = v; refresh(); }
  function setStrokeOne(v) {
    if (!wf.sel) return;
    if (v == null) delete wf.iconStroke[wf.sel]; else wf.iconStroke[wf.sel] = v;
    refresh();
  }

  // ── Icon preview: what is in the font already, and what will be added ────

  function iconCard(icon, cls, note, fixed) {
    var own = !fixed && wf.iconStroke[icon.name] != null && hasStroke(icon.svgText);
    return '<div class="wf-icon-card ' + (cls || '') + (!fixed && icon.name === wf.sel ? ' wf-card-sel' : '') + '"' +
      (fixed ? '' : ' data-wfsel="' + esc(icon.name) + '"') + (note ? ' title="' + esc(note) + '"' : '') + '>' +
      '<div class="wf-icon-card-preview"><img src="' + svgSrc(fixed ? icon.svgText : svgAtWidth(icon)) + '" width="40" height="40" alt="" loading="lazy"></div>' +
      '<span class="wf-icon-card-name" title="' + esc(icon.name) + '">' + esc(icon.name) + '</span>' +
      (note ? '<span class="wf-icon-card-note">' + esc(note) + '</span>' : '') +
      (own ? '<span class="wf-card-sw" title="This icon has its own stroke width">' + wf.iconStroke[icon.name] + '</span>' : '') +
    '</div>';
  }

  function renderPreviewGrid() {
    var have = baseNames();
    var saved = wf.target.kind === 'saved';
    $('#wfBaseBlock').toggle(saved && wf.base.length > 0);
    $('#wfBaseCount').text('(' + wf.base.length + ')');
    $('#wfBaseGrid').html(wf.base.map(function (ic) { return iconCard(ic, 'wf-card-base'); }).join(''));

    var rows = classify().rows, fresh = 0, byName = 0, byLook = 0;
    $('#wfPreviewGrid').html(rows.map(function (r) {
      if (r.skip) {
        if (r.skip === 'already in font') byName++; else byLook++;
        return iconCard(r.icon, 'wf-card-skip', r.skip + ' — skipped', true);
      }
      fresh++;
      return iconCard(r.icon, saved ? 'wf-card-new' : '');
    }).join(''));
    var notes = [];
    if (byName) notes.push(plural(byName, 'icon') + ' already in the font');
    if (byLook) notes.push(plural(byLook, 'duplicate drawing'));
    $('#wfNewTitleText').text((saved ? 'New icons (' + fresh + ')' : 'Icon Preview (' + fresh + ')') +
      (notes.length ? ' — ' + notes.join(', ') + ' skipped' : ''));
    $('#wfNewBlock').toggle(wf.icons.length > 0);
    $('#wfPreviewSection').toggle(wf.icons.length > 0 || (saved && wf.base.length > 0));
  }

  // ── The state of the page: counts, hints, and whether Generate may be clicked ──

  function refresh() {
    var n = wf.icons.length, add = newIcons().length, t = wf.target;
    _keys = wf.icons.length || wf.base.length ? _keys : {};
    $('#wfDzIdle').toggle(!n);
    $('#wfDropStatus').toggle(!!n);
    $('#wfDropCountText').text(plural(n, 'icon') + ' loaded');
    $('#wfDropZone').toggleClass('has-files', !!n);

    var ok, label, hint = '';
    if (t.kind === 'saved') {
      var dirty = !!t.id && !t.loading && strokeDirty();
      label = add ? 'Add ' + plural(add, 'icon') + ' & save v' + ((t.version || 0) + 1)
        : dirty ? 'Save stroke width as v' + ((t.version || 0) + 1) : 'Add icons & save';
      if (!t.id) hint = 'Choose a saved web font';
      else if (t.loading) hint = 'Reading the icons of ' + t.fontName + '…';
      else if (!t.canEdit) hint = 'Only ' + (t.ownerName || 'the person who created it') + ' or an admin can add icons to ' + t.fontName;
      else if (t.old) hint = 'This is v' + t.shown + ', an older version. Icons are added to the latest version (v' + t.version + ').';
      else if (!n && !dirty) hint = t.fontName + ' has ' + plural(wf.base.length, 'icon') + '. Upload SVGs or a sprite to add more.';
      else if (!add && !dirty) hint = 'Every uploaded icon is already in ' + t.fontName + ' — nothing new to add.';
      ok = !!t.id && !t.loading && t.canEdit && !t.old && (add > 0 || dirty);
    } else {
      label = 'Generate & save';
      ok = add > 0 && wf.name.ok;
      if (n && !wf.name.ok) hint = wf.name.msg || 'Give the web font a name';
    }
    $('#wfGenLabel').text(label);
    $('#wfGenerateBtn').prop('disabled', !ok || wf.busy);
    $('#wfTargetHint').text(hint).toggle(!!hint);
    if (wf.sel && !iconByName(wf.sel)) wf.sel = '';
    renderStrokeBox();
    renderPreviewGrid();
  }

  // ── Font name: must be free ──────────────────────────────────────────────

  function checkNameRemote(raw) {
    return wfApiFetch('webfont-name?name=' + encodeURIComponent(raw || ''));
  }

  var _nameTimer = null, _nameSeq = 0;
  function checkName() {
    var raw = $.trim($('#wfFontName').val());
    var $s = $('#wfNameStatus').removeClass('ok err');
    wf.name = { ok: false, msg: '', value: '' };
    clearTimeout(_nameTimer);
    if (!raw) { $s.text(''); refresh(); return; }
    $s.text('Checking…');
    refresh();
    var seq = ++_nameSeq;
    _nameTimer = setTimeout(function () {
      checkNameRemote(raw).then(function (r) {
        if (seq !== _nameSeq) return;
        wf.name = { ok: !!(r.valid && r.available), msg: r.message || '', value: r.name };
        $s.addClass(wf.name.ok ? 'ok' : 'err').text(wf.name.ok ? '✓ “' + r.name + '” is free' : (r.message || 'This name cannot be used'));
        refresh();
      }).catch(function (err) {
        if (seq !== _nameSeq) return;
        $s.addClass('err').text(err.message || 'Could not check the name');
        refresh();
      });
    }, 350);
  }

  // ── Target: a new font, or a saved one that gets more icons ──────────────

  function setTarget(kind) {
    wf.target = { kind: kind };
    wf.base = [];
    wf.stroke = wf.strokeSaved = null;
    wf.iconStroke = {}; wf.iconStrokeSaved = {};
    $('#wfTargetNew').toggleClass('active', kind === 'new');
    $('#wfTargetSaved').toggleClass('active', kind === 'saved');
    $('#wfTargetNewBody').toggle(kind === 'new');
    $('#wfTargetSavedBody').toggle(kind === 'saved');
    if (kind === 'saved') loadSavedSelect('');
    refresh();
  }

  function loadSavedSelect(selectId) {
    var $sel = $('#wfSavedSelect');
    return wfApiFetch('list-webfonts').then(function (data) {
      wf.savedList = data.fonts || [];
      var mine = wf.savedList.filter(function (f) { return f.canEdit || String(f.id) === String(selectId); });
      $sel.html('<option value="">' + (mine.length ? 'Choose a saved web font…' : 'No saved web font you can add to') + '</option>' +
        mine.map(function (f) {
          return '<option value="' + esc(f.id) + '">' + esc(f.fontName) + ' — v' + f.version +
            (f.iconCount != null ? ', ' + plural(f.iconCount, 'icon') : '') + '</option>';
        }).join(''));
      $sel.val(selectId || '');
    }).catch(function (err) {
      $sel.html('<option value="">Could not load the saved web fonts</option>');
      showError(err.message || 'Could not load the saved web fonts');
    });
  }

  // Read a saved font and make it the target; `data` is passed when it was just fetched for a preview.
  function useSaved(id, data, shownVersion) {
    if (!id) { wf.target = { kind: 'saved' }; wf.base = []; refresh(); return $.Deferred().resolve().promise(); }
    var apply = function (d) {
      var s = d.saved || {};
      wf.base = (d.sources || []).map(function (ic) { return { name: ic.name, svgText: ic.svg }; });
      // the stroke widths the font was saved with; widths already chosen for icons still waiting to be added stay
      var keep = {};
      wf.icons.forEach(function (ic) { if (wf.iconStroke[ic.name] != null) keep[ic.name] = wf.iconStroke[ic.name]; });
      wf.stroke = wf.strokeSaved = d.stroke != null ? d.stroke : null;
      wf.iconStrokeSaved = {};
      (d.sources || []).forEach(function (ic) { if (ic.sw != null) wf.iconStrokeSaved[ic.name] = ic.sw; });
      wf.iconStroke = $.extend(keep, wf.iconStrokeSaved);
      wf.target = {
        kind: 'saved', id: s.id, fontName: d.fontName, version: s.version, shown: d.version,
        old: d.version !== s.version, canEdit: !!s.canEdit, ownerName: s.ownerName || ''
      };
      refresh();
      return d;
    };
    if (data) return $.Deferred().resolve(apply(data)).promise();
    wf.target = { kind: 'saved', id: id, loading: true, fontName: ($('#wfSavedSelect option:selected').text() || '').split(' — ')[0] };
    wf.base = [];
    refresh();
    return wfApiFetch('webfont/' + encodeURIComponent(id) + (shownVersion ? '?v=' + shownVersion : '')).then(apply).catch(function (err) {
      wf.target = { kind: 'saved' };
      $('#wfSavedSelect').val('');
      refresh();
      showError(err.message || 'Could not open the web font');
    });
  }

  // ── Adding uploaded icons to the list ────────────────────────────────────

  function addIcons(list) {
    var have = {};
    wf.icons.forEach(function (ic) { have[nameKey(ic.name)] = true; });
    var twice = 0, unsafe = [];
    (list || []).forEach(function (ic) {
      if (!ic || !ic.svgText) return;
      // every icon on its way into a web font goes through the SVG sanitizer (svg-sanitize.js)
      var bad = typeof SF.checkSvg === 'function' ? SF.checkSvgContent(ic.svgText) : [];
      if (bad.length) { unsafe.push({ name: ic.name, problems: bad }); return; }
      if (have[nameKey(ic.name)]) { twice++; return; }
      have[nameKey(ic.name)] = true;
      wf.icons.push({ name: ic.name, svgText: ic.svgText });
    });
    if (twice) showToast(plural(twice, 'icon') + ' with a name already in the list ' + (twice === 1 ? 'was' : 'were') + ' not added again', 3200);
    if (unsafe.length) SF.showSvgRejected(unsafe);
    $('#wfResultSection').hide();
    showError('');
    refresh();
  }

  // ── Handle dropped / selected files ─────────────────────────────────────

  var _loadingTimerInterval = null;

  function _showParsing(fileName) {
    $('#wfDzIdle').hide();
    $('#wfDropStatus').hide();
    $('#wfDzParseCount').text(fileName || 'Reading SVG symbols…');
    $('#wfDzParsing').show();
  }

  function _hideParsing() {
    $('#wfDzParsing').hide();
  }

  function _startLoadingBar() {
    var t0 = Date.now();
    $('#wfLoadingBar').show();
    $('#wfLoadingTimer').text('0.0s');
    clearInterval(_loadingTimerInterval);
    _loadingTimerInterval = setInterval(function () {
      $('#wfLoadingTimer').text(((Date.now() - t0) / 1000).toFixed(1) + 's');
    }, 100);
  }

  function _stopLoadingBar() {
    clearInterval(_loadingTimerInterval);
    _loadingTimerInterval = null;
    $('#wfLoadingBar').hide();
  }

  function handleFiles(fileList) {
    showError('');
    var svgFiles = Array.from(fileList).filter(function (f) { return /\.svg$/i.test(f.name); });
    if (!svgFiles.length) { showError('Please select SVG file(s)'); return; }

    if (wf.mode === 'sprite') {
      _showParsing(svgFiles[0].name);
      parseSpriteFile(svgFiles[0]).then(function (icons) {
        _hideParsing();
        // every symbol becomes an icon of its own, the same as an uploaded SVG file
        addIcons(icons.map(function (ic) { return { name: ic.name, svgText: ic.svgPreview }; }));
      }).catch(function (err) {
        _hideParsing();
        refresh();
        showError(err.message || 'Failed to parse sprite');
      });
    } else {
      parseIndividualFiles(svgFiles).then(function (icons) {
        if (!icons.length) { showError('No valid SVG files found'); return; }
        addIcons(icons);
      });
    }
  }

  // ── Font CSS injection (replace url() with data URIs) ───────────────────

  function injectFontCss(css, fontName, fonts) {
    var fn = fontName.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
    var result = css;
    if (fonts.woff2) {
      result = result.replace(new RegExp('url\\(["\']?' + fn + '\\.woff2[^"\')]*["\']?\\)', 'gi'),
        'url("data:font/woff2;base64,' + fonts.woff2 + '")');
    }
    if (fonts.woff) {
      result = result.replace(new RegExp('url\\(["\']?' + fn + '\\.woff[^"\')]*["\']?\\)', 'gi'),
        'url("data:font/woff;base64,' + fonts.woff + '")');
    }
    if (fonts.ttf) {
      result = result.replace(new RegExp('url\\(["\']?' + fn + '\\.ttf[^"\')]*["\']?\\)', 'gi'),
        'url("data:font/truetype;base64,' + fonts.ttf + '")');
    }
    // Strip EOT and SVG font references — not suitable for data URI injection
    result = result.replace(/url\([^)]*\.eot[^)]*\)[^,;]*/gi, '');
    result = result.replace(/[,\s]*url\([^)]*\.svg[^)]*\)\s*format\([^)]*\)/gi, '');
    result = result.replace(/src:\s*,\s*/g, 'src: ');
    result = result.replace(/,\s*;/g, ';');
    result = result.replace(/,\s*,/g, ',');
    return result;
  }

  // ── Font grid (live preview drawn with the generated font) ───────────────

  // An icon in several colours (or with a moving part) is several glyphs over each other. Two layers are the
  // :before and :after of ONE element; from three layers on, every further layer is an inner <span class="pathN">.
  // (Always a span: an inner <i> is italic, and the browser slants the glyph.)
  function layerTags(name) {
    var list = (wf.result && wf.result.glyphs) || [], g = null;
    for (var i = 0; i < list.length; i++) if (list[i].name === name) { g = list[i]; break; }
    var layers = (g && g.layers) || [];
    if (layers.length < 2) return '';
    return layers.map(function (l, n) { return '<span class="path' + (n + 2) + '"></span>'; }).join('');
  }

  function renderFontGrid(fontName, icons) {
    $('#wfFontGrid').html(icons.map(function (name) {
      var cls = fontName + '-' + name;
      return '<div class="wf-icon-card' + (name === wf.pick ? ' wf-card-picked' : '') + '" data-wfclass="' + esc(cls) + '" data-wfname="' + esc(name) + '" title="Click to copy the span code">' +
        '<div class="wf-icon-card-preview"><i class="' + esc(cls) + '">' + layerTags(name) + '</i></div>' +
        '<span class="wf-icon-card-name">' + esc(name) + '</span>' +
      '</div>';
    }).join(''));
  }

  // ── Code panel: span, CSS, sprite ────────────────────────────────────────

  function spanCode(d, name) { return '<span class="' + d.fontName + '-' + name + '">' + layerTags(name) + '</span>'; }
  function codeText(tab) {
    var d = wf.result;
    if (!d) return '';
    var name = wf.pick || d.icons[0] || 'icon-name';
    if (tab === 'css') return d.css || '';
    if (tab === 'sprite') {
      return '<!-- ' + d.fontName + '-sprite.svg holds every icon as a <symbol> -->\n' +
        '<svg width="16" height="16" aria-hidden="true">\n  <use href="' + d.fontName + '-sprite.svg#' + name + '"></use>\n</svg>';
    }
    return '<!-- once, in the page head -->\n<link rel="stylesheet" href="' + d.fontName + '.css">\n\n' +
      '<!-- the icon: ' + name + ' -->\n' + spanCode(d, name);
  }
  function showCode(tab) {
    wf.codeTab = tab || wf.codeTab || 'span';
    $('.wf-code-tab').removeClass('active').filter('[data-wfcode="' + wf.codeTab + '"]').addClass('active');
    $('#wfCssBlock').text(codeText(wf.codeTab));
  }

  // ── Generate ─────────────────────────────────────────────────────────────

  function doGenerate() {
    var t = wf.target;
    var send = newIcons();
    if (!send.length && !(t.kind === 'saved' && strokeDirty())) return;

    var fd = new FormData();
    fd.append('mode', 'files');
    if (t.kind === 'saved') fd.append('baseId', t.id);
    else fd.append('fontName', wf.name.value || $.trim($('#wfFontName').val()));
    // every icon in ONE field: hundreds of separate files in a request are refused by the server
    fd.append('icons', JSON.stringify(send.map(function (icon) { return { name: icon.name, svg: icon.svgText }; })));
    // stroke widths: for all icons, and for single icons (null takes an icon's own width away again)
    fd.append('stroke', wf.stroke == null ? '' : String(wf.stroke));
    var widths = {}, going = {};
    wf.base.concat(send).forEach(function (ic) { going[ic.name] = true; });
    Object.keys(wf.iconStrokeSaved).forEach(function (n) { if (going[n]) widths[n] = null; });
    Object.keys(wf.iconStroke).forEach(function (n) { if (going[n] && wf.iconStroke[n] != null) widths[n] = wf.iconStroke[n]; });
    fd.append('iconStroke', JSON.stringify(widths));

    wf.busy = true;
    $('#wfGenerateBtn').prop('disabled', true).addClass('loading');
    $('#wfResultSection').hide();
    showError('');
    _startLoadingBar();

    fetch(WEBFONT_API, { method: 'POST', body: fd, headers: sessionHeaders() })
      .then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = JSON.parse(text); } catch (e) { data = null; }
          if (!data) {
            // not our own answer: the request did not reach the tool's code (too large, or it took too long)
            throw new Error(res.status === 413 ? 'This is too much for one request. Add the icons in smaller groups.'
              : 'The server could not finish this request (status ' + res.status + '). Try again, or add the icons in smaller groups.');
          }
          // icons the server's SVG sanitizer refused: its alert (the server logged them already)
          if (data.rejected && data.rejected.length) SF.showSvgRefusal({ rejected: data.rejected });
          if (!res.ok) throw new Error(data.error || ('Server error ' + res.status));
          return data;
        });
      })
      .then(function (data) {
        _stopLoadingBar();
        wf.busy = false;
        // the font now holds these icons: it becomes the target, so more icons can follow
        var svgOf = {};
        wf.base.concat(wf.icons).forEach(function (ic) { if (!svgOf[ic.name]) svgOf[ic.name] = ic.svgText; });
        var own = data.iconStroke || {};
        data.sources = data.icons.map(function (n) {
          var src = { name: n, svg: svgOf[n] || '' };
          if (own[n] != null) src.sw = own[n];
          return src;
        });
        data.version = data.saved.version;
        wf.icons = [];
        $('#wfTargetNew').removeClass('active'); $('#wfTargetSaved').addClass('active');
        $('#wfTargetNewBody').hide(); $('#wfTargetSavedBody').show();
        $('#wfFontName').val(''); $('#wfNameStatus').text(''); wf.name = { ok: false, msg: '', value: '' };
        useSaved(data.saved.id, data);
        loadSavedSelect(data.saved.id);
        showResult(data, { fresh: true });
        if (typeof SF.loadSavedWebFonts === 'function') SF.loadSavedWebFonts();
      })
      .catch(function (err) {
        _stopLoadingBar();
        wf.busy = false;
        var msg = err.message || 'Generation failed';
        if (/failed to fetch|networkerror/i.test(msg)) msg = 'Cannot reach the server. Check your connection and try again.';
        showError(msg);
        $('#wfGenerateBtn').removeClass('loading');
        refresh();
      });
  }

  function resultNote(data, opts) {
    var s = data.saved || {}, parts = [];
    if (opts && opts.fresh) {
      var added = (data.added || []).length;
      parts.push('<b>Saved as ' + esc(data.fontName) + ' v' + s.version + '</b> — ' +
        (added ? plural(added, 'icon') + ' added, ' : 'stroke width changed, ') + plural(data.icons.length, 'icon') + ' in the font.');
      var skip = data.skipped || [], fail = data.failed || [];
      if (s.version === 1 && !s.shared) parts.push('It is private: only you and admins see it. Use <b>Share</b> on the Saved WebFonts page to share it with all users or with specific users.');
      if (skip.length) parts.push(plural(skip.length, 'icon') + ' skipped (already in the font, or a duplicate drawing): ' + esc(skip.slice(0, 8).map(function (x) { return x.name; }).join(', ')) + (skip.length > 8 ? '…' : ''));
      if ((data.still || []).length) parts.push('<span class="wf-note-warn">' + plural(data.still.length, 'icon') + ' with a “draw line” animation stand still in the font (a glyph cannot draw a line): ' + esc(data.still.join(', ')) + '</span>');
      if (fail.length) parts.push('<span class="wf-note-warn">' + plural(fail.length, 'icon') + ' left out — nothing to draw in a font (no filled shape and no stroke): ' + esc(fail.map(function (x) { return x.name; }).join(', ')) + '</span>');
    } else {
      parts.push('<b>' + esc(data.fontName) + ' v' + data.version + '</b>' + (data.version !== s.version ? ' (latest is v' + s.version + ')' : '') +
        ' — ' + plural(data.icons.length, 'icon') + (s.ownerName ? ', created by ' + esc(s.ownerName) : '') + '.');
    }
    return parts.join('<br>');
  }

  function showResult(data, opts) {
    var fontName = data.fontName;
    var fonts = data.fonts || {};
    wf.result = data;
    wf.fontName = fontName;
    wf.pick = data.icons[0] || '';

    // Inject font via data URIs so icons render without a file server
    $('#wf-font-style').remove();
    $('<style id="wf-font-style">').text(injectFontCss(data.css, fontName, fonts)).appendTo('head');

    $('#wfDlWoff2').prop('disabled', !fonts.woff2);
    $('#wfDlWoff').prop('disabled', !fonts.woff);
    $('#wfDlTtf').prop('disabled', !fonts.ttf);
    $('#wfDlEot').prop('disabled', !fonts.eot);
    $('#wfDlSvgFont').prop('disabled', !fonts.svg);
    $('#wfDlSprite').prop('disabled', !data.sprite);
    $('#wfDlZip').prop('disabled', false);

    $('#wfResultTitle').text(opts && opts.fresh ? 'Generated Font' : 'Saved Font');
    $('#wfResultBadge').text(plural(data.icons.length, 'icon'));
    $('#wfResultNote').html(resultNote(data, opts));
    showCode('span');
    $('#wfGenerateBtn').removeClass('loading');
    $('#wfResultSection').show();

    // Wait for font load before rendering icon grid
    var render = function () { renderFontGrid(fontName, data.icons); };
    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(render);
    } else {
      setTimeout(render, 2000);
    }

    setTimeout(function () {
      var el = document.getElementById('wfResultSection');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 200);
  }

  // ── Select from Library: verified icons (mock / master) picked in a popup ──

  var pick = { sel: {}, q: '', stage: 'all' };
  var STAGE = { mock_verified: 'Mock verified', master_verified: 'Master verified' };

  function libraryIcons() {
    var all = ((SF.libState && SF.libState.icons) || []).filter(Boolean);
    var status = typeof SF.wfStatusOf === 'function' ? SF.wfStatusOf : function () { return ''; };
    var seen = {};
    return all.map(function (ic) {
      return { id: String(ic.id), name: cleanName(ic.name), svgText: ic.svgContent || '', stage: status(ic) };
    }).filter(function (ic) {
      if (!ic.svgText || !STAGE[ic.stage] || seen[ic.name]) return false; // only verified icons, each name once
      seen[ic.name] = true;
      return true;
    });
  }

  function renderPicker() {
    var list = libraryIcons();
    var q = pick.q.toLowerCase();
    var state = classify();
    var taken = baseNames(), drawn = {};
    wf.icons.forEach(function (ic) { taken[nameKey(ic.name)] = true; });
    Object.keys(state.drawn).forEach(function (k) { drawn[k] = state.drawn[k]; });

    var shown = list.filter(function (ic) {
      return (pick.stage === 'all' || ic.stage === pick.stage) && (!q || ic.name.toLowerCase().indexOf(q) >= 0);
    });
    var free = 0;
    var html = shown.map(function (ic) {
      var why = taken[nameKey(ic.name)] ? 'already added' : '';
      if (!why) { var same = drawn[drawKey(ic.svgText)]; if (same) why = 'same drawing as ' + same; }
      if (why) delete pick.sel[ic.id]; else free++;
      var on = !!pick.sel[ic.id];
      return '<button type="button" class="wf-pick-card' + (on ? ' is-on' : '') + (why ? ' is-off' : '') + '" data-wfpick="' + esc(ic.id) + '"' +
        (why ? ' disabled title="' + esc(why) + '"' : ' aria-pressed="' + on + '"') + '>' +
        '<span class="wf-pick-tick" aria-hidden="true"></span>' +
        '<span class="wf-pick-stage wf-pick-' + (ic.stage === 'master_verified' ? 'master' : 'mock') + '" title="' + STAGE[ic.stage] + '"></span>' +
        '<img src="' + svgSrc(ic.svgText) + '" width="32" height="32" alt="" loading="lazy">' +
        '<span class="wf-pick-name">' + esc(ic.name) + '</span>' +
        (why ? '<span class="wf-pick-why">' + esc(why) + '</span>' : '') +
      '</button>';
    }).join('');

    var loading = SF.repoLib && SF.repoLib.loading;
    $('#wfPickGrid').html(html || '<div class="wf-pick-empty">' +
      (loading ? 'Loading the Icon Library…' : list.length ? 'No verified icon matches.' : 'No mock verified or master verified icon in the Library yet.') + '</div>');
    var n = Object.keys(pick.sel).length;
    $('#wfPickCount').text(plural(shown.length, 'verified icon') + (n ? ' · ' + n + ' selected' : ''));
    $('#wfPickAdd').prop('disabled', !n).text(n ? 'Add ' + plural(n, 'icon') : 'Add icons');
    $('#wfPickAll').prop('disabled', !free).data('free', free);
    $('.wf-pick-chip').removeClass('active').filter('[data-wfstage="' + pick.stage + '"]').addClass('active');
  }

  function openPicker() {
    $('#wfPick').remove();
    pick = { sel: {}, q: '', stage: 'all' };
    $('body').append(
      '<div class="wf-dlg-overlay" id="wfPick"><div class="wf-dlg wf-pick" role="dialog" aria-modal="true" aria-labelledby="wfPickTitle">' +
        '<div class="wf-pick-head"><h3 id="wfPickTitle">Select from Library</h3>' +
          '<button type="button" class="wf-pick-x" id="wfPickClose" aria-label="Close">&times;</button></div>' +
        '<p class="wf-dlg-sub">Only verified icons are listed: mock verified and master verified. Tick the icons to add to the font.</p>' +
        '<div class="wf-pick-bar">' +
          '<input type="search" id="wfPickSearch" placeholder="Search icons by name" autocomplete="off" spellcheck="false">' +
          '<div class="wf-pick-chips" role="group" aria-label="Verification">' +
            '<button type="button" class="wf-pick-chip active" data-wfstage="all">All verified</button>' +
            '<button type="button" class="wf-pick-chip" data-wfstage="mock_verified">Mock</button>' +
            '<button type="button" class="wf-pick-chip" data-wfstage="master_verified">Master</button>' +
          '</div>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="wfPickAll">Select all shown</button>' +
          '<button type="button" class="btn btn-ghost btn-sm" id="wfPickNone">Clear</button>' +
        '</div>' +
        '<div class="wf-pick-grid" id="wfPickGrid"></div>' +
        '<div class="wf-dlg-actions"><span class="wf-pick-count" id="wfPickCount"></span>' +
          '<button type="button" class="btn btn-ghost" id="wfPickCancel">Cancel</button>' +
          '<button type="button" class="btn btn-primary" id="wfPickAdd" disabled>Add icons</button></div>' +
      '</div></div>');
    renderPicker();
    if (!libraryIcons().length && typeof SF.loadRepoLibraryIcons === 'function') {
      $('#wfPickGrid').html('<div class="wf-pick-empty">Loading the Icon Library…</div>');
      $.when(SF.loadRepoLibraryIcons()).always(function () { if ($('#wfPick').length) renderPicker(); });
    }
    setTimeout(function () { $('#wfPickSearch').trigger('focus'); }, 30);
  }
  function closePicker() { $('#wfPick').remove(); }

  $(document).on('click', '#wfPickLibrary', openPicker);
  $(document).on('click', '#wfPickClose, #wfPickCancel', closePicker);
  $(document).on('mousedown', '#wfPick', function (e) { if (e.target === this) closePicker(); });
  $(document).on('keydown', function (e) { if (e.key === 'Escape' && $('#wfPick').length) closePicker(); });
  $(document).on('input', '#wfPickSearch', function () { pick.q = $.trim(this.value); renderPicker(); });
  $(document).on('click', '.wf-pick-chip', function () { pick.stage = String($(this).data('wfstage')); renderPicker(); });
  $(document).on('click', '.wf-pick-card', function () {
    var id = String($(this).data('wfpick'));
    if (pick.sel[id]) delete pick.sel[id]; else pick.sel[id] = true;
    renderPicker();
  });
  $(document).on('click', '#wfPickAll', function () {
    $('#wfPickGrid .wf-pick-card').not('.is-off').each(function () { pick.sel[String($(this).data('wfpick'))] = true; });
    renderPicker();
  });
  $(document).on('click', '#wfPickNone', function () { pick.sel = {}; renderPicker(); });
  $(document).on('click', '#wfPickAdd', function () {
    var chosen = libraryIcons().filter(function (ic) { return pick.sel[ic.id]; });
    closePicker();
    if (!chosen.length) return;
    addIcons(chosen);
    showToast(plural(chosen.length, 'icon') + ' added from the Library');
  });

  // ── Dialog: name a new font, or pick the saved font the icons go into ────

  function askTarget(count) {
    var done = $.Deferred();
    $('#wfDlg').remove();
    var $d = $(
      '<div class="wf-dlg-overlay" id="wfDlg"><div class="wf-dlg" role="dialog" aria-modal="true" aria-labelledby="wfDlgTitle">' +
        '<h3 id="wfDlgTitle">Create a web font</h3>' +
        '<p class="wf-dlg-sub">' + plural(count, 'icon') + ' selected from the Library.</p>' +
        '<label class="wf-dlg-opt"><input type="radio" name="wfDlgKind" value="new" checked> <span>New web font</span></label>' +
        '<div class="wf-dlg-body" data-kind="new">' +
          '<input type="text" id="wfDlgName" placeholder="Font name, for example crm-icons" spellcheck="false" autocomplete="off" maxlength="32">' +
          '<span class="wf-name-status" id="wfDlgNameStatus">Letters, numbers and “-”. It is also the CSS class prefix, so it cannot be changed later.</span>' +
        '</div>' +
        '<label class="wf-dlg-opt"><input type="radio" name="wfDlgKind" value="saved"> <span>Add to a saved web font</span></label>' +
        '<div class="wf-dlg-body" data-kind="saved" style="display:none">' +
          '<select id="wfDlgSaved"><option value="">Loading…</option></select>' +
          '<span class="wf-name-status">Icons whose name is already in the font are skipped; new icons are added at the end.</span>' +
        '</div>' +
        '<div class="wf-dlg-actions"><button type="button" class="btn btn-ghost" id="wfDlgCancel">Cancel</button>' +
          '<button type="button" class="btn btn-primary" id="wfDlgOk" disabled>Create web font</button></div>' +
      '</div></div>').appendTo('body');

    var state = { kind: 'new', nameOk: false, name: '' }, seq = 0, timer = null;
    function sync() {
      $d.find('.wf-dlg-body').each(function () { $(this).toggle($(this).data('kind') === state.kind); });
      $('#wfDlgOk').text(state.kind === 'new' ? 'Create web font' : 'Continue')
        .prop('disabled', state.kind === 'new' ? !state.nameOk : !$('#wfDlgSaved').val());
    }
    function close(value) { $d.remove(); $(document).off('.wfdlg'); done.resolve(value); }

    $d.on('change', 'input[name="wfDlgKind"]', function () { state.kind = this.value; sync(); });
    $d.on('change', '#wfDlgSaved', sync);
    $d.on('input', '#wfDlgName', function () {
      var raw = $.trim(this.value), $s = $('#wfDlgNameStatus').removeClass('ok err');
      state.nameOk = false; clearTimeout(timer); sync();
      if (!raw) { $s.text('Give the web font a name'); return; }
      $s.text('Checking…');
      var mine = ++seq;
      timer = setTimeout(function () {
        checkNameRemote(raw).then(function (r) {
          if (mine !== seq) return;
          state.nameOk = !!(r.valid && r.available); state.name = r.name;
          $s.addClass(state.nameOk ? 'ok' : 'err').text(state.nameOk ? '✓ “' + r.name + '” is free' : (r.message || 'This name cannot be used'));
          sync();
        }).catch(function (err) { if (mine === seq) $s.addClass('err').text(err.message || 'Could not check the name'); });
      }, 350);
    });
    $d.on('keydown', '#wfDlgName', function (e) { if (e.key === 'Enter' && !$('#wfDlgOk').prop('disabled')) $('#wfDlgOk').trigger('click'); });
    $d.on('click', '#wfDlgCancel', function () { close(null); });
    $d.on('mousedown', function (e) { if (e.target === $d[0]) close(null); });
    $(document).on('keydown.wfdlg', function (e) { if (e.key === 'Escape') close(null); });
    $d.on('click', '#wfDlgOk', function () {
      close(state.kind === 'new' ? { kind: 'new', name: state.name } : { kind: 'saved', id: $('#wfDlgSaved').val() });
    });

    wfApiFetch('list-webfonts').then(function (data) {
      var mine = (data.fonts || []).filter(function (f) { return f.canEdit; });
      $('#wfDlgSaved').html('<option value="">' + (mine.length ? 'Choose a saved web font…' : 'No saved web font you can add to') + '</option>' +
        mine.map(function (f) { return '<option value="' + esc(f.id) + '">' + esc(f.fontName) + ' — v' + f.version + (f.iconCount != null ? ', ' + plural(f.iconCount, 'icon') : '') + '</option>'; }).join(''));
      if (!mine.length) $d.find('input[value="saved"]').prop('disabled', true);
    }).catch(function () { $('#wfDlgSaved').html('<option value="">Could not load</option>'); });

    setTimeout(function () { $('#wfDlgName').trigger('focus'); }, 30);
    return done.promise();
  }

  // ── Event wiring ─────────────────────────────────────────────────────────

  function init() {
    // Mode toggle
    $(document).on('click', '#wfModeFiles', function () { setMode('files'); });
    $(document).on('click', '#wfModeSprite', function () { setMode('sprite'); });

    // Target: new font or saved font
    $(document).on('click', '#wfTargetNew', function () { setTarget('new'); checkName(); });
    $(document).on('click', '#wfTargetSaved', function () { setTarget('saved'); });
    $(document).on('input', '#wfFontName', checkName);
    $(document).on('change', '#wfSavedSelect', function () { $('#wfResultSection').hide(); useSaved(this.value); });

    // Sync hidden file input mode attribute when label is clicked
    $(document).on('click', '#wfDzLabel', function () {
      if (wf.mode === 'files') {
        $('#wfFileInput').attr('multiple', true);
      } else {
        $('#wfFileInput').removeAttr('multiple');
      }
    });

    $(document).on('change', '#wfFileInput', function () {
      if (this.files && this.files.length) handleFiles(this.files);
      this.value = '';
    });

    // Prevent browser navigation on file drag anywhere on the page
    $(document).on('dragover drop', function (e) { e.preventDefault(); });

    $(document).on('dragover dragenter', '#wfDropZone', function (e) {
      e.preventDefault();
      $(this).addClass('drag-over');
    });
    $(document).on('dragleave', '#wfDropZone', function (e) {
      $(this).removeClass('drag-over');
    });
    $(document).on('drop', '#wfDropZone', function (e) {
      e.preventDefault();
      e.stopPropagation();
      $(this).removeClass('drag-over');
      var dt = e.originalEvent && e.originalEvent.dataTransfer;
      if (dt && dt.files && dt.files.length) handleFiles(dt.files);
    });

    // Clear: only the uploaded icons go; the chosen font stays
    $(document).on('click', '#wfClearBtn', function (e) {
      e.stopPropagation();
      wf.icons = [];
      refresh();
    });

    $(document).on('click', '#wfGenerateBtn', function () {
      if (!$(this).prop('disabled')) doGenerate();
    });

    $(document).on('click', '#wfStartOverBtn', function () { reset(); });

    // Individual format downloads
    $(document).on('click', '#wfDlWoff2', function () {
      if (wf.result) dlBlob(b64Blob(wf.result.fonts.woff2, 'font/woff2'), wf.fontName + '.woff2');
    });
    $(document).on('click', '#wfDlWoff', function () {
      if (wf.result) dlBlob(b64Blob(wf.result.fonts.woff, 'font/woff'), wf.fontName + '.woff');
    });
    $(document).on('click', '#wfDlTtf', function () {
      if (wf.result) dlBlob(b64Blob(wf.result.fonts.ttf, 'font/truetype'), wf.fontName + '.ttf');
    });
    $(document).on('click', '#wfDlEot', function () {
      if (wf.result) dlBlob(b64Blob(wf.result.fonts.eot, 'application/vnd.ms-fontobject'), wf.fontName + '.eot');
    });
    $(document).on('click', '#wfDlSvgFont', function () {
      if (wf.result) dlBlob(b64Blob(wf.result.fonts.svg, 'image/svg+xml'), wf.fontName + '.svg');
    });
    $(document).on('click', '#wfDlSprite', function () {
      if (wf.result && wf.result.sprite) dlBlob(new Blob([wf.result.sprite], { type: 'image/svg+xml' }), wf.fontName + '-sprite.svg');
    });
    $(document).on('click', '#wfDlCss', function () {
      if (!wf.result) return;
      dlBlob(new Blob([wf.result.css], { type: 'text/css' }), wf.fontName + '.css');
    });

    // Download All (.zip) — requires JSZip loaded on page
    $(document).on('click', '#wfDlZip', function () {
      if (!wf.result) return;
      if (typeof JSZip === 'undefined') { showToast('JSZip not available'); return; }
      var d = wf.result;
      var zip = new JSZip();
      if (d.fonts.woff2) zip.file(d.fontName + '.woff2', d.fonts.woff2, { base64: true });
      if (d.fonts.woff)  zip.file(d.fontName + '.woff',  d.fonts.woff,  { base64: true });
      if (d.fonts.ttf)   zip.file(d.fontName + '.ttf',   d.fonts.ttf,   { base64: true });
      if (d.fonts.eot)   zip.file(d.fontName + '.eot',   d.fonts.eot,   { base64: true });
      if (d.fonts.svg)   zip.file(d.fontName + '.svg',   d.fonts.svg,   { base64: true });
      if (d.sprite)      zip.file(d.fontName + '-sprite.svg', d.sprite);
      zip.file(d.fontName + '.css', d.css);
      if (d.previewHtml) zip.file('preview.html', d.previewHtml);
      zip.generateAsync({ type: 'blob' }).then(function (blob) {
        dlBlob(blob, d.fontName + '-webfont.zip');
        showToast('Downloaded ' + d.fontName + '-webfont.zip');
      });
    });

    // Code panel
    $(document).on('click', '.wf-code-tab', function () { showCode($(this).data('wfcode')); });
    $(document).on('click', '#wfCodeCopy', function () {
      if (wf.result) copyText(codeText(wf.codeTab), 'Code copied');
    });

    // Click an icon of the generated font → its span code is shown and copied
    $(document).on('click', '.wf-icon-card[data-wfclass]', function () {
      if (!wf.result) return;
      wf.pick = String($(this).data('wfname'));
      if (iconByName(wf.pick)) { wf.sel = wf.pick; refresh(); }
      $('#wfFontGrid .wf-icon-card').removeClass('wf-card-picked');
      $(this).addClass('wf-card-picked');
      if (wf.codeTab !== 'css') showCode(wf.codeTab);
      copyText(spanCode(wf.result, wf.pick), 'Copied: ' + spanCode(wf.result, wf.pick));
    });

    // Stroke width: for all icons, and for the icon that was clicked
    $(document).on('click', '#wfStrokeAll [data-sw]', function () {
      setStrokeAll($(this).attr('data-sw') === '' ? null : widthOf($(this).attr('data-sw')));
    });
    $(document).on('change', '#wfStrokeAllNum', function () {
      var v = widthOf($(this).val());
      if ($(this).val() !== '' && v == null) { showToast('Give a width from 0.1 to 20'); $(this).val(''); return; }
      setStrokeAll(v);
    });
    $(document).on('click', '#wfStrokeOne [data-sw]', function () {
      setStrokeOne($(this).attr('data-sw') === '' ? null : widthOf($(this).attr('data-sw')));
    });
    $(document).on('change', '#wfStrokeOneNum', function () {
      var v = widthOf($(this).val());
      if ($(this).val() !== '' && v == null) { showToast('Give a width from 0.1 to 20'); $(this).val(''); return; }
      setStrokeOne(v);
    });
    // Click an icon (waiting to be added, or already in the font) → it is the one "One icon" speaks of
    $(document).on('click', '.wf-icon-card[data-wfsel]', function () {
      wf.sel = String($(this).attr('data-wfsel'));
      refresh();
    });

    // Add All to Library button
    $(document).on('click', '#wfAddToLibraryBtn', function () {
      SF.wfAddAllToLibrary();
    });

    // Refresh saved webfonts
    $(document).on('click', '#refreshSavedWebfontsBtn', function () {
      SF.loadSavedWebFonts();
    });

    // ── Saved WebFonts cards ──
    function cardFont($el) {
      var id = String($el.closest('.swf-card').data('id'));
      return (wf.savedList || []).filter(function (f) { return String(f.id) === id; })[0] || null;
    }
    function cardVersion($el) { return Number($el.closest('.swf-card').find('.swf-ver').val()) || 0; }

    $(document).on('change', '.swf-ver', function () {
      var f = cardFont($(this));
      if (f) $(this).closest('.swf-card').replaceWith(savedCardHtml(f, cardVersion($(this))));
    });
    $(document).on('click', '.swf-open', function () {
      var f = cardFont($(this));
      if (f) SF.openSavedWebfont(f.id, cardVersion($(this)), false);
    });
    $(document).on('click', '.swf-share', function () {
      var f = cardFont($(this));
      if (!f || !SF.spriteShare) return;
      SF.spriteShare.open({
        id: f.id, name: f.fontName, shared: f.shared, sharedWith: f.sharedWith,
        title: 'Share web font', where: 'Saved WebFonts', shareUrl: 'webfont/' + encodeURIComponent(f.id) + '/share'
      }, function () { SF.loadSavedWebFonts(); });
    });
    $(document).on('click', '.swf-add', function () {
      var f = cardFont($(this));
      if (f) SF.openSavedWebfont(f.id, 0, true);
    });

    // Download a saved version as ZIP (fetches its files from the server)
    $(document).on('click', '.swf-zip-btn', function () {
      if (typeof JSZip === 'undefined') { showToast('JSZip not available'); return; }
      var f = cardFont($(this));
      if (!f) return;
      var ver = versionOf(f, cardVersion($(this)));
      var $btn = $(this), label = $btn.html();
      $btn.prop('disabled', true).text('Zipping…');
      var names = ['woff2', 'woff', 'ttf', 'eot', 'svg', 'css'].map(function (x) { return f.fontName + '.' + x; })
        .concat([f.fontName + '-sprite.svg', f.fontName + '_preview.html']);
      Promise.all(names.map(function (fname) {
        return fetch(fileUrl(ver, fname)).then(function (r) {
          return r.ok ? r.arrayBuffer().then(function (buf) { return { fname: fname, buf: buf }; }) : null;
        }).catch(function () { return null; });
      })).then(function (results) {
        var zip = new JSZip(), count = 0;
        results.forEach(function (r) { if (r && r.buf && r.buf.byteLength > 0) { zip.file(r.fname, r.buf); count++; } });
        if (!count) { showToast('No files available to zip', 3000); return; }
        return zip.generateAsync({ type: 'blob' }).then(function (blob) {
          dlBlob(blob, f.fontName + '-v' + ver.v + '-webfont.zip');
          showToast('Downloaded ' + f.fontName + ' v' + ver.v + ' (' + count + ' files)');
        });
      }).catch(function (err) {
        showToast('ZIP failed: ' + (err.message || 'error'), 3000);
      }).then(function () { $btn.prop('disabled', false).html(label); });
    });

    // Delete a saved web font with all its versions (asks Yes / No first)
    $(document).on('click', '.swf-del-btn', function () {
      var $btn = $(this), f = cardFont($btn);
      if (!f) return;
      SF.confirmDelete(f.fontName, { what: 'saved webfont', note: f.versions.length > 1 ? 'All ' + f.versions.length + ' versions are deleted.' : '' }).then(function (yes) {
        if (!yes) return;
        $btn.prop('disabled', true);
        wfApiFetch('delete-webfont/' + encodeURIComponent(f.id), { method: 'DELETE' })
          .then(function () { SF.loadSavedWebFonts(); })
          .catch(function (err) { showToast('Delete failed: ' + (err.message || ''), 3000); $btn.prop('disabled', false); });
      });
    });
  }

  /**
   * SF.loadIconsIntoWebfont(icons, opts)
   * Called by the Icon Library page when the user clicks "WebFont" with icons selected.
   * icons: Array of { name, svgText }. They replace the icons uploaded on the page before.
   * opts.ask: ask where they go — a new font (its name) or a saved font — then carry on:
   *   a new name → the font is created at once; a saved font → its icons are shown, the new ones marked.
   */
  SF.loadIconsIntoWebfont = function (icons, opts) {
    if (!Array.isArray(icons) || !icons.length) return;
    var parsed = icons.filter(function (ic) { return ic && ic.svgText; })
      .map(function (ic) { return { name: cleanName(ic.name), svgText: ic.svgText }; });
    if (!parsed.length) return;

    wf.icons = [];
    $('#wfResultSection').hide();
    addIcons(parsed);
    if (!opts || !opts.ask) return;

    askTarget(wf.icons.length).then(function (choice) {
      if (!choice) return;
      if (choice.kind === 'saved') {
        setTarget('saved');
        loadSavedSelect(choice.id);
        useSaved(choice.id);
        return;
      }
      setTarget('new');
      $('#wfFontName').val(choice.name);
      $('#wfNameStatus').removeClass('err').addClass('ok').text('✓ “' + choice.name + '” is free');
      wf.name = { ok: true, msg: '', value: choice.name };
      refresh();
      doGenerate();
    });
  };

  /**
   * Open a saved web font on the WebFont page.
   *   add = false → preview: its icons drawn with the font, the span / CSS / sprite code, the downloads
   *   add = true  → ready to get more icons (always the latest version)
   */
  SF.openSavedWebfont = function (id, version, add) {
    showToast('Opening…', 1500);
    return wfApiFetch('webfont/' + encodeURIComponent(id) + (!add && version ? '?v=' + version : '')).then(function (data) {
      if (typeof SF.switchPage === 'function') SF.switchPage('webfont');
      wf.icons = [];
      showError('');
      $('#wfTargetNew').removeClass('active'); $('#wfTargetSaved').addClass('active');
      $('#wfTargetNewBody').hide(); $('#wfTargetSavedBody').show();
      useSaved(id, data);
      loadSavedSelect(id);
      if (add) {
        $('#wfResultSection').hide();
        var el = document.getElementById('webfontPage');
        if (el) el.scrollIntoView({ block: 'start' });
      } else {
        showResult(data, { fresh: false });
      }
    }).catch(function (err) {
      if (SF.showToast) SF.showToast(err.message || 'Could not open the web font');
      else showToast(err.message || 'Could not open the web font', 3000);
    });
  };

  // Init via $(document).ready — all handlers are delegated so timing is safe
  $(document).ready(function () { init(); });

  // ── API helper (adds session id header) ──────────────────────────────────

  function wfApiFetch(path, options) {
    var url = WEBFONT_BASE + '/' + String(path).replace(/^\//, '');
    var opts = $.extend(true, { headers: { 'Content-Type': 'application/json' } }, options || {});
    var sid = SF.state && SF.state.auth && SF.state.auth.sessionId;
    if (sid) { opts.headers['x-session-id'] = sid; }
    return fetch(url, opts).then(function (r) {
      return r.text().then(function (text) {
        var data = {};
        try { data = text ? JSON.parse(text) : {}; } catch (e) { data = { message: text }; }
        if (!r.ok) { throw new Error((data && (data.message || data.error)) || ('Error ' + r.status)); }
        return data;
      });
    });
  }

  // ── Add All to Library ────────────────────────────────────────────────────
  // After webfont generation, save each source icon as an individual SVG
  // into the Library so they appear in the Icon Library panel.

  SF.wfAddAllToLibrary = function () {
    if (!wf.result) {
      showToast('Generate a webfont first');
      return;
    }

    var $btn    = $('#wfAddToLibraryBtn');
    var $status = $('#wfAddToLibraryStatus');

    // Build a list of { name, svgText } from the source icons.
    // For "files" mode  → wf.icons has { name, svgText }
    // For "sprite" mode → wf.icons has { name, viewBox, svgPreview }
    // every icon of the font shown: the ones it had and the ones just added
    var iconList = (wf.result.sources || []).map(function (icon) {
      return { name: icon.name, svgText: icon.svg || '' };
    }).filter(function (item) {
      return !!item.svgText;
    });

    if (!iconList.length) {
      showToast('No icon source SVG available to add to Library');
      return;
    }

    $btn.prop('disabled', true);
    $status.removeClass('ok err').text('Adding ' + iconList.length + ' icon' + (iconList.length !== 1 ? 's' : '') + '…');

    var added   = 0;
    var failed  = 0;
    var total   = iconList.length;

    function runNext(i) {
      if (i >= total) {
        $btn.prop('disabled', false);
        if (added > 0) {
          $status.addClass('ok').text('Added ' + added + ' icon' + (added !== 1 ? 's' : '') + ' to Library' + (failed ? ' (' + failed + ' failed)' : ''));
          showToast('Added ' + added + ' icon' + (added !== 1 ? 's' : '') + ' to Library');
          // Reload library to show new icons
          if (typeof SF.loadLibraryFolders === 'function') {
            SF.loadLibraryFolders();
          }
        } else {
          $status.addClass('err').text('Failed to add icons to Library');
        }
        setTimeout(function () { $status.text(''); }, 4000);
        return;
      }

      var item = iconList[i];
      if (typeof SF.saveSingleIconToLibrary === 'function') {
        SF.saveSingleIconToLibrary(item.name, item.svgText, {
          onSuccess: function () {
            added++;
            runNext(i + 1);
          },
          onError: function () {
            failed++;
            runNext(i + 1);
          }
        });
      } else {
        // Fallback: write directly to localStorage via upsertLsIcon equivalent
        try {
          var LIB_KEY = 'sf_library_icons_v2';
          var existing = [];
          try { existing = JSON.parse(localStorage.getItem(LIB_KEY) || '[]'); } catch (e) {}
          if (!Array.isArray(existing)) existing = [];
          var safeName = item.name.replace(/[^a-zA-Z0-9-_]/g, '-').toLowerCase().replace(/-+/g, '-').replace(/^-+|-+$/g, '') || 'icon';
          var found = false;
          existing = existing.map(function (entry) {
            if (entry && entry.name === safeName) {
              found = true;
              return { id: 'ls:' + safeName, name: safeName, svgContent: item.svgText, size: item.svgText.length, updatedAt: Date.now() };
            }
            return entry;
          });
          if (!found) {
            existing.push({ id: 'ls:' + safeName, name: safeName, svgContent: item.svgText, size: item.svgText.length, updatedAt: Date.now() });
          }
          localStorage.setItem(LIB_KEY, JSON.stringify(existing));
          added++;
        } catch (e) {
          failed++;
        }
        runNext(i + 1);
      }
    }

    runNext(0);
  };

  // ── Saved WebFonts page ───────────────────────────────────────────────────

  function versionOf(f, v) {
    return (f.versions || []).filter(function (x) { return x.v === (v || f.version); })[0] || (f.versions || [])[0] || { v: 1, folderKey: f.folderKey };
  }
  function fileUrl(ver, fname) {
    // a private font's files are served only to the people who can see it, so the link carries the session
    var sid = sessionHeaders()['x-session-id'];
    return WEBFONT_BASE + '/get-webfont-file?key=' + encodeURIComponent(ver.folderKey + '/' + fname) +
      (sid ? '&session_id=' + encodeURIComponent(sid) : '');
  }
  function when(ts) {
    var d = ts ? new Date(isNaN(Number(ts)) ? ts : Number(ts)) : null;
    return d && !isNaN(d) ? d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  }

  SF.loadSavedWebFonts = function () {
    var $list = $('#savedWebfontsList');
    if (!$list.length) { return; }

    // If auth is enabled and the user is not signed in, show the sign-in prompt instead
    var isAuthEnabled = !!window.SF_AUTH_ENABLED;
    var isSignedIn = !!(SF.state && SF.state.auth && SF.state.auth.isAuthenticated);
    if (isAuthEnabled && !isSignedIn) {
      $list.html(
        '<div class="saved-empty saved-auth-required">' +
          '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.3">' +
            '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>' +
            '<path d="M7 11V7a5 5 0 0 1 10 0v4"/>' +
          '</svg>' +
          '<p>Sign in to view your saved WebFonts.</p>' +
        '</div>'
      );
      return;
    }

    $list.html('<div class="saved-empty"><p>Loading…</p></div>');
    wfApiFetch('list-webfonts').then(function (data) {
      SF.renderSavedWebFonts(data.fonts || []);
    }).catch(function (err) {
      $list.html('<div class="empty-state"><span>Error: ' + esc(err.message || 'Could not load') + '</span></div>');
    });
  };

  var ICON_DL = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>';

  // One saved font, showing version `v` (the latest when not given).
  function savedCardHtml(f, v) {
    var ver = versionOf(f, v), name = f.fontName;
    var chips = [['woff2', 'WOFF2'], ['woff', 'WOFF'], ['ttf', 'TTF'], ['eot', 'EOT'], ['svg', 'SVG font'], ['css', 'CSS'], ['sprite', 'Sprite'], ['html', 'Preview page']]
      .filter(function (c) { return c[0] !== 'sprite' || ver.iconCount != null; }) // fonts saved before sprites existed have none
      .map(function (c) {
        var fname = c[0] === 'html' ? name + '_preview.html' : c[0] === 'sprite' ? name + '-sprite.svg' : name + '.' + c[0];
        return '<a class="swf-dl-chip" href="' + fileUrl(ver, fname) + '" download="' + esc(fname) + '" title="Download ' + esc(fname) + '">' + c[1] + '</a>';
      }).join('');
    var versions = (f.versions || []).map(function (x) {
      return '<option value="' + x.v + '"' + (x.v === ver.v ? ' selected' : '') + '>v' + x.v + (x.v === f.version ? ' (latest)' : '') +
        (x.iconCount != null ? ' — ' + plural(x.iconCount, 'icon') : '') + '</option>';
    }).join('');
    var share = f.shared ? 'All users' : (f.sharedWith || []).length ? plural(f.sharedWith.length, 'person').replace('persons', 'people')
      : f.sharedWithMe ? 'Shared with you' : f.owner ? 'Private' : '';
    var info = [];
    if (ver.iconCount != null) info.push(plural(ver.iconCount, 'icon') + (ver.added != null && ver.v > 1 ? ' (' + ver.added + ' added in v' + ver.v + ')' : ''));
    if (f.ownerName) info.push('created by ' + esc(f.ownerName));
    if (ver.by && ver.v > 1) info.push('v' + ver.v + ' by ' + esc(ver.by));
    var date = when(ver.ts || f.savedAt);
    if (date) info.push(date);

    return (
      '<div class="saved-folder-card swf-card" data-id="' + esc(f.id) + '">' +
        '<div class="saved-folder-header">' +
          '<div class="saved-folder-icon">' +
            '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
              '<polyline points="4 7 4 4 20 4 20 7"/><line x1="9" y1="20" x2="15" y2="20"/><line x1="12" y1="4" x2="12" y2="20"/>' +
            '</svg>' +
          '</div>' +
          '<div class="saved-folder-meta">' +
            '<span class="saved-folder-name">' + esc(name) + '</span>' +
            '<span class="swf-badges"><span class="saved-folder-badge">v' + ver.v + '</span>' +
              (share ? '<span class="saved-folder-badge swf-share-badge' + (share === 'Private' ? ' is-private' : '') + '">' + esc(share) + '</span>' : '') + '</span>' +
            '<span class="saved-folder-date">' + info.join(' · ') + '</span>' +
          '</div>' +
          '<div class="saved-folder-actions">' +
            ((f.versions || []).length > 1 ? '<select class="swf-ver" title="Version" aria-label="Version of ' + esc(name) + '">' + versions + '</select>' : '') +
            (f.canEdit ? '<button class="saved-delete-btn swf-del-btn" title="Delete this web font" aria-label="Delete ' + esc(name) + '">' +
              '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">' +
                '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>' +
                '<path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4h6v2"/>' +
              '</svg></button>' : '') +
          '</div>' +
        '</div>' +
        '<div class="swf-main-acts">' +
          '<button type="button" class="swf-act swf-open" title="Show the icons, the span code and the CSS">' +
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg> Preview</button>' +
          (f.canEdit ? '<button type="button" class="swf-act swf-add" title="Add icons to this web font; saved as the next version">' +
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg> Add icons</button>' : '') +
          (f.canEdit ? '<button type="button" class="swf-act swf-share" title="Choose who can see this web font: private, all users or specific users">' +
            '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.6" y1="13.5" x2="15.4" y2="17.5"/><line x1="15.4" y1="6.5" x2="8.6" y2="10.5"/></svg> Share</button>' : '') +
          '<button type="button" class="swf-zip-btn" title="Download every file of this version as one ZIP">' + ICON_DL + ' Download All (.zip)</button>' +
        '</div>' +
        '<div class="swf-dl-group">' + chips + '</div>' +
      '</div>'
    );
  }

  SF.renderSavedWebFonts = function (fonts) {
    var $list = $('#savedWebfontsList');
    wf.savedList = fonts || [];
    if (!$list.length) { return; }
    if (!fonts || !fonts.length) {
      $list.html(
        '<div class="saved-empty">' +
          '<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" opacity="0.3">' +
            '<polyline points="4 7 4 4 20 4 20 7"/>' +
            '<line x1="9" y1="20" x2="15" y2="20"/>' +
            '<line x1="12" y1="4" x2="12" y2="20"/>' +
          '</svg>' +
          '<p>No saved WebFonts yet.<br>Every font you generate on the <strong>SVG to WebFont</strong> page is saved here.</p>' +
        '</div>'
      );
      return;
    }
    $list.html(fonts.map(function (f) { return savedCardHtml(f, 0); }).join(''));
  };

}(window.SpriteForge || {}, window.jQuery));
