// A9: the same failing bash command repeated gets a loop hint instead of a silent retry.
import { afterEach, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf } from "../testing/delivery.ts";
import type { ArchItem } from "../../shared/arch.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

it("hints after the third identical failing command and not before", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "BASH false; BASH false; BASH false; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const done = await fixture.done();
  expect(done.nodes.a.status, done.nodes.a.failure).toBe("done");

  const items = (await fixture.engine.items(done.nodes.a.conversationId!)).items as ArchItem[];
  const shells = items.filter((i) => i.kind === "tool" && i.tool === "shell") as Array<Extract<ArchItem, { kind: "tool" }>>;
  expect(shells).toHaveLength(3);
  expect(shells[0]!.result).not.toContain("3 times");
  expect(shells[1]!.result).not.toContain("3 times");
  expect(shells[2]!.result).toContain("You have run this exact command 3 times");
}, 60_000);
