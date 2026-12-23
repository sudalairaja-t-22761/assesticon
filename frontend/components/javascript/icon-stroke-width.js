/**
 * SpriteForge - Stroke width of the icons in the list (Create Sprite and Update Sprite).
 * One control above the list sets it for every icon; a control on each row sets it for that icon. A width is one
 * of the usual ones or any custom value; "Original" puts back what the icon came with (its file, or the loaded
 * sprite). An icon made of filled shapes only has no line: its control is shown, switched off.
 */
(function (SF) {
  'use strict';

  var state = SF.state;
  var WIDTHS = ['1', '1.25', '1.5', '1.75', '2'];
  var SHAPES = { path: 1, circle: 1, line: 1, rect: 1, ellipse: 1, polygon: 1, polyline: 1 };
  var probe = document.createElement('div');
  probe.innerHTML = '<svg><use xlink:href="#a"></use></svg>';
  var SVG_NAMESPACE = probe.firstChild.namespaceURI;
  var XLINK_NAMESPACE = probe.firstChild.firstChild.attributes[0].namespaceURI;   // read, not written: no URL literal

  SF.STROKE_WIDTHS = WIDTHS;

  function styleValue(el, name) {
    var m = new RegExp('(?:^|;)\\s*' + name + '\\s*:\\s*([^;]+)', 'i').exec(el.getAttribute('style') || '');
    return m ? m[1].trim() : null;
  }
  /** What `name` is for el: its own attribute or style, else the nearest group's inside the icon, else `fallback`. */
  function lookOf(el, root, name, fallback) {
    for (var n = el; n && n !== root; n = n.parentNode) {
      var v = styleValue(n, name);
      if (v == null && n.hasAttribute(name)) v = n.getAttribute(name);
      if (v != null && v !== '') return v;
    }
    return fallback;
  }
  function parse(icon, content) {
    var doc = new DOMParser().parseFromString('<svg xmlns="' + SVG_NAMESPACE + '" xmlns:xlink="' + XLINK_NAMESPACE + '">' + content + '</svg>', 'image/svg+xml');
    if (!doc.documentElement || doc.getElementsByTagName('parsererror').length) return null;
    return doc.documentElement;
  }
  function strokedShapes(icon, root) {
    return Array.prototype.filter.call(root.getElementsByTagName('*'), function (el) {
      if (!SHAPES[el.localName]) return false;
      for (var n = el.parentNode; n && n !== root; n = n.parentNode) if (/^(defs|clipPath|mask|pattern|symbol)$/.test(n.localName)) return false;
      var stroke = lookOf(el, root, 'stroke', icon.rootStroke || '');
      return !!stroke && String(stroke).toLowerCase() !== 'none';
    });
  }

  /** Does the option apply to this icon: it has at least one line. */
  SF.iconHasStroke = function (icon) {
    if (!icon) return false;
    if (icon._strokeKnown === (icon.strokeSource ? icon.strokeSource.svgContent : icon.svgContent)) return icon._strokeYes;
    var src = icon.strokeSource ? icon.strokeSource.svgContent : icon.svgContent;
    var root = parse(icon, src || '');
    icon._strokeKnown = src;
    icon._strokeYes = !!root && strokedShapes(icon, root).length > 0;
    return icon._strokeYes;
  };

  /**
   * Set every line of the icon to `width` ("" = as uploaded).
   * @returns {boolean} whether the icon was changed
   */
  SF.setIconStrokeWidth = function (icon, width) {
    width = String(width == null ? '' : width);
    if (!SF.iconHasStroke(icon)) return false;
    if (!icon.strokeSource) icon.strokeSource = { svgContent: icon.svgContent, styleContent: icon.styleContent, rootLook: icon.rootLook };
    var src = icon.strokeSource;
    if (!width) {
      icon.svgContent = src.svgContent; icon.styleContent = src.styleContent; icon.rootLook = src.rootLook;
      delete icon.strokeWidthSet;
      return true;
    }
    if (!(parseFloat(width) > 0)) return false;
    var root = parse(icon, src.svgContent || '');
    if (!root) return false;
    var PATTERN = 'strokeWQZCI';   // the sprite's line class: its rule fixes the width, so a line of another width leaves it
    strokedShapes(icon, root).forEach(function (el) {
      var classes = (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
      var at = classes.indexOf(PATTERN);
      if (at !== -1) {
        if (parseFloat(width) === 1.5) return;          // the class already draws 1.5
        classes.splice(at, 1);
        if (classes.length) el.setAttribute('class', classes.join(' ')); else el.removeAttribute('class');
        el.removeAttribute('vector-effect');
      }
      // already that wide (its own width, a group's, the file's <svg>, or the 1.5 of the sprite's group class): left as it is
      var given = (src.rootLook && src.rootLook['stroke-width']) || ((' ' + (icon.gClass || '') + ' ').indexOf(' ' + PATTERN + ' ') !== -1 ? '1.5' : null);
      var now = lookOf(el, root, 'stroke-width', given);
      if (!classes.length && now != null && parseFloat(now) === parseFloat(width)) return;
      var st = el.getAttribute('style');
      if (st && /(?:^|;)\s*stroke-width\s*:/i.test(st)) {
        st = st.replace(/(^|;)\s*stroke-width\s*:\s*[^;]+;?/i, '$1').replace(/^\s*;+|;+\s*$/g, '').trim();
        if (st) el.setAttribute('style', st); else el.removeAttribute('style');
      }
      if (classes.length && icon.isExisting) {
        // styled by a class of the loaded sprite, whose rules are not rewritten: only style="" is stronger
        el.setAttribute('style', ((el.getAttribute('style') || '') + ';stroke-width:' + width).replace(/^;/, ''));
        el.removeAttribute('stroke-width');
      } else {
        el.setAttribute('stroke-width', width);
      }
    });
    var ser = new XMLSerializer(), out = '';
    Array.prototype.forEach.call(root.childNodes, function (n) { out += n.nodeType === 1 ? ser.serializeToString(n) : (n.textContent || ''); });
    icon.svgContent = typeof SF.cleanSvgContent === 'function' ? SF.cleanSvgContent(out) : out;
    // a width given by the icon's own classes, or on its <svg>, follows too
    // (not in a loaded sprite: its first icon carries the whole sprite's <style>, which belongs to every icon)
    icon.styleContent = src.styleContent && !icon.isExisting ? String(src.styleContent).replace(/(stroke-width\s*:\s*)[^;}]+/gi, '$1' + width) : src.styleContent;
    if (src.rootLook && src.rootLook['stroke-width']) {
      icon.rootLook = {};
      Object.keys(src.rootLook).forEach(function (k) { icon.rootLook[k] = src.rootLook[k]; });
      icon.rootLook['stroke-width'] = width;
    }
    icon.strokeWidthSet = width;
    return true;
  };

  function isPreset(w) { return WIDTHS.indexOf(String(w)) !== -1; }
  /** A typed width as the tool keeps it: between 0.1 and 10, two decimals; "" when it is not a width. */
  function cleanWidth(v) {
    var n = parseFloat(v);
    if (!(n > 0)) return '';
    return String(Math.round(Math.min(10, Math.max(0.1, n)) * 100) / 100);
  }

  /** <option>s of a stroke width select; `current` is the chosen width ("" = original, "mixed" = no common one). */
  SF.strokeWidthOptions = function (current) {
    var custom = current !== '' && current !== 'mixed' && !isPreset(current);
    var html = current === 'mixed' ? '<option value="mixed" selected disabled>Mixed</option>' : '';
    html += '<option value=""' + (current === '' ? ' selected' : '') + '>Original</option>';
    WIDTHS.forEach(function (w) { html += '<option value="' + w + '"' + (current === w ? ' selected' : '') + '>' + w + ' px</option>'; });
    html += '<option value="custom"' + (custom ? ' selected' : '') + '>Custom…</option>';
    return html;
  };

  /** The control of one icon row: a select, plus a number box while the width is a custom one. */
  SF.strokeWidthControl = function (icon, index) {
    if (!SF.iconHasStroke(icon)) {
      return '<label class="icon-stroke is-off" title="This icon is made of filled shapes only: it has no line width">Stroke ' +
        '<select class="icon-stroke-select" disabled><option>No lines</option></select></label>';
    }
    var cur = icon.strokeWidthSet || '', custom = cur !== '' && !isPreset(cur);
    return '<label class="icon-stroke" title="Stroke width of this icon\'s lines">Stroke ' +
      '<select class="icon-stroke-select" data-index="' + index + '">' + SF.strokeWidthOptions(cur) + '</select>' +
      '<input type="number" class="icon-stroke-custom' + (custom ? '' : ' hidden') + '" data-index="' + index + '" min="0.1" max="10" step="0.05" value="' + (custom ? cur : '') + '" placeholder="px" aria-label="Custom stroke width in px">' +
      '</label>';
  };

  /** The bar above the list: shown while there is an icon it applies to; shows the common width (or "Mixed"). */
  SF.syncStrokeWidthBar = function () {
    var icons = state.icons.filter(SF.iconHasStroke);
    var $bar = $('#iconStrokeBar');
    if (!$bar.length) return;
    $bar.toggleClass('hidden', !icons.length);
    if (!icons.length) return;
    var first = icons[0].strokeWidthSet || '';
    var same = icons.every(function (i) { return (i.strokeWidthSet || '') === first; });
    var custom = same && first !== '' && !isPreset(first);
    $('#allStrokeWidth').html(SF.strokeWidthOptions(same ? first : 'mixed'));
    $('#allStrokeCustom').toggleClass('hidden', !custom).val(custom ? first : '');
    $('#iconStrokeBarCount').text(icons.length + ' icon' + (icons.length === 1 ? '' : 's') + ' with lines');
  };

  function afterChange(count, width) {
    SF.renderIconList();
    var what = width ? 'set to ' + width + ' px' : 'put back to the original';
    SF.showToast('Stroke width ' + what + ' for ' + count + ' icon' + (count === 1 ? '' : 's') +
      (state.generatedSVG ? '. Generate again to update the sprite.' : ''));
  }

  function setAll(width) {
    var n = 0;
    state.icons.forEach(function (icon) { if (SF.setIconStrokeWidth(icon, width)) n++; });
    afterChange(n, width);
  }
  function setOne(index, width) {
    var icon = state.icons[index];
    if (icon && SF.setIconStrokeWidth(icon, width)) afterChange(1, width);
  }

  // "Custom…" only opens the number box; the width is applied when a value is entered there.
  $(document).on('change', '#allStrokeWidth', function () {
    var v = String($(this).val() || '');
    if (v === 'mixed') return;
    if (v === 'custom') { $('#allStrokeCustom').removeClass('hidden').trigger('focus'); return; }
    setAll(v);
  });
  $(document).on('change', '#allStrokeCustom', function () {
    var w = cleanWidth(this.value);
    if (!w) { SF.showToast('Enter a stroke width between 0.1 and 10'); return; }
    setAll(w);
  });
  $(document).on('click mousedown', '.icon-stroke', function (e) { e.stopPropagation(); });
  $(document).on('change', '.icon-stroke-select', function (e) {
    e.stopPropagation();
    var v = String($(this).val() || '');
    if (v === 'custom') { $(this).siblings('.icon-stroke-custom').removeClass('hidden').trigger('focus'); return; }
    setOne(parseInt($(this).attr('data-index'), 10), v);
  });
  $(document).on('change', '.icon-stroke-custom', function (e) {
    e.stopPropagation();
    var w = cleanWidth(this.value);
    if (!w) { SF.showToast('Enter a stroke width between 0.1 and 10'); return; }
    setOne(parseInt($(this).attr('data-index'), 10), w);
  });
  $(document).on('keydown', '.icon-stroke-custom, #allStrokeCustom', function (e) { if (e.key === 'Enter') { e.preventDefault(); this.blur(); } });
})(window.SpriteForge);
