import { useMemo } from "react";
import "./canvas.css";
import {
  Background, BackgroundVariant, BaseEdge, Controls, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, getBezierPath,
  type EdgeProps, type NodeProps, type Edge, type Node,
} from "@xyflow/react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { LiveNode, NodeStatus } from "../shared/runstate.ts";
import { NODE_W, estimateNodeHeight, layoutGraph } from "./layout.ts";
import { ST, displayStatus, type DisplayStatus } from "./status.ts";
import { attemptLabel, branchTint, edgeStroke, hasExtraCardLine, kindCardDetail, kindGlyph, kindLabel, safeWorkspaces } from "./kinds.ts";

type Statuses = Record<string, NodeStatus>;
interface NodeData extends Record<string, unknown> {
  title: string; status: DisplayStatus; selected: boolean; glyph: string; detail: string;
  extra: boolean; kind: string; attempt: string | null; tint: string;
  /** "main" or the branch workspace id, shown on branch cards. */
  workspace: string;
}
interface EdgeData extends Record<string, unknown> { label: string; dashed: boolean; hot: boolean; selected: boolean; fork: boolean }

function GNode({ data }: NodeProps<Node<NodeData>>) {
  const st = ST[data.status]!;
  return (
    <div className={"node " + data.status + (data.selected ? " sel" : "") + (data.tint ? " tinted" : "")}
      style={data.tint ? { "--branch": data.tint } as React.CSSProperties : undefined}>
      <Handle type="target" position={Position.Top} />
      {data.status === "attention" && (
        <span className="bang" role="img" aria-label="needs you">
          <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
            <path d="M6 1.5v5.2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" fill="none" />
            <circle cx="6" cy="9.6" r="1.1" fill="currentColor" />
          </svg>
        </span>
      )}
      <div className="t">
        <i className={"dot " + data.status} style={{ background: st.color }} />
        {data.glyph && <span className="kg" title={data.kind}>{data.glyph}</span>}
        <span className="tt">{data.title}</span>
      </div>
      {data.extra && <div className="detail mono" title={data.detail}>{data.detail}</div>}
      {data.workspace !== "main" && <div className="detail mono ws" title={`workspace ${data.workspace}`}>{data.workspace}</div>}
      <div className="s">
        {data.kind !== "Agent" && <span className="kindname">{data.kind}</span>}
        {data.attempt && <span className="attempt">{data.attempt}</span>}
        <span>{st.short}</span>
      </div>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

function GEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd }: EdgeProps<Edge<EdgeData>>) {
  const [path, lx, ly] = getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const d = data!;
  const style = edgeStroke(d.fork, d.hot);
  // Marker near the source: a small dot plus a branch twig on fork edges.
  const mx = sourceX + (targetX - sourceX) * 0.12;
  const my = sourceY + (targetY - sourceY) * 0.12;
  return (
    <>
      <BaseEdge path={path} markerEnd={markerEnd}
        className={d.fork ? "fork" : undefined}
        style={{ stroke: style.stroke, strokeWidth: style.width, strokeDasharray: d.dashed ? "4 4" : undefined }} />
      {d.fork && (
        <g className="fork-mark" aria-hidden="true">
          <circle cx={mx} cy={my} r={3.4} fill="var(--bg)" stroke={style.stroke} strokeWidth={1.4} />
          <path d={`M${mx - 2.2},${my - 3.2} v-4 M${mx + 2.2},${my - 3.2} v-4`} stroke={style.stroke} strokeWidth={1.2} fill="none" strokeLinecap="round" />
        </g>
      )}
      {(d.hot || d.fork) && d.label && (
        <EdgeLabelRenderer>
          <div className={"elabel" + (d.hot ? " hot" : "") + (d.fork && !d.hot ? " fork" : "")}
            style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}>{d.label}</div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const nodeTypes = { g: GNode };
const edgeTypes = { g: GEdge };
export type Selection = { type: "architect" } | { type: "node"; id: string };

/** Read-only canvas: the graph is the Architect's design; status colors come from the live run. */
export function Canvas({ graph, statuses, selection, onSelect, live, attention, emptyHint }: {
  graph: Graph; statuses: Statuses; selection: Selection; onSelect: (s: Selection) => void;
  /** Optional live run state: supplies the current attempt on node cards. */
  live?: { nodes: Record<string, LiveNode> } | null;
  /** Node ids waiting for the user (open question or held command): shown with a '!' badge. */
  attention?: Record<string, boolean>;
  /** Shown centered over the canvas when the graph has no nodes. */
  emptyHint?: string;
}) {
  const graphKey = graph.nodes.map((n) => n.id + n.title).join() + graph.edges.map((e) => e.from + e.to + !!e.fork).join();
  const workspaces = useMemo(() => safeWorkspaces(graph), [graphKey]);
  const workspacesKey = graph.nodes.map((n) => workspaces?.workspaceOf[n.id] ?? "main").join();
  const positions = useMemo(() => layoutGraph(graph), [graphKey, workspacesKey]);
  const selId = selection.type === "node" ? selection.id : null;
  const status = (id: string): NodeStatus => statuses[id] ?? "waiting";

  const nodes: Node<NodeData>[] = graph.nodes.map((n: GraphNode) => {
    const workspace = workspaces?.workspaceOf[n.id] ?? "main";
    const extra = hasExtraCardLine(n) || workspace !== "main";
    return {
      id: n.id, type: "g", position: positions[n.id]!,
      data: {
        title: n.title, status: displayStatus(status(n.id), attention?.[n.id]), selected: selId === n.id,
        glyph: kindGlyph(n), detail: kindCardDetail(n), extra,
        kind: kindLabel(n), attempt: attemptLabel(n, live?.nodes[n.id] ?? null),
        tint: branchTint(workspace, workspaces), workspace,
      },
      initialWidth: NODE_W, initialHeight: estimateNodeHeight(n.title, extra),
      draggable: false, connectable: false,
    };
  });
  const edges: Edge<EdgeData>[] = graph.edges.map((e) => {
    const isSel = selId !== null && (e.from === selId || e.to === selId);
    return {
      id: `${e.from}->${e.to}`, source: e.from, target: e.to, type: "g",
      data: { label: e.label, dashed: status(e.from) !== "done", hot: isSel, selected: false, fork: e.fork === true },
      markerEnd: { type: MarkerType.ArrowClosed },
    };
  });

  return (
    <div id="canvas">
      <svg style={{ position: "absolute", width: 0, height: 0 }}>
        <defs>
          {[["arrow", "var(--edge-arrow)"], ["arrow-hot", "var(--accent)"], ["arrow-fork", "color-mix(in srgb, var(--accent) 62%, var(--edge-arrow))"]].map(([id, fill]) => (
            <marker key={id} id={id} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0,0 L10,5 L0,10 z" style={{ fill }} />
            </marker>
          ))}
        </defs>
      </svg>
      <ReactFlow key={graph.name} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        fitView fitViewOptions={{ padding: 0.12, maxZoom: 1 }} minZoom={0.3}
        nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(_, n) => onSelect({ type: "node", id: n.id })}
        onPaneClick={() => onSelect({ type: "architect" })}>
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--dot)" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      {graph.nodes.length === 0 && emptyHint && <div className="empty-hint">{emptyHint}</div>}
    </div>
  );
}
