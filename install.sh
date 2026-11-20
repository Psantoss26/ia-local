#!/usr/bin/env bash
# Compila el esquema, enlaza la extensión en la carpeta del usuario y la activa.
set -euo pipefail

UUID="ia-local@psantoss26"
ORIGEN="$(cd "$(dirname "$0")" && pwd)/$UUID"
DESTINO="$HOME/.local/share/gnome-shell/extensions/$UUID"

glib-compile-schemas "$ORIGEN/schemas"

mkdir -p "$(dirname "$DESTINO")"
if [[ -L "$DESTINO" || ! -e "$DESTINO" ]]; then
    ln -sfn "$ORIGEN" "$DESTINO"
else
    echo "Ya existe $DESTINO y no es un enlace; bórralo a mano si quieres reinstalar." >&2
    exit 1
fi

if gnome-extensions enable "$UUID" 2>/dev/null; then
    echo "Instalada y activada."
else
    actuales="$(gsettings get org.gnome.shell enabled-extensions)"
    if [[ "$actuales" != *"$UUID"* ]]; then
        nuevas="$(python3 -c "import ast,sys;l=ast.literal_eval(sys.argv[1].replace('@as ',''));l.append(sys.argv[2]);print(l)" "$actuales" "$UUID")"
        gsettings set org.gnome.shell enabled-extensions "$nuevas"
    fi
    echo "Instalada. En Wayland cierra sesión y vuelve a entrar para cargarla."
fi
