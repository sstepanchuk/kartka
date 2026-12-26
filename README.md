<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png">
    <img alt="kartka: a packing list made by an AI agent, open on two phones, with a link for each person" src="docs/assets/hero-light.png" width="100%">
  </picture>
</p>

<h3 align="center">Live pages from your AI agent, shared by link.</h3>

<p align="center">
  <a href="#quick-start"><b>Quick start</b></a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/ARCHITECTURE.md">Docs</a>
</p>

> [!WARNING]
> AI agents (Claude Code) wrote nearly all of this code. I made the decisions and run it in production, but I did
> not read every line. Read the code before you deploy it.

Ask your AI agent for a packing list for a trip. It writes a small web page and publishes it to kartka. You send
each person their own link, and everyone ticks off the same list from their phone.

In Claude Code artifacts, only the owner's Claude account can save data. In kartka, everyone with an Edit link
writes to the same data, live, and none of them needs an account. It runs on your own domain, in your own Cloudflare
account.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/together-dark.gif">
    <img alt="Two phones open the same packing list. Max ticks Tent on his phone, and a second later it is ticked on Olena's phone." src="docs/assets/together-light.gif" width="720">
  </picture>
  <br><sub>Max ticks “Tent”. Olena sees it a second later. Neither of them has an account.</sub>
</p>

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/flow-dark.png">
    <img alt="1. Ask your agent. 2. Send each person a link. 3. Use it together." src="docs/assets/flow-light.png" width="100%">
  </picture>
</p>

1. Your agent publishes the page through the kartka MCP server. In Claude, it shows up as a live card in the chat.
2. You make a link for each person, with their name. A link can only view, or also edit the data. It ends after a
   day, a week or a month, or never, and you can extend it or revoke it later.
3. People open the link in any browser. Their changes reach everyone at once, and your agent can read them too.

### One link per person

You always know whose link it is and how often it was opened. Revoking Max's link does not touch Olena's.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/links-dark.png">
    <img alt="The share panel lists Olena, Max and Mom, each with a level and a ring that shows the time left." src="docs/assets/links-light.png" width="720">
  </picture>
</p>

### On a phone and on a computer

The interface follows the system: light or dark, and one of 16 languages, from Ukrainian to Japanese.

<p align="center">
  <img alt="Four phone screens of kartka: light, dark, in Ukrainian and in Japanese." src="docs/assets/screens.png" width="100%">
</p>

## Quick start

You need Node 24 or newer, pnpm, and a Cloudflare account with Workers Paid, R2, Analytics Engine and Zero Trust.

```sh
git clone https://github.com/sstepanchuk/kartka.git && cd kartka
pnpm install
cp kartka.config.example.json kartka.config.json   # your domain and the owners' emails
CLOUDFLARE_API_TOKEN=… CLOUDFLARE_ACCOUNT_ID=… pnpm provision
CLOUDFLARE_API_TOKEN=… pnpm release
```

`provision` creates the Access application, the R2 bucket and the signing keys. Keep the keys file in a password
manager, because new keys end every link. `release` runs the tests, deploys and writes a tag. See
[DEV.md](docs/DEV.md) for the details.

## Connect your agent

The MCP address is `https://<your-domain>/mcp`, and Cloudflare Access handles the sign-in.

- In the Claude apps, add a custom connector with this address.
- In Claude Code, run `claude mcp add --transport http kartka https://<your-domain>/mcp`.

The agent calls the `guide` tool first. It explains the page API, the tools and the limits.

### MCP support

- **Protocol:** MCP revision 2026-07-28, plus 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05 for older
  clients. Built on the official TypeScript SDK (`@modelcontextprotocol/server` 2.6).
- **Transport:** Streamable HTTP, stateless, so it runs on Cloudflare Workers with no session to keep.
- **Authorization:** OAuth 2.1 through Cloudflare Access, with Protected Resource Metadata (RFC 9728) and
  Authorization Server Metadata (RFC 8414) for discovery.
- **MCP Apps:** the live card in the chat is an MCP Apps UI resource (`text/html;profile=mcp-app`, extension
  revision 2026-01-26).
- **Server features:** 18 tools with annotations (read-only, destructive, idempotent) and one resource, the card.

<details>
<summary>The page runtime</summary>

Every page gets a small runtime, `kartka`. Its types are in `kartka.d.ts`.

```js
const db = await kartka.use("db");               // null for a static view
db.collection("tasks").where("done", "==", false).orderBy("at").onSnapshot((snap) => {
  const ids = new Set(snap.docs.map((d) => "t-" + d.id));
  for (const li of [...list.children]) if (!ids.has(li.id)) li.remove();
  snap.docs.forEach((d, k) => { // in place: scroll and focus stay
    const id = "t-" + d.id, li = document.getElementById(id) ?? document.createElement("li");
    li.id = id; li.textContent = d.data().title;
    if (list.children[k] !== li) list.insertBefore(li, list.children[k]);
  });
});
await db.collection("tasks").add({ title: "Tent", done: false, at: Date.now() });

const files = await kartka.use("files"); // photos are resized to WebP before upload
localStorage.setItem("filter", "done");  // works as in a browser
```

A version holds up to 100 files and 250 MB. One upload can be 25 MB, one data document 256 KB, and `localStorage`
64 KiB.

</details>

## Security

- Only owners can publish. Every MCP request needs a valid Cloudflare Access token.
- Link tokens are signed, and the Worker rejects a bad one before it reaches storage.
- The page runs in a sandboxed frame on a separate host, under a strict CSP. It never sees the link token or the
  sign-in cookie.
- Uploaded photos lose their location data.
- A revoked or expired link shows the same "This link doesn't work" screen as a link that never existed.

A page that can read its data can also send it somewhere else. kartka protects the links, not what a page does with
the data. [ARCHITECTURE.md](docs/ARCHITECTURE.md) describes the whole model.

## Docs

[Architecture](docs/ARCHITECTURE.md) · [Decisions](docs/DECISIONS.md) · [Development](docs/DEV.md) ·
[Code map](docs/CODEMAP.md) · [Open checks](docs/VERIFY.md)

## License

[AGPL-3.0](LICENSE). If you run a changed copy as a network service, you must share its source with its users.
