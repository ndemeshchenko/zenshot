import Clutter from 'gi://Clutter';
import Cairo from 'gi://cairo';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

const COLORS = [
    '#e53935', '#fb8c00', '#fdd835', '#43a047', '#00acc1', '#1e88e5',
    '#8e24aa', '#ec407a', '#ffffff', '#9e9e9e', '#6d4c41', '#000000',
];
const hexRgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
const WIDTHS = [['S', 2], ['M', 4], ['L', 8]];
const TOOLS = [
    ['line', 'Line'], ['arrow', 'Arrow'], ['rect', 'Rectangle'], ['area', 'Highlight area'],
    ['blur', 'Blur'], ['pen', 'Pen'], ['text', 'Text'],
];
const BLUR_BLOCK = 8; // logical px per mosaic block
const MIN_SELECTION = 6;
const GRAB = 8; // px either side of the selection border that resize it in the edit phase

const BTN_STYLE = 'padding: 6px; border-radius: 6px;';
const BTN_ACTIVE = `${BTN_STYLE} background-color: #3584e4;`;
const TXT_STYLE = 'color: white; padding: 4px 9px; border-radius: 6px; font-weight: bold;';
const TXT_ACTIVE = `${TXT_STYLE} background-color: #3584e4;`;
const ICON_SIZE = 20;

const GIF_FPS = 15;
const GIF_MAX = 960; // longest GIF edge in px; larger recordings are scaled down
const GIF_LIMIT = 30; // seconds before a recording stops by itself
const SCREENCAST = ['org.gnome.Shell.Screencast', '/org/gnome/Shell/Screencast', 'org.gnome.Shell.Screencast'];

const circleStyle = (css, ring) =>
    `background-color: ${css}; width: 18px; height: 18px; border-radius: 11px; border: 2px solid ${ring}; margin: 2px; padding: 0;`;

function arrowHead(cr, x1, y1, x2, y2, head) {
    const ang = Math.atan2(y2 - y1, x2 - x1), spread = Math.PI / 7;
    cr.moveTo(x2, y2);
    cr.lineTo(x2 - head * Math.cos(ang - spread), y2 - head * Math.sin(ang - spread));
    cr.lineTo(x2 - head * Math.cos(ang + spread), y2 - head * Math.sin(ang + spread));
    cr.closePath();
    cr.fill();
}

// Tool icons are drawn with Cairo on a 20x20 grid: the icon theme has no line/arrow/blur glyphs.
const ICONS = {
    line: cr => {
        cr.moveTo(3.5, 16.5);
        cr.lineTo(16.5, 3.5);
        cr.stroke();
    },
    arrow: cr => {
        cr.moveTo(3.5, 16.5);
        cr.lineTo(13.5, 6.5);
        cr.stroke();
        arrowHead(cr, 3.5, 16.5, 16.5, 3.5, 8);
    },
    rect: cr => {
        cr.rectangle(3.5, 5.5, 13, 9);
        cr.stroke();
    },
    area: cr => {
        cr.setSourceRGBA(1, 1, 1, 0.3);
        cr.rectangle(3.5, 5.5, 13, 9);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 1);
        cr.stroke();
    },
    blur: cr => {
        for (let i = 0; i < 3; i++) {
            for (let j = 0; j < 3; j++) {
                cr.setSourceRGBA(1, 1, 1, (i + j) % 2 ? 0.35 : 0.95);
                cr.rectangle(3 + i * 5, 3 + j * 5, 4, 4);
                cr.fill();
            }
        }
    },
    pen: cr => {
        cr.moveTo(3, 14);
        cr.curveTo(6, 3, 9, 3, 10, 10);
        cr.curveTo(11, 17, 14, 17, 17, 6);
        cr.stroke();
    },
    text: cr => {
        cr.setLineWidth(2.2);
        cr.moveTo(4, 5);
        cr.lineTo(16, 5);
        cr.moveTo(10, 5);
        cr.lineTo(10, 16);
        cr.stroke();
    },
};

function makeIcon(id) {
    const area = new St.DrawingArea({width: ICON_SIZE, height: ICON_SIZE});
    area.connect('repaint', () => {
        const cr = area.get_context();
        try {
            cr.setSourceRGBA(1, 1, 1, 1);
            cr.setLineWidth(1.8);
            cr.setLineCap(Cairo.LineCap.ROUND);
            cr.setLineJoin(Cairo.LineJoin.ROUND);
            ICONS[id](cr);
        } finally {
            cr.$dispose();
        }
    });
    return area;
}

const themeIcon = name => new St.Icon({icon_name: name, icon_size: 16, style: 'color: white;'});

// '<Super><Shift>a' -> 'Super+Shift+A'
const prettyAccel = accel => (accel ?? '').replace(/<(\w+)>/g, '$1+').replace(/\+(\w)$/, (m, k) => `+${k.toUpperCase()}`);

class Editor {
    // `record(rect)` is called with the selection when the user starts a GIF recording.
    constructor(settings, record) {
        this._root = null;
        this._active = false;
        this._settings = settings;
        this._record = record;
    }

    get active() {
        return this._active;
    }

    async start() {
        if (this._active)
            return;
        this._active = true;
        const t0 = GLib.get_monotonic_time();
        try {
            // Paint each stage view (monitor) at its own scale. The shell's full-stage capture uses
            // the highest scale everywhere, which upscales and blurs monitors with a lower one.
            this._views = global.stage.peek_stage_views().map(v => {
                const r = new Mtk.Rectangle();
                v.get_layout(r);
                const s = v.get_scale();
                return {x: r.x, y: r.y, w: r.width, h: r.height, s,
                    content: global.stage.paint_to_content(r, s, null, Clutter.PaintFlag.NO_CURSORS)};
            });
            // Window frames, top-most first, for click-to-capture. Taken with the freeze, since the
            // windows keep moving under the frozen image. None in the overview: windows are shown
            // as thumbnails there, away from their real frames.
            const ws = global.workspace_manager.get_active_workspace();
            const wins = Main.overview.visible ? [] : global.get_window_actors().map(a => a.meta_window);
            this._wins = global.display.sort_windows_by_stacking(wins)
                .filter(w => w.showing_on_its_workspace() && w.located_on_workspace(ws) &&
                    w.get_window_type() !== Meta.WindowType.DESKTOP)
                .reverse()
                .map(w => {
                    // Bounding box of the frame's parts that are on a monitor, so no part of the
                    // crop falls outside every screen.
                    const f = w.get_frame_rect();
                    const parts = this._views
                        .map(v => [Math.max(f.x, v.x), Math.max(f.y, v.y),
                            Math.min(f.x + f.width, v.x + v.w), Math.min(f.y + f.height, v.y + v.h)])
                        .filter(([x0, y0, x1, y1]) => x1 > x0 && y1 > y0);
                    if (!parts.length)
                        return null;
                    const x = Math.min(...parts.map(p => p[0])), y = Math.min(...parts.map(p => p[1]));
                    return {x, y, w: Math.max(...parts.map(p => p[2])) - x, h: Math.max(...parts.map(p => p[3])) - y};
                })
                .filter(r => r);
            console.log(`zenshot: capture ${((GLib.get_monotonic_time() - t0) / 1000).toFixed(0)} ms`);
            this._build();
        } catch (e) {
            logError(e, 'zenshot: start failed');
            this.close();
        }
    }

