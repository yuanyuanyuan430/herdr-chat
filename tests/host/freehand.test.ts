import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Host, idle, ROOT } from "./harness.ts";
import { lockPath } from "../../host/registry.ts";

const agent = join(ROOT, "tests", "fake-freehand", "freehand");
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jgYQAAAAASUVORK5CYII=";
const answered = (c: Host["client"], text: string) =>
  idle(c) && c.items.some((i) => i.kind === "assistant" && i.text.includes(text) && !i.streaming);

function make(opts: Partial<ConstructorParameters<typeof Host>[0]> = {}) {
  const h = new Host({ name: "freehand-native", provider: "freehand", agent, ...opts });
  h.opts.env = { FREEHAND_HOME: join(h.dir, "freehand"), ...opts.env };
  return h;
}

test("FreeHand renders live Markdown, a tool, an image, and usage; a restarted chat resumes the same ID", async () => {
  const h = make();
  try {
    await h.start();
    const c = h.client;
    await c.waitFor(idle, 10000);
    const saved = c.state.sessionFile!;
    assert.ok(existsSync(saved));
    assert.ok(existsSync(lockPath(saved)));
    assert.equal(c.state.provider, "freehand");
    assert.equal(c.state.providerName, "FreeHand");
    assert.equal(c.state.model?.id, "demo-model");
    assert.equal(c.state.capabilities.steer, false);
    assert.equal(c.state.capabilities.permissions, false);
    assert.equal(c.state.capabilities.modelPicker, false);
    assert.ok(!c.state.commands.some((cmd: { name: string }) => cmd.name === "model"));
    assert.equal(c.state.capabilities.images, true);
    const attachment = join(h.dir, "image.png");
    writeFileSync(attachment, Buffer.from(png, "base64"));
    await c.req("send", { text: "检查中文表格", images: [attachment] });
    await c.waitFor((x) => x.items.some((i) => i.kind === "tool" && i.status === "running"), 5000, "tool is running");
    await c.waitFor((x) => answered(x, "| 行内代码 |"), 5000, "Markdown delivered");
    assert.ok(c.items.some((i) => i.kind === "tool" && i.status === "done"));
    assert.deepEqual(c.items.filter((i) => i.kind === "user").map((i) => [i.text, i.images]), [["检查中文表格", 1]]);
    assert.ok(!JSON.stringify(c.items).includes("DO NOT SHOW"));
    const stored = JSON.parse(readFileSync(join(dirname(saved), "history.json"), "utf8"));
    assert.equal(stored[0].image.mimeType, "image/png");
    await c.waitFor((x) => x.state.usage?.contextTokens === 32000 && x.state.usage?.contextWindow === 128000, 5000);
    await h.stop();

    const reopened = make({ session: saved, cwd: h.cwd, dir: h.dir });
    try {
      await reopened.start();
      const r = reopened.client;
      await r.waitFor((x) => answered(x, "原生中文回放"), 10000, "replayed history");
      assert.equal(r.state.sessionFile, saved);
      assert.ok(r.items.some((i) => i.kind === "tool" && i.status === "done"));
      assert.deepEqual(r.items.filter((i) => i.kind === "user").map((i) => [i.text, i.images]), [["检查中文表格", 1]]);
      await r.req("send", { text: "续聊" });
      await r.waitFor((x) => answered(x, "仍在同一会话"), 5000);
      assert.equal(r.state.sessionFile, saved);
      assert.equal(JSON.parse(readFileSync(join(dirname(saved), "history.json"), "utf8")).length, 2);
    } finally {
      await reopened.stop();
    }
  } finally {
    if (h.exitCode === null) await h.stop();
  }
});

test("FreeHand queues while streaming, supports Escape, and keeps the same conversation afterwards", async () => {
  const h = make();
  try {
    await h.start();
    const c = h.client;
    await c.waitFor(idle, 10000);
    await c.req("send", { text: "取消" });
    await c.waitFor((x) => x.items.some((i) => i.kind === "tool" && i.status === "running"), 5000);
    assert.equal((await c.req("send", { text: "等待回复" })).disposition, "queued");
    await c.req("abort");
    await c.waitFor(idle, 5000, "cancelled and idle again");
    await c.req("send", { text: "续聊" });
    await c.waitFor((x) => answered(x, "仍在同一会话"), 5000);
  } finally {
    await h.stop();
  }
});

test("FreeHand rejects a different directory and leaves the selected session unchanged", async () => {
  const h = make();
  try {
    await h.start();
    const c = h.client;
    await c.waitFor(idle, 10000);
    const saved = c.state.sessionFile!;
    const id = "20261210-060000-abcdef";
    const folder = join(h.opts.env!.FREEHAND_HOME!, "sessions", id);
    mkdirSync(folder);
    const file = join(folder, "session.json");
    writeFileSync(file, JSON.stringify({ id, cwd: h.dir }));
    await assert.rejects(c.req("switch_session", { path: file }), /original workspace/i);
    assert.equal(c.state.sessionFile, saved);
    await c.req("send", { text: "续聊" });
    await c.waitFor((x) => answered(x, "仍在同一会话"), 5000);
  } finally {
    await h.stop();
  }
});

test("FreeHand does not fall back to a new chat when the saved conversation is busy", async () => {
  const h = make();
  try {
    await h.start();
    const c = h.client;
    await c.waitFor(idle, 10000);
    const id = "20261210-060000-543210";
    const folder = join(h.opts.env!.FREEHAND_HOME!, "sessions", id);
    mkdirSync(folder);
    const file = join(folder, "session.json");
    const meta = { id, cwd: h.cwd };
    writeFileSync(file, JSON.stringify({ ...meta, busy: true }));
    await c.req("switch_session", { path: file });
    await c.waitFor((x) => x.state.phase === "conflict", 5000, "external writer showed a conflict");
    assert.equal(c.state.sessionFile, file);
    writeFileSync(file, JSON.stringify(meta));
    writeFileSync(join(folder, "history.json"), JSON.stringify([{ text: "旧会话", reply: "保存的正文" }]));
    await c.req("switch_session", { path: file });
    await c.waitFor((x) => answered(x, "保存的正文"), 5000);
    assert.equal(c.state.sessionFile, file);
  } finally {
    await h.stop();
  }
});


test("FreeHand shows a startup error when the ACP executable is missing", async () => {
  const h = make();
  h.opts.agent = join(h.dir, "missing-freehand");
  try {
    await h.start();
    await h.client.waitFor((x) => x.state.phase === "error", 5000, "the chat reports the missing executable");
    assert.match(h.client.state.error ?? "", /FreeHand.*0\.1\.4/i);
  } finally {
    await h.stop();
  }
});
