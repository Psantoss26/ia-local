# IA local

Extensión de GNOME Shell (49–51) para el servidor local de llama.cpp en modo router (`ia-local.service`).

- **Barra superior:** icono con el estado (gris: parado · blanco: en espera · ámbar: cargando · verde: generando) y el modelo o los tok/s en vivo.
- **Controles:** iniciar/parar el servicio, activar/desactivar el arranque con el PC (`systemctl --user enable/disable`), cargar/descargar cada modelo.
- **Ahora:** fase (en espera / procesando el prompt / generando), tok/s, contexto usado y peticiones de la instancia.
- **Consumo:** GPU (uso, temperatura, potencia), VRAM total y la de llama.cpp, RAM y CPU del router y sus instancias.
- **Estadísticas:** tokens de entrada y salida, peticiones, tok/s medio, cargas, tiempo cargado y tiempo generando por modelo, para hoy, 7 días, 30 días y en total. Se guardan en `~/.local/share/ia-local/history.json`.

La extensión solo consulta `/metrics` y `/slots` de los modelos **ya cargados**, siempre con `autoload=false`, para no provocar ninguna carga.

## Requisitos

Para contar tokens, `~/ia-local/models.ini` necesita `metrics = true` en `[*]`; el cambio se aplica al reiniciar el servicio. Sin esa línea siguen funcionando el estado, el contexto, los tok/s en vivo y las peticiones.

## Instalar

```bash
./install.sh
```

En Wayland, cierra sesión y vuelve a entrar para cargarla.

## Tests

```bash
gjs -m tests/run.js
```

## Licencia

[MIT](LICENSE)
