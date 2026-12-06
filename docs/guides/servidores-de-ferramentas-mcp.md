<a name="ligar-um-servidor-de-ferramentas-mcp"></a>

# Connect an MCP tool server

An MCP server provides tools that its operator writes and maintains. Arcanex Voice saves a snapshot
of the tools the server offers. An agent can use a tool only if an administrator allows it for
the organization and enables it for that agent.

At the start of each agent's turn at handling a call, Arcanex Voice loads the current selections
for the organization. Disabling a tool applies to the next call. If the lookup fails, the call
starts with the agent's other tools and Arcanex Voice logs the error. A real call has yet to confirm
how long callers wait for a server response or whether every engine accepts these tools.

In **Settings → Integrations**, find **Tool servers (MCP)** below webhooks. Organization
administrators can edit this section.

<a name="1-cadastrar"></a>

## 1. Register a server

Click **Register server** and fill in the fields:

- **Identifier** accepts 1 to 16 lowercase letters or digits. It forms part of each tool name
  and cannot be changed later.
- **Name** is the server name shown in the panel.
- **Address** is the server's final address. If the server redirects, register the destination
  address shown in the panel. Arcanex Voice rejects private network addresses.
- **Secret header** and **Secret** are required only if the server expects a key. The default
  header is `Authorization`. Arcanex Voice stores the secret encrypted, and the panel shows
  **Secret configured** in its place. Enter it again after changing the address.
- **Timeout (s)** controls how long Arcanex Voice waits for a response. The default is 10 seconds,
  and the accepted range is 1 to 30 seconds. Set a longer timeout for a slower server.

<a name="2-buscar"></a>

## 2. Look up tools

Click **Look up tools**. Arcanex Voice asks the server for its tools and shows them in **Server tools**.

- You can see tools whose fields Arcanex Voice does not recognize. You cannot allow them for agents.
- The panel reports how many tools did not fit in the snapshot.
- **Look up again** compares the current list with the previous snapshot and flags new, changed,
  and removed tools. A changed tool is unchecked. Review it before allowing it again.

<a name="3-marcar"></a>

## 3. Allow tools for agents

For each tool:

- **Allow for agents** makes the tool available for an administrator to enable on an agent.
- **Writes (changes something outside Arcanex Voice)** marks a tool that records, sends, or deletes
  data. Use the server's read-only declaration as a hint and classify the tool yourself.

Click **Save server**. Open an agent's screen and find the tools grouped by server. The tools
start unchecked. Check the ones that agent can use.

<a name="4-aprovação"></a>

## 4. Require approval

**Ask a person to approve before each use** starts unchecked. Turn it on to apply this process:

- Before running the tool, Arcanex Voice waits for a teammate's decision in **Approvals**.
- The request includes the data that would go to the server, truncated to 1,000 characters.
- The caller waits on the line for up to 2 minutes.
- If nobody responds, Arcanex Voice applies **Settings → Call rules → Approval request with no
  answer**. The default outcome is denial. **Approve by default** lets the tool run without a
  person's decision.

<a name="limites"></a>

## Limits

- **Response size.** Arcanex Voice rejects tool responses over 16 KiB. Choose tools that return concise results.
- **Timeout.** A server call fails if it exceeds the configured timeout, which defaults to 10 seconds and caps at 30 seconds.

<a name="descadastrar"></a>

## Remove a server

Click **Remove** and type the server identifier to confirm. Arcanex Voice removes the server's tools
from every agent that uses them and erases the stored secret.
