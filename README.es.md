<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/arcanex-monogram-gold-512.png">
  <img src="docs/assets/brand/arcanex-monogram-burgundy-512.png" alt="ARCANEX" width="72" height="41">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/arcanex-voice-hero-dark.svg">
  <img src="docs/assets/brand/arcanex-voice-hero-light.svg" alt="ARCANEX Voice" width="100%">
</picture>

<h1>ARCANEX Voice</h1>

**Mantenido y desarrollado por ARCANEX.**

**Infraestructura de código abierto para agentes de voz inteligentes.**

Atiende llamadas SIP, ejecuta herramientas durante la conversación y pide ayuda a una persona cuando necesites aprobación. Aloja el sistema en tu propio servidor.

[![CI](https://github.com/s-actom/arcanex-voice/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/s-actom/arcanex-voice/actions/workflows/ci.yml) · [Licencia MIT](LICENSE) · Alojamiento propio

[English](README.md) · [Português (Brasil)](README.pt-BR.md) · Español

</div>

## Demostración

![Panel de llamadas de ARCANEX Voice con actividad simulada](docs/assets/screenshots/call-dashboard.webp)

Asterisk recibe la llamada e inicia una sesión de voz. El agente puede ejecutar herramientas, esperar una decisión o transferir la llamada. La cronología muestra lo ocurrido y un proceso separado ejecuta las tareas después de colgar.

[Recorrido del producto](docs/guides/product-walkthrough.md) · [Ciclo de la llamada](docs/architecture/call-lifecycle.md)

## Funciones principales

| Función | Qué permite |
| --- | --- |
| Voz en tiempo real | Asterisk, SIP y RTP en la entrada. Motores para Gemini Live, OpenAI Realtime y simulación local. |
| Agentes y herramientas | Configura sus instrucciones y herramientas y ve el uso y los resultados en la cronología. |
| Supervisión humana | Pide aprobación, fija un plazo y una respuesta predeterminada o transfiere la llamada a una persona. |
| Contexto de quien llama | Consulta su historial y memoria, configura la retención y gestiona el seguimiento. |
| Operaciones | Aloja con Docker, administra varias organizaciones y revisa el uso y los límites de coste. |

## Arquitectura

![Diagrama de arquitectura de ARCANEX Voice](docs/assets/diagrams/arcanex-voice-architecture.svg)

Asterisk entrega el control y el audio al servicio de voz. El servicio selecciona al proveedor y registra los eventos en PostgreSQL. El panel Next.js muestra los eventos y recibe las decisiones de aprobación. Otro proceso ejecuta las tareas que quedan en cola.

[Arquitectura y límites de red](ARCHITECTURE.md)

<a name="instalar"></a>

## Inicio rápido

Usa un servidor Linux compatible con Docker. El instalador configura los servicios y crea la primera cuenta del panel.

```bash
git clone https://github.com/s-actom/arcanex-voice.git
cd arcanex-voice
bash install/install.sh
```

En el panel, usa **Simular llamada** para probar el flujo sin troncal SIP ni clave de IA. Para una llamada real, configura una troncal SIP y un proveedor de voz compatible.

Usa tu propio ordenador en lugar de un servidor: [macOS, Windows y Linux de escritorio](install/README.md#on-your-own-computer), sin dominio.

[Requisitos e instalación](install/README.md) · [Primera llamada](docs/guides/primeira-ligacao.md)

## Estado del proyecto

| Verificación | Alcance |
| --- | --- |
| Instalación y actualización | El CI prueba una instalación limpia con Docker, las migraciones y actualizaciones de PostgreSQL y el panel web. |
| Llamadas simuladas y SIP | La demostración usa el simulador. El encaminamiento SIP y la terminación de llamadas se probaron con Asterisk en un entorno aislado. |
| Proveedores reales y conectores opcionales | Requieren credenciales y configuración. La demostración funciona sin proveedores de pago ni operadores telefónicos. |

[Evidencia por función](docs/reference/capabilities.md) · [Funciones experimentales y hoja de ruta](ROADMAP.md)

## Documentación

- [Instalación y operación](install/README.md) y [referencia de despliegue](docs/guides/deployment-reference.md)
- [Arquitectura](ARCHITECTURE.md) y [ciclo de la llamada](docs/architecture/call-lifecycle.md)
- [Seguridad](SECURITY.md), [contribuciones](CONTRIBUTING.md) y [reglas de ingeniería](AGENTS.md)
- [Avisos legales y procedencia](CREDITS.md) y [inventario de licencias de terceros](THIRD_PARTY_NOTICES.md)
- [Listas de materiales de software (SBOM)](docs/sbom.md)
- [Política de mantenimiento y upstream](MAINTENANCE.md)

**Tecnologías** · TypeScript · Node.js · Next.js · PostgreSQL · Asterisk · Docker

ARCANEX Voice es un proyecto independiente de código abierto. Está mantenido y desarrollado por ARCANEX y se distribuye bajo la [licencia MIT](LICENSE), que conserva el aviso de copyright original y el aviso del titular actual de los derechos de autor.
