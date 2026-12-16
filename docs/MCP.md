# Ask about a Reader article through MCP

Connect a client that supports Streamable HTTP and custom request headers to `https://your-player-hostname/mcp`. The endpoint uses the same Cloudflare Access application and owner account as the player.

1. Install `cloudflared`. Run `cloudflared access login https://your-player-hostname` and complete sign-in with the owner's account.
2. Obtain the application token with `cloudflared access token -app=https://your-player-hostname`.
3. Set the MCP client's `cf-access-token` request header to that token. Refresh the header after the Access session expires. [Cloudflare Access authentication guide](https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/)

To check the connection from a shell, replace the example hostname and run this handshake. A successful response includes the server name `reader-by-ear` and a `tools` capability.

```sh
PLAYER_URL=https://your-player-hostname
PLAYER_ACCESS_TOKEN=$(cloudflared access token -app="$PLAYER_URL")
curl --fail-with-body --silent --show-error "$PLAYER_URL/mcp" \
  -H "cf-access-token: $PLAYER_ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"curl","version":"1"}}}'
unset PLAYER_ACCESS_TOKEN
```

The endpoint supports protocol versions `2025-11-25` and `2025-06-18`. An MCP client handles the initialized notification and sends the negotiated version in `MCP-Protocol-Version` on subsequent requests. [MCP transport specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_listening_history` | Optional positive integer `limit` | Article IDs, titles, Reader URLs, and completion times, most recently finished first. Use `limit: 1` for the most recent completion. |
| `get_current_article` | None | The selected article's ID, title, Reader URL, and playback state when available. |
| `get_article_details` | `article_id` and `source` | The title, Reader URL, and text. Use `narration` for what the player read aloud or `original` for the Reader article. |

Ask “What was the conclusion of the article I was just listening to?” or “What example did the article I just finished give?” The client can use playback context to select the article and include its title and Reader URL with the answer.

The current article can be playing, paused, or finished. A finished article remains current until the selection changes or clears.

An article stays available through MCP while its playback audio remains cached, including after it is archived. After audio cleanup, the article disappears from current playback and history results, and both sources return unavailable for its former ID.
