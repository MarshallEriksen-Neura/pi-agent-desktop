import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StreamdownRenderer } from "../src/components/StreamdownRenderer";

test("CJK Markdown renders emphasis and strikethrough on the first attempt", () => {
  const html = renderToStaticMarkup(createElement(StreamdownRenderer, {
    text: "完成了**修改**，~~旧版~~已替换。", animating: false,
  }));
  assert.match(html, /data-streamdown="strong">修改<\/span>/);
  assert.match(html, /<del[^>]*>旧版<\/del>/);
});
