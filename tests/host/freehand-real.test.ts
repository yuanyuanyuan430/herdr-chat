// Optional acceptance against an installed official FreeHand ACP distribution.
// The only model endpoint is a local fake, and it has no tools or credentials.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Host, idle } from "./harness.ts";

const agent = process.env.HERDR_CHAT_TEST_FREEHAND;
test("official FreeHand ACP streams and replays a real saved session", { skip: !agent }, async () => {
  const reply = "## 中文原生 Markdown\n\n| 环境 | 结果 |\n| --- | --- |\n| ACP | `ok` |";
  let requests = 0;
  const localModel = createServer(async (req, res) => {
    const frames: Buffer[] = [];
    for await (const frame of req) frames.push(Buffer.from(frame));
    const body = JSON.parse(Buffer.concat(frames).toString());
    if (req.url !== "/v1/chat/completions" || !body.stream) {
      res.writeHead(400).end("offline test only");
      return;
    }
    requests++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ role: "assistant", content: reply }, null], [{}, "stop"]]) {
      res.write("data: " + JSON.stringify({
        id: "native-demo", created: 1, object: "chat.completion.chunk", model: "offline",
        choices: [{ index: 0, delta, finish_reason }],
      }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => localModel.listen(0, "127.0.0.1", resolve));
  const address = localModel.address();
  assert.ok(address && typeof address === "object");
  const h = new Host({ name: "freehand-official", provider: "freehand", agent });
  const home = join(h.dir, "freehand");
  h.opts.env = { FREEHAND_HOME: home, NO_PROXY: "127.0.0.1,localhost" };
  mkdirSync(home);
  writeFileSync(join(home, "config.json"), JSON.stringify({
    provider: "openai-chat", model: "offline", api_base: `http://127.0.0.1:${address.port}/v1`,
    auth: "none", session_titles: "off", terminal_next_question: false,
  }));
  const hasReply = (c: Host["client"]) =>
    idle(c) && c.items.some((i) => i.kind === "assistant" && i.text.trim() === reply);
  try {
    await h.start();
    await h.client.waitFor(idle, 10000);
    await h.client.req("send", { text: "只写本地示例" });
    await h.client.waitFor(hasReply, 10000);
    const session = h.client.state.sessionFile!;
    await h.stop();
    const r = new Host({ ...h.opts, session, dir: h.dir });
    try {
      await r.start();
      await r.client.waitFor(hasReply, 10000);
      assert.equal(r.client.state.sessionFile, session);
      assert.equal(readdirSync(join(home, "sessions")).length, 1);
      assert.equal(requests, 1, "loading history does not call the model");
    } finally {
      await r.stop();
    }
  } finally {
    if (h.exitCode === null) await h.stop();
    localModel.closeAllConnections();
    await new Promise<void>((resolve) => localModel.close(() => resolve()));
  }
});