    _build() {
        const W = global.stage.width, H = global.stage.height;
        this._W = W;
        this._H = H;

        this._root = new St.Widget({
            reactive: true, can_focus: true, x: 0, y: 0, width: W, height: H,
            layout_manager: new Clutter.FixedLayout(),
        });
        this._shots = this._views.map(v => {
            const shot = new St.Widget({x: v.x, y: v.y, width: v.w, height: v.h});
            shot.set_content_gravity(Clutter.ContentGravity.RESIZE_FILL);
            shot.set_content(v.content);
            this._root.add_child(shot);
            return shot;
        });

        this._dim = [];
        for (let i = 0; i < 4; i++) {
            const d = new St.Widget({style: 'background-color: rgba(0,0,0,0.55);'});
            this._dim.push(d);
            this._root.add_child(d);
        }
        this._border = new St.Widget({style: 'border: 1px solid #3584e4;'});
        this._root.add_child(this._border);
        this._handles = [];
        for (let i = 0; i < 8; i++) {
            const h = new St.Widget({visible: false, width: 8, height: 8,
                style: 'background-color: white; border: 1px solid #3584e4;'});
            this._handles.push(h);
            this._root.add_child(h);
        }

        this._phase = 'select';
        this._sel = null;
        this._anns = [];
        this._cur = null;
        this._tool = 'arrow';
        this._color = 0;
        this._width = 1;
        this._hover = this._winAt(...global.get_pointer());
        this._mode = 'shot';
        this._canGif = !!GLib.find_program_in_path('ffmpeg');
        this._layoutDim();

        this._root.connect('button-press-event', (a, ev) => this._guard(() => this._press(ev)));
        this._root.connect('motion-event', (a, ev) => this._guard(() => this._motion(ev)));
        this._root.connect('button-release-event', (a, ev) => this._guard(() => this._release(ev)));
        this._root.connect('key-press-event', (a, ev) => this._guard(() => this._key(ev)));

        Main.layoutManager.uiGroup.add_child(this._root);
        Main.layoutManager.uiGroup.set_child_above_sibling(this._root, null);
        this._grab = Main.pushModal(this._root, {actionMode: Shell.ActionMode.POPUP});
        if (!this._grab) {
            this.close();
            return;
        }
        this._root.grab_key_focus();
        this._setCursor(Clutter.CursorType.CROSSHAIR);
    }

    // Any exception in an input handler must not leave the compositor grabbed.
    _guard(fn) {
        try {
            return fn();
        } catch (e) {
            logError(e, 'zenshot: handler failed');
            this.close();
            return Clutter.EVENT_STOP;
        }
    }

    _setCursor(type) {
        this._root?.set_cursor_type(type);
    }

    // While selecting, highlight the window under the pointer until the pointer moves enough to
    // count as a drag.
    _layoutDim() {
        const moved = this._sel && Math.max(this._sel.w, this._sel.h) >= MIN_SELECTION;
        const hover = this._phase === 'select' && !moved;
        const r = hover ? this._hover : this._sel;
        const s = r ?? {x: 0, y: 0, w: 0, h: 0};
        const W = this._W, H = this._H;
        const rects = [
            [0, 0, W, s.y],
            [0, s.y + s.h, W, H - s.y - s.h],
            [0, s.y, s.x, s.h],
            [s.x + s.w, s.y, W - s.x - s.w, s.h],
        ];
        this._dim.forEach((d, i) => {
            const [x, y, w, h] = rects[i];
            d.set_position(x, y);
            d.set_size(Math.max(0, w), Math.max(0, h));
        });
        this._border.visible = !!r;
        if (r) {
            const o = hover ? 0 : 1; // the hover outline sits inside, so a fullscreen window still shows one
            this._border.set_position(s.x - o, s.y - o);
            this._border.set_size(s.w + 2 * o, s.h + 2 * o);
        }
        const edit = this._phase !== 'select';
        [[0, 0], [0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1], [0, 1], [0, 0.5]].forEach(([fx, fy], i) => {
            this._handles[i].visible = edit;
            this._handles[i].set_position(Math.round(s.x + fx * s.w - 4), Math.round(s.y + fy * s.h - 4));
        });
        if (edit && this._area) {
            this._area.set_position(s.x, s.y);
            this._area.set_size(s.w, s.h);
        }
    }

    _winAt(x, y) {
        return this._wins.find(r => x >= r.x && y >= r.y && x < r.x + r.w && y < r.y + r.h) ?? null;
    }

    // The selection edges a point grabs, e.g. 'n', 'se', or '' for none.
    _edgesAt(x, y) {
        const s = this._sel, g = GRAB;
        if (x < s.x - g || y < s.y - g || x > s.x + s.w + g || y > s.y + s.h + g)
            return '';
        return (Math.abs(y - s.y) <= g ? 'n' : Math.abs(y - s.y - s.h) <= g ? 's' : '') +
            (Math.abs(x - s.x) <= g ? 'w' : Math.abs(x - s.x - s.w) <= g ? 'e' : '');
    }

    _inSel(x, y) {
        const s = this._sel;
        return s && x >= s.x && y >= s.y && x < s.x + s.w && y < s.y + s.h;
    }

    _overUI(ev) {
        const [x, y] = ev.get_coords();
        return [this._toolbar, this._palette].some(w => {
            if (!w?.visible)
                return false;
            const [wx, wy] = w.get_transformed_position();
            const [ww, wh] = w.get_transformed_size();
            return x >= wx && y >= wy && x < wx + ww && y < wy + wh;
        });
    }

    // --- input -----------------------------------------------------------

    _press(ev) {
        if (ev.get_button() !== 1 || this._overUI(ev))
            return Clutter.EVENT_PROPAGATE;
        if (this._phase === 'crop') // until _enterEdit() finishes
            return Clutter.EVENT_STOP;
        const [x, y] = ev.get_coords();
        if (this._phase === 'select') {
            this._start = [x, y];
            this._sel = {x, y, w: 0, h: 0};
            this._dragging = true;
            return Clutter.EVENT_STOP;
        }
        if (this._palette) {
            this._closePalette();
            return Clutter.EVENT_STOP;
        }
        if (this._entry) {
            this._commitText();
            return Clutter.EVENT_STOP;
        }
        const edges = this._edgesAt(x, y);
        if (edges) {
            this._resize = {edges, x, y, from: {...this._sel}};
            this._dragging = true;
            return Clutter.EVENT_STOP;
        }
        if (this._phase === 'armed' || !this._inSel(x, y))
            return Clutter.EVENT_STOP;
        const lx = x - this._sel.x, ly = y - this._sel.y;
        const rgb = hexRgb(COLORS[this._color]);
        const width = WIDTHS[this._width][1];
        if (this._tool === 'text') {
            this._openEntry(x, y, lx, ly);
            return Clutter.EVENT_STOP;
        }
        this._cur = {type: this._tool, rgb, width, x1: lx, y1: ly, x2: lx, y2: ly, pts: [[lx, ly]]};
        this._dragging = true;
        return Clutter.EVENT_STOP;
    }

