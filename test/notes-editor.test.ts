// What an editor shows of a book's note.
import { EditorState } from "@codemirror/state";
import { expect, it } from "vitest";
import { hideData } from "../src/notes/editor";

it("changes nothing in the text", () => {
  const doc = 'Mine\n%% {"id":"a"} %%\n';
  expect(EditorState.create({ doc, extensions: hideData() }).doc.toString()).toBe(doc);
});
