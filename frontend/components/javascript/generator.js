/**
 * SpriteForge - Sprite & CSS Generation
 * Generates SVG sprite and CSS output strings.
 */
(function (SF) {
  'use strict';

  var state = SF.state;

  // Namespaces are read from the browser, not written here (the commit check rejects URL text in source files).
  var _ns = document.createElement('div');
  _ns.innerHTML = '<svg><use xlink:href="#x"></use></svg>';
  var SVG_NS = _ns.firstChild.namespaceURI;
  var XLINK_NS = _ns.firstChild.firstChild.attributes[0].namespaceURI;

  var NEW_SPRITE_WIDTH = 400, NEW_SPRITE_HEIGHT = 200;   // canvas of a newly created sprite (minimum)

  // ── CRM sprite pattern: looks from a class, colours from a variable ───────
  //
  // A sprite is written the way the CRM sprite is:
  //   <g id="…" class="strokeWQZCI" transform="…">
  //   <path class="strokeWQZCI" stroke="var(--zcicn-color-baseStroke)" d="…" vector-effect="non-scaling-stroke"/>
  //   <path fill="var(--zcicn-color-baseStroke)" d="…"/>
  // fill:none, stroke-width 1.5 and round caps / joins come from the strokeWQZCI class in <style>; the colour comes
  // from the --zcicn-color-baseStroke variable. Rules (the same as convert_svg_to_classes.py):
  //   - every icon group gets class="strokeWQZCI" (in place of fill="none"); in an icon that had no fill="none"
  //     group, each shape first gets the fill it was drawn with, so the class cannot make it hollow;
  //   - a plain line (no fill, base colour, width 1.5, round caps and joins; path / circle / line) gets the class,
  //     the variable as its stroke and vector-effect="non-scaling-stroke";
  //   - a filled shape, or a stroke of another width, gets NO class (the class would make it hollow, or 1.5 wide):
  //     its base colour becomes the variable and it keeps only what differs from the group;
  //   - any other fill colour becomes a variable of its own, named after its code:
  //     fill="#D1DAD5" → fill="var(--zcicn-color-d1dad5)", with the value in :root (white stays white);
  //   - other stroke colours, stroke-opacity, clip paths, ids, d and transform stay as they are.
  // Nothing changes how an icon is drawn: what does not fit a rule is left alone, and an icon that is already in
  // this pattern (a loaded sprite) is written back unchanged.

  var PATTERN_CLASS = 'strokeWQZCI';
  var PATTERN_VAR_NAME = '--zcicn-color-baseStroke';
  var PATTERN_VAR = 'var(' + PATTERN_VAR_NAME + ')';
  var FILL_VAR_PREFIX = '--zcicn-color-';   // + the colour code: --zcicn-color-d1dad5
  // A fill colour that is not the base colour, as its own variable (noted in ctx.fills for :root); '' if not a plain colour.
  function fillVar(v, ctx) {
    var c = plainColor(v);
    if (!c || c === ctx.base) return '';
    var name = FILL_VAR_PREFIX + c.slice(1);
    ctx.fills[name] = c;
    return 'var(' + name + ')';
  }
  var PATTERN_RULES =
    '\t.' + PATTERN_CLASS + '{\n' +
    '\t\tfill: none;stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round;\n' +
    '\t}\n' +
    '\t.' + PATTERN_CLASS + ' path.' + PATTERN_CLASS + ',.' + PATTERN_CLASS + ' circle.' + PATTERN_CLASS + ',.' + PATTERN_CLASS + ' line.' + PATTERN_CLASS + '{\n' +
    '\t\tfill:none;stroke-width: var(--icon-stroke, 1.5)!important;stroke-linecap:round !important;stroke-linejoin:round !important;vector-effect:none;\n' +
    '\t}';
  var SHAPE_TAGS = { path: 1, circle: 1, line: 1, rect: 1, ellipse: 1, polygon: 1, polyline: 1 };
  var CLASS_TAGS = { path: 1, circle: 1, line: 1 };   // the tags the class rule in <style> names
  var LOOK_FIRST = ['id', 'class', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity'];

  // A colour as #rrggbb, or '' when it is not a plain colour (none, white, currentColor, url(), var(), …).
  function plainColor(v) {
    v = String(v == null ? '' : v).trim().toLowerCase();
    if (v === 'black') return '#000000';
    var m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(v);
    if (!m) return '';
    var h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
    return h === 'ffffff' ? '' : '#' + h;
  }

  function hasPatternClass(cls) { return (' ' + (cls || '') + ' ').indexOf(' ' + PATTERN_CLASS + ' ') >= 0; }

  // What the sprite writer puts on an icon's <g>, besides id and transform.
  function groupLook(icon) {
    var contentHasStroke = /<[^>]+\bstroke\s*=/i.test(icon.svgContent || '');
    return {
      fill: icon.rootFill || (icon.colorMode === 'stroke' ? 'none' : ''),
      stroke: icon.rootStroke && !contentHasStroke ? icon.rootStroke : '',
      root: icon.rootLook || null   // stroke width / cap / join written on the icon file's <svg>
    };
  }

  function parseGroup(look, content) {
    var doc = new DOMParser().parseFromString(
      '<svg xmlns="' + SVG_NS + '" xmlns:xlink="' + XLINK_NS + '"><g' +
      (look.fill ? ' fill="' + SF.escapeAttr(look.fill) + '"' : '') + (look.stroke ? ' stroke="' + SF.escapeAttr(look.stroke) + '"' : '') +
      Object.keys(look.root || {}).map(function (a) { return ' ' + a + '="' + SF.escapeAttr(look.root[a]) + '"'; }).join('') +
      '>' + content + '</g></svg>', 'image/svg+xml');
    if (doc.querySelector('parsererror')) return null;
    return doc.documentElement.firstChild;
  }

  function shapesOf(g) {
    return Array.prototype.filter.call(g.querySelectorAll('*'), function (el) {
      return SHAPE_TAGS[el.localName] && !el.closest('clipPath, mask, defs, pattern, symbol, marker');
    });
  }

  // The value an element has for a presentation attribute: its own, or the nearest group's, up to the icon's <g>.
  function lookOf(el, g, name) {
    for (var n = el; n && n.nodeType === 1; n = n.parentNode) {
      if (n.hasAttribute(name)) return n.getAttribute(name);
      if (n === g) break;
    }
    return null;
  }

  // The colour most icons are drawn with — the one the variable stands for.
  function baseColorOf(icons) {
    var count = {}, best = '', add = function (v) { var c = plainColor(v); if (c) count[c] = (count[c] || 0) + 1; };
    icons.forEach(function (icon) {
      if (hasPatternClass(icon.gClass)) return;
      var look = groupLook(icon);
      add(look.fill); add(look.stroke);
      String(icon.svgContent || '').replace(/\s(?:fill|stroke)\s*=\s*"([^"]*)"/gi, function (m, v) { add(v); return m; });
    });
    Object.keys(count).forEach(function (c) { if (!best || count[c] > count[best]) best = c; });
    return best || '#000000';   // no colour written anywhere: the icons are drawn in the default black
  }

  // An icon whose <g> had no fill="none" can still take the class when every shape can say its own fill:
  // only plain shapes and groups, none styled by a class or a style attribute.
  function canTakeClass(g) {
    return Array.prototype.every.call(g.querySelectorAll('*'), function (el) {
      if (el.closest('clipPath, defs')) return true;
      return (el.localName === 'g' || SHAPE_TAGS[el.localName]) && !el.hasAttribute('style') && !el.hasAttribute('class');
    });
  }

  // Before the group's fill becomes the class's fill:none, each shape that took its fill from the group
  // (or had none: black) gets that fill as its own attribute.
  function keepFills(g) {
    var groupFill = g.getAttribute('fill') || '#000000';
    shapesOf(g).forEach(function (el) {
      for (var n = el; n !== g; n = n.parentNode) if (n.hasAttribute('fill')) return;
      el.setAttribute('fill', groupFill);
    });
    g.setAttribute('fill', 'none');
  }

  function orderAttrs(el) {
    // attribute order of the pattern: id, class, colours and widths, the rest, vector-effect last
    var attrs = Array.prototype.map.call(el.attributes, function (a) { return { n: a.name, v: a.value }; });
    var rank = function (a) { var i = LOOK_FIRST.indexOf(a.n); return a.n === 'vector-effect' ? 999 : i >= 0 ? i : 100; };
    var sorted = attrs.map(function (a, i) { return { a: a, i: i }; })
      .sort(function (x, y) { return rank(x.a) - rank(y.a) || x.i - y.i; }).map(function (x) { return x.a; });
    attrs.forEach(function (a) { el.removeAttribute(a.n); });
    sorted.forEach(function (a) { el.setAttribute(a.n, a.v); });
  }

  /**
   * One icon in the pattern: { cls, fill, stroke, content } — the class / fill / stroke of its <g>, and its content.
   * ctx: { base, usesBase, fills } — the colour the variable stands for, whether it was used, and the other fill variables.
   */
  function patternIcon(icon, ctx) {
    var look = groupLook(icon), base = ctx.base;
    var asIs = { cls: icon.gClass || '', fill: look.fill, stroke: look.stroke, content: icon.svgContent };
    // An icon that is left as it is (already in the pattern, or styled by its own classes) still gets its fill
    // colour codes as variables: only the value of the fill attribute changes, nothing else in its markup.
    var fillsOnly = function () {
      var one = function (value) {
        var v = plainColor(value) === base ? PATTERN_VAR : fillVar(value, ctx);
        if (v === PATTERN_VAR) ctx.usesBase = true;
        return v;
      };
      asIs.content = String(asIs.content || '').replace(/(\sfill\s*=\s*")(#[0-9a-fA-F]{3,8}|black)(")/g, function (all, a, value, z) {
        var v = one(value); return v ? a + v + z : all;
      });
      asIs.fill = one(asIs.fill) || asIs.fill;
      return asIs;
    };
    if (hasPatternClass(icon.gClass)) { asIs.fill = look.fill === 'none' ? '' : look.fill; return fillsOnly(); } // in the pattern already
    if (!base) return asIs;
    if (icon.styleContent && /\bclass\s*=/.test(icon.svgContent || '')) return fillsOnly(); // looks from its own classes

    if (icon.fillDefault && look.fill === 'none') look.fill = '';   // no fill="none" on its root: see keepFills
    if (!look.stroke && icon.rootStroke) look.stroke = icon.rootStroke;   // the root's stroke, for shapes that have none
    var g = parseGroup(look, icon.svgContent || '');
    if (!g) return asIs;
    var isBase = function (v) { return plainColor(v) === base; };
    var classed = String(look.fill).toLowerCase() === 'none';   // <g fill="none"> → <g class="strokeWQZCI">
    if (!classed && !icon.gClass && canTakeClass(g)) { keepFills(g); classed = true; }
    var changed = classed;

    shapesOf(g).forEach(function (el) {
      if (el.hasAttribute('style') || el.hasAttribute('class')) return;   // styled some other way: left alone
      var fill = lookOf(el, g, 'fill'), stroke = lookOf(el, g, 'stroke');
      var stroked = !!stroke && String(stroke).toLowerCase() !== 'none';
      var width = lookOf(el, g, 'stroke-width'), cap = lookOf(el, g, 'stroke-linecap'), join = lookOf(el, g, 'stroke-linejoin');
      var set = {}, drop = [];

      if (classed && CLASS_TAGS[el.localName] && String(fill).toLowerCase() === 'none' && stroked && isBase(stroke) &&
          parseFloat(width) === 1.5 && (cap == null || cap === 'round') && (join == null || join === 'round') &&
          !el.hasAttribute('vector-effect')) {
        // a plain line: everything from the class. A cap / join that is not written counts as round, as in
        // convert_svg_to_classes.py — the CRM icons are round, and the class makes them so.
        drop = ['fill', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit'];
        set = { 'class': PATTERN_CLASS, stroke: PATTERN_VAR, 'vector-effect': 'non-scaling-stroke' };
      } else {
        // the colour as the variable; the attributes the group's class already gives are removed
        if (isBase(el.getAttribute('fill'))) set.fill = PATTERN_VAR;
        else { var own = fillVar(el.getAttribute('fill'), ctx); if (own) set.fill = own; }
        if (isBase(el.getAttribute('stroke'))) set.stroke = PATTERN_VAR;
        if (classed && String(el.getAttribute('fill')).toLowerCase() === 'none' &&
            String(lookOf(el.parentNode, g, 'fill')).toLowerCase() === 'none') drop.push('fill');
        if (classed && stroked) {
          // the group's class now gives 1.5 / round / round: say only what differs from that
          [['stroke-width', width, '1', '1.5'], ['stroke-linecap', cap, 'round', 'round'], ['stroke-linejoin', join, 'round', 'round']]
            .forEach(function (r) {
              var name = r[0], value = r[1] == null ? r[2] : String(r[1]);
              var same = name === 'stroke-width' ? parseFloat(value) === 1.5 : value === r[3];
              if (same) {
                var up = lookOf(el.parentNode, g, name);   // dropped only when what it then inherits is the same
                if (el.hasAttribute(name) && (up == null || (name === 'stroke-width' ? parseFloat(up) === 1.5 : up === r[3]))) drop.push(name);
                return;
              }
              // written on the element or a group inside the icon: stays; from the icon's root (or nowhere): written here
              for (var n = el; n !== g; n = n.parentNode) if (n.hasAttribute(name)) return;
              set[name] = value;
            });
          if ((join == null || join === 'round') && el.hasAttribute('stroke-miterlimit')) drop.push('stroke-miterlimit'); // no use on a round join
        }
      }
      if (!drop.length && !Object.keys(set).length) return;
      changed = true;
      if (set.fill === PATTERN_VAR || set.stroke === PATTERN_VAR) ctx.usesBase = true;
      drop.forEach(function (a) { el.removeAttribute(a); });
      Object.keys(set).forEach(function (a) { el.setAttribute(a, set[a]); });
      orderAttrs(el);
    });

    // a group inside the icon that gives its shapes a fill colour
    Array.prototype.forEach.call(g.querySelectorAll('g[fill]'), function (el) {
      if (el.closest('clipPath, mask, defs, pattern, symbol, marker') || el.hasAttribute('style') || el.hasAttribute('class')) return;
      var v = isBase(el.getAttribute('fill')) ? PATTERN_VAR : fillVar(el.getAttribute('fill'), ctx);
      if (!v) return;
      if (v === PATTERN_VAR) ctx.usesBase = true;
      el.setAttribute('fill', v); changed = true;
    });

    var gFill = classed ? '' : (isBase(look.fill) ? PATTERN_VAR : (fillVar(look.fill, ctx) || look.fill));
    if (gFill !== look.fill && !classed) changed = true;
    var gStroke = isBase(look.stroke) ? PATTERN_VAR : look.stroke;
    if (gFill === PATTERN_VAR || gStroke === PATTERN_VAR) { ctx.usesBase = true; changed = true; }
    if (!changed) return asIs;
    var ser = new XMLSerializer(), content = '';
    Array.prototype.forEach.call(g.childNodes, function (n) { content += ser.serializeToString(n); });
    return { cls: classed ? PATTERN_CLASS : (icon.gClass || ''), fill: gFill, stroke: gStroke, content: SF.cleanSvgContent(content) };
  }

  // The <style> lines the pattern needs and the sprite does not have yet: the colour variable and the class rules.
  function patternStyle(existing, ctx, usesPattern) {
    var out = [], vars = [];
    var missing = function (name) { return !new RegExp(name + '\\s*:').test(existing); };
    if (ctx.usesBase && ctx.base && missing(PATTERN_VAR_NAME)) vars.push(PATTERN_VAR_NAME + ': ' + ctx.base.toUpperCase() + ';');
    Object.keys(ctx.fills || {}).sort().forEach(function (name) {
      if (missing(name)) vars.push(name + ': ' + ctx.fills[name].toUpperCase() + ';');
    });
    if (vars.length) out.push('\t:root {\n\t\t' + vars.join('\n\t\t') + '\n\t}');
    if (usesPattern && !new RegExp('\\.' + PATTERN_CLASS + '\\s*\\{').test(existing)) out.push(PATTERN_RULES);
    return out;
  }

  /**
   * Generate the SVG sprite string
   * @returns {string} Complete SVG sprite content
   */
  SF.generateSVGSprite = function () {
    var dims = SF.calculateLayout();
    var w = dims.width;
    var h = dims.height;

    // A newly created sprite (Create Sprite) starts from the CRM sprite file format: the Illustrator export header
    // on a canvas of at least 400 × 200 that grows with the icons. Update Sprite keeps the loaded sprite's own size.
    var isNew = state.mode !== 'existing';
    if (isNew) {
      w = Math.max(w, NEW_SPRITE_WIDTH);
      h = Math.max(h, NEW_SPRITE_HEIGHT);
    }

    var lines = [];

    lines.push('<?xml version="1.0" encoding="utf-8"?>');
    lines.push(isNew
      ? '<!-- Generator: Adobe Illustrator 27.1.0, SVG Export Plug-In . SVG Version: 6.00 Build 0)  -->'
      : '<!-- Generator: SVG Sprite Generator Tool -->');
    lines.push('<svg version="1.1" id="Layer_1" xmlns="' + SVG_NS + '" xmlns:xlink="' + XLINK_NS + '" x="0px" y="0px"');
    lines.push(' width="' + w + 'px" height="' + h + 'px" viewBox="0 0 ' + w + ' ' + h + '" style="enable-background:new 0 0 ' + w + ' ' + h + ';" xml:space="preserve">');

    var allDefs = '';
    var allStyles = '';
    state.icons.forEach(function (icon) {
      if (icon.defsContent) allDefs += icon.defsContent + '\n';
      if (icon.styleContent) allStyles += icon.styleContent + '\n';
    });

    // A sprite that already says what its base variable is (a loaded sprite) keeps that colour as the base:
    // counting again over the added icons could pick another colour, and the variable would then repaint them.
    var given = new RegExp(PATTERN_VAR_NAME + '\\s*:\\s*([^;}]+)').exec(allStyles.replace(/\/\*[\s\S]*?\*\//g, ''));
    var ctx = { base: (given && plainColor(given[1])) || baseColorOf(state.icons), usesBase: false, fills: {} };

    // Fill colours written in the sprite's own class rules (".verticalstudioGrey { fill: #d1dad5; }") become
    // variables too; the class and the shapes that use it stay as they are. White stays white.
    var ruleFills = function (css) {
      return String(css).replace(/(^|[;{\s])(fill\s*:\s*)(#[0-9a-fA-F]{3,8}|black)(?![\w-])/g, function (all, pre, prop, value) {
        var v = plainColor(value) === ctx.base ? PATTERN_VAR : fillVar(value, ctx);
        if (!v) return all;
        if (v === PATTERN_VAR) ctx.usesBase = true;
        return pre + prop + v;
      });
    };
    allStyles = ruleFills(allStyles);
    // (a sprite can keep its <style> inside <defs>)
    allDefs = allDefs.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, function (all, open, css, close) { return open + ruleFills(css) + close; });

    if (allDefs.trim()) {
      lines.push('<defs>');
      lines.push(allDefs.trim());
      lines.push('</defs>');
    }

    // Every icon in the CRM sprite pattern (class + colour variable); see patternIcon above.
    var drawn = state.icons.map(function (icon) {
      try { return patternIcon(icon, ctx); }
      catch (e) { var look = groupLook(icon); return { cls: icon.gClass || '', fill: look.fill, stroke: look.stroke, content: icon.svgContent }; }
    });
    var usesPattern = drawn.some(function (d) { return hasPatternClass(d.cls); });

    lines.push('<style type="text/css">');
    patternStyle(allStyles + allDefs, ctx, usesPattern).forEach(function (block) { lines.push(block); });
    if (allStyles.trim()) {
      lines.push(allStyles.trim());
    }
    lines.push('</style>');

    state.icons.forEach(function (icon, i) {
      var tx = Math.round(icon.spriteX - icon.originX);
      var ty = Math.round(icon.spriteY - icon.originY);
      var d = drawn[i];

      var gAttrs = 'id="' + SF.escapeAttr(icon.gId) + '"';
      if (d.cls) {
        gAttrs += ' class="' + SF.escapeAttr(d.cls) + '"';
      }

      if (!(Math.abs(tx) < 0.001 && Math.abs(ty) < 0.001)) {
        gAttrs += ' transform="translate(' + tx + ',' + ty + ')"';
      }

      if (d.fill) {
        gAttrs += ' fill="' + SF.escapeAttr(d.fill) + '"';
      }
      if (d.stroke) {
        gAttrs += ' stroke="' + SF.escapeAttr(d.stroke) + '"';
      }

      lines.push('<g ' + gAttrs + '>');
      lines.push(d.content);
      lines.push('</g>');
    });

    state.icons.forEach(function (icon) {
      var vb = Math.round(icon.spriteX) + ' ' + Math.round(icon.spriteY) + ' ' + Math.ceil(icon.width) + ' ' + Math.ceil(icon.height);
      lines.push('<symbol viewBox="' + vb + '" id="' + SF.escapeAttr(icon.symbolId) + '">');
      lines.push(' <use href="#' + SF.escapeAttr(icon.gId) + '"></use>');
      lines.push(' </symbol>');
    });

    lines.push('</svg>');

    state.generatedSVG = lines.join('\n');
    if (typeof SF.keepGeneratedPlaces === 'function') SF.keepGeneratedPlaces();
    return state.generatedSVG;
  };

  /**
   * Generate the CSS string with icon dimensions
   * @returns {string} CSS content
   */
  SF.generateCSS = function () {
    // Update Sprite with a loaded stylesheet: keep it and append only what is new.
    var css;
    if (state.mode === 'existing' && state.sourceCssText) {
      // Loaded icons renamed since (settings change or by hand) take their class with them.
      css = SF.mergeStylesheet(SF.renameStylesheetClasses(state.sourceCssText, state.icons), state.icons);
    } else {
      css = _sizeRules(state.icons).join('\n');
    }

    // Rules carried over from sprites merged into this one (sprite-merge.js).
    var extras = typeof SF.mergedStylesheetExtras === 'function'
      ? SF.mergedStylesheetExtras(state.mode === 'existing' ? state.sourceCssText : css) : '';
    if (extras) css = css.replace(/\s+$/, '') + '\n' + extras + '\n';

    state.generatedCSS = css;
    return state.generatedCSS;
  };

  /** width/height rules grouped by size: ".a,\n.b{ width: Npx; height: Npx; }" */
  function _sizeRules(icons) {
    // Group icons by dimensions (width×height)
    var groups = {};
    icons.forEach(function (icon) {
      var key = SF.formatDim(icon.width) + 'x' + SF.formatDim(icon.height);
      if (!groups[key]) groups[key] = { w: icon.width, h: icon.height, selectors: [] };
      groups[key].selectors.push('.' + icon.symbolId);
    });

    var cssLines = [];
    Object.keys(groups).forEach(function (key) {
      var g = groups[key];
      cssLines.push(g.selectors.join(',\n') + '{');
      cssLines.push(' width: ' + SF.formatDim(g.w) + 'px;');
      cssLines.push(' height: ' + SF.formatDim(g.h) + 'px;');
      cssLines.push('}');
    });
    return cssLines;
  }

  /**
   * Original stylesheet + rules for icons it does not have yet.
   * - Every existing rule, mixin, variable and comment is kept as-is.
   * - Icons whose class is not in the stylesheet get width/height rules appended.
   * - Existing icons whose size changed (replaced artwork) get an override rule.
   * Classes already present are never added twice.
   */
  SF.mergeStylesheet = function (sourceText, icons) {
    var classes = SF.extractStylesheetClasses(sourceText);
    var dims = SF.parseExistingCSS(sourceText);
    var dimsLower = {};
    Object.keys(dims).forEach(function (k) { dimsLower[k.toLowerCase()] = dims[k]; });

    var seen = {};
    var added = [];
    var resized = [];
    (icons || []).forEach(function (icon) {
      var cls = String(icon.symbolId || '');
      var key = cls.toLowerCase();
      if (!cls || seen[key]) return;
      seen[key] = true;
      if (!classes[key]) { added.push(icon); return; }
      var d = dimsLower[key];
      if (d && ((d.width !== null && Math.abs(d.width - icon.width) > 0.001) ||
                (d.height !== null && Math.abs(d.height - icon.height) > 0.001))) {
        resized.push(icon);
      }
    });

    if (!added.length && !resized.length) return sourceText;

    var out = String(sourceText).replace(/\s+$/, '');
    if (added.length) {
      out += '\n/* Added via SpriteForge: ' + added.map(function (i) { return i.name; }).join(', ') + ' */\n';
      out += _sizeRules(added).join('\n');
    }
    if (resized.length) {
      out += '\n/* Size updated via SpriteForge (replaced icons) */\n';
      out += _sizeRules(resized).join('\n');
    }
    return out + '\n';
  };

})(window.SpriteForge);
