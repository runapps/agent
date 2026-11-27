// The chat's file pickers and downloads go through the platform's file dialog when the page has one
// (RunApps: the user's files or this device), through the host's dialog when renderChat is given one,
// and through the browser's own chooser and downloads otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";

const clicks = [];
class El {
  constructor(tag) { this.tag = tag; this.style = {}; this.accept = ""; this.multiple = false; }
  click() { clicks.push(this.tag === "a" ? ["download", this.download] : ["input", this.accept]); }
  remove() {}
}
globalThis.document = { createElement: (tag) => new El(tag), body: { append() {} } };
globalThis.URL.createObjectURL = () => "blob:x";
globalThis.URL.revokeObjectURL = () => {};
const { chooseFiles, downloadBlob, setFileDialog } = await import("../dist/dom.js");
const tick = () => new Promise((r) => setTimeout(r, 0));

test("without a dialog: the input is clicked and the file downloaded", async () => {
  clicks.length = 0;
  delete globalThis.puter;
  setFileDialog(undefined);
  const input = new El("input"); input.accept = ".zip";
  chooseFiles(input, () => assert.fail("no dialog to answer"));
  downloadBlob("a.txt", "hi");
  assert.deepEqual(clicks, [["input", ".zip"], ["download", "a.txt"]]);
});

test("the page's platform dialog is used when the shim is loaded", async () => {
  clicks.length = 0;
  const calls = [];
  const picked = [{ name: "x.png" }];
  globalThis.puter = { ui: { openFiles: async (o) => { calls.push(["open", o]); return picked; }, saveFile: async (b, n) => { calls.push(["save", n, await b.text()]); return { where: "cloud" }; } } };
  setFileDialog(undefined);
  const input = new El("input"); input.accept = "image/*"; input.multiple = true;
  let got;
  chooseFiles(input, (files) => { got = files; });
  downloadBlob("notes.md", "# hi", "text/markdown");
  await tick(); await tick();
  assert.equal(got, picked);
  assert.deepEqual(calls, [["open", { accept: "image/*", multiple: true }], ["save", "notes.md", "# hi"]]);
  assert.deepEqual(clicks, [], "neither the input nor a download");
});

test("a cancelled dialog does nothing; the host's dialog wins; false keeps the browser's", async () => {
  clicks.length = 0;
  globalThis.puter = { ui: { openFiles: async () => [], saveFile: async () => null } };
  setFileDialog(undefined);
  chooseFiles(new El("input"), () => assert.fail("cancelled"));
  await tick();
  const host = [];
  setFileDialog({ openFiles: async () => { host.push("open"); return []; }, saveFile: async () => { host.push("save"); return null; } });
  chooseFiles(new El("input"), () => {});
  downloadBlob("b.txt", "b");
  await tick();
  assert.deepEqual(host, ["open", "save"]);
  setFileDialog(false);
  chooseFiles(new El("input"), () => {});
  assert.deepEqual(clicks, [["input", ""]]);
  setFileDialog(undefined);
  delete globalThis.puter;
});
