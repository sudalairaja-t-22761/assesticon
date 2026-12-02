"use strict";
/**
 * Strokes for a web font.
 *
 * A font glyph is filled outlines only: it has no stroke. An icon drawn with strokes (stroke="currentColor"
 * stroke-width="1.5", the CRM Library style) therefore has to be redrawn as the OUTLINE of its strokes, with the
 * stroke width decided at that moment. outline(svg, width) does that:
 *
 *   - every drawn shape is read as polygons (curves sampled finely), with its transforms applied;
 *   - a stroked shape gives the outline of its stroke (joins and caps as the SVG asks: round, miter, bevel / butt,
 *     round, square), `width` replacing the drawn stroke-width when it is given;
 *   - a filled shape gives its fill, by its own fill rule;
 *   - every contour is turned the same way round (holes the other way), so the font's non-zero filling shows the
 *     parts joined, never cancelling each other.
 *
 * Looks given by a <style> block with classes (Illustrator exports) are read too.
 *
 * An icon with no stroke and no style block is returned as null: the caller keeps its own, curve-preserving path for it.
 * withStrokeWidth(svg, width) only rewrites the stroke-width values of a drawing (for the SVG sprite).
 */
const cheerio = require("cheerio");
const { NS } = require("parse5").html;
let SVGPathData = null;
try { SVGPathData = require("svg-pathdata").SVGPathData; } catch (_) { console.warn("[webfont] svg-pathdata missing: strokes are not outlined"); }
const T = SVGPathData || {};

const SHAPES = "path, rect, circle, ellipse, line, polyline, polygon";
const INHERITED = ["fill", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "display", "visibility"];
const num = (v, d) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const noXml = (s) => String(s || "").replace(/^<\?xml[^?]*\?>\s*/i, "");

// ── presentation: the value an element really has (its style, its attribute, or what it inherits) ──
function ownProp(el, name) {
    const a = el.attribs || {};
    const st = new RegExp("(?:^|;)\\s*" + name + "\\s*:\\s*([^;]+)", "i").exec(a.style || "");
    const v = st ? st[1] : a[name];
    return v != null && String(v).trim() !== "" ? String(v).trim() : null;
}
function prop(el, name) {
    for (let n = el; n && n.type === "tag"; n = n.parent) {
        const v = ownProp(n, name);
        if (v != null && v.toLowerCase() !== "inherit") return v;
    }
    return null;
}
// White is "no ink" in a one-colour glyph: the CRM icons put white shapes (fill="var(--zcicn-color-white)") behind
// their lines, and drawn as ink they turned every such icon into a solid blob.
const isWhite = (v) => /^(white|#fff|#ffffff|rgb\(\s*255\s*,\s*255\s*,\s*255\s*\))$/i.test(v) || /^var\(\s*--[\w-]*white[\w-]*\s*[,)]/i.test(v);
const isBlank = (v) => !v || /^(none|transparent)$/i.test(v);
const isNone = (v) => isBlank(v) || isWhite(String(v).trim());
// "var(--icon-stroke, 1.5)" → "1.5": a variable cannot be read here, its fallback can
const plain = (v) => { const m = /^var\(\s*--[\w-]+\s*,\s*([^)]+)\)/i.exec(String(v == null ? "" : v).trim()); return m ? m[1].trim() : v; };

/**
 * The CRM sprite pattern: <g class="strokeWQZCI"> / <path class="strokeWQZCI" stroke="var(--zcicn-color-baseStroke)">.
 * fill:none, stroke-width 1.5 and the round caps and joins are in the SPRITE's style sheet, which an icon taken out
 * of the sprite does not carry — without them every line icon was filled black. They are written onto the elements
 * that have the class (when the icon brings no rule for the class itself).
 */
const PATTERN_CLASS = "strokeWQZCI";
const PATTERN_LOOK = "fill:none;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round";
function applyPattern($) {
    const css = $("style").toArray().map(el => $(el).text()).join("\n");
    if (new RegExp("\\." + PATTERN_CLASS + "\\s*\\{").test(css)) return false;   // applyCss reads the icon's own rule
    let found = false;
    $("[class]").each((_, el) => {
        const a = el.attribs;
        if (!String(a.class).split(/\s+/).includes(PATTERN_CLASS)) return;
        found = true;
        // on a shape the class's fill:none and width win over its attributes; on a group they are what it hands down
        a.style = [a.style, PATTERN_LOOK].filter(Boolean).join(";");
    });
    return found;
}

/**
 * Illustrator and other tools put the look of an icon in a <style> block with classes (.st1 { fill: none;
 * stroke: #313949; stroke-width: 1.5px }) instead of attributes. The rules are written onto the elements they
 * name (as inline style, after any style the element has itself), so the rest of this file sees them.
 * Understood: .class, tag, #id, tag.class, *, and lists of those; anything else is left alone.
 */
