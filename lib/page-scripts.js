"use strict";
/*
 * Functions that run *inside* the page. They are serialized with toString(),
 * so they must be self-contained (no closures over Node variables).
 */

/* Build the snapshot: page text + numbered interactive elements. */
function snapshot(opts) {
  const ROLES = new Set([
    "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch", "tab",
    "menuitem", "menuitemcheckbox", "menuitemradio", "option", "combobox", "listbox",
    "slider", "spinbutton", "treeitem", "gridcell",
  ]);
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

  const isInteractive = (el) => {
    const tag = el.tagName;
    if (tag === "A") return el.hasAttribute("href") || el.hasAttribute("onclick");
    if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || tag === "SUMMARY") return true;
    if (tag === "INPUT") return el.type !== "hidden";
    const role = el.getAttribute("role");
    if (role && ROLES.has(role)) return true;
    if (el.isContentEditable && !(el.parentElement && el.parentElement.isContentEditable)) return true;
    if (el.hasAttribute("onclick")) return true;
    const ti = el.getAttribute("tabindex");
    return ti !== null && ti !== "-1" && tag !== "BODY" && tag !== "HTML";
  };

  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      // Custom-styled checkboxes/radios are often 0x0 but work through their label.
      if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio") && el.labels) {
        return [...el.labels].some((l) => { const b = l.getBoundingClientRect(); return b.width > 0 && b.height > 0; });
      }
      return false;
    }
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none";
  };

  const accName = (el) => {
    const doc = el.ownerDocument;
    const al = clean(el.getAttribute("aria-label"));
    if (al) return al;
    const lb = el.getAttribute("aria-labelledby");
    if (lb) {
      const t = clean(lb.split(/\s+/).map((id) => { const x = doc.getElementById(id); return x ? x.innerText || x.textContent : ""; }).join(" "));
      if (t) return t;
    }
    const tag = el.tagName;
    const field = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
    if (field && el.labels && el.labels.length) {
      const t = clean([...el.labels].map((l) => l.innerText || l.textContent).join(" "));
      if (t) return t;
    }
    if (!field) {
      const t = clean(el.innerText || el.textContent);
      if (t) return t;
      const img = el.querySelector && el.querySelector("img[alt],svg[aria-label]");
      if (img) { const a = clean(img.getAttribute("alt") || img.getAttribute("aria-label")); if (a) return a; }
    }
    if (tag === "INPUT" && /^(submit|button|reset)$/.test(el.type) && el.value) return clean(el.value);
    return clean(el.getAttribute("placeholder") || el.getAttribute("title") || el.getAttribute("alt") || el.getAttribute("name") || "");
  };

  const roleOf = (el) => {
    const role = el.getAttribute("role");
    if (role && ROLES.has(role)) return role;
    const tag = el.tagName;
    if (tag === "A") return "link";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "SELECT") return el.multiple ? "listbox" : "select";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "INPUT") {
      const t = el.type;
      if (t === "checkbox" || t === "radio" || t === "file" || t === "color") return t;
      if (t === "range") return "slider";
      if (t === "submit" || t === "button" || t === "reset" || t === "image") return "button";
      return t === "text" ? "textbox" : `textbox[${t}]`;
    }
    if (el.isContentEditable) return "textbox[rich]";
    return tag.toLowerCase();
  };

  // Collect, piercing open shadow roots and same-origin iframes.
  const els = [];
  const walk = (root) => {
    const tw = (root.ownerDocument || root).createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      if (isInteractive(n) && isVisible(n)) els.push(n);
      if (n.shadowRoot) walk(n.shadowRoot);
      if (n.tagName === "IFRAME") { try { if (n.contentDocument && n.contentDocument.body) walk(n.contentDocument.body); } catch {} }
    }
  };
  if (document.body) walk(document.body);
  window.__reachRefs = els;

  const vh = window.innerHeight;
  const total = els.length;
  const limit = opts.maxElements > 0 ? opts.maxElements : Infinity;
  const items = [];
  for (let i = 0; i < total && items.length < limit; i++) {
    const el = els[i];
    const tag = el.tagName;
    const it = { ref: i, role: roleOf(el), name: cut(accName(el), 100) };
    if (tag === "A") {
      const raw = el.getAttribute("href") || "";
      let href = raw;
      try { const u = new URL(raw, location.href); href = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href; } catch {}
      if (href && !href.startsWith("javascript:")) it.href = cut(href, 120);
    }
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (el.type === "password") { if (el.value) it.value = "•••"; }
      else if (el.type !== "checkbox" && el.type !== "radio" && el.type !== "submit" && el.type !== "button" && el.value) it.value = cut(clean(el.value), 80);
    } else if (tag === "SELECT") {
      it.value = cut(clean([...el.selectedOptions].map((o) => o.text).join(", ")), 80);
      it.options = [...el.options].slice(0, 25).map((o) => cut(clean(o.text), 40));
      if (el.options.length > 25) it.options.push(`…+${el.options.length - 25}`);
    }
    const st = [];
    if (el.checked || el.getAttribute("aria-checked") === "true") st.push("checked");
    if (el.disabled || el.getAttribute("aria-disabled") === "true") st.push("disabled");
    if (el.getAttribute("aria-expanded") === "true") st.push("expanded");
    if (el.getAttribute("aria-selected") === "true") st.push("selected");
    if (el.required) st.push("required");
    if (el.ownerDocument === document) {
      const r = el.getBoundingClientRect();
      if (r.bottom < 0 || r.top > vh) st.push("offscreen");
    } else st.push("in-iframe");
    if (st.length) it.state = st;
    items.push(it);
  }

  let text = "";
  if (opts.maxText > 0 && document.body) {
    text = (document.body.innerText || "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    if (text.length > opts.maxText) text = text.slice(0, opts.maxText) + `\n… (${text.length - opts.maxText} more chars; use \`text\` for all)`;
  }
  const se = document.scrollingElement || document.documentElement;
  return {
    title: document.title,
    url: location.href,
    scroll: { y: Math.round(se.scrollTop), max: Math.max(0, Math.round(se.scrollHeight - se.clientHeight)) },
    text,
    items,
    total,
  };
}

