// Komagumi runtime for the browser: plays one event (or a whole story) from compiled JSON and reports back to the host.
// No build step and no dependencies: load it with <script type="module">.
//
//   import { Komagumi } from "./komagumi-runtime.js";
//   const kg = await Komagumi.load("events.compiled.json", { root: document.getElementById("overlay") });
//   const run = kg.play("evt_gate_guard", { vars: { gold: 120 }, frame: { x: 0, y: 0, w: 1280, h: 400 } });
//   run.on("signal", (name, args, done) => { ...; done(); });
//   const { result, vars, skipped } = await run.finished;
//
// The host decides what "advance" means (click, gamepad button, auto) and calls run.advance().
// See SPEC.md chapter 8.5 for the whole host API. The Godot runtime follows the same API.

const SVG = "http://www.w3.org/2000/svg";
const BALLOON_INK = {
  lead: { fill: "#ffffff", stroke: "#111111", width: 5, ink: "#111111" },
  normal: { fill: "#ffffff", stroke: "#111111", width: 3, ink: "#111111" },
  monologue: { fill: "#f6f0e2", stroke: "#3a3226", width: 2, ink: "#2a2318" },
  thought: { fill: "#ffffff", stroke: "#555555", width: 3, ink: "#222222" },
  shout: { fill: "#ffffff", stroke: "#111111", width: 4, ink: "#111111", weight: 800 },
  tremble: { fill: "#eef3ff", stroke: "#334466", width: 3, ink: "#1d2a44" },
  narration: { fill: "rgba(10,10,14,0.78)", stroke: "rgba(255,255,255,0.35)", width: 1.5, ink: "#f4f4f4" },
};
const FONT_FAMILY = `"Hiragino Kaku Gothic ProN","Noto Sans JP","Yu Gothic",sans-serif`;

// ---------- small helpers ----------

const el = (name, attrs = {}, parent) => {
  const n = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.setAttribute(k, String(v));
  if (parent) parent.appendChild(n);
  return n;
};
const hue = (s) => [...s].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 360, 7);
const ease = {
  linear: (t) => t,
  easeIn: (t) => t * t,
  easeOut: (t) => 1 - (1 - t) * (1 - t),
  easeInOut: (t) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2),
};
const lerp = (a, b, t) => a + (b - a) * t;

// ---------- expressions (SPEC 8.3) ----------

