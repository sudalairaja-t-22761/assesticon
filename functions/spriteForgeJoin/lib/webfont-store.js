"use strict";
/**
 * Saved web fonts: one entry per font NAME, with versions.
 *
 *   webfonts/_index.json                      { entries: [entry] }
 *   webfonts/<id>/v<N>/<name>.woff2 … .css    the font files of that version
 *   webfonts/<id>/v<N>/<name>_preview.html
 *   webfonts/<id>/v<N>/<name>-sprite.svg      symbol sprite of the same icons
 *   webfonts/<id>/v<N>/icons.json             [{ name, cp, svg, sw? }] — the source drawing and the code of every icon
 *                                             (sw: a stroke width for this icon alone; the font-wide one is entry.stroke)
 *
 * icons.json is what lets a font get more icons later: the font is rebuilt from the stored drawings plus the new
 * ones. An icon keeps its code (cp) for ever; new icons get the next free codes, so CSS already in use stays right.
 *
 * Fonts saved before versions existed have { id, fontName, ts, folderKey, savedAt } and no icons.json. They are
 * listed as v1 and their icons are recovered from the saved .svg font (recoverIcons).
 *
 * `io` is where the files live: { get(key) → Buffer, put(key, buffer, contentType), del(key) } — Stratus on the
 * deployed tool, a folder on disk in local development.
 */
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const cheerio = require("cheerio");
// SVG / XLink namespace URIs come from the parser's own table (as the frontend reads them from the browser's parser)
const { NS } = require("parse5").html;
const SVG_NS = NS.SVG;
const XLINK_NS = NS.XLINK;

const INDEX_KEY = "webfonts/_index.json";
const FIRST_CODE = 0xe001;
const MAX_ICONS = 2000;
const FONT_EXTS = ["woff2", "woff", "ttf", "eot", "svg"];
const MIMES = {
    woff2: "font/woff2", woff: "font/woff", ttf: "font/ttf", eot: "application/vnd.ms-fontobject", svg: "image/svg+xml",
    css: "text/css", html: "text/html", json: "application/json"
};

const lower = (s) => String(s || "").trim().toLowerCase();

// Every entry in one shape, whatever its age.
function normalize(e) {
    if (!e || !e.id) return null;
    if (Array.isArray(e.versions) && e.versions.length) return e;
    const ts = Number(e.ts) || Date.parse(e.savedAt || "") || 0;
    return {
        id: e.id, fontName: e.fontName, owner: e.owner || null, ownerName: e.ownerName || "",
        createdAt: e.savedAt || (ts ? new Date(ts).toISOString() : null), updatedAt: e.savedAt || null,
        version: 1, iconCount: null, legacy: true,
        versions: [{ v: 1, ts, by: "", iconCount: null, added: null, folderKey: e.folderKey }]
    };
}

function createStore(io) {
    async function readIndex() {
        try {
            const idx = JSON.parse((await io.get(INDEX_KEY)).toString("utf8"));
            return { entries: (idx.entries || []).map(normalize).filter(Boolean) };
        } catch (_) { return { entries: [] }; }
    }
    const writeIndex = (idx) => io.put(INDEX_KEY, Buffer.from(JSON.stringify(idx, null, 2), "utf8"), MIMES.json);

    const versionOf = (entry, v) => {
        const n = Number(v) || entry.version;
        return entry.versions.find(x => x.v === n) || null;
    };
    const fileKey = (ver, fileName) => `${ver.folderKey}/${fileName}`;

    // The icons of a version, each with its drawing and code.
    async function loadIcons(entry, v) {
        const ver = versionOf(entry, v);
        if (!ver) return [];
        try {
            const list = JSON.parse((await io.get(fileKey(ver, "icons.json"))).toString("utf8"));
            if (Array.isArray(list) && list.length) return list;
        } catch (_) { /* a font saved before icons.json existed */ }
        return recoverIcons((await io.get(fileKey(ver, `${entry.fontName}.svg`))).toString("utf8"));
    }

    // files: { "<file name>": Buffer | string }
    async function saveVersion(entry, ver, files) {
        await Promise.all(Object.keys(files).filter(n => files[n] != null).map(n => {
            const ext = n.split(".").pop().toLowerCase();
            const buf = Buffer.isBuffer(files[n]) ? files[n] : Buffer.from(String(files[n]), "utf8");
            return io.put(fileKey(ver, n), buf, MIMES[ext] || "application/octet-stream");
        }));
    }

    async function deleteVersion(entry, ver) {
        const n = entry.fontName;
        const names = FONT_EXTS.map(x => `${n}.${x}`).concat([`${n}.css`, `${n}_preview.html`, `${n}-sprite.svg`, "icons.json"]);
        await Promise.all(names.map(f => Promise.resolve(io.del(fileKey(ver, f))).catch(() => {})));
    }

    async function readFile(entry, v, fileName) {
        const ver = versionOf(entry, v);
        if (!ver) return null;
        try { return await io.get(fileKey(ver, fileName)); } catch (_) { return null; }
    }

    return { readIndex, writeIndex, versionOf, loadIcons, saveVersion, deleteVersion, readFile };
}