// A style sheet without its @-rules, and its @keyframes by name. (@media blocks hold rules that must not be read
// as the icon's look: "@media (prefers-reduced-motion) { .x { animation: none } }".)
function splitCss(css) {
    css = String(css || "").replace(/\/\*[\s\S]*?\*\//g, "");
    const keyframes = {};
    let plain = "", i = 0;
    while (i < css.length) {
        const at = css.indexOf("@", i);
        if (at < 0) { plain += css.slice(i); break; }
        plain += css.slice(i, at);
        const open = css.indexOf("{", at), semi = css.indexOf(";", at);
        if (open < 0 || (semi >= 0 && semi < open)) { i = semi < 0 ? css.length : semi + 1; continue; }
        let depth = 1, j = open + 1;
        while (j < css.length && depth) { if (css[j] === "{") depth++; else if (css[j] === "}") depth--; j++; }
        const m = /^@(?:-webkit-)?keyframes\s+([\w-]+)/.exec(css.slice(at, open).trim());
        if (m) keyframes[m[1]] = css.slice(open + 1, j - 1).trim();
        i = j;
    }
    return { keyframes, plain };
}
const styleText = ($) => $("style").toArray().map(el => $(el).text()).join("\n");

function applyCss($) {
    const css = splitCss(styleText($)).plain;
    if (!css.trim()) return false;
    const rules = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m, order = 0;
    while ((m = re.exec(css))) {
        const body = m[2].trim().replace(/;\s*$/, "");
        if (!body) continue;
        for (const sel of m[1].split(",").map(x => x.trim()).filter(Boolean)) {
            const x = /^(\*|[a-zA-Z][\w-]*)?(?:#([\w-]+))?((?:\.[\w-]+)*)$/.exec(sel);
            if (!x) continue;
            const classes = x[3] ? x[3].slice(1).split(".") : [];
            rules.push({ tag: x[1] && x[1] !== "*" ? x[1] : "", id: x[2] || "", classes, body, rank: (x[2] ? 100 : 0) + classes.length * 10 + (x[1] && x[1] !== "*" ? 1 : 0), order: order++ });
        }
    }
    if (!rules.length) return false;
    rules.sort((a, b) => b.rank - a.rank || b.order - a.order); // strongest first: the first value found wins
    $("*").each((_, el) => {
        const a = el.attribs || {};
        const cls = String(a.class || "").split(/\s+/).filter(Boolean);
        const hit = rules.filter(r => (!r.tag || r.tag === el.name) && (!r.id || r.id === a.id) && r.classes.every(c => cls.includes(c)));
        if (hit.length) a.style = [a.style, ...hit.map(r => r.body)].filter(Boolean).join(";");
    });
    return true;
}

// ── transforms ──
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
function parseTransform(s) {
    let m = [1, 0, 0, 1, 0, 0];
    const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/gi;
    let x;
    while ((x = re.exec(String(s || "")))) {
        const a = x[2].split(/[\s,]+/).filter(Boolean).map(Number);
        const k = x[1].toLowerCase();
        let t = null;
        if (k === "matrix" && a.length >= 6) t = a.slice(0, 6);
        else if (k === "translate") t = [1, 0, 0, 1, a[0] || 0, a[1] || 0];
        else if (k === "scale") t = [a[0], 0, 0, a.length > 1 ? a[1] : a[0], 0, 0];
        else if (k === "rotate") {
            const r = (a[0] || 0) * Math.PI / 180, c = Math.cos(r), sn = Math.sin(r);
            t = [c, sn, -sn, c, 0, 0];
            if (a.length >= 3) t = mul(mul([1, 0, 0, 1, a[1], a[2]], t), [1, 0, 0, 1, -a[1], -a[2]]);
        } else if (k === "skewx") t = [1, 0, Math.tan((a[0] || 0) * Math.PI / 180), 1, 0, 0];
        else if (k === "skewy") t = [1, Math.tan((a[0] || 0) * Math.PI / 180), 0, 1, 0, 0];
        if (t && t.every(Number.isFinite)) m = mul(m, t);
    }
    return m;
}
function matrixOf(el) {
    const chain = [];
    for (let n = el; n && n.type === "tag" && n.name !== "svg"; n = n.parent) chain.unshift(parseTransform(n.attribs && n.attribs.transform));
    return chain.reduce(mul, [1, 0, 0, 1, 0, 0]);
}
const apply = (m, p) => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];

// ── shapes → path data → polylines ──
function shapeToD(el) {
    const a = el.attribs || {};
    const n = (k) => num(a[k], 0);
    switch (el.name) {
        case "path": return a.d || "";
        case "line": return `M${n("x1")} ${n("y1")}L${n("x2")} ${n("y2")}`;
        case "polyline":
        case "polygon": {
            const p = String(a.points || "").split(/[\s,]+/).filter(Boolean).map(Number);
            if (p.length < 4 || p.some(v => !Number.isFinite(v))) return "";
            let d = "";
            for (let i = 0; i + 1 < p.length; i += 2) d += (i ? "L" : "M") + p[i] + " " + p[i + 1];
            return d + (el.name === "polygon" ? "Z" : "");
        }
        case "circle":
        case "ellipse": {
            const rx = el.name === "circle" ? n("r") : n("rx"), ry = el.name === "circle" ? n("r") : n("ry");
            if (rx <= 0 || ry <= 0) return "";
            const cx = n("cx"), cy = n("cy");
            return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
        }
        case "rect": {
            const w = n("width"), h = n("height"), x = n("x"), y = n("y");
            if (w <= 0 || h <= 0) return "";
            let rx = a.rx != null ? num(a.rx, 0) : num(a.ry, 0), ry = a.ry != null ? num(a.ry, 0) : rx;
            rx = Math.min(Math.max(rx, 0), w / 2); ry = Math.min(Math.max(ry, 0), h / 2);
            if (!rx || !ry) return `M${x} ${y}L${x + w} ${y}L${x + w} ${y + h}L${x} ${y + h}Z`;
            return `M${x + rx} ${y}L${x + w - rx} ${y}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}L${x + w} ${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}` +
                `L${x + rx} ${y + h}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}L${x} ${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`;
        }
        default: return "";
    }
}

// Path data as polylines: [{ pts: [[x, y]…], closed }]. Curves are sampled so they stay within `tol` of the curve.
function polylines(d, tol) {
    const cmds = new SVGPathData(d).toAbs().normalizeHVZ().normalizeST().aToC().commands;
    const out = [];
    let cur = null, p = [0, 0];
    const steps = (dev) => Math.min(96, Math.max(1, Math.ceil(Math.sqrt(dev / tol))));
    for (const c of cmds) {
        if (c.type === T.MOVE_TO) { cur = { pts: [[c.x, c.y]], closed: false, drawn: false }; out.push(cur); p = [c.x, c.y]; continue; }
        if (!cur) continue;
        cur.drawn = true;
        if (c.type === T.CLOSE_PATH) {
            cur.closed = true;
            p = cur.pts[0].slice();
            cur = { pts: [p.slice()], closed: false, drawn: false }; // what follows a Z without an M starts where the part started
            out.push(cur);
            continue;
        }
        if (c.type === T.LINE_TO) cur.pts.push([c.x, c.y]);
        else if (c.type === T.CURVE_TO) {
            const dev = 0.75 * Math.max(Math.hypot(p[0] - 2 * c.x1 + c.x2, p[1] - 2 * c.y1 + c.y2), Math.hypot(c.x1 - 2 * c.x2 + c.x, c.y1 - 2 * c.y2 + c.y));
            const n = steps(dev);
            for (let i = 1; i <= n; i++) {
                const u = i / n, v = 1 - u;
                cur.pts.push([v * v * v * p[0] + 3 * v * v * u * c.x1 + 3 * v * u * u * c.x2 + u * u * u * c.x,
                    v * v * v * p[1] + 3 * v * v * u * c.y1 + 3 * v * u * u * c.y2 + u * u * u * c.y]);
            }
        } else if (c.type === T.QUAD_TO) {
            const n = steps(0.25 * Math.hypot(p[0] - 2 * c.x1 + c.x, p[1] - 2 * c.y1 + c.y));
            for (let i = 1; i <= n; i++) {
                const u = i / n, v = 1 - u;
                cur.pts.push([v * v * p[0] + 2 * v * u * c.x1 + u * u * c.x, v * v * p[1] + 2 * v * u * c.y1 + u * u * c.y]);
            }
        } else continue;
        p = [c.x, c.y];
    }
    return out.filter(s => s.drawn).map(clean).filter(s => s.pts.length); // a lone "move to" draws nothing
}

// No point twice in a row; a closed part does not repeat its first point at the end.
function clean(s) {
    const pts = [];
    for (const q of s.pts) {
        const l = pts[pts.length - 1];
        if (!l || Math.hypot(q[0] - l[0], q[1] - l[1]) > 1e-7) pts.push(q);
    }
    if (s.closed && pts.length > 1 && Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= 1e-7) pts.pop();
    return { pts, closed: s.closed && pts.length > 2 };
}

// ── the outline of a stroke ──
function arc(out, c, r, a0, sweep, tol) {
    const step = 2 * Math.acos(Math.max(-1, Math.min(1, 1 - tol / r))) || 0.3;
    const n = Math.max(1, Math.ceil(Math.abs(sweep) / step));
    for (let i = 0; i <= n; i++) { const a = a0 + sweep * i / n; out.push([c[0] + r * Math.cos(a), c[1] + r * Math.sin(a)]); }
}

/**
 * The offset of a polyline on ONE side (the side at +90° of the direction of travel), `h` away. At a corner that
 * turns away from this side the join is drawn; at a corner that turns towards it the two offset lines meet in a
 * point — or, when the lines next to the corner are too short for that, the offset goes through the corner itself,
 * which keeps every piece of the outline turning the same way (so non-zero filling stays right).
 */
function offsetSide(P, closed, h, st, tol) {
    const n = P.length, out = [];
    const segs = closed ? n : n - 1;
    const dir = [], len = [];
    for (let i = 0; i < segs; i++) {
        const a = P[i], b = P[(i + 1) % n], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
        dir.push([(b[0] - a[0]) / l, (b[1] - a[1]) / l]); len.push(l);
    }
    const nrm = (d) => [-d[1], d[0]];
    const corner = (V, i0, i1) => {
        const d0 = dir[i0], d1 = dir[i1], n0 = nrm(d0), n1 = nrm(d1);
        const A = [V[0] + h * n0[0], V[1] + h * n0[1]], B = [V[0] + h * n1[0], V[1] + h * n1[1]];
        const cross = d0[0] * d1[1] - d0[1] * d1[0], dot = d0[0] * d1[0] + d0[1] * d1[1];
        if (Math.abs(cross) < 1e-9 && dot > 0) { out.push(A); return; }       // straight on
        const turn = Math.acos(Math.max(-1, Math.min(1, dot)));               // 0 … π
        const reach = 1 / Math.cos(turn / 2);                                 // how far the meeting point is, in h
        const tip = () => { const sx = n0[0] + n1[0], sy = n0[1] + n1[1], l = Math.hypot(sx, sy); return [V[0] + sx / l * h * reach, V[1] + sy / l * h * reach]; };
        if (cross > 1e-9) {                                                   // this side is the inside of the turn
            const trim = h * Math.tan(turn / 2);
            if (turn < Math.PI - 1e-3 && trim <= len[i0] / 2 && trim <= len[i1] / 2) out.push(tip());
            else out.push(A, V.slice(), B);
            return;
        }
        // the outside of the turn (or a full turn back): the join
        if (st.join === "round") arc(out, V, h, Math.atan2(n0[1], n0[0]), -turn, tol);
        else if (st.join === "miter" && turn < Math.PI - 1e-3 && reach <= st.miter) out.push(tip());
        else out.push(A, B);
    };
    if (closed) {
        for (let i = 0; i < n; i++) corner(P[i], (i + n - 1) % n, i);
    } else {
        const f = nrm(dir[0]), l = nrm(dir[segs - 1]);
        out.push([P[0][0] + h * f[0], P[0][1] + h * f[1]]);
        for (let i = 1; i < n - 1; i++) corner(P[i], i - 1, i);
        out.push([P[n - 1][0] + h * l[0], P[n - 1][1] + h * l[1]]);
    }
    return out;
}

// The cap after an offset side arrived at end point E travelling in direction d.
function capAt(out, E, d, h, st, tol) {
    if (st.cap === "round") {
        const full = [];
        arc(full, E, h, Math.atan2(d[0], -d[1]), -Math.PI, tol);
        out.push(...full.slice(1, -1));
    } else if (st.cap === "square") {
        out.push([E[0] - h * d[1] + h * d[0], E[1] + h * d[0] + h * d[1]], [E[0] + h * d[1] + h * d[0], E[1] - h * d[0] + h * d[1]]);
    }
}

// The contours of the stroke of one polyline. Every contour runs the same way round (holes the other way).
function strokeOf(s, st, tol) {
    const h = st.width / 2, P = s.pts, n = P.length;
    if (n === 1) { // a dot: only round and square caps draw something
        if (st.cap === "round") { const c = []; arc(c, P[0], h, 0, -2 * Math.PI, tol); c.pop(); return [c]; }
        if (st.cap === "square") return [[[P[0][0] - h, P[0][1] + h], [P[0][0] + h, P[0][1] + h], [P[0][0] + h, P[0][1] - h], [P[0][0] - h, P[0][1] - h]]];
        return [];
    }
    const back = P.slice().reverse();
    if (s.closed) return [offsetSide(P, true, h, st, tol), offsetSide(back, true, h, st, tol)];
    const out = offsetSide(P, false, h, st, tol);
    const dl = [P[n - 1][0] - P[n - 2][0], P[n - 1][1] - P[n - 2][1]], ll = Math.hypot(dl[0], dl[1]);
    capAt(out, P[n - 1], [dl[0] / ll, dl[1] / ll], h, st, tol);
    out.push(...offsetSide(back, false, h, st, tol));
    const df = [P[0][0] - P[1][0], P[0][1] - P[1][1]], lf = Math.hypot(df[0], df[1]);
    capAt(out, P[0], [df[0] / lf, df[1] / lf], h, st, tol);
    return [out];
}

// ── fills: every contour of a filled shape, turned so that non-zero filling draws what its own rule drew ──
function area(p) {
    let a = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += (p[j][0] - p[i][0]) * (p[j][1] + p[i][1]);
    return a / 2;
}
function winding(pt, p) { // how many times the polygon goes round the point (signed)
    let w = 0;
    for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        const a = p[j], b = p[i];
        const side = (b[0] - a[0]) * (pt[1] - a[1]) - (pt[0] - a[0]) * (b[1] - a[1]);
        if (a[1] <= pt[1]) { if (b[1] > pt[1] && side > 0) w++; } else if (b[1] <= pt[1] && side < 0) w--;
    }
    return w;
}
function fillOf(parts, evenodd, eps) {
    const polys = parts.map(s => s.pts).filter(p => p.length > 2 && Math.abs(area(p)) > 1e-9);
    const painted = (pt) => { const w = polys.reduce((sum, p) => sum + winding(pt, p), 0); return evenodd ? (w & 1) !== 0 : w !== 0; };
    const out = [];
    for (const p of polys) {
        // the longest edge: look just to each side of its middle
        let best = 0, bi = 0;
        for (let i = 0; i < p.length; i++) { const b = p[(i + 1) % p.length], l = Math.hypot(b[0] - p[i][0], b[1] - p[i][1]); if (l > best) { best = l; bi = i; } }
        const a = p[bi], b = p[(bi + 1) % p.length];
        const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], nx = -(b[1] - a[1]) / best, ny = (b[0] - a[0]) / best;
        const e = Math.min(eps, best / 4);
        const one = [mid[0] + nx * e, mid[1] + ny * e], two = [mid[0] - nx * e, mid[1] - ny * e];
        const p1 = painted(one), p2 = painted(two);
        if (p1 === p2) continue;                        // paint on both sides, or on neither: this contour draws no edge
        const insideIsOne = winding(one, p) !== 0;      // which of the two points lies inside this contour
        const outer = insideIsOne ? p1 : p2;            // paint is inside it → an outer edge; outside it → a hole
        const want = outer ? 1 : -1;
        out.push(Math.sign(area(p)) === want * OUTER ? p : p.slice().reverse());
    }
    return out;
}
// the way round every stroke outline above runs (found once, from a plain line)
const OUTER = Math.sign(area(strokeOf({ pts: [[0, 0], [10, 0]], closed: false }, { width: 2, join: "miter", cap: "butt", miter: 4 }, 0.01)[0]));