    _motion(ev) {
        if (this._phase === 'select' && !this._dragging) {
            const hover = this._winAt(...ev.get_coords());
            if (hover !== this._hover) {
                this._hover = hover;
                this._layoutDim();
            }
        }
        if ((this._phase === 'edit' || this._phase === 'armed') && !this._dragging) {
            const edges = this._edgesAt(...ev.get_coords());
            this._setCursor(edges ? Clutter.CursorType[`${edges.toUpperCase()}_RESIZE`] : Clutter.CursorType.DEFAULT);
        }
        if (!this._dragging)
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = ev.get_coords();
        if (this._phase === 'select') {
            const [sx, sy] = this._start;
            const x0 = Math.max(0, Math.min(sx, x)), y0 = Math.max(0, Math.min(sy, y));
            const x1 = Math.min(this._W, Math.max(sx, x)), y1 = Math.min(this._H, Math.max(sy, y));
            this._sel = {x: x0, y: y0, w: x1 - x0, h: y1 - y0};
            this._layoutDim();
        } else if (this._resize) {
            const {edges, from: f} = this._resize, M = MIN_SELECTION;
            const dx = x - this._resize.x, dy = y - this._resize.y;
            let x0 = f.x, y0 = f.y, x1 = f.x + f.w, y1 = f.y + f.h;
            if (edges.includes('w'))
                x0 = Math.max(0, Math.min(x0 + dx, x1 - M));
            if (edges.includes('e'))
                x1 = Math.min(this._W, Math.max(x1 + dx, x0 + M));
            if (edges.includes('n'))
                y0 = Math.max(0, Math.min(y0 + dy, y1 - M));
            if (edges.includes('s'))
                y1 = Math.min(this._H, Math.max(y1 + dy, y0 + M));
            this._sel = {x: Math.round(x0), y: Math.round(y0), w: Math.round(x1 - x0), h: Math.round(y1 - y0)};
            this._layoutDim();
            this._area?.queue_repaint();
        } else if (this._cur) {
            const lx = x - this._sel.x, ly = y - this._sel.y;
            this._cur.x2 = lx;
            this._cur.y2 = ly;
            if (this._cur.type === 'pen')
                this._cur.pts.push([lx, ly]);
            this._area.queue_repaint();
        }
        return Clutter.EVENT_STOP;
    }

    _release(ev) {
        if (!this._dragging)
            return Clutter.EVENT_PROPAGATE;
        this._dragging = false;
        if (this._phase === 'select') {
            const {w, h} = this._sel;
            if (Math.max(w, h) < MIN_SELECTION) { // a click: take the window under it
                const win = this._winAt(...this._start);
                this._sel = win && {...win};
            } else if (Math.min(w, h) < MIN_SELECTION) {
                this._sel = null;
            }
            if (!this._sel) {
                this._layoutDim();
            } else {
                this._phase = 'crop';
                this._enterEdit().catch(e => {
                    logError(e, 'zenshot: edit failed');
                    this.close();
                });
            }
        } else if (this._resize && this._phase === 'armed') {
            this._resize = null;
            this._placeToolbar();
        } else if (this._resize) {
            this._resize = null;
            this._phase = 'crop';
            this._recrop().catch(e => {
                logError(e, 'zenshot: resize failed');
                this.close();
            });
        } else if (this._cur) {
            const a = this._cur;
            this._cur = null;
            const moved = Math.hypot(a.x2 - a.x1, a.y2 - a.y1) >= 2;
            if (moved)
                this._anns.push(a);
            this._syncToolbar(); // GIF is unavailable with annotations
            this._area.queue_repaint();
        }
        return Clutter.EVENT_STOP;
    }

