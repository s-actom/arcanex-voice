<a name="ganhar-dinheiro-implementando-o-deskvoice"></a>

# Implement Arcanex Voice for clients

You can charge for installing, configuring, and maintaining Arcanex Voice for clients. The MIT
license permits commercial use. The project charges no licensing fee or revenue share.

<a name="o-que-você-vende"></a>

## What the service includes

Set up the phone number to answer outside business hours and when the team is busy. Make sure
each call leaves a record, a next step, or a handoff with enough context for a teammate to act.
Show the owner where to find call outcomes in the panel.

<a name="para-quem-vender"></a>

## Suitable businesses

Look for businesses that receive valuable calls, miss some of them, and handle many with a
repeatable process.

| Business | Typical work |
|---|---|
| Clinics and practices | Booking or rescheduling, overflow at reception, and after-hours calls |
| Law or accounting offices | First-contact intake and messages for the appropriate staff member |
| Real estate agencies | After-hours property inquiries and qualification before referral to a broker |
| Repair shops and technical services | Service status, appointments, and quote requests |
| On-call service providers | Intake and notification of the person on duty |

The system suits bounded tasks. Keep complex or high-risk handling with qualified staff. It is
designed for supervised use and excludes bulk dialing. See the [outbound policy](../doctrine/ligacoes-de-saida.md).

<a name="guias-por-ramo"></a>

## Industry guides

The [clinic guide](clinicas-e-consultorios.md) gives reception instructions, examples of safe
handoffs, health-data precautions, scheduling options, and a first-day test. Combine this guide
with [Brazil compliance](conformidade-brasil.md) for sectors without their own guide.

<a name="como-descobrir-se-vale-a-pena-para-o-cliente"></a>

## Assess the client's needs

Ask the business owner these questions before proposing a price:

1. How many calls arrive each day, and how many go unanswered?
2. What is a typical caller worth to the business?
3. What work does reception do on most calls?

The first two estimate the cost of missed calls. The third helps write the agent's instructions.
If the owner does not know the call counts, ask the carrier for a report.

<a name="como-precificar"></a>

## Pricing the work

Estimate implementation, maintenance, and provider bills separately.

<a name="1-implantação-valor-único"></a>

### 1. One-time implementation

| Step | Work |
|---|---|
| Discovery | Learn the current process from calls or from the people who answer them |
| Infrastructure | Configure or arrange the VPS, install the software, and verify ports and network access |
| Telephony | Arrange a SIP trunk or connect the number, and check audio in both directions |
| Agent configuration | Write instructions, configure tools and limits, and set up transfers |
| Integration | Connect the client's systems as needed |
| Testing | Place real calls for typical cases and difficult cases |
| Handoff | Teach staff to read the timeline and act on approval requests |

Estimate hours for each step. Leave extra time for telephony and integrations, which often take
longer than expected.

<a name="2-manutenção-valor-mensal"></a>

### 2. Monthly maintenance

Define the included hours for updates, health checks, backup verification, review of unsuccessful
calls, instruction changes, and staff support. State response times and coverage hours in writing.

<a name="3-custos-de-terceiros-repasse"></a>

### 3. Third-party costs

| Arrangement | Benefit | Cost or risk |
|---|---|---|
| Client owns accounts and pays each provider | The client owns the number, data, and keys. You do not carry the cost of usage | Setting up the accounts together takes time |
| Implementer pays providers and passes on charges | The client receives one bill | A busy month can exceed a flat AI fee |

Client-owned accounts make it easier to change implementers. When passing charges through, bill
the measured usage rather than agreeing to a fixed AI fee. Set the agent's per-call cap and see
[Costs](custos.md) for the measurement and provider invoices.

<a name="como-chegar-ao-número"></a>

### Choose a price

Estimate a floor from your hours, hourly rate, and third-party costs. Estimate the benefit from
the impact of missed calls or what the client already pays to handle calls. Quote between those
figures, with the evidence you have that the service delivers the expected benefit.

<a name="o-que-o-contrato-precisa-cobrir"></a>

## Agreement topics

Take these software-specific topics to the person who prepares the contract:

- **Data responsibility.** Which party decides how calls and their data are handled? Who sets
  the conversation retention period or enables call recording? Only an owner or administrator
  can set them under **Settings → Privacy**, and recording starts disabled. Also identify who
  handles caller data requests. The panel exports by number, and audio is delivered separately
  for each call. See [Brazil compliance](conformidade-brasil.md).
- **Retention limits.** Call summaries expire with the transcript. Existing backups and tool
  arguments recorded in the timeline can remain. Set expectations about what erasure covers.
- **Number and trunk ownership.** Record who owns them and how the client receives them if the
  implementer signs the contract with the carrier.
- **WhatsApp restrictions.** QR-code pairing uses an unofficial client. WhatsApp can restrict
  or block the number without notice. Explain the risk and dedicate a number to the service.
  Record responsibilities in the agreement. See the [WhatsApp guide](whatsapp-por-qr-code.md).
- **Offboarding.** Hand over server access, a current backup, and the recordings in the
  `recordings` volume outside the backup. Have the client disable your panel account in
  **Team** and replace any credentials you own. To move from one VPS to another, use `backup.sh`
  and `restore.sh --with-config`. The source guide had no real cross-server restore evidence.
  Rehearse the move before committing to a timeframe. See the [installation kit](../../install/README.md).

