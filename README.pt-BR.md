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

**Mantido e desenvolvido pela ARCANEX.**

**Infraestrutura de código aberto para agentes de voz inteligentes.**

Atenda ligações SIP, execute ferramentas durante a conversa e peça ajuda a uma pessoa quando precisar de aprovação. Rode o sistema no seu próprio servidor.

[![CI](https://github.com/s-actom/arcanex-voice/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/s-actom/arcanex-voice/actions/workflows/ci.yml) · [Licença MIT](LICENSE) · Hospedagem própria

[English](README.md) · Português (Brasil) · [Español](README.es.md)

</div>

## Veja em funcionamento

![Painel de chamadas do ARCANEX Voice com atividade simulada](docs/assets/screenshots/call-dashboard.webp)

O Asterisk recebe a ligação e inicia uma sessão de voz. O agente pode executar ferramentas, aguardar uma decisão ou transferir a chamada. A linha do tempo mostra o que aconteceu, e um processo separado executa as tarefas após o desligamento.

[Tour do produto](docs/guides/product-walkthrough.md) · [Ciclo da chamada](docs/architecture/call-lifecycle.md)

## Recursos principais

| Recurso | O que faz |
| --- | --- |
| Voz em tempo real | Asterisk, SIP e RTP na entrada. Motores para Gemini Live, OpenAI Realtime e simulação local. |
| Agentes e ferramentas | Configure instruções e ferramentas e veja seu uso e os resultados na linha do tempo. |
| Supervisão humana | Peça aprovação, defina prazo e resposta padrão ou transfira a ligação para uma pessoa. |
| Contexto de quem liga | Consulte histórico e memória, configure a retenção e gerencie acompanhamentos. |
| Operação | Hospede com Docker, gerencie várias organizações e acompanhe uso e limites de custo. |

## Arquitetura

![Diagrama da arquitetura do ARCANEX Voice](docs/assets/diagrams/arcanex-voice-architecture.svg)

O Asterisk entrega o controle e o áudio ao serviço de voz. O serviço seleciona o provedor e grava eventos no PostgreSQL. O painel Next.js exibe os eventos e recebe decisões de aprovação. Outro processo trata as tarefas enfileiradas.

[Arquitetura e limites da rede](ARCHITECTURE.md)

<a name="instalar"></a>

## Guia rápido

Use um servidor Linux compatível com Docker. O instalador configura os serviços e cria a primeira conta do painel.

```bash
git clone https://github.com/s-actom/arcanex-voice.git
cd arcanex-voice
bash install/install.sh
```

No painel, use **Simular ligação** para experimentar o fluxo sem tronco SIP e sem chave de IA. Para uma ligação real, configure um tronco SIP e um provedor de voz compatível.

Use o seu próprio computador em vez de um servidor: [macOS, Windows e Linux desktop](install/README.md#on-your-own-computer), sem domínio.

[Requisitos e instalação](install/README.md) · [Primeira ligação](docs/guides/primeira-ligacao.md)

## Estado do projeto

| Verificação | Escopo |
| --- | --- |
| Instalação e atualização | O CI testa uma instalação nova com Docker, migrações e atualização do PostgreSQL e fluxos no painel. |
| Ligações simuladas e SIP | A demonstração usa o simulador. O encaminhamento SIP e o desligamento foram testados com Asterisk em ambiente isolado. |
| Provedores reais e conectores opcionais | Exigem credenciais e configuração do operador. A demonstração dispensa provedores pagos e operadoras de telefonia. |

[Evidências por recurso](docs/reference/capabilities.md) · [Recursos experimentais e roteiro](ROADMAP.md)

## Documentação

- [Instalação e operação](install/README.md) e [referência de implantação](docs/guides/deployment-reference.md)
- [Arquitetura](ARCHITECTURE.md) e [ciclo da chamada](docs/architecture/call-lifecycle.md)
- [Segurança](SECURITY.md), [contribuição](CONTRIBUTING.md) e [regras do projeto](AGENTS.md)
- [Avisos legais e procedência](CREDITS.md) e [inventário de licenças de terceiros](THIRD_PARTY_NOTICES.md)
- [Listas de materiais de software (SBOM)](docs/sbom.md)
- [Política de manutenção e upstream](MAINTENANCE.md)

**Stack** · TypeScript · Node.js · Next.js · PostgreSQL · Asterisk · Docker

O ARCANEX Voice é um projeto independente de código aberto. É mantido e desenvolvido pela ARCANEX e distribuído sob a [licença MIT](LICENSE), que preserva o aviso de copyright original e o aviso do titular atual dos direitos de autor.