    _key(ev) {
        const sym = ev.get_key_symbol();
        const ctrl = (ev.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
        if (this._palette) {
            if (sym === Clutter.KEY_Escape)
                this._closePalette();
            return Clutter.EVENT_STOP;
        }
        if (this._entry) {
            if (sym === Clutter.KEY_Escape)
                this._closeEntry();
            return Clutter.EVENT_PROPAGATE;
        }
        if (sym === Clutter.KEY_Escape) {
            this.close();
            return Clutter.EVENT_STOP;
        }
        const enter = sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter;
        if ((this._phase === 'edit' || this._phase === 'armed') && !this._dragging &&
            (sym === Clutter.KEY_g || sym === Clutter.KEY_G))
            this._setMode(this._mode === 'gif' ? 'shot' : 'gif');
        else if (this._phase === 'armed' && enter)
            this._startRecording();
        if (this._phase !== 'edit')
            return Clutter.EVENT_STOP;
        if (ctrl && (sym === Clutter.KEY_z || sym === Clutter.KEY_Z)) {
            this._undo();
        } else if (ctrl && (sym === Clutter.KEY_s || sym === Clutter.KEY_S)) {
            this._finish(true);
        } else if ((ctrl && (sym === Clutter.KEY_c || sym === Clutter.KEY_C)) ||
                   sym === Clutter.KEY_Return || sym === Clutter.KEY_KP_Enter) {
            this._finish(false);
        }
        return Clutter.EVENT_STOP;
    }

    // --- GIF mode --------------------------------------------------------

    // The Screenshot | GIF toggle in the toolbar. GIF mode shows the live desktop through the
    // selection (handles still resize it) and swaps the drawing tools for Record. Annotations
    // block it: a GIF would silently drop them, blur included.
    _setMode(mode) {
        if (mode === this._mode || (this._phase !== 'edit' && this._phase !== 'armed'))
            return;
        if (mode === 'gif') {
            if (!this._canGif || this._anns.length || this._entry) {
                this._showTip(this._modeBtns.gif, this._gifTip());
                return;
            }
            this._closePalette();
            this._phase = 'armed';
            this._shots.forEach(a => a.hide());
            this._area.hide();
        } else {
            this._shots.forEach(a => a.show());
            this._area.show();
            const s = this._sel, o = this._origin;
            if (s.x !== o.x || s.y !== o.y || s.w !== o.w || s.h !== o.h) { // resized while in GIF mode
                this._phase = 'crop';
                this._recrop().catch(e => {
                    logError(e, 'zenshot: resize failed');
                    this.close();
                });
            } else {
                this._phase = 'edit';
            }
        }
        this._mode = mode;
        this._syncToolbar();
        this._placeToolbar(); // its width changes with the mode
    }

    _gifTip() {
        if (!this._canGif)
            return 'GIF needs ffmpeg: sudo apt install ffmpeg';
        if (this._anns.length || this._entry)
            return 'Undo the annotations (Ctrl+Z) to record a GIF';
        return 'Record a GIF (G)';
    }

    // Close without animation and release the grab first, so the first frames are clean.
    _startRecording() {
        const s = this._sel;
        const rect = {x: Math.round(s.x), y: Math.round(s.y), w: Math.round(s.w), h: Math.round(s.h)};
        this.close();
        this._record?.(rect);
    }

    // --- edit phase ------------------------------------------------------

    // Copies selection `s` out of the captured monitors; null if the editor closed meanwhile.
    async _crop(s) {
        const t0 = GLib.get_monotonic_time();
        // Output at the highest scale among the monitors the selection touches; a selection on one
        // monitor is a 1:1 copy of its pixels.
        const parts = this._views.filter(v =>
            v.x < s.x + s.w && s.x < v.x + v.w && v.y < s.y + s.h && s.y < v.y + v.h);
        const k = Math.max(1, ...parts.map(v => v.s));
        const base = new Cairo.ImageSurface(Cairo.Format.RGB24,
            Math.max(1, Math.round(s.w * k)), Math.max(1, Math.round(s.h * k)));
        const cr = new Cairo.Context(base);
        try {
            for (const v of parts) {
                const x0 = Math.max(s.x, v.x), y0 = Math.max(s.y, v.y);
                const x1 = Math.min(s.x + s.w, v.x + v.w), y1 = Math.min(s.y + s.h, v.y + v.h);
                const stream = Gio.MemoryOutputStream.new_resizable();
                await Shell.Screenshot.composite_to_stream(v.content.get_texture(),
                    Math.round((x0 - v.x) * v.s), Math.round((y0 - v.y) * v.s),
                    Math.max(1, Math.round((x1 - x0) * v.s)), Math.max(1, Math.round((y1 - y0) * v.s)),
                    v.s, null, 0, 0, 1, stream);
                stream.close(null);
                if (!this._active)
                    return null;
                const tmp = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'zenshot-base.png']);
                GLib.file_set_contents(tmp, stream.steal_as_bytes().get_data());
                const img = Cairo.ImageSurface.createFromPNG(tmp);
                GLib.unlink(tmp);
                cr.save();
                cr.translate((x0 - s.x) * k, (y0 - s.y) * k);
                cr.scale(k / v.s, k / v.s);
                cr.setSourceSurface(img, 0, 0);
                cr.paint();
                cr.restore();
                img.finish();
            }
        } finally {
            cr.$dispose();
        }
        console.log(`zenshot: crop ${base.getWidth()}x${base.getHeight()} @${k}x ${((GLib.get_monotonic_time() - t0) / 1000).toFixed(0)} ms`);
        return base;
    }

    async _enterEdit() {
        const s = {...this._sel};
        const base = await this._crop(s);
        if (!base)
            return;
        this._base = base;
        this._k = base.getWidth() / s.w;
        this._origin = s;
        this._phase = 'edit';
        this._layoutDim();
        this._setCursor(Clutter.CursorType.DEFAULT);
        this._area = new St.DrawingArea({reactive: true, x: s.x, y: s.y, width: s.w, height: s.h});
        this._area.connect('repaint', a => this._guard(() => this._repaint(a)));
        this._root.insert_child_above(this._area, this._border);
        this._buildToolbar();
        this._area.queue_repaint();
        this._root.grab_key_focus();
    }

    // After a resize: crop the new area and move annotations so they stay put on screen.
    async _recrop() {
        const s = {...this._sel};
        const base = await this._crop(s);
        if (!base)
            return;
        const dx = this._origin.x - s.x, dy = this._origin.y - s.y;
        for (const a of this._anns) {
            a.x1 += dx;
            a.x2 += dx;
            a.y1 += dy;
            a.y2 += dy;
            a.pts = a.pts.map(([x, y]) => [x + dx, y + dy]);
        }
        this._base = base;
        this._k = base.getWidth() / s.w;
        this._origin = s;
        this._phase = 'edit';
        this._placeToolbar();
        this._area.queue_repaint();
    }

    _buildToolbar() {
        const bar = new St.BoxLayout({
            style: 'background-color: rgba(30,30,30,0.95); border-radius: 10px; padding: 6px; spacing: 6px;',
        });
        this._toolbar = bar;
        this._toolBtns = {};
        const btn = (content, tip, cb, style = BTN_STYLE) => {
            const b = new St.Button({
                ...(typeof content === 'string' ? {label: content} : {child: content}),
                can_focus: false, reactive: true, style,
            });
            b.connect('clicked', () => this._guard(() => {
                this._hideTip();
                this._closePalette();
                cb();
                this._root?.grab_key_focus();
            }));
            this._addTip(b, tip);
            return b;
        };
        // Widgets only shown in one mode; the rest (mode toggle, Close) always.
        this._modeOnly = {shot: [], gif: []};
        const add = (w, mode) => {
            bar.add_child(w);
            if (mode)
                this._modeOnly[mode].push(w);
            return w;
        };
        const sep = mode => add(new St.Widget({style: 'background-color: #666; width: 1px; margin: 3px 2px;'}), mode);

        this._modeBtns = {
            shot: add(btn(themeIcon('camera-photo-symbolic'), 'Screenshot (G)', () => this._setMode('shot'))),
            gif: add(btn('GIF', () => this._gifTip(), () => this._setMode('gif'), TXT_STYLE)),
        };
        sep();
        for (const [id, label] of TOOLS) {
            const b = btn(makeIcon(id), label, () => this._setTool(id));
            this._toolBtns[id] = b;
            add(b, 'shot');
        }
        sep('shot');
        this._colorBtn = new St.Button({can_focus: false, reactive: true, y_align: Clutter.ActorAlign.CENTER});
        this._colorBtn.connect('clicked', () => this._guard(() => {
            this._hideTip();
            this._togglePalette();
            this._root?.grab_key_focus();
        }));
        this._addTip(this._colorBtn, 'Colour');
        add(this._colorBtn, 'shot');
        sep('shot');
        this._widthBtns = WIDTHS.map(([label], i) => add(btn(label, ['Thin', 'Medium', 'Thick'][i], () => {
            this._width = i;
            this._syncToolbar();
        }, TXT_STYLE), 'shot'));
        sep('shot');
        add(btn(themeIcon('edit-undo-symbolic'), 'Undo (Ctrl+Z)', () => this._undo()), 'shot');
        add(btn(themeIcon('document-save-symbolic'), 'Save (Ctrl+S)', () => this._finish(true)), 'shot');
        add(btn(themeIcon('edit-copy-symbolic'), 'Copy (Enter)', () => this._finish(false),
            `${BTN_STYLE} background-color: #26a269;`), 'shot');
        const accel = prettyAccel(this._settings?.get_strv('trigger')[0]);
        add(new St.Label({
            text: `stop with ■ in the top bar${accel ? ` or ${accel}` : ''} · max ${GIF_LIMIT} s`,
            y_align: Clutter.ActorAlign.CENTER,
            style: 'color: #ccc; padding: 0 4px; font-size: 12px;',
        }), 'gif');
        this._recordBtn = add(btn('● Record', 'Record (Enter)', () => this._startRecording(),
            `${TXT_STYLE} background-color: #c01c28;`), 'gif');
        add(btn(themeIcon('window-close-symbolic'), 'Close (Esc)', () => this.close()));
        this._root.add_child(bar);
        this._syncToolbar();
        this._placeToolbar();
    }

    _placeToolbar() {
        const bar = this._toolbar, s = this._sel;
        const [, bw] = bar.get_preferred_width(-1);
        const [, bh] = bar.get_preferred_height(bw);
        const mon = this._monitorAt(s.x, s.y);
        let y = s.y + s.h + 8;
        if (y + bh > mon.y + mon.height)
            y = s.y - bh - 8;
        if (y < mon.y)
            y = Math.min(s.y + s.h - bh - 8, mon.y + mon.height - bh - 8);
        const x = Math.max(mon.x, Math.min(s.x + s.w - bw, mon.x + mon.width - bw));
        bar.set_position(Math.round(x), Math.round(y));
    }

    _monitorAt(x, y) {
        return Main.layoutManager.monitors.find(m =>
            x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height) ??
            Main.layoutManager.primaryMonitor;
    }

    // Puts a popup (palette, tooltip) under the toolbar, or above it when there is no room,
    // centred on the anchor button.
    _place(actor, anchor, bar = this._toolbar) {
        const [bx, by] = bar.get_transformed_position();
        const [, bh] = bar.get_transformed_size();
        const [ax, , ] = anchor.get_transformed_position();
        const [aw] = anchor.get_transformed_size();
        const [, pw] = actor.get_preferred_width(-1);
        const [, ph] = actor.get_preferred_height(pw);
        const mon = this._monitorAt(bx, by);
        let y = by + bh + 6;
        if (y + ph > mon.y + mon.height)
            y = by - ph - 6;
        const x = Math.max(mon.x, Math.min(ax + aw / 2 - pw / 2, mon.x + mon.width - pw));
        actor.set_position(Math.round(x), Math.round(y));
    }

    _addTip(b, text) { // text: a string, or a function returning one
        b.connect('notify::hover', () => this._guard(() => {
            if (b.hover && !this._palette && this._root)
                this._showTip(b, typeof text === 'function' ? text() : text);
            else
                this._hideTip();
        }));
    }

    _showTip(b, text, bar) {
        this._hideTip();
        const tip = new St.Label({
            text,
            style: 'background-color: rgba(0,0,0,0.9); color: white; padding: 3px 8px; border-radius: 6px; font-size: 11px;',
        });
        this._root.add_child(tip);
        this._tip = tip;
        this._place(tip, b, bar);
    }

    _hideTip() {
        this._tip?.destroy();
        this._tip = null;
    }

    _togglePalette() {
        if (this._palette) {
            this._closePalette();
            return;
        }
        const pal = new St.BoxLayout({
            vertical: true,
            style: 'background-color: rgba(30,30,30,0.95); border-radius: 10px; padding: 6px; spacing: 2px;',
        });
        this._swatches = [];
        for (let r = 0; r < 2; r++) {
            const row = new St.BoxLayout({style: 'spacing: 2px;'});
            COLORS.slice(r * 6, r * 6 + 6).forEach((css, j) => {
                const i = r * 6 + j;
                const b = new St.Button({can_focus: false, reactive: true});
                b._css = css;
                b.connect('clicked', () => this._guard(() => {
                    this._color = i;
                    this._closePalette();
                    this._syncToolbar();
                    this._root?.grab_key_focus();
                }));
                row.add_child(b);
                this._swatches.push(b);
            });
            pal.add_child(row);
        }
        this._root.add_child(pal);
        this._palette = pal;
        this._syncToolbar();
        this._place(pal, this._colorBtn);
    }

    _closePalette() {
        this._palette?.destroy();
        this._palette = null;
        this._swatches = null;
    }

    _setTool(id) {
        this._tool = id;
        this._syncToolbar();
    }

    _syncToolbar() {
        for (const [mode, ws] of Object.entries(this._modeOnly))
            ws.forEach(w => (w.visible = mode === this._mode));
        this._modeBtns.shot.style = this._mode === 'shot' ? BTN_ACTIVE : BTN_STYLE;
        this._modeBtns.gif.style = this._mode === 'gif' ? TXT_ACTIVE
            : `${TXT_STYLE}${this._canGif && !this._anns.length ? '' : ' color: #777;'}`;
        for (const [id, b] of Object.entries(this._toolBtns))
            b.style = id === this._tool ? BTN_ACTIVE : BTN_STYLE;
        this._colorBtn.style = circleStyle(COLORS[this._color], 'white');
        this._swatches?.forEach((b, i) => {
            b.style = circleStyle(b._css, i === this._color ? '#3584e4' : 'rgba(255,255,255,0.35)');
        });
        this._widthBtns.forEach((b, i) => {
            b.style = i === this._width ? TXT_ACTIVE : TXT_STYLE;
        });
    }

    _undo() {
        this._anns.pop();
        this._area.queue_repaint();
        this._syncToolbar();
    }

    // --- text tool -------------------------------------------------------

    _fontSize(width) {
        return 12 + width * 3;
    }

    _openEntry(sx, sy, lx, ly) {
        const css = COLORS[this._color];
        const size = this._fontSize(WIDTHS[this._width][1]);
        this._entryPos = {lx, ly, rgb: hexRgb(css), size};
        this._entry = new St.Entry({
            x: sx, y: sy, width: 260, can_focus: true,
            style: `padding: 0; margin: 0; min-height: 0; background-color: rgba(0,0,0,0.35); color: ${css}; ` +
                   `border: 1px dashed #3584e4; font: bold ${size}px sans-serif; caret-color: ${css};`,
        });
        this._root.add_child(this._entry);
        this._entry.clutter_text.connect('activate', () => this._guard(() => this._commitText()));
        this._entry.grab_key_focus();
    }

    _commitText() {
        const text = this._entry?.get_text() ?? '';
        const p = this._entryPos;
        if (text.trim()) {
            this._anns.push({type: 'text', rgb: p.rgb, text, size: p.size, x1: p.lx, y1: p.ly, x2: p.lx, y2: p.ly, pts: []});
            this._syncToolbar();
            this._area.queue_repaint();
        }
        this._closeEntry();
    }

    _closeEntry() {
        this._entry?.destroy();
        this._entry = null;
        this._root.grab_key_focus();
    }

    // --- drawing ---------------------------------------------------------

    _repaint(area) {
        const cr = area.get_context();
        try {
            // mid-resize the base and annotations still sit at the old selection origin
            cr.translate(this._origin.x - this._sel.x, this._origin.y - this._sel.y);
            this._paintAll(cr, this._cur ? [...this._anns, this._cur] : this._anns, 1 / this._k);
        } finally {
            cr.$dispose();
        }
    }

    // `baseScale` converts base-surface pixels to the drawing coordinate space.
    _paintBase(cr, baseScale) {
        cr.save();
        cr.scale(baseScale, baseScale);
        cr.setSourceSurface(this._base, 0, 0);
        cr.paint();
        cr.restore();
    }

    _paintAll(cr, anns, baseScale) {
        this._paintBase(cr, baseScale);
        for (const a of anns)
            this._paintAnn(cr, a, baseScale);
    }

    _paintAnn(cr, a, baseScale) {
        const [r, g, b] = a.rgb;
        cr.save();
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineJoin(Cairo.LineJoin.ROUND);
        cr.setLineWidth(a.width ?? 2);
        cr.setSourceRGBA(r, g, b, 1);
        const rx = Math.min(a.x1, a.x2), ry = Math.min(a.y1, a.y2);
        const rw = Math.abs(a.x2 - a.x1), rh = Math.abs(a.y2 - a.y1);
        switch (a.type) {
        case 'line':
            cr.moveTo(a.x1, a.y1);
            cr.lineTo(a.x2, a.y2);
            cr.stroke();
            break;
        case 'arrow': {
            const ang = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
            const head = Math.max(12, a.width * 4.5);
            const spread = Math.PI / 7;
            const bx = a.x2 - head * 0.8 * Math.cos(ang), by = a.y2 - head * 0.8 * Math.sin(ang);
            cr.moveTo(a.x1, a.y1);
            cr.lineTo(bx, by);
            cr.stroke();
            cr.moveTo(a.x2, a.y2);
            cr.lineTo(a.x2 - head * Math.cos(ang - spread), a.y2 - head * Math.sin(ang - spread));
            cr.lineTo(a.x2 - head * Math.cos(ang + spread), a.y2 - head * Math.sin(ang + spread));
            cr.closePath();
            cr.fill();
            break;
        }
        case 'rect':
            cr.rectangle(rx, ry, rw, rh);
            cr.stroke();
            break;
        case 'area':
            cr.setSourceRGBA(r, g, b, 0.3);
            cr.rectangle(rx, ry, rw, rh);
            cr.fillPreserve();
            cr.setSourceRGBA(r, g, b, 1);
            cr.setLineWidth(2);
            cr.stroke();
            break;
        case 'pen':
            cr.moveTo(...a.pts[0]);
            for (const p of a.pts.slice(1))
                cr.lineTo(...p);
            cr.stroke();
            break;
        case 'blur':
            this._paintBlur(cr, rx, ry, rw, rh, baseScale);
            break;
        case 'text':
            cr.selectFontFace('Sans', Cairo.FontSlant.NORMAL, Cairo.FontWeight.BOLD);
            cr.setFontSize(a.size);
            cr.moveTo(a.x1, a.y1 + a.size * 0.85);
            cr.showText(a.text);
            break;
        }
        cr.restore();
    }

    // Mosaic: shrink the base region to one pixel per block, then enlarge with nearest-neighbour.
    _paintBlur(cr, x, y, w, h, baseScale) {
        if (w < 1 || h < 1)
            return;
        const B = BLUR_BLOCK;
        const bw = Math.max(1, Math.ceil(w / B)), bh = Math.max(1, Math.ceil(h / B));
        const small = new Cairo.ImageSurface(Cairo.Format.ARGB32, bw, bh);
        const sc = new Cairo.Context(small);
        sc.scale(1 / B, 1 / B);
        sc.translate(-x, -y);
        sc.scale(baseScale, baseScale);
        sc.setSourceSurface(this._base, 0, 0);
        try {
            sc.getSource().setFilter(Cairo.Filter.BEST);
        } catch (e) {
            // default filter is fine
        }
        sc.paint();
        sc.$dispose();

        cr.save();
        cr.rectangle(x, y, w, h);
        cr.clip();
        cr.translate(x, y);
        cr.scale(B, B);
        cr.setSourceSurface(small, 0, 0);
        cr.getSource().setFilter(Cairo.Filter.NEAREST);
        cr.paint();
        cr.restore();
    }

    // --- output ----------------------------------------------------------

    _renderPng() {
        const w = this._base.getWidth(), h = this._base.getHeight();
        const surf = new Cairo.ImageSurface(Cairo.Format.ARGB32, w, h);
        const cr = new Cairo.Context(surf);
        cr.scale(this._k, this._k);
        this._paintAll(cr, this._anns, 1 / this._k);
        cr.$dispose();
        const tmp = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'zenshot-out.png']);
        surf.writeToPNG(tmp);
        surf.finish();
        const [, data] = GLib.file_get_contents(tmp);
        GLib.unlink(tmp);
        return new GLib.Bytes(data);
    }

    _finish(save) {
        if (this._entry)
            this._commitText();
        const t0 = GLib.get_monotonic_time();
        const bytes = this._renderPng();
        St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'image/png', bytes);
        let where = '';
        if (save)
            where = this._save(bytes);
        Main.notify(save ? 'Screenshot saved and copied' : 'Screenshot copied to clipboard', where);
        console.log(`zenshot: export ${((GLib.get_monotonic_time() - t0) / 1000).toFixed(0)} ms`);
        this.close();
    }

    _save(bytes) {
        const dir = GLib.build_filenamev([
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) || GLib.get_home_dir(),
            'Screenshots',
        ]);
        GLib.mkdir_with_parents(dir, 0o755);
        const stamp = GLib.DateTime.new_now_local().format('%Y-%m-%d %H-%M-%S');
        const path = GLib.build_filenamev([dir, `Screenshot From ${stamp} (edited).png`]);
        GLib.file_set_contents(path, bytes.get_data());
        return path;
    }

    close() {
        this._active = false;
        this._dragging = false;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        if (this._root) {
            this._root.destroy();
            this._root = null;
        }
        this._entry = null;
        this._toolbar = null;
        this._shots = null;
        this._palette = null;
        this._swatches = null;
        this._tip = null;
        this._area = null;
        this._resize = null;
        this._views = null;
        this._base = null;
    }
}

