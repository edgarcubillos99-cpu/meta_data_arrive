# Operación de Secretos con Infisical

Este servicio utiliza **Infisical de forma obligatoria y nativa** mediante el SDK oficial `@infisical/sdk` y autenticación **Universal Auth (Machine Identity)** al iniciar el proceso (`src/main.ts`), antes de cargar y validar la configuración de NestJS (`AppModule` / `ConfigModule`).

## 1. Arquitectura y principios obligatorios

- **Sin CLI en producción:** la imagen de producción (`Dockerfile`) no instala la CLI de Infisical ni incluye archivos `.env` ni secretos de aplicación en disco.
- **Fail-fast obligatorio:** no existe modo opcional ni fallback a `.env` sin Infisical. Si falta cualquier variable de bootstrap, si se pasa `INFISICAL_ENABLED=false` o si Infisical no responde dentro del timeout configurado, el proceso aborta inmediatamente al arrancar (código de salida `1`).
- **Servidores independientes entre local y producción:**
  - **Desarrollo local:** usa un servidor Infisical self-hosted local (por ejemplo `http://127.0.0.1:8088`) y únicamente el entorno `dev`.
  - **Producción:** usa el servidor Infisical corporativo independiente (entorno `prod` o el slug configurado en ese servidor), desplegado en infraestructura separada del servicio y de RabbitMQ.
  - **Sin default a Infisical Cloud:** `INFISICAL_DOMAIN` es siempre obligatorio para evitar enviar credenciales a la nube por error.
- **Carga al arranque (sin timers en segundo plano):** los secretos se consultan una única vez al iniciar con `expandSecretReferences=true` e `includeImports=true`, sin auto-refresh en segundo plano. Para aplicar cambios o rotaciones, reinicia el servicio.
- **Logs seguros:** nunca se registran `INFISICAL_CLIENT_SECRET`, tokens JWT ni valores de secretos en logs ni errores. Al arrancar solo se registran metadatos seguros: `site_url`, `environment`, `secret_path`, `loaded`, `applied`, `skipped`.

## 2. Variables de bootstrap y ajuste

### Bloque obligatorio (único bloque necesario en el host/servidor)

| Variable | Obligatoria | Alias admitido | Valor por defecto | Descripción |
| --- | --- | --- | --- | --- |
| `INFISICAL_CLIENT_ID` | Sí | — | — | Client ID de la Machine Identity (Universal Auth). |
| `INFISICAL_CLIENT_SECRET` | Sí | — | — | Client Secret de la Machine Identity (Universal Auth). |
| `INFISICAL_PROJECT_ID` | Sí | `INFISICAL_PROJECT_SLUG` | — | ID (UUID) o slug del proyecto en Infisical. |
| `INFISICAL_ENV` | Sí | `INFISICAL_ENVIRONMENT` | — | Slug del entorno en Infisical (ej. `dev` en local, `prod` en servidor). |
| `INFISICAL_PATH` | No | `INFISICAL_SECRET_PATH` | `/` | Ruta de carpeta dentro del proyecto de Infisical. |
| `INFISICAL_DOMAIN` | Sí | — | — | URL base del servidor Infisical (`http://...` o `https://...`). |

> [!IMPORTANT]
> `INFISICAL_ENABLED=false` (o `0`, `no`, `off`) está explícitamente prohibido y hace fallar el arranque con un error claro.

### Variables opcionales de ajuste

| Variable | Valor por defecto | Descripción |
| --- | --- | --- |
| `INFISICAL_RECURSIVE` | `false` | Si es `true`, carga secretos recursivamente desde subcarpetas bajo `INFISICAL_PATH`. |
| `INFISICAL_OVERRIDE_ENV` | `true` | Controla la precedencia entre variables ya presentes en el entorno y las recibidas desde Infisical. |
| `INFISICAL_TIMEOUT_SECONDS` | `15` | Tiempo máximo total (en segundos) para autenticar y consultar secretos al arrancar. |
| `INFISICAL_CA_CERT_PATH` | — | Ruta a archivo PEM de CA privada para validar TLS contra un Infisical interno. |
| `INFISICAL_CA_CERT` | — | Certificado PEM de CA privada en línea (admite `\n` escapados). |

