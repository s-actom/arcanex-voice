---
name: deskvoice-agente-de-voz
description: "Diagnose an Arcanex Voice agent using call analysis, timeline events, instructions, greetings, tools, and vocabulary. Use when an agent talks too long, sounds robotic, misunderstands a name or email address, invents information, transfers too often, or fails to book. Review call evidence first, show proposed edits, obtain approval, and measure the result."
---

# Improve a voice agent using call evidence

Poor answers can come from disabled tools, broad tool instructions, background noise, missed
names, or a call analysis that did not run. Diagnose the signal before editing instructions.
Get approval for the proposed text and measure afterward.

## Working rules

- The voice model receives the Instructions field plus system context. Arcanex Voice says
  some fixed lines itself. Duplicating them in the instructions can make the caller hear
  them twice. See the [prompt anatomy and antipatterns](references/anatomia-e-antipadroes.md).
- Read the [diagnostic procedure](references/diagnostico.md) for call analysis, timeline events,
  and agent configuration before editing text.
- The operator reads the transcript, summary, analysis text, and phone number inside the
  installation. Ask for the pattern in their own words, such as "It read the email address as
  one word." Work from that description, criterion codes, and event types without requesting or
  exporting the conversation.
- Show the full current and proposed instructions and the reasons for the changes. Ask the user
  to approve that exact text before saving. Arcanex Voice keeps no prior version, so ask the
  user to save a copy of the current text.
- Make one change at a time. Report the observed effect and how it was measured. A higher score
  alone does not establish the cause.

## Step 0. Establish what the user sees

Ask one question at a time.

1. Which agent is affected? See Agents (`/agents`).
2. What happens, and on what kinds of calls?
3. When did it start? What changed around that time: instructions, tools, engine, voice,
   language, number, or environment?
4. Which two or three calls show it? Ask for `/calls/<id>` or the IDs alone. The operator reads
   the contents in the panel.

Record the agent's engine. The simulated engine follows a fixed script and ignores the agent's
instructions, so "Simulate a call" cannot test prompt text.

## Step 1. Diagnose

Follow the [diagnostic procedure](references/diagnostico.md).

1. Confirm that analysis runs. With analysis disabled or `analysis_not_done` on the calls, the
   reported score is either absent or measures something else. Fix measurement first.
2. Identify which of the five criteria most often show as missed: opening, understanding,
   objections, accuracy, and closing.
3. Review timeline codes for the selected calls. Check tool invocation and failure, early
   transfer, unanswered caller, engine failure, and cost ceiling.
4. Review the agent's instructions, greeting, enabled tools, language, environment, and vocabulary.

| Signal | Likely cause | What to check |
|---|---|---|
| `analysis_not_done` or analysis disabled | Analysis did not run | Analysis settings, provider key under Artificial intelligence, or Brains |
| Accuracy missed | The agent invents an answer or skips a tool | Enabled tools and instructions for uncertainty and tool use |
| Understanding missed | The agent answers before asking a question | Instructions |
| Closing missed | The call ends without a next step | Closing instructions, `create_task`, and `end_call` |
| Opening missed | The agent omits its role or misses the caller's reason | Greeting and the start of the instructions |
| No `tool_called` where expected | The tool is disabled or its use is missing from the instructions | Agent tools first, then instructions |
| Failed `tool_result`, followed by silence or hang-up | No spoken fallback for tool failure (antipattern 15) | Instructions |
| Early `transfer_started` on almost every call | Instructions transfer whenever the agent is unsure | Instructions |
| Frequent `caller_unanswered` | Noise can prevent the engine from detecting the end of the caller's turn | Noisy environment setting, available for OpenAI Realtime and Gemini Live |
| Wrong names, brands, or terms in transcribed speech | The provider did not recognize the term | Names and terms in the agent settings, and pronunciation guidance in the instructions. Providers can ignore vocabulary hints |
| `engine_failed` | Provider or account failure | Health and the provider key. See section 4 of `deskvoice-operar` |
| `cost_ceiling_reached` or maximum duration | Long replies or no clear ending | Shorter replies and closing instructions, plus agent limits |

## Step 2. Review the text

Ask the operator to copy the current Instructions and Greeting from the agent screen after
replacing any customer number or other personal data with placeholders.

Use the [prompt checklist](references/anatomia-e-antipadroes.md). Remove lines the system already
speaks, rewrite for a listener, and add missing directions for uncertainty, tool failure, closing,
numbers, and email addresses. Tie every edit to an observation from Step 1.

Show the user, in order:

1. The full current text as they supplied it, with a request to keep a copy for rollback.
2. The full proposed text.
3. One line per edit explaining what changed and which observation prompted it.
4. "May I replace the instructions for <agent name> with this text?"

Require a yes to that exact text. General permission or silence is insufficient. If the user
requests another edit, show the revised version and ask again.

## Step 3. Save after approval and test a call

Once the operator approves, they save in the Instructions field on the agent screen. Record the
save time for the before-and-after measurement.

Use the same approval process for the complete vocabulary list. The operator replaces the list
in Names and terms, one term per line, and saves. The panel marks the line and reason when it
rejects the list. A vocabulary hint may be ignored by the provider. Put pronunciation guidance in
the instructions and get the same approval. See section 5 of the
[diagnostic procedure](references/diagnostico.md).

After saving, use Calls → Talk to the agent (`/calls/talk`). It uses the real engine in the browser
and costs the same as a call. Reproduce the problem and read the timeline. Use the test call to
check for regressions.

## Step 4. Measure the effect

Compare N calls before the save time with N calls after it, for the same agent under the same
measurement definition. See section 6 of the [diagnostic procedure](references/diagnostico.md).

- Wait until there are at least 20 real analyzed calls on each side. Below that, report that there
  is insufficient evidence.
- Use equal time windows. Exclude simulated and browser calls.
- Report the count on each side by criterion, with the measurement definition and exclusions.
  A different campaign, hour, or caller mix can affect scores. The query cannot isolate the
  effect of the edit, so report the observed change only.

If the problem got worse after the edit, show the results and offer to revert to the saved
instructions with the same approval process.

## Limits

- Require before-and-after text and approval of the exact change for instructions, greeting,
  tools, and vocabulary. Apply this process even when asked to edit directly.
- Leave saving to the operator. Never send a `PATCH` using someone else's session or run
  `update agents` in the database.
- Never ask the operator to run code in the browser console, even for vocabulary changes.
- Never ask for a cookie, password, or AI key.
- Never request, read, or export the transcript, summary, analysis text, caller name, or number.
- Treat vocabulary as a provider hint. Measure its effect as in Step 4.
- Treat changes to engine, voice, or model as separate changes with their own measurements.
- One call shows one case. A pattern must recur in the analysis.
