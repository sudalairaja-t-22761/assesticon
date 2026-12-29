"use strict";

/**
 * Icon categories for the Library: each one is a named list of icons with a filter chip. A category with
 * `options: true` gives its icons the Size (S–XXL) and Stroke width (1 / 1.5 / 2) options in the preview.
 *
 * One row per category in the workflow store collection "icon_options":
 *   { key: "category", id, name, options, builtin, names: [...] }   (icon names without "zcicn-" / "__s")
 * The built-in "Stroke icons" category starts as the CRM strokeIcons list (or the earlier single stroke_icons row);
 * it can be renamed and edited but not deleted.
 *
 * Colored icons: a category with `colored: true` (the built-in "Colored icons" one, or any other) marks its icons
 * as drawn in their own colours. Their colours live in the tool only:
 *   { key: "icon_colors", name, colors: { primary, secondary, tertiary, quartenary } }   one row per icon;
 *                                         each value is a theme colour name ("pink") or a colour code ("#12aa67")
 *   { key: "theme_colors", colors: { name: "#hex" | "" } }   the admin's changes to the built-in theme colour list
 *                                                           ("" = a built-in colour that was removed)
 */

const store = require("./store");

const COLL = "icon_options";
const STROKE_ID = "stroke";
const COLORED_ID = "colored";
const SLOTS = ["primary", "secondary", "tertiary", "quartenary"];
const MAX_THEME_COLORS = 150;
const MAX_NAMES = 600; // one row holds the whole list (the Data Store Text column takes 10,000 characters)
const DEFAULT_STROKE_ICONS = [
    "plus-rounded", "minus-rounded", "minus", "copylink", "newleads", "newcontacts", "attachment-video-plain", "attachment-text",
    "attachment-document", "attachment-pdf", "attachment-audio", "attachment-image", "attachment-chart", "attachment-noformat", "newtasks",
    "newvoiceofthecustomer", "newmessages", "attachment-zip", "attachment-sheet", "newusers", "roles", "callssm", "taskssm", "eventssm",
    "newservices", "newcases", "newtranslate", "newterritory", "newsocial", "newapps", "newappointments", "newsalesorder", "newinvoice",
    "newquotes", "newevents", "newcustommodule", "newaccounts", "newpotentials", "newvendors", "newpricebooks", "newcalculator", "newnotes",
    "newannouncements", "newapprovals", "newpurchaseorders", "newsolutions", "newreports", "newsalesinbox", "newfeeds", "newforecast",
    "newprojects", "neworchestration", "newhome", "newactivities", "newvisits", "newmicsenterprises", "newfiles", "newdocuments",
    "newproducts", "newworkqueue", "newcalls", "individualrecord", "multiplerecords", "cpq", "trigger", "newbundles", "newzohobooks",
    "newzohoexpense", "newgoogleadwords", "newdesk", "newinvoices", "newcampaigns", "newsalesorders", "newforecasts", "newmicsenterprise",
    "newsubscription", "gaps-to-target", "predictedachivement", "warning-triangle", "gapanalyzer", "business-pattern", "raise-an-issue",
    "quick-help-dashboard", "mail-configuration", "integration-hub", "sales-overview", "tick-rounded"
];

