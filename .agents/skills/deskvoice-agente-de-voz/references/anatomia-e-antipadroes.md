# What the voice model receives and how to write its instructions

Write for someone listening one sentence at a time who may interrupt. The Instructions field is
one part of what the voice model receives.

## What Arcanex Voice assembles on each call

The engine receives the following, in order. See `composeInstructions` in
`apps/voice/src/call-session.ts` and `instructionsWithVocabulary` in
`packages/voice-engine/src/vocabulary.ts`.

1. The agent's **Instructions** field verbatim, up to 20,000 characters.
2. If the agent can hand off calls to other agents, their names and roles for `transfer_to_agent`.
3. If the caller's number has notes or open follow-ups, a delimited memory block with the notes
   and follow-ups. This is data for every call from that number, including calls with no hand-off.
   Instructions do not need to tell the agent to remember the last request. The model can refer
   to an open follow-up from the memory block.
4. For a call handed off by another agent, a sentence naming the previous agent, plus the reason
   and summary added to the same memory block.
5. For an agent with vocabulary set, "Names and terms that may come up in this call, spelled as
   written: …", followed by the terms.
6. "Speak only in <language>", using the agent's conversation language.

The model receives enabled tools with their descriptions from `packages/tools/src/tools/`.
Each description says how to use the tool, for example `agenda_horarios_livres` tells the model
to read at most three options aloud. Use the instructions to say when the business needs each
tool, for example "If the caller wants to reschedule, look up available times."

The system handles these lines in `apps/voice/src/call-session.ts`.

| Event | Spoken response |
|---|---|
| Inbound call answered | Recording notice and the agent's **Greeting** in the first utterance |
| Outbound call answered | Recording notice |
| Maximum duration reached | Fixed closing line, then hang-up |
| Cost ceiling reached | Fixed closing line or a transfer notice if a transfer number is set |
| Tool failure | The model is told to say the action failed and offer another way to help |
| Caller speaks without an answer | The silence guard asks the model to respond, then to ask the caller to repeat if silence continues (`caller_unanswered`) |

After the call, `classify_call_outcome` uses transcribed turns and the names of the invoked tools.
The score evaluates the conversation.

## What the instructions control

Define the agent's role, the audience and scope, and what to ask before answering. Describe
common cases, tool triggers, and transfer destinations. Tell the agent how to respond when it
does not know an answer or a tool fails. Include how to say and confirm numbers, email addresses,
amounts, and dates, how to agree on a next step, and how long each turn should be.

## Instruction antipatterns

These observations come from the code above, antipattern 15 in `AGENTS.md`, and the constraints of
speech. They were not counted in Arcanex Voice calls. When one appears, measure it in Step 4.

| Antipattern | Likely result | Correction |
|---|---|---|
| Copy written for a screen, with bullets, bold, tables, emoji, or links | The model reads formatting and links aloud | Use natural sentences and tell it to leave lists, symbols, and links out of speech |
| Long turns or three questions at once | Callers lose track or interrupt, and duration and cost rise | Use at most two sentences and one question per turn. Wait for the reply |
| Phone numbers, email addresses, street addresses, amounts, and dates written without speech guidance | The agent reads a number as one amount or an email as one word | Group phone digits by two or three. Say "at" and "dot" in email addresses. Speak amounts and dates in full. Read back the value and ask for confirmation |
| No spoken fallback for an unknown answer or tool failure (antipattern 15) | Silence, invented answers that miss Accuracy, or the caller hangs up | Acknowledge uncertainty and offer to take a message or transfer. If no time is available, offer a different day |
| Transfer whenever uncertain | Too many early transfers | Name cases that require a person. Ask questions and keep working on other cases |
| Enabled tool with no trigger | Called at the wrong time (section 1 of `deskvoice-operar`) | Give each enabled tool a trigger based on what it does |
| Instructions require a disabled tool, such as booking without the scheduling tools | The agent promises something it cannot do | Enable the tool or ask the agent to record a follow-up with `create_task` |
| Instructions repeat the recording notice, greeting, closing line, or language | The system and agent repeat the line | Use the Greeting field, recording notice under Settings → Privacy and data, and the agent's language field |
| Instructions tell the agent to deny it is AI or pretend to be a person | Conflicts with the recording notice and the compliance guide | The greeting can identify the agent as a virtual assistant. See the [Brazilian compliance guide](../../../../docs/guides/conformidade-brasil.md) |
| Substitution markers such as `{{nome}}` or `[cliente]` | Arcanex Voice does not replace them, so the model may read them aloud | Write the line directly |
| Customer information, personal phone numbers, or passwords in instructions | Sent to the provider on each call and kept beyond the retention period | Remove them. Put the transfer destination in its own field |
| A list of names in the instructions, intended to improve recognition | Transcription vocabulary is configured separately | Put names in vocabulary, which providers can ignore. Write any pronunciation guidance in the instructions |
| Instructions try to cover every case | More text goes to the provider on each session and the model has more to follow. See section 5 of `deskvoice-operar` for cost | Fit the common cases on one screen. Have the agent take a note for the team on rare cases |

## Review checklist

Cite the passage that answers each item.

1. State the name, organization, and audience in one sentence.
2. Define what the agent handles on its own and where it needs help.
3. Identify what to ask before answering, one question at a time.
4. Cover the three to five most common cases as "If X, do Y".
5. Give a trigger for each enabled tool and refer only to tools the agent can use.
6. Name the situations that require handing off to another agent or a person.
7. Give the agent words for uncertainty or tool failure (antipattern 15).
8. Provide pronunciation and confirmation for numbers, emails, amounts, and dates.
9. Agree on a next step before using `end_call`, if enabled.
10. Keep turns short and leave lists and symbols out of spoken text.
11. Keep system lines, substitution markers, and customer data out of the instructions.
12. If the instructions exceed one screen, identify what can be cut.
