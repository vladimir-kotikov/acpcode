// node --test src/ahp/completions.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  commandItems,
  fileItems,
  matchRank,
  mentionToken,
  slashToken,
} from "./completions.ts";

test("a slash word is first only as the input's first word", () => {
  assert.deepEqual(slashToken("/com", 4), {
    trigger: "/",
    typed: "com",
    rangeStart: 0,
    rangeEnd: 4,
    first: true,
  });
  assert.equal(slashToken("  /com", 6)?.first, true);
  assert.equal(slashToken("/compact now", 12), undefined);
  assert.deepEqual(slashToken("see /com", 8), {
    trigger: "/",
    typed: "com",
    rangeStart: 4,
    rangeEnd: 8,
    first: false,
  });
  assert.equal(slashToken("see /usr/lo", 11), undefined);
});

test("after the first word, only skills complete, as the kind mentions them", () => {
  const commands = [
    { name: "compact", description: "Compact" },
    { name: "$run-codex", description: "Run" },
    { name: "review", description: "Review" },
  ];
  const skillText = ({ name }: { name: string }) =>
    name.startsWith("$") ? name : undefined;
  const mid = { typed: "r", rangeStart: 4, rangeEnd: 6, first: false };
  assert.deepEqual(
    commandItems(commands, mid, skillText).map(i => i.insertText),
    ["$run-codex "],
  );
  assert.deepEqual(commandItems(commands, mid), []);
  const first = { ...mid, first: true };
  assert.deepEqual(
    commandItems(commands, first, skillText).map(i => i.insertText),
    ["/review ", "$run-codex "],
  );
});

test("names match by prefix, then substring, then in order", () => {
  assert.equal(matchRank("review", "rev"), 0);
  assert.equal(matchRank("ponytail:ponytail-review", "review"), 1);
  assert.equal(matchRank("Generate-Tests", "gt"), 2);
  assert.equal(matchRank("compact", "x"), -1);
  assert.equal(matchRank("Review-Code", "rEV"), 0);
});

test("mentions start after whitespace and end at the cursor", () => {
  assert.deepEqual(mentionToken("look at @src/ma", 15), {
    trigger: "@",
    typed: "src/ma",
    rangeStart: 8,
    rangeEnd: 15,
  });
  assert.equal(mentionToken("#ext", 4)?.trigger, "#");
  assert.equal(mentionToken("mail@host", 9), undefined);
  assert.equal(mentionToken("@a b", 4), undefined);
  assert.equal(mentionToken("see /src", 8), undefined);
});

test("commands match by prefix and carry VS Code's command meta", () => {
  const items = commandItems(
    [
      { name: "compact", description: "Compact", input: { hint: "focus" } },
      { name: "clear", description: "Clear" },
    ],
    { typed: "com", rangeStart: 0, rangeEnd: 4, first: true },
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].insertText, "/compact ");
  assert.deepEqual(items[0].attachment._meta, {
    command: "compact",
    description: "Compact",
    argumentHint: "focus",
  });
});

test("files rank basename prefix, then basename, then path", () => {
  const items = fileItems(
    "/repo",
    ["docs/readme-main.md", "src/main.ts", "main/x.ts", "src/domain.ts"],
    { trigger: "@", typed: "main", rangeStart: 0, rangeEnd: 5 },
  );
  assert.deepEqual(
    items.map(i => i.attachment.label),
    ["src/main.ts", "src/domain.ts", "docs/readme-main.md", "main/x.ts"],
  );
  assert.equal(items[0].insertText, "@main.ts");
  assert.equal(
    (items[0].attachment as { uri: string }).uri,
    "file:///repo/src/main.ts",
  );
});
