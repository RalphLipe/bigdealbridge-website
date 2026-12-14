/*
 * Page logic for the Big Deal web front end, shared by
 *   BigDeal/web/bigdeal.html                       (stand-alone page)
 *   bigdealbridge-website/dealtournament/index.html (BigDealBridge.com page)
 *
 * Load bigdeal.js (the WebAssembly build) first, then this file, at the end of <body>.
 * The page must contain these element ids:
 *   f (form), count, first, formats (empty container), name, go (submit button), status
 * Optional: remember (checkbox) to let the user save their choices in localStorage.
 */
"use strict";

// name, description, default-checked, group (formats in the same group write the same file)
const FORMATS = [
  // Laid out two per row: Duplimate formats on the left, their "blind" variants on the right.
  ["pbn",      "Portable Bridge Notation", true],
  ["lin",      "BBO",                      false],
  ["dup",      "Duplimate",                true,  "dup"],
  ["dupblind", "Duplimate, no cards on screen", false, "dup"],
  ["dlm",      "New Duplimate",            false, "dlm"],
  ["dlmblind", "New Duplimate, no cards on screen", false, "dlm"],
  ["dge",      "DGE",                      false],
  ["bri",      "BRI",                      false],
  ["csv",      "Comma separated values",   false],
  ["ber",      "Bernasconi",               false],
  ["borel",    "Borel Hand Generator",     false],
  ["kops",     "Kops",                     false],
  ["cds",      "CDS",                      false],
];

const $ = id => document.getElementById(id);
const box = $("formats");
for (const [name, desc, on, group] of FORMATS) {
  const label = document.createElement("label");
  label.innerHTML = `<input type="checkbox" value="${name}"${on ? " checked" : ""}${group ? ` data-group="${group}"` : ""}> <span>${desc} <code>${name}</code></span>`;
  box.appendChild(label);
}
// Formats sharing a file extension cannot both be generated: make them mutually exclusive.
box.addEventListener("change", e => {
  const g = e.target.dataset.group;
  if (g && e.target.checked)
    for (const cb of box.querySelectorAll(`input[data-group="${g}"]`))
      if (cb !== e.target) cb.checked = false;
});

// ---- Remembered choices ----------------------------------------------------
// Opt-in: only if the page has a #remember checkbox and the user ticks it.
// Stored in this browser's localStorage; never sent anywhere.
const PREFS_KEY = "bigdeal.prefs.v1";
const rememberBox = $("remember");

function savePrefs() {
  if (!rememberBox || !rememberBox.checked) return;
  const prefs = {
    count: $("count").value,
    first: $("first").value,
    name: $("name").value,
    formats: [...box.querySelectorAll("input:checked")].map(cb => cb.value),
  };
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) { /* storage unavailable */ }
}

function forgetPrefs() {
  try { localStorage.removeItem(PREFS_KEY); } catch (e) { /* storage unavailable */ }
}

function loadPrefs() {
  if (!rememberBox) return;
  let prefs = null;
  try { prefs = JSON.parse(localStorage.getItem(PREFS_KEY)); } catch (e) { /* none or unreadable */ }
  if (!prefs || typeof prefs !== "object") return;
  rememberBox.checked = true;
  for (const id of ["count", "first", "name"])
    if (typeof prefs[id] === "string") $(id).value = prefs[id];
  if (Array.isArray(prefs.formats))
    for (const cb of box.querySelectorAll("input"))
      cb.checked = prefs.formats.includes(cb.value);
}

if (rememberBox) {
  loadPrefs();
  rememberBox.addEventListener("change", () => rememberBox.checked ? savePrefs() : forgetPrefs());
  // "change" bubbles up after the format-group handler above, so it sees the final state.
  $("f").addEventListener("change", e => { if (e.target !== rememberBox) savePrefs(); });
}

function setStatus(msg, isError) {
  $("status").textContent = msg;
  $("status").className = isError ? "error" : "";
}