// The GIF as a file, like a copy in Files: Chrome/Electron apps (Slack, Discord, ...), Telegram,
// Firefox and Files paste it as the GIF itself, animation included. Raw image/gif would be better
// for a few apps, but the clipboard holds one format: GJS cannot implement mutter's async
// SelectionSource.read vfunc, which a multi-format source needs.
function copyGif(file) {
    St.Clipboard.get_default().set_content(St.ClipboardType.CLIPBOARD, 'text/uri-list',
        new GLib.Bytes(new TextEncoder().encode(`${file.get_uri()}\r\n`)));
}

function busCall(conn, method, args, type, timeout = -1) {
    return new Promise((resolve, reject) => conn.call(...SCREENCAST, method, args,
        new GLib.VariantType(type), Gio.DBusCallFlags.NONE, timeout, null, (c, res) => {
            try {
                resolve(c.call_finish(res).deepUnpack());
            } catch (e) {
                reject(e);
            }
        }));
}

function removeTree(path) {
    const dir = Gio.File.new_for_path(path);
    try {
        const en = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
        for (let info; (info = en.next_file(null));)
            dir.get_child(info.get_name()).delete(null);
        dir.delete(null);
    } catch (e) {
        if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
            logError(e, 'zenshot: cleanup');
    }
}

