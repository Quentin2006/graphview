import { describe, expect, it } from "vitest";
import { parseDeepLink, stripDeepLink } from "./deepLink.ts";

describe("parseDeepLink", () => {
  it("reads every named parameter", () => {
    expect(parseDeepLink("?project=p1&graph=g&node=n1&item=ask-1")).toEqual({ project: "p1", graph: "g", node: "n1", item: "ask-1" });
  });

  it("keeps partial links and ignores unrelated parameters", () => {
    expect(parseDeepLink("?graph=g&theme=dark")).toEqual({ graph: "g" });
    expect(parseDeepLink("?item=held-7")).toEqual({ item: "held-7" });
  });

  it("drops empty values and is null when nothing is named", () => {
    expect(parseDeepLink("?project=&graph=%20")).toBeNull();
    expect(parseDeepLink("")).toBeNull();
    expect(parseDeepLink("?theme=dark")).toBeNull();
  });
});

describe("stripDeepLink", () => {
  it("removes only the deep-link parameters", () => {
    expect(stripDeepLink("https://gv.example/?project=p1&graph=g&node=n1&item=i1&theme=dark#top"))
      .toBe("/?theme=dark#top");
  });

  it("leaves a plain URL as its path", () => {
    expect(stripDeepLink("https://gv.example/")).toBe("/");
    expect(stripDeepLink("https://gv.example/graphs?x=1")).toBe("/graphs?x=1");
  });
});