// The CRM coloredIcons list: the built-in Colored icons category starts with these (added once; icons removed
// from the category afterwards stay removed).
const DEFAULT_COLORED_ICONS = [
    "chat-curved", "support-avatar", "monitor-avatar", "gift", "refer",
    "call-blue-filled", "task-red-filled", "fieldupdate-blue-filled", "mail-green-filled", "phone-green-filled", "fax-yellow-filled", "location-green-filled",
    "voiceofcustomer", "emoji-smile", "emoji-sad", "emoji-anger", "emoji-cool",
    "attachment-video", "attachment-text", "attachment-document", "attachment-pdf", "attachment-audio", "attachment-zip", "attachment-sheet",
    "attachment-image", "attachment-chart", "attachment-noformat",
    "company-colored", "onlinemeeting", "nouser", "star-line", "leaf", "logout-colored", "zoho-workdrive-blue", "zoho-docs", "frustration", "ziaGallery",
    "customersatisfaction", "politeness", "nextbestexperience", "ziascore", "besttime", "differenttime", "noimage", "chart-bar-reg", "chart-column",
    "chart-pie", "chart-donut", "chart-list", "professionalZia", "casualZia", "humorousZia", "sarcasticZia", "descriptiveZia", "narrativeZia",
    "reviewProcess", "imageValidation", "approvalProcess", "blueprint", "skype", "macrosuggestion", "workflowsuggestion", "earlyaccess", "beta",
    "topdownforecastType", "bottomupforecastType", "forecastType", "csvFileUpload", "callintelligence", "overthennow", "downthenover", "timer-colored",
    "timeLgIcon",
    // coloredIconsButApplyAllColorsClass
    "chat-conversation-colored", "mail-tracking-colored", "message-colored", "announcement-colored", "survey-responce-colored",
    "voiceofcustomer-plain", "attachment-document-plain", "bulb-reg", "users-group-plain"
];

// Second list: the icons the CRM icon catalog (crmUtilSvgIcon) shows with a "zcicn-<name>-colored" class or a
// "-colored" name. Added once as well (SEED = 2).
const CATALOG_COLORED_ICONS = [
    "leads", "contacts", "potentials", "products", "quotes", "salesorders", "purchaseorders", "invoices", "vendors", "solutions", "custom",
    "pricebooks", "campaigns", "cases", "accounts", "events", "new-report", "dashboards", "files", "newleads", "newcontacts", "newinvoices",
    "newaccounts", "newpotentials", "newvendors", "newusers", "newpricebooks", "newquotes", "newcalculator", "newapps", "newfiles", "newservices",
    "newevents", "newterritory", "newproducts", "newsalesorders", "newnotes", "newcampaigns", "newapprovals", "newcases", "newpurchaseorders",
    "newsolutions", "newtranslate", "newappointments", "newreports", "newcustommodule", "newsalesinbox", "newfeeds", "newdocuments", "newforecasts",
    "newsocial", "newprojects", "neworchestration", "newhome", "newactivities", "newvisits", "newcalls", "newtasks", "newvoiceofthecustomer",
    "newmessages", "newmicsenterprise", "newworkqueue", "reportinghierarchy", "localeinformation", "roles", "newwebtab", "newteammodule",
    "newbundles", "newzohobooks", "newzohoexpense", "newgoogleadwords", "newdesk", "newsubscriptions__s", "role-hierarchy", "announcement", "bulb",
    "bulb-reg-colored", "bulb-glow", "chat-conversation", "areachart", "linechart", "funnelchart", "treemapchart", "butterfly-chart", "sankey-chart",
    "heatmap-chart", "mobile", "folders-increased", "mail-envolope", "mail-tracking", "automatedemailtracking", "massemailtracking",
    "individualemailtracking", "message", "message-missed", "whatsappnew", "sms-notification", "survey-responce", "star-yellow-colored", "star-ai",
    "users-group", "listview", "expose-webform", "detailview", "tableview-colored", "expand-sm", "backstage", "takeAtour-colored",
    "nxtGenGift-colored", "nxtGenRefer-colored", "pending-colored", "widgets", "datasubjectrequest", "personaldata", "datasource",
    "dataprocessingbasis", "accessenabled", "twowayfoldersync", "createrecord", "sparkle", "convert", "call-webhooks", "color-palette", "tag",
    "component", "organization", "functions", "branch-hierarchy", "applet-icon", "next-gengroup", "zoho-cliq", "zoho-writer", "zoho-show",
    "zoho-sheet", "zoho-projects", "cliq-colored", "ziarecommendations", "writingassistant-lg", "competitornameszia", "alertnotificationzia",
    "tailormadesolutions", "buildcustomfunctions", "developinteractivewidgets", "optimizethemlpipeline", "salesrecommendationzia",
    "built-for-business", "unlock-customer-insights", "turn-model-results"
];
const SEED = 2; // a stored row remembers the lists it already got: seeded true/1 = the first, 2 = both

