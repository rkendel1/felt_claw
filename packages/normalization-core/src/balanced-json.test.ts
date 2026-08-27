import { describe, expect, it } from "vitest";
import { extractBalancedJsonFragments, extractBalancedJsonPrefix } from "./balanced-json.js";

describe("balanced JSON extraction", () => {
  it.each<[string, string]>([
    ['prefix "notjson{here}" middle {"a":[1,{"b":"c"}]} suffix', '{"a":[1,{"b":"c"}]}'],
    ['prefix "notjson[here]" middle [1,{"b":"c"}] suffix', '[1,{"b":"c"}]'],
    ['prefix "notjson \\"still quoted {here}\\"" middle {"ok":true}', '{"ok":true}'],
    ['prefix "unterminated prose {"ok":true}', '{"ok":true}'],
  ])("skips quoted openers in %s when requested", (raw, expected) => {
    const startIndex = raw.indexOf(expected);

    expect(extractBalancedJsonPrefix(raw, { skipQuotedOpeners: true })).toEqual({
      json: expected,
      startIndex,
      endIndex: startIndex + expected.length - 1,
    });
  });

  it("keeps quoted fragments available unless callers opt in", () => {
    const raw = 'prefix "notjson[1]" middle {"a":1} suffix';

    expect(extractBalancedJsonPrefix(raw)).toEqual({ json: "[1]", startIndex: 15, endIndex: 17 });
  });

  it("keeps balanced malformed fragments available to callers", () => {
    const raw = 'prefix {"token": } suffix';

    expect(extractBalancedJsonFragments(raw)).toEqual([
      { json: '{"token": }', startIndex: 7, endIndex: 17 },
    ]);
  });
});
