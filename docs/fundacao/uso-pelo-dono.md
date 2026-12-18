# Upstream owner testing record

The compliance review opened this record on November 11, 2026, from operator reports. The
maintenance session added the November 12 and 13 measurements on November 13. The November 28
update lists the November 26 and 28 WhatsApp calls filtered by `channel = 'whatsapp'`. Times are
UTC. This record describes ARCANEX Voice before the Arcanex Voice rebrand.

<a name="o-que-aconteceu"></a>

## Observations

| Date | Operator action | Issue or observation | Recorded result |
| --- | --- | --- | --- |
| November 11 | Sign in and add team members | The operator could not create an account or manage the team. | PR #5 added team management, invitation links, and password changes. |
| November 11 | Hear the voice agent before setting up a phone line | There was no dashboard conversation path. | PR #4 added the path. The operator verified it in a browser on November 13. |
| November 12 | Pair a WhatsApp number by QR code | The dashboard was accessible only through a tunnel because the installation had no domain. | The number connected at 11:35. See decision 0011 for domainless access. |
| November 12 | Keep the QR session connected | The session dropped at 12:18, 43 minutes after pairing. | The November 13 investigation found WAHA's `stream:error` 401 and `conflict type="device_removed"`. WAHA had not restarted and logged "do not reconnect the session". The dashboard displayed a disconnection notice. At 12:12:50 WAHA logged "got my own devices"; the log did not show whether the device list changed. The source of the removal was unresolved. |
| November 12 | Open Settings | The page stacked 13 sections and was difficult to use. | PR #117 introduced seven separate sections and #118 updated location references. |
| November 13 | Pair a dedicated WhatsApp calling number | The operator first opened the separate WaCalls test page. Attempting to pair at 23:24 on November 12 had failed. | Pairing succeeded at 02:17 from the dashboard. The Settings reorganization deployed at 04:13. |
| November 13 | Talk to a real voice engine in a browser | — | The 02:21 call ran for 179 seconds. The agent reported that it had no transfer number and notified the team twice. This was the first verified call from a browser. |
| November 13 | Call the agent from WhatsApp | The operator first reported missing audio, then clarified that replies arrived more slowly than in the browser. | Recordings showed 0.2–1.8 seconds from caller speech ending to the browser reply and 4–5 seconds through WhatsApp. During pauses, no caller audio reached ARCANEX Voice; the recording filled the missing interval with zero samples. The browser recorded microphone noise during pauses. Discontinuous transmission from the phone was a hypothesis, with no WaCalls measurement. PR #136 fixed the issue in `3bf508f` and the fix was installed on the dedicated VPS. The operator called at 12:08 on November 15 with agent Helena. The call lasted 161 seconds and ended at the caller. The operator then approved 0.11.0. The latency of that recording was not measured. |
| November 26 | Call through WhatsApp on 0.49.0 | At 17:35, during a 1m 23s call, the silence guard said "Desculpe, a linha está com bastante barulho. Pode repetir, por favor?" with `guardTurns: 1`. The provider was generating its response when the guard expired. Backup manifests show the installation upgraded to 0.49.0 at 16:35 and to 0.50.0 at 20:05. | PR #606, shipped in 0.50.0, added a four-second wait for OpenAI Realtime when a response was already on its way. |
| November 28 | Call through WhatsApp on 0.55.1 | In a 53-second call at 20:18, the first caller fragment arrived as "Isso aí." and the agent itself asked "Desculpa, cortou um pouquinho aqui. Você pode repetir, por favor?". | The agent gave four replies. Half began within 838 ms and the slowest in 1112 ms. `guardTurns` was zero. The agent identified itself as virtual when asked. Recording, summary, and analysis were saved. The call cost USD 0.12. The caller hung up while the agent was speaking. The "Você ainda está aí?" prompt and an agent-initiated hang-up were not exercised. |

<a name="o-que-não-está-registrado"></a>

## Missing observations

The record has no owner test for registering a line, answering an approval, or viewing costs.
The AI key and agent for the November 13 calls were configured, but the operator who configured
them was unrecorded.

<a name="itens-de-conformidade-ligados-a-este-registro"></a>

## Related review items

8.6 covers dashboard team management, 6.1 and 6.9 cover authentication gaps, and 13.8 covers
operator usage evidence.
