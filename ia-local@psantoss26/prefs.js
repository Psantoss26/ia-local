import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

export default class IaLocalPrefs extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();
        window.add(page);

        const server = new Adw.PreferencesGroup({title: 'Servidor'});
        page.add(server);
        for (const [key, title] of [
            ['service-name', 'Servicio systemd de usuario'],
            ['server-url', 'URL del router'],
            ['preset-path', 'Archivo de modelos'],
        ]) {
            const row = new Adw.EntryRow({title});
            settings.bind(key, row, 'text', Gio.SettingsBindFlags.DEFAULT);
            server.add(row);
        }

        const view = new Adw.PreferencesGroup({title: 'Vista'});
        page.add(view);
        const label = new Adw.SwitchRow({title: 'Modelo y tok/s en la barra'});
        settings.bind('show-label', label, 'active', Gio.SettingsBindFlags.DEFAULT);
        view.add(label);

        const refresh = new Adw.SpinRow({
            title: 'Segundos entre lecturas',
            adjustment: new Gtk.Adjustment({lower: 1, upper: 60, step_increment: 1}),
        });
        settings.bind('refresh-seconds', refresh, 'value', Gio.SettingsBindFlags.DEFAULT);
        view.add(refresh);

        const keep = new Adw.SpinRow({
            title: 'Días de histórico',
            subtitle: 'Se guarda en ~/.local/share/ia-local/history.json',
            adjustment: new Gtk.Adjustment({lower: 7, upper: 3650, step_increment: 30}),
        });
        settings.bind('history-days', keep, 'value', Gio.SettingsBindFlags.DEFAULT);
        view.add(keep);
    }
}
