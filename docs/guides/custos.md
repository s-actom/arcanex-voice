<a name="custos"></a>

# Costs

Arcanex Voice is free. The project charges no license, feature, or per-call fees. You pay each
provider directly for your own infrastructure and usage.

The prices below are estimates from the dates shown. Check each provider's current price list
before preparing a quote. Rates vary by provider, model, and contract.

<a name="as-três-contas"></a>

## What you pay for

| Cost | Who you pay | How you pay |
|---|---|---|
| VPS | Hosting provider | Fixed monthly fee |
| Telephony | SIP trunk carrier | The number, minutes, or a bundle, depending on the trunk |
| Voice AI | Model provider (Google or OpenAI) | Usage based on audio duration and tokens |

### VPS

VPS load depends on concurrent calls. A business that takes many calls one at a time may need
little capacity.

<a name="telefonia"></a>

### Telephony

Carrier charges vary by trunk. Ask:

- Is inbound calling included in the monthly number charge or billed per minute?
- What is the outbound rate for landlines and mobile numbers? The carrier bills an outbound
  leg when Arcanex Voice transfers a call to a person's mobile phone.
- How many simultaneous calls does the plan support?
- Does it authenticate by registration or IP? Arcanex Voice supports both.

The project has no preferred carrier or carrier partnership.

<a name="ia-de-voz"></a>

### Voice AI

Direct voice engines listen and speak in one model. The historical estimate ranges from a few
US cents to around ten cents per minute, depending on the engine and model. See the [worked
estimate](#worked-estimate-from-november-2026). Providers bill in US dollars. The cost in reais
follows the exchange rate.

- Larger models cost more per minute.
- The provider counts the agent's instructions and each tool description as input.
- As a call gets longer, its growing conversation history typically adds to the input cost.

<a name="como-estimar-a-sua-conta"></a>

## Estimate your bill

```text
monthly AI cost ≈ calls per month × average minutes per call × model cost per minute
```

Add the VPS and carrier costs. Find the call length in last month's carrier report or time a
few typical calls. To measure your cost per minute, configure the agent as you plan to use it,
make ten test calls, and check the cost in each call's timeline.

<a name="um-cenário-datado"></a>

## Worked estimate from November 2026

The project checked published prices on November 12, 2026. This estimate covers 300 inbound
calls per month averaging 3 minutes, for 900 total minutes on one engine. The panel estimates
usage cost. Use the provider's invoice for the amount billed.

| Cost | Monthly estimate | Basis |
|---|---|---|
| VPS | Get a current quote | The installation was tested with 4 vCPU, 8 GB RAM, and 200 GB disk. Hosting prices vary by provider and billing cycle |
| Gemini Live | Up to about US$21 | 900 min × US$0.023. Google listed `gemini-3.8-live` audio at US$0.005/min for input and US$0.018/min for output. The sum assumes simultaneous listening and speaking for the whole minute. Instructions are billed separately as text (US$0.75 per million tokens). Arcanex Voice's engine estimated their cost as audio, which overstates it slightly. No Gemini call was checked against an invoice |
| OpenAI Realtime | About US$95 | 900 min × about US$0.11. PR #94 measured one real 1:53 call against an invoice, at about US$0.20. The rate varies with call length because each response counts the whole conversation as input |
| Telephony | Unverified | Depends on the trunk. See the [carrier questions](#telephony) |

OpenAI bills audio by token. The provider reported one caller-audio token per 100 ms and one
model-audio token per 50 ms. For `gpt-realtime-2.1`, the published per-million-token prices were
US$32 and US$64 for audio input and output, US$4 and US$24 for text input and output, and US$0.40
for cached input. A minute of model speech at that price costs US$0.077 in output audio alone.
The Arcanex Voice engine calculates audio, text, and cache separately at these rates.

Sources consulted on November 12, 2026:

- [Google Gemini API pricing](https://ai.google.dev/gemini-api/docs/pricing), which redirects to AI Studio pricing.
- [OpenAI pricing](https://developers.openai.com/api/docs/pricing).
- [OpenAI audio duration and tokens](https://developers.openai.com/api/docs/guides/voice-latency-cost).
- OpenAI call measurement in PR #94 and the [historical changelog](../history/historico-de-releases.pt-BR.md).

The same AI prices, dates, and sources appear in `packages/voice-engine/src/engines/`. Update
both places when the provider changes its price.

<a name="limites-gratuitos"></a>

## Free tiers

| Cost | Free option as of November 12, 2026 |
|---|---|
| Arcanex Voice | The software and simulated engine are free. `pnpm demo` and a simulated call in the panel do not contact a provider |
| Gemini Live (Google) | Google offered a free tier for Live models. The page stated that Google uses free-tier content to improve products and does not use paid-tier content that way. Use a paid account for real caller data. The project had not verified the free-tier limits |
| OpenAI Realtime | The pricing page did not mention a free tier or credits for Realtime |
| VPS | Depends on the hosting provider |
| Telephony | Unverified and carrier-specific |

<a name="como-o-deskvoice-mede"></a>

## How Arcanex Voice measures cost

- The engine reports usage, and Arcanex Voice applies its price table. The call timeline shows the result.
- The ledger stores fractional cents in microcents (1 cent = 1,000,000 microcents). Call outcome
  classification can cost about 0.03 cents. The panel rounds the sum once.
- The Costs screen groups charges for the selected date range. It rounds the total after summing.
- The displayed estimate comes from reported usage. If it differs substantially from the
  provider's invoice, open an issue with both figures.
- The panel measures AI usage. Carrier and VPS bills stay with those providers.

<a name="como-o-deskvoice-limita"></a>

## How Arcanex Voice caps usage

| Agent setting | Effect |
|---|---|
| Maximum call duration | Ends the call at the duration limit |
| Cost limit per call | Ends the call at the cost limit and records the reason on the timeline |

Set both in the panel to suit normal calls with enough room for exceptions. They cover calls
that stay open, run long, or encounter a defect.

A cost limit of **zero** leaves the agent without a per-call cost cap. Values such as `0.004`
that round to US$0.00 also become zero. The agent's screen explains this in the field hint and
shows a warning when the value removes the cap. On calls that move between agents, the lowest
positive cost cap and shortest duration apply. The duration runs from the time the call was
answered. See [Agent teams](equipe-de-agentes.md) for costs across handoffs.

Set **simultaneous inbound calls** in the organization's call settings, from 1 to 50. The
initial limit is 5. Above the limit, callers hear a busy signal before AI usage starts, and the
panel shows the refusal reason. For calls that all have a per-call cap, the worst-case concurrent
cost is the cap multiplied by this limit. Calls handled only by agents with zero caps have no
per-call cost ceiling. Browser calls have a separate limit of 3 per organization. Agent-initiated
calls use the daily outbound cap.

Set a separate spending limit in the AI provider's account to cap charges outside Arcanex Voice.

<a name="o-que-barateia"></a>

## Reduce cost

- Keep instructions specific to the behavior you want.
- Give the agent the tools it needs for its assigned role.
- Transfer calls early when the agent cannot resolve them.
- Test a less expensive model first and compare the results on real calls.

<a name="o-que-este-guia-não-diz"></a>

## Limits of this estimate

AI cost in reais varies by exchange rate, model, and contract. Telephony prices depend on the
carrier. The project has yet to determine which model performs best in Brazilian Portuguese.
See the [roadmap](../../ROADMAP.md) for latency and quality benchmarking.

If you plan to charge clients for deployment, see the [implementation services guide](ganhar-dinheiro-implementando.md).
