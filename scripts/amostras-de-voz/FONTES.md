# Voice sample sources

This document records the provenance of the dashboard's Play sample audio in
`apps/panel/public/voice-samples/`. It was prepared for DESA-397, slice 1b, before the MP3s planned
for slice 1c.

## Terms reviewed on 2026-11-23

The review found no express prohibition on publishing the generated audio in the two provider
pages it read. OpenAI assigns ownership of its output to the customer, subject to applicable law.
Google disclaims ownership and makes the user responsible for the generated content. The review
found no express redistribution grant in the Gemini page. It did not cover the separate Google
APIs Terms of Service that page incorporates.

### OpenAI API (`openai-realtime`)

The individual Terms of Use refer API customers to the Business Terms. "Our Business Terms govern
use of ChatGPT Enterprise, our APIs, and our other services"
(<https://openai.com/policies/terms-of-use/>, "Effective: January 1, 2026").

- Business Terms (<https://openai.com/policies/business-terms/>, "Effective: January 1, 2026",
  "Updated: December 1, 2025"), read on 2026-11-23.
- Section 4.1 on ownership says "Customer: (a) retains all ownership rights in Input; and (b) owns all
  Output." and "OpenAI hereby assigns to Customer all OpenAI's right, title, and interest, if any, in
  and to Output." Ownership applies "to the extent permitted by applicable law".
- Section 4.3 says "Customer is solely responsible for all use of the Outputs".
- Section 3.3(e) prohibits using output to develop competing models. Section 3.3(a) prohibits
  use contrary to law or OpenAI policies. The review considered dashboard playback outside both
  listed restrictions.
- The OpenAI text-to-speech guide asks for "a clear disclosure to end users that
  the TTS voice they are hearing is AI-generated and not a human voice"
  (<https://developers.openai.com/api/docs/guides/text-to-speech>, read on 2026-11-23). The review
  applied that TTS guidance to Realtime samples as a precaution. The sample is in the agent's Voice
  field under the provider description "As vozes do provedor OpenAI, pelo motor OpenAI Realtime."
  The project owner was to decide whether that wording was sufficient.

### Google Gemini API (`gemini-live`)

The previous page (<https://ai.google.dev/gemini-api/terms>) redirects to
<https://aistudio.google.com/docs/terms> ("Effective March 23, 2026"), read on 2026-11-23.

- "Use of Generated Content" says "Google won't claim ownership over that content." and "You acknowledge
  that Google may generate the same or similar content for others and that we reserve all rights to
  do so."
- The same section states "As required by the API Terms, you'll comply with applicable law
  in using generated content, which may require the provision of attribution to your users when
  returned as part of an API call." The API Terms may require attribution when content is returned
  from an API call.
- The Gemini page requires acceptance of the Google APIs Terms of Service
  (<https://developers.google.com/terms>). It states "you must accept (1) the Google APIs Terms of Service (the "API Terms")".
  Those terms were outside the review.
- The same section says "You're responsible for your use of generated content, and for the use of that
  content by anyone you share it with."
- "Disclaimers" says "Use discretion before relying on, publishing, or otherwise using content provided
  by the Services." The reviewer did not find a prohibition on publishing in that passage.
- The samples do not use "Grounding with Google Search", which has its own restrictions. The page
  did not contain a separate rule for audio or voice.

## How samples are generated

- **Model.** Use the same engine default as calls, `gpt-realtime-2.1` for OpenAI Realtime and
  `gemini-3.8-live` for Gemini Live. The script omits `model`. `amostras.test.ts` checks that the
  manifest model matches the engine's `DEFAULT_MODEL`.
- **Session.** Use the engine from `packages/voice-engine` with the selected voice and no tools.
  Ask for the same exact utterance through `say` that calls use ("Say exactly the following to
  the caller, in <idioma>, without adding anything: …"). Session instructions come from
  `INSTRUCOES` in `amostras.ts`.
- **Audio.** The engine delivers 8 kHz mono PCM16, as on a phone line. ffmpeg encodes 16 kHz mono
  MP3 at 32 kbit/s through `libmp3lame`. Upsampling preserves the sound of the line.
- **Phrases.** `FRASES` in `amostras.ts` uses these utterances with the session languages shown.
  - pt-BR (`pt-BR`) "Olá, aqui é a assistente da sua empresa. Como posso ajudar?"
  - en (`en-US`) "Hi, this is your company's assistant. How can I help?"
  - es (`es-MX`) "Hola, soy la asistente de tu empresa. ¿En qué puedo ayudarte?"
- **Match.** Compare the provider's agent transcript with the requested phrase, ignoring case,
  accents, and punctuation. A mismatch uses `<voice>.<language>.divergente.mp3` and is omitted from
  the engine's `sample` entries.

```bash
pnpm exec tsx scripts/amostras-de-voz/gerar.ts --teto-usd 2
```

`manifesto.json`, beside the MP3s, records each sample's date, model, intended phrase, transcript,
and cost.

## Limits of the review

- The review used the English public terms as read on 2026-11-23. Legal counsel did not review them.
- Publication and attribution requirements under the Google APIs Terms of Service remained open.
  It was unknown whether disclosure or attribution was required specifically for dashboard playback.
- The OpenAI synthetic-speech disclosure question and any account-specific contracts for the project owner's
  OpenAI or Google accounts were unverified.
- The procedure was documented before sample generation. It records the intended process.
