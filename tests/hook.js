function testHook(ed, recordings) {
    if (globalThis.zenshotTested) // the reload test below re-runs start()
        return;
    globalThis.zenshotTested = true;
    GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 6, () => {
        (async () => {
            const sleep = ms => new Promise(r => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => { r(); return GLib.SOURCE_REMOVE; }));
            const seat = Clutter.get_default_backend().get_default_seat();
            const ptr = seat.create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
            const kbd = seat.create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
            const now = () => GLib.get_monotonic_time();
            const move = async (x, y) => { ptr.notify_absolute_motion(now(), x, y); await sleep(60); };
            const down = async () => { ptr.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.PRESSED); await sleep(60); };
            const up = async () => { ptr.notify_button(now(), Clutter.BUTTON_PRIMARY, Clutter.ButtonState.RELEASED); await sleep(60); };
            const drag = async (x1, y1, x2, y2) => { await move(x1, y1); await move(x1, y1); await down(); await move((x1 + x2) / 2, (y1 + y2) / 2); await move(x2, y2); await up(); };
            const key = async (sym, ctrl = false) => {
                if (ctrl) kbd.notify_keyval(now(), Clutter.KEY_Control_L, Clutter.KeyState.PRESSED);
                kbd.notify_keyval(now(), sym, Clutter.KeyState.PRESSED);
                await sleep(30);
                kbd.notify_keyval(now(), sym, Clutter.KeyState.RELEASED);
                if (ctrl) kbd.notify_keyval(now(), Clutter.KEY_Control_L, Clutter.KeyState.RELEASED);
                await sleep(80);
            };
            const centre = b => { const [x, y] = b.get_transformed_position(); const [w, h] = b.get_transformed_size(); return [x + w / 2, y + h / 2]; };
            const shortcut = async () => { // Super+Shift+A, the default trigger
                for (const k of [Clutter.KEY_Super_L, Clutter.KEY_Shift_L, Clutter.KEY_a]) kbd.notify_keyval(now(), k, Clutter.KeyState.PRESSED);
                await sleep(30);
                for (const k of [Clutter.KEY_a, Clutter.KEY_Shift_L, Clutter.KEY_Super_L]) kbd.notify_keyval(now(), k, Clutter.KeyState.RELEASED);
                await sleep(100);
            };
            const waitRec = async rec => { for (let t = 0; t < 30000 && !['done', 'failed', 'discarded'].includes(rec.state); t += 200) await sleep(200); return rec.state; };
            const gifSize = path => { const b = GLib.file_get_contents(path)[1]; return [String.fromCharCode(...b.slice(0, 6)), b[6] | b[7] << 8, b[8] | b[9] << 8]; };
            const redEdge = async path => { // reddish pixels on the border of the first frame
                const {default: GdkPixbuf} = await import('gi://GdkPixbuf');
                const pb = GdkPixbuf.Pixbuf.new_from_file(path), px = pb.get_pixels(), rs = pb.get_rowstride(), n = pb.get_n_channels(), w = pb.get_width(), h = pb.get_height();
                let red = 0; const at = (x, y) => { const i = y * rs + x * n; if (px[i] > 180 && px[i + 1] < 80 && px[i + 2] < 80) red++; };
                for (let x = 0; x < w; x++) { at(x, 0); at(x, h - 1); }
                for (let y = 0; y < h; y++) { at(0, y); at(w - 1, y); }
                return red;
            };
            const gifRec = async sel => { await ed.start(); await sleep(300); ed._sel = sel; await ed._enterEdit(); ed._setMode('gif'); ed._startRecording(); return [...recordings].at(-1); };
            const probe = path => new Promise(r => { // [frames, seconds]
                const p = Gio.Subprocess.new(['ffprobe', '-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames:format=duration', '-of', 'default=nw=1:nk=1', path], Gio.SubprocessFlags.STDOUT_PIPE);
                p.communicate_utf8_async(null, null, (o, res) => { const [, out] = o.communicate_utf8_finish(res); const [f, d] = out.trim().split('\n'); r([+f, Math.round(+d)]); });
            });
            const frames = () => Main.layoutManager.uiGroup.get_children().filter(a => a.style === 'background-color: #e01b24;').length;
            const T = (n, v) => console.log('T: ' + n + ' = ' + JSON.stringify(v));
            const run = (...argv) => new Promise(r => Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE).wait_check_async(null, (p, res) => r(p.wait_check_finish(res))));
            try {
                // run 1: full flow ending in Ctrl+C
                await move(1, 1);
                await ed.start(); await sleep(300);
                T('active after start', ed.active); T('modalCount', Main.modalCount);
                await drag(200, 150, 800, 450); await sleep(300);
                T('phase', ed._phase); T('sel', ed._sel);
                const shot = async path => {
                    const [c, sc] = await new Shell.Screenshot().screenshot_stage_to_content();
                    const f = Gio.File.new_for_path(path).replace(null, false, Gio.FileCreateFlags.NONE, null);
                    await Shell.Screenshot.composite_to_stream(c.get_texture(), 0, 0, -1, -1, sc, null, 0, 0, 1, f);
                    f.close(null);
                };
                const ui = GLib.getenv('ZENSHOT_TEST_UI');
                const [bx, by] = centre(ed._toolBtns.line); await move(bx, by); await sleep(300);
                T('tooltip on hover', !!ed._tip);
                if (ui) await shot(ui + '-tip.png');
                await down(); await up();
                T('tooltip gone after click', !ed._tip);
                T('default colour', ed._color);
                const [cx, cy] = centre(ed._colorBtn); await move(cx, cy); await down(); await up(); await sleep(200);
                T('palette open', !!ed._palette);
                if (ui) await shot(ui + '-palette.png');
                const [px, py] = centre(ed._swatches[5]); await move(px, py); await down(); await up(); await sleep(200);
                T('colour after pick', ed._color); T('palette closed', !ed._palette);
                T('anns after palette clicks', ed._anns.length);
                await move(cx, cy); await down(); await up(); await sleep(150);
                await key(Clutter.KEY_Escape);
                T('esc closes palette only', [ed.active, !!ed._palette]);
                T('tool after click Line', ed._tool);
                await drag(250, 200, 600, 260);
                T('anns after line', ed._anns.length);
                const [rx, ry] = centre(ed._toolBtns.blur); await move(rx, ry); await down(); await up();
                await drag(300, 300, 500, 400);
                T('anns after blur', ed._anns.length);
                const [tx, ty] = centre(ed._toolBtns.text); await move(tx, ty); await down(); await up();
                await move(300, 180); await down(); await up(); await sleep(200);
                T('entry open', !!ed._entry);
                await key(Clutter.KEY_h); await key(Clutter.KEY_i); await key(Clutter.KEY_Return);
                T('anns after text', ed._anns.map(a => a.type + (a.text ? ':' + a.text : '')));
                await key(Clutter.KEY_z, true);
                T('anns after ctrl+z', ed._anns.length);
                const out = GLib.getenv('ZENSHOT_TEST_OUT');
                if (out)
                    GLib.file_set_contents(out, ed._renderPng().get_data());
                await key(Clutter.KEY_c, true); await sleep(300);
                T('active after ctrl+c', ed.active); T('modalCount after', Main.modalCount);
                await new Promise(r => St.Clipboard.get_default().get_content(St.ClipboardType.CLIPBOARD, 'image/png', (c, b) => { T('clipboard bytes', b ? b.get_size() : null); r(); }));

                // run 2: Escape in selection phase, then Escape in edit phase
                await ed.start(); await sleep(300);
                await key(Clutter.KEY_Escape); await sleep(200);
                T('active after esc (select)', ed.active); T('modalCount', Main.modalCount);
                await ed.start(); await sleep(300);
                await drag(200, 150, 800, 450); await sleep(300);
                await key(Clutter.KEY_Escape); await sleep(200);
                T('active after esc (edit)', ed.active); T('modalCount', Main.modalCount);
                // run 3: Escape while text entry open should only close the entry
                await ed.start(); await sleep(300);
                await drag(200, 150, 800, 450); await sleep(300);
                const [t2x, t2y] = centre(ed._toolBtns.text); await move(t2x, t2y); await down(); await up();
                await move(300, 180); await down(); await up(); await sleep(200);
                await key(Clutter.KEY_Escape);
                T('after esc w/ entry: active,entry', [ed.active, !!ed._entry]);
                await key(Clutter.KEY_Escape);
                T('after 2nd esc active', ed.active); T('modalCount', Main.modalCount);
                // window capture: two overlapping GTK4 windows, b on top of a
                const launcher = new Gio.SubprocessLauncher({flags: Gio.SubprocessFlags.NONE});
                launcher.setenv('WAYLAND_DISPLAY', GLib.getenv('WAYLAND_DISPLAY') ?? 'wayland-0', true);
                launcher.setenv('GDK_BACKEND', 'wayland', true);
                const gtkWin = title => launcher.spawnv(['gjs', '-c', `imports.gi.versions.Gtk = '4.0'; const {Gtk, GLib} = imports.gi; Gtk.init(); new Gtk.Window({title: '${title}', default_width: 500, default_height: 400}).present(); new GLib.MainLoop(null, false).run();`]);
                const findWin = async title => { for (let i = 0; i < 50; i++) { const w = global.get_window_actors().map(a => a.meta_window).find(w => w.get_title() === title); if (w) return w; await sleep(100); } throw new Error('no window ' + title); };
                gtkWin('zenshot-a'); const wa = await findWin('zenshot-a');
                gtkWin('zenshot-b'); const wb = await findWin('zenshot-b');
                await sleep(500);
                await ed.start(); await sleep(300);
                T('overview open, windows offered', [Main.overview.visible, ed._wins.length]);
                await key(Clutter.KEY_Escape); await sleep(200);
                Main.overview.hide(); await sleep(1000);
                wa.move_frame(true, 100, 100); wb.move_frame(true, 400, 300); wb.activate(global.get_current_time());
                await sleep(500);
                const fr = w => { const r = w.get_frame_rect(); return {x: r.x, y: r.y, w: r.width, h: r.height}; };
                const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
                T('window rects', [fr(wa), fr(wb)]);
                const click = async (x, y) => { await move(1, 1); await move(x, y); await ed.start(); await sleep(300); await move(x + 1, y); await move(x, y); await down(); await up(); await sleep(400); const r = [ed._phase, ed._sel]; await key(Clutter.KEY_Escape); await sleep(200); return r; };
                let [ph, sel] = await click(150, 150);
                T('click selects window under pointer', [ph, same(sel, fr(wa))]);
                [ph, sel] = await click(450, 350);
                T('click on overlap selects top window', [ph, same(sel, fr(wb))]);
                await move(1, 1); await ed.start(); await sleep(300);
                await move(160, 160); T('hover highlights window', same(ed._hover, fr(wa))); if (ui) await shot(ui + '-hover.png');
                await drag(150, 150, 250, 220); await sleep(400);
                T('drag over window selects area', [ed._phase, ed._sel]);
                await key(Clutter.KEY_Escape); await sleep(200);
                await move(1, 1); await ed.start(); await sleep(300);
                await drag(150, 150, 450, 152); await sleep(400);
                T('thin drag over window selects nothing', [ed._phase, ed._sel]);
                await key(Clutter.KEY_Escape); await sleep(200);
                await move(1, 1); await ed.start(); await sleep(300);
                await move(160, 160); T('hover outline inside the window', same(fr(wa), (([x, y], [w, h]) => ({x, y, w, h}))(ed._border.get_position(), ed._border.get_size())));
                const ev = {get_button: () => 1, get_coords: () => [160, 160]}; // second click lands while the first crop is pending
                ed._press(ev); ed._release(ev); ed._press(ev); ed._release(ev); await sleep(600);
                T('double click: one editor', [ed.active, ed._phase, ed._root.get_children().filter(c => c instanceof St.DrawingArea).length]);
                await key(Clutter.KEY_Escape); await sleep(200);
                const short = Main.layoutManager.monitors.find(m => m.height === 900); // window hangs off its bottom
                wa.move_frame(true, short.x + 100, 700); await sleep(500);
                await move(1, 1); await ed.start(); await sleep(300);
                T('window clipped to its monitor', [fr(wa).y + fr(wa).h > 900, same(ed._winAt(short.x + 150, 750), {x: short.x + 100, y: 700, w: 500, h: 200})]);
                await key(Clutter.KEY_Escape); await sleep(200);
                // resize: drag a corner, then an edge; the arrow drawn first stays put on screen
                await move(1, 1); await ed.start(); await sleep(300);
                await drag(200, 150, 600, 450); await sleep(400);
                await drag(300, 200, 400, 250);
                await drag(600, 450, 700, 500); await sleep(400);
                T('resize corner', [ed._phase, ed._sel, ed._base.getWidth(), ed._base.getHeight()]);
                await drag(200, 300, 100, 300); await sleep(400);
                T('resize edge', [ed._sel, ed._anns.map(a => [a.x1, a.y1, a.x2, a.y2])]);
                await key(Clutter.KEY_Escape); await sleep(200);
                // GIF mode: toolbar toggle, G, resize, record, stop with the shortcut
                await move(1, 1); await ed.start(); await sleep(300);
                await drag(300, 200, 700, 500); await sleep(400);
                T('gif: screenshot mode first', [ed._phase, ed._mode, ed._recordBtn.visible, ed._toolBtns.pen.visible]);
                const [gx, gy] = centre(ed._modeBtns.gif); await move(gx, gy); await move(gx, gy); await down(); await up(); await sleep(200);
                if (ui) await shot(ui + '-gif.png');
                T('gif: toolbar toggle', [ed._phase, ed._mode, ed._shots.every(a => !a.visible), ed._area.visible, ed._recordBtn.visible, ed._toolBtns.pen.visible, ed._handles[0].visible, ed._anns.length]);
                await key(Clutter.KEY_g); const back = [ed._phase, ed._mode, ed._shots.every(a => a.visible)]; await key(Clutter.KEY_g);
                T('gif: G toggles', [back, ed._phase, ed._mode]);
                await drag(700, 500, 800, 550); await sleep(300);
                T('gif: resize while armed', [ed._phase, ed._sel]);
                await key(Clutter.KEY_Return); await sleep(100);
                const rec = [...recordings][0];
                T('gif: enter closes overlay and records', [ed.active, Main.modalCount, rec?.rect, frames()]);
                await sleep(2500);
                T('gif: recording', rec.state);
                await shortcut();
                T('gif: shortcut stops', [rec.state !== 'recording', ed.active]);
                T('gif: finished', await waitRec(rec));
                const out1 = rec.output?.get_path();
                T('gif: file', out1 && gifSize(out1));
                // read it the way Wayland clients do, through mutter's selection (St.Clipboard.get_content
                // returns a bogus GBytes for text/* types)
                const clip = mime => new Promise(r => { const o = Gio.MemoryOutputStream.new_resizable(); global.display.get_selection().transfer_async(Meta.SelectionType.SELECTION_CLIPBOARD, mime, -1, o, null, (sel, res) => { sel.transfer_finish(res); o.close(null); r(new TextDecoder().decode(o.steal_as_bytes().get_data())); }); });
                T('gif: copied to clipboard', [St.Clipboard.get_default().get_mimetypes(St.ClipboardType.CLIPBOARD), await clip('text/uri-list') === Gio.File.new_for_path(out1).get_uri() + '\r\n']);
                T('gif: no red frame in the gif', out1 && await redEdge(out1));
                T('gif: cleaned up', [GLib.file_test(rec._dir, GLib.FileTest.EXISTS), GLib.file_test(out1 + '.part', GLib.FileTest.EXISTS), frames(), recordings.size]);
                const rec2 = await gifRec({x: 300, y: 200, w: 200, h: 150}); await sleep(1500);
                const st2 = rec2.state; rec2.discard(); await sleep(1500);
                T('gif: discard', [st2, rec2.state, rec2.output ?? null, GLib.file_test(rec2._dir, GLib.FileTest.EXISTS), frames(), recordings.size]);
                const rec3 = await gifRec({x: 300, y: 200, w: 200, h: 150}); rec3.stop();
                T('gif: stop while starting is applied', [await waitRec(rec3), !!rec3.output]);
                // annotations block GIF mode; back to screenshot after a resize re-crops
                await move(1, 1); await ed.start(); await sleep(300); await drag(300, 200, 700, 500); await sleep(400);
                await drag(350, 250, 450, 300); await key(Clutter.KEY_g);
                T('gif: blocked by annotations', [ed._anns.length, ed._phase, ed._mode, ed._tip?.text]);
                await key(Clutter.KEY_z, true); await key(Clutter.KEY_g);
                T('gif: allowed after undo', [ed._phase, ed._mode]);
                await drag(700, 500, 750, 520); await sleep(300); await key(Clutter.KEY_g); await sleep(400);
                T('gif: back to screenshot re-crops', [ed._phase, ed._mode, ed._base.getWidth(), ed._base.getHeight(), ed._shots.every(a => a.visible), ed._area.visible]);
                await key(Clutter.KEY_Escape); await sleep(200);
                const rec6 = await gifRec({x: 300, y: 200, w: 200, h: 150}); rec6.discard(); await sleep(3000);
                T('gif: discard while starting', [rec6.state, GLib.file_test(rec6._dir, GLib.FileTest.EXISTS), recordings.size]);
                const rec8 = await gifRec({x: 300, y: 200, w: 200, h: 150});
                for (let i = 0; i < 200 && !rec8._pending; i++) await sleep(5);
                const pend8 = rec8._pending; rec8.discard(); for (let i = 0; i < 100 && (rec8._conn || GLib.file_test(rec8._dir, GLib.FileTest.EXISTS)); i++) await sleep(100);
                T('gif: discard while the recorder starts', [pend8, rec8.state, rec8._live, rec8._conn, GLib.file_test(rec8._dir, GLib.FileTest.EXISTS)]);
                // two recordings finishing in the same second keep both GIFs
                const ra = await gifRec({x: 100, y: 100, w: 200, h: 150}), rb = await gifRec({x: 400, y: 100, w: 200, h: 150});
                await sleep(1500); ra.stop(); rb.stop();
                const [sa, sb] = [await waitRec(ra), await waitRec(rb)];
                T('gif: same-second recordings', [sa, sb, ra.output?.get_path() !== rb.output?.get_path(), !!ra.output?.query_exists(null), !!rb.output?.query_exists(null)]);
                // the recorder service dies mid-recording
                const rk = await gifRec({x: 300, y: 200, w: 200, h: 150}); await sleep(1500);
                const [pid] = Gio.DBus.session.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', 'GetConnectionUnixProcessID', new GLib.Variant('(s)', ['org.gnome.Shell.Screencast']), null, Gio.DBusCallFlags.NONE, -1, null).deepUnpack();
                GLib.spawn_command_line_async(`kill -9 ${pid}`); await sleep(1500);
                T('gif: recorder crash', [rk.state, frames(), GLib.file_test(rk._dir, GLib.FileTest.EXISTS), recordings.size]);
                // bigger than the 960 px cap, with motion: a window slides across, then 2 s of stillness
                wb.move_frame(true, 150, 150); await sleep(300);
                const rec7 = await gifRec({x: 100, y: 100, w: 1200, h: 600}); await sleep(500);
                const t7 = GLib.get_monotonic_time();
                for (let i = 0; i < 20; i++) { wb.move_frame(true, 150 + i * 30, 150); await sleep(100); }
                await sleep(2000); rec7.stop();
                const wall7 = Math.round((GLib.get_monotonic_time() - t7) / 1e6);
                T('gif: large', [await waitRec(rec7), rec7.output && gifSize(rec7.output.get_path()).slice(1)]);
                const [n7, d7] = rec7.output ? await probe(rec7.output.get_path()) : [0, 0];
                T('gif: animated, keeps the still tail', [n7 > 10, d7 >= wall7, n7, d7, wall7]);
                // the top-bar stop button
                const ri = await gifRec({x: 300, y: 300, w: 200, h: 150}); await sleep(2500);
                const ind = Object.entries(Main.panel.statusArea).find(([k]) => k.startsWith('zenshot-recording-'))?.[1];
                const clock = ind?.get_first_child()?.get_first_child()?.text;
                const [ix, iy] = centre(ind); await move(ix, iy); await move(ix, iy); await down(); await up();
                T('gif: top-bar stop button', [clock, ri.state !== 'recording', await waitRec(ri), Object.keys(Main.panel.statusArea).some(k => k.startsWith('zenshot-recording-'))]);
                Recording.limit = 2;
                const rec4 = await gifRec({x: 300, y: 200, w: 200, h: 150});
                T('gif: time limit stops it', await waitRec(rec4));
                Recording.limit = GIF_LIMIT;
                // mixed scales: Meta-0 at 1, Meta-1 (1920x1080) at 2, in both layout modes
                const views = () => [Main.layoutManager.monitors.map(m => [m.x, m.y, m.width, m.height, m.geometry_scale]), global.stage.peek_stage_views().map(v => v.get_scale())];
                const layout = async mode => { await run('/usr/bin/python3', '/usr/bin/gdctl', 'set', '-l', mode, '-L', '-M', 'Meta-0', '-p', '-L', '-M', 'Meta-1', '-s', '2', '--right-of', 'Meta-0'); await sleep(1000); T('views ' + mode, views()); };
                const crop = async (x, y, w, h) => { await ed.start(); await sleep(300); ed._sel = {x, y, w, h}; await ed._enterEdit(); const r = [ed._base.getWidth(), ed._base.getHeight()]; await key(Clutter.KEY_Escape); await sleep(200); return r; };
                await layout('physical');
                T('crop scale 2, physical', await crop(1700, 50, 200, 200));
                await layout('logical');
                T('crop scale 2, logical', await crop(1700, 50, 200, 200));
                T('crop across monitors, logical', await crop(1500, 100, 200, 100));
                T('crop scale 1, logical', await crop(200, 150, 600, 300));
                const s2 = Main.layoutManager.monitors.find(m => m.geometry_scale === 2);
                const rec5 = await gifRec({x: s2.x + 100, y: s2.y + 100, w: 300, h: 200}); await sleep(2000); rec5.stop();
                T('gif: scale 2', [await waitRec(rec5), rec5.output && gifSize(rec5.output.get_path()).slice(1), rec5.output && await redEdge(rec5.output.get_path())]);
                console.log('zenshot-test: DONE');
            } catch (e) {
                logError(e, 'zenshot-test failed');
            }
            ed.close();

            // live reload: change the installed code, then disable + enable with the CLI, as `make install` does
            try {
                const uuid = 'zenshot@local';
                const js = Gio.File.new_for_path(GLib.build_filenamev([GLib.get_user_data_dir(), 'gnome-shell', 'extensions', uuid, 'extension.js']));
                const src = new TextDecoder().decode(js.load_contents(null)[1]);
                js.replace_contents(new TextEncoder().encode(src + "\nconsole.log('T: reloaded code ran');\n"), null, false, Gio.FileCreateFlags.NONE, null);
                T('cli disable/enable', [await run('gnome-extensions', 'disable', uuid), await run('gnome-extensions', 'enable', uuid)]);
                await sleep(1000);
                const ext = Main.extensionManager.lookup(uuid);
                T('state after reload', [ext.state, ext.stateObj._stop !== null]);
            } catch (e) {
                logError(e, 'zenshot-test reload failed');
            }
            await sleep(500);
            console.log('zenshot-test: QUIT'); // shutdown noise after this line is not ours
            global.context.terminate();
        })();
        return GLib.SOURCE_REMOVE;
    });
}