// two decimals: a hundredth of a unit of the drawing is far below one unit of the font's grid
const r3 = (v) => { const s = (Math.round(v * 100) / 100).toString(); return s === "-0" ? "0" : s; };

/**
 * svgText redrawn with its strokes as outlines. `width` (a number) replaces every drawn stroke-width; null keeps
 * each stroke as drawn. Returns null when the drawing has no stroke (nothing to do) or cannot be read.
 */
function outline(svgText, width, onlyMisplaced) {
    if (!SVGPathData) return null;
    try {
        const $ = cheerio.load(noXml(svgText), { xmlMode: true });
        const $svg = $("svg").first();
        if (!$svg.length) return null;
        const styled = applyPattern($) | applyCss($);
        const els = $svg.find(SHAPES).toArray().filter(el => !$(el).closest("clipPath, mask, defs, symbol, pattern, marker").length
            && String(prop(el, "display") || "").toLowerCase() !== "none" && String(prop(el, "visibility") || "").toLowerCase() !== "hidden");
        // an icon drawn ONLY in white (made for dark backgrounds) is ink all the same
        const paint = (el) => [prop(el, "fill") || "black", prop(el, "stroke")];
        const whiteOnly = !els.some(el => paint(el).some(v => !isBlank(v) && !isWhite(String(v).trim())));
        const isNone = whiteOnly ? isBlank : (v) => isBlank(v) || isWhite(String(v).trim());
        const strokeWidthOf = (el) => (isNone(prop(el, "stroke")) ? 0 : (width != null ? width : num(plain(prop(el, "stroke-width")), 1)));
        // nothing stroked and no style sheet: the caller's own path keeps the curves of a plain filled icon
        if (!onlyMisplaced && !styled && !els.some(el => strokeWidthOf(el) > 0)) return null;

        const vbAttr = $svg.attr("viewBox");
        const vb = vbAttr ? vbAttr.split(/[\s,]+/).map(Number) : [0, 0, num($svg.attr("width"), 24), num($svg.attr("height"), 24)];
        const size = Math.max(vb[2] || 24, vb[3] || 24);
        const tol = size / 1500; // well under one unit of the font's 1000-unit grid

        const contours = [];
        for (const el of els) {
            const d = shapeToD(el);
            if (!d) continue;
            const m = matrixOf(el);
            const det = m[0] * m[3] - m[1] * m[2];
            if (!det) continue;
            const scale = Math.sqrt(Math.abs(det));
            const parts = polylines(d, tol / scale);
            const place = (c) => { const q = c.map(pt => apply(m, pt)); return det < 0 ? q.reverse() : q; };

            if (!isNone(prop(el, "fill") || "black")) {
                const evenodd = String(prop(el, "fill-rule") || "").toLowerCase() === "evenodd";
                // an open part is filled as if it were closed
                fillOf(parts, evenodd, tol / scale).forEach(c => contours.push(place(c)));
            }
            const w = strokeWidthOf(el);
            if (w > 0) {
                const st = {
                    width: w,
                    join: String(prop(el, "stroke-linejoin") || "miter").toLowerCase(),
                    cap: String(prop(el, "stroke-linecap") || "butt").toLowerCase(),
                    miter: num(prop(el, "stroke-miterlimit"), 4)
                };
                for (const s of parts) strokeOf(s, st, tol / scale).forEach(c => { if (c.length > 2) contours.push(place(c)); });
            }
        }
        if (!contours.length) return null;
        // A drawing that lies far outside its own frame (an icon cut from a sprite, a wrong viewBox) would overflow
        // the font's coordinates ("yMax … out of bounds"): the frame is put around the drawing instead.
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const c of contours) for (const p of c) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
        const bw = vb[2] || size, bh = vb[3] || size;
        const misplaced = x0 < vb[0] - bw || x1 > vb[0] + 2 * bw || y0 < vb[1] - bh || y1 > vb[1] + 2 * bh;
        if (misplaced) {
            // the frame keeps its size, so the icon stays as large as its neighbours — unless the drawing is bigger
            // than the frame, or so small in it that the frame's size cannot be right
            const box = Math.max(x1 - x0, y1 - y0) || size;
            const side = box > size ? box : box < size / 4 ? box * 1.2 : size;
            vb[0] = (x0 + x1) / 2 - side / 2; vb[1] = (y0 + y1) / 2 - side / 2; vb[2] = vb[3] = side;
            // the frame starts at 0 0: not every font builder honours a viewBox that starts elsewhere
            for (const c of contours) for (const p of c) { p[0] -= vb[0]; p[1] -= vb[1]; }
            vb[0] = vb[1] = 0;
        } else if (onlyMisplaced) return null;
        else if (vb[0] || vb[1]) {
            // an icon cut from a sprite keeps the sprite's coordinates (viewBox="4 471 16 16"): the frame starts at 0 0
            for (const c of contours) for (const p of c) { p[0] -= vb[0]; p[1] -= vb[1]; }
            vb[0] = vb[1] = 0;
        }
        const d = contours.map(c => "M" + c.map(p => r3(p[0]) + " " + r3(p[1])).join("L") + "Z").join("");
        return `<svg xmlns="${NS.SVG}" viewBox="${vb.join(" ")}"><path d="${d}"/></svg>`;
    } catch (e) {
        console.warn("[webfont] stroke outline failed:", e.message);
        return null;
    }
}