// ---- Run Big Deal (a fresh WebAssembly instance per run) -----------------
async function runBigDeal({ count, first, formats, name }) {
  const log = [];
  const mod = await createBigDeal({
    print: s => log.push(s),
    printErr: s => log.push(s),
    // Big Deal only reads the keyboard if it lacks entropy; that must never happen here.
    stdin: () => { throw new Error("Big Deal asked for keyboard input"); },
  });
  const FS = mod.FS;
  FS.mkdir("/work");
  FS.chdir("/work");
  // Big Deal needs this file to exist, or it asks its first-run questions.
  // No owner line: the owner string only mattered when the random part could be weak;
  // here it is 320 bits from the browser's cryptographic RNG.
  FS.writeFile(".bigdealrc", "[BigDeal]\nformats=pbn\naskformats=no\n");

  const boards = first === 1 ? String(count) : `${first}-${first + count - 1}`;
  let rc;
  try {
    rc = mod.callMain(["-n", boards, "-p", name, "-f", formats.join(",")]);
  } catch (e) {
    rc = typeof e?.status === "number" ? e.status : (log.push(String(e)), -1);
  }
  const files = FS.readdir("/work")
    .filter(f => f.startsWith(name + "."))
    .map(f => ({ name: f, data: FS.readFile("/work/" + f) }));
  const messages = log.filter(l => l && !/^Big Deal version/.test(l));
  return { rc, files, messages };
}

// ---- Minimal ZIP writer (stored, no compression) -------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function makeZip(files) {
  const enc = new TextEncoder();
  const d = new Date();
  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const crc = crc32(f.data), size = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0, true);
    h.setUint16(8, 0, true); h.setUint16(10, dosTime, true); h.setUint16(12, dosDate, true);
    h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true);
    h.setUint16(26, nameBytes.length, true); h.setUint16(28, 0, true);
    parts.push(h, nameBytes, f.data);

    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true);
    c.setUint16(8, 0, true); c.setUint16(10, 0, true); c.setUint16(12, dosTime, true);
    c.setUint16(14, dosDate, true); c.setUint32(16, crc, true); c.setUint32(20, size, true);
    c.setUint32(24, size, true); c.setUint16(28, nameBytes.length, true);
    c.setUint32(42, offset, true);
    central.push(c, nameBytes);
    offset += 30 + nameBytes.length + size;
  }
  const cdSize = central.reduce((n, p) => n + p.byteLength, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true);
  e.setUint16(10, files.length, true); e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, e], { type: "application/zip" });
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---- Form ----------------------------------------------------------------
$("f").addEventListener("submit", async e => {
  e.preventDefault();
  const count = Number($("count").value), first = Number($("first").value);
  const formats = [...box.querySelectorAll("input:checked")].map(cb => cb.value);
  const name = $("name").value.trim();

  if (!Number.isInteger(count) || count < 1 || count > 100)
    return setStatus("Number of boards must be between 1 and 100.", true);
  if (!Number.isInteger(first) || first < 1)
    return setStatus("First board number must be 1 or more.", true);
  if (formats.length === 0) return setStatus("Choose at least one format.", true);
  if (formats.length > 10) return setStatus("Choose at most 10 formats.", true);
  if (!/^[A-Za-z0-9_-]{1,60}$/.test(name))
    return setStatus("File name may contain only letters, digits, - and _.", true);

  savePrefs();
  $("go").disabled = true;
  setStatus("Dealing…");
  try {
    const { rc, files, messages } = await runBigDeal({ count, first, formats, name });
    if (rc !== 0 || files.length === 0)
      return setStatus("Big Deal failed.\n" + messages.join("\n"), true);
    if (files.length === 1) {
      download(new Blob([files[0].data]), files[0].name);
    } else {
      download(makeZip(files), name + ".zip");
    }
    const last = first + count - 1;
    let msg = `Dealt boards ${first}–${last}: ${files.map(f => f.name).join(", ")}` +
              (files.length > 1 ? ` (in ${name}.zip)` : "") + ".";
    if (messages.length) msg += "\n" + messages.join("\n");
    setStatus(msg);
  } catch (err) {
    setStatus("Something went wrong: " + err.message, true);
  } finally {
    $("go").disabled = false;
  }
});

if (typeof createBigDeal === "function") {
  $("go").disabled = false;
  $("go").textContent = "Generate and download";
} else {
  setStatus("Could not load bigdeal.js.", true);
}
