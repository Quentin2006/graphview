import { useMemo } from "react";
import {
  BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, getBezierPath,
  type EdgeProps, type NodeProps, type Edge, type Node,
} from "@xyflow/react";
import type { Graph } from "../shared/types.ts";
import type { NodeStatus, RunState } from "../shared/runstate.ts";
import { layoutGraph } from "./layout.ts";
import { ST } from "./status.ts";

type Change = "added" | "changed" | "removed";
interface NodeData extends Record<string, unknown> {
  title: string; status: NodeStatus; checkpoint: boolean; selected: boolean; change?: Change;
}
interface EdgeData extends Record<string, unknown> {
  label: string; dashed: boolean; hot: boolean; selected: boolean; onPick: () => void;
}

function GNode({ data }: NodeProps<Node<NodeData>>) {
  const st = ST[data.status];
  return (
    <div
      className={"node" + (data.selected ? " sel" : "") + (data.change ? ` ${data.change}` : "")}
      style={{
        borderLeftColor: st.color,
        boxShadow: data.status === "needs-you" ? "0 0 0 2px #ff5d5d55, 0 0 18px #ff5d5d55" : undefined,
      }}
    >
      {data.change && <span className={"chg-badge " + data.change}>{data.change}</span>}
      <Handle type="target" position={Position.Top} />
      <div className="t">{data.title}</div>
      <div className="s">
        <span>{st.short}</span>
        {data.checkpoint && <span className="flag">⛳</span>}
      </div>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

function GEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps<Edge<EdgeData>>) {
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const d = data!;
  return (
    <>
      <BaseEdge
        path={path}
        markerEnd={`url(#${d.hot ? "arrow-hot" : "arrow"})`}
        style={{
          stroke: d.hot ? "#9fb6ff" : "#4f5661",
          strokeWidth: d.hot ? 2.5 : 1.6,
          strokeDasharray: d.dashed ? "5 4" : undefined,
        }}
      />
      <EdgeLabelRenderer>
        <div
          className={"elabel" + (d.selected ? " sel" : "")}
          style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}
          onClick={(e) => { e.stopPropagation(); d.onPick(); }}
        >
          {d.label}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}

const nodeTypes = { g: GNode };
const edgeTypes = { g: GEdge };

export type Selection = { type: "architect" } | { type: "node"; id: string } | { type: "edge"; from: string; to: string };

export function Canvas({ graph, runstate, selection, onSelect, change = null }: {
  graph: Graph; runstate: RunState | null; selection: Selection; onSelect: (s: Selection) => void;
  change?: Record<string, Change> | null;
}) {
  const positions = useMemo(() => layoutGraph(graph), [graph.nodes.map((n) => n.id).join(), graph.edges.map((e) => e.from + e.to).join()]);
  const status = (id: string): NodeStatus => runstate?.nodes[id]?.status ?? "waiting";
  const selId = selection.type === "node" ? selection.id : null;

  const nodes: Node<NodeData>[] = graph.nodes.map((n) => ({
    id: n.id, type: "g", position: positions[n.id]!,
    data: { title: n.title, status: status(n.id), checkpoint: n.checkpoint, selected: selId === n.id, change: change?.[n.id] },
    draggable: false, connectable: false,
  }));
  const edges: Edge<EdgeData>[] = graph.edges.map((e) => {
    const isSel = selection.type === "edge" && selection.from === e.from && selection.to === e.to;
    return {
      id: `${e.from}->${e.to}`, source: e.from, target: e.to, type: "g",
      data: {
        label: e.label, dashed: change === null && status(e.from) !== "done",
        hot: isSel || (selId !== null && (e.from === selId || e.to === selId)), selected: isSel,
        onPick: () => onSelect({ type: "edge", from: e.from, to: e.to }),
      },
      markerEnd: { type: MarkerType.ArrowClosed },
    };
  });

  return (
    <div id="canvas">
      <svg style={{ position: "absolute", width: 0, height: 0 }}>
        <defs>
          {[["arrow", "#6b7480"], ["arrow-hot", "#9fb6ff"]].map(([id, fill]) => (
            <marker key={id} id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto">
              <path d="M0,0 L10,5 L0,10 z" fill={fill} />
            </marker>
          ))}
        </defs>
      </svg>
      <ReactFlow
        key={graph.name}
        nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        fitView fitViewOptions={{ padding: 0.12, maxZoom: 1 }} minZoom={0.3}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, n) => onSelect({ type: "node", id: n.id })}
        onPaneClick={() => onSelect({ type: "architect" })}
      />
      <div className="legend">
        {(["waiting", "running", "done", "needs-you", "checkpoint", "failed", "stale"] as NodeStatus[]).map((s) => (
          <span key={s}><i className="dot" style={{ background: ST[s].color }} />{s === "checkpoint" ? "checkpoint" : ST[s].label.split(" ·")[0]!.replace("waiting for inputs", "waiting")}</span>
        ))}
        <br />
        edge label = the contract handed over · ⛳ = checkpoint node · click empty space for the Architect
      </div>
    </div>
  );
}