// Does the drawing use a stroke at all?
function hasStroke(svgText) {
    try {
        const $ = cheerio.load(noXml(svgText), { xmlMode: true });
        applyPattern($); applyCss($);
        return $("svg").first().find(SHAPES).toArray().some(el => !$(el).closest("clipPath, mask, defs").length && !isBlank(prop(el, "stroke")));
    } catch (_) { return false; }
}

// The same drawing with every stroke-width set to `width` (for the SVG sprite, which keeps real strokes).
function withStrokeWidth(svgText, width) {
    if (width == null) return svgText;
    try {
        const $ = cheerio.load(noXml(svgText), { xmlMode: true });
        const $svg = $("svg").first();
        if (!$svg.length) return svgText;
        let found = false;
        $svg.find("*").addBack().each((_, el) => {
            const a = el.attribs || {};
            if (a["stroke-width"] != null) { a["stroke-width"] = String(width); found = true; }
            if (a.style && /stroke-width\s*:/i.test(a.style)) { a.style = a.style.replace(/stroke-width\s*:\s*[^;]+/i, "stroke-width:" + width); found = true; }
        });
        // widths written in a <style> block
        $svg.find("style").each((_, el) => {
            const css = $(el).text();
            if (!/stroke-width\s*:/i.test(css)) return;
            $(el).text(css.replace(/stroke-width\s*:\s*[^;}]+/gi, "stroke-width: " + width));
            found = true;
        });
        if (!found) $svg.attr("stroke-width", String(width));
        return $.xml($svg);
    } catch (_) { return svgText; }
}