/* Locate a ref'd element, scroll it into view, and report where to click it. */
function locate(ref) {
  const el = window.__reachRefs && window.__reachRefs[ref];
  if (!el || !el.isConnected) return { error: `no element with ref ${ref} (the page changed); run snapshot again` };
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const target = el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio") && el.getBoundingClientRect().width === 0 && el.labels && el.labels[0] ? el.labels[0] : el;
  const r = target.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const desc = (e) => {
    const lab = e.labels && e.labels.length ? [...e.labels].map((l) => l.innerText).join(" ") : "";
    const val = e.type === "checkbox" || e.type === "radio" || e.type === "password" ? "" : e.value;
    const t = String(e.getAttribute("aria-label") || lab || e.innerText || val || e.getAttribute("placeholder") || "").replace(/\s+/g, " ").trim().slice(0, 80);
    return `${e.tagName.toLowerCase()}${t ? ` "${t}"` : ""}`;
  };
  let hit = false, cover = null;
  if (target.ownerDocument === document && x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight) {
    const root = target.getRootNode();
    const top = (root.elementFromPoint ? root.elementFromPoint(x, y) : document.elementFromPoint(x, y));
    hit = !!top && (top === target || target.contains(top) || (top.shadowRoot && top.contains(target)));
    if (!hit && top) cover = desc(top);
  }
  return { x, y, hit, cover, desc: desc(el), disabled: !!el.disabled };
}

/* Synthetic click fallback (element covered, in an iframe, or off-viewport). */
function jsClick(ref) {
  const el = window.__reachRefs && window.__reachRefs[ref];
  if (!el || !el.isConnected) return false;
  el.click();
  return true;
}