<a name="capacidade-da-máquina"></a>

## VPS capacity

These measurements come from upstream releases. See the [installation evidence](../fundacao/instalacao-real.md).

| Item | Recorded measurement |
|---|---|
| Servers used to verify installation | 8 GB with 4 vCPUs and 12 GB with 4 vCPUs |
| Idle system without WhatsApp | About 380 MiB across six containers, 0.3.0 on November 12, 2026 |
| Disk for one release | About 2.7 GB on 0.3.0. The updater keeps a previous version for rollback. Images for two versions used 2.9 GB on 0.5.0 |
| Optional QR-code WhatsApp service | About 323 MiB RAM before pairing and 3.2 GB disk on 0.3.0 |
| Optional WhatsApp calls service | 8.4 MiB idle on 0.6.0 |
| Voice process during a recorded simulated call | Stable at 118 to 120 MiB on 0.6.0 |
| Recordings | About 1.9 MB per call minute by format calculation. One real 75-second recording took 2.4 MB |

The default concurrent inbound limit is 5 per organization, configurable from 1 to 50. Browser
calls have a separate limit of 3. These settings limit usage. They do not measure machine capacity.

The upstream project had no carrier call load test, minimum sizing measurement, or database
growth data from ongoing use. Its measured database dump was 84 KB. Start with a tested size,
set a retention period before recording, and measure the client's installation during its first
weeks.

<a name="acesso-do-cliente"></a>

## Client access

An owner or administrator invites teammates in **Team** with their names, email addresses, and
roles. The panel shows each invite link once. It expires in 7 days and works once. The recipient
chooses their password.

| Role | Access |
|---|---|
| Owner | All settings and the whole team, including other owners. At least one owner remains active |
| Administrator | Agents, phone lines, privacy, WhatsApp, updates, and management of administrators and operators |
| Operator | Calls and timelines, costs, approvals, and test calls. Settings are read-only for this role |

Make the client the owner and use an administrator account for implementation. The client can
then revoke your access when needed. Owners and administrators can change agent instructions,
lines, and retention, export caller data, invite teammates, and update. Backups, restores, health
checks, diagnostics, and forgotten password recovery run on the VPS over SSH. Agree which people
can access the host and restrict SSH accordingly. See the [hosting responsibilities](../../SECURITY.md#hosting-responsibilities).

<a name="a-quem-recorrer"></a>

## Support and diagnostics

The project offers no paid support or guaranteed response time. Give the client a primary contact
in your handoff document. For a project defect, [open an issue](https://github.com/s-actom/arcanex-voice/issues)
with the version, engine, trunk type, and `bash install/healthcheck.sh` output. Use
[Discussions](https://github.com/s-actom/arcanex-voice/discussions) for questions and ideas. Report
vulnerabilities privately using the [security policy](../../SECURITY.md).

`bash install/diagnose.sh` collects versions, health, container states, recent logs, and port checks
in a text file. It masks passwords, keys, and tokens with `***`, and shortens phone numbers and
email addresses. Review the report before sharing a client's data.

<a name="o-que-entregar"></a>

## Handoff checklist

- [ ] The number answers real test calls.
- [ ] The business owner reviewed the agent's instructions.
- [ ] Transfers to a person work in a test.
- [ ] The maximum call duration and per-call budget are set.
- [ ] At least one teammate knows how to read the timeline and handle approvals.
- [ ] A verified backup is stored outside the VPS.
- [ ] A handoff note identifies what the agent handles, what it transfers, and who to contact on a failure.
- [ ] The client owns the VPS, carrier, and AI accounts, or account ownership is recorded explicitly.
- [ ] The AI account has its own spending limit.

<a name="o-que-não-prometer"></a>

## Set accurate expectations

Show a real call so the client hears the voice and latency. Explain how the timeline records
failures and when the agent transfers to a person. Keep claims within current capabilities and
state what each provider controls. Define a fallback if the carrier, AI provider, or hosting
provider fails. Use visible cost and per-call caps to explain variable AI bills. Leave dates for
roadmap capabilities open. Explain the outbound limits and refer regulated use to qualified
counsel. See the [capability evidence](../../README.md#what-it-does-today) and
[Brazil compliance guide](conformidade-brasil.md).

<a name="como-demonstrar"></a>

## Demonstration

Keep a test number and a sample agent for the client's use case. Ask the client to call, then
walk through the call's timeline. Without a number, `pnpm demo` illustrates the workflow without
an AI key or carrier. Use a real call to demonstrate the voice itself.

<a name="o-que-separa-quem-dura-de-quem-some"></a>

## Ongoing maintenance

Review real calls each week in the first month and adjust the agent's instructions. Start with
one case, such as after-hours reception, and expand after checking that it works. Keep installations
up to date. Security fixes are provided in the latest release. Keep mass dialing and decisions
that need human judgment outside the agent's remit.

<a name="devolvendo-ao-projeto"></a>

## Contribute what you learn

If a tool could help other businesses, see [Adding a tool](adicionar-uma-ferramenta.md). Report
installation issues on providers the project has not tested. If the client consents, describe a
real deployment to help others verify what works.
