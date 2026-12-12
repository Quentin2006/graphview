// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { parseDeepLink, parseViewUrl, pushViewUrl, serializeViewUrl, stripDeepLink } from "./deepLink.ts";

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

describe("shareable view URLs", () => {
  it("parses project, graph, node and tab from a route", () => {
    expect(parseViewUrl("https://gv.example/p/project%201/g/graph/n/node?tab=chat"))
      .toEqual({ project: "project 1", graph: "graph", node: "node", tab: "chat" });
  });

  it("serializes and parses each view shape", () => {
    for (const view of [
      { project: null, graph: null, tab: "chat" as const },
      { project: "p1", graph: null, tab: "chat" as const },
      { project: "p1", graph: "g1", node: null, tab: "chat" as const },
      { project: "p1", graph: "g1", node: "n1", tab: "node" as const },
    ]) {
      expect(parseViewUrl(serializeViewUrl(view))).toEqual(view.project ? {
        project: view.project, ...(view.graph ? { graph: view.graph } : {}),
        ...(view.node ? { node: view.node } : {}), ...(view.graph ? { tab: view.tab } : {}),
      } : null);
    }
    expect(serializeViewUrl({ project: "p /?", graph: "g#", node: "n/1", tab: "chat" }))
      .toBe("/p/p%20%2F%3F/g/g%23/n/n%2F1?tab=chat");
  });

  it("adds one history entry per distinct selection so back and forward restore the URL", async () => {
    const first = { project: "p1", graph: "g1", node: null, tab: "chat" as const };
    const second = { ...first, node: "n1", tab: "node" as const };
    const third = { ...second, node: "n2" };
    window.history.replaceState(null, "", "/");
    pushViewUrl(window.history, window.location, first);
    pushViewUrl(window.history, window.location, first);
    pushViewUrl(window.history, window.location, second);
    pushViewUrl(window.history, window.location, third);
    const waitForPop = () => new Promise<void>((resolve) => window.addEventListener("popstate", () => resolve(), { once: true }));
    let popped = waitForPop(); window.history.back(); await popped;
    expect(parseViewUrl(window.location.href)).toEqual(second);
    popped = waitForPop(); window.history.back(); await popped;
    expect(parseViewUrl(window.location.href)).toEqual({ project: "p1", graph: "g1", tab: "chat" });
    popped = waitForPop(); window.history.forward(); await popped;
    expect(parseViewUrl(window.location.href)).toEqual(second);
  });
});
