// Execution seam for lane operations. The local implementation preserves the existing
// git, Podman and confined file helpers; remote execution can implement the same surface.
import {
  attachLaneClone, commitAll, createCheckpointCommit, fetchToHost, mergeInLane, rewindLane, stashLane,
  type GitRunner,
} from "./gitflow.ts";
import { attachLaneContainer, startLaneContainer, type CliRunner, type LaneHandle, type StartLaneArgs } from "./podman.ts";
import { nodeEditFile, nodeReadFile, nodeReadFileOrImage, nodeWriteFile } from "./confined.ts";

export class LocalLaneBackend {
  private readonly gitRunner: GitRunner;
  private readonly podmanRunner: CliRunner;

  constructor(gitRunner: GitRunner, podmanRunner: CliRunner) {
    this.gitRunner = gitRunner;
    this.podmanRunner = podmanRunner;
  }

  attachClone(args: Omit<Parameters<typeof attachLaneClone>[0], "runner">) { return attachLaneClone({ ...args, runner: this.gitRunner }); }
  attachContainer(name: string): Promise<LaneHandle | null> { return attachLaneContainer(name, this.podmanRunner); }
  startContainer(args: Omit<StartLaneArgs, "runner">) { return startLaneContainer({ ...args, runner: this.podmanRunner }); }
  exec(handle: LaneHandle, argv: string[], opts: Parameters<LaneHandle["exec"]>[1]) { return handle.exec(argv, opts); }
  start(handle: LaneHandle) { return handle.start(); }
  stop(handle: LaneHandle) { return handle.stop(); }
  remove(handle: LaneHandle) { return handle.remove(); }
  inspect(handle: LaneHandle) { return handle.inspect(); }
  merge(dir: string, head: string) { return mergeInLane(dir, head, this.gitRunner); }
  commit(args: Omit<Parameters<typeof commitAll>[0], "runner">) { return commitAll({ ...args, runner: this.gitRunner }); }
  checkpoint(args: Omit<Parameters<typeof createCheckpointCommit>[0], "runner">) {
    return createCheckpointCommit({ ...args, runner: this.gitRunner });
  }
  rewind(args: Omit<Parameters<typeof rewindLane>[0], "runner">) { return rewindLane({ ...args, runner: this.gitRunner }); }
  stash(dir: string, label: string) { return stashLane(dir, label, this.gitRunner); }
  publish(args: Omit<Parameters<typeof fetchToHost>[0], "runner">) { return fetchToHost({ ...args, runner: this.gitRunner }); }
  readFile(id: number, path: string, offset?: number, limit?: number, cwd?: string) {
    return nodeReadFile(id, path, offset, limit, cwd);
  }
  readFileOrImage(id: number, path: string, offset: number | undefined, limit: number | undefined,
    image: Parameters<typeof nodeReadFileOrImage>[4], cwd?: string) {
    return nodeReadFileOrImage(id, path, offset, limit, image, cwd);
  }
  writeFile(id: number, path: string, content: string, cwd?: string) { return nodeWriteFile(id, path, content, cwd); }
  editFile(id: number, path: string, oldText: string, newText: string, cwd?: string) {
    return nodeEditFile(id, path, oldText, newText, cwd);
  }
}