/* Focus a field and (unless appending) clear it in a way frameworks notice. */
function prepareType(ref, append) {
  const el = window.__reachRefs && window.__reachRefs[ref];
  if (!el || !el.isConnected) return { error: `no element with ref ${ref} (the page changed); run snapshot again` };
  if (el.tagName === "SELECT") return { error: `ref ${ref} is a <select>; use: select ${ref} <option>` };
  const editable = el.isContentEditable || el.tagName === "TEXTAREA" ||
    (el.tagName === "INPUT" && !/^(checkbox|radio|button|submit|reset|image|file|range|color|hidden)$/.test(el.type)) ||
    /^(textbox|searchbox|combobox|spinbutton)$/.test(el.getAttribute("role") || "");
  if (!editable) return { error: `ref ${ref} is a ${el.tagName.toLowerCase()}${el.type ? `[${el.type}]` : ""}, not a text field; pick a textbox ref from snapshot` };
  el.scrollIntoView({ block: "center", behavior: "instant" });
  el.focus();
  const doc = el.ownerDocument;
  if (el.isContentEditable) {
    const sel = doc.getSelection();
    const range = doc.createRange();
    range.selectNodeContents(el);
    if (append) range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  } else if ("value" in el) {
    if (append) {
      try { const n = el.value.length; el.setSelectionRange(n, n); } catch {}
    } else if (el.value) {
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, "");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
  return { ok: true, tag: el.tagName.toLowerCase(), focused: doc.activeElement === el || el.contains(doc.activeElement) };
}

function readValue(ref) {
  const el = window.__reachRefs && window.__reachRefs[ref];
  if (!el || !el.isConnected) return null;
  if (el.type === "password") return el.value ? "•••" : "";
  const v = el.isContentEditable ? el.innerText : el.value;
  return String(v == null ? "" : v).slice(0, 200);
}

function selectOption(ref, wanted) {
  const el = window.__reachRefs && window.__reachRefs[ref];
  if (!el || !el.isConnected) return { error: `no element with ref ${ref} (the page changed); run snapshot again` };
  if (el.tagName !== "SELECT") return { error: `ref ${ref} is not a <select>; click it and pick the option from a fresh snapshot instead` };
  const norm = (s) => String(s).replace(/\s+/g, " ").trim().toLowerCase();
  const opts = [...el.options];
  const picked = [];
  for (const w of wanted) {
    const n = norm(w);
    const o = opts.find((o) => o.value === w) || opts.find((o) => norm(o.text) === n) || opts.find((o) => norm(o.text).includes(n));
    if (!o) return { error: `no option matching "${w}". Options: ${opts.map((o) => o.text.trim()).slice(0, 40).join(" | ")}` };
    picked.push(o);
  }
  if (!el.multiple) opts.forEach((o) => { o.selected = false; });
  picked.forEach((o) => { o.selected = true; });
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { ok: true, selected: picked.map((o) => o.text.trim()) };
}

function waitCheck(cond) {
  const body = document.body ? document.body.innerText : "";
  if (cond.selector) {
    let el = null;
    try { el = document.querySelector(cond.selector); } catch (e) { return { error: `bad selector: ${e.message}` }; }
    const vis = !!el && el.getClientRects().length > 0;
    return { met: cond.gone ? !vis : vis };
  }
  if (cond.text != null) {
    const has = body.toLowerCase().includes(String(cond.text).toLowerCase());
    return { met: cond.gone ? !has : has };
  }
  return { met: document.readyState === "complete" };
}

function scrollState() {
  const se = document.scrollingElement || document.documentElement;
  return { y: Math.round(se.scrollTop), max: Math.max(0, Math.round(se.scrollHeight - se.clientHeight)) };
}

function elementBox(ref) {
  const el = window.__reachRefs && window.__reachRefs[ref];
  if (!el || !el.isConnected) return null;
  el.scrollIntoView({ block: "center", behavior: "instant" });
  const r = el.getBoundingClientRect();
  return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: r.height };
}

const call = (fn, ...args) => `(${fn.toString()})(${args.map((a) => JSON.stringify(a === undefined ? null : a)).join(",")})`;

module.exports = { snapshot, locate, jsClick, prepareType, readValue, selectOption, waitCheck, scrollState, elementBox, call };