const findByName = (idx, name) => idx.entries.find(e => lower(e.fontName) === lower(name)) || null;
const findById = (idx, id) => idx.entries.find(e => String(e.id) === String(id)) || null;

/**
 * Build every font format from icons whose codes are already decided.
 * glyphs: [{ name, cp, svg }] — svg already prepared for a font (no clip frames, evenodd converted).
 * Returns { svg, ttf, eot, woff, woff2 } buffers and `empty`: the names whose glyph came out with no outline
 * (a drawing made only of strokes cannot be put in a font).
 */
const FONT_UNITS = 1024, FONT_DESCENT = 64;

async function buildFont({ fontName, glyphs, dir }) {
    const SVGIcons2SVGFontStream = require("svgicons2svgfont");
    const utils = require("svgtofont/lib/utils");
    fs.mkdirSync(dir, { recursive: true });
    const svgPath = path.join(dir, `${fontName}.svg`);

    await new Promise((resolve, reject) => {
        // No centring by the builder: every glyph comes on its own 1000 × 1000 frame with the drawing already placed
        // in it, and the colour layers of one icon must stay where they are to lie over each other.
        // Metrics of the icon fonts already in the products (IcoMoon: 1024 units, baseline 64 up from the bottom of
        // the box). Where a page declares another font under the same family name, the browser takes the line's
        // baseline from that one: with a baseline of our own (at the very bottom) every icon sat 6.25% too high
        // there and lost its top.
        const stream = new SVGIcons2SVGFontStream({ fontName, fontHeight: FONT_UNITS, descent: FONT_DESCENT, normalize: true, fixedWidth: true, centerHorizontally: false, log() {} });
        stream.pipe(fs.createWriteStream(svgPath)).on("finish", resolve).on("error", reject);
        stream.on("error", reject);
        for (const g of glyphs) {
            const glyph = Readable.from([g.svg]);
            glyph.metadata = { unicode: [String.fromCodePoint(g.cp)], name: g.name };
            stream.write(glyph);
        }
        stream.end();
    });

    const svgText = fs.readFileSync(svgPath, "utf8");
    const $ = cheerio.load(svgText, { xmlMode: true });
    const empty = [];
    $("glyph").each((_, el) => { if (!String($(el).attr("d") || "").trim()) empty.push($(el).attr("glyph-name")); });

    const opts = { dist: dir, fontName };
    const ttf = await utils.createTTF(opts);
    const [eot, woff] = await Promise.all([utils.createEOT(opts, ttf), utils.createWOFF(opts, ttf)]);
    await utils.createWOFF2(opts, ttf);
    return { svg: Buffer.from(svgText, "utf8"), ttf, eot, woff, woff2: fs.readFileSync(path.join(dir, `${fontName}.woff2`)), empty };
}

/**
 * The icons of a font that has no icons.json: every glyph of the .svg font becomes a drawing again. A glyph is
 * stored upside down on the font's own grid, so it is flipped back inside a viewBox of that grid.
 */