### Reglas de precedencia (`INFISICAL_OVERRIDE_ENV`)

1. Las claves con prefijo `INFISICAL_*` **nunca** son sobrescritas por secretos remotos.
2. Un valor vacío (`""`) proveniente de Infisical **nunca** pisa una variable ya existente en el entorno local.
3. Con `INFISICAL_OVERRIDE_ENV=true` (por defecto): los valores no vacíos de Infisical prevalecen como fuente de verdad sobre placeholders locales.
4. Con `INFISICAL_OVERRIDE_ENV=false`: los valores locales no vacíos tienen prioridad y Infisical rellena únicamente las variables ausentes o vacías.

## 3. Bootstrap en desarrollo local

1. **Verifica tu perfil activo de la CLI local de Infisical:**

   ```bash
   infisical profile list
   ```

2. **Crea el proyecto en tu Infisical local (si aún no existe) y carga variables solo en `dev`:**
   - Crea el proyecto `meta_data_arrive`.
   - Carga las variables del servicio únicamente en el entorno `dev` (deja `prod` vacío en el servidor local para evitar confusiones).
   - Consulta `.env.example` para ver el inventario completo de variables `# Obligatorias`, `# Opcionales` y `# Configuraciones`.

3. **Crea una Machine Identity de solo lectura (`viewer`):**
   - Crea una Machine Identity en la organización local.
   - Habilita **Universal Auth** y genera un `Client Secret`.
   - Asígnala al proyecto `meta_data_arrive` con rol `viewer` (solo lectura).

4. **Crea `.env` local (solo el bloque bootstrap, con permisos `600`):**

   ```bash
   cat <<'EOF' > .env
   INFISICAL_CLIENT_ID=<tu-client-id>
   INFISICAL_CLIENT_SECRET=<tu-client-secret>
   INFISICAL_PROJECT_ID=<tu-project-id>
   INFISICAL_ENV=dev
   INFISICAL_PATH=/
   INFISICAL_DOMAIN=http://127.0.0.1:8088
   EOF
   chmod 600 .env
   ```

   `.env` y `.env.prod` están ignorados en `.gitignore` y `.dockerignore`.

5. **Uso con Docker Compose en local:**
   - `docker-compose.yml` solo reenvía las variables `INFISICAL_*` y no define defaults hardcodeados de la app que pisen Infisical.
   - Como el contenedor corre en su propia red, si tu Infisical local escucha en el host (`127.0.0.1:8088`), apunta `INFISICAL_DOMAIN=http://host.docker.internal:8088` al ejecutar con Docker Compose (el servicio ya incluye `extra_hosts: host.docker.internal:host-gateway`).
   - Si utilizas el contenedor `clamav` de `docker-compose.yml`, configura `CLAMAV_HOST=clamav` en Infisical (o pasa `CLAMAV_HOST=clamav` con `INFISICAL_OVERRIDE_ENV=false` en tu entorno local).

## 4. Despliegue en producción (servidores dedicados)

En producción, el servidor Infisical corporativo, RabbitMQ y el servidor de aplicación corren de forma independiente:

1. En el servidor Infisical de producción, crea el proyecto `meta_data_arrive` y carga las variables en el entorno correspondiente (ej. `prod`), asegurándote de incluir siempre `PORT`, `APP_BASE_URL`, `META_VERIFY_TOKEN`, `META_APP_SECRET` y `RABBITMQ_URI`.
2. Crea una **Machine Identity** dedicada al servicio con **Universal Auth**, restringe `Trusted IPs` a la IP del servidor de aplicación si aplica y asigna rol `viewer` únicamente sobre este proyecto.
3. Inyecta **solo** las 6 variables `INFISICAL_*` (más `INFISICAL_CA_CERT_PATH` o `INFISICAL_CA_CERT` si el servidor Infisical usa una CA corporativa privada) en el entorno del contenedor o servicio (`systemd`, `docker run --env-file`, Portainer, etc.):

   ```bash
   docker build -t meta_data_arrive:prod .

   docker run -d --name meta_data_arrive \
     -p 3000:3000 \
     -e INFISICAL_CLIENT_ID="<prod-client-id>" \
     -e INFISICAL_CLIENT_SECRET="<prod-client-secret>" \
     -e INFISICAL_PROJECT_ID="<prod-project-id>" \
     -e INFISICAL_ENV="prod" \
     -e INFISICAL_PATH="/" \
     -e INFISICAL_DOMAIN="https://infisical.tu-empresa.com" \
     meta_data_arrive:prod
   ```

4. **Certificado de CA privada:** monta el certificado en solo lectura dentro del contenedor (ej. `-v /etc/ssl/certs/corp-ca.pem:/run/certs/ca.pem:ro`) y define `INFISICAL_CA_CERT_PATH=/run/certs/ca.pem`.
5. **Rotación de secretos:** tras actualizar cualquier variable en Infisical (o rotar el `INFISICAL_CLIENT_SECRET`), actualiza el secreto en el orquestador si corresponde y reinicia el contenedor/proceso para recargar la configuración.

## 5. Troubleshooting

### `Missing mandatory Infisical bootstrap variable(s): ...`
Falta alguna de las variables obligatorias de bootstrap (`INFISICAL_CLIENT_ID`, `INFISICAL_CLIENT_SECRET`, `INFISICAL_PROJECT_ID`, `INFISICAL_ENV`, `INFISICAL_DOMAIN`). Verifica el archivo `.env` local o las variables de entorno del contenedor.

### `Infisical is mandatory and cannot be disabled (INFISICAL_ENABLED=false)`
Elimina `INFISICAL_ENABLED=false` del entorno. El servicio no permite operar sin Infisical.

### `Infisical bootstrap timed out after 15s`
- Confirma conectividad de red y firewall hacia `INFISICAL_DOMAIN`.
- En Docker local, recuerda usar `http://host.docker.internal:8088` en lugar de `http://127.0.0.1:8088` porque `127.0.0.1` dentro del contenedor apunta al propio contenedor.
- Si el enlace corporativo tiene latencia elevada, ajusta `INFISICAL_TIMEOUT_SECONDS`.

### Error TLS (`UNABLE_TO_VERIFY_LEAF_SIGNATURE` / `SELF_SIGNED_CERT_IN_CHAIN`)
Tu instancia Infisical usa un certificado emitido por una CA privada. Configura `INFISICAL_CA_CERT_PATH` o `INFISICAL_CA_CERT` con la cadena PEM de la CA raíz/intermedia.

### Error HTTP 401 / 403 al autenticar o listar secretos
- Verifica que `INFISICAL_CLIENT_ID` y `INFISICAL_CLIENT_SECRET` pertenezcan al servidor configurado en `INFISICAL_DOMAIN` (no mezcles credenciales de local con producción).
- Comprueba que la Machine Identity tenga rol `viewer` asignado al proyecto `INFISICAL_PROJECT_ID`.
- Revisa `Trusted IPs` y expiración del `Client Secret` en Universal Auth.

### `Variables de entorno inválidas` tras cargar Infisical
Infisical respondió correctamente, pero falta o tiene formato inválido alguna variable obligatoria de la aplicación (`PORT`, `META_VERIFY_TOKEN`, `META_APP_SECRET`, `RABBITMQ_URI`). Verifica que estén definidas en el entorno (`INFISICAL_ENV`) y ruta (`INFISICAL_PATH`) correctos dentro de Infisical.