// A stroke width a person may choose: a number from 0.1 to 20, or null ("as drawn").
function widthOf(v) {
    if (v == null || v === "") return null;
    const n = parseFloat(v);
    return Number.isFinite(n) && n >= 0.1 && n <= 20 ? Math.round(n * 100) / 100 : null;
}

// ── colours: a font glyph has one colour, so an icon in several colours becomes several glyphs laid over each other ──
const NAMED = { black: "000000", white: "ffffff", red: "ff0000", green: "008000", blue: "0000ff", yellow: "ffff00", orange: "ffa500",
    purple: "800080", pink: "ffc0cb", brown: "a52a2a", gray: "808080", grey: "808080", silver: "c0c0c0", navy: "000080", teal: "008080",
    maroon: "800000", olive: "808000", lime: "00ff00", aqua: "00ffff", cyan: "00ffff", fuchsia: "ff00ff", magenta: "ff00ff", gold: "ffd700" };
const hex2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
/** A paint as { color: "#rrggbb" | "" (the text colour: currentColor, a variable), alpha } — null when it draws nothing. */
function paintOf(v, $, depth) {
    v = String(v == null ? "" : v).trim();
    if (isBlank(v)) return null;
    const low = v.toLowerCase();
    if (isWhite(v)) return { color: "#ffffff", alpha: 1, soft: /^var\(/i.test(v) };   // soft: the CRM white variable
    let m = /^#([0-9a-f]{3,8})$/.exec(low);
    if (m) {
        let h = m[1];
        if (h.length === 3 || h.length === 4) h = h.replace(/./g, "$&$&");
        if (h.length === 6 || h.length === 8) return { color: "#" + h.slice(0, 6), alpha: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 };
        return { color: "", alpha: 1 };
    }
    if (NAMED[low]) return { color: "#" + NAMED[low], alpha: 1 };
    m = /^rgba?\(([^)]+)\)$/.exec(low);
    if (m) {
        const part = m[1].split(/[\s,/]+/).filter(Boolean);
        const ch = part.slice(0, 3).map(x => (/%$/.test(x) ? parseFloat(x) * 2.55 : parseFloat(x)));
        if (ch.length === 3 && ch.every(Number.isFinite)) {
            const al = part[3] == null ? 1 : (/%$/.test(part[3]) ? parseFloat(part[3]) / 100 : parseFloat(part[3]));
            return { color: "#" + ch.map(hex2).join(""), alpha: Number.isFinite(al) ? al : 1 };
        }
    }
    m = /^url\(\s*["']?#([^"')\s]+)["']?\s*\)/.exec(v);
    if (m && $ && (depth || 0) < 3) {
        // a gradient: a glyph has one flat colour — its first stop
        let grad = $('[id="' + m[1] + '"]').first();
        for (let i = 0; i < 3 && grad.length && !grad.find("stop").length; i++) {
            const ref = String(grad.attr("href") || grad.attr("xlink:href") || "").replace(/^#/, "");
            grad = ref ? $('[id="' + ref + '"]').first() : $();
        }
        const stop = grad.find("stop").first();
        if (stop.length) {
            const p = paintOf(ownProp(stop[0], "stop-color") || "black", $, (depth || 0) + 1);
            if (p) return { color: p.color, alpha: p.alpha * num(ownProp(stop[0], "stop-opacity"), 1) };
        }
    }
    return { color: "", alpha: 1 };   // currentColor, var(--…), anything unknown: the colour of the text
}
function opacityOf(el) {   // opacity is not inherited: every group on the way up counts
    let o = 1;
    for (let n = el; n && n.type === "tag"; n = n.parent) o *= num(ownProp(n, "opacity"), 1);
    return o;
}

const MAX_LAYERS = 8;
const MIN_FILL = 0.7;   // the frame shrinks to the drawing, but not below this part of the icon's own frame: a small
                        // dot stays a small dot, and line icons keep nearly the same line weight as each other

/**
 * The icon as the glyph layers of a font: [{ color: "#rrggbb" | "", opacity, svg }] in painting order, all on the
 * same square frame (viewBox "0 0 side side"). color "" = the text colour. `width` as in outline().
 *   - every shape is traced (fills, and strokes as outlines), so any kind of SVG gives the drawing it shows;
 *   - shapes of one colour that follow each other are one layer; another colour starts the next layer;
 *   - a white backing UNDER everything (the CRM white variable, or a plate over the whole frame) is left out;
 *     every other white stays, as a white layer;
 *   - an icon in one colour that is black, a variable or currentColor takes the text colour;
 *   - the frame is put around the drawing, so the empty border of the icon file does not make the glyph small.
 * null when nothing can be traced.
 */
function layersOf(svgText, width) {
    if (!SVGPathData) return null;
    try {
        const $ = cheerio.load(noXml(svgText), { xmlMode: true });
        const $svg = $("svg").first();
        if (!$svg.length) return null;
        applyPattern($); applyCss($);
        const els = $svg.find(SHAPES).toArray().filter(el => !$(el).closest("clipPath, mask, defs, symbol, pattern, marker").length
            && String(prop(el, "display") || "").toLowerCase() !== "none" && String(prop(el, "visibility") || "").toLowerCase() !== "hidden");
        const vbAttr = $svg.attr("viewBox");
        const vb = vbAttr ? vbAttr.split(/[\s,]+/).map(Number) : [0, 0, num($svg.attr("width"), 24), num($svg.attr("height"), 24)];
        const size = Math.max(vb[2] || 24, vb[3] || 24);
        const tol = size / 1500;

        // CSS animations written in the icon (the Animate icon page writes them so): a part, or a group, with
        // "animation: <keyframes name> …". What moves is a glyph layer of its own; a group that holds the whole
        // drawing moves the whole icon.
        const keyframes = splitCss(styleText($)).keyframes;
        const animOf = (n) => {
            const v = ownProp(n, "animation");
            if (!v || /^none\b/i.test(v)) return null;
            const name = v.split(/\s+/).find(t => Object.prototype.hasOwnProperty.call(keyframes, t));
            if (!name) return null;
            if (/stroke-dash/i.test(keyframes[name])) { unsupported++; return null; }   // a line being drawn: not possible with a glyph
            return { name, value: v, holder: n, box: /fill-box/i.test(ownProp(n, "transform-box") || "") ? "fill" : "view", at: ownProp(n, "transform-origin") || "" };
        };
        let unsupported = 0, whole = null;
        const seenHolder = new Map(), holders = [];
        const holderOf = (el) => {   // the part's own animation: the nearest animated element that is not the whole icon
            for (let n = el; n && n.type === "tag" && n.name !== "svg"; n = n.parent) {
                if (!seenHolder.has(n)) {
                    const a = animOf(n);
                    if (a) { a.id = holders.length + 1; holders.push(a); a.all = n.name === "g" && els.every(e => $(e).closest(n).length); }
                    seenHolder.set(n, a);
                }
                const a = seenHolder.get(n);
                if (a && a.all) { whole = whole || a; continue; }
                if (a) return a;
            }
            return null;
        };
        const geo = new Map();   // element → the points of its geometry, placed

        let items = [];   // { color, alpha, contours, anim } in painting order
        for (const el of els) {
            const d = shapeToD(el);
            if (!d) continue;
            const m = matrixOf(el);
            const det = m[0] * m[3] - m[1] * m[2];
            if (!det) continue;
            const scale = Math.sqrt(Math.abs(det));
            const parts = polylines(d, tol / scale);
            const place = (c) => { const q = c.map(pt => apply(m, pt)); return det < 0 ? q.reverse() : q; };
            const op = opacityOf(el);
            const anim = holderOf(el);
            geo.set(el, parts.map(part => part.pts.map(pt => apply(m, pt))));

            const fill = paintOf(prop(el, "fill") || "black", $);
            if (fill) {
                const evenodd = String(prop(el, "fill-rule") || "").toLowerCase() === "evenodd";
                const cs = fillOf(parts, evenodd, tol / scale).map(place);
                if (cs.length) items.push({ color: fill.color, alpha: fill.alpha * op * num(prop(el, "fill-opacity"), 1), contours: cs, soft: fill.soft, anim });
            }
            const stroke = paintOf(prop(el, "stroke"), $);
            const w = stroke ? (width != null ? width : num(plain(prop(el, "stroke-width")), 1)) : 0;
            if (w > 0) {
                const st = {
                    width: w,
                    join: String(prop(el, "stroke-linejoin") || "miter").toLowerCase(),
                    cap: String(prop(el, "stroke-linecap") || "butt").toLowerCase(),
                    miter: num(prop(el, "stroke-miterlimit"), 4)
                };
                const cs = [];
                for (const part of parts) strokeOf(part, st, tol / scale).forEach(c => { if (c.length > 2) cs.push(place(c)); });
                if (cs.length) items.push({ color: stroke.color, alpha: stroke.alpha * op * num(prop(el, "stroke-opacity"), 1), contours: cs, anim });
            }
        }
        items = items.filter(it => it.alpha > 0.01);
        if (!items.length) return null;

        const white = (it) => it.color === "#ffffff";
        if (items.every(white)) items.forEach(it => { it.color = ""; });   // drawn only in white: ink all the same
        else {
            // White UNDER everything is no ink when it is only a backing: the CRM white variable, or a plate over the
            // whole frame. Any other white (a stripe of a flag, the letter in a logo) stays, as a white layer.
            const plate = (it) => {
                let a0 = Infinity, b0 = Infinity, a1 = -Infinity, b1 = -Infinity;
                for (const c of it.contours) for (const p of c) { if (p[0] < a0) a0 = p[0]; if (p[0] > a1) a1 = p[0]; if (p[1] < b0) b0 = p[1]; if (p[1] > b1) b1 = p[1]; }
                return a1 - a0 >= (vb[2] || size) * 0.95 && b1 - b0 >= (vb[3] || size) * 0.95;
            };
            while (items.length > 1 && white(items[0]) && (items[0].soft || plate(items[0]))) items.shift();
        }
        const paintKey = (it) => it.color + "/" + (Math.round(it.alpha * 100) / 100);
        if (new Set(items.map(paintKey)).size === 1 && items[0].color === "#000000") items.forEach(it => { it.color = ""; });
        const keyOf = (it) => paintKey(it) + "/" + (it.anim ? it.anim.id : 0);   // a part that moves is a layer of its own

        // shapes of one colour that follow each other are one layer
        let layers = [];
        for (const it of items) {
            const last = layers[layers.length - 1];
            if (last && keyOf(last) === keyOf(it)) last.contours.push(...it.contours);
            else layers.push({ color: it.color, alpha: it.alpha, contours: it.contours.slice(), anim: it.anim });
        }
        if (layers.length > MAX_LAYERS) {   // too many: one layer per colour, in the order the colours first appear
            const by = new Map();
            for (const l of layers) { const k = keyOf(l); if (by.has(k)) by.get(k).contours.push(...l.contours); else by.set(k, l); }
            layers = Array.from(by.values());
            while (layers.length > MAX_LAYERS) { const extra = layers.pop(); layers[layers.length - 1].contours.push(...extra.contours); }
        }

        // the frame: a square around the drawing
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const l of layers) for (const c of l.contours) for (const p of c) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
        const box = Math.max(x1 - x0, y1 - y0);
        if (!(box > 0)) return null;
        const far = x0 < vb[0] - size || x1 > vb[0] + 2 * size || y0 < vb[1] - size || y1 > vb[1] + 2 * size;   // not in its frame at all
        const side = far ? box : Math.max(box, size * MIN_FILL);
        const ox = (x0 + x1) / 2 - side / 2, oy = (y0 + y1) / 2 - side / 2;
        // every glyph on the same 1000 × 1000 frame (the font's own grid): the same icon gives the same glyph in
        // every build, whatever the other icons are
        const k = 1000 / side, r1 = (v) => { const t = (Math.round(v * 10) / 10).toString(); return t === "-0" ? "0" : t; };
        // An animation, in the glyph's terms: distances in em (the frame is 1em), the pivot as a place in the frame.
        const pct = (v, d) => { v = String(v || "").toLowerCase(); return v === "left" || v === "top" ? 0 : v === "right" || v === "bottom" ? 100 : v === "center" ? 50 : /%$/.test(v) ? parseFloat(v) : d; };
        const boxOf = (a) => {
            if (a.box !== "fill") return [vb[0], vb[1], vb[2] || size, vb[3] || size];
            let a0 = Infinity, b0 = Infinity, a1 = -Infinity, b1 = -Infinity;
            for (const el of els) {
                if (el !== a.holder && !$(el).closest(a.holder).length) continue;
                for (const part of geo.get(el) || []) for (const p of part) { if (p[0] < a0) a0 = p[0]; if (p[0] > a1) a1 = p[0]; if (p[1] < b0) b0 = p[1]; if (p[1] > b1) b1 = p[1]; }
            }
            return a0 === Infinity ? [x0, y0, x1 - x0, y1 - y0] : [a0, b0, a1 - a0, b1 - b0];
        };
        const usedFrames = {};
        const em = (v) => { const n = parseFloat(v); return /%\s*$/.test(v) || !Number.isFinite(n) ? String(v).trim() : (n ? r3(n / side) + "em" : "0"); };
        const inGlyph = (a) => {
            if (!a) return null;
            const b = boxOf(a), t = a.at.split(/\s+/).filter(Boolean);
            // "top" / "left" may come in either order; one value alone is the horizontal one
            let hx = t[0], hy = t[1];
            if (/^(top|bottom)$/i.test(hx || "") || /^(left|right)$/i.test(hy || "")) { const sw = hx; hx = hy; hy = sw; }
            const px = b[0] + b[2] * pct(hx, a.box === "fill" || t.length ? 50 : 0) / 100, py = b[1] + b[3] * pct(hy, a.box === "fill" || t.length ? 50 : 0) / 100;
            usedFrames[a.name] = keyframes[a.name]
                .replace(/translate\(([^)]*)\)/gi, (_, v) => "translate(" + v.split(/[\s,]+/).filter(Boolean).map(em).join(",") + ")")
                .replace(/translate([XY])\(([^)]*)\)/gi, (_, ax, v) => "translate" + ax.toUpperCase() + "(" + em(v) + ")");
            return { name: a.name, value: a.value, origin: r3((px - ox) / side * 100) + "% " + r3((py - oy) / side * 100) + "%" };
        };
        const out = layers.map(l => ({
            color: l.color, opacity: Math.round(l.alpha * 100) / 100, anim: inGlyph(l.anim),
            svg: `<svg xmlns="${NS.SVG}" viewBox="0 0 1000 1000"><path d="${l.contours.map(c => "M" + c.map(p => r1((p[0] - ox) * k) + " " + r1((p[1] - oy) * k)).join("L") + "Z").join("")}"/></svg>`
        }));
        out.whole = inGlyph(whole);          // the whole icon's animation
        out.keyframes = usedFrames;          // { name: frames } of the animations above
        out.unsupported = unsupported;       // animations that a glyph cannot show (a line being drawn)
        return out;
    } catch (e) {
        console.warn("[webfont] layers failed:", e.message);
        return null;
    }
}

// The drawing put inside its frame when it lies far outside it (else null): for icons without strokes.
const misplaced = (svgText) => outline(svgText, null, true);

module.exports = { outline, layersOf, misplaced, hasStroke, withStrokeWidth, widthOf, INHERITED };
