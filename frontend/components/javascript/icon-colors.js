/**
 * SpriteForge - colored icons and the CRM icon theme colours
 *
 * - The CRM icon colours (--zcicn-black, --zcicn-green … from the default theme CSS) are set on :root of every
 *   page of the tool, so an icon that reads them is painted as in CRM. Admins can change, add and remove them
 *   (Library → Categories… → Icon colours); their changes come with GET api/icon-categories.
 * - A colored icon is an icon in a category with "Colored" on. It is drawn with up to four colour slots
 *   (var(--zcicn-primary) / secondary / tertiary / quartenary) and used in CRM with the class zcicn-<name>-colored,
 *   which gives each slot its colour. The colours of each colored icon are kept in the tool (api/icon-categories).
 * - Its colours are the variables its own rules in the repository's stylesheet (svg-path.less) set:
 *   ".zcicn-<name>" and ".zcicn-<name>-colored", whatever variables they are (--zcicn-primary, --zcicn-color-white,
 *   --zcicn-color-main …). They are applied exactly as written; the tool has no way to change them.
 *   An icon is colored only while it is in a Colored category: outside it, it is an ordinary icon.
 *   A colored icon is always shown in its own colours; the colour swatches of the preview do not apply to it.
 */
(function (SF) {
  'use strict';

  var SLOTS = ['primary', 'secondary', 'tertiary', 'quartenary'];
  var PREFIX = '--zcicn-';

  // Icon colours of the CRM default theme (default_theme_color.css, "Icon Colors").
  var BUILT_IN = {
    black: '#313949', white: '#ffffff', grey: '#616E88', blue: '#338CF0', green: '#12AA67', sandal: '#EDA114', red: '#FF5D5A',
    purple: '#C35BF4', violet: '#8C71FB', cyan: '#24CBB7', lightgreen: '#AECC48', yellow: '#E8D216', brown: '#B38B59',
    darkred: '#E3204F', marineblue: '#226DB4',
    pink: '#F0509B',   // not in the theme CSS the list was taken from (only pinkSec is): an admin can correct it
    whiteSec: '#F4F7FB', greySec: '#CCD2DB', blueSec: '#AAD7FF', greenSec: '#ACF0D2', sandalSec: '#FFD592', redSec: '#FFB2B7',
    purpleSec: '#F5C6FA', violetSec: '#D2C7FF', cyanSec: '#A5EAE0', lightgreenSec: '#D9F291', yellowSec: '#FDEC91',
    brownSec: '#E0C6A6', pinkSec: '#FFB2E1', cadetgreySec: '#979FAF',
    'white-bg': '#ffffff', 'grey-bg': '#EFF0F6', 'linkblue-bg': '#EDF6FF', 'green-bg': '#E5FAF1', 'orange-bg': '#FFF2DF',
    'negativered-bg': '#FFE8E9', 'purple-bg': '#FBEBFC', 'bluepurple-bg': '#F2EFFF', 'greenishcyan-bg': '#E6FAF6',
    'greenishyellow-bg': '#F4FAE6', 'orangeyellow-bg': '#FFF9DB', 'darksand-bg': '#F6F2EC', 'pink-bg': '#FFF0F9', 'red-bg': '#EF4C4C'
  };

  var overrides = {};   // admin changes: name → '#hex', or '' for a removed built-in colour
  var iconColors = {};  // icon name → { primary: 'pink' | '#hex', … }   set in the tool

  function nameOf(icon) { return String((icon && (icon.name || icon.symbolId)) || icon || '').toLowerCase().replace(/^zcicn-/, '').replace(/__s$/, ''); }
  function hex6(v) {
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(v || '').trim());
    if (!m) return '';
    return '#' + (m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1]).toLowerCase();
  }

  /** The theme colours in use: built-in list with the admin's changes. { name: '#hex' } */
  function theme() {
    var out = {};
    Object.keys(BUILT_IN).forEach(function (n) { out[n] = BUILT_IN[n]; });
    Object.keys(overrides).forEach(function (n) { if (overrides[n]) out[n] = overrides[n]; else delete out[n]; });
    return out;
  }

  // The variables on :root of the page (one <style>, rewritten when the list changes).
  function applyToPage() {
    var t = theme(), el = document.getElementById('sfIconThemeColors');
    if (!el) { el = document.createElement('style'); el.id = 'sfIconThemeColors'; document.head.appendChild(el); }
    el.textContent = ':root{' + Object.keys(t).map(function (n) { return PREFIX + n + ':' + t[n]; }).join(';') + '}';
  }

  /** A slot value ('pink' or '#12aa67') as a colour code; '' when the name is not a theme colour. */
  function resolve(value) {
    var v = String(value || '').trim();
    return hex6(v) || theme()[v] || (v === 'transparent' ? v : '');
  }

  /** The theme colour nearest to a colour code: { name, hex, distance } (distance 0 = the same colour). */
  function nearest(code) {
    var c = hex6(code), t = theme(), best = null;
    if (!c) return null;
    var rgb = function (h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; };
    var a = rgb(c);
    Object.keys(t).forEach(function (n) {
      var h = hex6(t[n]); if (!h) return;
      var b = rgb(h), d = Math.sqrt(Math.pow(a[0] - b[0], 2) + Math.pow(a[1] - b[1], 2) + Math.pow(a[2] - b[2], 2));
      if (!best || d < best.distance) best = { name: n, hex: h, distance: d };
    });
    return best;
  }

  /** The colour slots an icon is drawn with, in slot order: ['primary', 'secondary'] */
  function slotsOf(svg) {
    var text = String((svg && svg.svgContent) || svg || '');
    return SLOTS.filter(function (s) { return new RegExp('var\\(\\s*' + PREFIX + s + '\\b').test(text); });
  }

  // Only a category decides: an icon outside every Colored category is an ordinary icon.
  function isColored(icon) {
    var cats = SF.iconCategories ? SF.iconCategories.of(icon) : [];
    return cats.some(function (c) { return c.colored; });
  }

  // From the stylesheet: the variables each icon class sets, and the :root variables.
  var sheetRules = {};  // class without "zcicn-" (lower case) → { decls: [[name, value]], body: 'raw rule text' }
  var sheetRoot = [];   // [[name, value]] of the stylesheet's :root
  var DECL = /(--[\w-]+)\s*:\s*([^;{}]+)/g;

  /**
   * Reads a stylesheet (svg-path.less): for every plain ".zcicn-<class>" selector, the variables its rule sets.
   * Returns how many classes it found variables for.
   */
  function readStylesheet(css) {
    var text = String(css || '').replace(/\/\*[\s\S]*?\*\//g, ''), re = /([^{}]+)\{([^{}]*)\}/g, m, found = 0;
    while ((m = re.exec(text)) !== null) {
      var decls = [], d;
      DECL.lastIndex = 0;
      while ((d = DECL.exec(m[2])) !== null) decls.push([d[1], d[2].trim()]);
      if (!decls.length) continue;
      if (/^\s*:root\s*$/.test(m[1])) { sheetRoot = sheetRoot.concat(decls); continue; }
      m[1].split(',').forEach(function (sel) {
        var c = /^\s*\.zcicn-([\w-]+)\s*$/.exec(sel);   // a plain class only: hover, theme and combined selectors are left out
        if (!c) return;
        var key = c[1].toLowerCase(), had = sheetRules[key];
        if (!had) found++;
        sheetRules[key] = { decls: (had ? had.decls : []).concat(decls), body: (had ? had.body + '\n' : '') + decls.map(function (x) { return '\t' + x[0] + ': ' + x[1] + ';'; }).join('\n') };
      });
    }
    return found;
  }

  // The rules of one icon: its own class, then its "-colored" class (which wins).
  function rulesOf(icon) {
    var n = nameOf(icon), out = [];
    if (sheetRules[n]) out.push({ cls: 'zcicn-' + n, rule: sheetRules[n] });
    if (sheetRules[n + '-colored']) out.push({ cls: 'zcicn-' + n + '-colored', rule: sheetRules[n + '-colored'] });
    return out;
  }
  /** The variables an icon's rules set, in order: [[name, value]] */
  function declsOf(icon) {
    var out = [];
    rulesOf(icon).forEach(function (r) { out = out.concat(r.rule.decls); });
    return out;
  }
  // Colours noted at upload, for an icon that has no rule in the stylesheet yet: { primary: 'green' | '#hex' }
  function colorsOf(icon) { return iconColors[nameOf(icon)] || {}; }

  function onRoot(svg, style) {
    if (!style) return String(svg || '');
    return String(svg || '').replace(/<svg\b[^>]*>/i, function (tag) {
      if (/\sstyle\s*=\s*"/i.test(tag)) return tag.replace(/(\sstyle\s*=\s*")([^"]*)"/i, function (m, a, v) { return a + v.replace(/;?\s*$/, ';') + style + '"'; });
      return tag.replace(/<svg\b/i, '<svg style="' + style + '"');
    });
  }
  var safe = function (v) { return String(v).replace(/["<>]/g, ''); };

  /**
   * A colored icon's SVG painted as CRM paints it: the theme colours, the stylesheet's :root variables (those the
   * drawing does not define itself) and the variables of the icon's own rules are set on the root element, so they
   * also work in an <img>, where the page's variables do not reach. Without a rule, the colours noted at upload.
   */
  function paintIcon(icon, svg) {
    var text = String(svg == null ? (icon && icon.svgContent) || '' : svg);
    if (!isColored(icon)) return text;
    var t = theme(), set = Object.keys(t).map(function (n) { return PREFIX + n + ':' + t[n]; });
    sheetRoot.forEach(function (d) { if (!new RegExp(d[0] + '\\s*:').test(text)) set.push(d[0] + ':' + safe(d[1])); });
    var decls = declsOf(icon);
    if (decls.length) decls.forEach(function (d) { set.push(d[0] + ':' + safe(d[1])); });
    else { var c = colorsOf(icon); SLOTS.forEach(function (s) { var v = resolve(c[s]); if (v) set.push(PREFIX + s + ':' + v); }); }
    return onRoot(text, set.join(';'));
  }

  /**
   * An icon's SVG with its slot variables set on the root element, so it is painted in its own colours anywhere
   * (also in an <img>, where the page's variables do not reach). colors: { primary: 'pink' | '#hex', … }
   * A slot with no colour is left to the SVG's own fallback (black).
   */
  function paint(svg, colors) {
    var set = [];
    SLOTS.forEach(function (s) { var c = resolve((colors || {})[s]); if (c) set.push(PREFIX + s + ':' + c); });
    // the theme colours too: an icon can read var(--zcicn-green) directly
    var t = theme();
    Object.keys(t).forEach(function (n) { if (String(svg).indexOf(PREFIX + n) !== -1) set.push(PREFIX + n + ':' + t[n]); });
    if (!set.length) return String(svg || '');
    var style = set.join(';');
    return String(svg || '').replace(/<svg\b[^>]*>/i, function (tag) {
      if (/\sstyle\s*=\s*"/i.test(tag)) return tag.replace(/(\sstyle\s*=\s*")([^"]*)"/i, function (m, a, v) { return a + v.replace(/;?\s*$/, ';') + style + '"'; });
      return tag.replace(/<svg\b/i, '<svg style="' + style + '"');
    });
  }

  /**
   * The class a colored icon is used with besides "zcicn-<name>": its "-colored" class. '' when the icon's own class
   * already carries the colours (a rule under ".zcicn-<name>", or a name that itself ends in "-colored").
   */
  function className(icon) {
    var n = nameOf(icon);
    if (sheetRules[n + '-colored']) return 'zcicn-' + n + '-colored';
    if (sheetRules[n] || /-colored$/.test(n)) return '';
    return 'zcicn-' + n + '-colored';
  }
  /** The icon's rules as CSS text: from the stylesheet as written, or (no rule yet) made from the upload colours. */
  function rule(icon) {
    var rules = rulesOf(icon);
    if (rules.length) return rules.map(function (r) { return '.' + r.cls + ' {\n' + r.rule.body + '\n}'; }).join('\n');
    var colors = colorsOf(icon), t = theme();
    var lines = SLOTS.filter(function (s) { return colors[s]; }).map(function (s) {
      var v = colors[s];
      return '\t' + PREFIX + s + ': ' + (t[v] ? 'var(' + PREFIX + v + ')' : v) + ';';
    });
    return lines.length ? '.zcicn-' + nameOf(icon) + '-colored {\n' + lines.join('\n') + '\n}' : '';
  }

  /**
   * A drawing with colour codes → the same drawing with colour slots.
   * Each different fill / stroke colour (white, none and var() left alone) becomes the next slot, in the order
   * the colours appear; at most four. Returns { svg, colors: { slot: themeName | '#hex' }, found: [{ code, slot, match }] }
   * or null when the drawing has no colour or more than four.
   */
  function toSlots(svg, tolerance) {
    var text = String(svg || ''), order = [], seen = {};
    var re = /(\s(?:fill|stroke)\s*=\s*")(#[0-9a-fA-F]{3,6}|black)(")|((?:^|[;{\s"])(?:fill|stroke)\s*:\s*)(#[0-9a-fA-F]{3,6}|black)(?![\w-])/g, m;
    var codeOf = function (v) { var c = String(v).toLowerCase() === 'black' ? '#000000' : hex6(v); return c === '#ffffff' ? '' : c; };
    while ((m = re.exec(text)) !== null) {
      var c = codeOf(m[2] || m[5]);
      if (c && !seen[c]) { seen[c] = true; order.push(c); }
    }
    if (!order.length || order.length > SLOTS.length) return null;
    var slotOf = {}, colors = {}, found = [];
    order.forEach(function (c, i) {
      var near = nearest(c), match = near && near.distance <= (tolerance == null ? 12 : tolerance) ? near : null;
      slotOf[c] = SLOTS[i];
      colors[SLOTS[i]] = match ? match.name : c;
      found.push({ code: c, slot: SLOTS[i], match: match ? match.name : '', nearest: near ? near.name : '' });
    });
    var out = text.replace(re, function (all, a1, v1, z1, a2, v2) {
      var c = codeOf(v1 || v2);
      if (!c) return all;
      var ref = 'var(' + PREFIX + slotOf[c] + ')';
      return v1 ? a1 + ref + z1 : a2 + ref;
    });
    return { svg: out, colors: colors, found: found };
  }

  SF.iconColors = {
    SLOTS: SLOTS, BUILT_IN: BUILT_IN,
    theme: theme, overrides: function () { return overrides; }, resolve: resolve, nearest: nearest, hex6: hex6,
    slotsOf: slotsOf, isColored: isColored, readStylesheet: readStylesheet, declsOf: declsOf,
    fromStylesheet: function (icon) { return rulesOf(icon).length > 0; }, colorsOf: colorsOf, paint: paint, className: className, rule: rule, toSlots: toSlots,
    paintIcon: paintIcon,
    // From GET / change of api/icon-categories (library-icon-categories.js).
    apply: function (r) {
      iconColors = (r && r.iconColors) || {};
      overrides = (r && r.themeColors) || {};
      applyToPage();
    }
  };

  applyToPage();
})(window.SpriteForge);