function recoverIcons(svgFontText) {
    const $ = cheerio.load(String(svgFontText || ""), { xmlMode: true });
    const face = $("font-face").first();
    const upm = parseFloat(face.attr("units-per-em")) || 1000;
    const ascent = parseFloat(face.attr("ascent")) || upm;
    const fontAdv = parseFloat($("font").first().attr("horiz-adv-x")) || upm;
    const out = [];
    $("glyph").each((_, el) => {
        const g = $(el);
        const cp = String(g.attr("unicode") || "").codePointAt(0);
        const d = String(g.attr("d") || "").trim();
        const name = g.attr("glyph-name");
        if (!name || !d || !cp || cp < 0xe000) return;
        const adv = parseFloat(g.attr("horiz-adv-x")) || fontAdv;
        out.push({
            name, cp,
            svg: `<svg xmlns="${SVG_NS}" viewBox="0 0 ${adv} ${upm}"><path transform="translate(0 ${ascent}) scale(1 -1)" d="${d}"/></svg>`
        });
    });
    return out.sort((a, b) => a.cp - b.cp);
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/**
 * One symbol sprite of the icons: <symbol id="<name>" viewBox="…">. Each icon keeps its own drawing (clip frames,
 * colours); ids inside an icon get the icon's name in front, so two icons exported with the same id do not clash.
 */
function buildSprite(icons) {
    const symbols = icons.map((ic) => {
        try {
            const $ = cheerio.load(String(ic.svg || "").replace(/^<\?xml[^?]*\?>\s*/i, ""), { xmlMode: true });
            const $svg = $("svg").first();
            if (!$svg.length) return "";
            const vb = $svg.attr("viewBox") || `0 0 ${parseFloat($svg.attr("width")) || 24} ${parseFloat($svg.attr("height")) || 24}`;
            const ids = {};
            $svg.find("[id]").each((_, el) => { const id = $(el).attr("id"); ids[id] = `${ic.name}__${id}`; $(el).attr("id", ids[id]); });
            if (Object.keys(ids).length) {
                $svg.find("*").each((_, el) => {
                    const attrs = el.attribs || {};
                    for (const k of Object.keys(attrs)) {
                        let v = attrs[k];
                        if (k === "id") continue;
                        if ((k === "href" || k === "xlink:href") && v[0] === "#" && ids[v.slice(1)]) v = "#" + ids[v.slice(1)];
                        else if (v.indexOf("url(") >= 0) v = v.replace(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g, (m, id) => ids[id] ? `url(#${ids[id]})` : m);
                        attrs[k] = v;
                    }
                });
            }
            const keep = ["fill", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "fill-rule", "clip-rule"]
                .filter(a => $svg.attr(a) != null).map(a => ` ${a}="${esc($svg.attr(a))}"`).join("");
            return `<symbol id="${esc(ic.name)}" viewBox="${esc(vb)}"${keep}>${$svg.html() || ""}</symbol>`;
        } catch (_) { return ""; }
    }).filter(Boolean);
    return `<svg xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}" style="display:none">\n${symbols.join("\n")}\n</svg>\n`;
}

/**
 * A key for what an icon LOOKS like, whatever it is called: its viewBox and the geometry of every drawn shape
 * (numbers rounded, spacing ignored; clip frames and definitions left out). Two icons with the same key are the
 * same drawing. "" when nothing can be read.
 */
const GEOMETRY = ["d", "points", "x", "y", "width", "height", "cx", "cy", "r", "rx", "ry", "x1", "y1", "x2", "y2", "transform"];
const flat = (v) => String(v).replace(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi, (n) => (Math.round(parseFloat(n) * 100) / 100) + " ").replace(/[\s,]+/g, " ").trim();
function drawKey(svgText) {
    try {
        const $ = cheerio.load(String(svgText || "").replace(/^<\?xml[^?]*\?>\s*/i, ""), { xmlMode: true });
        const $svg = $("svg").first();
        if (!$svg.length) return "";
        const parts = [];
        $svg.find("path, rect, circle, ellipse, polygon, polyline, line").each((_, el) => {
            if ($(el).closest("clipPath, mask, defs").length) return;
            const geo = GEOMETRY.filter(a => $(el).attr(a) != null).map(a => a + "=" + flat($(el).attr(a))).join(";");
            if (geo) parts.push(el.name + ":" + geo);
        });
        if (!parts.length) return "";
        const vb = $svg.attr("viewBox") || `0 0 ${parseFloat($svg.attr("width")) || 24} ${parseFloat($svg.attr("height")) || 24}`;
        return flat(vb) + "|" + parts.join("|");
    } catch (_) { return ""; }
}

module.exports = { drawKey, createStore, findByName, findById, buildFont, buildSprite, recoverIcons, normalize, FIRST_CODE, MAX_ICONS, FONT_EXTS, MIMES, INDEX_KEY, SVG_NS, XLINK_NS };