const TOKEN = /\s*(?:(\d+)|('[^']*'|"[^"]*")|(true|false)\b|([a-z_][a-z0-9_]*)|(&&|\|\||==|!=|<=|>=|[<>!()]))/y;

export function evalExpr(src, vars) {
  const toks = [];
  TOKEN.lastIndex = 0;
  const s = src.trim();
  while (TOKEN.lastIndex < s.length) {
    const start = TOKEN.lastIndex;
    const m = TOKEN.exec(s);
    if (!m || TOKEN.lastIndex === start) throw new Error(`bad expression: ${src}`);
    if (m[1]) toks.push({ v: Number(m[1]) });
    else if (m[2]) toks.push({ v: m[2].slice(1, -1) });
    else if (m[3]) toks.push({ v: m[3] === "true" });
    else if (m[4]) toks.push({ name: m[4] });
    else toks.push({ op: m[5] });
  }
  let i = 0;
  const peek = () => toks[i]?.op;
  const primary = () => {
    const t = toks[i++];
    if (!t) throw new Error(`bad expression: ${src}`);
    if (t.op === "!") return !primary();
    if (t.op === "(") { const v = or(); i++; return v; }
    if (t.name) return vars[t.name];
    return t.v;
  };
  const cmp = () => {
    const a = primary();
    const op = peek();
    if (!["==", "!=", "<", "<=", ">", ">="].includes(op)) return a;
    i++;
    const b = primary();
    return op === "==" ? a === b : op === "!=" ? a !== b : op === "<" ? a < b : op === "<=" ? a <= b : op === ">" ? a > b : a >= b;
  };
  const and = () => { let a = cmp(); while (peek() === "&&") { i++; const b = cmp(); a = a && b; } return a; };
  const or = () => { let a = and(); while (peek() === "||") { i++; const b = and(); a = a || b; } return a; };
  return Boolean(or());
}

export const interpolate = (text, vars) => text.replace(/\{([a-z_][a-z0-9_]*)\}/g, (_, k) => (vars[k] ?? "").toString());

// Simple wrap for balloons whose text has {var} slots (the core pre-wraps every other balloon).
const NO_START = new Set([..."、。，．・：；？！ー―…‥）」』】〕〉》｝］)]},.!?ぁぃぅぇぉっゃゅょァィゥェォッャュョ"]);
const cw = (ch) => { const c = ch.codePointAt(0); return c < 0x20 ? 0 : c < 0x7f ? (ch === " " ? 0.3 : 0.55) : c >= 0xff61 && c <= 0xff9f ? 0.5 : 1; };
export function wrapSimple(text, maxEm) {
  const out = [];
  for (const para of text.split("\n")) {
    let line = "", w = 0;
    for (const ch of para) {
      const x = cw(ch);
      if (w + x > maxEm + 0.01 && line && !NO_START.has(ch)) { out.push(line); line = ""; w = 0; }
      line += ch; w += x;
    }
    out.push(line);
  }
  return out;
}

// ---------- the runtime ----------

export class Komagumi {
  /** Fetch compiled JSON and create a runtime. Asset paths are resolved against the JSON's folder. */
  static async load(url, opts = {}) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Komagumi: cannot load ${url} (${res.status})`);
    const base = opts.assetBase ?? new URL(".", new URL(url, location.href)).href;
    return new Komagumi(await res.json(), { ...opts, assetBase: base });
  }

  constructor(compiled, opts = {}) {
    if (compiled.format !== "komagumi-compiled") throw new Error("Komagumi: not a compiled file");
    this.c = compiled;
    this.root = opts.root ?? document.body;
    this.assetBase = opts.assetBase ?? "";
    this.scenes = new Map(compiled.scenes.map((s) => [s.id, s]));
    this.order = compiled.scenes.map((s) => s.id);
    this.flow = compiled.flow ?? "story";
    this.entries = compiled.entries ?? [this.order[0]];
    this.current = null;
    if (getComputedStyle(this.root).position === "static") this.root.style.position = "relative";
  }

  /** Initial variable values: declared defaults, overwritten by what the host passes. */
  initialVars(given = {}) {
    const v = {};
    for (const d of this.c.vars ?? []) v[d.id] = d.default ?? (d.type === "bool" ? false : d.type === "int" ? 0 : "");
    return Object.assign(v, given);
  }

  /** Start an event (events flow) or the story (story flow: pass nothing or the first scene id). */
  play(entryId = this.entries[0], opts = {}) {
    if (!this.scenes.has(entryId)) throw new Error(`Komagumi: no scene ${entryId}`);
    if (this.current && !this.current.done) this.current.stop();
    this.current = new Run(this, entryId, opts);
    this.current.start();
    return this.current;
  }

  /** Resume from run.snapshot(): replays the same path instantly, then continues normally. */
  restore(snap, opts = {}) {
    if (this.current && !this.current.done) this.current.stop();
    this.current = new Run(this, snap.entry, { ...opts, vars: snap.startVars, replay: snap });
    this.current.start();
    return this.current;
  }

  assetUrl(id) {
    const f = this.c.assets?.[id]?.file;
    return f ? new URL(f, this.assetBase || location.href).href : null;
  }
}

class Run {
  constructor(engine, entryId, opts) {
    this.engine = engine;
    this.entryId = entryId;
    const sc = engine.scenes.get(entryId);
    this.entry = sc.entry ?? { mode: "cutscene", frame: { backdrop: "opaque", dim: 0.5 }, skippable: true };
    this.mode = opts.mode ?? this.entry.mode;
    this.advanceMode = opts.advance ?? (this.mode === "bark" ? "auto" : "input");
    this.audio = opts.audio ?? "komagumi";
    this.speed = opts.speed ?? 1;
    this.startVars = engine.initialVars(opts.vars);
    this.vars = { ...this.startVars };
    this.handlers = {};
    this.trace = [];              // choice indexes taken, for snapshot/restore
    this.objects = new Map();     // id -> { g, rect, kind, opacity, scale }
    this.tweens = [];
    this.persistent = new Map();  // overlay effects that stay until clearOverlay
    this.done = false;
    this.paused = false;
    this.skipping = false;
    this.replay = opts.replay ?? null;
    this.finished = new Promise((r) => (this._resolve = r));
    this._buildDom(opts.frame);
  }

  // ----- host API -----
  on(name, fn) { (this.handlers[name] ??= []).push(fn); return this; }
  advance() {
    if (this.done || this.paused || this.skipping) return;
    if (this.state === "anim") this._fastForward();
    else if (this.state === "click") this._nextBeat();
  }
  choose(index) {
    if (this.state !== "choice") return;
    const opt = this.choiceOpts[index];
    if (!opt) return;
    this.trace.push(index);
    this._takeOption(opt);
  }
  skip() {
    if (this.done || !this.entry.skippable) return false;
    this.skipping = true;
    this.state = "skipping";
    let guard = 0;
    while (!this.done && guard++ < 10000) this._stepInstant();
    return true;
  }
  /** "input" waits for advance(); "auto" moves on by itself after each beat's autoAfter. */
  setAdvance(mode) { this.advanceMode = mode; if (this.state === "click") this.wait = this.beat?.autoAfter ?? 1000; }
  pause() { this.paused = true; }
  resume() {
    if (this.paused) { this.paused = false; this.last = performance.now(); }
    else if (this.state === "host") this._hostDone();
  }
  stop() { this._finish(null, false, true); }
  snapshot() {
    return { entry: this.entryId, startVars: this.startVars, trace: [...this.trace], scene: this.sceneId, beat: this.beatIndex, vars: { ...this.vars } };
  }

  // ----- events to the host -----
  emit(name, ...args) {
    for (const fn of this.handlers[name] ?? []) {
      try { fn(...args); } catch (e) { console.error(e); }
    }
  }

  // ----- DOM -----
  _buildDom(frame) {
    const { width: W, height: H } = this.engine.c.stage;
    this.W = W; this.H = H;
    const host = document.createElement("div");
    host.className = "komagumi-run";
    Object.assign(host.style, { position: "absolute", inset: "0", pointerEvents: this.mode === "bark" ? "none" : "auto", overflow: "hidden" });
    const bd = this.entry.frame.backdrop;
    if (bd === "dim") host.style.background = `rgba(0,0,0,${this.entry.frame.dim})`;
    if (bd === "opaque") host.style.background = "#000";
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "xMidYMid meet" });
    Object.assign(svg.style, { position: "absolute", display: "block", userSelect: "none", fontFamily: FONT_FAMILY });
    if (frame) Object.assign(svg.style, { left: `${frame.x}px`, top: `${frame.y}px`, width: `${frame.w}px`, height: `${frame.h}px` });
    else Object.assign(svg.style, { left: "0", top: "0", width: "100%", height: "100%" });
    host.appendChild(svg);
    this.stage = el("g", {}, svg);
    this.layers = {
      bg: el("g", {}, this.stage),
      panel: el("g", {}, this.stage),
      balloon: el("g", {}, this.stage),
      overlay: el("g", {}, this.stage),
      choice: el("g", {}, svg),
    };
    if (bd === "opaque") el("rect", { width: W, height: H, fill: "#000" }, this.layers.bg);
    this.host = host;
    this.svg = svg;
    this.engine.root.appendChild(host);
    if (this.mode !== "bark") host.addEventListener("pointerdown", (e) => { if (e.button === 0 && !e.target.closest?.("[data-choice]")) this.advance(); });
  }

  // ----- scene / beat flow -----
  start() {
    this.last = performance.now();
    this._enterScene(this.entryId);
    if (this.replay) this._doReplay();
    const tick = (now) => {
      if (this.done) return;
      const dt = this.paused ? 0 : (now - this.last) * this.speed;
      this.last = now;
      this._update(dt);
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  _doReplay() {
    const r = this.replay;
    this.replay = null;
    this.skipping = true;
    this.silent = true;
    const choices = [...r.trace];
    this.trace = [];
    let guard = 0;
    while (!this.done && guard++ < 10000 && !(this.sceneId === r.scene && this.beatIndex >= r.beat)) {
      if (this.state === "choice") { const i = choices.shift() ?? 0; this.trace.push(i); this._takeOption(this.choiceOpts[i]); continue; }
      this._stepInstant(true);
    }
    this.skipping = false;
    this.silent = false;
    this._completeTweens();
    if (!this.done) this._startBeat(this.beatIndex);
  }

  _enterScene(id) {
    const sc = this.engine.scenes.get(id);
    if (!sc) { console.warn(`Komagumi: unknown scene ${id}`); this._finish(null); return; }
    this.sceneId = id;
    this.scene = sc;
    this._setTheme(sc.theme);
    this.emit("scene", id);
    this._startBeat(0);
  }

  _startBeat(i) {
    this.beatIndex = i;
    this.beat = this.scene.beats[i];
    this.t = 0;
    this.opIndex = 0;
    this.ops = this.beat ? [...this.beat.ops].sort((a, b) => a.at - b.at) : [];
    this.hostPending = false;
    this.jumped = false;
    this.state = this.beat ? "anim" : "end";
    if (!this.beat) this._sceneEnd();
  }

  _nextBeat() {
    if (this.done) return;
    if (this.beatIndex + 1 < this.scene.beats.length) this._startBeat(this.beatIndex + 1);
    else this._sceneEnd();
  }

  _sceneEnd() {
    if (this.done) return;
    if (this.engine.flow === "story") {
      const idx = this.engine.order.indexOf(this.sceneId);
      const nxt = this.engine.order[idx + 1];
      if (nxt) return this._enterScene(nxt);
    }
    this._finish(null);
  }

  _jump(id) {
    this._enterScene(id);
    this.jumped = true;   // tells the op loop that the beat it was running is gone
  }

  _update(dt) {
    this._runTweens(dt);
    if (this.done || this.skipping) return;
    if (this.state === "anim") {
      this.t += dt;
      this._runOps(this.t);
      if (this.jumped) { this.jumped = false; return; }
      if (this.state !== "anim") return;
      if (this.opIndex >= this.ops.length && this.t >= this.beat.length) this._beatAnimDone();
    } else if (this.state === "click" && this.advanceMode === "auto") {
      this.wait -= dt;
      if (this.wait <= 0) this._nextBeat();
    }
  }

  _runOps(t, instant = false) {
    while (this.opIndex < this.ops.length && (instant || this.ops[this.opIndex].at <= t)) {
      const op = this.ops[this.opIndex++];
      const scene = this.sceneId;
      this._exec(op, instant);
      if (this.done || this.sceneId !== scene || this.state === "choice" || this.jumped) return;
    }
  }

  _beatAnimDone() {
    if (this.hostPending) { this.state = "host"; return; }
    if (this.beat.waitClick) {
      this.state = "click";
      this.wait = this.beat.autoAfter ?? 1000;
      this.emit("waiting", { scene: this.sceneId, beat: this.beatIndex });
    } else this._nextBeat();
  }

  _fastForward() {
    this._runOps(Infinity, false);
    if (this.jumped || this.state !== "anim") { this.jumped = false; this._completeTweens(); return; }
    this.t = this.beat.length;
    this._completeTweens();
    this._beatAnimDone();
  }

  // Process the current beat with no time and no waiting (skip and restore).
  _stepInstant(replaying = false) {
    if (this.state === "choice") {
      const opts = this.choiceOpts;
      const pick = opts.findIndex((o) => o.skipDefault);
      const i = pick >= 0 ? pick : 0;
      this.trace.push(i);
      this._takeOption(opts[i]);
      return;
    }
    if (this.state === "anim") {
      this._runOps(Infinity, true);
      this._completeTweens();
      if (this.done || this.jumped || this.state !== "anim") { this.jumped = false; return; }
    }
    if (this.state === "end") return;
    if (!replaying || this.state !== "choice") this._nextBeat();
  }

  _hostDone() {
    if (!this.hostPending) return;
    this.hostPending = false;
    if (this.state === "host") {
      if (this.beat.waitClick) { this.state = "click"; this.wait = this.beat.autoAfter; }
      else this._nextBeat();
    }
  }

  _finish(result, skipped = this.skipping, quiet = false) {
    if (this.done) return;
    this.done = true;
    this.state = "done";
    this.host.remove();
    const out = { result: result ?? null, vars: { ...this.vars }, skipped: !!skipped };
    if (!quiet) this.emit("finished", out);
    this._resolve(out);
  }

  // ----- ops -----
  _exec(op, instant) {
    const dur = instant ? 0 : op.dur;
    switch (op.op) {
      case "background": return this._background(op, dur);
      case "show": return op.kind === "panel" ? this._showPanel(op, dur) : op.kind === "balloon" ? this._showBalloon(op, dur, instant) : this._showText(op, dur);
      case "hide": return this._hide(op, dur);
      case "move": return this._move(op, dur);
      case "effect": return this._effect(op, dur);
      case "theme": return this._setTheme(op.theme);
      case "sound":
        if (this.silent) return;
        if (this.audio === "host") return this.emit("signal", "sound", { channel: op.channel, op: op.verb, asset: op.asset, fade: op.fade, volume: op.volume }, () => {});
        this.emit("sound", op);
        return this._sound(op);
      case "set": {
        const v = "add" in op ? (this.vars[op.var] ?? 0) + op.add : op.value;
        this.vars[op.var] = v;
        if (!this.silent) this.emit("var", op.var, v);
        return;
      }
      case "branch": {
        const ok = evalExpr(op.if, this.vars);
        if (ok) return this._jump(op.then);
        if (op.else) return this._jump(op.else);
        return;
      }
      case "signal": {
        if (this.silent) return;
        if (this.skipping) {
          if (op.onSkip !== "drop") this.emit("signal", op.name, op.args, () => {}, { skipped: true });
          return;
        }
        if (op.wait) this.hostPending = true;
        let called = false;
        this.emit("signal", op.name, op.args, () => { if (!called) { called = true; this._hostDone(); } }, { skipped: false });
        if (op.wait && !(this.handlers.signal ?? []).length) this.hostPending = false;
        return;
      }
      case "choice": return this._choice(op);
      case "goto": return this._jump(op.scene);
      case "end": return this._finish(op.result ?? null);
    }
  }

  _setTheme(theme) {
    this.theme = theme;
    const f = theme === "flashback" ? "sepia(0.75) saturate(0.7) brightness(1.05)" : "";
    this.layers.panel.style.filter = f;
    this.layers.bg.style.filter = f;
  }

  _imageOrPlaceholder(parent, assetId, r) {
    const url = this.engine.assetUrl(assetId);
    // focus "top" (person shots): when the image is cut to fit the panel, keep the head instead of the middle
    const top = this.engine.c.assets?.[assetId]?.focus === "top";
    if (url) el("image", { href: url, x: r.x, y: r.y, width: r.w, height: r.h, preserveAspectRatio: top ? "xMidYMin slice" : "xMidYMid slice" }, parent);
    else {
      el("rect", { x: r.x, y: r.y, width: r.w, height: r.h, fill: `hsl(${hue(assetId)},32%,48%)` }, parent);
      const t = el("text", { x: r.x + 14, y: r.y + 38, "font-size": 26, fill: "#fff", opacity: 0.85 }, parent);
      t.textContent = assetId;
    }
  }

  _background(op, dur) {
    const g = el("g", { opacity: 0 }, this.layers.bg);
    if (op.color) el("rect", { width: this.W, height: this.H, fill: op.color }, g);
    else this._imageOrPlaceholder(g, op.asset, { x: 0, y: 0, w: this.W, h: this.H });
    const old = [...this.layers.bg.children].filter((n) => n !== g);
    this._tween(dur, (k) => g.setAttribute("opacity", k), () => old.forEach((n) => n.remove()));
  }

  _register(op, g, extra = {}) {
    this.objects.get(op.id)?.g.remove();
    const o = { g, rect: { ...op.rect }, kind: op.kind, opacity: op.opacity ?? 1, scale: 1, ...extra };
    this.objects.set(op.id, o);
    return o;
  }

  _applyTransform(o) {
    const r = o.rect, b = o.base;
    const sx = (r.w / b.w) * o.scale, sy = (r.h / b.h) * o.scale;
    const cx = r.x + r.w / 2, cy = r.y + r.h / 2;
    const bx = b.x + b.w / 2, by = b.y + b.h / 2;
    const d = o.anim ?? { dx: 0, dy: 0, sx: 1, sy: 1 };
    o.g.setAttribute("transform", `translate(${cx + d.dx} ${cy + d.dy}) scale(${sx * d.sx} ${sy * d.sy}) translate(${-bx} ${-by})`);
    o.g.setAttribute("opacity", (o.opacity * (o.fade ?? 1)).toFixed(3));
  }

  _enterTransition(o, tr, dur) {
    const type = tr?.type ?? "fade";
    const e = ease[tr?.easing ?? "easeOut"] ?? ease.easeOut;
    const r = o.rect;
    let from = { dx: 0, dy: 0, sx: 1, sy: 1, fade: 0 };
    if (type === "slide") {
      const dist = { left: -(r.x + r.w), right: this.W - r.x, top: -(r.y + r.h), bottom: this.H - r.y }[tr.from ?? "left"];
      from = { ...from, fade: 1, [tr.from === "top" || tr.from === "bottom" ? "dy" : "dx"]: dist };
    } else if (type === "cutin") from = { ...from, sy: 0.02, fade: 1 };
    else if (type === "slit") from = { ...from, sx: 0.02, fade: 1 };
    else if (type === "scale") from = { ...from, sx: 0.6, sy: 0.6 };
    else if (type === "none") from = { dx: 0, dy: 0, sx: 1, sy: 1, fade: 1 };
    this._tween(dur, (k) => {
      const q = e(k);
      o.anim = { dx: lerp(from.dx, 0, q), dy: lerp(from.dy, 0, q), sx: lerp(from.sx, 1, q), sy: lerp(from.sy, 1, q) };
      o.fade = lerp(from.fade, 1, q);
      this._applyTransform(o);
    });
  }

  _showPanel(op, dur) {
    const r = op.rect;
    const g = el("g", {}, this.layers.panel);
    g.dataset.z = op.z;
    if (op.blend && op.blend !== "normal") g.style.mixBlendMode = op.blend === "add" ? "plus-lighter" : op.blend;
    this._imageOrPlaceholder(g, op.asset, r);
    el("rect", { x: r.x, y: r.y, width: r.w, height: r.h, fill: "none", stroke: "#111", "stroke-width": 5 }, g);
    this._zSort(this.layers.panel, g);
    const o = this._register(op, g, { base: { ...r } });
    this._enterTransition(o, op.transition, dur);
  }

  _showText(op, dur) {
    const r = op.rect;
    const g = el("g", {}, this.layers.balloon);
    g.dataset.z = op.z;
    const t = el("text", {
      x: r.x + r.w / 2, y: r.y + r.h * 0.76, "font-size": r.h * 0.8, "text-anchor": "middle", "font-weight": 900,
      fill: "#fff", stroke: "#000", "stroke-width": r.h * 0.06, "paint-order": "stroke",
      transform: `rotate(${op.rotation ?? 0} ${r.x + r.w / 2} ${r.y + r.h / 2})`,
    }, g);
    t.textContent = op.text;
    this._zSort(this.layers.balloon, g);
    const o = this._register(op, g, { base: { ...r } });
    this._enterTransition(o, op.transition ?? { type: "scale" }, dur);
    // a sound word jolts the panels as it lands
    if (dur > 0 && (op.style ?? "impact") === "impact") this._tween(1, () => {}, () => this._shake(0.45, 380), dur);
  }

  _showBalloon(op, dur, instant) {
    const geo = op.geometry;
    const ink = BALLOON_INK[op.style] ?? BALLOON_INK.normal;
    const g = el("g", {}, this.layers.balloon);
    g.dataset.z = op.z;
    for (const b of geo.bubbles ?? []) el("circle", { cx: b.x, cy: b.y, r: b.r, fill: ink.fill, stroke: ink.stroke, "stroke-width": ink.width }, g);
    el("polygon", { points: geo.outline.map((p) => `${p.x},${p.y}`).join(" "), fill: ink.fill, stroke: ink.stroke, "stroke-width": ink.width, "stroke-linejoin": "round" }, g);
    const text = op.template ? interpolate(op.text, this.vars) : op.text;
    let lines = geo.lines;
    let tr = geo.textRect;
    if (op.template) {
      const maxEm = Math.max(1, Math.floor(tr.w / geo.fontSize + 0.05));
      lines = wrapSimple(text, maxEm);
      const w = Math.max(...lines.map((l) => [...l].reduce((a, ch) => a + cw(ch), 0))) * geo.fontSize;
      const h = lines.length * geo.lineHeight;
      const cx = tr.x + tr.w / 2, cy = tr.y + tr.h / 2;
      tr = { x: cx - w / 2, y: cy - h / 2, w, h };
    }
    const spans = lines.map((l, i) => {
      const t = el("text", { x: tr.x, y: tr.y + geo.lineHeight * i + geo.fontSize * 0.92, "font-size": geo.fontSize, fill: ink.ink, "font-weight": ink.weight ?? 500 }, g);
      return { node: t, full: l };
    });
    this._zSort(this.layers.balloon, g);
    const o = this._register(op, g, { base: { ...op.rect } });
    if (!this.silent) this.emit("line", { id: op.id, speaker: op.speaker, speakerName: op.speakerName, style: op.style, text });
    // open: pop from 70% size, then type the characters
    const open = instant ? 0 : op.openDur ?? 180;
    this._tween(open, (k) => {
      const q = ease.easeOut(k);
      o.anim = { dx: 0, dy: 0, sx: lerp(0.7, 1, q), sy: lerp(0.7, 1, q) };
      o.fade = q;
      this._applyTransform(o);
    });
    const total = spans.reduce((a, s) => a + [...s.full].length, 0);
    const typeDur = instant ? 0 : Math.max(0, dur - open);
    const setChars = (n) => {
      let left = n;
      for (const s of spans) {
        const chars = [...s.full];
        s.node.textContent = chars.slice(0, Math.max(0, Math.min(chars.length, left))).join("");
        left -= chars.length;
      }
    };
    setChars(0);
    this._tween(typeDur, (k) => setChars(Math.round(total * k)), null, open);
  }

  _hide(op, dur) {
    const o = this.objects.get(op.id);
    if (!o) return;
    this.objects.delete(op.id);
    const start = o.fade ?? 1;
    this._tween(dur, (k) => { o.fade = start * (1 - k); this._applyTransform(o); }, () => o.g.remove());
  }

  _move(op, dur) {
    const o = this.objects.get(op.id);
    if (!o) return;
    const from = { ...o.rect, scale: o.scale, opacity: o.opacity };
    const to = { ...op.rect, scale: op.scale ?? 1, opacity: op.opacity ?? o.opacity };
    const e = ease[op.easing] ?? ease.easeInOut;
    this._tween(dur, (k) => {
      const q = e(k);
      o.rect = { x: lerp(from.x, to.x, q), y: lerp(from.y, to.y, q), w: lerp(from.w, to.w, q), h: lerp(from.h, to.h, q) };
      o.scale = lerp(from.scale, to.scale, q);
      o.opacity = lerp(from.opacity, to.opacity, q);
      this._applyTransform(o);
    });
  }

  _effect(op, dur) {
    const W = this.W, H = this.H;
    switch (op.type) {
      case "shake": return this._shake(op.intensity ?? 0.5, dur);
      case "flash": {
        const r = el("rect", { width: W, height: H, fill: "#fff", opacity: 1 }, this.layers.overlay);
        this._tween(dur, (k) => r.setAttribute("opacity", 1 - k), () => r.remove());
        return;
      }
      case "whiteout":
      case "blackout": {
        const r = el("rect", { width: W, height: H, fill: op.type === "whiteout" ? "#fff" : "#000", opacity: 0 }, this.layers.overlay);
        this.persistent.set(op.type, r);
        this._tween(dur, (k) => r.setAttribute("opacity", k));
        return;
      }
      case "alertGrid": {
        const g = el("g", { opacity: 0 }, this.layers.overlay);
        el("rect", { width: W, height: H, fill: "rgba(200,0,0,0.18)" }, g);
        for (let x = 0; x <= W; x += 80) el("line", { x1: x, y1: 0, x2: x, y2: H, stroke: "rgba(255,40,40,0.35)", "stroke-width": 2 }, g);
        for (let y = 0; y <= H; y += 80) el("line", { x1: 0, y1: y, x2: W, y2: y, stroke: "rgba(255,40,40,0.35)", "stroke-width": 2 }, g);
        this.persistent.set("alertGrid", g);
        this._tween(dur, (k) => g.setAttribute("opacity", k));
        return;
      }
      case "clearOverlay": {
        const nodes = [...this.persistent.values()];
        this.persistent.clear();
        this._tween(dur, (k) => nodes.forEach((n) => n.setAttribute("opacity", 1 - k)), () => nodes.forEach((n) => n.remove()));
        return;
      }
    }
  }

  /**
   * Shake the pictures, not the words: the background and each panel jolt on their own seeded random walk, balloons
   * stay readable. CSS translate leaves each panel's own transform attribute alone.
   */
  _shake(intensity, dur) {
    const amp = 40 * intensity;
    const els = [this.layers.bg, ...this.layers.panel.children];
    const walks = els.map((n, i) => {
      let seed = 7 + i * 101;
      return () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    });
    this._tween(dur, (k) => {
      const a = amp * (1 - k) ** 2;
      els.forEach((n, i) => { n.style.translate = k >= 1 ? "" : `${(walks[i]() * a).toFixed(1)}px ${(walks[i]() * a).toFixed(1)}px`; });
    });
  }

  _sound(op) {
    this.audioCh ??= {};
    const cur = this.audioCh[op.channel];
    if (op.verb === "stop") { cur?.pause(); delete this.audioCh[op.channel]; return; }
    const url = this.engine.assetUrl(op.asset);
    if (!url) return;
    if (op.channel === "bgm" && cur) cur.pause();
    const a = new Audio(url);
    a.volume = op.volume ?? 1;
    a.loop = op.channel === "bgm";
    a.play().catch(() => {});
    this.audioCh[op.channel] = a;
  }

  _choice(op) {
    const opts = op.options.filter((o) => !o.if || evalExpr(o.if, this.vars));
    this.choiceOpts = opts.length ? opts : op.options.slice(0, 1);
    this.state = "choice";
    if (this.skipping) return;
    this.emit("choice", this.choiceOpts.map((o) => interpolate(o.text, this.vars)));
    this.layers.panel.style.opacity = "0.45";
    this.layers.balloon.style.opacity = "0.45";
    const L = this.layers.choice;
    const w = this.W * 0.42, h = this.H * 0.085, gap = h * 0.35;
    const y0 = this.H / 2 - (this.choiceOpts.length * (h + gap) - gap) / 2;
    const t0 = performance.now();
    this.choiceOpts.forEach((o, i) => {
      const outer = el("g", { "data-choice": i, style: "cursor:pointer" }, L);
      const g = el("g", { opacity: 0 }, outer);
      const y = y0 + i * (h + gap);
      el("rect", { x: (this.W - w) / 2, y, width: w, height: h, rx: h / 2, fill: "rgba(16,16,22,0.88)", stroke: "#f2f2f2", "stroke-width": 3 }, g);
      const t = el("text", { x: this.W / 2, y: y + h * 0.62, "text-anchor": "middle", "font-size": h * 0.42, fill: "#fff" }, g);
      t.textContent = interpolate(o.text, this.vars);
      outer.addEventListener("pointerdown", (e) => { e.stopPropagation(); this.choose(i); });
      // drift up into place, then bob gently, each option on its own rhythm
      const phase = i * 1.7, delay = i * 140, cx = this.W / 2, cy = y + h / 2;
      const frame = (now) => {
        if (!g.isConnected) return;
        const appear = Math.min(1, Math.max(0, (now - t0 - delay) / 600));
        const q = 1 - (1 - appear) ** 3, s = (now - t0) / 1000;
        const dy = (1 - q) * 28 + Math.sin(s * 1.6 + phase) * 6, dx = Math.sin(s * 0.9 + phase * 1.3) * 4;
        const rot = Math.sin(s * 1.1 + phase) * 0.6;
        g.setAttribute("opacity", q.toFixed(3));
        g.setAttribute("transform", `translate(${dx.toFixed(2)} ${dy.toFixed(2)}) rotate(${rot.toFixed(3)} ${cx} ${cy})`);
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
  }

  _takeOption(opt) {
    for (const [k, v] of Object.entries(opt.set ?? {})) { this.vars[k] = v; if (!this.silent) this.emit("var", k, v); }
    this.layers.choice.replaceChildren();
    this.layers.panel.style.opacity = "";
    this.layers.balloon.style.opacity = "";
    this.state = "anim";
    if (opt.goto) return this._jump(opt.goto);
    // no goto: the op loop continues with the rest of this beat, then the next beat
  }

  // ----- tweens -----
  _tween(dur, step, done, delay = 0) {
    const tw = { t: -delay, dur, step, done };
    if (dur <= 0 && delay <= 0) { step(1); done?.(); return; }
    step(0);
    this.tweens.push(tw);
  }
  _runTweens(dt) {
    if (!this.tweens.length) return;
    const keep = [];
    for (const tw of this.tweens) {
      tw.t += dt;
      if (tw.t < 0) { keep.push(tw); continue; }
      const k = tw.dur <= 0 ? 1 : Math.min(1, tw.t / tw.dur);
      tw.step(k);
      if (k >= 1) tw.done?.();
      else keep.push(tw);
    }
    this.tweens = keep;
  }
  _completeTweens() {
    const list = this.tweens;
    this.tweens = [];
    for (const tw of list) { tw.step(1); tw.done?.(); }
  }

  _zSort(layer, g) {
    const z = Number(g.dataset.z ?? 0);
    for (const n of layer.children) {
      if (n !== g && Number(n.dataset?.z ?? 0) > z) { layer.insertBefore(g, n); return; }
    }
  }
}