// One GIF recording: GNOME's screencast service records the area to a video in a private temp
// dir, then ffmpeg turns it into a GIF in ~/Pictures/Screenshots.
// starting -> recording -> stopping -> encoding -> done, or discarded/failed from any of them.
// Every async step re-checks the state, so a late reply never touches a discarded recording.
class Recording {
    static limit = GIF_LIMIT; // seconds; tests shorten it

    // onEnd(rec) runs once it is finished either way; busy() says whether another capture is on
    // screen, which must not get our banner in it.
    constructor(rect, {onEnd, busy}) {
        this.rect = rect;
        this.state = 'starting';
        this._onEnd = onEnd;
        this._busy = busy;
        this._dir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'zenshot', `rec-${GLib.uuid_string_random()}`]);
        GLib.mkdir_with_parents(this._dir, 0o700);
        // Red frame just outside the area (1 px gap), so it is never in the recording.
        const {x, y, w, h} = rect, t = 2, g = 1;
        this._frame = [[x - g - t, y - g - t, w + 2 * (g + t), t], [x - g - t, y + h + g, w + 2 * (g + t), t],
            [x - g - t, y - g, t, h + 2 * g], [x + w + g, y - g, t, h + 2 * g]].map(([fx, fy, fw, fh]) => {
            const a = new St.Widget({x: fx, y: fy, width: fw, height: fh, reactive: false,
                style: 'background-color: #e01b24;'});
            Main.layoutManager.uiGroup.add_child(a);
            return a;
        });
        // Stop button in the top bar, styled like GNOME's own screencast indicator.
        const ind = new PanelMenu.Button(0.5, 'Stop GIF recording', true);
        ind.add_style_class_name('screen-recording-indicator');
        const box = new St.BoxLayout();
        this._clock = new St.Label({text: '0:00', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this._clock);
        box.add_child(new St.Icon({icon_name: 'screencast-stop-symbolic'}));
        ind.add_child(box);
        const click = new Clutter.ClickGesture();
        click.set_recognize_on_press(true);
        click.connect('recognize', () => this.stop());
        ind.add_action(click);
        Main.panel.addToStatusArea(`zenshot-recording-${GLib.uuid_string_random()}`, ind, 0, 'right');
        this._indicator = ind;
    }

    get active() {
        return this.state === 'starting' || this.state === 'recording';
    }

    async start() {
        try {
            // A private connection: the service keys recordings by D-Bus sender, and the shell's
            // own screenshot UI shares the default one.
            const addr = Gio.dbus_address_get_for_bus_sync(Gio.BusType.SESSION, null);
            this._conn = await new Promise((resolve, reject) => Gio.DBusConnection.new_for_address(addr,
                Gio.DBusConnectionFlags.AUTHENTICATION_CLIENT | Gio.DBusConnectionFlags.MESSAGE_BUS_CONNECTION,
                null, null, (o, res) => {
                    try {
                        resolve(Gio.DBusConnection.new_for_address_finish(res));
                    } catch (e) {
                        reject(e);
                    }
                }));
            if (this.state !== 'starting') {
                this._conn.close(null, null);
                return;
            }
            const {x, y, w, h} = this.rect;
            this._pending = true;
            let ok, path;
            try {
                [ok, path] = await busCall(this._conn, 'ScreencastArea',
                    new GLib.Variant('(iiiisa{sv})', [x, y, w, h, GLib.build_filenamev([this._dir, 'rec']).replaceAll('%', '%%'), {
                        framerate: new GLib.Variant('i', GIF_FPS),
                        'draw-cursor': new GLib.Variant('b', true),
                    }]), '(bs)');
                this._live = ok;
            } finally {
                this._pending = false;
            }
            if (this.state !== 'starting') {
                this._closeConn();
                return;
            }
            if (!ok)
                throw new Error('the screen recorder refused to start');
            this._video = path;
            this.state = 'recording';
            this._watch = Gio.bus_watch_name_on_connection(this._conn, SCREENCAST[0],
                Gio.BusNameWatcherFlags.NONE, null, () => {
                    this._live = false; // nothing left to stop
                    this._fail(new Error('the screen recorder stopped unexpectedly'));
                });
            console.log(`zenshot: recording ${w}x${h}`);
            const t0 = GLib.get_monotonic_time();
            this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                const secs = Math.floor((GLib.get_monotonic_time() - t0) / 1e6);
                if (this._clock)
                    this._clock.text = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
                if (secs < Recording.limit)
                    return GLib.SOURCE_CONTINUE;
                this._timer = 0;
                this.stop();
                return GLib.SOURCE_REMOVE;
            });
            if (this._stopWanted)
                this.stop();
        } catch (e) {
            this._fail(e);
        }
    }

    // Safe to call in any state; a stop while starting is applied once recording begins.
    async stop() {
        if (this.state === 'starting') {
            this._stopWanted = true;
            return;
        }
        if (this.state !== 'recording')
            return;
        this.state = 'stopping';
        this._clearUi();
        try {
            // StopScreencast flushes the file; dropping the connection instead would abort it.
            this._pending = true;
            let stopped;
            try {
                [stopped] = await busCall(this._conn, 'StopScreencast', null, '(b)', 10000);
            } finally {
                this._pending = false;
                this._live = false;
            }
            if (this.state !== 'stopping') {
                this._closeConn();
                return;
            }
            if (!stopped)
                throw new Error('the screen recorder did not finish the video');
            this._closeConn();
            this.state = 'encoding';
            const t0 = GLib.get_monotonic_time();
            const out = await this._encode();
            if (this.state !== 'encoding')
                return;
            this.state = 'done';
            this.output = out;
            console.log(`zenshot: gif ${((GLib.get_monotonic_time() - t0) / 1000).toFixed(0)} ms`);
            this._cleanup();
            try {
                copyGif(out);
            } catch (e) {
                logError(e, 'zenshot: copy GIF');
            }
            this._notifyDone(out);
        } catch (e) {
            this._fail(e);
        }
    }

    async _ffmpeg(...args) {
        const proc = Gio.Subprocess.new(['ffmpeg', '-nostdin', '-v', 'error', '-y', ...args],
            Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
        this._proc = proc;
        const [, , err] = await new Promise((resolve, reject) => proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                resolve(p.communicate_utf8_finish(res));
            } catch (e) {
                reject(e);
            }
        }));
        if (this.state !== 'encoding')
            throw new Error('discarded');
        this._proc = null;
        if (!proc.get_successful())
            throw new Error(`ffmpeg failed: ${err?.trim() || `exit ${proc.get_exit_status()}`}`);
    }

    // Two passes, so the palette pass streams instead of buffering every frame.
    async _encode() {
        const vf = `fps=${GIF_FPS},scale=w='min(${GIF_MAX},iw)':h='min(${GIF_MAX},ih)':` +
            'force_original_aspect_ratio=decrease:flags=lanczos';
        const palette = GLib.build_filenamev([this._dir, 'palette.png']);
        await this._ffmpeg('-i', this._video, '-vf', `${vf},palettegen=stats_mode=diff`, palette);
        const dir = GLib.build_filenamev([
            GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_PICTURES) || GLib.get_home_dir(),
            'Screenshots',
        ]);
        GLib.mkdir_with_parents(dir, 0o755);
        const name = `Recording From ${GLib.DateTime.new_now_local().format('%Y-%m-%d %H-%M-%S')}`;
        // unique per recording: two encodes can finish in the same second
        const part = Gio.File.new_for_path(GLib.build_filenamev([dir, `.${name}.${GLib.uuid_string_random()}.part`]));
        this._part = part;
        await this._ffmpeg('-i', this._video, '-i', palette, '-lavfi',
            `${vf}[v];[v][1:v]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
            '-loop', '0', '-f', 'gif', part.get_path());
        if (part.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size() === 0)
            throw new Error('ffmpeg wrote an empty GIF');
        for (let i = 1; ; i++) { // same directory: an atomic rename that never overwrites
            const out = Gio.File.new_for_path(GLib.build_filenamev([dir, i === 1 ? `${name}.gif` : `${name} (${i}).gif`]));
            try {
                part.move(out, Gio.FileCopyFlags.NONE, null, null);
                this._part = null;
                return out;
            } catch (e) {
                if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS))
                    throw e;
            }
        }
    }

    // Lock screen, disable, or a new session: throw the recording away.
    discard() {
        if (this.state === 'done' || this.state === 'failed' || this.state === 'discarded')
            return;
        this.state = 'discarded';
        this._cleanup();
    }

    _fail(e) {
        if (this.state === 'done' || this.state === 'failed' || this.state === 'discarded') {
            this._closeConn(); // a late error after a discard
            return;
        }
        this.state = 'failed';
        logError(e, 'zenshot: recording failed');
        this._cleanup();
        Main.notifyError('GIF recording failed', e.message);
    }

    _clearUi() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
        this._frame?.forEach(a => a.destroy());
        this._frame = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._clock = null;
    }

    // Never just drop the connection while the service records for us: it then broadcasts an
    // Error that makes the shell's own screenshot UI announce a failed screencast.
    async _closeConn() {
        const conn = this._conn;
        if (conn && this._pending) // the pending call's reply calls this again
            return;
        this._conn = null;
        if (this._watch)
            Gio.bus_unwatch_name(this._watch);
        this._watch = 0;
        if (conn && this._live) {
            this._live = false;
            try {
                await busCall(conn, 'StopScreencast', null, '(b)', 10000);
            } catch (e) {
                logError(e, 'zenshot: stop recorder');
            }
        }
        conn?.close(null, null);
        this._removeFiles();
    }

    // Once nothing writes to the temp dir any more: the recorder is closed and ffmpeg has exited.
    _removeFiles() {
        if (!this._ended || this._conn || this._proc)
            return;
        for (const f of [this._part, this._video && Gio.File.new_for_path(this._video)]) {
            try {
                f?.delete(null);
            } catch (e) {}
        }
        this._part = null;
        this._video = null;
        removeTree(this._dir);
    }

    _cleanup() {
        this._ended = true;
        this._clearUi();
        const proc = this._proc;
        if (proc) {
            proc.force_exit();
            proc.wait_async(null, () => {
                this._proc = null;
                this._removeFiles();
            });
        }
        this._closeConn(); // removes the files unless ffmpeg is still exiting
        this._onEnd?.(this);
    }

    _notifyDone(file) {
        const source = MessageTray.getSystemSource();
        const n = new MessageTray.Notification({source, title: 'GIF saved and copied', body: file.get_path(), isTransient: true});
        if (this._busy?.()) // it would show up in the capture; the message list still gets it
            n.urgency = MessageTray.Urgency.LOW;
        n.addAction('Show in Files', () => {
            Gio.DBus.session.call('org.freedesktop.FileManager1', '/org/freedesktop/FileManager1',
                'org.freedesktop.FileManager1', 'ShowItems', new GLib.Variant('(ass)', [[file.get_uri()], '']),
                null, Gio.DBusCallFlags.NONE, -1, null, null);
        });
        n.connect('activated', () => {
            try {
                Gio.app_info_launch_default_for_uri(file.get_uri(), global.create_app_launch_context(0, -1));
            } catch (e) {
                logError(e, 'zenshot: open GIF');
            }
        });
        source.addNotification(n);
    }
}

// Called on the freshly imported copy of this file, see enable().
export function start(ext) {
    const settings = ext.getSettings();
    const recordings = new Set();
    const editor = new Editor(settings, rect => {
        const rec = new Recording(rect, {
            onEnd: r => recordings.delete(r),
            busy: () => editor.active || [...recordings].some(r => r.active),
        });
        recordings.add(rec);
        rec.start();
    });
    // The shortcut stops an active recording, otherwise opens the editor.
    // IGNORE_AUTOREPEAT: holding the shortcut to stop must not reopen the selector.
    Main.wm.addKeybinding('trigger', settings, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
        Shell.ActionMode.NORMAL, () => {
            const rec = [...recordings].find(r => r.active);
            if (rec)
                rec.stop();
            else
                editor.start();
        });
    return () => {
        Main.wm.removeKeybinding('trigger');
        editor.close();
        recordings.forEach(r => r.discard()); // also runs on lock: no session-modes in metadata.json
    };
}

// ponytail: enable() re-imports this file through a symlink named after its mtime, so `make install`
// (disable + enable) runs new code without a re-login. GJS caches modules by path and ignores query
// strings, hence the symlink. Changes to this class or to metadata.json still need a re-login.
export default class Zenshot extends Extension {
    async enable() {
        const js = this.dir.get_child('extension.js');
        const tag = js.query_info('etag::value', Gio.FileQueryInfoFlags.NONE, null).get_etag();
        const link = Gio.File.new_for_path(GLib.build_filenamev(
            [GLib.get_user_runtime_dir(), 'zenshot', `${tag.replace(/\W/g, '_')}.js`]));
        if (!link.query_exists(null)) {
            GLib.mkdir_with_parents(link.get_parent().get_path(), 0o700);
            link.make_symbolic_link(js.get_path(), null);
        }
        const token = this._token = Symbol('enable');
        const live = await import(link.get_uri());
        if (this._token === token) // not disabled while importing
            this._stop = live.start(this);
    }

    disable() {
        this._token = null;
        this._stop?.();
        this._stop = null;
    }
}