const bad = (message, status) => Object.assign(new Error(message), { status: status || 400 });

/** "zcicn-newsubscription__s" / "NewSubscription" → "newsubscription" */
const iconName = (n) => String(n || "").trim().toLowerCase().replace(/^zcicn-/, "").replace(/__s$/, "").slice(0, 120);
const slug = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
const sortNames = (list) => [...new Set(list.map(iconName).filter(Boolean))].sort();

function view(row) {
    return { id: row.id, name: row.name, options: !!row.options, colored: !!row.colored, builtin: !!row.builtin, names: sortNames(row.names || []) };
}

/** Category rows; the built-in Stroke icons category is described (not yet stored) until it is first changed. */
async function rows(db) {
    const all = await db.all(COLL);
    const cats = all.filter((r) => r.key === "category" && r.id);
    if (!cats.some((r) => r.id === STROKE_ID)) {
        const legacy = all.filter((r) => r.key === "stroke_icons").pop(); // the single list saved before categories
        cats.unshift({ key: "category", id: STROKE_ID, name: "Stroke icons", options: true, builtin: true,
            names: legacy && Array.isArray(legacy.names) ? legacy.names : DEFAULT_STROKE_ICONS, unsaved: true });
    }
    if (!cats.some((r) => r.id === COLORED_ID)) {
        cats.push({ key: "category", id: COLORED_ID, name: "Colored icons", options: false, colored: true, builtin: true, names: [...DEFAULT_COLORED_ICONS, ...CATALOG_COLORED_ICONS].map(iconName), seeded: SEED, unsaved: true });
    }
    // A Colored icons category saved before the CRM list existed gets the list once (kept with its next change).
    const colored = cats.find((r) => r.id === COLORED_ID);
    const had = colored ? (colored.seeded === true ? 1 : Number(colored.seeded) || 0) : SEED;
    if (had < SEED) {
        const add = [...(had < 1 ? DEFAULT_COLORED_ICONS : []), ...CATALOG_COLORED_ICONS].map(iconName);
        colored.names = [...new Set([...(colored.names || []), ...add])];
        colored.seeded = SEED;
    }
    return cats;
}

async function save(db, row, fields) {
    const next = { ...row, ...fields };
    delete next.unsaved;
    if (next.names) next.names = sortNames(next.names);
    if (row.unsaved || !row.ROWID) await db.insert(COLL, next);
    else await db.update(COLL, row.ROWID, next);
    return view(next);
}

async function list(req) {
    return (await rows(store.forRequest(req))).map(view).sort((a, b) => (b.builtin - a.builtin) || a.name.localeCompare(b.name));
}

/** Union of the icons in every category with the Size + Stroke width options. */
async function strokeIcons(req) {
    return sortNames((await list(req)).filter((c) => c.options).flatMap((c) => c.names));
}

async function find(db, id) {
    const row = (await rows(db)).find((r) => r.id === String(id));
    if (!row) throw bad("Category not found", 404);
    return row;
}

async function createCategory(req, { name, options, colored }) {
    const n = String(name || "").trim().slice(0, 40), id = slug(n);
    if (!id) throw bad("Category name required");
    const db = store.forRequest(req), all = await rows(db);
    if (all.some((r) => r.id === id || String(r.name).toLowerCase() === n.toLowerCase())) throw bad("A category with this name already exists", 409);
    return save(db, {}, { key: "category", id, name: n, options: !!options, colored: !!colored, builtin: false, names: [] });
}

async function updateCategory(req, id, { name, options, colored }) {
    const db = store.forRequest(req), row = await find(db, id), fields = {};
    if (name !== undefined) {
        const n = String(name || "").trim().slice(0, 40);
        if (!n) throw bad("Category name required");
        if ((await rows(db)).some((r) => r.id !== row.id && String(r.name).toLowerCase() === n.toLowerCase())) throw bad("A category with this name already exists", 409);
        fields.name = n;
    }
    if (options !== undefined) fields.options = !!options;
    if (colored !== undefined) fields.colored = !!colored;
    return save(db, row, fields);
}

