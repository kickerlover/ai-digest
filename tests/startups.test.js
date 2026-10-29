import test from "node:test";
import assert from "node:assert/strict";
import { assemble } from "../src/util.js";

const event = (id, source = id) => [{ link: id, source }];
const options = { maxHr: 3, maxStartups: 2, total: 8, maxPerSource: 3 };
const all = (result) => [...result.startupSelected, ...result.hrSelected, ...result.restSelected];

test("startups stay within two slots and the existing eight-item issue", () => {
  const result = assemble({
    startups: [event("s1"), event("s2"), event("s3")],
    hr: [event("h1"), event("h2"), event("h3")],
    picks: [event("p1"), event("p2"), event("p3"), event("p4")],
  }, options);
  assert.equal(result.startupSelected.length, 2);
  assert.equal(result.hrSelected.length, 3);
  assert.equal(all(result).length, 8);
  assert.ok(!all(result).some(([row]) => row.link === "s3"));
});

test("an empty startup group leaves every slot available for ordinary news", () => {
  const result = assemble({ picks: Array.from({ length: 8 }, (_, i) => event(`p${i}`)) }, options);
  assert.equal(result.startupSelected.length, 0);
  assert.equal(result.restSelected.length, 8);
});

test("the source limit is shared across startups, recruiting, and other news", () => {
  const result = assemble({
    startups: [event("s1", "shared"), event("s2", "shared")],
    hr: [event("h1", "shared"), event("h2", "shared")],
    picks: [event("p1", "shared"), event("p2", "other")],
  }, options);
  assert.equal(all(result).filter(([row]) => row.source === "shared").length, 3);
  assert.ok(all(result).some(([row]) => row.link === "p2"));
});

test("disabling startup slots and shrinking an issue preserve the limits", () => {
  const selection = { startups: [event("s1"), event("s2")], picks: [event("p1")] };
  assert.equal(assemble(selection, { ...options, maxStartups: 0 }).startupSelected.length, 0);
  assert.equal(all(assemble(selection, { ...options, total: 1 })).length, 1);
});
