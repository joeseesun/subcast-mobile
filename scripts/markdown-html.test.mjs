import assert from "node:assert/strict";
import test from "node:test";
import { markdownToHtml } from "../src/lib/markdownHtml.ts";

test("escapes raw HTML to keep LLM markdown safe", () => {
  const html = markdownToHtml('Hello <script>alert("xss")</script> & `<b>tag</b>` **<img onerror=1>**');
  assert.doesNotMatch(html, /<script>/i);
  assert.doesNotMatch(html, /<img/i);
  assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
  assert.match(html, /&amp;/);
  assert.match(html, /<code>&lt;b&gt;tag&lt;\/b&gt;<\/code>/);
  assert.match(html, /<strong>&lt;img onerror=1&gt;<\/strong>/);
});

test("renders headings, lists, blockquotes, rules, tables, and timestamp seek buttons", () => {
  const md = [
    "## 第一部分 [01:23]",
    "",
    "正文包含 **重点** 和 `code` 以及范围 [04:56]-[05:10]。",
    "",
    "> 一段引用",
    "",
    "- [12:34] 时间线条目",
    "",
    "| 项 | 值 |",
    "| --- | --- |",
    "| A | 1 |",
    "",
    "---",
  ].join("\n");

  const html = markdownToHtml(md, "跳到这里播放");
  assert.match(html, /<h3>第一部分 <button type="button" class="stamp" data-t="01:23" title="跳到这里播放">/);
  assert.match(html, /<strong>重点<\/strong>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(html, /<button type="button" class="stamp" data-t="04:56" title="跳到这里播放">/);
  assert.match(html, /<blockquote>一段引用<\/blockquote>/);
  assert.match(html, /<ul class="timeline"><li class="ts-item"><button type="button" class="stamp" data-t="12:34"/);
  assert.match(html, /<div class="md-table"><table><thead><tr><th>项<\/th><th>值<\/th><\/tr><\/thead><tbody><tr><td>A<\/td><td>1<\/td><\/tr><\/tbody><\/table><\/div>/);
  assert.match(html, /<hr>$/);
});