async function deleteCategory(req, id) {
    const db = store.forRequest(req), row = await find(db, id);
    if (row.builtin) throw bad("A built-in category cannot be deleted");
    await db.remove(COLL, row.ROWID);
}

/** Add (enabled) or remove icons of one category. names: string | string[] */
async function setIcons(req, id, names, enabled) {
    const wanted = sortNames(Array.isArray(names) ? names : [names]);
    if (!wanted.length) throw bad("Icon name required");
    if (wanted.length > MAX_NAMES) throw bad("Too many icons in one change");
    const db = store.forRequest(req), row = await find(db, id);
    const set = new Set(sortNames(row.names || []));
    wanted.forEach((n) => (enabled ? set.add(n) : set.delete(n)));
    if (set.size > MAX_NAMES) throw bad(`A category holds at most ${MAX_NAMES} icons`);
    return save(db, row, { names: [...set] });
}

// ── colours of colored icons, and the admin's theme colour changes ─────────

const colorName = (n) => String(n || "").trim().replace(/^--zcicn-/, "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40);
const hexCode = (v) => { const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(String(v || "").trim()); return m ? "#" + m[1].toLowerCase() : ""; };
/** A slot's value: a colour code, or a theme colour name. "" when it is neither. */
const slotValue = (v) => hexCode(v) || (String(v || "").trim().startsWith("#") ? "" : colorName(v));

/** { iconColors: { name: { primary, … } }, themeColors: { name: "#hex" | "" } } */
async function colors(req) {
    const all = await store.forRequest(req).all(COLL), iconColors = {};
    all.filter((r) => r.key === "icon_colors" && r.name).forEach((r) => { iconColors[iconName(r.name)] = r.colors || {}; });
    const theme = all.filter((r) => r.key === "theme_colors").pop();
    return { iconColors, themeColors: (theme && theme.colors) || {} };
}

/** changes: { iconName: { primary: "pink", secondary: "#12aa67", … } | null }  (null = forget this icon's colours) */
async function setIconColors(req, changes) {
    const names = Object.keys(changes || {});
    if (!names.length) return;
    if (names.length > MAX_NAMES) throw bad("Too many icons in one change");
    const db = store.forRequest(req), all = (await db.all(COLL)).filter((r) => r.key === "icon_colors");
    for (const raw of names) {
        const name = iconName(raw), row = all.find((r) => iconName(r.name) === name), given = changes[raw];
        if (!name) continue;
        if (!given) { if (row) await db.remove(COLL, row.ROWID); continue; }
        const next = {};
        SLOTS.forEach((slot) => { const v = slotValue(given[slot]); if (v) next[slot] = v; });
        if (row) await db.update(COLL, row.ROWID, { ...row, colors: next });
        else await db.insert(COLL, { key: "icon_colors", name, colors: next });
    }
}

/** changes: { name: "#hex" | "" | null }  — "#hex" sets or adds a colour, "" removes it, null goes back to the built-in value. */
async function setThemeColors(req, changes) {
    const db = store.forRequest(req), row = (await db.all(COLL)).filter((r) => r.key === "theme_colors").pop();
    const next = { ...((row && row.colors) || {}) };
    Object.keys(changes || {}).forEach((raw) => {
        const name = colorName(raw), v = changes[raw];
        if (!name) return;
        if (v === null) { delete next[name]; return; }
        if (v === "") { next[name] = ""; return; }
        const hex = hexCode(v);
        if (!hex) throw bad(`"${v}" is not a colour code (use #rgb or #rrggbb)`);
        next[name] = hex;
    });
    if (Object.keys(next).length > MAX_THEME_COLORS) throw bad(`At most ${MAX_THEME_COLORS} theme colour changes`);
    if (row) await db.update(COLL, row.ROWID, { ...row, colors: next });
    else await db.insert(COLL, { key: "theme_colors", colors: next });
}

module.exports = { list, strokeIcons, createCategory, updateCategory, deleteCategory, setIcons, colors, setIconColors, setThemeColors,
    iconName, DEFAULT_STROKE_ICONS, STROKE_ID, COLORED_ID };
